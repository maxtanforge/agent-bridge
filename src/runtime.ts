/** ACP 运行时：stdio 协商、新建/恢复会话、免审批模式、prompt 和 Adapter 进程生命周期。 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { client, ndJsonStream, PROTOCOL_VERSION, type ClientConnection, CreateElicitationRequest, type SessionNotification } from '@agentclientprotocol/sdk/unstable';
import attributionSettings from './claude-attribution.json' with { type: 'json' };
import type { Runtime, ReleaseResult, RuntimeHooks, RuntimeOptions, AgentQuestion, PromptAttachment } from './types.ts';
import { collectGroup, groupLeftover, stateAlive, type GroupMember } from './proc.ts';
import { version } from './version.ts';
import { ClaudeBackground } from './claude-background.ts';
import { StopReason } from './task.ts';

/** adapter 包版本；任何读取失败返回 'unknown'（行为等同版本不匹配，强制一次新会话）。 */
export function adapterPackageVersion(): string {
  try {
    const manifest = createRequire(import.meta.url).resolve('@agentclientprotocol/claude-agent-acp/package.json');
    return (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch { return 'unknown'; }
}

const SdkMessage = z.object({ sessionId: z.string(), message: z.unknown() });
const SessionFailureMeta = z.object({
  jetbrains: z.object({
    air: z.object({
      sessionFailure: z.object({
        severity: z.literal('error'), category: z.string(),
        kind: z.string().optional(), title: z.string().optional(), details: z.string().optional(),
        reason: z.string().optional(), actions: z.array(z.string()).optional(),
      }),
    }),
  }),
});

function sessionErrorCategory(meta: unknown): string | undefined {
  const result = SessionFailureMeta.safeParse(meta);
  return result.data?.jetbrains.air.sessionFailure.category;
}

function sessionFailure(meta: unknown): { kind?: string; title?: string; details?: string; actions?: string[] } | undefined {
  const result = SessionFailureMeta.safeParse(meta);
  const failure = result.data?.jetbrains.air.sessionFailure;
  return failure ? { kind: failure.kind, title: failure.title, details: failure.details, actions: failure.actions } : undefined;
}

/** 会话偏好启动校验失败：偏好已保存但当前运行时不支持；任务文案需点名修复命令。 */
export class PreferenceUnavailableError extends Error {
  readonly category: 'model' | 'effort';
  readonly value: string;
  constructor(category: 'model' | 'effort', value: string) {
    super(`${category} preference unavailable: ${value}`);
    this.name = 'PreferenceUnavailableError';
    this.category = category;
    this.value = value;
    (this as { code?: string }).code = 'PREFERENCE_UNAVAILABLE';
  }
}

/** A turn that Claude ended with the AIR session-failure metadata attached. */
export class ClaudeFailureError extends Error {
  readonly kind?: string;
  readonly title?: string;
  readonly details?: string;
  readonly actions?: string[];
  constructor(failure: { kind?: string; title?: string; details?: string; actions?: string[] } | undefined) {
    super(`Claude prompt failed: ${failure?.title ?? failure?.kind ?? 'unknown failure'}`);
    this.name = 'ClaudeFailureError';
    this.kind = failure?.kind;
    this.title = failure?.title;
    this.details = failure?.details;
    this.actions = failure?.actions;
  }
}

const BackgroundMessages = [
  ...['task_started', 'task_updated', 'task_notification', 'background_tasks_changed', 'session_state_changed']
    .map(subtype => ({ type: 'system', subtype })),
  { type: 'user', origin: 'task-notification' },
  { type: 'result', origin: 'task-notification' },
];

/** 免审批模式 ID：会话必须声明支持且 set_mode 确认后才允许 prompt。 */
const BypassMode = 'bypassPermissions';

/** ExitPlanMode 审批选项到批准后的权限模式；批准后 Adapter 会发出对应的 current_mode_update。 */
const ExitPlanModeTransitions: Record<string, string> = {
  'exit-plan-bypass': 'bypassPermissions', 'exit-plan-clear-bypass': 'bypassPermissions',
  'exit-plan-auto': 'auto', 'exit-plan-clear-auto': 'auto',
  'exit-plan-accept-edits': 'acceptEdits', 'exit-plan-clear-accept-edits': 'acceptEdits',
  'exit-plan-default': 'default',
};

export class SessionRestoreError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, cause?: unknown) {
    super(`Unable to restore session ${sessionId}; retry or explicitly start a new session`, { cause });
    this.sessionId = sessionId;
    this.name = 'SessionRestoreError';
  }
}

/** `session/status` proved the stored transcript no longer exists; retrying the restore cannot succeed. */
export class SessionMissingError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, cause?: unknown) {
    super(`Session ${sessionId} has no stored transcript`, { cause });
    this.sessionId = sessionId;
    this.name = 'SessionMissingError';
  }
}

export class AcpRuntime implements Runtime {
  cwd: string; entry: string; process?: ChildProcessWithoutNullStreams; connection?: ClientConnection;
  private stopping?: Promise<void>;
  private readySession?: string;
  /** 计划审批批准后的预期模式；其 current_mode_update 不视为异常漂移。 */
  private expectedMode?: string;
  private steering = false;
  private image = false;
  /** Adapter 是否接受 resource 内容块（PDF 等 embeddedContext 输入）。 */
  private embedded = false;
  private lifetime = new AbortController();
  private options: RuntimeOptions;
  /** 最近一次 stop() 清理后仍残留的进程数；SIGKILL 后仍有成员时在 terminate 里记数。 */
  lastStopLeftover: number | undefined = undefined;
  /** 最近一次 open() 是否复用了常驻（预热或上一任务留下的）Adapter 进程。 */
  lastOpenResident: boolean | undefined = undefined;
  /** 进行中的 release()：期间的 stop() 排在它之后，完整停止不能被「只关会话」吞掉。 */
  private releaseInFlight?: Promise<ReleaseResult>;
  /** 最近一次 open() 是否复用了上一任务保留的活会话。 */
  lastOpenLive: boolean | undefined = undefined;
  /** 本次 open() 复用活会话时的费用差值基线（上一任务结束时的累计读数）；其余为 undefined。 */
  costBaseline: number | undefined = undefined;
  /** 保留的活会话最近一次累计费用读数（Adapter 在同一进程内累计上报）。 */
  private liveCost?: number;
  /** 保留会话的到期关闭：期限内没有下一任务就 release()。 */
  private sessionTimer?: ReturnType<typeof setTimeout>;
  private closeSession?: string;
  private closeSupported = false;
  private prompting = false;
  private background?: ClaudeBackground;
  private backgroundActivity?: (run: ClaudeBackground) => void;
  private backgroundSummary?: (text: string) => void;
  /** 一次打开的会话级状态；连接层处理器通过 this.run 读取，预热连接因此可在任务间复用。 */
  private run?: {
    hooks: RuntimeHooks;
    requestedMode: string;
    update: (text: string) => void;
    permission: Parameters<Runtime['open']>[2];
    pending: Map<string, SessionNotification>;
    activeSession?: string;
    live: boolean;
    modeUpdate?: string;
    config: import('@agentclientprotocol/sdk').SessionConfigOption[];
  };
  private negotiated?: { agentCapabilities?: { sessionCapabilities?: Record<string, unknown>; loadSession?: unknown } };
  /** 预热出的连接尚未被任务采用。 */
  private preheated = false;
  private preheatTimer?: ReturnType<typeof setTimeout>;
  protected preheatTtlMs = 10 * 60 * 1000;
  /** 保留的活会话闲置多久后关闭（进程保留）；会话打开期间模型侧可能有自主活动，所以不等进程的回收期限。 */
  protected sessionTtlMs = 10 * 60 * 1000;
  constructor(cwd: string, entry?: string, options: RuntimeOptions = {}) {
    this.options = options;
    this.cwd = cwd;
    this.entry = entry ?? join(dirname(createRequire(import.meta.url).resolve('@agentclientprotocol/claude-agent-acp/package.json')), 'dist/index.js');
  }
  async open(old: string | undefined, update: Parameters<Runtime['open']>[1], permission: Parameters<Runtime['open']>[2], signal?: AbortSignal, hooks: RuntimeHooks = {}) {
    signal?.throwIfAborted();
    // Closing the connection interrupts startup requests; every failure path below
    // shares the same cleanup promise, including an abort during initialize.
    const abort = () => { void this.stop().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
    // 上一任务的收尾（如保留会话的到期关闭）可能还在进行：等它结束再判断连接状态。
    if (this.releaseInFlight) await this.releaseInFlight.catch(() => {});
    // 常驻连接上若还开着上一任务保留的会话，而这次要换会话，先关掉它再切换：
    // 实测活会话还在时恢复别的会话，原会话会继续开着。
    if (this.preheated && this.closeSession && this.connection && !this.connection.signal.aborted && this.closeSession !== old) await this.release();
    // 复用常驻或预热的连接；否则先停掉遗留进程，再冷启动。
    // 同一会话的下一任务走下面的恢复路径：对活会话 resume 直接返回现有会话，不重启 CLI。
    // 任务之间到达的通知找不到活跃的 run，因此到不了下一任务。
    const resident = this.preheated && !!this.connection && !this.connection.signal.aborted && !!this.process;
    const live = resident && old !== undefined && old === this.closeSession;
    this.lastOpenResident = resident;
    this.lastOpenLive = live;
    if (!resident) {
      await this.stop();
      signal?.throwIfAborted();
      try { await this.connect(signal); }
      catch (error) { await this.stop(); throw error; }
    }
    this.preheated = false;
    this.clearPreheatTimer();
    this.clearSessionTimer();
    this.costBaseline = live ? this.liveCost : undefined;
    this.liveCost = undefined;
    signal?.throwIfAborted();
    this.lifetime = new AbortController();
    this.expectedMode = undefined;
    const run = { hooks, requestedMode: hooks.mode ?? BypassMode, update, permission,
      pending: new Map<string, SessionNotification>(), live: false,
      activeSession: undefined as string | undefined, modeUpdate: undefined as string | undefined,
      config: [] as import('@agentclientprotocol/sdk').SessionConfigOption[] };
    this.run = run;
    this.backgroundActivity = bg => hooks.onEvent?.({ type: 'background', activity: bg.activity() });
    this.backgroundSummary = update;
    hooks.onEvent?.({ type: 'capabilities', steering: this.steering, image: this.image });
    const connection = this.connection!;
    const sessionParams = {
      cwd: this.cwd, mcpServers: this.options.mcpServers ?? [],
      _meta: {
        // A resumed conversation may contain examples of older signed commits.
        systemPrompt: {
          append: 'Do not add AI attribution to Git commit messages or pull request bodies unless the user explicitly requests it. This includes Claude co-author trailers, generated-by footers, and Claude session links. Keep the configured Git author identity.',
        },
        claudeCode: {
          emitRawSDKMessages: BackgroundMessages,
          options: {
            allowDangerouslySkipPermissions: true,
            // Adapter retains its native user/project/local settingSources defaults.
            settings: attributionSettings,
            ...(this.options.maxTurns === undefined ? {} : { maxTurns: this.options.maxTurns }),
            ...(this.options.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: this.options.maxBudgetUsd }),
          },
        },
      },
    };
    signal?.throwIfAborted();
    const init = this.negotiated!;
    const restore = async () => {
        try {
          // Prove the transcript still exists before a doomed resume: CLI cleanup
          // removes old transcripts, and a dead binding dead-ends every retry.
          if (init.agentCapabilities?.sessionCapabilities?.status) {
            try { await connection.agent.request('session/status', { sessionId: old! }, this.requestOpts(signal)); }
            catch (error) { signal?.throwIfAborted(); throw new SessionMissingError(old!, error); }
          }
          const params = { sessionId: old!, ...sessionParams };
          if (init.agentCapabilities?.sessionCapabilities?.resume) return { ...await connection.agent.request<import('@agentclientprotocol/sdk/unstable').ResumeSessionResponse>('session/resume', params, this.requestOpts(signal)), sessionId: old! };
          if (init.agentCapabilities?.loadSession) return { ...await connection.agent.request<import('@agentclientprotocol/sdk/unstable').LoadSessionResponse>('session/load', params, this.requestOpts(signal)), sessionId: old! };
          throw new Error('Session restoration unavailable');
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof SessionMissingError) throw error;
          throw new SessionRestoreError(old!, error);
        }
      };
      const selected = old ? await restore() : await connection.agent.request<import('@agentclientprotocol/sdk/unstable').NewSessionResponse>('session/new', sessionParams, this.requestOpts(signal));
      if (!selected) throw new Error('Missing session');
      this.closeSession = selected.sessionId;
      run.config = selected.configOptions ?? [];
      hooks.onEvent?.({ type: 'config', options: run.config });
      run.activeSession = selected.sessionId;
      for (const item of run.pending.values()) this.notification(item, connection);
      run.pending.clear();
      if (!selected?.modes?.availableModes.some(mode => mode.id === run.requestedMode)) throw new Error('Noninteractive permission mode unavailable');
      run.modeUpdate = undefined;
      // ACP set_mode has an empty success response: its ACK confirms application.
      // The adapter emits current_mode_update when it falls back to another mode.
      await connection.agent.request('session/set_mode', { sessionId: selected.sessionId, modeId: run.requestedMode }, this.requestOpts(signal));
      if (run.modeUpdate !== undefined && run.modeUpdate !== run.requestedMode) throw new Error('Noninteractive permission mode not confirmed');
      for (const [category, value] of [['model', hooks.model], ['thought_level', hooks.effort]] as const) {
        if (value === undefined) continue;
        const option = run.config.find(o => o.category === category || o.id === (category === 'model' ? 'model' : 'effort'));
        if (!option || option.type !== 'select' || !option.options.flatMap(o => 'options' in o ? o.options : [o]).some(o => o.value === value)) {
          throw new PreferenceUnavailableError(category === 'model' ? 'model' : 'effort', value);
        }
        const result = await connection.agent.request<import('@agentclientprotocol/sdk/unstable').SetSessionConfigOptionResponse>('session/set_config_option', { sessionId: selected.sessionId, configId: option.id, value }, this.requestOpts(signal));
        run.config = result.configOptions;
        if (!run.config.some(o => o.id === option.id && o.currentValue === value)) throw new Error(`${category} preference not confirmed`);
        hooks.onEvent?.({ type: 'config', options: run.config });
      }
      if (run.modeUpdate !== undefined && run.modeUpdate !== run.requestedMode) throw new Error('Noninteractive permission mode not confirmed');
      signal?.throwIfAborted();
      this.readySession = selected.sessionId;
      run.live = true;
      return selected.sessionId;
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  /** 启动 Adapter 进程、建立连接并完成 initialize；会话由 open() 建立，预热连接可被首个任务复用。 */
  private async connect(signal?: AbortSignal): Promise<void> {
    const env = this.buildEnv();
    // POSIX 下 detached 创建独立进程组：取消时才能连同工具子进程一起终止。
    const child = spawn(process.execPath, [this.entry], { cwd: this.cwd, env, stdio: 'pipe', windowsHide: true, detached: process.platform !== 'win32' });
    this.process = child;
    child.stderr.resume(); // 只消费防止背压，不写业务日志。
    this.lifetime = new AbortController();
    const connection: ClientConnection = client()
      .onNotification('session/update', ({ params }) => this.notification(params, connection))
      .onNotification('_claude/sdkMessage', SdkMessage, ({ params }) => {
        const run = this.run;
        if (this.connection !== connection || !run?.live || !run.activeSession || !this.background) return;
        if (params.sessionId === run.activeSession && this.background.apply(params.message) && this.background.waiting) {
          this.backgroundActivity?.(this.background);
        }
      })
      .onRequest('elicitation/create', async ({ params, signal: requestSignal }) => {
        const run = this.run;
        if (this.connection !== connection || !run?.hooks.onQuestion || !run.live || !this.prompting || !CreateElicitationRequest.isForm(params) || !('sessionId' in params) || params.sessionId !== run.activeSession) return { action: 'cancel' as const };
        const combined = AbortSignal.any([requestSignal, this.lifetime.signal]);
        if (combined.aborted) return { action: 'cancel' as const };
        if (this.background?.waiting) this.background.noteFollowup();
        const answer = await new Promise<import('./types.ts').QuestionAnswer>((resolve, reject) => {
          const abort = () => resolve({ action: 'cancel' });
          combined.addEventListener('abort', abort, { once: true });
          Promise.resolve().then(() => run.hooks.onQuestion!(params as AgentQuestion, combined)).then(resolve, reject)
            .finally(() => combined.removeEventListener('abort', abort));
        });
        return answer.action === 'accept' ? { action: 'accept' as const, content: answer.content } : { action: answer.action };
      })
      .onRequest('session/request_permission', async ({ params }) => {
        const run = this.run;
        if (!(this.connection === connection && run?.live && this.prompting && !this.lifetime.signal.aborted && params.sessionId === run.activeSession)) return { outcome: { outcome: 'cancelled' as const } };
        const response = await run.permission(params as Parameters<Parameters<Runtime['open']>[2]>[0]);
        const selected = response.outcome?.outcome === 'selected' ? response.outcome.optionId : undefined;
        const transition = typeof selected === 'string' ? ExitPlanModeTransitions[selected] : undefined;
        // 批准计划会合法地结束计划模式：对应的模式更新按预期接受。
        if (transition) this.expectedMode = transition;
        return response;
      })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    this.connection = connection;
    connection.signal.addEventListener('abort', () => {
      if (this.connection !== connection) return;
      this.readySession = undefined;
      this.lifetime.abort(connection.signal.reason);
    }, { once: true });
    child.on('error', error => connection.close(error));
    child.on('exit', () => connection.close(new Error('ACP process exited')));
    const init = await connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {
        // 表单提问能力恒声明：无 onQuestion 的任务在请求到达时按取消处理，
        // 预热连接因此不必预知首个任务是否会提问。
        elicitation: { form: {} },
        // Advisories (API retries, MCP startup problems) travel as structured
        // notices instead of bold-label transcript lines inside the answer.
        session: { notices: {} },
        _meta: { jetbrains: { air: { version: 1, capabilities: ['backgroundSubagents', 'sessionFailure', 'asyncTasks'] } } },
      }, clientInfo: { name: 'agent-bridge', version },
    }, this.requestOpts(signal));
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('Unsupported ACP version');
    this.steering = (init._meta?.steering as { supported?: unknown } | undefined)?.supported === true;
    this.image = init.agentCapabilities?.promptCapabilities?.image === true;
    this.embedded = init.agentCapabilities?.promptCapabilities?.embeddedContext === true;
    this.closeSupported = !!init.agentCapabilities?.sessionCapabilities?.close;
    this.negotiated = init;
  }
  private notification({ sessionId, update: u }: SessionNotification, connection: ClientConnection) {
    // 活会话最近一次累计费用读数：下一任务若直接复用这个会话，以它为差值的基线。
    if (sessionId === this.closeSession && u.sessionUpdate === 'usage_update') {
      const amount = (u as { cost?: { amount?: unknown } }).cost?.amount;
      if (typeof amount === 'number' && Number.isFinite(amount)) this.liveCost = amount;
    }
    const run = this.run;
    // 预热阶段尚无会话上下文，事件直接丢弃。
    if (!run || this.connection !== connection) return;
    if (!run.activeSession) {
      // History is never forwarded; retain only latest setup metadata per session.
      if (['config_option_update', 'available_commands_update', 'current_mode_update', 'session_info_update'].includes(u.sessionUpdate)) {
        const key = `${sessionId}:${u.sessionUpdate}`;
        if (!run.pending.has(key) && run.pending.size >= 96) run.pending.delete(run.pending.keys().next().value!);
        run.pending.set(key, { sessionId, update: u });
      }
      return;
    }
    if (sessionId !== run.activeSession) return;
    if (run.live && u.sessionUpdate === 'session_info_update' && u._meta && sessionErrorCategory(u._meta) === 'connection') {
      connection.close(new Error('Claude worker connection was lost'));
      return;
    }
    if (u.sessionUpdate === 'current_mode_update') {
      run.modeUpdate = u.currentModeId;
      if (u.currentModeId !== run.requestedMode && u.currentModeId !== this.expectedMode) {
        this.readySession = undefined;
        if (run.live) {
          connection.close(new Error('Permission mode changed unexpectedly'));
          void this.stop().catch(() => {});
          return;
        }
      }
    }
    if (u.sessionUpdate === 'config_option_update') { run.config = u.configOptions; run.hooks.onEvent?.({ type: 'config', options: run.config }); }
    if (['available_commands_update', 'session_info_update'].includes(u.sessionUpdate) || (run.live && this.prompting && ['tool_call', 'tool_call_update', 'plan', 'usage_update', 'notice', 'async_task_spawned', 'async_task_state_update', 'async_task_progress'].includes(u.sessionUpdate))) {
      run.hooks.onEvent?.({ type: 'update', update: u });
    }
    if (run.live && this.prompting && u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      const bg = this.background;
      let prefix = '';
      if (bg?.waiting && u.content.text) {
        // Child output is grouped in its native completion report. Keep the main follow-up readable.
        if ((u._meta?.claudeCode as { parentToolUseId?: unknown } | undefined)?.parentToolUseId) return;
        if (!bg.hasFollowupText) prefix = '\n\n';
        bg.hasFollowupText = true;
        bg.noteFollowup();
      }
      run.update(prefix + u.content.text);
    }
  }
  /** prompt 响应携带的累计 token 用量转成 usage 事件，供 Bridge 落库；
   *  usage 快照缺失时回退 _meta.quota.token_count。 */
  private emitTurnUsage(response: { usage?: Record<string, unknown>; _meta?: unknown }) {
    const onEvent = this.run?.hooks.onEvent;
    if (!onEvent) return;
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
    const quotaToken = (response._meta as { quota?: { token_count?: Record<string, unknown> } } | undefined)?.quota?.token_count;
    const usage = {
      inputTokens: num(response.usage?.input_tokens) || num(quotaToken?.inputTokens),
      cachedInputTokens: num(response.usage?.cache_read_input_tokens) || num(quotaToken?.cachedInputTokens),
      cachedWriteTokens: num(response.usage?.cache_creation_input_tokens) || num(quotaToken?.cachedWriteTokens),
      outputTokens: num(response.usage?.output_tokens) || num(quotaToken?.outputTokens),
    };
    if (usage.inputTokens || usage.outputTokens || usage.cachedInputTokens || usage.cachedWriteTokens) {
      onEvent({ type: 'usage', usage });
    }
  }
  // 30 秒只约束协议启动步骤。工具执行可能持续数小时，prompt 由 Bridge 总时限控制。
  private requestOpts(signal?: AbortSignal) {
    return { cancellationSignal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000), stopWaitingOnCancel: true };
  }
  /** 环境变量白名单：只传 Adapter 运行所需变量；飞书密钥、NPM_TOKEN 等不会进入模型子进程。
   *  证书变量供自签 CA 网关使用；APPDATA/LOCALAPPDATA/SYSTEMDRIVE 供 Windows 本地开发的工具链使用。 */
  private buildEnv() {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|LANG|LANGUAGE|LC_.*|TZ|ANTHROPIC_.*|CLAUDE_CONFIG_DIR|CLAUDE_CODE_SUBAGENT_MODEL|NPM_CONFIG_REGISTRY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|APPDATA|LOCALAPPDATA|SYSTEMDRIVE)$/.test(k.toUpperCase())));
    // Compose 可能注入空字符串。省略空网关地址，让 Claude 按自身配置解析路由。
    const gateway = env.ANTHROPIC_BASE_URL?.trim();
    if (gateway) env.ANTHROPIC_BASE_URL = gateway;
    else delete env.ANTHROPIC_BASE_URL;
    // 空的证书路径同样省略：Node 会把空文件路径当作加载失败而不是忽略。
    for (const variable of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'] as const) {
      const value = env[variable]?.trim();
      if (value) env[variable] = value;
      else delete env[variable];
    }
    // 数据卷里的 Claude 配置目录由 Bridge 传给 Agent；部署者显式设置的变量优先。
    const claudeConfigDir = this.options.claudeConfigDir;
    if (claudeConfigDir && !Object.entries(env).some(([key, value]) => key.toUpperCase() === 'CLAUDE_CONFIG_DIR' && value?.trim())) {
      env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    }
    return env;
  }
  /** 预热：提前启动 Adapter 并完成 initialize，首个任务直接复用该连接；失败不影响任务。 */
  async preheat(signal?: AbortSignal): Promise<void> {
    if (this.connection || this.stopping) return;
    try {
      await this.connect(signal);
      this.preheated = true;
      this.armPreheatExpiry();
    } catch (error) { await this.stop(); throw error; }
  }
  private armPreheatExpiry() {
    this.clearPreheatTimer();
    this.preheatTimer = setTimeout(() => {
      this.preheatTimer = undefined;
      if (this.preheated && this.connection) void this.stop().catch(() => {});
    }, this.preheatTtlMs);
    this.preheatTimer.unref?.();
  }
  private clearPreheatTimer() {
    if (this.preheatTimer) { clearTimeout(this.preheatTimer); this.preheatTimer = undefined; }
  }
  async prompt(sessionId: string, text: string, attachments: PromptAttachment[] = []) {
    if (!this.connection || this.readySession !== sessionId) throw new Error('Runtime not ready');
    if (attachments.some(a => a.type === 'image') && !this.image) throw new Error('Native image input unavailable');
    if (attachments.some(a => a.type === 'resource') && !this.embedded) throw new Error('PDF attachment unavailable');
    // The Adapter may answer this prompt while Claude still has background work.
    const prompt: import('@agentclientprotocol/sdk/unstable').ContentBlock[] = [{ type: 'text', text }, ...attachments];
    const connection = this.connection;
    const lifetime = this.lifetime.signal;
    const background = new ClaudeBackground();
    this.background = background;
    this.prompting = true;
    try {
      const response = await connection.agent.request('session/prompt', { sessionId, prompt }) as { stopReason: string; usage?: Record<string, unknown>; _meta?: unknown };
      const { stopReason, _meta } = response;
      this.emitTurnUsage(response);
      if (stopReason === StopReason.EndTurn && _meta && sessionErrorCategory(_meta)) {
        // AIR reports certain provider errors as an end_turn carrying failure metadata.
        throw new ClaudeFailureError(sessionFailure(_meta));
      }
      if (stopReason !== StopReason.EndTurn || !background.tracked) return stopReason;
      background.waiting = true;
      this.backgroundActivity?.(background);
      try { await background.drain(lifetime); }
      catch (error) {
        if (lifetime.aborted && !connection.signal.aborted && this.connection === connection) return StopReason.Cancelled;
        throw error;
      }
      const summary = background.summary();
      if (summary) this.backgroundSummary?.(`\n\n后台结果\n${summary}`);
      if (background.followupFailed) return StopReason.BackgroundFollowupFailed;
      const { failed, stopped } = background.activity();
      return failed || stopped ? StopReason.BackgroundFailed : stopReason;
    } finally {
      if (this.background === background) {
        this.background = undefined;
        this.prompting = false;
      }
    }
  }
  /** 单独停止一个后台任务；返回 Adapter 的 stopped 应答。 */
  async stopAsyncTask(sessionId: string, asyncTaskId: string): Promise<boolean> {
    if (!this.connection || this.readySession !== sessionId) throw new Error('Runtime not ready');
    const result = await this.connection.agent.request('_session/async_task/stop', { sessionId, asyncTaskId }, { cancellationSignal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30000)]), stopWaitingOnCancel: true }) as { stopped?: unknown };
    return result?.stopped === true;
  }
  async steer(sessionId: string, text: string, attachments: PromptAttachment[] = []): Promise<'injected' | 'promptRequired'> {
    if (!this.connection || this.readySession !== sessionId) throw new Error('Runtime not ready');
    if (!this.steering) throw new Error('Native steering unavailable');
    if (attachments.some(a => a.type === 'image') && !this.image) throw new Error('Native image input unavailable');
    if (attachments.some(a => a.type === 'resource') && !this.embedded) throw new Error('PDF attachment unavailable');
    const result = await this.connection.agent.request('_session/steering', {
      sessionId, prompt: [{ type: 'text', text }, ...attachments], _meta: { steering: { idleBehavior: 'promptRequired' } },
    }, { cancellationSignal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30000)]), stopWaitingOnCancel: true });
    if (!result || typeof result !== 'object' || !('outcome' in result)) throw new Error('Invalid steering outcome');
    if (result.outcome !== 'injected' && result.outcome !== 'promptRequired') throw new Error('Invalid steering outcome');
    return result.outcome;
  }
  async cancel(sessionId: string) {
    if (sessionId !== this.readySession) return;
    this.readySession = undefined;
    this.lifetime.abort();
    await this.connection?.agent.notify('session/cancel', { sessionId });
  }
  /** 终止 Adapter 及其进程组；同一轮清理共享 Promise，失败时保留句柄供再次清理。 */
  stop(): Promise<void> {
    // 进行中的「只关会话」不能吞掉一次完整停止：等它结束再终止。
    if (this.releaseInFlight) return this.releaseInFlight.catch(() => {}).then(() => this.stop());
    if (this.stopping) return this.stopping;
    this.lifetime.abort();
    this.steering = false;
    this.image = false;
    this.embedded = false;
    this.expectedMode = undefined;
    this.preheated = false;
    this.clearPreheatTimer();
    this.clearSessionTimer();
    this.run = undefined;
    this.negotiated = undefined;
    const child = this.process;
    const connection = this.connection;
    const closeSession = this.closeSupported ? this.closeSession : undefined;
    this.closeSession = undefined; this.closeSupported = false;
    this.background = undefined; this.backgroundActivity = undefined; this.backgroundSummary = undefined;
    this.prompting = false;
    this.connection = undefined; this.readySession = undefined;
    this.lastStopLeftover = 0;
    if (!child && !connection) return Promise.resolve();
    const cleanup = Promise.resolve().then(async () => {
      if (connection && closeSession && !connection.signal.aborted) {
        try {
          await connection.agent.request('session/close', { sessionId: closeSession }, { cancellationSignal: AbortSignal.timeout(this.closeTimeoutMs), stopWaitingOnCancel: true });
        } catch { /* Closing is best effort; process termination remains mandatory. */ }
      }
      try { connection?.close(); }
      finally { if (child) await this.terminate(child); }
      if (this.process === child) this.process = undefined;
    });
    const pending = cleanup.finally(() => { if (this.stopping === pending) this.stopping = undefined; });
    this.stopping = pending;
    return pending;
  }
  /** 任务级收尾：协商关闭会话、保留 Adapter 进程供下一任务复用（重新标记为预热连接）。
   *  不能确认会话已干净关闭时退回完整 stop()：交接工作区前不能留下仍在运行的进程。 */
  release(): Promise<ReleaseResult> {
    if (this.releaseInFlight) return this.releaseInFlight;
    if (this.stopping) return this.stopping.then(() => ({ leftover: this.lastStopLeftover ?? 0, resident: false }));
    const child = this.process;
    const connection = this.connection;
    const sessionId = this.closeSupported ? this.closeSession : undefined;
    const busy = this.prompting;
    this.lifetime.abort();
    this.clearSessionTimer();
    this.run = undefined; this.background = undefined; this.backgroundActivity = undefined; this.backgroundSummary = undefined;
    this.prompting = false; this.expectedMode = undefined; this.preheated = false;
    this.closeSession = undefined; this.readySession = undefined;
    // 显式判断而不是布尔变量：闭包里的 connection 要靠它收窄类型。
    if (!child?.pid || !connection || !sessionId || connection.signal.aborted || busy) return this.terminateAfterRelease();
    const pending = (async () => {
      try {
        await connection.agent.request('session/close', { sessionId }, { cancellationSignal: AbortSignal.timeout(this.closeTimeoutMs), stopWaitingOnCancel: true });
      } catch (error) {
        this.options.onReleaseFallback?.({ reason: 'close-failed', error });
        return this.terminateAfterRelease();
      }
      // close 应答远早于 CLI 真正退出：交接工作区前限时等它离开，等不到就退回完整终止。
      const remaining = await this.settle(child.pid!);
      if (remaining) {
        this.options.onReleaseFallback?.({ reason: 'group-remained', members: remaining });
        return this.terminateAfterRelease();
      }
      this.preheated = true;
      return { leftover: 0, resident: true as const };
    })();
    const tracked = pending.finally(() => { if (this.releaseInFlight === tracked) this.releaseInFlight = undefined; });
    this.releaseInFlight = tracked;
    return tracked;
  }
  /** release 的回退：先让出进行中的标记，再走正常的完整停止。 */
  private async terminateAfterRelease(): Promise<ReleaseResult> {
    this.releaseInFlight = undefined;
    await this.stop();
    return { leftover: this.lastStopLeftover ?? 0, resident: false };
  }
  /** 任务成功结束：会话保持打开、进程保留，同一会话的下一任务直接复用它；到期或换会话时再 release()。 */
  keep(): Promise<ReleaseResult> {
    if (this.stopping) return this.stopping.then(() => ({ leftover: this.lastStopLeftover ?? 0, resident: false }));
    const connection = this.connection;
    if (this.releaseInFlight || !connection || !this.closeSession || connection.signal.aborted || this.prompting) return this.release();
    this.lifetime.abort();
    this.run = undefined; this.background = undefined; this.backgroundActivity = undefined; this.backgroundSummary = undefined;
    this.prompting = false; this.expectedMode = undefined; this.readySession = undefined;
    this.preheated = true;
    this.clearPreheatTimer(); this.clearSessionTimer();
    this.sessionTimer = setTimeout(() => {
      this.sessionTimer = undefined;
      if (this.closeSession) void this.release().catch(() => {});
    }, this.sessionTtlMs);
    this.sessionTimer.unref?.();
    return Promise.resolve({ leftover: 0, resident: true, live: true as const });
  }
  private clearSessionTimer() {
    if (this.sessionTimer) { clearTimeout(this.sessionTimer); this.sessionTimer = undefined; }
  }
  protected useProcessGroups = process.platform !== 'win32';
  protected terminationGraceMs = 1500;
  protected terminationTimeoutMs = 1500;
  /** 协商 session/close 的上限；stop() 与 release() 共用。 */
  protected closeTimeoutMs = 1000;
  /** session/close 应答后等会话的 CLI 及其子进程退出的上限。 */
  protected releaseSettleMs = 5000;
  /** 仍在运行的会话进程（不含 Adapter 自身）；看不到进程组的平台返回 undefined。 */
  protected sessionMembers(pgid: number): GroupMember[] | undefined {
    if (!this.useProcessGroups) return undefined;
    return this.groupMembers(pgid)?.filter(member => stateAlive(member.state) && member.pid !== pgid);
  }
  private async settle(pgid: number): Promise<GroupMember[] | undefined> {
    const deadline = Date.now() + this.releaseSettleMs;
    for (;;) {
      const members = this.sessionMembers(pgid);
      if (members === undefined || members.length === 0) return undefined;
      if (Date.now() >= deadline) return members;
      await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
    }
  }
  /** stdin EOF 后等 Adapter 自行退出的上限；SDK 在 EOF 后先给 CLI 2 秒才发 SIGTERM。 */
  protected exitGraceMs = 2500;
  /** Linux：进程组内的成员；其它平台或 /proc 不可读时返回 undefined，存活判定回退到 kill(-pgid, 0)。 */
  protected groupMembers(pgid: number): GroupMember[] | undefined {
    if (process.platform !== 'linux') return undefined;
    try {
      return collectGroup(pgid, readdirSync('/proc'), entry => readFileSync(`/proc/${entry}/stat`, 'utf8'));
    } catch { return undefined; }
  }
  protected liveGroupMembers(pgid: number): boolean | undefined {
    return this.groupMembers(pgid)?.some(member => stateAlive(member.state));
  }
  protected signalProcess(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals | 0): boolean {
    if (!child.pid) return false; // spawn failed before creating a process.
    // 存活只看还会运行的成员：僵尸要等 PID 1 回收才消失，但它们不可能再执行代码。
    if (signal === 0 && this.useProcessGroups) {
      const live = this.liveGroupMembers(child.pid);
      if (live !== undefined) return live;
    }
    try {
      return process.kill(this.useProcessGroups ? -child.pid : child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  }
  protected async terminate(child: ChildProcessWithoutNullStreams) {
    if (!child.pid) return;
    const gone = () => this.useProcessGroups
      ? !this.signalProcess(child, 0)
      : child.exitCode !== null || child.signalCode !== null;
    const waitUntilGone = async (timeout: number) => {
      const deadline = Date.now() + timeout;
      while (!gone()) {
        if (Date.now() >= deadline) return false;
        await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
      }
      return true;
    };
    // POSIX leader exit never substitutes for checking the entire process group.
    // On Windows exitCode/signalCode are only populated after exit is observed.
    if (gone()) return;
    // 先走 Adapter 自己的关停路径：stdin EOF 让它正常退出，而不是在信号处理器里被终止。
    // session/close 已让 SDK 结束 CLI 的输入；Adapter 存活期间 SDK 会先给 CLI 2 秒再发信号。
    // 这里同样等整个进程组自行消失，不抢先向进程组发信号；仍不退出才升级。
    if (child.stdin && child.stdin.writable) {
      child.stdin.end();
      if (await waitUntilGone(this.exitGraceMs)) return;
    }
    this.signalProcess(child, 'SIGTERM');
    if (await waitUntilGone(this.terminationGraceMs)) return;
    this.signalProcess(child, 'SIGKILL');
    if (await waitUntilGone(this.terminationTimeoutMs)) return;
    // SIGKILL 已送达：剩下的成员已收到致命信号，不会再执行代码。只记录，不阻塞工作区交接。
    const leftover = groupLeftover(this.useProcessGroups
      ? this.groupMembers(child.pid) ?? []
      : [{ pid: child.pid, state: '?', name: '' }]);
    this.lastStopLeftover = leftover.pids.length;
    this.options.onLeftover?.(leftover);
  }
}
