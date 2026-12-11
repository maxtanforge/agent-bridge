import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { TaskState } from '../src/task.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const day = 24 * 60 * 60 * 1000;

test('startup retention removes expired dedup, task, result and history rows and keeps recent ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    let db = new Store(path);
    const expired = Date.now() - 31 * day;
    db.accept('recent-task', 'session', 'recent-message');
    db.complete('recent-task', TaskState.Completed, 'recent result');
    db.accept('sent-task', 'session', 'sent-message');
    db.complete('sent-task', TaskState.Completed, 'sent result');
    db.delivered('sent-task', true);
    db.saveSession('session', 'acp-recent', 'v');
    db.db.prepare('INSERT INTO messages VALUES (?,?)').run('old-message', expired);
    db.db.prepare('INSERT INTO tasks (id,session,message,status,at) VALUES (?,?,?,?,?)').run('old-task', 'old-session', 'old-message', TaskState.Completed, expired);
    db.db.prepare('INSERT INTO results(task,text,delivery) VALUES (?,?,?)').run('old-task', 'old result', 'pending');
    db.db.prepare('INSERT INTO session_history(owner,acp,at) VALUES (?,?,?)').run('old-session', 'acp-old', expired);
    db.close();

    db = new Store(path, 30 * day);
    try {
      assert.equal(db.claim('old-message'), true, 'expired dedup row should be claimable again');
      assert.equal(db.claim('recent-message'), false, 'recent dedup row should remain');
      assert.equal(db.taskStatus('old-task'), undefined);
      assert.equal(db.taskStatus('recent-task'), TaskState.Completed);
      assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM results WHERE task=?').get('old-task')!.n, 0);
      assert.equal(db.latestResult('session')?.text, 'sent result');
      assert.equal(db.latestResult('session', 'failed')?.text, 'recent result');
      assert.equal(db.resultForTask('session', 'sent-task')?.delivery, 'sent');
      assert.equal(db.latestResult('old-session'), undefined);
      assert.deepEqual(db.sessionHistory('old-session'), []);
      assert.ok(db.sessionHistory('session').some(entry => entry.acp === 'acp-recent'));
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('restart interrupt marking happens before retention so old waiting work stays retrievable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    let db = new Store(path);
    db.accept('queued', 'session', 'message', TaskState.Queued);
    const expired = Date.now() - 40 * day;
    db.db.prepare('UPDATE tasks SET at=? WHERE id=?').run(expired, 'queued');
    db.db.prepare('UPDATE messages SET at=? WHERE id=?').run(expired, 'message');
    db.close();

    db = new Store(path, 30 * day);
    try {
      assert.equal(db.taskStatus('queued'), TaskState.Interrupted);
      assert.match(db.latestResult('session')!.text, /中断/);
      assert.equal(db.accept('replay', 'session', 'message'), false);
      assert.equal(db.taskStatus('replay'), undefined);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('restart records a retrievable notice for an interrupted running task', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    let db = new Store(path);
    db.accept('running', 'session', 'message');
    db.db.prepare('UPDATE tasks SET at=? WHERE id=?').run(Date.now() - 40 * day, 'running');
    db.close();

    db = new Store(path, 30 * day);
    try {
      assert.equal(db.taskStatus('running'), TaskState.Interrupted);
      const result = db.resultForTask('session', 'running');
      assert.match(result?.text ?? '', /中断.*可能已执行.*请检查工作区/);
      assert.equal(db.latestResult('session', 'failed')?.task, 'running');
      assert.equal(db.resultForTask('other', 'running'), undefined);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('restart preserves an existing result for an interrupted running task', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    let db = new Store(path);
    db.accept('running', 'session', 'message');
    db.db.prepare('INSERT INTO results(task,text,delivery,attempts) VALUES (?,?,?,?)').run('running', 'saved result', 'sent', 2);
    db.close();

    db = new Store(path);
    try {
      assert.equal(db.taskStatus('running'), TaskState.Interrupted);
      assert.equal(db.resultForTask('session', 'running')?.text, 'saved result');
      assert.equal(db.resultForTask('session', 'running')?.delivery, 'sent');
      assert.equal(db.db.prepare('SELECT attempts FROM results WHERE task=?').get('running')?.attempts, 2);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('a legacy mapping without a timestamp remains available for explicit resume only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, acp TEXT NOT NULL);
      INSERT INTO sessions VALUES ('owner','legacy');`);
    legacy.close();

    const db = new Store(path);
    try {
      // 无时间戳的绑定不可自动恢复（保持原语义）；迁移补出的 history 行 acp_version 为 NULL，
      // 按版本隔离规则视为升级前会话，显式 /resume 也拒绝（可 /new）。
      assert.equal(db.session('owner'), undefined);
      assert.deepEqual(db.sessionHistory('owner').map(entry => entry.acp), ['legacy']);
      assert.equal(db.resumeSession('other', 'legacy', 'v'), undefined);
      assert.equal(db.resumeSession('owner', 'legacy', 'v'), 'stale');
      assert.equal(db.session('owner'), undefined);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('startup repairs pruned legacy history once and lets it expire normally', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  const now = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, acp TEXT NOT NULL, last_used_at INTEGER);
      INSERT INTO sessions VALUES ('owner','missing',NULL), ('titled-owner','titled',NULL);
      CREATE TABLE session_history (owner TEXT NOT NULL, acp TEXT NOT NULL, at INTEGER NOT NULL, title TEXT, PRIMARY KEY(owner,acp));
      INSERT INTO session_history VALUES ('titled-owner','titled',0,'A legacy title');`);
    legacy.prepare('INSERT INTO sessions VALUES (?,?,?)').run('known-owner', 'already-pruned', now - day / 2);
    legacy.close();

    let db = new Store(path, day);
    try {
      assert.deepEqual(db.sessionHistory('owner').map(entry => entry.at), [now]);
      assert.deepEqual(db.sessionHistory('titled-owner').map(entry => entry.title), ['A legacy title']);
      assert.deepEqual(db.sessionHistory('known-owner'), []);
      assert.equal(db.session('known-owner')!.acp, 'already-pruned');
    } finally { db.close(); }

    t.mock.timers.tick(day);
    db = new Store(path, day);
    try {
      assert.deepEqual(db.sessionHistory('owner'), []);
      assert.deepEqual(db.sessionHistory('titled-owner'), []);
    } finally { db.close(); }

    db = new Store(path, 2 * day);
    try {
      assert.deepEqual(db.sessionHistory('owner'), []);
      assert.equal(db.resumeSession('owner', 'missing', 'v'), undefined);
      assert.deepEqual(db.sessionHistory('known-owner'), []);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('startup retention removes expired session bindings but keeps recent ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    let db = new Store(path);
    db.saveSession('recent-owner', 'acp-recent', 'v');
    db.db.prepare('INSERT INTO sessions (id,acp,last_used_at) VALUES (?,?,?)').run('stale-owner', 'acp-stale', Date.now() - 31 * day);
    db.db.prepare('INSERT INTO sessions (id,acp,last_used_at) VALUES (?,?,?)').run('legacy-owner', 'acp-legacy', null);
    db.close();

    db = new Store(path, 30 * day);
    try {
      assert.equal(db.session('stale-owner'), undefined, 'a binding older than retention cannot point at a live transcript');
      assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id=?').get('stale-owner')!.n, 0);
      assert.equal(db.session('legacy-owner'), undefined, 'timestamp-less bindings stay non-resumable');
      assert.equal(db.session('recent-owner')!.acp, 'acp-recent');
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('retention also removes result rows whose task row is already gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    let db = new Store(path);
    db.db.prepare('INSERT INTO results(task,text,delivery) VALUES (?,?,?)').run('orphan', 'orphan result', 'pending');
    db.close();

    db = new Store(path, 30 * day);
    try {
      assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM results WHERE task=?').get('orphan')!.n, 0);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('a running instance sweeps expired rows without waiting for a restart', () => {
  const db = new Store(':memory:', 30 * day);
  try {
    db.accept('recent-task', 'session', 'recent-message');
    db.complete('recent-task', TaskState.Completed, 'recent result');
    db.saveSession('session', 'acp-recent', 'v');
    const expired = Date.now() - 31 * day;
    db.db.prepare('INSERT INTO messages VALUES (?,?)').run('old-message', expired);
    db.db.prepare('INSERT INTO tasks (id,session,message,status,at) VALUES (?,?,?,?,?)').run('old-task', 'old-session', 'old-message', TaskState.Completed, expired);
    db.db.prepare('INSERT INTO results(task,text,delivery) VALUES (?,?,?)').run('old-task', 'old result', 'pending');
    db.db.prepare('INSERT INTO session_history(owner,acp,at) VALUES (?,?,?)').run('old-session', 'acp-old', expired);
    db.db.prepare('INSERT INTO sessions(id,acp,last_used_at) VALUES (?,?,?)').run('old-session', 'acp-old', expired);
    db.sweepExpired(30 * day);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM tasks').get()!.n, 1);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM results').get()!.n, 1);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM messages').get()!.n, 1);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM session_history').get()!.n, 1);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM sessions').get()!.n, 1);
    // 保留期内的任务行连带保留其去重键。
    assert.ok(db.db.prepare('SELECT 1 FROM messages WHERE id=?').get('recent-message'));
  } finally { db.close(); }
});

test('task usage is recorded, owner-scoped, aggregated and swept with tasks', () => {
  const db = new Store(':memory:', 30 * day);
  try {
    const keyOf = (user: string) => JSON.stringify(['feishu', 'app', 'chat', '', user, 'w']);
    db.accept('t1', keyOf('alice'), 'm1');
    db.accept('t2', keyOf('bob'), 'm2');
    db.recordUsage('t1', { inputTokens: 100, cachedInputTokens: 50, cachedWriteTokens: 10, outputTokens: 20, contextUsed: 5000, contextSize: 100000, costUsd: 0.25 });
    db.recordUsage('t2', { inputTokens: 200, cachedInputTokens: 0, cachedWriteTokens: 0, outputTokens: 5 });
    const last = db.lastUsage(keyOf('alice'))!;
    assert.equal(last.inputTokens, 100);
    assert.equal(last.outputTokens, 20);
    assert.equal(last.costUsd, 0.25);
    assert.equal(last.contextUsed, 5000);
    assert.equal(db.lastUsage(keyOf('carol')), undefined);
    const stats = db.usageByUser();
    assert.deepEqual(stats.find(r => r.user === 'bob'), { user: 'bob', tasks: 1, inputTokens: 200, outputTokens: 5, costUsd: 0 });
    // 过期任务行连带清理其用量行。
    db.db.prepare('UPDATE tasks SET at=? WHERE id=?').run(Date.now() - 31 * day, 't1');
    db.sweepExpired(30 * day);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM task_usage').get()!.n, 1);
    assert.equal(db.lastUsage(keyOf('alice')), undefined);
  } finally { db.close(); }
});

test('a full session id resumes even when it scrolled out of the /sessions window', () => {
  const db = new Store(':memory:');
  try {
    for (let i = 0; i < 25; i++) db.saveSession('owner', `session-${String(i).padStart(2, '0')}-aaaa-4bbb-8ccc-000000000000`, 'v');
    const oldest = 'session-00-aaaa-4bbb-8ccc-000000000000';
    assert.equal(db.resolveSession('owner', oldest), oldest, 'exact ids resolve beyond the newest 20');
    // 序号与前缀仍只在最近 20 条内解析。
    assert.equal(db.resolveSession('owner', '21'), undefined);
    assert.equal(db.resolveSession('owner', 'session-01'), undefined);
    assert.equal(db.resumeSession('owner', oldest, 'v'), 'ok');
    assert.equal(db.session('owner')!.acp, oldest);
  } finally { db.close(); }
});

test('a v1 database gains the progress column without losing rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, session TEXT, message TEXT, status TEXT, at INTEGER);
      INSERT INTO tasks VALUES ('kept','owner','message','completed',${Date.now() - day});
      PRAGMA user_version=1;`);
    legacy.close();
    const db = new Store(path);
    try {
      assert.equal(db.db.prepare('PRAGMA user_version').get()!.user_version, 3);
      assert.ok(db.db.prepare('PRAGMA table_info(tasks)').all().some((c: { name: string }) => c.name === 'progress'));
      assert.equal(db.taskStatus('kept'), TaskState.Completed);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('task progress is stored while running and quoted in the restart interruption notice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-retention-'));
  const path = join(dir, 'bridge.db');
  try {
    let db = new Store(path);
    db.accept('prog', 'owner', 'message');
    db.taskProgress('prog', JSON.stringify({ tools: [{ title: 'Running tests', status: 'in_progress' }, { title: 'Edit runtime.ts', status: 'completed' }], files: ['src/runtime.ts'] }));
    db.close();
    db = new Store(path, 30 * day);
    try {
      assert.equal(db.taskStatus('prog'), TaskState.Interrupted);
      const text = db.resultForTask('owner', 'prog')!.text;
      assert.match(text, /中断前最近活动/);
      assert.match(text, /Running tests/);
      assert.match(text, /src\/runtime\.ts/);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('task prompts are stored and references resolve to failed tasks for retry', () => {
  const db = new Store(':memory:');
  try {
    db.accept('11111111-aaaa-4bbb-8ccc-000000000001', 'owner', 'm1', TaskState.Running, '重试我');
    db.complete('11111111-aaaa-4bbb-8ccc-000000000001', TaskState.Failed, 'boom');
    db.accept('22222222-aaaa-4bbb-8ccc-000000000002', 'owner', 'm2', TaskState.Running, '成功任务');
    db.complete('22222222-aaaa-4bbb-8ccc-000000000002', TaskState.Completed, 'done');
    const row = db.db.prepare('SELECT prompt FROM tasks WHERE id=?').get('11111111-aaaa-4bbb-8ccc-000000000001') as { prompt: string };
    assert.equal(row.prompt, '重试我');
    assert.deepEqual(db.taskForRetry('owner', '11111111'), { id: '11111111-aaaa-4bbb-8ccc-000000000001', prompt: '重试我' });
    assert.equal(db.taskForRetry('owner', '22222222'), undefined, 'completed tasks are not retryable');
    assert.equal(db.taskForRetry('other-owner', '11111111'), undefined, 'retry stays owner-scoped');
    assert.equal(db.taskForRetry('owner', '11'), undefined, 'short prefixes below four characters are refused');
    assert.equal(db.taskForRetry('owner', 'missing0'), undefined);
    assert.equal(db.resolveTaskId('owner', '11111111-aaaa-4bbb-8ccc-000000000001'), '11111111-aaaa-4bbb-8ccc-000000000001');
    const history = db.taskHistory('owner');
    assert.equal(history.length, 2);
    assert.equal(history[0].prompt, '成功任务');
    // /result 的短编号解析。
    assert.equal(db.resultForTask('owner', '11111111')?.task, '11111111-aaaa-4bbb-8ccc-000000000001');
  } finally { db.close(); }
});

test('the scheduled sweep runs on its interval and stops when cancelled', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const db = new Store(':memory:', 30 * day);
  const failures: unknown[] = [];
  try {
    db.accept('old-sweep', 'owner', 'm-old');
    db.db.prepare('UPDATE tasks SET at=? WHERE id=?').run(Date.now() - 31 * day, 'old-sweep');
    const stop = db.scheduleSweep(30 * day, 1000, e => failures.push(e));
    t.mock.timers.tick(1000);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM tasks').get()!.n, 0, 'the interval sweep removed the expired row');
    db.accept('kept', 'owner', 'm-kept');
    db.db.prepare('UPDATE tasks SET at=? WHERE id=?').run(Date.now() - 31 * day, 'kept');
    stop();
    t.mock.timers.tick(5000);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM tasks').get()!.n, 1, 'a stopped sweep does nothing');
    assert.equal(failures.length, 0);
  } finally { db.close(); }
});
