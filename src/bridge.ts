import { randomUUID } from 'node:crypto';
import { basename, resolve as resolvePath, sep } from 'node:path';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { pino } from 'pino';
import type { Store } from './store.ts';
import type { Channel, Inbound, ReleaseResult, Runtime, TaskReply } from './types.ts';
import { bounded } from './timeout.ts';
import { errorFacts, type DiagnosticLogger, type LogStage } from './diagnostics.ts';
import { isRetryableDelivery } from './delivery-error.ts';
import { AgentFeatures } from './agent-features.ts';
import { TaskFeedback } from './task-feedback.ts';
import { nativeCommand } from './commands.ts';
import { AttachmentError } from './attachments.ts';
import { ConversationInputs } from './conversation-inputs.ts';
import { ClaudeFailureError, PreferenceUnavailableError, SessionMissingError, SessionRestoreError } from './runtime.ts';
import { ChatCommand, DeliveryState, isControlCommand, StopReason, claudeFailureText, incompleteReasonText, TaskState, TaskPhase, TaskPhaseLabel, TaskLimits, elapsedText } from './task.ts';

/** 任务编排核心：用户鉴权、命令、单任务互斥与 FIFO 队列、会话、进度和取消。 */

/** Bridge 行为配置；时间字段均为毫秒。 */
type Options = {
  /** 白名单用户 open_id 列表；非白名单消息直接忽略。 */
  users: string[];
  /** 管理员 open_id 列表；可取消同聊天内任务并查看他人任务状态。 */
  admins: string[];
  /** 会话键中的工作区绝对路径维度。 */
  workspace: string;
  /** 任务总执行时限（含会话初始化），到点强制取消。 */
  taskTimeout: number;
  /** 取消后等待执行自然结束的宽限；超时强制停止进程。 */
  cancelGrace: number;
  /** 单次投递的总窗口；缺省 15 秒。 */
  deliveryTimeout?: number;
  /** 全局等待队列容量；不包括正在执行的任务。 */
  queueLimit?: number;
  /** 单会话（同一会话键）的等待队列上限；防止一个会话占满全局队列。 */
  queuePerSessionLimit?: number;
  /** 默认 stream 展示 ACP 活动和正文；auto 仅长任务通知；background 总是先回执。 */
  replyMode?: 'auto' | 'background' | 'stream';
  /** stream 无可见反馈时的兜底 / auto 后台通知延迟。 */
  backgroundNoticeMs?: number;
  /** 空闲 Adapter 资源的回收期限，默认四小时；保留会话绑定。 */
  sessionIdleMs?: number;
  /** 当前 adapter 包版本；会话绑定按它比对，不一致强制新会话。 */
  adapterVersion: string;
  /** 通知入口停止服务，由部署环境重启实例。 */
  onFatal?: () => void;
};
type Queued = { id: string; message: Inbound; acknowledgement: Promise<boolean> };
/** /file 的可预期失败：消息即错误说明，不进入内部错误日志。 */
class WorkspaceFileError extends Error {}
/** 一个活动任务的内存状态；active 存在即独占全局工作区（单实例单任务）。 */
type Active = {
  id: string;
  message: Inbound;
  /** 已请求取消；执行与进度路径据此尽快收敛。 */
  cancelled: boolean;
  /** 当前 ACP 会话 ID；open 成功后可用。 */
  session?: string;
  /** 启动阶段的取消信号；open 各协议步骤与后续检查共用。 */
  opening: AbortController;
  startedAt: number;
  /** 最近一次文本增量时间；仅用于 /status 展示，不代表工具心跳。 */
  lastOutputAt?: number;
  /** 最近一次 ACP 活动（工具、计划、提示）的时间与摘要；仅用于 /status 展示。 */
  lastActivityAt?: number;
  lastActivityDetail?: string;
  phase: TaskPhase;
  /** 整个任务（含结果投递与清理）完成后 resolve；stop() 等待它。 */
  done: Promise<void>;
  /** 模型执行结束后 resolve；cancel 宽限据此计时。 */
  executionDone: Promise<void>;
  /** cancel() 的清理 Promise；重复取消共享同一轮清理。 */
  cancellation?: Promise<void>;
  runtimeCleanup?: Promise<void>;
  inputs?: ConversationInputs;
  /** 最近一次被拒绝的权限请求的工具标题；用于在取消文案中点名原因。 */
  deniedTool?: string;
};
export class Bridge {
  db: Store; runtime: Runtime; channel: Channel; options: Options; log: DiagnosticLogger;
  private features: AgentFeatures;
  active?: Active;
  private delivering = new Set<Active>();
  private queue: Queued[] = [];
  private queueCleanup: Promise<void> = Promise.resolve();
  private idleTimer?: ReturnType<typeof setTimeout>;
  private idleCleanup: Promise<void> = Promise.resolve();
  stopping = false;
  constructor(db: Store, runtime: Runtime, channel: Channel, options: Options, log: DiagnosticLogger = pino({ enabled: false })) {
    this.db = db; this.runtime = runtime; this.options = options;
    this.channel = channel; this.log = log;
    this.features = new AgentFeatures(db, runtime, { workspace: options.workspace, adapterVersion: options.adapterVersion, key: m => this.key(m), send: (m, text) => this.send(m, text),
      steer: m => this.supplement(m),
      question: (m, text, id) => this.question(m, text, id),
      admin: m => this.options.admins.includes(m.user),
      busy: key => !!(this.active && this.key(this.active.message) === key) || this.queue.some(entry => this.key(entry.message) === key) });
  }
  /** 会话键：应用+聊天+话题+用户+工作区；不同用户/话题不共享 Agent 会话。 */
  key(m: Inbound) { return JSON.stringify(['feishu', m.account, m.chat, m.thread, m.user, this.options.workspace]); }
  private report(error: unknown, stage: LogStage, task?: string) { this.log.error({ ...errorFacts(error), stage, task }, 'Bridge operation failed'); }
  private fatal(error: unknown, stage: LogStage, task?: string) {
    this.report(error, stage, task);
    if (this.stopping) return;
    this.stopping = true;
    const notify = this.options.onFatal;
    if (notify) queueMicrotask(notify);
  }
  /** 在 timeout 总窗口内执行一次投递；retry 时对可恢复错误最多共尝试 3 次（退避 250ms×2ⁿ）。
   *  失败只记录并返回 false，不向上抛——投递失败不得影响任务终态。 */
  private async deliver(operation: (signal: AbortSignal) => Promise<void>, retry = false, limit?: number): Promise<boolean> {
    const controller = new AbortController();
    const timeout = limit ?? this.options.deliveryTimeout ?? 15000;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      await bounded((async () => {
        for (let attempt = 0; ; attempt++) {
          controller.signal.throwIfAborted();
          try { await operation(controller.signal); return; }
          catch (error) {
            if (!retry || attempt >= 2 || controller.signal.aborted || !isRetryableDelivery(error)) throw error;
            await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt));
          }
        }
      })(), timeout);
      return true;
    } catch (error) { this.report(error, 'delivery'); return false; }
    finally { controller.abort(); clearTimeout(timer); }
  }
  /** 发送富文本；retry 时对可恢复错误重试。 */
  private send(m: Inbound, text: string, retry = false) {
    return this.deliver(signal => this.channel.send(m, text, signal), retry);
  }
  private async question(m: Inbound, text: string, id: string): Promise<boolean | string> {
    if (!this.channel.question) return this.send(m, text);
    let reference: string | undefined;
    const sent = await this.deliver(async signal => { reference = await this.channel.question!(m, text, id, signal); });
    return sent ? reference ?? true : false;
  }
  /** 发送任务回复（流式卡片或降级富文本）；渠道无 task 能力时退回 send。 */
  private taskReply(m: Inbound, reply: TaskReply, retry = false) {
    return this.deliver(signal => this.channel.task
      ? this.channel.task(m, reply, signal) : this.channel.send(m, reply.text, signal), retry);
  }
  /** 投递最终结果（或 /result 取回）并记录投递状态；送达与否不影响已落盘的终态。 */
  private async result(m: Inbound, task: string, text: string, state?: TaskReply['state'], note?: string, notifyCompletion = false) {
    // The channel owns fallback and chunk deduplication; sending again here could repeat accepted chunks.
    const sent = state ? await this.taskReply(m, { id: task, state, text, note, notifyCompletion }, true) : await this.send(m, text, true);
    try { this.db.delivered(task, sent); } catch (error) { this.report(error, 'delivery-state', task); }
  }
  private canManage(m: Inbound, task: Inbound) {
    return task.account === m.account && task.chat === m.chat && task.thread === m.thread
      && (task.user === m.user || this.options.admins.includes(m.user));
  }
  private queueText(m: Inbound) {
    const visible = this.queue.flatMap((entry, index) => this.canManage(m, entry.message)
      ? [`${entry.id}（前方 ${index + (this.active ? 1 : 0)} 项）\n${entry.message.text.replace(/\s+/g, ' ').slice(0, 80)}`] : []);
    return visible.length ? `当前会话排队任务：\n${visible.join('\n\n')}\n\n/cancel <任务编号> 取消指定任务；/cancel all 清空本人当前会话的队列。`
      : '当前会话没有可查看的排队任务。';
  }
  private async cancelQueued(m: Inbound, target: string) {
    const selected = this.queue.filter(entry => target === 'all'
      ? this.key(entry.message) === this.key(m)
      : entry.id === target && this.canManage(m, entry.message));
    if (!selected.length) { await this.send(m, '没有匹配的可取消任务。使用 /status 查看当前任务，或使用 /queue 查看排队任务。'); return; }
    const cancelled: Queued[] = [];
    try {
      for (const entry of selected) {
        this.db.complete(entry.id, TaskState.Cancelled, '排队任务已取消，未执行。');
        this.queue.splice(this.queue.indexOf(entry), 1);
        cancelled.push(entry);
      }
    } catch (error) {
      this.report(error, 'cancel-queue');
    }
    this.startNext(); this.scheduleIdleCleanup();
    await Promise.all(cancelled.map(entry => entry.acknowledgement));
    const count = cancelled.length;
    await this.send(m, count === selected.length
      ? `已取消 ${count} 项排队任务。正在执行的任务不受影响。`
      : `已取消 ${count} 项，剩余排队任务取消失败，请重试。`);
  }
  private async interruptQueue(text: string) {
    const pending = this.queue.splice(0);
    // 所有等待项先同步退出队列并落盘，再执行网络通知。
    for (const entry of pending) {
      try { this.db.complete(entry.id, TaskState.Interrupted, text); }
      catch (error) { this.report(error, 'interrupt-queue', entry.id); }
    }
    await Promise.all(pending.map(async entry => {
      await entry.acknowledgement;
      await this.result(entry.message, entry.id, text);
    }));
  }
  private startNext() {
    if (this.stopping || this.active || !this.queue.length) return;
    const next = this.queue[0];
    try { this.db.startQueued(next.id); }
    catch (error) {
      this.fatal(error, 'start-queued', next.id);
      this.queueCleanup = this.interruptQueue('队列启动失败，服务已停止接收任务；排队任务已中断，请检查服务后重新发送。'); return;
    }
    this.queue.shift();
    // execute 在第一个 await 前设置 active，后续消息无法抢占 FIFO 队列。
    void this.execute(next.message, next.id, next.acknowledgement).catch(error => {
      this.fatal(error, 'queued-execution', next.id);
      this.queueCleanup = this.interruptQueue('任务调度异常，排队任务已中断，请检查服务后重新发送。');
    });
  }
  private scheduleIdleCleanup() {
    clearTimeout(this.idleTimer);
    if (this.stopping || this.active || this.queue.length) return;
    const idleMs = this.options.sessionIdleMs ?? TaskLimits.SessionIdleTimeoutMs;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.stopping || this.active || this.queue.length) return;
      this.idleCleanup = (async () => {
        await this.runtime.stop();
      })().catch(error => { this.fatal(error, 'idle-cleanup'); });
    }, idleMs);
    this.idleTimer.unref?.();
  }
  private statusText(m: Inbound): string {
    const active = this.active && this.canManage(m, this.active.message) ? this.active
      : Array.from(this.delivering).findLast(task => this.canManage(m, task.message));
    if (!active) return this.active ? '当前会话没有正在执行的任务，工作区正忙。' : '当前会话没有正在执行的任务。';
    const now = Date.now();
    return [
      `当前任务：${TaskPhaseLabel[active.phase]}`,
      `任务编号：${active.id}`,
      `已运行：${elapsedText(now - active.startedAt)}`,
      `执行时限：${elapsedText(this.options.taskTimeout)}`,
      active.lastOutputAt === undefined ? '暂未收到文字进展。' : `最近文本输出：${elapsedText(now - active.lastOutputAt)}前`,
      active.lastActivityAt === undefined ? '' : `最近活动：${elapsedText(now - active.lastActivityAt)}前${active.lastActivityDetail ? `（${active.lastActivityDetail}）` : ''}`,
      this.features.brief(this.key(active.message)),
      active.inputs?.count ? `待投递补充：${active.inputs.count} 条（属于当前任务，/cancel 一并停止）。` : '',
    ].filter(Boolean).join('\n');
  }
  async handle(m: Inbound) {
    if (this.stopping || !this.options.users.includes(m.user)) return;
    const key = this.key(m);
    const interactions = this.features.interactions;
    const questionReference = interactions.reference(key, m.replyTo);
    const command = isControlCommand(m.text);
    const queueInput = /^\/queue\s+([\s\S]*)$/.exec(m.text);
    if (m.unmentioned && (!questionReference || command || queueInput)) return;
    // ── 鉴权与去重：控制命令独立去重，普通任务在入队/接纳事务中去重 ──
    const messageKey = JSON.stringify(['feishu', m.account, m.id]);
    const enqueue = !!queueInput;
    if (queueInput) {
      m = { ...m, text: queueInput[1].trim() };
      if (!m.text) {
        try { if (!this.db.claim(messageKey)) return; } catch (error) { this.report(error, 'claim'); return; }
        await this.send(m, '用法：/queue <任务内容> 显式排队；单独 /queue 查看队列。'); return;
      }
    }
    const control = m.rejection || (!enqueue && command);
    if (control) {
      try { if (!this.db.claim(messageKey)) return; } catch (error) { this.report(error, 'claim'); return; }
      if (m.rejection) { await this.send(m, m.rejection); return; }
      if (nativeCommand(m.text)) {
        try { await this.features.handle(m); }
        catch (error) { this.report(error, 'native-command'); await this.send(m, '命令处理失败，请检查服务后重试。'); }
        return;
      }
      if (m.text === ChatCommand.Status) {
        const queued = this.queue.filter(entry => this.canManage(m, entry.message)).length;
        await this.send(m, this.statusText(m) + (queued ? `\n\n当前会话有 ${queued} 项排队任务，使用 /queue 查看和取消。` : '')); return;
      }
      if (m.text === ChatCommand.Queue) { await this.send(m, this.queueText(m)); return; }
      if (/^\/cancel\s/.test(m.text)) {
        const target = m.text.slice(ChatCommand.Cancel.length).trim();
        // 短编号解析为完整任务 ID；解析不到时保持原样走匹配失败的提示。
        const resolved = this.db.resolveTaskId(this.key(m), target) ?? target;
        const active = this.active;
        if (active?.id === resolved && this.canManage(m, active.message)) await this.cancel();
        else await this.cancelQueued(m, resolved);
        return;
      }
      if (m.text === '/file' || /^\/file\s/.test(m.text)) {
        const reference = m.text.slice('/file'.length).trim();
        if (!reference) { await this.send(m, '用法：/file <工作区相对路径>，把工作区里的文件发回聊天（图片最多 10 MiB，其它文件最多 25 MiB）。'); return; }
        try {
          const file = this.readWorkspaceFile(reference);
          const sent = await this.deliver(signal => this.channel.sendFile
            ? this.channel.sendFile(m, file, signal)
            : Promise.reject(new Error('channel does not support sendFile')), true);
          if (!sent) await this.send(m, '文件发送失败，请稍后重试；文件仍保留在工作区。');
        } catch (error) {
          if (error instanceof WorkspaceFileError) await this.send(m, error.message);
          else { this.report(error, 'send-file'); await this.send(m, '文件读取失败，请稍后重试。'); }
        }
        return;
      }
      if (m.text === '/retry' || /^\/retry\s/.test(m.text)) {
        const reference = m.text.slice('/retry'.length).trim();
        if (!reference) { await this.send(m, '用法：/retry <任务编号>（/tasks 查看）。把原任务内容作为新任务重新执行，仅限失败任务。'); return; }
        const found = this.db.taskForRetry(this.key(m), reference);
        if (!found) { await this.send(m, '任务不存在、编号不唯一或不是失败任务；/tasks 查看可重试的记录。'); return; }
        return this.submit({ ...m, id: `retry-${randomUUID()}`, text: found.prompt });
      }
      if (m.text === ChatCommand.Cancel) {
        const a = this.active;
        if (a && this.canManage(m, a.message)) await this.cancel();
        else await this.send(m, '没有可取消的本人任务。');
        return;
      }
      if (m.text === ChatCommand.Result || /^\/result\s/.test(m.text)) {
        try {
          const session = this.key(m);
          const target = m.text.slice(ChatCommand.Result.length).trim();
          const result = !target || target === 'failed'
            ? this.db.latestResult(session, target === 'failed' ? DeliveryState.Failed : undefined)
            : this.db.resultForTask(session, target);
          if (result) await this.result(m, result.task, result.text);
          else await this.send(m, '当前会话尚无可取回的结果。');
        } catch (error) { this.report(error, 'read-result'); await this.send(m, '结果暂时无法读取，请稍后重试。'); }
        return;
      }
      if (m.text === ChatCommand.New) {
        if ((this.active && this.key(this.active.message) === this.key(m)) || this.queue.some(entry => this.key(entry.message) === this.key(m))) {
          await this.send(m, '当前会话有执行中或排队任务，请等待完成，或用 /cancel 和 /cancel all 取消后再重置。'); return;
        }
        try { this.db.forget(this.key(m)); this.features.clear(this.key(m)); await this.send(m, '下一条消息将创建新会话。'); }
        catch (error) { this.report(error, 'reset-session'); await this.send(m, '会话重置失败，请稍后重试。'); }
        return;
      }
    }
    // An exact question reply can contain a path. Unrelated slash input still goes to Claude.
    const staleReply = questionReference && !interactions.has(key, questionReference);
    if (!enqueue && (questionReference || (!m.text.startsWith('/') && interactions.count(key) > 0))) {
      try { if (!this.db.claim(messageKey)) return; } catch (error) { this.report(error, 'claim'); return; }
      const questionId = questionReference ?? interactions.target(key);
      const response = m.attachment && !staleReply ? '当前正在等待文字回答，请直接回复选项或文字；本附件未加入队列。'
        : interactions.reply(key, m.text, m.replyTo);
      if (response && questionId && interactions.has(key, questionId)) {
        await interactions.notify(key, questionId, response, (text, id) => this.question(m, text, id));
      } else if (response) await this.send(m, response);
      return;
    }
    if (!enqueue && this.active) {
      try { if (!this.db.claim(messageKey)) return; } catch (error) { this.report(error, 'claim'); return; }
      try { await this.supplement(m); }
      catch (error) { this.report(error, 'automatic-steering'); await this.send(m, '引导未确认，本条未自动重试或入队；请查看 /status。'); }
      return;
    }
    return this.submit(m);
  }
  /** 显式任务接纳（普通输入与 /retry 共用）：忙时入队，空闲立即执行。
   *  去重与任务创建同事务落库；此后到 active 赋值之间无 await，
   *  同步 SQLite 保证事件循环不交错，单任务互斥因此成立。 */
  private async submit(m: Inbound) {
    const key = this.key(m);
    const messageKey = JSON.stringify(['feishu', m.account, m.id]);
    if (this.active || this.queue.length) {
      const sessionQueued = this.queue.filter(entry => this.key(entry.message) === key).length;
      if (sessionQueued >= (this.options.queuePerSessionLimit ?? TaskLimits.MaxQueuedTasksPerSession)) {
        try { if (!this.db.claim(messageKey)) return; } catch (error) { this.report(error, 'claim'); return; }
        await this.send(m, `本会话已有 ${sessionQueued} 项排队任务，达到单个会话上限，本条未接收。请等待完成，或用 /queue 和 /cancel 取消不需要的排队任务后重新发送。`);
        return;
      }
      if (this.queue.length >= (this.options.queueLimit ?? TaskLimits.MaxQueuedTasks)) {
        try { if (!this.db.claim(messageKey)) return; } catch (error) { this.report(error, 'claim'); return; }
        await this.send(m, '等待队列已满，本条消息未接收。请用 /queue 查看、取消不需要的排队任务后重新发送。'); return;
      }
      const id = randomUUID();
      try { if (!this.db.accept(id, key, messageKey, TaskState.Queued, m.text)) return; }
      catch (error) { this.report(error, 'enqueue', id); await this.send(m, '任务未加入队列，请稍后重新发送。'); return; }
      const ahead = this.queue.length + (this.active ? 1 : 0);
      const message = { ...m };
      const acknowledgement = Promise.resolve().then(() => this.send(message,
        `已加入队列，前方 ${ahead} 项任务，轮到后自动执行，无需重发。\n任务编号：${id}\n/queue 查看队列；/cancel ${id} 取消本项。`));
      this.queue.push({ id, message, acknowledgement });
      await acknowledgement; return;
    }
    const id = randomUUID();
    try { if (!this.db.accept(id, key, messageKey, TaskState.Running, m.text)) return; }
    catch (error) { this.report(error, 'accept-task', id); await this.send(m, '任务未创建，请稍后重新发送。'); return; }
    return this.execute(m, id);
  }
  private async supplement(m: Inbound) {
    const a = this.active;
    if (!a) { await this.send(m, '当前没有正在执行的本人任务；请直接发送普通消息继续会话。'); return; }
    if (this.key(a.message) !== this.key(m)) {
      await this.send(m, '工作区正在执行其他会话的任务，不能引导。请用 /queue <任务内容> 显式排队。'); return;
    }
    await a.inputs?.accept(m);
  }
  private async execute(m: Inbound, id: string, queuedAcknowledgement?: Promise<boolean>) {
    clearTimeout(this.idleTimer); this.idleTimer = undefined;
    let done!: () => void; let executionDone!: () => void;
    // active 持有工作区，直到运行时清理和终态落盘。
    const a: Active = { id, message: m, cancelled: false, opening: new AbortController(),
      startedAt: Date.now(), phase: TaskPhase.Starting,
      done: new Promise<void>(r => { done = r; }), executionDone: new Promise<void>(r => { executionDone = r; }) };
    this.active = a;
    a.inputs = new ConversationInputs({
      signal: a.opening.signal,
      prepare: async message => {
        if (!this.channel.prepare) throw new AttachmentError('当前渠道不支持附件。');
        return bounded(this.channel.prepare(message, AbortSignal.any([a.opening.signal, AbortSignal.timeout(30000)])), 30000, a.opening.signal);
      },
      steer: async input => {
        a.opening.signal.throwIfAborted();
        if (this.active !== a || !a.session || !this.runtime.steer) throw new Error('Steering unavailable');
        return bounded(this.runtime.steer(a.session, input.message.text, input.attachments), 30000, a.opening.signal);
      },
      reply: (message, text) => this.send(message, text),
    });
    const mode = this.options.replyMode ?? 'stream';
    const background = mode !== 'stream';
    // 回执与模型启动并行；最终结果等待回执结束，避免完成通知排在回执之前。
    let feedbackReady = !queuedAcknowledgement;
    let executionEnded = false;
    const queueFeedback = queuedAcknowledgement?.then(() => { feedbackReady = true; }) ?? Promise.resolve();
    let accepted = queueFeedback;
    const acknowledge = () => {
      accepted = queueFeedback.then(async () => {
        if (executionEnded || a.cancelled) return;
        await this.deliver(signal => this.channel.send(m,
          `已接收，任务正在后台执行，完成后会通知你。\n任务编号：${id}\n/status 查看进度；/cancel ${id} 取消本项。`, signal), false,
        Math.min(this.options.deliveryTimeout ?? TaskLimits.FeedbackTimeoutMs, TaskLimits.FeedbackTimeoutMs));
      });
    };
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    if (mode === 'background') acknowledge();
    else if (mode === 'auto') noticeTimer = setTimeout(acknowledge, this.options.backgroundNoticeMs ?? TaskLimits.BackgroundNoticeDelayMs);
    // 流式输出协议的闭包变量：
    let output = '';                          // 已累计的正文，仅保留末尾 24,000 码点
    let truncated = false;                    // 累计输出曾超限，最终结果前加截断说明
    const note: string | undefined = undefined; // 任务投递附注
    // ── 反馈与流式骨架：Typing 与模型启动并行；进度 250ms 合并一次；deadline 兜底 ──
    const snapshot = () => (truncated ? `（回复过长，以下保留末尾 ${TaskLimits.OutputCodePoints} 字符。）\n\n` : '') + output;
    const feedbackLimit = Math.min(this.options.deliveryTimeout ?? TaskLimits.FeedbackTimeoutMs, TaskLimits.FeedbackTimeoutMs);
    let activity = '正在回复';
    let plainAcknowledged = false;
    const feedback: TaskFeedback | undefined = background ? undefined : new TaskFeedback({
      delayMs: this.options.backgroundNoticeMs ?? TaskLimits.BackgroundNoticeDelayMs,
      ready: () => feedbackReady && !a.cancelled,
      send: async (text, activity) => {
        if (!this.channel.task && plainAcknowledged) return true;
        const sent = await this.deliver(signal => this.channel.task
          ? this.channel.task(m, { id, state: TaskState.Running, text, activity, note,
            backgroundActivity: a.phase === TaskPhase.WaitingBackground ? activity : undefined }, signal)
          : this.channel.send(m, `任务正在执行，完成后通知你。\n任务编号：${id}`, signal), false, feedbackLimit);
        plainAcknowledged ||= sent; return sent;
      },
      startTyping: this.channel.startTyping ? async () => {
        let reaction: string | undefined;
        await this.deliver(async signal => {
          reaction = await this.channel.startTyping!(m, signal);
          feedback?.typingCreated(reaction);
        }, false, feedbackLimit);
        return reaction;
      } : undefined,
      stopTyping: reaction => this.deliver(async signal => { await this.channel.stopTyping?.(m, reaction, signal); }, false, feedbackLimit),
    });
    // 这是包含初始化的总执行时限；长时间无文字输出不会单独触发取消。
    let timedOut = false;
    let promptStarted = false;
    let backgroundWaited = false;
    // 最后一轮的 stopReason 与进程清理结果；finally 的 Task finished 日志要读，必须声明在 try 外。
    let reason: string | undefined;
    let cleanup = 'clean';
    let released = false;
    let kept = false;
    let costBaseline: number | undefined;
    // 累计 token 用量与最近一次上下文/费用快照；任务结束时落库（W8）。
    const usage = { inputTokens: 0, cachedInputTokens: 0, cachedWriteTokens: 0, outputTokens: 0 };
    let context: { used: number; size: number; costUsd?: number } | undefined;
    // 进度快照节流落库：重启中断通知引用（W9）。
    let progressAt = 0;
    const deadline = setTimeout(() => {
      if (a.cancelled) return;
      timedOut = true;
      void this.cancel().catch(error => this.report(error, 'timeout-cancel', id));
    }, this.options.taskTimeout);
    const cancellationText = () => {
      if (timedOut) return '任务达到执行时限，已停止。';
      if (a.deniedTool) return `任务已停止：Claude 请求了需要人工确认的操作（${a.deniedTool}），Bridge 不代为审批。`;
      return '任务已取消。';
    };
    let status: TaskReply['state'] = TaskState.Failed; let result = '任务未正常完成。';
    let featureRun: ReturnType<AgentFeatures['begin']> | undefined;
    this.log.info({ task: id, stage: 'running' }, 'Task started');
    // ── 执行：恢复或新建会话 → 免审批模式 → prompt 与已确认未投递的补充 ──
    try {
      await this.idleCleanup;
      if (this.stopping) throw new Error('Service stopped during idle cleanup');
      a.opening.signal.throwIfAborted();
      if (m.attachment && !this.channel.prepare) throw new Error('Attachment input unavailable');
      const attachments = m.attachment ? await bounded(this.channel.prepare!(m,
        AbortSignal.any([a.opening.signal, AbortSignal.timeout(30000)])), 30000) : undefined;
      a.opening.signal.throwIfAborted();
      const binding = this.db.session(this.key(m));
      if (binding && binding.acpVersion !== this.options.adapterVersion) {
        this.log.warn({ task: id, stage: 'version-reset', from: binding.acpVersion ?? null, to: this.options.adapterVersion }, 'Adapter version changed; starting a fresh session');
        this.db.forget(this.key(m));
      }
      const old = binding && binding.acpVersion === this.options.adapterVersion ? binding.acp : undefined;
      featureRun = this.features.begin(m, text => {
        activity = text; feedback?.update(snapshot(), activity);
      });
      const openStarted = Date.now();
      a.session = await this.runtime.open(old, text => {
        if (executionEnded || a.cancelled) return;
        if (text) a.lastOutputAt = Date.now();
        const characters = Array.from(output + text);
        truncated ||= characters.length > TaskLimits.OutputCodePoints;
        output = characters.slice(-TaskLimits.OutputCodePoints).join('');
        feedback?.update(snapshot(), activity);
      }, async request => {
        if (a.cancelled || this.active !== a) return { outcome: { outcome: 'cancelled' as const } };
        // ExitPlanMode 的审批交给本人：计划正文单独送达，选项按编号或文字回答。
        const offered = (request.options ?? []).filter(o => o.optionId === 'exit-plan-bypass' || o.optionId === 'reject');
        const raw = request.toolCall?.rawInput as { plan?: unknown } | undefined;
        const contentPlan = Array.isArray(request.toolCall?.content)
          ? (request.toolCall.content as { content?: { type?: string; text?: unknown } }[])
            .flatMap(item => item.content?.type === 'text' && typeof item.content.text === 'string' ? [item.content.text] : [])
            .join('\n')
          : '';
        const plan = typeof raw?.plan === 'string' && raw.plan.trim() ? raw.plan.trim() : contentPlan.trim();
        if (!offered.length || !plan) {
          // bypassPermissions 在 prompt 前已建立；仍到达的请求是不受 bypass 影响的操作
          // （安全检查、显式 ask 规则等）。拒绝并停止任务，文案点名工具。
          a.deniedTool = request.toolCall?.title ?? request.toolCall?.toolCallId ?? '未知工具';
          this.log.warn({ task: id, stage: 'unexpected-permission' }, 'Unexpected permission request in noninteractive mode');
          return { outcome: { outcome: 'cancelled' as const } };
        }
        const planSent = await this.send(m, `Claude 已提交执行计划：\n\n${plan}`, true);
        if (!planSent || a.cancelled || this.active !== a) return { outcome: { outcome: 'cancelled' as const } };
        activity = m.group ? '等待你确认计划，请 @机器人后回复；/questions 查看。' : '等待你确认计划，直接回复即可；/questions 查看。';
        feedback?.update(snapshot(), activity);
        const answer = await this.features.interactions.ask(this.key(m), {
          sessionId: a.session!, message: '是否按以上计划执行？',
          requestedSchema: { type: 'object', properties: { action: { type: 'string', oneOf: offered.map(o => ({
            const: o.optionId, title: o.optionId === 'exit-plan-bypass' ? '批准执行' : '继续规划',
            ...(o.optionId === 'exit-plan-bypass' ? { description: '批准后立即按计划执行' } : {}) })) } }, required: ['action'] },
        }, a.opening.signal, (text, questionId) => this.question(m, text, questionId),
        { timeoutText: '计划确认已超时（10 分钟），任务已停止；重新发送任务并再次 /mode plan 可重新规划。' });
        activity = featureRun?.state.activityText('正在回复') ?? '正在回复';
        feedback?.update(snapshot(), activity);
        const optionId = answer.action === 'accept' && typeof answer.content?.action === 'string' ? answer.content.action : undefined;
        if (optionId === 'exit-plan-bypass') {
          // 批准即意味着立即执行；把会话偏好切回执行模式（D1）。
          try { this.db.setPreference(this.key(m), 'mode', 'bypassPermissions'); }
          catch (error) { this.report(error, 'plan-preference', id); }
          return { outcome: { outcome: 'selected' as const, optionId } };
        }
        if (optionId === 'reject') return { outcome: { outcome: 'selected' as const, optionId } };
        // 跳过或超时：结束本轮，不替用户继续规划，避免反复请求审批。
        void this.cancel().catch(error => this.report(error, 'plan-cancel', id));
        return { outcome: { outcome: 'cancelled' as const } };
      }, a.opening.signal, {
        ...featureRun.hooks,
        onEvent: event => {
          if (event.type === 'background' && !a.cancelled) {
            backgroundWaited = true;
            a.phase = TaskPhase.WaitingBackground;
          }
          featureRun?.hooks.onEvent?.(event);
          if (event.type === 'usage') {
            usage.inputTokens += event.usage.inputTokens;
            usage.cachedInputTokens += event.usage.cachedInputTokens;
            usage.cachedWriteTokens += event.usage.cachedWriteTokens;
            usage.outputTokens += event.usage.outputTokens;
          }
          if (event.type === 'update' && event.update.sessionUpdate === 'usage_update') {
            const cost = event.update.cost as { amount?: unknown } | undefined;
            context = { used: Number(event.update.used), size: Number(event.update.size),
              ...(typeof cost?.amount === 'number' && Number.isFinite(cost.amount) ? { costUsd: cost.amount } : {}) };
          }
          if (event.type === 'update' && !['available_commands_update', 'session_info_update'].includes(String(event.update.sessionUpdate))) {
            a.lastActivityAt = Date.now();
            a.lastActivityDetail = featureRun?.state.activityText().split('\n')[0];
            if (Date.now() - progressAt > 1000) {
              progressAt = Date.now();
              try { this.db.taskProgress(id, JSON.stringify(featureRun?.state.progressSnapshot() ?? { tools: [], files: [] })); }
              catch (error) { this.report(error, 'task-progress', id); }
            }
          }
        },
      });
      // 会话建立耗时与是否复用常驻 Adapter：衡量常驻收益、验收容器行为的依据。
      this.log.info({ task: id, stage: 'adapter-open', ms: Date.now() - openStarted, resident: this.runtime.lastOpenResident === true,
        live: this.runtime.lastOpenLive === true }, 'Adapter session opened');
      costBaseline = this.runtime.costBaseline;
      if (a.cancelled) throw new Error('cancelled');
      if (old && old !== a.session) throw new SessionRestoreError(old);
      this.db.saveSession(this.key(m), a.session, this.options.adapterVersion);
      if (a.cancelled) throw new Error('cancelled');
      featureRun.attach(a.session);
      promptStarted = true;
      let input = { message: m, attachments };
      for (;;) {
        a.opening.signal.throwIfAborted();
        a.phase = TaskPhase.Executing;
        if (featureRun.state.clearBackground()) {
          activity = featureRun.state.activityText('正在回复');
          feedback?.update(snapshot(), activity);
        }
        const prompt = this.runtime.prompt(a.session, input.message.text, input.attachments);
        a.inputs.startTurn();
        try { reason = await prompt; }
        finally { await a.inputs.endTurn(); }
        if (a.cancelled || reason !== StopReason.EndTurn) break;
        let next;
        // No await on the empty-buffer boundary: admission and closing stay atomic.
        while (!a.cancelled && a.inputs.count && !(next = await a.inputs.next())) { /* failed attachments are reported separately */ }
        if (!next) break;
        input = { message: next.message, attachments: next.attachments };
        if (output) output += '\n\n';
      }
      a.cancelled ||= reason === StopReason.Cancelled;
      status = a.cancelled ? TaskState.Cancelled : reason === StopReason.EndTurn ? TaskState.Completed : TaskState.Failed;
      result = snapshot() || (a.cancelled ? cancellationText() : '没有文本输出。');
      if (a.cancelled && output) result += `\n\n（${cancellationText()}以上为部分输出。）`;
      if (status === TaskState.Failed) {
        const explanation = incompleteReasonText(reason);
        result = output ? `${snapshot()}\n\n（${explanation}以上为部分输出。）` : explanation;
      }
    } catch (error) {
      // 取消、超时与执行异常在此统一收敛为终态与用户可读文本。
      this.report(error, 'execute', id);
      status = a.cancelled ? TaskState.Cancelled : TaskState.Failed;
      if (a.cancelled) result = cancellationText();
      else if (error instanceof SessionRestoreError) result = `原会话恢复失败，本条尚未发送给 Claude。已保留会话绑定；可重新发送以重试恢复，或先用 /new 明确新开会话。\n\n未执行的输入：\n${m.text}`;
      else if (error instanceof PreferenceUnavailableError) {
        result = `会话偏好「${error.value}」不被 Claude 支持，任务未执行。用 /config 查看可选值，或发送 /${error.category} default 恢复默认。`;
      }
      else if (error instanceof SessionMissingError) {
        // The transcript is provably gone; retrying cannot succeed and the binding only dead-ends.
        try { this.db.forget(this.key(m)); } catch (forgetError) { this.report(forgetError, 'forget-session', id); }
        result = `原会话的执行历史不再存在（可能已按保留期清理）。已解除会话绑定，直接重新发送即可从新会话开始。\n\n未执行的输入：\n${m.text}`;
      }
      else if (error instanceof AttachmentError) result = error.message;
      else if (error instanceof ClaudeFailureError) result = claudeFailureText(error.kind, error.title, error.details, error.actions);
      else if (promptStarted) result = '运行中断，任务未正常完成。请检查工作区中的已有改动，再决定是否重试。';
      else result = '任务准备失败，尚未发送给 Claude。请检查运行环境后重新发送。';
      if (output) result = `${snapshot()}\n\n（${result}以上为部分输出。）`;
    } finally {
      // 进程清理和结果落盘后交接工作区，飞书投递独立收尾。
      clearTimeout(deadline); clearTimeout(noticeTimer);
      executionEnded = true;
      const undelivered = a.inputs.close();
      if (undelivered) result += `\n\n当前任务结束，${undelivered} 条待投递补充未执行；未转入独立任务队列。`;
      const notifyCompletion = !background && (backgroundWaited || Date.now() - a.startedAt >=
        (this.options.backgroundNoticeMs ?? TaskLimits.BackgroundNoticeDelayMs));
      const progressDelivery = feedback?.stop();
      featureRun?.state.clearBackground();
      featureRun?.end();
      executionDone();
      try {
        // ACP v1 prompt completion does not guarantee background work is quiescent.
        // Close this task's session before handing off; the adapter process stays for the next
        // task and the persisted session restores context. A forced stop already under way wins.
        ({ cleanup, released, kept } = await this.finishRuntime(a, status === TaskState.Completed));
      } catch (error) {
        this.fatal(error, 'cleanup', id);
        cleanup = `failed:${errorFacts(error).errorCode ?? 'unknown'}`;
        status = TaskState.Failed;
        result += '\n\n运行进程清理失败，服务已停止接收新任务，请检查服务。';
      }
      const changes = featureRun?.state.changeSummary();
      if (changes) result += `\n\n${changes}`;
      // cost 是 Adapter 在同一进程内的累计读数。任务复用了保留的活会话时按差值记本任务费用
      // （会话打开期间模型侧的自主活动因此计入同一绑定的下一任务）；没有基线时按读数原值记录。
      if (costBaseline !== undefined && context && context.costUsd !== undefined && context.costUsd >= costBaseline) {
        context = { ...context, costUsd: Math.round((context.costUsd - costBaseline) * 1e6) / 1e6 };
      }
      if (usage.inputTokens || usage.outputTokens || usage.cachedInputTokens || usage.cachedWriteTokens || context) {
        try { this.db.recordUsage(id, { ...usage, ...(context ? { contextUsed: context.used, contextSize: context.size, costUsd: context.costUsd } : {}) }); }
        catch (error) { this.report(error, 'record-usage', id); }
      }
      try { this.db.complete(id, status, result); } catch (error) {
        this.fatal(error, 'save-result', id);
        result += '\n\n结果保存失败，服务已停止接收新任务。请保留本条回复并检查存储；不要直接重发已执行的任务。';
      }
      if (a.session) {
        try {
          const key = this.key(m);
          this.db.touchSession(key, a.session);
          const title = featureRun?.state.title;
          if (title !== undefined) this.db.setSessionTitle(key, a.session, title);
        } catch (error) { this.report(error, 'touch-session', id); }
      }
      a.phase = TaskPhase.Delivering;
      this.delivering.add(a);
      this.active = undefined;
      if (this.stopping && this.queue.length) {
        this.queueCleanup = this.interruptQueue('服务已停止接收任务，排队任务已中断且未执行，请恢复服务后重新发送。');
      }
      this.startNext(); this.scheduleIdleCleanup();
      try {
        await accepted;
        await progressDelivery;
        await this.result(m, id, result, status, note, notifyCompletion);
      } finally {
        if (this.channel.forgetTask) await this.deliver(async () => { await this.channel.forgetTask!(m, id); }, false, TaskLimits.FeedbackTimeoutMs);
        await feedback?.dispose();
        this.log.info({ task: id, status, durationMs: Date.now() - a.startedAt, cleanup, released, kept,
          ...(typeof reason === 'string' ? { stopReason: reason } : {}) }, 'Task finished');
        this.delivering.delete(a);
        done();
      }
    }
  }
  private workspaceReal?: string;
  /** 读取工作区内文件：realpath 解析并限制在真实工作区根内，拒绝目录，按类型限大小。 */
  private readWorkspaceFile(reference: string): { name: string; data: Buffer } {
    const root = this.workspaceReal ??= realpathSync(this.options.workspace);
    const target = resolvePath(root, reference);
    let real: string;
    try { real = realpathSync(target); }
    catch { throw new WorkspaceFileError('文件不存在或无法读取；请确认工作区里的相对路径。'); }
    if (real !== root && !real.startsWith(root + sep)) throw new WorkspaceFileError('路径超出工作区，不能发送工作区外的文件。');
    const stats = statSync(real);
    if (stats.isDirectory()) throw new WorkspaceFileError('这是一个目录；/file 只发送单个文件。');
    const image = /\.(png|jpe?g|gif|webp)$/i.test(real);
    const limit = image ? 10 * 1024 * 1024 : 25 * 1024 * 1024;
    if (stats.size > limit) throw new WorkspaceFileError(`文件超过 ${image ? 10 : 25} MiB 上限，请压缩后重试。`);
    return { name: basename(real), data: readFileSync(real) };
  }
  private stopRuntime(task: Active) {
    return task.runtimeCleanup ??= Promise.resolve().then(() => this.runtime.stop());
  }
  /** 任务级收尾：正常完成的任务保留会话与 Adapter；其余只关会话；强制终止已在进行或运行时不支持时沿用完整停止。 */
  private async finishRuntime(a: Active, keepSession: boolean): Promise<{ cleanup: string; released: boolean; kept: boolean }> {
    const cleanupOf = ({ leftover }: ReleaseResult) => leftover > 0 ? `leftover:${leftover}` : 'clean';
    if (a.runtimeCleanup || !this.runtime.release) {
      await this.stopRuntime(a);
      return { cleanup: this.runtime.lastStopLeftover ? `leftover:${this.runtime.lastStopLeftover}` : 'clean', released: false, kept: false };
    }
    if (keepSession && this.runtime.keep) {
      const result = await this.runtime.keep();
      return { cleanup: cleanupOf(result), released: result.resident, kept: result.live === true };
    }
    const result = await this.runtime.release();
    return { cleanup: cleanupOf(result), released: result.resident, kept: false };
  }
  /** 取消当前任务：置取消标记、中止启动、通知 Agent；宽限后仍未结束则强制停止进程。
   *  重复调用共享同一轮清理。 */
  async cancel() {
    const a = this.active; if (!a) return;
    if (a.cancellation) return a.cancellation;
    a.phase = TaskPhase.Cancelling;
    a.cancelled = true; a.opening.abort();
    this.features.cancel(this.key(a.message));
    a.cancellation = (async () => {
      if (a.session) void this.runtime.cancel(a.session).catch(error => this.report(error, 'acp-cancel'));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([a.executionDone, new Promise<void>(resolve => { timer = setTimeout(resolve, this.options.cancelGrace); })]);
      clearTimeout(timer);
      if (this.active === a) await this.stopRuntime(a);
    })();
    return a.cancellation;
  }
  /** 停机入口：取消任务、终止 Adapter，并等待活动任务完整收尾（含最终投递）。 */
  async stop() {
    this.stopping = true;
    clearTimeout(this.idleTimer); this.idleTimer = undefined;
    const pending = this.interruptQueue('服务停止，排队任务已中断且未执行，请恢复服务后重新发送。');
    const tasks = Array.from(this.delivering, task => task.done);
    if (this.active) tasks.push(this.active.done);
    try {
      try { await this.cancel(); }
      catch (error) { this.report(error, 'shutdown-cancel'); }
      await this.idleCleanup;
      await this.runtime.stop();
    } finally {
      await Promise.all([pending, ...tasks]);
      await this.queueCleanup;
    }
  }
}
