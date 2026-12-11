import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { Bridge } from '../src/bridge.ts';
import { Store } from '../src/store.ts';
import type { Runtime } from '../src/types.ts';
import { setImmediate as nextTurn } from 'node:timers/promises';

const m = { account: 'a', chat: 'c', thread: '', user: 'u', id: 'm', text: 'work' };
const capture = () => {
  const entries: Record<string, unknown>[] = [];
  const log = { info: (fields: Record<string, unknown>, msg: string) => { if (msg === 'Task finished') entries.push(fields); },
    warn: () => {}, error: () => {} };
  return { entries, log };
};
const captureAll = () => {
  const entries: Array<Record<string, unknown> & { msg: string }> = [];
  const log = { info: (fields: Record<string, unknown>, msg: string) => entries.push({ ...fields, msg }), warn: () => {}, error: () => {} };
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
    assert.equal(entries[0].released, false); // 没有 release 的运行时沿用完整停止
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

test('a finished task releases the session and keeps the adapter for the next task', async () => {
  const { entries, log } = captureAll(); let stops = 0; let releases = 0;
  const db = new Store(':memory:');
  const runtime: Runtime = { async open() { return 's'; }, async prompt() { return 'end_turn'; }, async cancel() {}, async stop() { stops++; },
    async release() { releases++; return { leftover: 0, resident: true }; } };
  const b = new Bridge(db, runtime, { async send() {} }, options, log as never);
  try {
    await b.handle(m);
    assert.equal(releases, 1); assert.equal(stops, 0, 'a normal finish no longer stops the runtime');
    assert.equal(entries.find(e => e.msg === 'Task finished')!.released, true);
    assert.equal(entries.find(e => e.msg === 'Task finished')!.cleanup, 'clean');
    const opened = entries.find(e => e.msg === 'Adapter session opened')!;
    assert.equal(opened.stage, 'adapter-open'); assert.equal(opened.resident, false); assert.equal(typeof opened.ms, 'number');
  } finally { await b.stop(); db.close(); }
});
test('leftover session processes reported by release are logged as leftover:n', async () => {
  const { entries, log } = captureAll();
  const db = new Store(':memory:');
  const runtime: Runtime = { async open() { return 's'; }, async prompt() { return 'end_turn'; }, async cancel() {}, async stop() {},
    async release() { return { leftover: 2, resident: true }; }, lastOpenResident: true };
  const b = new Bridge(db, runtime, { async send() {} }, options, log as never);
  try {
    await b.handle(m);
    assert.equal(entries.find(e => e.msg === 'Task finished')!.cleanup, 'leftover:2');
    assert.equal(entries.find(e => e.msg === 'Adapter session opened')!.resident, true);
  } finally { await b.stop(); db.close(); }
});
test('a forced cancellation still stops the runtime instead of releasing it', async () => {
  let stops = 0; let releases = 0; let finish!: () => void;
  const db = new Store(':memory:');
  const runtime: Runtime = { async open() { return 's'; }, async cancel() {}, async release() { releases++; return { leftover: 0, resident: true }; },
    async stop() { stops++; finish?.(); }, async prompt() { await new Promise<void>(resolve => { finish = resolve; }); return 'end_turn'; } };
  const b = new Bridge(db, runtime, { async send() {} }, { ...options, cancelGrace: 10 }, pino({ enabled: false }));
  try {
    const running = b.handle(m);
    while (!finish) await nextTurn(); // 等到 prompt 真正开始
    await b.cancel(); await running;
    assert.equal(stops, 1); assert.equal(releases, 0);
  } finally { await b.stop(); db.close(); }
});

const life = (prompt: () => Promise<string>, extra: Partial<Runtime> = {}) => {
  const counts = { stops: 0, keeps: 0, releases: 0 };
  const runtime: Runtime = { async open() { return 's'; }, prompt, async cancel() {}, async stop() { counts.stops++; },
    async release() { counts.releases++; return { leftover: 0, resident: true }; },
    async keep() { counts.keeps++; return { leftover: 0, resident: true, live: true }; }, ...extra };
  return { runtime, counts };
};
test('a completed task keeps its session for the next task', async () => {
  const { entries, log } = captureAll(); const { runtime, counts } = life(async () => 'end_turn', { lastOpenLive: true });
  const db = new Store(':memory:');
  const b = new Bridge(db, runtime, { async send() {} }, options, log as never);
  try {
    await b.handle(m);
    assert.deepEqual(counts, { stops: 0, keeps: 1, releases: 0 });
    const finished = entries.find(e => e.msg === 'Task finished')!;
    assert.equal(finished.kept, true); assert.equal(finished.released, true);
    assert.equal(entries.find(e => e.msg === 'Adapter session opened')!.live, true);
  } finally { await b.stop(); db.close(); }
});
test('a failed task releases its session instead of keeping it', async () => {
  const { entries, log } = captureAll(); const { runtime, counts } = life(async () => 'error');
  const db = new Store(':memory:');
  const b = new Bridge(db, runtime, { async send() {} }, options, log as never);
  try {
    await b.handle(m);
    assert.deepEqual(counts, { stops: 0, keeps: 0, releases: 1 });
    assert.equal(entries.find(e => e.msg === 'Task finished')!.kept, false);
  } finally { await b.stop(); db.close(); }
});
const withUsage = (extra: Partial<Runtime> = {}): Runtime => ({
  async open(_old, _text, _permission, _signal, hooks) {
    hooks?.onEvent?.({ type: 'update', update: { sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 1.1, currency: 'USD' } } });
    return 's';
  },
  async prompt() { return 'end_turn'; }, async cancel() {}, async stop() {},
  async release() { return { leftover: 0, resident: true }; },
  async keep() { return { leftover: 0, resident: true, live: true }; }, ...extra,
});
test('cost is recorded as the difference from the kept session’s baseline', async () => {
  const db = new Store(':memory:');
  const b = new Bridge(db, withUsage({ costBaseline: 0.66 }), { async send() {} }, options, pino({ enabled: false }));
  try {
    await b.handle(m);
    const saved = db.lastUsage(b.key(m as never))!;
    assert.ok(saved.costUsd !== undefined && Math.abs(saved.costUsd - 0.44) < 1e-9);
  } finally { await b.stop(); db.close(); }
});
test('cost without a baseline is recorded as reported', async () => {
  const db = new Store(':memory:');
  const b = new Bridge(db, withUsage(), { async send() {} }, options, pino({ enabled: false }));
  try {
    await b.handle(m);
    assert.equal(db.lastUsage(b.key(m as never))!.costUsd, 1.1);
  } finally { await b.stop(); db.close(); }
});
