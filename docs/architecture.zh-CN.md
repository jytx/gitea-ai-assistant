# 架构原理：模型审核代码的完整过程

> 本文面向项目维护者，剖析 Agent 引擎中「LLM 模型如何参与代码审查」的完整实现链路。
> 面向用户的配置与使用说明，请参阅 [审查引擎](./review-engines.zh-CN.md)。

## 模型在审查中的四种出场

一次审查任务执行（`ReviewAgentEntrypoint.execute`）中，模型最多在 **4 个不同位置** 被调用，职责各异：

| 位置 | 触发场景 | 调用次数 | 代码位置 |
|---|---|---|---|
| ① 主 Agent 循环 | 每轮对话调一次 | N 次（受 `maxTurns` 限制） | `src/agent-kernel/loop/main-agent-runner.ts:108` |
| ② 子 Agent 循环 | 主 Agent `spawn_subagent` 时 | 每个子 Agent 内部独立循环 | `src/agent-kernel/subagents/subagent-runner.ts:176` |
| ③ JSON 修复 | 最终结论 JSON 不合法 | 最多 2 次 | `src/review-agent/review-entrypoint.ts:298` |
| ④ Diff 抽取 | （旁路，不调模型） | 0 次 | `src/review/context/diff-extractor.ts` |

> 增量审查的 diff 抽取完全由 git 命令完成，不经过模型。模型只在①②③出场。

---

## ① 主 Agent 循环：模型的核心战场

这是模型被调用最频繁、最关键的位置。`MainAgentRunner.run()` 维护一个 `while(true)` 循环，每轮向模型发送累积的对话历史。

### 模型每次收到什么

```typescript
// src/agent-kernel/loop/main-agent-runner.ts:108-116
const response = await this.modelClient.chat({
  messages,                  // 累积的对话历史，随轮次增长
  model: input.model,        // 如 'MiniMax-M3'
  temperature: input.temperature,
  maxTokens: input.maxTokens,
  responseFormat: input.responseFormat,
  tools: [...this.toolsByName.values()].map(
    (tool) => tool.definition
  ),                         // 把可用工具的定义传给模型
});
```

`messages` 数组随轮次增长，典型演化过程：

```
第 1 轮：
  [system]  审查指令 + 完整 diff（由 buildReviewPrompt 构造）
  [user]    审查任务描述

第 2 轮（模型在第 1 轮调用了工具）：
  [system]  ...
  [user]    ...
  [assistant] { content: "...", toolCalls: [{ name: "read_file", ... }] }
  [tool]      { toolCallId: "...", content: "{ok:true, value:'文件内容'}" }

第 3 轮（模型继续调工具）：
  ... 不断追加 assistant + tool 消息 ...
```

### 模型看到的关键输入：审查指令

`buildReviewPrompt`（`src/review-agent/review-entrypoint.ts:103-135`）构造模型的第一份「任务书」：

```
You are the main code review agent for Gitea AI Assistant.
Review only the supplied change context and report actionable
correctness, security, reliability, or maintainability findings.
When finished, call submit_review_findings exactly once with
summaryMarkdown and findings. If no issues are found, submit
an empty findings array.

Review run: <runId>
Session scope: pr:owner/repo#123
Repository: owner/repo
Event type: pull_request
PR: 123
Base SHA: abc...
Head SHA: def...

Changed files:
- modified src/foo.ts (+20/-5)
- added src/bar.ts (+100/-0)

Diff:
<完整 diff，超长会被裁剪>
```

两个关键点：

1. **模型一上来就拿到完整 diff 与变更文件清单**——这是它审查的「证据」。
2. **被明确告知**：完成后必须调用 `submit_review_findings` 工具一次。这是模型「交卷」的唯一方式。

### Diff 的 Token 裁剪

当 diff 过长时，`buildReviewPrompt` 会按模型可用预算裁剪：

```typescript
// src/review-agent/review-entrypoint.ts:110-114
const usableBudget = model ? tokenCounter.getUsableBudget(model) : 124_000;
const reservedForPrompt = 4000;                              // 预留给指令本身
const diffBudget = Math.max(1000, usableBudget - reservedForPrompt);
const diff =
  tokenCounter.count(rawDiff) > diffBudget
    ? tokenCounter.clip(rawDiff, diffBudget)                 // 裁剪到预算内
    : rawDiff;
```

> 若 diff 被裁剪，模型会缺少部分变更内容，需要通过 `read_file` / `get_file_patch` 工具按需补取。

### 模型每次返回什么

模型返回 `LLMChatResponse`，核心三块：

```typescript
{
  content: "我先看一下 foo.ts 的上下文...",   // 自然语言（可为空）
  toolCalls: [                                // 工具调用请求（可多个）
    { id: "call_xxx", name: "read_file", arguments: '{"path":"src/foo.ts"}' }
  ],
  finishReason: "tool_calls",                 // stop | tool_calls | length | ...
  usage: { promptTokens, completionTokens, totalTokens }
}
```

Runner 的分支处理（`main-agent-runner.ts:120-160`）：

| 模型返回 | Runner 的处理 |
|---|---|
| `content` 与 `toolCalls` 均空 | 空响应计数 +1，继续下一轮（达上限终止） |
| 有 `toolCalls` | 逐个执行工具，结果塞回 `messages`，继续循环 |
| 无 `toolCalls` 且有 `content` | **视为完成**，状态置 `completed`，`content` 作为 `finalText` 返回 |

---

## 模型与工具的交互：审查的「动作」

模型不是直接吐结论的，它通过**调用工具**去探索代码、最终提交结论。主 Agent 可调用 8 个工具（`src/review-agent/review-entrypoint.ts:319, 330`）。

### 探索类工具（只读，让模型获取信息）

| 工具 | 模型用它来 | 数据来源 |
|---|---|---|
| `list_changed_files` | 查看本次改了哪些文件 | 预计算的 `reviewContext` |
| `get_diff` | 重新获取完整 diff | 预计算的 `reviewContext` |
| `get_file_patch` | 查看某文件的具体改动 | 预计算的 patch |
| `read_file` | 读取工作区**完整文件**（看上下文） | clone 下来的 git 工作区 |
| `search_code` | 全仓库搜索某段代码 | git 工作区 + ripgrep |
| `find_references` | 查找某符号被引用的位置 | git 工作区 + grep |
| `spawn_subagent` | 派一个子 Agent 做专项分析 | 见下文 ② |

### 提交类工具（模型用它「交卷」）

| 工具 | 模型用它来 |
|---|---|
| `submit_review_findings` | **提交最终审查结论**（结构化的 findings + summary） |

模型调用 `submit_review_findings` 时，Runner 不会把结果塞回 `messages`，而是存入 `reviewToolState.submittedReview`（`review-entrypoint.ts:387`），作为最终的审查结论。

> **这正是 `max_tool_calls_reached` 问题曾出现的关键点**：模型倾向先调探索类工具数次，最后才调 `submit_review_findings`。若工具调用预算（`REVIEW_AGENT_MAX_TOOL_CALLS`）过低，模型来不及交卷就被终止。

---

## ② 子 Agent：模型的「分身」

主 Agent 调用 `spawn_subagent` 时，会**新开一个独立的 Agent 循环**。这个循环本身又是一个 `MainAgentRunner`，内部同样会调模型。

```
主 Agent（模型调用 N 次）
  │
  ├─ spawn_subagent("分析 src/auth 模块的安全性")
  │     │
  │     ▼
  │   SubagentRunner.run()
  │     └─ MainAgentRunner.run()   ← 新的循环，新的模型调用
  │          （系统提示词不同，工具受限，独立 session）
  │          └─ 完成后返回 summary 给主 Agent
  │
  └─ 主 Agent 拿到 summary，继续自己的循环
```

子 Agent 与主 Agent 的差异（`subagent-runner.ts:176-185` + `review-entrypoint.ts:137-153`）：

| 维度 | 主 Agent | 子 Agent |
|---|---|---|
| 系统提示词 | `buildReviewPrompt`（含完整 diff） | `defaultSubagentDefinition.getSystemPrompt()` |
| 可用工具 | 全部 8 个 | 仅 `search_code` / `read_file` / `find_references` / `get_file_patch` |
| 是否可 `submit_review_findings` | 是 | **否**（不能直接交卷） |
| 是否可 `spawn_subagent` | 是 | **否**（防止递归） |
| 最大轮次 | `REVIEW_AGENT_MAX_TURNS`（默认 20） | `maxTurns: 4`（定义内写死） |
| Session | 主 session | 独立 child session，深度受 `maxDepth` 限制 |

子 Agent 完成后，其 `finalText` 作为 summary 返回；主 Agent 把这个 summary 当作 `spawn_subagent` 工具的结果塞进自己的 `messages`，继续推理。

> 子 Agent 不可递归 spawn、不可直接提交结论——它的产出是一段**总结文本**，由主 Agent 汇总后统一提交。这是刻意设计，确保结论的唯一性与可追溯性。

---

## ③ JSON 修复：模型给自己擦屁股

当 Agent 循环结束、从 `finalText` 或 `submittedReview` 提取结论时，若 JSON 不合法，会再调模型修复。

位置：`src/review-agent/review-entrypoint.ts:286-311` 的 `repairFindingsWithLLM`。

```
Agent 循环结束 → 拿到 finalText
  │
  ├─ tryParseFinalSubmission(finalText)
  │   ├─ JSON.parse + normalizeSubmission → 成功？用它
  │   └─ 失败 → parseSubmissionFromText（宽松解析） → 成功？用它
  │
  └─ 都失败 → repairFindingsWithLLM（最多 2 次）
       │
       ▼
     [assistant]  <原来的乱七八糟文本>
     [user]       buildRepairPrompt()：
                  "上一次最终结果无法通过 findingResponseSchema 校验。
                   校验错误：<具体错误>。请输出严格 JSON..."
       │
       ▼
     模型返回修复后的 JSON → 再校验 → 成功就用，失败再修（最多 2 轮）
```

`buildRepairPrompt`（`src/review-agent/schema/finding-schema.ts:55-57`）的精妙之处：直接把**校验错误信息**回喂给模型，并给出严格的 JSON 模板。这比盲目重试有效得多——模型明确知道「哪里错了」。

---

## 模型的结论长什么样：Finding Schema

模型最终要产出的结构化结论，由 `src/review-agent/schema/finding-schema.ts:3-18` 的 zod schema 强约束：

```typescript
{
  findings: [
    {
      category: "security" | "correctness" | "reliability" | "maintainability",
      severity: "high" | "medium" | "low",
      confidence: 0.8,                    // 0-1，默认 0.8
      path: "src/auth/login.ts",          // 文件路径
      line: 42,                           // 行号
      title: "SQL 注入风险",
      detail: "用户输入未参数化直接拼接到查询...",
      evidence: "const sql = `SELECT ... WHERE id=${id}`",
      suggestion: "使用参数化查询: WHERE id = ?",
      fingerprint: "..."                  // 去重指纹（可选，系统会补）
    }
  ]
}
```

**校验是强约束**：zod 会拒绝缺字段、错枚举值、非数字 line 等情况——这正是需要 JSON 修复环节的原因。

---

## 模型调用的底层通道：LLM Gateway

模型不会被业务代码直接调用，所有调用都经 `llmGateway`（`src/llm/gateway.ts`）统一代理。

```
MainAgentRunner.modelClient.chat(request)
   │
   ├─ ReviewEngine 注入的实现（src/review/engine.ts:70-79）
   │     const provider = providerRepo.list(true)[0];   // 取第一个启用的 provider
   │     return llmGateway.chatDirect(provider.id, request);
   │
   ▼
llmGateway.chatDirect(providerId, request)
   │
   ├─ withResilience(semaphore, fn, retryOptions)       ← 韧性层
   │   ├─ LLMSemaphore.acquire()                        并发上限（默认 4）
   │   ├─ retryWithBackoff(fn, retryOptions)            重试 + 指数退避（仅 429/5xx）
   │   │     └─ getOrCreateProvider(providerId)
   │   │           ├─ 查 SQLite 拿 provider 配置
   │   │           ├─ secretRepo.get(providerId)        解密 API Key（AES-256-GCM）
   │   │           └─ 按 type 选适配器：
   │   │              · openai_compatible（MiniMax 等走这个）
   │   │              · openai_responses
   │   │              · anthropic
   │   │              · gemini
   │   │
   │   └─ provider.chat(request)                        真正发 HTTP 请求
   │       └─ （openai-compatible.ts:102-132）
   │          构造 OpenAI SDK 参数 → client.chat.completions.create()
   │          → 映射响应：content / toolCalls / finishReason / usage
   │
   └─ LLMSemaphore.release()
```

### 配置 MiniMax-M3 的实际链路

1. 在 Web 管理后台配置 provider：`type = openai_compatible`，`baseUrl` 填 MiniMax 端点，`apiKey` 填你的密钥，`defaultModel` 填 `MiniMax-M3`。
2. 审查时，主 Agent 的 `modelClient`（`engine.ts:70-79`）取第一个启用的 provider。
3. `openai-compatible.ts:91-97` 用 OpenAI SDK 连接 MiniMax（MiniMax 兼容 OpenAI 协议）。
4. 模型返回 → 映射成统一的 `LLMChatResponse` → Runner 处理。

> 所有 Provider 都实现统一的 `LLMProvider` 接口（`src/llm/providers/base.ts`），屏蔽了 4 家协议差异。业务层只跟 `LLMChatRequest` / `LLMChatResponse` 打交道。

---

## 一次完整审查的模型调用时间线（示例）

假设一个改了 3 个文件的 PR，MiniMax-M3 的典型调用过程：

```
[模型调用 #1] 主 Agent 第 1 轮
  输入：system（diff + 3 个文件清单） + user（任务）
  输出：toolCalls: [list_changed_files]
  ↓
[工具] 返回 3 个文件列表

[模型调用 #2] 主 Agent 第 2 轮
  输入：+ 上一轮工具结果
  输出：toolCalls: [read_file(src/auth.ts)]    ← 想看完整上下文
  ↓
[工具] 返回 auth.ts 完整内容

[模型调用 #3] 主 Agent 第 3 轮
  输出：toolCalls: [spawn_subagent("检查 SQL 拼接")]
  ↓
[模型调用 #4] 子 Agent 第 1 轮（独立循环）
  输出：toolCalls: [search_code("SELECT.*\\$")]
  ↓
[工具] 返回匹配行
[模型调用 #5] 子 Agent 第 2 轮
  输出：content: "发现 2 处 SQL 拼接风险..."（无 toolCalls → 完成）
  ↓
[工具结果] summary 返回给主 Agent

[模型调用 #6] 主 Agent 第 4 轮
  输出：toolCalls: [submit_review_findings({ findings: [...], summaryMarkdown: "..." })]
  ↓
[完成] status = completed

  —— 若 submit 的 JSON 不合法 ——
[模型调用 #7] JSON 修复第 1 次
[模型调用 #8] JSON 修复第 2 次（若还需）
```

**共约 6-8 次模型调用**。这也解释了为何工具调用预算需留足余量：光主 Agent 自己就要调 4-6 次工具，加上子 Agent，轻松超过 10 次。

---

## 增量审查：模型如何「只看新增部分」

当同一 PR 推送了新 commit，系统通过「上次审查的 headSha」实现增量审查，模型只看新增 diff。

关键逻辑在 `DiffExtractor.buildContext`（`src/review/context/diff-extractor.ts:42-68`）：

```
PR 第 1 次审查：base = baseSha, head = headSha_1
  → 审查完成后，saveReviewedRef 记录 (baseSha, headSha_1)

PR 第 2 次审查（推了新 commit）：head = headSha_2
  → resolveLastReviewedHead 读出 headSha_1
  → baseSha 被替换为 headSha_1（即「上次审到哪」）
  → git diff 用 headSha_1..headSha_2（两点，仅新 commit 的差异）
```

> `..`（两点）只取新 commit 引入的差异；`...`（三点）会取两边分叉后的全部差异。增量审查用两点，保证模型只见「未审查过的部分」。

---

## 预算配置：控制模型调用的边界

主 Agent 的运行预算从配置读取，对应 Runner 的各项终止条件。详见 `src/config/config-schema.ts` 的 `REVIEW_AGENT_*` 字段：

| 配置项 | 默认值 | 终止状态 | 含义 |
|---|---|---|---|
| `REVIEW_AGENT_MAX_TURNS` | 20 | `max_turns_reached` | LLM 对话轮数上限 |
| `REVIEW_AGENT_MAX_TOOL_CALLS` | 32 | `max_tool_calls_reached` | 工具调用次数上限 |
| `REVIEW_AGENT_MAX_SUBAGENTS` | 6 | （拒绝 spawn） | 子 Agent 数量上限 |
| `REVIEW_AGENT_MAX_EMPTY_RESPONSES` | 2 | `max_empty_responses` | 连续空响应上限 |
| `REVIEW_AGENT_MAX_CONSECUTIVE_TOOL_FAILURES` | 3 | `max_consecutive_tool_failures` | 连续工具失败上限 |

> 强工具调用型模型（如 MiniMax-M3）倾向高频调用探索工具，建议将 `REVIEW_AGENT_MAX_TOOL_CALLS` 适当调大（如 48），避免模型来不及提交结论就被终止。

---

## 总结：模型视角的一句话

> 模型在审查中扮演**决策者**：它拿到 diff 作为证据，通过 `read_file` / `search_code` 等工具主动探索代码上下文，按需 spawn 子 Agent 分工，最终用 `submit_review_findings` 提交结构化结论；若结论的 JSON 不合规，还会被要求自我修复。所有模型调用经 LLM Gateway 统一代理，享受并发控制与自动重试。

## 相关文档

- [审查引擎](./review-engines.zh-CN.md) — 面向用户的引擎配置与使用说明
- [配置参考](./configuration.zh-CN.md) — 环境变量与管理后台设置
