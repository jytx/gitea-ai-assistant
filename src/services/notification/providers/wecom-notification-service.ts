import { BaseNotificationService } from '../base-notification-service.js';
import type { NotificationContext, NotificationMessage } from '../types.js';

type WeComApiResponse = {
  errcode?: number;
  errmsg?: string;
};

export class WeComNotificationService extends BaseNotificationService {
  readonly provider = 'wecom' as const;

  async sendMessage(message: NotificationMessage): Promise<void> {
    if (!this.config.webhookUrl) {
      throw new Error('WeCom webhook URL is not configured');
    }

    const payload: Record<string, unknown> = {
      msgtype: 'text',
      text: {
        content: message.content,
      },
    };

    if (message.atUsers?.length) {
      const mentionedList = message.atUsers.map((u) => (u.toLowerCase() === 'all' ? '@all' : u));
      Object.assign(payload.text as Record<string, unknown>, {
        mentioned_list: mentionedList,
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
      throw new Error(`Failed to send WeCom message: ${response.status} ${response.statusText}`);
    }

    const result = (await response.json()) as WeComApiResponse;
    if (result.errcode !== 0) {
      throw new Error(`WeCom API error: ${result.errmsg || 'Unknown error'}`);
    }
  }

  protected buildIssueCreatedMessage(context: NotificationContext): NotificationMessage {
    return {
      type: 'text',
      content: `📝 新工单已创建\n标题: ${context.issueTitle}\n链接: ${context.issueUrl}`,
      atUsers: context.assignees,
      url: context.issueUrl,
    };
  }

  protected buildIssueClosedMessage(context: NotificationContext): NotificationMessage {
    return {
      type: 'text',
      content: `✅ 工单已关闭\n标题: ${context.issueTitle}\n链接: ${context.issueUrl}`,
      atUsers: context.creator ? [context.creator] : undefined,
      url: context.issueUrl,
    };
  }

  protected buildIssueAssignedMessage(context: NotificationContext): NotificationMessage {
    return {
      type: 'text',
      content: `👤 工单已指派给你\n标题: ${context.issueTitle}\n链接: ${context.issueUrl}`,
      atUsers: context.assignees,
      url: context.issueUrl,
    };
  }

  protected buildPrCreatedMessage(context: NotificationContext): NotificationMessage {
    return {
      type: 'text',
      content: `🔄 新PR等待你审阅\n标题: ${context.prTitle}\n链接: ${context.prUrl}`,
      atUsers: context.reviewers,
      url: context.prUrl,
    };
  }

  protected buildPrReviewerAssignedMessage(context: NotificationContext): NotificationMessage {
    return {
      type: 'text',
      content: `👀 你被指定为PR审阅者\n标题: ${context.prTitle}\n链接: ${context.prUrl}`,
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
    // 企业微信：@ 人放进 atUsers，由 sendMessage 用 mentioned_list 真实 @
    const atTargets = context.reviewers?.length ? context.reviewers : context.assignees;

    let content: string;
    if (isFailed) {
      const errorReason = typeof meta.error === 'string' ? meta.error : '未知错误';
      content = `❌ 代码审查失败\n仓库: ${repo}\n${prLabel}: ${context.prTitle ?? ''}\n失败原因: ${errorReason}\n链接: ${context.prUrl ?? ''}`;
    } else {
      const findingsCount = typeof meta.findingsCount === 'number' ? meta.findingsCount : 0;
      const high = typeof meta.severityHigh === 'number' ? meta.severityHigh : 0;
      const medium = typeof meta.severityMedium === 'number' ? meta.severityMedium : 0;
      const low = typeof meta.severityLow === 'number' ? meta.severityLow : 0;
      const findingSummary =
        findingsCount > 0
          ? `发现问题: ${findingsCount} 个（高 ${high} / 中 ${medium} / 低 ${low}）`
          : '未发现问题';
      content = `✅ 代码审查完成\n仓库: ${repo}\n${prLabel}: ${context.prTitle ?? ''}\n${findingSummary}\n链接: ${context.prUrl ?? ''}`;
    }

    return {
      type: 'text',
      content,
      atUsers: atTargets,
      url: context.prUrl,
    };
  }
}
