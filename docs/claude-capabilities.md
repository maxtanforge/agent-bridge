# Claude 原生能力接入

Bridge 使用现有 Claude ACP Adapter，不额外部署意图分类 LLM。能力以当前进程协商结果为准；协议与 Adapter 版本升级后需重新运行 stdio fixture 和真实会话验收。

## 架构边界

```mermaid
flowchart LR
  F[飞书消息与资源] --> B[Bridge 鉴权与去重]
  B --> C[保留命令与原生能力控制]
  B --> Q[FIFO 任务调度]
  C --> I[交互请求管理]
  C --> S[事件状态投影]
  Q --> R[ACP Runtime]
  I <--> R
  R --> A[Claude Code]
  R --> S
  B --> D[SQLite 会话归属和任务结果]
```

- `bridge.ts`：任务接纳、队列、互斥、执行截止时间、结果投递和闲置回收。独占范围包括附件准备、模型执行、必要的进程清理和终态落库。最终投递可与下一项任务执行重叠。
- `commands.ts`：统一识别保留命令；其他 slash 指令在 prompt 边界执行，独立任务可用 `/queue /原生命令`。
- `agent-features.ts`：原生能力命令的应用层，连接会话偏好、事件快照、问题与任务引导，不创建第二套任务队列。
- `agent-state.ts`：只保存有界的命令、工具标题/状态、计划、用量和配置快照；不保存工具原始参数、结果或思考文本。最近状态最多保留 128 个会话，重启后重新协商。
- `task-feedback.ts`：合并正文和 ACP 活动的更新。5 秒无可见回复时补状态。飞书卡片在出现正文前展示活动摘要，开始输出正文后持续追加正文，可用 `/status` 查看当前活动。提问通过独立消息送达。工具按 ID 合并，最多保留 30 项，优先淘汰已结束记录；活动工具超限时淘汰最旧记录。`/tools` 优先展示运行中的工具，等待回答时 `/status` 会同时显示待答数量。反馈投递有界。`session/prompt` 的停止原因是任务终态依据，历史回放和已结束任务的事件不会触发新进度。
- Adapter 提供会话标题时，Bridge 将其保存在所属会话历史中。任务交付摘要收录已完成工具的结构化 diff，工作区内使用相对路径，工作区外只显示文件名。
- `interactions.ts`：问题编号、字段校验、回答一次性消费与取消；不把回答作为新的 prompt。
- `runtime.ts`：ACP v1 协商、请求、事件、原生配置及进程生命周期。扩展接口仅在能力可用时调用。
- `runtime-config.ts`：读取部署者指定的 MCP 和执行限制，不接受任意 SDK 参数透传。
- `store.ts`：会话映射、历史归属、偏好、消息去重和任务结果。历史列表从 Bridge 记录查询，不扫描共享 Claude 目录。

## 已接入的交互

完整命令列表与用户可见行为以[使用与运维指南的命令表](usage.md#命令)为准，本节只说明原生能力侧的语义和边界。

管理查询、回答、跳过和引导不占队列容量。意外工具权限请求仍拒绝，不与普通问题混为一谈；计划模式的 ExitPlanMode 审批是唯一例外，入口和执行方式见[命令表](usage.md#命令)。

问题的回答格式见[命令表](usage.md#命令)。唯一待答请求可直接聊天回答；多个请求可回复对应提问消息或用编号选择。原生 Other 字段支持自定义答案及选择加备注；多字段支持修改、跳过非必填项和提交前核对。回复草稿、核对摘要和 /questions 提醒也关联原请求；最近 1024 条平台消息关联保存在内存，已识别的过期回复不会变成新任务。超长分片问题、平台未提供精确父消息 ID 或重启后的旧消息不保证关联，仍可用显式编号。Bridge 按 schema 校验，不增加 LLM 分类；每个请求最长十分钟且受任务总时限约束，编辑不延长时限。

本人任务执行中的普通输入默认 steering；待答表单优先，`/queue <内容>` 显式创建独立任务。`conversation-inputs.ts` 为当前任务维护最多 20 条待投递补充，准备期间和连续补充串行处理，取消一并释放。`injected` 确认投递，`promptRequired` 在当前任务内、同一会话自动继续下一轮；超时和断线不自动重发。原生 slash 命令走 prompt，不注入 steering。缓冲只在内存中，异常结束未投递项会在结果中说明。

## 原生项目扩展

飞书图片、文本文件和 PDF 既可作为新任务，也可补充本人正在执行的会话；等待表单时仍需文字回答。下载使用原消息 ID 和资源 key，图片最多 5 MiB、文本最多 256 KiB、PDF 最多 10 MiB，校验图片签名、UTF-8 和 PDF 魔数，不写工作区。下载后再次检查取消状态；图片需协商 image 能力，PDF 需协商 embeddedContext 能力并以 resource 内容块发送，由 Adapter 转为 document 块交给 Claude。仅支持 PNG/JPEG/GIF/WebP、UTF-8 文本和 PDF，不解析 Office、压缩包、音视频或 post 内嵌附件。已有机器人需补充 im:message:readonly 并发布权限。

Adapter 保留原生 `user/project/local` 设置加载来源，因此项目的 `CLAUDE.md`、`.claude/rules/`、`.claude/skills/`、`.claude/agents/`、Hooks 和已配置插件继续由 Claude 管理。Bridge 不复制这些配置，不自动安装插件，不承诺每个交互式终端命令都能在 ACP 中执行。原生命令以 `/commands` 列表为准；Bridge 保留命令优先。

这些项目配置和原生自动记忆属于共享工作区，不能用于保存某个飞书用户的私密信息。聊天上下文的归属隔离不等于项目文件、插件或原生记忆隔离。

会话绑定在资源回收后保留，过期绑定随数据保留期在启动清理时删除。同一任务内连续 prompt 复用运行时，跨任务关闭进程再恢复同一会话。恢复优先协商 session/resume（不重放历史），不支持时使用 session/load；恢复失败不新开上下文执行原输入，保留绑定和未执行文字供重试。四小时为空闲资源清理兜底，实际任务结束即回收；/new 和 /resume 明确控制上下文。释放时先有界尝试协商的 session/close，再终止进程。

## 默认关闭提交署名

Bridge 每次新建或恢复会话时传入这份 SDK 设置。镜像也把同一份配置安装到 `/etc/claude-code/managed-settings.d/10-agentbridge-attribution.json`，供容器内直接运行的 Claude CLI 读取。配置位于数据卷之外，复用已有 `/data` 卷时也会应用。

```json
{
  "includeCoAuthoredBy": false,
  "attribution": { "commit": "", "pr": "", "sessionUrl": false }
}
```

`includeCoAuthoredBy` 用于兼容旧版本，`attribution` 关闭新版的提交署名、PR 署名和会话链接。Bridge 在保留 Claude Code 原生系统提示的基础上补充这项约定，减少恢复会话时从旧上下文沿用署名。镜像的系统级配置优先于卷中对应的用户和项目设置。Git 作者、已有提交和卷中的配置文件保持原样。[Claude Code 设置参考](https://code.claude.com/docs/en/settings-reference#attribution) · [系统级配置](https://code.claude.com/docs/en/managed-settings)

## MCP 与执行限制

可选设置 `CLAUDE_RUNTIME_CONFIG=/data/bridge/claude-runtime.json`。相对路径以所选工作区为基准，Compose 下必须使用容器可访问的文件。配置在启动时校验，`--check` 也会检查但不会连接 MCP 或调用模型。修改后重新创建容器。

```json
{
  "mcpServers": [
    { "name": "docs", "type": "http", "url": "https://example.invalid/mcp", "headers": [] }
  ],
  "maxTurns": 40,
  "maxBudgetUsd": 5
}
```

这是结构示例，URL 需要替换为实际服务。支持 ACP 的 stdio（command/args/env）、HTTP 和 SSE 格式，最多 20 个不重名服务器；文件上限 64 KiB。凭据可放在 env/headers 中，但文件应限制读取权限，错误日志和聊天不回显配置内容。未配置时保留 Claude 原生项目设置。

maxTurns 和 maxBudgetUsd 交由原生运行时执行。费用是 Claude 的估算而非网关实际账单，不能视为绝对精确的计费上限。没有配置时不人为加入预算或轮数限制。MCP OAuth 浏览器登录流程尚未桥接；需要交互授权的服务应先在部署环境完成授权。

## 仍需单独接入或验收

Bridge 在同一任务内跟踪 Claude 原生的后台子 Agent 和后台命令。适配器通过 ACP 转发 Claude SDK 的任务启动、终态和会话空闲事件。主回复可先显示，后台活动和后续汇总结束后才关闭运行时。后台工作受原任务时限约束，状态可通过 `/status` 查询，`/bg` 可查看并单独停止其中一个后台任务（`_session/async_task/stop`），`/cancel` 取消整个任务。已知限制：Bridge 声明了 AIR `asyncTasks` 能力后，Adapter 会以 `session/update` 推送 `async_task_*` 更新，而当前 ACP SDK 的 schema 尚不认识这些更新类型，客户端会丢弃并输出一行 `-32602` 日志；功能不受影响（列表来自原始 SDK 消息旁路），SDK 收编这些类型后噪音消失。会话 fork、检查点恢复、结构化 JSON 结果专用展示、worktree 并行及插件安装管理尚未提供 Bridge 命令。

原生子 Agent 可由 Claude 使用，其父任务内的工具事件按运行时提供的内容展示；没有开启多个 Bridge 任务并发写共享工作区。自动上下文压缩由 Claude 管理；用户可将运行时公布的 `/compact` 作为普通任务提交，它可能产生模型调用。

自动测试覆盖 stdio 协议与模拟飞书传输，尚未验证真实模型对新模式、MCP、图片和问题的组合行为。真实飞书附件权限、原生设置生效和模型能力需部署后验收，不把模拟测试当作生产验收。
