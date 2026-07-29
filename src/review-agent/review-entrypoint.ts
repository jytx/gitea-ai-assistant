import { type AgentDefinition, createAgentRegistry } from '../agent-kernel/definitions';
import {
  type MainAgentModelClient,
  MainAgentRunner,
  type MainAgentTool,
} from '../agent-kernel/loop';
import { type AgentSessionRepository, agentSessionRepository } from '../agent-kernel/session';
import { SubagentRunner } from '../agent-kernel/subagents/subagent-runner';
import { createSpawnSubagentTool } from '../agent-kernel/tools';
import config from '../config';
import { DiffExtractor } from '../review/context/diff-extractor';
import type { LocalRepoPaths } from '../review/context/local-repo-manager';
import { LocalRepoManager } from '../review/context/local-repo-manager';
import { tokenCounter } from '../review/context/token-counter';
import { FileReviewStore } from '../review/store/file-review-store';
import type { Finding, ReviewContext, ReviewRun } from '../review/types';
import { logger } from '../utils/logger';
import { applyDeterministicPublishAdapter } from './deterministic-publish-adapter';
import { buildRepairPrompt, parseFindingResponse } from './schema';
import {
  type ReviewToolState,
  type SubmittedReviewFindings,
  createReviewTaskTools,
  normalizeSubmission,
  parseSubmissionFromText,
} from './tools';

export interface ReviewAgentRepositoryContext {
  owner: string;
  repo: string;
  cloneUrl: string;
  headCloneUrl?: string;
}

export interface ReviewAgentPullRequestContext {
  prNumber?: number;
  relatedPrNumber?: number;
  baseSha?: string;
  headSha?: string;
  commitSha?: string;
  commitMessage?: string;
}

export interface ReviewAgentRunContext {
  reviewRunId: string;
  sessionScope: string;
  eventType: ReviewRun['eventType'];
  repository: ReviewAgentRepositoryContext;
  pullRequest: ReviewAgentPullRequestContext;
  workspace?: Pick<ReviewContext, 'workspacePath' | 'mirrorPath'>;
  diffSummary?: {
    changedFiles: ReviewContext['changedFiles'];
    diff?: string;
  };
}

export interface ReviewAgentEntrypointResult {
  status: 'submitted' | 'completed_without_submission';
  sessionId: string;
  reviewRunId: string;
  sessionScope: string;
  summaryMarkdown: string;
  findings: Finding[];
  finalText?: string;
}

interface ReviewAgentEntrypointOptions {
  store: FileReviewStore;
  localRepoManager: LocalRepoManager;
  diffExtractor: DiffExtractor;
  modelClient: MainAgentModelClient;
  transcriptRepository?: AgentSessionRepository;
  model?: string;
  runnerFactory?: (tools: MainAgentTool[]) => MainAgentRunner;
}

function nowIso(): string {
  return new Date().toISOString();
}

function buildSessionScope(run: ReviewRun): string {
  if (run.prNumber) {
    return `pr:${run.owner}/${run.repo}#${run.prNumber}`;
  }
  if (run.relatedPrNumber) {
    return `pr:${run.owner}/${run.repo}#${run.relatedPrNumber}`;
  }
  return `commit:${run.owner}/${run.repo}@${run.commitSha ?? run.headSha ?? run.id}`;
}

function tryParseFinalSubmission(text?: string): SubmittedReviewFindings | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const result = normalizeSubmission(parsed);
      if (result.findings.length > 0 || result.summaryMarkdown) return result;
    }
  } catch {}
  return parseSubmissionFromText(text);
}

function buildReviewPrompt(context: ReviewAgentRunContext, model?: string): string {
  const changedFiles = context.diffSummary?.changedFiles ?? [];
  const fileSummary = changedFiles
    .map((file) => `- ${file.status} ${file.path} (+${file.additions}/-${file.deletions})`)
    .join('\n');
  const rawDiff = context.diffSummary?.diff?.trim() || '(diff omitted)';

  const usableBudget = model ? tokenCounter.getUsableBudget(model) : 124_000;
  const reservedForPrompt = 4000;
  const diffBudget = Math.max(1000, usableBudget - reservedForPrompt);
  const diff =
    tokenCounter.count(rawDiff) > diffBudget ? tokenCounter.clip(rawDiff, diffBudget) : rawDiff;

  return [
    '你是 Gitea AI Assistant 的主代码审查 Agent。',
    '仅基于提供的变更上下文进行审查，给出可执行的准确性、安全性、可靠性、可维护性方面的发现。',
    '审查完成后，必须调用 submit_review_findings 工具提交 summaryMarkdown 和 findings；若未发现问题，提交空的 findings 数组。',
    '所有审查结论（summary、title、detail、evidence、suggestion 等文本字段）必须使用简体中文撰写。',
    '',
    `Review run: ${context.reviewRunId}`,
    `Session scope: ${context.sessionScope}`,
    `Repository: ${context.repository.owner}/${context.repository.repo}`,
    `Event type: ${context.eventType}`,
    `PR: ${context.pullRequest.prNumber ?? context.pullRequest.relatedPrNumber ?? 'n/a'}`,
    `Base SHA: ${context.pullRequest.baseSha ?? 'n/a'}`,
    `Head SHA: ${context.pullRequest.headSha ?? context.pullRequest.commitSha ?? 'n/a'}`,
    '',
    'Changed files:',
    fileSummary || '- none',
    '',
    'Diff:',
    diff,
  ].join('\n');
}

function defaultSubagentDefinition(): AgentDefinition {
  return {
    agentType: 'general-purpose',
    name: 'General Purpose Review Subagent',
    whenToUse: 'Use for delegated focused code checks from the review main agent.',
    source: 'built-in',
    tools: ['search_code', 'read_file', 'find_references', 'get_file_patch'],
    disallowedTools: [],
    skills: [],
    hooks: {},
    maxTurns: 4,
    permissionMode: 'default',
    background: false,
    isolation: 'none',
    getSystemPrompt: () =>
      '你是一个专注的代码审查子 Agent。仅阅读提供的上下文，确定性地使用工具，并返回简洁的、聚焦风险的发现摘要。所有输出必须使用简体中文。',
  };
}

export class ReviewAgentEntrypoint {
  private readonly store: FileReviewStore;
  private readonly localRepoManager: LocalRepoManager;
  private readonly diffExtractor: DiffExtractor;
  private readonly transcriptRepository: AgentSessionRepository;
  private readonly modelClient: MainAgentModelClient;
  private readonly model: string;
  private readonly runnerFactory: (tools: MainAgentTool[]) => MainAgentRunner;

  constructor(options: ReviewAgentEntrypointOptions) {
    this.store = options.store;
    this.localRepoManager = options.localRepoManager;
    this.diffExtractor = options.diffExtractor;
    this.modelClient = options.modelClient;
    this.transcriptRepository = options.transcriptRepository ?? agentSessionRepository;
    this.model = options.model ?? config.review.agentMainModel;
    this.runnerFactory =
      options.runnerFactory ??
      ((tools) =>
        new MainAgentRunner({
          modelClient: this.modelClient,
          transcriptRepository: this.transcriptRepository,
          tools,
        }));
  }

  async execute(run: ReviewRun): Promise<ReviewAgentEntrypointResult> {
    const targetSha = run.headSha || run.commitSha;
    if (!targetSha) throw new Error('缺少 target sha，无法启动主 Agent 审查');

    const workspaceStart = Date.now();
    await this.store.addStep({
      runId: run.id,
      stepName: 'prepare_workspace',
      status: 'started',
      startedAt: new Date(workspaceStart).toISOString(),
    });

    let repoPaths: LocalRepoPaths | null = null;
    try {
      repoPaths = await this.localRepoManager.prepareWorkspace(
        run.owner,
        run.repo,
        run.cloneUrl,
        targetSha,
        run.id,
        run.headCloneUrl
      );
      await this.store.addStep({
        runId: run.id,
        stepName: 'prepare_workspace',
        status: 'succeeded',
        startedAt: new Date(workspaceStart).toISOString(),
        finishedAt: nowIso(),
        latencyMs: Date.now() - workspaceStart,
      });

      const lastReviewedHead = await this.resolveLastReviewedHead(
        run,
        repoPaths.mirrorPath,
        targetSha
      );
      const contextStart = Date.now();
      await this.store.addStep({
        runId: run.id,
        stepName: 'build_context',
        status: 'started',
        startedAt: new Date(contextStart).toISOString(),
      });
      const reviewContext = await this.diffExtractor.buildContext(
        run,
        repoPaths.mirrorPath,
        repoPaths.workspacePath,
        lastReviewedHead
      );
      await this.store.addStep({
        runId: run.id,
        stepName: 'build_context',
        status: 'succeeded',
        startedAt: new Date(contextStart).toISOString(),
        finishedAt: nowIso(),
        latencyMs: Date.now() - contextStart,
      });

      if (!reviewContext.diff.trim()) {
        await this.store.addCommentRecord({
          runId: run.id,
          body: '本次变更无可审查差异内容，已跳过自动行级评论。',
          status: 'pending',
        });
        await this.store.markRunIgnored(run.id, '无可审查差异');
        return {
          status: 'completed_without_submission',
          sessionId: '',
          reviewRunId: run.id,
          sessionScope: buildSessionScope(run),
          summaryMarkdown: '',
          findings: [],
        };
      }

      const result = await this.runMainAgent(run, reviewContext);
      if (run.eventType === 'pull_request' && run.prNumber && run.baseSha) {
        await this.localRepoManager.saveReviewedRef(
          repoPaths.mirrorPath,
          run.prNumber,
          run.baseSha,
          targetSha
        );
      }
      return result;
    } finally {
      if (repoPaths) {
        await this.localRepoManager.cleanupWorkspace(repoPaths);
      }
    }
  }

  private async resolveLastReviewedHead(
    run: ReviewRun,
    mirrorPath: string,
    targetSha: string
  ): Promise<string | undefined> {
    if (run.eventType !== 'pull_request' || !run.prNumber) return undefined;
    const snapshot = await this.localRepoManager.resolveReviewedRef(mirrorPath, run.prNumber);
    if (!snapshot || snapshot.baseSha !== run.baseSha || snapshot.headSha === targetSha)
      return undefined;
    return snapshot.headSha;
  }

  private async repairFindingsWithLLM(
    rawText: string,
    messages: Array<{ role: string; content: string; toolCalls?: unknown }>,
    maxAttempts = 2
  ): Promise<string> {
    let current = rawText;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const outcome = parseFindingResponse(current);
      if (outcome.ok) return current;
      const repairPrompt = buildRepairPrompt(outcome.error);
      messages.push({ role: 'assistant', content: current });
      messages.push({ role: 'user', content: repairPrompt });
      const response = await this.modelClient.chat({
        messages: messages as import('../llm/types').LLMMessage[],
        model: this.model,
        temperature: 0,
        responseFormat: 'json',
      });
      current = response.content ?? '{"findings":[]}';
      logger.info('LLM finding repair attempt', {
        attempt: attempt + 1,
        error: outcome.error.slice(0, 100),
      });
    }
    return current;
  }

  private async runMainAgent(
    run: ReviewRun,
    reviewContext: ReviewContext
  ): Promise<ReviewAgentEntrypointResult> {
    const sessionScope = buildSessionScope(run);
    const reviewToolState: ReviewToolState = { submittedReview: null };
    const reviewTools = createReviewTaskTools({ reviewContext, state: reviewToolState });
    const subagentRunner = new SubagentRunner({
      modelClient: this.modelClient,
      transcriptRepository: this.transcriptRepository,
      tools: reviewTools,
    });
    const spawnSubagentTool = createSpawnSubagentTool({
      agentRegistry: createAgentRegistry({ builtIn: [defaultSubagentDefinition()] }),
      executor: subagentRunner,
      defaultSubagentModel: config.review.agentDefaultSubagentModel,
    });
    const runner = this.runnerFactory([...reviewTools, spawnSubagentTool]);

    const runContext: ReviewAgentRunContext = {
      reviewRunId: run.id,
      sessionScope,
      eventType: run.eventType,
      repository: {
        owner: run.owner,
        repo: run.repo,
        cloneUrl: run.cloneUrl,
        headCloneUrl: run.headCloneUrl,
      },
      pullRequest: {
        prNumber: run.prNumber,
        relatedPrNumber: run.relatedPrNumber,
        baseSha: run.baseSha,
        headSha: run.headSha,
        commitSha: run.commitSha,
        commitMessage: run.commitMessage,
      },
      workspace: {
        workspacePath: reviewContext.workspacePath,
        mirrorPath: reviewContext.mirrorPath,
      },
      diffSummary: {
        changedFiles: reviewContext.changedFiles,
        diff: reviewContext.diff,
      },
    };
    const agentResult = await runner.run({
      agentType: 'review-main-agent',
      model: this.model,
      userMessage: buildReviewPrompt(runContext, this.model),
      // 运行预算从配置读取，便于针对不同模型灵活调整。
      // 详见 src/config/config-schema.ts 中的 REVIEW_AGENT_* 字段。
      maxTurns: config.review.agentMaxTurns,
      maxToolCalls: config.review.agentMaxToolCalls,
      maxSubagents: config.review.agentMaxSubagents,
      timeoutMs: config.review.agentTimeoutMs,
      maxEmptyResponses: config.review.agentMaxEmptyResponses,
      maxConsecutiveToolFailures: config.review.agentMaxConsecutiveToolFailures,
      session: {
        agentType: 'review-main-agent',
        metadata: {
          reviewRunId: run.id,
          sessionScope,
          owner: run.owner,
          repo: run.repo,
          prNumber: run.prNumber,
          relatedPrNumber: run.relatedPrNumber,
          eventType: run.eventType,
          baseSha: run.baseSha,
          headSha: run.headSha,
          commitSha: run.commitSha,
        },
      },
    });

    const submitted =
      reviewToolState.submittedReview ?? tryParseFinalSubmission(agentResult.finalText);

    // Agent 非正常终止（超时/轮次耗尽/工具失败等）时，只有通过 submit_review_findings
    // 工具显式提交过结论，才尊重已交卷的结果；否则视为审查失败抛出异常，
    // 让 ReviewEngine 走 markRunFailed 重试路径。（仅从 finalText 解析出的不算是主动交卷，
    // 避免超时中途吐出的片段被误判为成功。）
    if (agentResult.status !== 'completed' && !reviewToolState.submittedReview) {
      throw new Error(
        `审查 Agent 非正常终止: ${agentResult.status}${agentResult.finalText ? `（最终文本: ${agentResult.finalText.slice(0, 120)}）` : ''}`
      );
    }

    let submission: SubmittedReviewFindings;

    if (submitted) {
      submission = submitted;
    } else if (agentResult.finalText) {
      const repaired = await this.repairFindingsWithLLM(
        agentResult.finalText,
        agentResult.messages
      );
      const repairedSubmission = tryParseFinalSubmission(repaired);
      submission = repairedSubmission ?? { summaryMarkdown: agentResult.finalText, findings: [] };
    } else {
      submission = { summaryMarkdown: '', findings: [] };
    }
    const adapted = await applyDeterministicPublishAdapter({
      store: this.store,
      runId: run.id,
      submission,
    });

    logger.info('主 Agent 审查入口完成', {
      runId: run.id,
      sessionId: agentResult.sessionId,
      sessionScope,
      findings: adapted.findings.length,
    });

    return {
      status: submitted ? 'submitted' : 'completed_without_submission',
      sessionId: agentResult.sessionId,
      reviewRunId: run.id,
      sessionScope,
      summaryMarkdown: submission.summaryMarkdown,
      findings: adapted.findings,
      finalText: agentResult.finalText,
    };
  }
}
