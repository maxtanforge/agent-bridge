/** 脱敏日志字段：仅输出白名单内的错误类别与代码，不输出异常消息、请求头或环境变量。 */
import type { Logger } from 'pino';
import { DeliveryError } from './delivery-error.ts';
export type DiagnosticLogger = Pick<Logger, 'info' | 'warn' | 'error'>;

/** 全部日志 stage 的契约；test/log-surface.test.ts 双向钉住它和 src 里的字面量。 */
export const LOG_STAGES = [
  // bridge.ts
  'delivery', 'delivery-state', 'cancel-queue', 'interrupt-queue', 'start-queued', 'queued-execution',
  'idle-cleanup', 'claim', 'native-command', 'send-file', 'read-result', 'reset-session',
  'automatic-steering', 'enqueue', 'accept-task', 'timeout-cancel', 'unexpected-permission', 'running', 'version-reset',
  'plan-preference', 'plan-cancel', 'task-progress', 'execute', 'forget-session', 'cleanup',
  'adapter-open',
  'record-usage', 'save-result', 'touch-session', 'acp-cancel', 'shutdown-cancel',
  // feishu.ts / feishu-replies.ts
  'feishu-connection', 'feishu-watchdog', 'feishu-reconnect', 'message-handling',
  'stream-create', 'stream-reply', 'stream-update', 'stream-activity', 'stream-activity-clear', 'stream-close',
  // main.ts / bootstrap.ts / diagnostics.ts
  'startup', 'shutdown', 'preheat', 'retention-sweep', 'runtime-cleanup', 'session-close',
  'workspace-directory', 'state-directory', 'claude-config-directory', 'feishu-binding', 'database',
] as const;
export type LogStage = (typeof LOG_STAGES)[number];

export class StartupStorageError extends Error {
  readonly stage: 'workspace-directory' | 'state-directory' | 'claude-config-directory' | 'feishu-binding' | 'database';
  readonly storagePath: string;

  constructor(stage: StartupStorageError['stage'], storagePath: string, cause: unknown) {
    super('Startup storage is unavailable', { cause });
    this.stage = stage;
    this.storagePath = storagePath;
  }
}
export function errorFacts(error: unknown) {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const names = ['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError', 'DeliveryError', 'PreferenceUnavailableError'];
  const codes = ['ERR_SQLITE_ERROR', 'SQLITE_BUSY', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ABORT_ERR', 'EACCES', 'EPERM', 'ENOENT', 'EROFS', 'ENOTDIR', 'ENOSPC', 'ACP_TERMINATION_TIMEOUT', 'PREFERENCE_UNAVAILABLE'];
  const delivery = error instanceof DeliveryError ? error : undefined;
  const errorKind = typeof value.name === 'string' && names.includes(value.name) ? value.name : 'UnknownError';
  return {
    errorKind,
    errorCode: typeof value.code === 'string' && codes.includes(value.code) ? value.code : undefined,
    sqliteCode: typeof value.errcode === 'number' ? value.errcode : undefined,
    deliveryCategory: delivery && ['api', 'transient', 'permanent'].includes(delivery.category) ? delivery.category : undefined,
    apiCode: typeof delivery?.code === 'number' ? delivery.code : undefined,
    retryable: delivery?.retryable,
    errorMessage: errorKind === 'UnknownError' ? errorExcerpt(error) : undefined,
  };
}
/** 有界单行脱敏摘录：不做过白名单判断，由调用方决定是否携带。 */
export function errorExcerpt(error: unknown): string | undefined {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const source = typeof value.message === 'string' && value.message ? value.message
    : typeof error === 'string' ? error : undefined;
  if (source === undefined) return undefined;
  const line = source.replace(/\s+/g, ' ')
    .replace(/(https?:\/\/[^ ?]*)\?[^ ]*/g, '$1?…')
    .replace(/[A-Za-z0-9][A-Za-z0-9_.-]{31,}/g, '…');
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}
