import { randomBytes } from 'node:crypto';
import { settingsRepo } from '../db/repositories/settings-repo';
import { CONFIG_FIELDS, type ConfigFieldMeta } from './config-schema';

// ---------------------------------------------------------------------------
// Config shape (matches default export of src/config/index.ts)
// ---------------------------------------------------------------------------

export interface AppConfig {
  gitea: {
    apiUrl: string;
    accessToken: string;
    /** Webhook 公网回调地址。留空时由请求层从访问来源推断（仅本地开发可用）。 */
    reviewWebhookPublicUrl: string | undefined;
  };
  notification: {
    feishu: {
      enabled: boolean;
      webhookUrl: string | undefined;
      webhookSecret: string | undefined;
    };
    wecom: {
      enabled: boolean;
      webhookUrl: string | undefined;
    };
    /** 审查完成通知的 @ 目标（逗号分隔邮箱 / all / 空）。PR 有 reviewer 时优先用 reviewer */
    reviewNotifyAtTargets: string[];
  };
  app: {
    port: number;
    webhookSecret: string;
  };
  admin: {
    password: string;
    jwtSecret: string;
    giteaAdminToken: string | undefined;
  };
  review: {
    engine: 'agent' | 'codex';
    workdir: string;
    globalPrompt: string | undefined;
    maxParallelRuns: number;
    maxFilesPerRun: number;
    maxFileContentChars: number;
    allowedCommands: string[];
    commandTimeoutMs: number;
    llmMaxConcurrentCalls: number;
    llmRetryMaxAttempts: number;
    llmRetryBaseDelayMs: number;
    agentMainModel: string;
    agentDefaultSubagentModel: string;
    // 主 Agent 运行预算：对应 MainAgentRunner 的各项终止条件，
    // 提取到配置以便针对不同模型灵活调整（详见 config-schema.ts）。
    agentMaxTurns: number;
    agentMaxToolCalls: number;
    agentMaxSubagents: number;
    agentMaxEmptyResponses: number;
    agentMaxConsecutiveToolFailures: number;
    /** 整个审查 Agent 运行的墙钟超时（与单条命令超时 commandTimeoutMs 独立） */
    agentTimeoutMs: number;
    smallMaxFiles: number;
    smallMaxChangedLines: number;
    mediumMaxFiles: number;
    mediumMaxChangedLines: number;
    tokenBudgetSmall: number;
    tokenBudgetMedium: number;
    tokenBudgetLarge: number;
    codexApiUrl: string;
    codexApiKey: string | undefined;
    codexModel: string;
    codexTimeoutMs: number;
    codexReviewPrompt: string | undefined;
  };
}

// ---------------------------------------------------------------------------
// ConfigManager
// ---------------------------------------------------------------------------

class ConfigManager {
  private readonly fieldsMap = new Map<string, ConfigFieldMeta>(
    CONFIG_FIELDS.map((field) => [field.envKey, field])
  );

  private defaultToString(value: string | number | boolean): string {
    if (typeof value === 'string') return value;
    return String(value);
  }

  private getRawValue(key: string): string | undefined {
    // 优先级：DB（Web 后台显式配置）> 环境变量 > defaultValue
    // DB 最高，保证在后台改完即时生效；环境变量次之，便于部署/容器化
    // 场景通过 .env 注入；最后才回退到代码内默认值。
    // 空串统一视为「未配置」，继续回退查找下一层（避免历史空串记录
    // 或 seed 写入的空串屏蔽环境变量）。
    try {
      const fromDb = settingsRepo.get(key);
      if (fromDb !== null && fromDb !== '') {
        return fromDb;
      }
    } catch {
      // DB not initialized yet (e.g. during tests that don't init DB)
      // Fall through to check process.env / defaultValue below
    }

    // 其次读取环境变量（envKey 即环境变量名，如 REVIEW_WEBHOOK_PUBLIC_URL）
    const fromEnv = process.env[key];
    if (fromEnv !== undefined && fromEnv !== '') {
      return fromEnv;
    }

    const field = this.fieldsMap.get(key);
    if (!field || field.defaultValue === undefined) {
      return undefined;
    }

    return this.defaultToString(field.defaultValue);
  }

  getAllRawValues(): Record<string, string | undefined> {
    const values: Record<string, string | undefined> = {};
    for (const field of CONFIG_FIELDS) {
      values[field.envKey] = this.getRawValue(field.envKey);
    }
    return values;
  }

  getCurrent(): AppConfig {
    const values = this.getAllRawValues();
    const portValue = process.env.PORT;
    const parsedPort = portValue !== undefined && portValue !== '' ? Number(portValue) : 5174;
    const port = Number.isFinite(parsedPort) ? parsedPort : 5174;

    const toNumber = (key: string, fallback: number): number => {
      const raw = values[key];
      if (raw === undefined) return fallback;
      const num = Number(raw);
      return Number.isFinite(num) ? num : fallback;
    };

    const toBoolean = (key: string, fallback: boolean): boolean => {
      const raw = values[key];
      if (raw === undefined) return fallback;
      return raw === 'true';
    };

    const toStringArray = (key: string, fallback: string[]): string[] => {
      const raw = values[key];
      if (raw === undefined) return fallback;
      return raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    };

    return {
      gitea: {
        apiUrl: values.GITEA_API_URL ?? 'http://localhost:5174/api/v1',
        accessToken: values.GITEA_ACCESS_TOKEN ?? 'test_token',
        // 留空（trim 后为空串）视为未配置，由请求层从 c.req.url 回退推断
        reviewWebhookPublicUrl: values.REVIEW_WEBHOOK_PUBLIC_URL?.trim() || undefined,
      },
      notification: {
        feishu: {
          enabled: toBoolean('FEISHU_ENABLED', true),
          webhookUrl: values.FEISHU_WEBHOOK_URL,
          webhookSecret: values.FEISHU_WEBHOOK_SECRET,
        },
        wecom: {
          enabled: toBoolean('WECOM_ENABLED', false),
          webhookUrl: values.WECOM_WEBHOOK_URL,
        },
        reviewNotifyAtTargets: toStringArray('REVIEW_NOTIFY_AT_TARGETS', []),
      },
      app: {
        port,
        webhookSecret: values.WEBHOOK_SECRET ?? 'test_webhook_secret',
      },
      admin: {
        password: values.ADMIN_PASSWORD ?? 'password',
        jwtSecret: values.JWT_SECRET ?? 'a-secure-secret-for-jwt',
        giteaAdminToken: values.GITEA_ADMIN_TOKEN,
      },
      review: {
        engine: values.REVIEW_ENGINE === 'codex' ? 'codex' : 'agent',
        workdir: values.REVIEW_WORKDIR ?? '/tmp/gitea-assistant',
        globalPrompt: values.GLOBAL_PROMPT,
        maxParallelRuns: toNumber('REVIEW_MAX_PARALLEL_RUNS', 2),
        maxFilesPerRun: toNumber('REVIEW_MAX_FILES_PER_RUN', 200),
        maxFileContentChars: toNumber('REVIEW_MAX_FILE_CONTENT_CHARS', 40000),
        allowedCommands: toStringArray('REVIEW_ALLOWED_COMMANDS', [
          'git',
          'rg',
          'cat',
          'sed',
          'wc',
        ]),
        commandTimeoutMs: toNumber('REVIEW_COMMAND_TIMEOUT_MS', 120000),
        llmMaxConcurrentCalls: toNumber('LLM_MAX_CONCURRENT_CALLS', 4),
        llmRetryMaxAttempts: toNumber('LLM_RETRY_MAX_ATTEMPTS', 3),
        llmRetryBaseDelayMs: toNumber('LLM_RETRY_BASE_DELAY_MS', 1000),
        agentMainModel: values.AGENT_MAIN_MODEL ?? 'gpt-4.1',
        agentDefaultSubagentModel: values.AGENT_DEFAULT_SUBAGENT_MODEL ?? 'gpt-4.1-mini',
        agentMaxTurns: toNumber('REVIEW_AGENT_MAX_TURNS', 20),
        agentMaxToolCalls: toNumber('REVIEW_AGENT_MAX_TOOL_CALLS', 32),
        agentMaxSubagents: toNumber('REVIEW_AGENT_MAX_SUBAGENTS', 6),
        agentMaxEmptyResponses: toNumber('REVIEW_AGENT_MAX_EMPTY_RESPONSES', 2),
        agentMaxConsecutiveToolFailures: toNumber('REVIEW_AGENT_MAX_CONSECUTIVE_TOOL_FAILURES', 3),
        agentTimeoutMs: toNumber('REVIEW_AGENT_TIMEOUT_MS', 600000),
        smallMaxFiles: toNumber('REVIEW_SMALL_MAX_FILES', 3),
        smallMaxChangedLines: toNumber('REVIEW_SMALL_MAX_CHANGED_LINES', 80),
        mediumMaxFiles: toNumber('REVIEW_MEDIUM_MAX_FILES', 10),
        mediumMaxChangedLines: toNumber('REVIEW_MEDIUM_MAX_CHANGED_LINES', 400),
        tokenBudgetSmall: toNumber('REVIEW_TOKEN_BUDGET_SMALL', 12000),
        tokenBudgetMedium: toNumber('REVIEW_TOKEN_BUDGET_MEDIUM', 45000),
        tokenBudgetLarge: toNumber('REVIEW_TOKEN_BUDGET_LARGE', 120000),
        codexApiUrl: values.CODEX_API_URL ?? 'https://api.openai.com/v1',
        codexApiKey: values.CODEX_API_KEY,
        codexModel: values.CODEX_MODEL ?? 'o3',
        codexTimeoutMs: toNumber('CODEX_TIMEOUT_MS', 300000),
        codexReviewPrompt: values.CODEX_REVIEW_PROMPT,
      },
    };
  }

  async setOverrides(updates: Record<string, string>): Promise<void> {
    for (const [key, value] of Object.entries(updates)) {
      const field = this.fieldsMap.get(key);
      if (!field) {
        continue;
      }

      if (value === '') {
        settingsRepo.delete(key);
      } else {
        settingsRepo.set(key, value, field.sensitive);
      }
    }
  }

  async resetKeys(keys: string[]): Promise<void> {
    for (const key of keys) {
      settingsRepo.delete(key);
    }
  }

  getSource(envKey: string): 'default' | 'db' {
    try {
      return settingsRepo.get(envKey) !== null ? 'db' : 'default';
    } catch {
      return 'default';
    }
  }

  seedDefaults(): void {
    if (settingsRepo.listAll().length > 0) {
      return;
    }

    for (const field of CONFIG_FIELDS) {
      let value: string | undefined;

      if (field.envKey === 'JWT_SECRET' || field.envKey === 'WEBHOOK_SECRET') {
        value = randomBytes(32).toString('hex');
      } else if (field.envKey === 'ADMIN_PASSWORD') {
        value = 'password';
      } else if (field.defaultValue !== undefined && field.defaultValue !== '') {
        // 空串 defaultValue 不写入 DB，否则会屏蔽环境变量
        // （如 REVIEW_WEBHOOK_PUBLIC_URL 留空时应回退到环境变量或请求推断）
        value = this.defaultToString(field.defaultValue);
      }

      if (value !== undefined && value !== '') {
        settingsRepo.set(field.envKey, value, field.sensitive);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

export const configManager = new ConfigManager();
