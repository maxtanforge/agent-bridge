/** SQLite 持久化：消息去重、任务/结果事务、会话映射与重启恢复。
 *  node:sqlite 是同步 API——Bridge 从鉴权到设置 active 之间无 await，
 *  单任务互斥正是建立在这个前提上，改成异步驱动库前必须重新设计加锁。 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DeliveryState, TaskState, type TaskTerminalState } from './task.ts';
import type { RuntimeHooks } from './types.ts';
type Preferences = Pick<RuntimeHooks, 'mode' | 'model' | 'effort'>;

/** 启动时清理更早行的默认保留期（30 天）。 */
export const DefaultDataRetentionMs = 30 * 24 * 60 * 60 * 1000;

/** /result 取回的结果行。 */
type ResultRow = { task: string; text: string; delivery: DeliveryState };

const ToolStatusLabel: Record<string, string> = { pending: '待执行', in_progress: '进行中', completed: '已完成', failed: '失败' };
/** 中断通知引用的进度快照文本；损坏或空快照返回空串。 */
function progressText(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as { tools?: { title?: unknown; status?: unknown }[]; files?: unknown[] };
    const parts: string[] = [];
    const toolText = (Array.isArray(parsed.tools) ? parsed.tools : []).slice(-5)
      .map(t => typeof t?.title === 'string' ? `${t.title.slice(0, 80)}（${ToolStatusLabel[String(t.status)] ?? '已结束'}）` : '')
      .filter(Boolean).join('、');
    if (toolText) parts.push(`最近操作：${toolText}`);
    const fileText = (Array.isArray(parsed.files) ? parsed.files : []).filter((f): f is string => typeof f === 'string').slice(0, 10).join('、');
    if (fileText) parts.push(`已改动文件：${fileText}`);
    return parts.length ? `\n\n中断前最近活动——${parts.join('；')}。` : '';
  } catch { return ''; }
}

export class Store {
  db: DatabaseSync;
  constructor(path: string, retentionMs: number = DefaultDataRetentionMs) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, acp TEXT NOT NULL, last_used_at INTEGER, acp_version TEXT);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, session TEXT, message TEXT, status TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS results (task TEXT PRIMARY KEY, text TEXT NOT NULL, delivery TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS session_history (owner TEXT NOT NULL, acp TEXT NOT NULL, at INTEGER NOT NULL, title TEXT, acp_version TEXT, PRIMARY KEY(owner,acp));
      CREATE TABLE IF NOT EXISTS session_preferences (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_usage (task TEXT PRIMARY KEY, input_tokens INTEGER NOT NULL DEFAULT 0, cached_input INTEGER NOT NULL DEFAULT 0,
        cached_write INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, context_used INTEGER, context_size INTEGER, cost_usd REAL, at INTEGER NOT NULL);`);
    // 版本隔离迁移：旧库缺 acp_version 列时补齐；存量行保持 NULL，读取方按不匹配处理（升级后强制一次新会话）。
    // 不用 PRAGMA table_info——它留下的未终结语句句柄在 Windows 上会锁住库文件；重复列的报错即是"已迁移"。
    for (const table of ['sessions', 'session_history']) {
      try { this.db.exec(`ALTER TABLE ${table} ADD COLUMN acp_version TEXT`); }
      catch (error) { if (!/duplicate column name/i.test(String(error))) throw error; }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      this.migrate(now);
      // 进程已丢失，历史会话无法证明工具执行到哪一步；重启保存中断通知，不重放任务。
      // 运行中的任务引用其进度快照，说明中断前最近的活动。
      const runningTasks = this.db.prepare('SELECT id,progress FROM tasks WHERE status=?').all(TaskState.Running) as { id: string; progress: string | null }[];
      for (const row of runningTasks) {
        this.db.prepare('INSERT OR IGNORE INTO results(task,text,delivery) VALUES (?,?,?)')
          .run(row.id, `服务重启，运行中的任务已中断，可能已执行部分或全部操作。请检查工作区，确认当前状态后再决定是否重试。${progressText(row.progress)}`, DeliveryState.Failed);
      }
      this.db.prepare('INSERT OR IGNORE INTO results(task,text,delivery) SELECT id,?,? FROM tasks WHERE status=?')
        .run('服务重启，排队任务已中断且未执行，请重新发送。', DeliveryState.Failed, TaskState.Queued);
      this.db.prepare('UPDATE tasks SET status=?,at=? WHERE status IN (?,?)')
        .run(TaskState.Interrupted, now, TaskState.Running, TaskState.Queued);
      // 重启后已无在途投递，待发送结果可通过 /result failed 找回。
      this.db.prepare('UPDATE results SET delivery=? WHERE delivery=?').run(DeliveryState.Failed, DeliveryState.Pending);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    // 中断标记先刷新 at，随后的按期清理不会删除刚被标记的等待项。
    this.sweepExpired(retentionMs);
  }
  /** 启动保留期的定时清理；返回停止函数。定时与失败回调可注入，供测试与停机使用。 */
  scheduleSweep(retentionMs: number, intervalMs: number = 24 * 60 * 60 * 1000, onFailed?: (error: unknown) => void): () => void {
    const timer = setInterval(() => {
      try { this.sweepExpired(retentionMs); }
      catch (error) { onFailed?.(error); }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }
  /** 按保留期清理过期行：构造时执行一次，运行期间由入口的定时器重复调用。
   *  tasks/results 以最后一次状态变更时间为准；results 不含时间列，随任务行或孤儿清理。 */
  sweepExpired(retentionMs: number = DefaultDataRetentionMs, now: number = Date.now()) {
    const expired = now - retentionMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM results WHERE task NOT IN (SELECT id FROM tasks) OR task IN (SELECT id FROM tasks WHERE at<=?)').run(expired);
      this.db.prepare('DELETE FROM tasks WHERE at<=?').run(expired);
      // 任务按最后状态变更计时，保留的任务仍需要它的去重键。
      this.db.prepare('DELETE FROM messages WHERE at<=? AND id NOT IN (SELECT message FROM tasks WHERE message IS NOT NULL)').run(expired);
      this.db.prepare('DELETE FROM session_history WHERE at<=?').run(expired);
      // 用量行跟随任务行清理；孤儿行（任务缺失）一并删除。
      this.db.prepare('DELETE FROM task_usage WHERE task NOT IN (SELECT id FROM tasks) OR task IN (SELECT id FROM tasks WHERE at<=?)').run(expired);
      // 绑定随保留期过期：Claude 侧转录默认同样按 30 天清理，过期绑定只会
      // 造成必然失败的恢复。历史行先行删除，显式 /resume 仍以历史为准。
      this.db.prepare('DELETE FROM sessions WHERE last_used_at IS NULL OR last_used_at<=?').run(expired);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private migrate(now: number) {
    const version = () => this.db.prepare('PRAGMA user_version').get()!.user_version as number;
    if (version() < 1) {
      // 旧映射的 NULL 时间戳仍禁止隐式恢复；历史保留期从本次迁移起算。
      const columns = this.db.prepare('PRAGMA table_info(sessions)').all();
      if (!columns.some(column => column.name === 'last_used_at')) this.db.exec('ALTER TABLE sessions ADD COLUMN last_used_at INTEGER');
      const historyColumns = this.db.prepare('PRAGMA table_info(session_history)').all();
      this.db.exec(`CREATE TABLE IF NOT EXISTS session_history (owner TEXT NOT NULL, acp TEXT NOT NULL, at INTEGER NOT NULL, title TEXT, PRIMARY KEY(owner,acp));
        CREATE TABLE IF NOT EXISTS session_preferences (owner TEXT PRIMARY KEY, value TEXT NOT NULL);`);
      if (historyColumns.length > 0 && !historyColumns.some(column => column.name === 'title')) {
        this.db.exec('ALTER TABLE session_history ADD COLUMN title TEXT');
      }
      // 已有历史表时，仅修复旧版以 0 记录或清理掉的无时间戳映射。
      this.db.prepare(`INSERT INTO session_history(owner,acp,at)
        SELECT id,acp,COALESCE(last_used_at,:now) FROM sessions WHERE last_used_at IS NULL OR :new_history
        ON CONFLICT(owner,acp) DO UPDATE SET at=excluded.at WHERE session_history.at=0`)
        .run({ now, new_history: historyColumns.length === 0 ? 1 : 0 });
      this.db.exec('PRAGMA user_version=1');
    }
    if (version() < 2) {
      // 执行进度快照：供重启中断通知引用，随任务行清理。
      this.db.exec('ALTER TABLE tasks ADD COLUMN progress TEXT');
      this.db.exec('PRAGMA user_version=2');
    }
    if (version() < 3) {
      // 任务原文：/tasks 预览与 /retry 需要；随任务行按保留期清理。
      this.db.exec('ALTER TABLE tasks ADD COLUMN prompt TEXT');
      this.db.exec('PRAGMA user_version=3');
    }
  }
  /** 消息去重；首次见到该消息 id 返回 true，重复事件返回 false。 */
  claim(id: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO messages VALUES (?,?)').run(id, Date.now()).changes === 1;
  }
  /** 插入 running 或 queued 任务行；运行入口经 accept 的事务调用。 */
  task(id: string, session: string, message: string, status: typeof TaskState.Running | typeof TaskState.Queued = TaskState.Running, prompt?: string) {
    this.db.prepare('INSERT INTO tasks (id,session,message,status,at,prompt) VALUES (?,?,?,?,?,?)').run(id, session, message, status, Date.now(), prompt ?? null);
  }
  /** 去重与任务创建同事务；失败整体回滚，允许同一消息稍后重试。 */
  accept(id: string, session: string, message: string, status: typeof TaskState.Running | typeof TaskState.Queued = TaskState.Running, prompt?: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claimed = this.claim(message);
      if (claimed) this.task(id, session, message, status, prompt);
      this.db.exec('COMMIT');
      return claimed;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** 队列启动不重新 claim 消息；只允许 queued → running。 */
  startQueued(id: string) {
    if (this.db.prepare('UPDATE tasks SET status=?,at=? WHERE id=? AND status=?')
      .run(TaskState.Running, Date.now(), id, TaskState.Queued).changes !== 1) throw new Error('Queued task is unavailable');
  }
  /** 终态与最终文本同事务落盘：先持久化再投递，网络失败后 /result 可取回，不重复运行 Claude。 */
  complete(id: string, status: TaskTerminalState, text: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.finish(id, status);
      this.db.prepare('INSERT OR REPLACE INTO results(task,text,delivery,attempts) VALUES (?,?,?,0)').run(id, text, DeliveryState.Pending);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** 记录投递结果并累加 attempts（含 /result 重取，不是内部 HTTP 重试次数）。 */
  delivered(id: string, success: boolean) {
    this.db.prepare('UPDATE results SET delivery=CASE WHEN delivery=? THEN delivery ELSE ? END, attempts=attempts+1 WHERE task=?')
      .run(DeliveryState.Sent, success ? DeliveryState.Sent : DeliveryState.Failed, id);
  }
  /** 按结果写入顺序取最近结果；排队任务可能先取消，不能按任务接纳顺序排序。 */
  latestResult(session: string, delivery?: DeliveryState): ResultRow | undefined {
    return this.db.prepare(`SELECT r.task,r.text,r.delivery FROM results r JOIN tasks t ON t.id=r.task
      WHERE t.session=? AND (? IS NULL OR r.delivery=?) ORDER BY r.rowid DESC LIMIT 1`)
      .get(session, delivery ?? null, delivery ?? null) as ResultRow | undefined;
  }
  resultForTask(session: string, reference: string): ResultRow | undefined {
    const id = this.resolveTaskId(session, reference);
    if (!id) return;
    return this.db.prepare(`SELECT r.task,r.text,r.delivery FROM results r JOIN tasks t ON t.id=r.task
      WHERE t.session=? AND r.task=?`).get(session, id) as ResultRow | undefined;
  }
  /** 解析本会话内的任务引用：完整 ID 或唯一前缀（至少 4 位，大小写不敏感）。
   *  歧义与过短引用返回 undefined。 */
  resolveTaskId(session: string, reference: string): string | undefined {
    if (this.db.prepare('SELECT 1 FROM tasks WHERE id=? AND session=?').get(reference, session)) return reference;
    if (reference.length < 4) return;
    const rows = this.db.prepare("SELECT id FROM tasks WHERE session=? AND id LIKE ? || '%'").all(session, reference) as { id: string }[];
    return rows.length === 1 ? rows[0].id : undefined;
  }
  /** 解析可重试的任务：仅限已保存原文的失败任务。 */
  taskForRetry(session: string, reference: string): { id: string; prompt: string } | undefined {
    const id = this.resolveTaskId(session, reference);
    if (!id) return;
    const row = this.db.prepare('SELECT prompt,status FROM tasks WHERE id=? AND session=?').get(id, session) as { prompt: string | null; status: TaskState } | undefined;
    if (row?.status !== TaskState.Failed || !row.prompt) return;
    return { id, prompt: row.prompt };
  }
  /** 本会话最近的任务记录（短编号、状态、时间与原文首行）；/tasks 的数据源。 */
  taskHistory(session: string, limit = 10): { id: string; status: TaskState; at: number | null; prompt: string | null }[] {
    return this.db.prepare('SELECT id,status,at,prompt FROM tasks WHERE session=? ORDER BY rowid DESC LIMIT ?').all(session, limit) as { id: string; status: TaskState; at: number | null; prompt: string | null }[];
  }
  finish(id: string, status: TaskTerminalState) {
    this.db.prepare('UPDATE tasks SET status=?,at=? WHERE id=?').run(status, Date.now(), id);
  }
  taskStatus(id: string): TaskState | undefined {
    return (this.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as { status: TaskState } | undefined)?.status;
  }
  /** 执行中的进度快照（工具与改动文件的有界投影）；重启中断通知引用，随任务行清理。 */
  taskProgress(id: string, snapshot: string) {
    this.db.prepare('UPDATE tasks SET progress=? WHERE id=? AND status IN (?,?)')
      .run(snapshot, id, TaskState.Running, TaskState.Queued);
  }
  /** 记录一个任务的累计 token 用量与结束时的上下文占用；随任务行被保留期清理。 */
  recordUsage(task: string, usage: { inputTokens: number; cachedInputTokens: number; cachedWriteTokens: number; outputTokens: number; contextUsed?: number; contextSize?: number; costUsd?: number }) {
    this.db.prepare(`INSERT OR REPLACE INTO task_usage(task,input_tokens,cached_input,cached_write,output_tokens,context_used,context_size,cost_usd,at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(task, Math.round(usage.inputTokens), Math.round(usage.cachedInputTokens), Math.round(usage.cachedWriteTokens), Math.round(usage.outputTokens),
        usage.contextUsed ?? null, usage.contextSize ?? null, usage.costUsd ?? null, Date.now());
  }
  /** 本会话最近一次已记录的用量；/usage 在无实时状态时的回退来源。 */
  lastUsage(owner: string): { inputTokens: number; cachedInputTokens: number; cachedWriteTokens: number; outputTokens: number; contextUsed?: number; contextSize?: number; costUsd?: number; at: number } | undefined {
    const row = this.db.prepare(`SELECT u.input_tokens AS inputTokens,u.cached_input AS cachedInputTokens,u.cached_write AS cachedWriteTokens,
      u.output_tokens AS outputTokens,u.context_used AS contextUsed,u.context_size AS contextSize,u.cost_usd AS costUsd,u.at AS at
      FROM task_usage u JOIN tasks t ON t.id=u.task WHERE t.session=? ORDER BY u.rowid DESC LIMIT 1`).get(owner) as Record<string, unknown> | undefined;
    if (!row) return;
    return { inputTokens: Number(row.inputTokens), cachedInputTokens: Number(row.cachedInputTokens), cachedWriteTokens: Number(row.cachedWriteTokens),
      outputTokens: Number(row.outputTokens), contextUsed: row.contextUsed === null ? undefined : Number(row.contextUsed),
      contextSize: row.contextSize === null ? undefined : Number(row.contextSize), costUsd: row.costUsd === null ? undefined : Number(row.costUsd), at: Number(row.at) };
  }
  /** 保留期内按用户汇总的用量；会话键 JSON 的第 5 位是用户 open_id。 */
  usageByUser(): { user: string; tasks: number; inputTokens: number; outputTokens: number; costUsd: number }[] {
    const rows = this.db.prepare(`SELECT t.session AS session,u.input_tokens AS inputTokens,u.output_tokens AS outputTokens,u.cost_usd AS costUsd
      FROM task_usage u JOIN tasks t ON t.id=u.task`).all() as { session: string; inputTokens: number; outputTokens: number; costUsd: number | null }[];
    const byUser = new Map<string, { user: string; tasks: number; inputTokens: number; outputTokens: number; costUsd: number }>();
    for (const row of rows) {
      let user = 'unknown';
      try { user = String(JSON.parse(row.session)?.[4] ?? 'unknown'); } catch { /* 旧格式键按 unknown 归并 */ }
      const entry = byUser.get(user) ?? { user, tasks: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      entry.tasks++; entry.inputTokens += row.inputTokens; entry.outputTokens += row.outputTokens;
      entry.costUsd += row.costUsd ?? 0;
      byUser.set(user, entry);
    }
    return [...byUser.values()].sort((a, b) => b.costUsd - a.costUsd || b.inputTokens - a.inputTokens);
  }
  /** 闲置回收运行资源，不删除上下文绑定；绑定仅随启动保留期清理，旧版无时间戳映射仍需显式恢复。 */
  session(id: string): { acp: string; acpVersion: string | null } | undefined {
    const row = this.db.prepare('SELECT acp,acp_version,last_used_at FROM sessions WHERE id=?').get(id) as { acp: string; acp_version: string | null; last_used_at: number | null } | undefined;
    if (!row) return;
    if (row.last_used_at === null) { this.forget(id); return; }
    return { acp: row.acp, acpVersion: row.acp_version };
  }
  /** 保存或更新会话映射，记录创建时的 adapter 版本。 */
  saveSession(id: string, acp: string, version: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      this.db.prepare('INSERT OR REPLACE INTO sessions(id,acp,last_used_at,acp_version) VALUES (?,?,?,?)').run(id, acp, now, version);
      this.db.prepare('INSERT INTO session_history(owner,acp,at,acp_version) VALUES (?,?,?,?) ON CONFLICT(owner,acp) DO UPDATE SET at=excluded.at, acp_version=excluded.acp_version').run(id, acp, now, version);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** 运行时收尾后开始计算闲置期；状态查询/回执不刷新。 */
  touchSession(id: string, acp: string) {
    this.db.prepare('UPDATE sessions SET last_used_at=? WHERE id=? AND acp=?').run(Date.now(), id, acp);
    this.db.prepare('UPDATE session_history SET at=? WHERE owner=? AND acp=?').run(Date.now(), id, acp);
  }
  /** 只列出 Bridge 能证明归属的历史，不能直接列共享 Claude 目录。 */
  setSessionTitle(owner: string, acp: string, title: string) {
    this.db.prepare('UPDATE session_history SET title=? WHERE owner=? AND acp=?').run(title || null, owner, acp);
  }
  sessionHistory(owner: string): { acp: string; at: number; title: string | null }[] {
    return this.db.prepare('SELECT acp,at,title FROM session_history WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 20').all(owner) as { acp: string; at: number; title: string | null }[];
  }
  /** 解析 /resume 的引用：完整 ID（不限列表窗口）、/sessions 的序号（1 起，最新在前）
   *  或唯一前缀（至少 8 位）。前缀歧义、越界序号和短前缀都返回 undefined。 */
  resolveSession(owner: string, reference: string): string | undefined {
    // 完整 ID 不受 /sessions 的 20 条窗口限制：旧列表里复制来的 ID 必须始终可用。
    if (this.db.prepare('SELECT 1 FROM session_history WHERE owner=? AND acp=?').get(owner, reference)) return reference;
    const history = this.sessionHistory(owner);
    if (!history.length) return;
    // 列表最多 20 项，序号只占 1–2 位；更长的纯数字串按 ID 前缀解析（UUID 可能全是数字）。
    if (/^[1-9]\d{0,1}$/.test(reference)) {
      const index = Number(reference) - 1;
      return index < history.length ? history[index].acp : undefined;
    }
    if (reference.length < 8) return;
    const lower = reference.toLowerCase();
    const matches = history.filter(row => row.acp.toLowerCase().startsWith(lower));
    return matches.length === 1 ? matches[0].acp : undefined;
  }
  /** 显式 /resume：解析成功且历史行的 adapter 版本与当前一致才建绑定；
   *  跨版本返回 'stale'（绑定不变），解析失败返回 undefined。 */
  resumeSession(owner: string, reference: string, version: string): 'ok' | 'stale' | undefined {
    const acp = this.resolveSession(owner, reference);
    if (!acp) return undefined;
    const row = this.db.prepare('SELECT acp_version FROM session_history WHERE owner=? AND acp=?').get(owner, acp) as { acp_version: string | null } | undefined;
    if (!row || (row.acp_version ?? null) !== version) return 'stale';
    this.saveSession(owner, acp, version); return 'ok';
  }
  preferences(owner: string): Preferences {
    const row = this.db.prepare('SELECT value FROM session_preferences WHERE owner=?').get(owner);
    return row ? JSON.parse(row.value as string) as Preferences : {};
  }
  setPreference(owner: string, name: keyof Preferences, value: string | undefined) {
    if (!['model', 'effort', 'mode'].includes(name) || (value !== undefined && (value.length > 160 || !value.length))
      || (name === 'mode' && value !== undefined && !['plan', 'bypassPermissions'].includes(value))) throw new Error('Invalid preference');
    const preferences = this.preferences(owner);
    if (value === undefined) delete preferences[name];
    else Object.assign(preferences, { [name]: value });
    this.db.prepare('INSERT OR REPLACE INTO session_preferences VALUES (?,?)').run(owner, JSON.stringify(preferences));
  }
  /** 删除会话映射（/new）；不删除任务结果与 Adapter 侧历史。 */
  forget(id: string) { this.db.prepare('DELETE FROM sessions WHERE id=?').run(id); }
  close() { this.db.close(); }
}
