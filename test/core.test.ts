import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.ts';
import { workspacePath } from '../src/workspace.ts';

test('message claims are durable and recovery interrupts work', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'bridge-')), 'test.db');
  let db = new Store(path);
  assert.equal(db.claim('a'), true);
  assert.equal(db.claim('a'), false);
  db.task('t', 's', 'a');
  db.close();
  db = new Store(path);
  assert.equal(db.claim('a'), false);
  assert.equal(db.taskStatus('t'), 'interrupted');
  db.close();
});

test('workspace is an existing directory inside registered root', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-'));
  mkdirSync(join(root, 'project'));
  assert.equal(workspacePath(root, 'project'), join(root, 'project'));
  assert.throws(() => workspacePath(root, '..'), /outside/);
});

test('final results survive restart and are isolated by session key', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'bridge-results-')), 'test.db');
  let db = new Store(file);
  assert.equal(db.accept('t', 'owner-session', 'message'), true);
  db.complete('t', 'completed', 'final answer'); db.delivered('t', false); db.close();
  db = new Store(file);
  assert.deepEqual({ ...db.latestResult('owner-session') }, { task: 't', text: 'final answer', delivery: 'failed' });
  assert.equal(db.latestResult('other-session'), undefined); db.close();
});

test('sessions carry the adapter version and owners stay independent', () => {
  const db = new Store(':memory:');
  db.saveSession('owner-a', 'acp-1', '0.115.0');
  db.saveSession('owner-b', 'acp-9', '0.114.0');
  assert.deepEqual(db.session('owner-a'), { acp: 'acp-1', acpVersion: '0.115.0' });
  assert.deepEqual(db.session('owner-b'), { acp: 'acp-9', acpVersion: '0.114.0' });
  db.saveSession('owner-a', 'acp-2', '0.115.1');
  assert.equal(db.session('owner-a')!.acpVersion, '0.115.1');
  assert.equal(db.session('owner-b')!.acp, 'acp-9');
  db.close();
});
test('a legacy database without the version column migrates idempotently', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'bridge-legacy-')), 'legacy.db');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, acp TEXT NOT NULL, last_used_at INTEGER);
    INSERT INTO sessions VALUES ('owner-legacy', 'acp-old', ${Date.now()});
    CREATE TABLE session_history (owner TEXT NOT NULL, acp TEXT NOT NULL, at INTEGER NOT NULL, title TEXT, PRIMARY KEY(owner,acp));`);
  legacy.close();
  let db = new Store(path);
  assert.deepEqual(db.session('owner-legacy'), { acp: 'acp-old', acpVersion: null });
  db.saveSession('owner-legacy', 'acp-new', '0.115.1');
  assert.equal(db.session('owner-legacy')!.acpVersion, '0.115.1');
  db.close(); db = new Store(path); // 重复打开不再迁移、不报错
  assert.equal(db.session('owner-legacy')!.acpVersion, '0.115.1');
  db.close(); rmSync(join(path, '..'), { recursive: true, force: true });
});
test('resumeSession refuses a cross-version history entry without binding', () => {
  const db = new Store(':memory:');
  db.saveSession('owner', 'acp-1', '0.115.0');
  db.forget('owner'); // 只留 history 行，绑定清空，隔离 saveSession 的副作用
  assert.equal(db.resumeSession('owner', 'acp-1', '0.115.1'), 'stale');
  assert.equal(db.session('owner'), undefined);
  assert.equal(db.resumeSession('owner', 'acp-1', '0.115.0'), 'ok');
  assert.equal(db.session('owner')!.acp, 'acp-1');
  assert.equal(db.resumeSession('owner', 'no-such-ref', '0.115.1'), undefined);
  db.close();
});
