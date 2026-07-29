/**
 * 审查完成通知 — 在 ReviewEngine.processRun 完成后发送飞书/企业微信通知。
 *
 * 独立成模块是为了让 engine.ts 保持精简（单一职责），同时让通知逻辑
 * 可单独测试。所有通知调用都包在 try/catch 里，失败仅记日志，不影响审查主流程。
 */
import config from '../config';
import { giteaService } from '../services/gitea';
import { getNotificationManager } from '../services/notification-manager';
import type { NotificationContext } from '../services/notification/types';
import { logger } from '../utils/logger';
import type { Finding, ReviewRun } from './types';
import type { FindingSeverity } from './types';

interface ReviewCompletedPayload {
  run: ReviewRun;
  status: 'succeeded' | 'failed';
  findings: Finding[];
  error?: string;
}

/**
 * 统计各严重度的数量，用于通知文案。
 * 纯函数：不修改入参，返回新的统计对象。
 */
function countBySeverity(findings: Finding[]): Record<FindingSeverity, number> {
  const counts: Record<FindingSeverity, number> = { high: 0, medium: 0, low: 0 };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}

/**
 * 解析 @ 提醒目标及其来源。优先级：
 * 1. PR 有 reviewer → 用 reviewer（放进 NotificationContext.reviewers）
 * 2. PR 无 reviewer，但有全局配置 REVIEW_NOTIFY_AT_TARGETS → 用配置（放进 assignees）
 * 3. 都没有 → 空数组（纯广播，不 @）
 *
 * 返回值区分来源，让通知 provider 知道用哪个字段。
 */
function resolveAtTargets(reviewers: string[]): {
  fromReviewer: string[];
  fromConfig: string[];
} {
  if (reviewers.length > 0) {
    return { fromReviewer: reviewers, fromConfig: [] };
  }
  return { fromReviewer: [], fromConfig: config.notification.reviewNotifyAtTargets };
}

/**
 * 从 Gitea 拉取 PR 的 reviewer 列表和标题/链接。
 * PR 事件才有 prNumber；commit 事件无法查 PR，返回空 reviewer。
 */
async function fetchPrContext(run: ReviewRun): Promise<{
  reviewers: string[];
  prTitle: string | undefined;
  prUrl: string | undefined;
}> {
  const prNumber = run.prNumber ?? run.relatedPrNumber;
  if (!prNumber) {
    return { reviewers: [], prTitle: undefined, prUrl: undefined };
  }
  const pr = await giteaService.getPullRequestDetails(run.owner, run.repo, prNumber);
  const reviewers = (pr.requested_reviewers ?? []).map((r) => r.full_name || r.login);
  return {
    reviewers,
    prTitle: pr.title,
    prUrl: pr.html_url,
  };
}

/**
 * 发送审查完成通知。成功/失败均发送。
 * 审查失败时仅在「最终失败」（非重试中）调用，避免重复打扰。
 *
 * 该函数永不抛出异常——通知失败只记日志，不影响审查结果。
 */
export async function notifyReviewCompleted(payload: ReviewCompletedPayload): Promise<void> {
  const { run, status, findings, error } = payload;

  try {
    const prContext = await fetchPrContext(run);
    const atTargets = resolveAtTargets(prContext.reviewers);
    const severityCounts = countBySeverity(findings);

    const context: NotificationContext = {
      owner: run.owner,
      repository: run.repo,
      prNumber: run.prNumber ?? run.relatedPrNumber,
      prTitle: prContext.prTitle,
      prUrl: prContext.prUrl,
      // @ 目标：来自 reviewer 放 reviewers 字段；来自全局配置放 assignees 字段
      reviewers: atTargets.fromReviewer.length > 0 ? atTargets.fromReviewer : undefined,
      assignees: atTargets.fromConfig.length > 0 ? atTargets.fromConfig : undefined,
      metadata: {
        status,
        findingsCount: findings.length,
        severityHigh: severityCounts.high,
        severityMedium: severityCounts.medium,
        severityLow: severityCounts.low,
        ...(error ? { error } : {}),
      },
    };

    const manager = getNotificationManager();
    await manager.notifyReviewCompleted(context);
    logger.info('审查完成通知已发送', {
      runId: run.id,
      status,
      findingsCount: findings.length,
    });
  } catch (err) {
    logger.warn('审查完成通知发送失败（不影响审查结果）', {
      runId: run.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
