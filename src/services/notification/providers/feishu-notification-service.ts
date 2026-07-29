import * as crypto from 'node:crypto';
import { BaseNotificationService } from '../base-notification-service.js';
import type { NotificationContext, NotificationMessage } from '../types.js';

type FeishuApiResponse = {
  code?: number;
  msg?: string;
};

function parseFeishuResponse(raw: unknown): FeishuApiResponse {
  if (typeof raw === 'object' && raw !== null) {
    return raw as FeishuApiResponse;
  }
  return {};
}

export class FeishuNotificationService extends BaseNotificationService {
  readonly provider = 'feishu' as const;

  async sendMessage(message: NotificationMessage): Promise<void> {
    if (!this.config.webhookUrl) {
      throw new Error('Feishu webhook URL is not configured');
    }

    // 飞书 @ 全体：自定义机器人要在文本里嵌入 <at user_id="all">所有人</at> 标签，
    // 纯文本的 @all 不会真正触发 @。这里把 content 里的 @all 文本替换为飞书标签。
    // （@ 指定用户需要 Open ID，自定义机器人无法通过邮箱解析，故仅支持 @all）
    let text = message.content;
    if (message.atUsers?.some((u) => u.toLowerCase() === 'all')) {
      text = text.replace(/@all\b/g, '<at user_id="all">所有人</at>');
    }

    const payload: Record<string, unknown> = {
      msg_type: 'text',
      content: {
        text,
      },
    };

    if (this.config.webhookSecret) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      Object.assign(payload, {
        timestamp,
        sign: this.generateSign(timestamp, this.config.webhookSecret),
      });
    }

    const response = await fetch(this.config.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error(`Failed to send Feishu message: ${response.status} ${response.statusText}`);
    }

    const result = parseFeishuResponse(await response.json());
    if (result.code !== 0) {
      throw new Error(`Feishu API error: ${result.msg || 'Unknown error'}`);
    }
  }

  private generateSign(timestamp: string, secret: string): string {
    const stringToSign = `${timestamp}\n${secret}`;
    const hmac = crypto.createHmac('sha256', stringToSign);
    return hmac.digest('base64');
  }

  protected buildIssueCreatedMessage(context: NotificationContext): NotificationMessage {
    const atPart = context.assignees?.length
      ? `\n${context.assignees.map((u) => `@${u}`).join(' ')}`
      : '';
    return {
      type: 'text',
      content: `📝 新工单已创建\n标题: ${context.issueTitle}\n链接: ${context.issueUrl}${atPart}`,
      atUsers: context.assignees,
      url: context.issueUrl,
    };
  }

  protected buildIssueClosedMessage(context: NotificationContext): NotificationMessage {
    const atPart = context.creator ? `\n@${context.creator}` : '';
    return {
      type: 'text',
      content: `✅ 工单已关闭\n标题: ${context.issueTitle}\n链接: ${context.issueUrl}${atPart}`,
      atUsers: context.creator ? [context.creator] : undefined,
      url: context.issueUrl,
    };
  }

  protected buildIssueAssignedMessage(context: NotificationContext): NotificationMessage {
    const atPart = context.assignees?.length
      ? `\n${context.assignees.map((u) => `@${u}`).join(' ')}`
      : '';
    return {
      type: 'text',
      content: `👤 工单已指派给你\n标题: ${context.issueTitle}\n链接: ${context.issueUrl}${atPart}`,
      atUsers: context.assignees,
      url: context.issueUrl,
    };
  }

  protected buildPrCreatedMessage(context: NotificationContext): NotificationMessage {
    const atPart = context.reviewers?.length
      ? `\n${context.reviewers.map((u) => `@${u}`).join(' ')}`
      : '';
    return {
      type: 'text',
      content: `🔄 新PR等待你审阅\n标题: ${context.prTitle}\n链接: ${context.prUrl}${atPart}`,
      atUsers: context.reviewers,
      url: context.prUrl,
    };
  }

  protected buildPrReviewerAssignedMessage(context: NotificationContext): NotificationMessage {
    const atPart = context.assignees?.length
      ? `\n${context.assignees.map((u) => `@${u}`).join(' ')}`
      : '';
    return {
      type: 'text',
      content: `👀 你被指定为PR审阅者\n标题: ${context.prTitle}\n链接: ${context.prUrl}${atPart}`,
      atUsers: context.assignees,
      url: context.prUrl,
    };
  }

  protected buildReviewCompletedMessage(context: NotificationContext): NotificationMessage {
    const meta = context.metadata ?? {};
    const isFailed = meta.status === 'failed';
    const repo =
      context.owner && context.repository
        ? `${context.owner}/${context.repository}`
        : context.repository;
    const prLabel = context.prNumber ? `PR #${context.prNumber}` : 'Commit';

    // @ 提示：优先用 reviewers，其次 assignees（engine 层会把配置的 @ 目标放进 assignees）
    const atTargets = context.reviewers?.length ? context.reviewers : context.assignees;
    const atPart = atTargets?.length ? `\n${atTargets.map((u) => `@${u}`).join(' ')}` : '';

    let content: string;
    if (isFailed) {
      const errorReason = typeof meta.error === 'string' ? meta.error : '未知错误';
      content = `❌ 代码审查失败\n仓库: ${repo}\n${prLabel}: ${context.prTitle ?? ''}\n失败原因: ${errorReason}\n链接: ${context.prUrl ?? ''}${atPart}`;
    } else {
      // 成功：展示发现的问题数量与严重度分布
      const findingsCount = typeof meta.findingsCount === 'number' ? meta.findingsCount : 0;
      const high = typeof meta.severityHigh === 'number' ? meta.severityHigh : 0;
      const medium = typeof meta.severityMedium === 'number' ? meta.severityMedium : 0;
      const low = typeof meta.severityLow === 'number' ? meta.severityLow : 0;
      const findingSummary =
        findingsCount > 0
          ? `发现问题: ${findingsCount} 个（高 ${high} / 中 ${medium} / 低 ${low}）`
          : '未发现问题';
      content = `✅ 代码审查完成\n仓库: ${repo}\n${prLabel}: ${context.prTitle ?? ''}\n${findingSummary}\n链接: ${context.prUrl ?? ''}${atPart}`;
    }

    return {
      type: 'text',
      content,
      atUsers: atTargets,
      url: context.prUrl,
    };
  }
}
