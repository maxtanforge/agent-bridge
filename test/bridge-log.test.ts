import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { Bridge } from '../src/bridge.ts';
import { Store } from '../src/store.ts';
import type { Runtime } from '../src/types.ts';

const m = { account: 'a', chat: 'c', thread: '', user: 'u', id: 'm', text: 'work' };
const capture = () => {
  const entries: Record<string, unknown>[] = [];
  const log = { info: (fields: Record<string, unknown>, msg: string) => { if (msg === 'Task finished') entries.push(fields); },
    warn: () => {}, error: () => {} };
  return { entries, log };
};
const options = { adapterVersion: 'v', users: ['u'], admins: [], workspace: 'w', taskTimeout: 10000, cancelGrace: 10 };

test('a completed task logs duration, stop reason and clean cleanup', async () => {
  const { entries, log } = capture();
  const db = new Store(':memory:');
  const runtime: Runtime = { async open() { return 's'; }, async prompt() { return 'end_turn'; }, async cancel() {}, async stop() {} };
  const b = new Bridge(db, runtime, { async send() {} }, options, log as never);
  try {
    await b.handle(m);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, 'completed');
    assert.equal(entries[0].stopReason, 'end_turn');
    assert.equal(entries[0].cleanup, 'clean');
    assert.equal(typeof entries[0].durationMs, 'number');
  } finally { await b.stop(); db.close(); }
});

test('a failed cleanup logs failed:<code> and the task stays failed', async () => {
  const { entries, log } = capture();
  const db = new Store(':memory:'); let fatal = 0;
  const failure = Object.assign(new Error('cleanup timeout'), { code: 'ACP_TERMINATION_TIMEOUT' });
  const runtime: Runtime = { async open() { return 's'; }, async prompt() { return 'end_turn'; }, async cancel() {}, async stop() { throw failure; } };
  const b = new Bridge(db, runtime, { async send() {} }, { ...options, onFatal: () => { fatal++; } }, log as never);
  try {
    await b.handle(m);
    assert.equal(fatal, 1);
    assert.equal(entries[0].status, 'failed');
    assert.equal(entries[0].cleanup, 'failed:ACP_TERMINATION_TIMEOUT');
    assert.equal(entries[0].stopReason, 'end_turn'); // prompt 已成功，清理在其后失败
  } finally { await b.stop().catch(() => {}); db.close(); }
});

test('a leftover-reported cleanup logs leftover:<n>', async () => {
  const { entries, log } = capture();
  const db = new Store(':memory:');
  const runtime: Runtime = { async open() { return 's'; }, async prompt() { return 'end_turn'; }, async cancel() {}, async stop() {},
    lastStopLeftover: 2 };
  const b = new Bridge(db, runtime, { async send() {} }, options, log as never);
  try {
    await b.handle(m);
    assert.equal(entries[0].cleanup, 'leftover:2');
  } finally { await b.stop(); db.close(); }
});

const versionKey = JSON.stringify(['feishu', m.account, m.chat, m.thread, m.user, 'w']);
const versionLog = () => { const entries: Record<string, unknown>[] = [];
  return { entries, log: { info: () => {}, warn: (f: Record<string, unknown>) => entries.push(f), error: () => {} } }; };

test('a version-mismatched binding resets to a fresh session with a version-reset log', async () => {
  const { entries, log } = versionLog();
  const db = new Store(':memory:');
  db.saveSession(versionKey, 'acp-old', '0.114.0');
  let openedWith: string | undefined; let openedCount = 0;
  const runtime: Runtime = { async open(old) { openedCount++; openedWith = old; return 'acp-new'; },
    async prompt() { return 'end_turn'; }, async cancel() {}, async stop() {} };
  const b = new Bridge(db, runtime, { async send() {} }, { ...options, adapterVersion: '0.115.1' }, log as never);
  try {
    await b.handle(m);
    assert.equal(openedCount, 1);
    assert.equal(openedWith, undefined); // 不 resume
    const reset = entries.filter(e => e.stage === 'version-reset');
    assert.equal(reset.length, 1);
    assert.equal(db.session(versionKey)!.acp, 'acp-new'); // 新绑定带新版本
    assert.equal(db.session(versionKey)!.acpVersion, '0.115.1');
  } finally { await b.stop(); db.close(); }
});
test('a version-matched binding resumes exactly as before', async () => {
  const db = new Store(':memory:');
  db.saveSession(versionKey, 'acp-old', '0.115.1');
  let openedWith: string | undefined;
  const runtime: Runtime = { async open(old) { openedWith = old; return 'acp-old'; }, async prompt() { return 'end_turn'; }, async cancel() {}, async stop() {} };
  const b = new Bridge(db, runtime, { async send() {} }, { ...options, adapterVersion: '0.115.1' }, pino({ enabled: false }));
  try { await b.handle(m); assert.equal(openedWith, 'acp-old'); }
  finally { await b.stop(); db.close(); }
});
test('an unreadable adapter version (unknown) behaves as a mismatch', async () => {
  const db = new Store(':memory:');
  db.saveSession(versionKey, 'acp-old', '0.114.0');
  let openedWith: string | undefined;
  const runtime: Runtime = { async open(old) { openedWith = old; return 'acp-new'; }, async prompt() { return 'end_turn'; }, async cancel() {}, async stop() {} };
  const b = new Bridge(db, runtime, { async send() {} }, { ...options, adapterVersion: 'unknown' }, pino({ enabled: false }));
  try { await b.handle(m); assert.equal(openedWith, undefined); }
  finally { await b.stop(); db.close(); }
});
