# AgentBridge 实现设计

本文描述仓库当前实现，行为以关联源码和测试为依据。使用、命令与排障见[使用与运维指南](usage.md)，部署操作见[部署指南](deployment.md)，环境变量示例见 [.env.example](../.env.example)。设计与代码变更应在同一提交中更新。

## 设计说明

Bridge 的设计可以概括为三条主线：飞书事件进入后先鉴权、去重和命令分流；普通消息优先回答 ACP 提问或补充当前任务，显式排队任务进入串行队列，由 ACP Runtime 驱动 Claude Code 执行；结果先持久化再投递，失败可由 `/result` 取回。跨重启的事实只落在 SQLite，工作区内的任务串行执行，Bridge 本身不承担对话理解或代码规划。

### 架构总览

```mermaid
flowchart LR
  U["飞书用户 / 群聊"] -->|WebSocket 事件| F["feishu.ts<br/>接入与归一化"]
  F --> B["bridge.ts<br/>鉴权 / 去重 / 命令分流<br/>FIFO 队列 / 工作区互斥"]
  B --> C["commands.ts<br/>agent-features.ts<br/>命令与原生能力"]
  C --> ST["agent-state.ts<br/>interactions.ts<br/>事件投影与提问"]
  B --> R["runtime.ts<br/>ACP 客户端"]
  R <--> A["Claude ACP 子进程"]
  A --> GW["模型网关"]
  A --> W["/data/workspace<br/>固定项目"]
  B --> TF["task-feedback.ts<br/>反馈合并 / Typing / 兜底计时"]
  TF --> P["feishu-replies.ts<br/>卡片 / 分片 / 降级"]
  B --> P
  B --> D[("SQLite<br/>/data/bridge")]
  P -->|结果 / 卡片| U
```

`bridge.ts` 是唯一能改变任务状态的调度层；`runtime.ts` 只负责 ACP 协议与进程生命周期；`feishu-replies.ts` 只负责投递与降级。飞书接入、命令解析、事件投影和持久化各自独立，均不持有第二套队列。

### 消息处理流程

```mermaid
sequenceDiagram
  autonumber
  participant U as 飞书用户
  participant F as feishu.ts
  participant B as bridge.ts
  participant C as 命令与原生能力
  participant R as runtime.ts
  participant A as Claude ACP
  participant DB as SQLite
  participant P as feishu-replies.ts

  U->>F: 消息事件
  F->>B: 归一化 Inbound
  B->>B: 白名单鉴权
  alt 保留命令或原生能力命令
    B->>C: 路由并校验
    C-->>U: 状态 / 结果 / 偏好响应
  else 普通文字且有待答问题
    B->>DB: 消息去重
    B->>C: 收集并校验当前问题回答
    C->>R: 完成原 elicitation 请求
  else 普通文字且任务执行中
    B->>DB: 消息去重
    B->>C: 检查本人会话和执行状态
    C->>R: steering 补充当前轮次
    C-->>U: 已投递 / 待继续 / 未确认
  else 空闲输入或显式 queue 任务
    B->>DB: BEGIN IMMEDIATE 写入去重与任务
    alt 工作区空闲
      B->>R: 立即执行
    else 工作区忙
      B->>B: 入队并回执编号
      Note over B: 当前任务结束并保存结果后，队首进入执行
    end
    R->>A: new / resume|load + set_mode + prompt
    A-->>R: 文本、工具、计划、提问事件
    R-->>B: 事件回调
    B->>DB: 保存终态与结果
    B->>P: 投递最终回复
    P-->>U: 卡片或富文本
  end
```

入队回执与执行并行，最终回复等待本任务回执和在途进度；排队等待不计入执行时限。命令、去重键和会话键的细节见[接入与命令](#接入与命令)。

终态与结果落盘失败时停止接收新任务并触发服务停机，尽力投递当前结果及存储失败提示；不能在失去持久化保障后继续修改工作区。部署者需检查磁盘和 SQLite，避免盲目重发已执行任务。

### 任务状态机

```mermaid
stateDiagram-v2
  [*] --> queued: 工作区忙
  [*] --> running: 工作区空闲
  queued --> running: 队首开始执行
  queued --> cancelled: /cancel 编号 或 /cancel all
  running --> completed: end_turn 且已跟踪后台工作结束
  running --> failed: 输出限制 / 模型拒绝 / 未知结束原因 / 异常
  running --> cancelled: /cancel 或执行超时
  queued --> interrupted: 停机或异常退出后重启
  running --> interrupted: 异常退出后重启
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
  interrupted --> [*]
  note right of interrupted: 异常重启保存中断通知，任务不重放
```

`starting`、`executing`、`waiting_background`、`cancelling`、`delivering` 是内存中的 TaskPhase。SQLite 同事务保存终态与结果文本。ACP 回合正常结束、后台活动和会话收尾通过后记为 `completed`；非正常结束保留部分输出和原因，供 `/result` 取回。正常停机时，执行中任务走取消路径记为 `cancelled`，排队任务记为 `interrupted`。

## 运行范围与技术选型

服务通过飞书 WebSocket 接收消息，由外部 Claude ACP 进程执行任务。默认 stream 模式展示短暂 Typing、ACP 活动与正文流式卡片；5 秒无可见反馈时补状态卡。当前仅支持一个飞书应用、一个固定项目、一个服务实例。工作区内的任务串行执行，忙时普通文字默认引导，显式 /queue <内容> 按接收顺序排队，默认最多 20 个等待项。飞书投递可以与下一项执行重叠。

Node.js 运行要求见 [package.json](../package.json) 的 `engines.node`。使用 TypeScript、ACP SDK、飞书 SDK、Pino、Zod 和 Node 内置 SQLite。模块由构造函数注入依赖，不引入 @maxtan/nest-core：当前没有 HTTP 管理接口、Web 鉴权或 Redis 等需要该框架承载的入口。

尚未实现 Git worktree、文件系统隔离、多项目 ACL、多任务并发、其他消息渠道和管理 API。附件支持范围为图片和 UTF-8 文本文件。

## 模块职责

| 模块 | 当前职责 |
|---|---|
| [main.ts](../src/main.ts) | 校验配置和项目路径、组装实例、启动飞书、响应退出信号 |
| [bootstrap.ts](../src/bootstrap.ts)、[feishu-registration.ts](../src/feishu-registration.ts) | 首次扫码注册、凭据持久化、用户白名单绑定、机器人身份查询及终端二维码 |
| [config.ts](../src/config.ts)、[workspace.ts](../src/workspace.ts) | 环境变量校验；通过 realpath 确认固定项目为注册根目录内的现存目录 |
| [feishu.ts](../src/feishu.ts) | 消息归一化、长连接事件与 HTTP 取消 |
| [bridge.ts](../src/bridge.ts) | 用户鉴权、命令、全局任务互斥、会话映射、进度、结果与取消 |
| [agent-features.ts](../src/agent-features.ts)、[commands.ts](../src/commands.ts) | 原生能力应用层与保留命令解析，不拥有队列调度权 |
| [agent-state.ts](../src/agent-state.ts)、[interactions.ts](../src/interactions.ts) | 有界事件投影、独立用户输入请求与校验 |
| [attachments.ts](../src/attachments.ts)、[runtime-config.ts](../src/runtime-config.ts) | 内存附件解码与部署原生配置校验 |
| [runtime.ts](../src/runtime.ts) | ACP stdio 协商、新建/恢复会话、权限模式、prompt 和进程生命周期 |
| [feishu-replies.ts](../src/feishu-replies.ts) | CardKit 流式生命周期、富文本降级、Markdown 分片与续发去重 |
| [task-feedback.ts](../src/task-feedback.ts) | 任务局部反馈合并、可见状态兜底和 Typing 清理；不持有调度权 |
| [task.ts](../src/task.ts) | 任务状态、执行阶段、投递状态、控制命令及执行限制的统一定义 |
| [store.ts](../src/store.ts) | SQLite 去重、任务/结果事务、会话映射和重启恢复 |
| [delivery-error.ts](../src/delivery-error.ts)、[diagnostics.ts](../src/diagnostics.ts)、[timeout.ts](../src/timeout.ts) | 投递错误分类、安全日志字段和有界等待 |

## 接入与命令

### 首次启动与绑定

启动先检查网关/基础配置、项目路径与 Adapter 入口，之后才处理飞书绑定。`--check` 校验已有 App ID，并让 Adapter 执行原生 Claude CLI 的 `--version`；不连接网络、不注册、不写入绑定文件。通过检查后仍须在真实环境验收连接和模型调用。

```mermaid
flowchart TD
  S([启动]) --> V{"配置、项目路径与 Adapter 有效?"}
  V -- 否 --> X[启动失败]
  V -- 是 --> K{"--check?"}
  K -- 是 --> P{"本地绑定状态和原生 CLI 检查通过?"}
  P -- 否 --> X
  P -- 是 --> R1[提示可启动或需要绑定]
  K -- 否 --> M{"存在手动飞书配置?"}
  M -- 是 --> MC{"手动配置完整且 App ID 有效?"}
  MC -- 否 --> X
  MC -- 是 --> R2[使用应用配置建立长连接]
  M -- 否 --> BF{"绑定文件状态"}
  BF -- 不存在 --> QR["打印二维码与授权链接<br/>registerApp 创建应用"]
  BF -- 损坏或未知版本 --> X
  QR --> SV[保存凭据]
  BF -- 已保存 --> CK{"brand 为 feishu<br/>且用户有效?"}
  SV --> CK
  CK -- 否 --> X
  CK -- 是 --> BN{"机器人 open_id 已保存?"}
  BN -- 是 --> R2
  BN -- 否 --> QB["查询机器人 open_id"]
  QB --> R2
```

| 当前绑定状态 | `--check` | 正常启动 |
|---|---|---|
| 无手动配置、无绑定文件 | 成功并提示需要绑定 | 打印二维码，创建新应用 |
| 已保存凭据及白名单用户，仅缺机器人 open_id | 成功并提示需要绑定 | 复用凭据查询机器人，不重新扫码 |
| 完整绑定文件或完整手动配置，且 App ID 有效 | 成功 | 使用已有配置启动长连接 |
| App ID 格式无效、手动字段不全、绑定文件损坏、Lark 记录，或绑定无白名单用户且未显式配置 ALLOWED_USERS | 失败 | 失败，不创建替代应用 |

提示中的“首次正常启动需要绑定”也涵盖仅待查询机器人身份的恢复状态；是否重新扫码由绑定文件是否存在决定。DATABASE_PATH 使用相对路径时，相对于 Bridge 进程 cwd 解析；绑定文件跟随其父目录，与项目 WORKSPACE_ROOT 无关。

任一 FEISHU_APP_ID/FEISHU_APP_SECRET/FEISHU_BOT_OPEN_ID 非空即选择手动模式，必须同时提供这三个字段和非空 ALLOWED_USERS，不能从保存的其他应用补齐白名单用户。否则读取 SQLite 同目录的 feishu-binding.json；不存在时调用官方 SDK registerApp，终端打印二维码和备用验证链接。确认页默认同时提供新建与选择已有应用。设置 FEISHU_SELECT_EXISTING_APP=false 时，SDK 传入 createOnly=true，限定创建新应用。允许选择时，扫码者可改为选择自己名下的已有应用并增量开通同一组 addons（preset=false 的机器人最小基座、六个应用权限：发消息、接收私聊、接收群聊 @、读取消息及附件资源、发送/删除表情回复、CardKit 卡片写入，与消息事件订阅），不申请用户身份权限；选择已有应用时的审批与发布规则以确认页为准。

注册返回的应用凭据和扫码用户身份先写入绑定文件，再通过 tenant_access_token 和 bot/v3/info 获取机器人 open_id。写入采用同目录随机临时文件及 rename，POSIX 权限 0600；不打印 App Secret，文件已排除出 Git 和 Docker 构建上下文。文件包含 version、appId、appSecret、brand，以及可选 ownerOpenId/botOpenId。损坏或未知版本停止启动，不创建替代应用。缺少扫码身份时不开放访问，允许显式 ALLOWED_USERS 补足；有扫码身份时该变量也可覆盖白名单用户。

注册前通过临时探测文件检查绑定目录可写；这不能保证授权成功后磁盘仍可写。只有凭据成功保存后才能保证重启复用。绑定文件的位置随 DATABASE_PATH 的父目录变化，备份包含 App Secret，应按凭据管理；操作侧的恢复与迁移步骤见[使用与运维指南](usage.md#接入飞书)。

设备授权最多等待 10 分钟，注册和身份查询的单次 HTTP 请求上限为 15 秒；SIGINT/SIGTERM 中止启动。registerApp 的官方注册请求通过临时、限定 URL 的 Axios 拦截器附加 AbortSignal，并在结束时移除。注册仅使用平台确认页配置，不额外调用应用管理 API 改写订阅方式或强制发布。平台默认 PersonalAgent 长连接流程及 addons 的生效受平台/租户能力影响；缺权限、待审核或回调方式不符时仍需后台确认。绑定完成不等于真实收发、表情反馈和卡片渲染已经验收。

### 消息处理

实现仅接收 sender_type=user 的事件。群聊要求在 mentions 中包含配置机器人的 open_id，移除对应 mention 占位文本后执行。平台已推送的未 @ 回复，只在 parent_id 精确关联本人提问时进入普通回答流程。ADMIN_USERS 不自动获得普通消息执行权限。白名单与附件类型见[消息规则](usage.md#消息规则)。

原始 content 字符串最多 64,000 个 UTF-16 码元，解析后的 text 最多 16,000 个 UTF-16 码元，长度检查发生在移除 mention 之前。图片和文件事件只先保存资源元数据，鉴权并调度执行后才从飞书下载；流式累计上限为图片 5 MiB、UTF-8 文本 256 KiB、按文件名识别的 PDF 10 MiB，不写入工作区。附件准备最多 30 秒并受任务取消约束。PDF 以 resource 内容块发送，要求运行时协商 embeddedContext 能力，缺失时任务失败并提示。超长、损坏或其他不支持的消息对符合接入规则的白名单用户返回拒绝提示，不截断指令后执行。无效事件、空文本和未获授权消息被忽略。

### 命令路由

命令的完整列表与用户可见行为以[命令](usage.md#命令)为准，本节只说明调度语义。Bridge 保留命令在普通任务接纳前由 `commands.ts` 统一识别并分流：任务、队列、结果、状态、任务历史（/tasks）、重试（/retry）、文件回传（/file）和后台任务（/bg）类命令不进入模型；管理查询、`/answer`、`/skip` 和引导不占队列容量，队列满时仍可执行；`/new` 立即检查当前会话，存在未完成任务时拒绝；`/retry` 把已保存原文的失败任务作为新任务重新接纳（忙时按显式入队处理），普通输入与重试共用同一条接纳路径；`/file` 经 realpath 把读取限制在真实工作区根内并按类型限大小，上传与回传 uuid 由内容派生以支持幂等重试；未识别的 slash 输入按普通输入路由，精确回复本人提问时则交给表单处理；/queue <内容> 提交独立任务，内容不再按管理命令执行。`/result`、`/cancel` 和 `/retry` 接受完整任务编号或会话内唯一的至少 4 位前缀，歧义时拒绝。原生能力命令由 `agent-features.ts` 在能力协商后校验和转换，不创建第二套队列。

状态查询的可见范围和无任务时的回复见[命令](usage.md#命令)。最近输出仅统计非空的 agent_message_chunk 文本，不代表工具心跳，不据此推断停滞或完成百分比。

消息去重键为 JSON 数组 [feishu, account, messageId]，其中 account 为飞书 App ID。会话键为 [feishu, account, chatId, threadId, userId, workspace绝对路径]；没有 threadId 时使用空字符串。同一聊天不同用户使用各自的 ACP 会话，共享项目文件。群聊中的任务结果和 /result 按原消息回复，同一群聊或话题的成员可见。

## 任务与会话生命周期

回复模式由 TASK_REPLY_MODE 控制，默认 stream；三种模式的用户可见行为见[回复方式](usage.md#回复方式)。task-feedback.ts 管理流式合并和 Typing，工具按 ID 合并，等待回答优先于工具状态。stream 在阈值时没有可见反馈则补状态，不推断卡死或完成百分比；兼容 auto 在达到 TASK_BACKGROUND_NOTICE_MS（默认 5 秒，范围 1–60 秒）时通知一次；回执不阻塞模型执行，最终回复等待其有界投递结束；执行结束清除通知计时器，避免迟发“仍在执行”；排队等待不计入该计时。

1. 鉴权后处理控制命令与拒绝输入，独立去重。非显式排队的普通文字优先回答待答问题，否则执行中补充本人当前任务，空闲时进入任务接纳。/queue <内容> 跳过回答与引导，将其内容作为独立任务；单独 /queue 仍是查询。回答和引导仅登记消息去重，不创建任务记录。
2. 正常任务在 BEGIN IMMEDIATE 事务内同时插入去重记录和 running（空闲）或 queued（繁忙）任务。事务失败整体回滚并提示重新发送。队列满时仅消费消息去重键，明确告知未接纳。队列项的 prompt 仅在内存中保留。
3. 事务成功后设置全局 active，启动执行时限计时；按回复模式启动后台通知或流式进度计时器。只有 stream 模式添加 Typing，反馈失败仍继续执行。
4. 每项任务建立运行时并 initialize；同一任务内的连续 prompt 使用同一连接。服务启动后在后台预热一次 Adapter 连接（完成 initialize、不建会话），首个任务直接复用；预热连接闲置十分钟自动回收，预热失败只记录日志，首个任务按需冷启动。协议版本保持 ACP v1，跨任务通过持久化 session ID 恢复上下文。
5. 有会话映射时优先协商 session/resume，其次 loadSession；协商支持 session/status 时先确认转录仍在，确证不存在则解除绑定并提示重新发送（SessionMissingError），不调用 session/new。其余恢复失败抛出 SessionRestoreError，保留映射及本条未执行文字，不调用 session/new 静默替换上下文。
6. 建立权限模式后保存会话 ID，再发送 prompt。当前任务的补充缓冲最多 20 条，按顺序处理；已确认未注入的 promptRequired 输入及原生命令在同一会话进入后续 prompt，继续占有当前工作区锁且不重置总时限。未知投递结果不重发。
7. 收到 end_turn 后，如果本轮有已跟踪的 Claude 后台任务，继续消费事件直到后台终态和会话空闲；后台工作在空闲后静默结束时，5 秒宽限内没有后续汇总即按已收到的终态收敛。成功标记 completed；取消响应标记 cancelled，后台任务失败或停止、达到执行或输出限制、模型拒绝、未知结束原因及执行异常标记 failed；Adapter 以 end_turn 附带 AIR 结构化失败时，按失败类别（登录状态异常、用量限制、上下文耗尽等）呈现原始说明。非正常结束保留部分输出并附原因，供 /result 取回。所有终态均等待运行进程清理。无法向运行进程发信号时停止接受新消息，并保留进程句柄以便再次清理；SIGKILL 已发出后的残留只记录，不阻塞工作区交接。
8. 执行结束后，先清理 Adapter；随后在同一事务中保存终态与最终文本，刷新会话时间并释放工作区。同步将队首 queued 改为 running 并设置 active，保持 FIFO。入队回执与执行并行，最终回复等待本任务的回执及在途进度消息。不同任务的飞书回复可并行投递。队列启动落库或进程清理失败时停止调度并中断剩余队列。Bridge 通知入口停止服务并以非零状态退出，由部署环境重启实例。

所有任务都在后台工作告一段落后收尾：运行时订阅 Claude 后台任务及空闲事件，等待本轮后台工作和后续汇总结束。正常完成的任务把会话与 Adapter 进程一并保留，十分钟内同一会话的下一任务直接复用它（对活会话的 resume 直接返回现有会话，模式与模型偏好照常重放）；换会话、超时或任务未正常完成时先协商 session/close（上限 1 秒）再交接工作区，进程保留，下一任务在同一进程上新建或恢复会话。关闭会话时，未协商 close、连接已断、close 失败或超时，或 Linux 上限时 5 秒后进程组里除 Adapter 外仍有会运行的成员，都退回完整终止，回退本身不停服。强制取消（宽限超时）、闲置回收和停机直接走完整终止。任务之间到达的通知找不到活跃的 run，到不了下一任务。复用活会话的任务，费用按同一会话上相邻两次累计读数之差记录，会话打开期间模型侧的自主活动因此计入同一绑定的下一任务。常驻 Adapter 满 SESSION_IDLE_TIMEOUT_MS 被回收，新任务等待已开始的闲置清理完成。stdout 用于 ACP，stderr 消费但不写业务日志。普通启动协议请求上限三十秒。

会话映射保存 last_used_at；闲置不删除，过期绑定随 DATA_RETENTION_MS 在启动清理时删除，四小时是常驻 Adapter 的空闲回收期限，会话绑定不受影响。/new 显式删除映射，/resume 选择本人历史，旧版无活动时间映射仍需显式恢复。查询和回执不刷新资源闲置计时。管理命令在任务接纳前处理，队列满仍可使用；本人有未完成任务时不能 /new。

TASK_TIMEOUT_MS 默认两小时、最大二十四小时，覆盖初始化、本轮后台任务、后续汇总及补充引起的后续 prompt。正文、补充和用户回答均不延长时限；没有独立的文字静默取消计时器。独立任务 FIFO 排队时间不计入执行时限。队列和补充均不跨服务重启自动重放。

内存阶段使用 TaskPhase：starting（准备）、executing（执行）、cancelling（取消）、delivering（结果发送与清理）；它们独立于 SQLite 中的任务终态。TaskState、DeliveryState、ChatCommand、StopReason 和 TaskLimits 在 task.ts 中集中定义为 as const 对象及派生联合类型；runtime 的免审批模式 ID、飞书回复消息类型、卡片正文元素 id 和投递错误类别同样以模块级常量收敛。不使用 enum 关键字，兼容 Node 直接运行 TypeScript 和 tsconfig 的 erasableSyntaxOnly。数据库中保存的即为这些字符串值。源码注释解释事务、去重、超时和进程清理约束；协议方法名、Zod 字面量和一次性局部字符串保持原样，不追求全部枚举化。

## 持久化与恢复

SQLite 开启 WAL，busy_timeout 为 5 秒。使用 CREATE TABLE IF NOT EXISTS 初始化，并用 PRAGMA user_version 记录迁移。旧数据库缺少 last_used_at 时新增该列。旧行不再隐式恢复，普通任务会创建新会话。

| 表 | 保存内容与语义 |
|---|---|
| messages | 去重键和接收时间；不保存消息正文 |
| sessions | 会话键到 ACP session ID 的映射及 last_used_at 活动时间；闲置不删除绑定，启动清理随保留期删除过期与无时间戳绑定 |
| session_history | Bridge 创建或恢复过的会话 ID、所属会话键和最近使用时间；只在所属用户/聊天/话题内列出 |
| session_preferences | 会话键对应的 model、effort、mode 偏好，运行时验证支持后生效 |
| tasks | 任务 ID、会话键、消息去重键、状态、时间、执行进度快照（最近 10 个工具与至多 20 个改动文件，节流 1 秒写入）和任务原文 prompt（/tasks 预览与 /retry 使用，随任务行按保留期清理）；新建进入 running 或 queued |
| results | 任务 ID、最终发送文本、pending/sent/failed 投递状态、投递轮次数 attempts |

tasks 使用 queued/running/completed/failed/cancelled/interrupted。启动在同一事务内将遗留 queued/running 任务改为 interrupted，刷新 at 并为缺少结果的任务保存中断通知。running 通知引用该任务最后写入的进度快照（中断前最近操作与已改动文件），queued 通知说明任务未执行。中断通知和遗留 pending 结果的投递状态均标记为 failed，供 /result failed 取回。启动时不自动重放任务或补发结果。正常停止时先从内存移走全部等待项并同步记录 interrupted 结果，再尽力发送通知。取消排队任务保存 cancelled 结果。

/result 按会话键和结果写入顺序查询最近已保存结果，可能是当前运行任务之前的结果；取消较晚提交的排队任务不会遮住随后完成的当前任务答案。带任务编号时按同一会话键精确查找；failed 按写入顺序查找投递失败的结果。每次完整结果投递结束后 attempts 加一，含用户重取。任一次投递成功即保留 sent 状态。回复正文与任务终态同事务保存（会话恢复附注仅用于本次任务投递）；若数据库不可写，则记录错误并尽力发送，不能保证结果持久化。

SQLite 不保存完整模型历史；Adapter 历史目录需另行持久化。启动标记中断后按 DATA_RETENTION_MS（默认三十天）清理 messages、tasks、results、session_history 和 sessions 中的过期绑定（无时间戳绑定一并删除）；tasks/results 按最后状态变更计时，保留任务的去重键一并保留。运行期间按固定间隔（24 小时）重复同一次清理，失败只记录日志。清理仅保留 session_preferences；未过期的当前会话映射由 /new 显式解除。去重键清理后再次送达的旧事件可能重新接纳。

无时间戳旧会话在升级时迁移到 session_history（历史保留期从迁移时间起算）并解除旧映射；这些会话需通过 /resume 显式选择，过期后从历史中清理。

## 权限约束

new/resume/load 均传入 _meta.claudeCode.options.allowDangerouslySkipPermissions=true。默认返回会话必须声明支持 bypassPermissions，并成功响应 session/set_mode(bypassPermissions)，之后才允许 prompt。用户显式 /mode plan 时要求支持并确认 plan 模式，不退回执行模式。缺少模式、设置失败或运行时切换到非请求模式时终止任务，不退回逐条手动审批。模型及 effort 按原生配置选项验证。ACP 会话和容器内 CLI 共用署名配置，关闭提交、PR 的自动署名及会话链接。Bridge 另向 Claude Code 的原生系统提示追加默认省略署名的约定，覆盖新建与恢复会话。

此部署采用 Claude Code 免审批执行：白名单用户启动的任务可直接在容器用户权限下读写文件和执行命令。Bridge 不逐条代点允许；意外收到 session/request_permission 时直接 cancelled，不发送卡片或等待审批，取消文案点名被拒的工具。唯一例外是计划模式：Claude 调用 ExitPlanMode 时，Bridge 把计划正文单独发到聊天，并以编号提问收集批准或继续规划；批准 exit-plan-bypass 后 Adapter 合法地切换权限模式，运行时接受这次模式更新并把会话偏好切回执行模式，跳过或超时则结束本轮任务，不代用户继续规划。Bridge 不提供客户端文件/终端 ACP 能力，读写和命令由 Agent 自身工具执行。cwd 不是沙箱，所有用户必须获授权访问容器可读写的资源。

普通信息问题通过 elicitation/create 处理，不作为工具授权。每个请求绑定用户会话和请求编号，平台父消息 ID 与提问、草稿、核对摘要关联。群聊的提问、回复入口和等待提示指引用户 @机器人。平台已推送的未 @ 消息须精确关联本人问题，才进入普通回答流程。已识别的过期回复会在引导和任务接纳前被拦截，包括通常作为普通输入的 slash 指令。已明确发给机器人的保留命令和显式 `/queue` 保持优先。表单支持字段校验、选项加备注、多项修改、部分跳过和核对提交；完整 JSON 可直接提交。请求超时、取消或任务结束释放等待。

## 取消与进程清理

/cancel 和任务超时设置取消标记、中止正在进行的 open；已获得 session ID 时发送 ACP cancel。即使 Agent 正常返回 cancelled，也会执行 stop。超过 CANCEL_GRACE_MS 后仍未完成执行则强制 stop。

stop/open 等待同一轮清理 Promise；空 stop 不缓存结果，清理结束或失败后重置 Promise。只有清理成功才清空进程句柄，防止失败后无法再次终止旧进程。

完整终止在以下情况发生：强制取消的宽限超时、闲置回收、停机、`open()` 失败，以及会话级收尾的回退。序列如下。

先关闭 Adapter 的标准输入，最多等待 2.5 秒：stdin EOF 让 Adapter 正常退出；session/close 已结束 CLI 的输入。Adapter 存活期间 SDK 在 EOF 后先等 2 秒才向 CLI 发信号，这段时间只等待、不抢先向整个进程组发信号；Adapter 退出时，SDK 的退出钩子会向仍在运行的 CLI 发 SIGTERM。POSIX 启动独立进程组，存活以进程组内是否还有会运行的成员为准：Linux 读取 /proc，僵尸和已退出的进程不算存活，结果因此不依赖 PID 1 何时回收；其它 POSIX 回退到 kill(-pgid, 0)。组长退出不代表进程组消失。组仍存活时发送 SIGTERM，最多等待 1.5 秒；仍存活则 SIGKILL，再最多等待 1.5 秒。信号操作仅忽略 ESRCH，其他错误传播并停止服务。SIGKILL 发出后仍有成员的视为清理完成：它们已收到致命信号，不会再执行代码，Bridge 以 runtime-cleanup 阶段记录其 pid、状态和进程名。Windows 使用相同的有界等待确认 Adapter 主进程退出，但不保证其工具子进程被终止。

收到 SIGINT/SIGTERM 后先关闭飞书长连接，再取消任务、停止 Adapter、等待任务收尾并关闭数据库。执行完成与消息投递完成分别等待，避免取消流程等待自己的最终发送。系统没有独立的全局停机截止定时器；compose 的 stop_grace_period 为 45 秒。

## 输出、投递与诊断

只转发 agent_message_chunk 的文本，不转发内部思考内容。客户端声明 session.notices 后，Adapter 的 Advisory 提示（如 API 重试、MCP 启动失败）以 notice 更新送达，仅在无活动工具时作为状态行展示，不混入回答正文。输出缓存保留末尾 24,000 个 Unicode 码点，超限时在正文前加截断提示；最终保存相同文本。stream 模式下每 250 毫秒至多提交一次累计快照，新输出在上次更新进行中合并，不并发修改卡片；最终结果等待在途进度结束后投递，避免旧进度覆盖最终内容。不附带任务 ID 或原始 stopReason；取消或非正常结束响应保留部分输出时，会附明确的原因提示。

首次有正文、ACP 活动、兜底状态或最终结果时调用 cardkit.v1.card.create 创建 card_json，schema=2.0、config.streaming_mode=true，body 包含 element_id=content 的 Markdown 元素。通过 im.message.reply 发送 msg_type=interactive 的卡片引用，再调用 cardkit.v1.cardElement.content 更新文本，以递增 sequence 和独立操作 UUID 控制顺序。正文出现前展示活动摘要。之后只发送可继续追加的累计正文预览，最多取开头 3,000 个码点，避免状态变化、换行分片及缓存截断反复替换已显示的正文。最终结果写入首片后清除单独的后台状态，再调用 card.settings 关闭 streaming_mode，并设置最多 100 个码点的摘要。清除后台状态遇到可重试错误时，在当前投递窗口内以相同的 sequence 和 UUID 再尝试一次。清理仍失败时保留已确认的首片，继续关闭卡片并投递剩余分片或终态提醒。关闭失败时记录日志，任务清理阶段再以 3 秒窗口尝试关闭。卡片状态保存在当前任务内存中。

最终结果每片最多取 3,000 个原文码点，优先在后半段换行处切分。常见反引号或波浪线代码围栏跨段时补齐闭合与重新打开标记，保留原文。首片替换同一卡片的预览，余下分片按序发送 post，内容为 zh_cn.content 中的 md 元素。控制回复和 /result 也使用该富文本路径。分片限制及围栏上限使序列化内容低于 28,000 字节，极长表格或行内标记跨段可能影响格式。模型输出中的 at 标签前缀会转义，避免解析为飞书群成员通知。

CardKit 创建或正文更新失败，或卡片引用发送被 API 明确永久拒绝时，本任务停止尝试流式更新，进度阶段只发一次执行回执，最终通过 post 投递完整已保存回复；若已有预览则先尝试关闭旧卡片。卡片引用发送结果不明确或被限流时保留 card_id，重试使用相同 UUID 与引用内容，不立即另发富文本，以免出现重复回复。后续富文本分片使用稳定 UUID，并在任务内记录已确认的分片，重试从未确认分片继续。达到反馈阈值且已有进度卡的任务，最终仅原位更新首片时另发一次简短终态提醒，使用稳定 UUID 去重；有结果分片或降级结果新消息时不再提醒。Bridge 不在渠道失败后另发整份结果；未送达内容可用 /result 主动取回。

默认 stream 模式在原消息上添加一次 Typing，与模型启动并行，卡片或降级回执送达后移除，结束/失败/取消时兜底清理，迟到添加也清理，不循环重加；添加和移除分别最多等待 3 秒，失败只记录脱敏日志。需要 im:message.reactions:write_only，CardKit 另需 cardkit:card:write；已有应用由管理员补充并发布，新扫码申请这两项。进程异常退出或远端清理失败可能遗留表情或流式状态。

最终投递遇到可恢复网络错误/限流最多尝试 3 次，卡片与富文本共用 15 秒窗口；进度单次投递窗口最多 3 秒；失败后按 1、2、4 秒退避，最多自动重试 3 次，期间合并最新快照，任务结束时取消待重试计时器；预算耗尽后新的活动或正文可再次触发投递，下一快照可继续未完成的卡片引用发送。CardKit 创建/正文更新异常优先降级，关闭异常不将已接受的结果标为未送达。每个 HTTP 请求上限 10 秒，由独立 HTTP 实例通过 AsyncLocalStorage 接收当前 AbortSignal；过期窗口不继续发送余下分片。重试不重放 Agent prompt。交互路径参考 OpenClaw 的 [streaming-card.ts](https://github.com/openclaw/openclaw/blob/main/extensions/feishu/src/streaming-card.ts) 和 [reply-dispatcher.ts](https://github.com/openclaw/openclaw/blob/main/extensions/feishu/src/reply-dispatcher.ts)，不表示已实现其所有渠道能力。

扫码时优先输出授权链接。日志二维码使用 L 纠错级别降低密度，每个模块占两个字符宽、一行高，不使用半格字符。每行独立设置 ANSI 黑色前景/亮白背景，深色模块同时设置黑背景并输出实心块，浅色模块输出两个空格；颜色变化处切换背景，行尾重置。四模块留白明确为白色，不依赖深色主题。剥离 ANSI 后仍保留字符图案，但不能保证主题对比度；查看器行距、字体和自动换行也可能破坏扫描，因此不声称日志图案适用于所有 Portainer 版本。

同时生成 SQLite 同目录的 feishu-qr.svg（M 纠错级别、固定黑白及四模块留白），不受日志渲染影响，注册结束后尝试删除。图片写入失败时仍可使用链接和字符二维码。日志使用无 ANSI 转义码的半块字符二维码，并提供授权链接。日志提示关闭时间戳和自动换行。

日志记录任务 ID、阶段、安全错误类别/代码和投递分类，未知错误附带脱敏截断的单行错误消息（URL 参数与疑似凭证打码）；不输出堆栈、请求头、prompt 或环境变量。首次注册还会向标准输出打印有时效的授权二维码和链接，能够访问日志的人可使用该链接，应限制首次启动日志的访问。

飞书 Client/WSClient 使用静默 logger，EventDispatcher 仍使用 SDK 默认日志。Feishu.start 校验 App ID 格式后等待 onReady，首次连接最多等待 30 秒；SDK 启动拒绝、onError 或超时均关闭连接并拒绝启动。main 仅在就绪且未收到退出信号后记录 AgentBridge started。运行期间的终止性 onError 记录固定脱敏错误，关闭连接，触发 main 停机并将退出码设为 1；Compose 可据此重启。可恢复断线由 SDK 重连，并记录重连中/已恢复日志；重连中持续超过 FEISHU_DISCONNECT_LIMIT_MS 时看门狗主动停机退出。stop 会拒绝尚未完成的启动等待，关闭后的迟到就绪回调被忽略。就绪仅证明 WS 已连接，不证明应用消息权限及事件订阅正确，仍需实际收发验收。

## 配置契约

配置来源为进程环境；开发/启动脚本支持加载本地 .env。Docker Compose 在 environment 中逐项映射可传入的变量，只写名称、不带默认值，取值来源为 shell、项目目录的 .env 或 Portainer Stack 变量；未设置的变量不进入容器，由程序默认值生效，因此默认值只存在于配置 schema，Compose 文件和 .env.example 不再重复它们。`AGENTBRIDGE_DATA_DIR`、`WORKSPACE_ROOT`、`DATABASE_PATH`、`CLAUDE_CONFIG_DIR` 不经 Compose 传入：镜像自带数据目录，其余路径由 Bridge 推导，`.env` 里为本地 Node 设置的路径不会影响容器。`TZ` 和 npm 源在镜像中同样有预设，这两项在 Compose 中保留相同的默认值。设置 AGENTBRIDGE_DATA_DIR 后，工作区、数据库和 Claude 配置目录都从它推导。ANTHROPIC_BASE_URL 选填，非空时校验 HTTP(S) URL。Runtime 将空白网关地址从子进程环境中移除。其余模型变量经白名单透传，凭证和模型是否可用由实际请求验证。

| 变量 | 默认值/要求 |
|---|---|
| FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_BOT_OPEN_ID | 默认不填写，首次扫码后保存；手动模式三项必须同时提供，App ID 为 `cli_` 后接 16 位十六进制字符；空白保持扫码模式 |
| FEISHU_APP_NAME | 首次扫码创建的预设名称，默认 AgentBridge；去除首尾空白，空值使用默认值；不修改已有应用 |
| FEISHU_SELECT_EXISTING_APP | 接受 true/false，默认 true。首次扫码可选择已有应用并增量授权，设为 false 时仅允许新建 |
| ALLOWED_USERS | 逗号分隔 open_id；自动模式默认扫码者，手动模式必须至少一个 |
| ADMIN_USERS | 默认空列表；管理员也需在 ALLOWED_USERS 中 |
| AGENTBRIDGE_DATA_DIR | 镜像提供的数据卷根目录，Docker 默认 /data；设置后 WORKSPACE_ROOT、DATABASE_PATH、CLAUDE_CONFIG_DIR 从它推导，显式设置的值优先；本地 Node 不设置 |
| WORKSPACE_ROOT | 本地 Node 必填，取消 .env.example 中的注释并设置已存在的绝对目录；相对路径由 Bridge 进程 cwd 解析。Docker 由数据目录推导为 /data/workspace |
| WORKSPACE_PROJECT | 默认 .，解析后的目录必须存在且位于 WORKSPACE_ROOT 内；用于选择 /data/workspace 内的项目 |
| DATABASE_PATH | 本地默认 data/agentbridge.db，Docker 由数据目录推导为 /data/bridge/agentbridge.db |
| DATA_RETENTION_MS | 默认 2592000000（30 天）；范围 86400000–31536000000；启动时清理更早的去重、任务、结果、会话历史与会话绑定行 |
| TASK_TIMEOUT_MS | 默认 7,200,000（2 小时）；范围 1,000–86,400,000；可通过环境变量覆盖 |
| TASK_REPLY_MODE | 默认 stream：短暂 Typing、ACP 活动与正文流式卡片；auto 兼容短任务直接返回、长任务通知一次；background 始终先回执 |
| TASK_BACKGROUND_NOTICE_MS | stream 可见反馈兜底和终态提醒阈值 / auto 通知延迟，默认 5000；可设 10000，范围 1000–60000；从实际执行开始计时 |
| SESSION_IDLE_TIMEOUT_MS | 默认 14400000（4 小时）；范围 60000–604800000；常驻 Adapter 的空闲回收期限；正常完成的任务保留会话十分钟，其余任务结束关会话；满期限回收进程，保留会话绑定 |
| CLAUDE_RUNTIME_CONFIG | 可选 JSON 文件路径，支持 mcpServers/maxTurns/maxBudgetUsd；相对工作区解析；不回显凭据 |
| CANCEL_GRACE_MS | 默认 5,000；范围 100–30,000 |
| QUEUE_PER_SESSION_LIMIT | 单会话等待队列上限，默认 5；范围 1–20；超出时本条不接收且消费去重键 |
| FEISHU_DISCONNECT_LIMIT_MS | 飞书长连接停留在重连中的上限，默认 600000（10 分钟）；范围 60000–3600000；超过后服务主动退出交给部署环境重启 |
| ANTHROPIC_BASE_URL | 选填 HTTP(S) 网关基址。缺失或为空白时交由 Claude 解析路由，非空但格式错误时拒绝启动 |
| ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY | Bridge 不校验是否设置；按网关选择 Bearer 或 x-api-key 凭证 |
| ANTHROPIC_MODEL | Bridge 不校验是否设置；部署时填写网关可用的主模型 ID |
| ANTHROPIC_DEFAULT_SONNET_MODEL / ANTHROPIC_DEFAULT_OPUS_MODEL / ANTHROPIC_DEFAULT_HAIKU_MODEL | 可选模型别名映射；仅主模型变量不能保证所有子任务使用同一模型 |
| ANTHROPIC_DEFAULT_FABLE_MODEL | 使用 fable 别名时可配置的模型映射；需网关提供相应模型 |
| 其他 ANTHROPIC_* | 按前缀透传，具体支持情况由 Adapter/Claude SDK 决定，Bridge 不逐项校验 |
| NODE_EXTRA_CA_CERTS / SSL_CERT_FILE / SSL_CERT_DIR | 可选的自签网关 CA 证书路径，白名单透传给 Agent 子进程；空白等同未设置；路径须为容器内路径 |
| APPDATA / LOCALAPPDATA / SYSTEMDRIVE | Windows 本地开发工具链所需，存在时白名单透传；Linux 容器内通常不存在 |
| CLAUDE_CONFIG_DIR | 可选。设置数据目录时默认为数据目录下的 claude，由 Bridge 在启动时创建、校验可写并传给 Agent；显式设置的值优先 |
| CLAUDE_CODE_SUBAGENT_MODEL | 可选，透传子 Agent 默认模型 |
| NPM_REGISTRY | Compose 同时用于构建参数和运行环境的 npm/pnpm 源，默认 npmmirror |
| BASE_IMAGE / DEBIAN_MIRROR | 仅构建参数；Compose 从部署环境读取并传给 Dockerfile，也可通过 docker build --build-arg 传入 |
| AGENTBRIDGE_IMAGE | 仅 compose.image.yaml 需要：已发布镜像的完整地址。镜像须自带数据目录默认值，即 0.6.0 及以后的版本 |

Agent 子进程仅获得运行所需的系统路径、临时目录、HOME/USERPROFILE、Windows 的 APPDATA/LOCALAPPDATA/SYSTEMDRIVE、自定义 CA 的 NODE_EXTRA_CA_CERTS/SSL_CERT_FILE/SSL_CERT_DIR、大小写代理变量、LANG/LANGUAGE/LC_*/TZ、ANTHROPIC_*、CLAUDE_CONFIG_DIR、CLAUDE_CODE_SUBAGENT_MODEL 和 npm_config_registry（变量名大小写均可）；不透传飞书密钥、NPM_TOKEN 或其他云凭证。当前使用 Anthropic 兼容端点，不支持通过进程环境启用 Bedrock/Vertex/Foundry。此处只约束环境变量，不是操作系统隔离：项目 cwd、白名单和同容器非 root 均不能阻止 Agent 访问其他可读文件。所有白名单用户必须被授权访问固定项目。

自定义网关通过 ANTHROPIC_BASE_URL 配置。省略时由 Claude 设置及默认行为决定路由，可能使用 Anthropic 官方 API。ANTHROPIC_API_KEY 对应 x-api-key、ANTHROPIC_AUTH_TOKEN 对应 Bearer，选用网关要求的认证方式。ANTHROPIC_MODEL 为主模型，ANTHROPIC_DEFAULT_SONNET_MODEL/OPUS_MODEL/HAIKU_MODEL 可映射别名，CLAUDE_CODE_SUBAGENT_MODEL 指定子 Agent 默认模型。Adapter 读取 user/project/local 设置，settings 的 env 可能覆盖进程中的网关地址、模型及认证变量。Bridge 当前只校验和传递进程环境。部署需核对 Claude 设置，并在网关侧确认实际路由。--check 仅在配置网关地址时校验其格式。模型鉴权、网络连通性和目录写入需要单独验证。

## 构建和部署结构

版本发布由 Release Please 管理：发布 PR 同步 `package.json`、`CHANGELOG.md` 和 manifest，合并后创建 GitHub Release，并直接调用镜像 workflow。发布前校验 tag、package、manifest 和 changelog 一致；镜像仅使用 package 的完整稳定版本号，发布后由独立 job 使用 Cosign/OIDC 对 digest 签名并验证；普通 main/PR 构建不发布、不签名。ACP 握手、启动日志和 --version 同样读取 package 版本。详见[版本发布](releases.md)。

提供两个 Compose 文件：`compose.yaml` 使用当前仓库作为 build context 构建，`compose.image.yaml` 不构建、要求显式设置 `AGENTBRIDGE_IMAGE` 为已发布版本；两者的运行时环境、命名卷和固定路径保持一致。也可将宿主机代码目录 bind mount 到 `/data/workspace`，此时项目代码由宿主机持久化，SQLite 和 Claude 配置仍在 agent-data 卷。部署步骤、卷迁移与备份见[部署指南](deployment.md)。

直接依赖与开发依赖使用 ^ 范围，pnpm-lock.yaml 固定实际安装版本；升级时更新锁文件并重新验证。必须保留可选平台二进制，TypeScript 7 与 Claude SDK 均依赖它们。工具版本以 package.json 为准。

构建链路为 TypeScript 输出 .build → scripts/entry.cjs → ncc → dist/index.cjs。CommonJS 边界兼容飞书 SDK 的 __dirname。交付整个 dist 目录，包含 ncc 生成的 worker 资源。Claude ACP 作为外部子进程依赖保留在生产 node_modules，不能仅交付单个 JS 文件。

[Dockerfile](../Dockerfile) 定义默认基础镜像，BASE_IMAGE 可替换为兼容的 Debian bookworm 内部镜像。分 base、dependencies、build、production-dependencies、runtime 五阶段；runtime 包含 dist 及外部 Adapter 生产依赖，以 node 用户运行，不包含 Bridge 源码、TypeScript、ncc。镜像保留 Debian/glibc，不直接使用 Alpine Node 镜像；Claude 使用 SDK 的平台二进制，不另装全局 CLI。镜像内预装工具、镜像源和构建参数的清单见[部署指南](deployment.md#镜像内容与构建参数)。

[compose.yaml](../compose.yaml) 启用 init、unless-stopped、no-new-privileges 并删除 capabilities，不开放入站端口。单个 agent-data 命名卷挂载到 /data，下分 workspace（代码）、bridge（SQLite 和飞书绑定）、claude（Claude 配置与历史）三个目录；不绑定宿主机代码目录时，项目在容器内 clone 或创建。Docker 镜像预设 AGENTBRIDGE_DATA_DIR=/data、HOME=/home/node、TZ 和 npm 源，不再逐个预设路径变量；工作区、数据库和 Claude 配置目录由 Bridge 推导，并用 Tini 回收子进程。WORKSPACE_PROJECT 默认 .，最终 Agent cwd 与 ACP new/load cwd 均为 /data/workspace 下选中的绝对真实路径，Bridge 自身 cwd 保持 /app。Compose 逐项映射可传入的变量，只写名称、不带默认值，未设置时由程序默认值生效；Agent 所需变量再经 runtime 白名单传递，不烘焙入镜像。运行时变量变更需要重建容器，详见[部署指南](deployment.md#环境注入与网关)。只部署一个实例，不支持多个实例共享工作区或数据库。

## 验证依据与验收边界

| 行为 | 可重复执行的依据 |
|---|---|
| 配置校验 | [config.test.ts](../test/config.test.ts) |
| 扫码绑定、重启复用、失败恢复与身份拒绝 | [bootstrap.test.ts](../test/bootstrap.test.ts) |
| 注册参数、二维码、HTTP 取消与脱敏 | [feishu-registration.test.ts](../test/feishu-registration.test.ts) |
| 无网关、无绑定时 --check，网关格式错误时不注册，运行期终止错误触发非零退出 | [startup.test.ts](../test/startup.test.ts)，替换网络入口验证主流程，不连接真实 WS |
| WS 就绪等待、终止失败、超时、停机及无效 App ID | [feishu-lifecycle.test.ts](../test/feishu-lifecycle.test.ts)，SDK HTTP 和生命周期回调使用替身，不连接真实飞书 |
| 路径、事务、持久化与保留期清理 | [core.test.ts](../test/core.test.ts)、[retention.test.ts](../test/retention.test.ts) |
| 鉴权、互斥、取消、结果重试与取回 | [bridge.test.ts](../test/bridge.test.ts) |
| FIFO 队列、自动回复时机、4 小时闲置回收 | [queue.test.ts](../test/queue.test.ts)、[background-reply.test.ts](../test/background-reply.test.ts)、[session-idle.test.ts](../test/session-idle.test.ts) |
| 常驻 Adapter、会话级收尾、活会话复用与回退 | [runtime-lifecycle.test.ts](../test/runtime-lifecycle.test.ts)、[adapter-lifecycle.test.ts](../test/adapter-lifecycle.test.ts) |
| ACP 活动与等待回答反馈、5 秒兜底、迟到事件、Typing 清理和落盘失败保护 | [acp-feedback.test.ts](../test/acp-feedback.test.ts)、[task-feedback.test.ts](../test/task-feedback.test.ts) |
| 后台任务终态收敛、空闲宽限与补充缓冲 | [claude-background.test.ts](../test/claude-background.test.ts)、[conversation-inputs.test.ts](../test/conversation-inputs.test.ts) |
| 原生命令、事件投影、交互问题和配置 | [native-commands.test.ts](../test/native-commands.test.ts)、[agent-state.test.ts](../test/agent-state.test.ts)、[interactions.test.ts](../test/interactions.test.ts)、[runtime-config.test.ts](../test/runtime-config.test.ts) |
| 原生能力协商、模式、署名设置及附件输入 | [runtime-capabilities.test.ts](../test/runtime-capabilities.test.ts)、[attachments.test.ts](../test/attachments.test.ts) |
| 结束原因、部分输出和失败清理后继续队列 | [stop-reason.test.ts](../test/stop-reason.test.ts) |
| package、标签、manifest 和 changelog 一致性 | [release.test.ts](../test/release.test.ts) |
| 一小时无输出、两小时取消、状态查询权限与执行阶段 | [long-task.test.ts](../test/long-task.test.ts)，使用虚拟时间和 Runtime 替身，非真实一小时模型调用 |
| stdio、模式建立、环境隔离与清理 | [runtime.test.ts](../test/runtime.test.ts) 及本地 Agent 夹具；[proc.test.ts](../test/proc.test.ts) 覆盖 /proc 解析，其中真实格式一条只在 Linux 上执行 |
| 飞书输入、单卡更新、Typing、分片、HTTP 信号与错误分类 | [feishu.test.ts](../test/feishu.test.ts) |
| CardKit 生命周期、降级、长文续发去重与 Markdown 代码围栏 | [feishu-replies.test.ts](../test/feishu-replies.test.ts)，含模拟一小时后远端拒绝流式更新的最终回传 |
| 日志脱敏和有界等待 | [diagnostics.test.ts](../test/diagnostics.test.ts)、[timeout.test.ts](../test/timeout.test.ts) |
| 安装的真实 Adapter 协商 | [adapter.test.ts](../test/adapter.test.ts)，不调用模型 |
| 真实 Adapter 会话生命周期与 Bridge 依赖的能力字段 | [adapter-contract.test.ts](../test/adapter-contract.test.ts)，不调用模型；每日定时任务在最新版 Adapter/SDK 上重跑全量测试以暴露上游漂移 |
| 真实 Adapter 一轮对话后经 stop() 自行退出，无需信号 | [adapter-lifecycle.test.ts](../test/adapter-lifecycle.test.ts)，只模拟模型端点 |
| 实际产物启动、模块加载、配置和 Adapter 路径 | [smoke.mjs](../scripts/smoke.mjs)，不连接外部服务 |

本地验证命令为 pnpm typecheck、pnpm test、pnpm build、pnpm test:bundle。上述命令已在 Windows 上验证，测试覆盖上述行为；workflow 通过 actionlint 静态检查。进程组分支由受控替身验证，真实 Adapter 的退出路径由 CI 的 Linux 执行 [adapter-lifecycle.test.ts](../test/adapter-lifecycle.test.ts)；实时验证结果以当前提交的 CI 为准。

`v0.4.0` 的 Docker 构建、GHCR 推送、Cosign 签名和验签已通过[发布流水线](https://github.com/maxtanforge/agent-bridge/actions/runs/43835813215)。真实飞书扫码注册、收发及卡片展示、模型工具执行与权限设置组合、真实历史会话恢复、代理连通性、Linux 真实进程树清理和目标环境容器运行仍需部署验收。扫码注册测试使用模拟授权响应和传输，不创建真实应用。自动测试及镜像发布成功不代表生产验收完成。
