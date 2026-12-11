/** 进程环境配置校验。完整 Schema 的飞书字段在绑定解析（bootstrap.ts）完成后才可用，
 *  启动早期先用 baseConfigSchema 校验网关与工作区。 */
import { join } from 'node:path';
import { z } from 'zod';
import { TaskLimits } from './task.ts';
import { DefaultDataRetentionMs } from './store.ts';
export const DefaultFeishuAppName = 'AgentBridge';
export const feishuAppIdSchema = z.string().regex(/^cli_[0-9a-fA-F]{16}$/);
/** 逗号分隔的 open_id 列表；空白项被忽略。 */
const list = z.string().transform(s => s.split(',').map(x => x.trim()).filter(Boolean));
// 镜像提供数据卷根目录；本地 Node 继续使用显式选定的工作区。
function applyPathDefaults(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const env = input as Record<string, unknown>;
  const data = env.AGENTBRIDGE_DATA_DIR;
  const volume = typeof data === 'string' && data.trim() ? data : undefined;
  function pathOrDefault(value: unknown, fallback?: string) {
    return value === undefined || (typeof value === 'string' && !value.trim()) ? fallback : value;
  }
  return {
    ...env,
    WORKSPACE_ROOT: pathOrDefault(env.WORKSPACE_ROOT, volume && join(volume, 'workspace')),
    WORKSPACE_PROJECT: pathOrDefault(env.WORKSPACE_PROJECT),
    DATABASE_PATH: pathOrDefault(env.DATABASE_PATH, volume && join(volume, 'bridge', 'agentbridge.db')),
    // Bridge 把 Claude 的配置目录放进数据卷并传给 Agent，部署者不必再单独设置。
    CLAUDE_CONFIG_DIR: pathOrDefault(env.CLAUDE_CONFIG_DIR, volume && join(volume, 'claude')),
  };
}

/** 未经 preprocess 的配置字段；文档和示例环境的一致性检查读取它。 */
export const configFields = z.object({
  // 镜像提供的数据卷根目录：设置后工作区、数据库和 Claude 配置目录都从它推导。本地 Node 不设置。
  AGENTBRIDGE_DATA_DIR: z.preprocess(value => typeof value === 'string' && !value.trim() ? undefined : value, z.string().min(1).optional()),
  FEISHU_APP_ID: feishuAppIdSchema, FEISHU_APP_SECRET: z.string().min(1), FEISHU_BOT_OPEN_ID: z.string().min(1),
  // 仅作为首次扫码创建的名称建议；已有绑定不会因配置变化被重命名或重建。
  FEISHU_APP_NAME: z.string().trim().transform(name => name || DefaultFeishuAppName).default(DefaultFeishuAppName),
  // 默认允许在飞书确认页选择已有应用。false 时仅允许创建新应用。
  FEISHU_SELECT_EXISTING_APP: z.enum(['true', 'false']).default('true').transform(value => value === 'true'),
  ANTHROPIC_BASE_URL: z.preprocess(
    value => typeof value === 'string' ? value.trim() || undefined : value,
    z.string().url().regex(/^https?:\/\//, 'Expected an HTTP(S) model gateway URL').optional(),
  ),
  ALLOWED_USERS: list.refine(a => a.length > 0, 'At least one allowed user required'),
  ADMIN_USERS: list.default([]),
  WORKSPACE_ROOT: z.string().min(1), WORKSPACE_PROJECT: z.string().default('.'),
  TASK_REPLY_MODE: z.enum(['auto', 'background', 'stream']).default('stream'),
  TASK_BACKGROUND_NOTICE_MS: z.coerce.number().int().min(1000).max(60000).default(TaskLimits.BackgroundNoticeDelayMs),
  SESSION_IDLE_TIMEOUT_MS: z.coerce.number().int().min(60000).max(7 * 24 * 60 * 60 * 1000).default(TaskLimits.SessionIdleTimeoutMs),
  CLAUDE_RUNTIME_CONFIG: z.string().trim().optional(),
  DATABASE_PATH: z.string().default('data/agentbridge.db'),
  // 启动时清理更早的去重、任务、结果与会话历史行；范围一天至一年。
  DATA_RETENTION_MS: z.coerce.number().int().min(24 * 60 * 60 * 1000).max(365 * 24 * 60 * 60 * 1000).default(DefaultDataRetentionMs),
  TASK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(TaskLimits.MaxTimeoutMs).default(TaskLimits.DefaultTimeoutMs),
  CANCEL_GRACE_MS: z.coerce.number().int().min(100).max(30000).default(5000),
  QUEUE_PER_SESSION_LIMIT: z.coerce.number().int().min(1).max(TaskLimits.MaxQueuedTasks).default(TaskLimits.MaxQueuedTasksPerSession),
  // 长连接停留在重连中超过该时长则主动退出，交给部署环境重启。
  FEISHU_DISCONNECT_LIMIT_MS: z.coerce.number().int().min(60000).max(60 * 60 * 1000).default(600000),
  // 显式设置时优先于数据目录下的推导值；由 runtime 白名单传给 Agent。
  CLAUDE_CONFIG_DIR: z.string().min(1).optional(),
});

export const configSchema = z.preprocess(applyPathDefaults, configFields);

/** 绑定解析前可校验的子集；飞书应用字段与使用者白名单来自扫码绑定或手动配置。 */
export const baseConfigSchema = z.preprocess(applyPathDefaults, configFields.omit({ FEISHU_APP_ID: true, FEISHU_APP_SECRET: true, FEISHU_BOT_OPEN_ID: true, ALLOWED_USERS: true }));
