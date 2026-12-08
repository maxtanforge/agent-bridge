/** 任务领域值集中定义；as const 对象 + 派生联合类型（不用 enum 关键字），
 *  兼容 Node 原生 TypeScript 的可擦除语法与 tsconfig 的 erasableSyntaxOnly。 */
import type { BackgroundStatus } from './types.ts';

export const BackgroundStatusLabel: Record<BackgroundStatus, string> = {
  running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止',
};

export const TaskState = {
  Queued: 'queued', Running: 'running', Completed: 'completed', Failed: 'failed', Cancelled: 'cancelled', Interrupted: 'interrupted',
} as const;
export type TaskState = typeof TaskState[keyof typeof TaskState];
export type TaskTerminalState = Exclude<TaskState, typeof TaskState.Running | typeof TaskState.Queued>;
export type TaskReplyState = Exclude<TaskState, typeof TaskState.Interrupted | typeof TaskState.Queued>;

/** 内存中的执行阶段比持久化终态更细，用于 /status，不表示进度百分比。 */
export const TaskPhase = {
  Starting: 'starting', Executing: 'executing', WaitingBackground: 'waiting_background',
  Cancelling: 'cancelling', Delivering: 'delivering',
} as const;
export type TaskPhase = typeof TaskPhase[keyof typeof TaskPhase];
export const TaskPhaseLabel: Record<TaskPhase, string> = {
  [TaskPhase.Starting]: '准备中', [TaskPhase.Executing]: '执行中',
  [TaskPhase.WaitingBackground]: '等待后台任务',
  [TaskPhase.Cancelling]: '取消中', [TaskPhase.Delivering]: '结果发送与清理中',
};

/** 执行成功与结果送达独立记录，避免发送失败触发重复执行。 */
export const DeliveryState = { Pending: 'pending', Sent: 'sent', Failed: 'failed' } as const;
export type DeliveryState = typeof DeliveryState[keyof typeof DeliveryState];

/** 只有 end_turn 表示正常完成；限制、拒绝及未知原因均不能记为成功。 */
export const StopReason = {
  EndTurn: 'end_turn', Cancelled: 'cancelled', MaxTokens: 'max_tokens',
  MaxTurnRequests: 'max_turn_requests', Refusal: 'refusal', BackgroundFailed: 'background_failed',
  BackgroundFollowupFailed: 'background_followup_failed',
} as const;

export function incompleteReasonText(reason: string): string {
  switch (reason) {
    case StopReason.MaxTurnRequests: return '任务达到执行限制，未正常完成。';
    case StopReason.MaxTokens: return '任务达到输出长度上限，未正常完成。';
    case StopReason.Refusal: return '模型拒绝执行此请求，任务未完成。';
    case StopReason.BackgroundFailed: return '有后台任务失败或被停止。';
    case StopReason.BackgroundFollowupFailed: return 'Claude 的后台结果汇总未正常完成。';
    default: return '任务未正常完成，请检查执行情况后再继续。';
  }
}

/** AIR session failure kind → 用户可读类别；未知类别回退为未说明原因。 */
const ClaudeFailureLabels: Record<string, string> = {
  auth_required: '登录状态异常',
  access_denied: '访问被拒绝',
  rate_limited: '达到用量限制',
  quota_exhausted: '配额已用尽',
  budget_exhausted: '预算已用尽',
  context_exhausted: '上下文已耗尽',
  overloaded: '模型服务过载',
  provider_error: '模型服务错误',
  internal_error: '内部错误',
  bad_request: '请求无效',
  transport_lost: '连接中断',
  worker_shutdown: '运行进程退出',
  advisory: '提示',
};

/** 结构化失败的用户可读文本；title/details 是 Adapter 给出的原始说明，
 *  actions 是 Adapter 建议的恢复动作，转换为对应的修复提示。 */
export function claudeFailureText(kind: string | undefined, title?: string, details?: string, actions?: string[]): string {
  const label = kind !== undefined && kind in ClaudeFailureLabels ? ClaudeFailureLabels[kind] : '未说明原因';
  const hints: string[] = [];
  for (const action of actions ?? []) {
    const hint = action === 'retry' ? '可直接重新发送任务重试。'
      : action === 'login' ? '请检查模型网关的登录或凭证配置。'
      : action === 'new_session' ? '建议先用 /new 新开会话再重试。' : undefined;
    if (hint && !hints.includes(hint)) hints.push(hint);
  }
  return [`Claude 终止了本轮执行（${label}）。`, title, details, ...hints].filter(Boolean).join('\n');
}

import { nativeCommand } from './commands.ts';
export const ChatCommand = { Cancel: '/cancel', New: '/new', Result: '/result', Status: '/status', Queue: '/queue' } as const;
const controlCommands = new Set<string>(Object.values(ChatCommand));
export const isControlCommand = (text: string): boolean => controlCommands.has(text) || /^\/(?:cancel|result|retry|file)\s/.test(text) || text === '/retry' || text === '/file' || !!nativeCommand(text);

export const TaskLimits = {
  DefaultTimeoutMs: 2 * 60 * 60 * 1000,
  MaxTimeoutMs: 24 * 60 * 60 * 1000,
  OutputCodePoints: 24000,
  ProgressIntervalMs: 250,
  FeedbackTimeoutMs: 3000,
  BackgroundNoticeDelayMs: 5000,
  BackgroundFollowupGraceMs: 5000,
  SessionIdleTimeoutMs: 4 * 60 * 60 * 1000,
  MaxQueuedTasks: 20,
  MaxQueuedTasksPerSession: 5,
  RetentionSweepMs: 24 * 60 * 60 * 1000,
} as const;

/** 仅展示实际经过时间，不从文字输出频率推断工具是否卡住。 */
export function elapsedText(milliseconds: number): string {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  return `${Math.floor(seconds / 60)} 分钟 ${seconds % 60} 秒`;
}
