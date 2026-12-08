import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { Feishu } from '../src/feishu.ts';

const create = () => new Feishu('cli_0123456789abcdef', 'fixture-secret', 'bot', pino({ enabled: false }));
const hooks = (f: Feishu) => f.ws as unknown as { onReady(): void; onError(error: Error): void };

test('real SDK credential rejection fails startup without exposing its payload', async () => {
  const f = create();
  f.http.defaults.adapter = async config => ({ data: { code: 1000040340, msg: 'fixture-secret', data: {} },
    status: 200, statusText: 'OK', headers: {}, config });
  try {
    await assert.rejects(f.start(async () => {}), error => {
      assert.match(String(error), /connection/i); assert.doesNotMatch(String(error), /fixture-secret/); return true;
    });
  } finally { f.stop(); }
});

test('startup waits for readiness and a later fatal error closes the channel exactly once', async () => {
  const f = create(); let ready = false; let failures = 0;
  f.ws.start = async () => {};
  try {
    const started = f.start(async () => {}, { onFatal: () => { failures++; } }).then(() => { ready = true; });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(ready, false);
    hooks(f).onReady(); await started; assert.equal(ready, true);
    hooks(f).onError(new Error('secret')); hooks(f).onError(new Error('secret'));
    assert.equal(failures, 1); assert.equal(f.ws.getConnectionStatus().state, 'idle');
  } finally { f.stop(); }
});

test('startup has a deadline and late readiness cannot revive it', async () => {
  const f = create(); f.ws.start = async () => {};
  try {
    await assert.rejects(f.start(async () => {}, { timeoutMs: 20 }), /connection/i);
    hooks(f).onReady(); assert.equal(f.ws.getConnectionStatus().state, 'idle');
  } finally { f.stop(); }
});

test('stop settles an in-flight startup without reporting a fatal error', async () => {
  const f = create(); let failures = 0; f.ws.start = async () => {};
  const started = f.start(async () => {}, { onFatal: () => { failures++; } });
  const rejected = assert.rejects(started, /stopped/i);
  f.stop(); await rejected; assert.equal(failures, 0);
});

test('invalid app ID fails before starting the SDK', async () => {
  const f = new Feishu('invalid', 'secret', 'bot', pino({ enabled: false })); let calls = 0;
  f.ws.start = async () => { calls++; };
  try { await assert.rejects(f.start(async () => {}), /app id/i); assert.equal(calls, 0); }
  finally { f.stop(); }
});

test('the watchdog exits through onFatal when reconnecting exceeds the limit', async () => {
  const f = create(); let failures = 0;
  f.ws.start = async () => {};
  try {
    const started = f.start(async () => {}, { onFatal: () => { failures++; }, disconnectLimitMs: 60000 });
    await new Promise(resolve => setImmediate(resolve));
    hooks(f).onReady();
    await started;
    const state = f as unknown as { disconnectedSince?: number; checkConnection(now?: number): void };
    state.checkConnection(Date.now());
    assert.equal(failures, 0, 'connected: no fatal');
    // SDK 触发 onReconnecting 后进入断开计时。
    (f.ws as unknown as { onReconnecting(): void }).onReconnecting();
    state.checkConnection(Date.now() + 59000);
    assert.equal(failures, 0, 'still within the limit');
    state.checkConnection(Date.now() + 61000);
    assert.equal(failures, 1, 'beyond the limit the service exits through onFatal');
    assert.equal(f.ws.getConnectionStatus().state, 'idle');
    // 停机后看门狗不再触发。
    state.checkConnection(Date.now() + 999999);
    assert.equal(failures, 1);
  } finally { f.stop(); }
});

test('reconnected clears the reconnecting timer for the watchdog', async () => {
  const f = create(); let failures = 0;
  f.ws.start = async () => {};
  try {
    const started = f.start(async () => {}, { onFatal: () => { failures++; }, disconnectLimitMs: 60000 });
    await new Promise(resolve => setImmediate(resolve));
    hooks(f).onReady();
    await started;
    const wsHooks = f.ws as unknown as { onReconnecting(): void; onReconnected(): void };
    const state = f as unknown as { disconnectedSince?: number; checkConnection(now?: number): void };
    wsHooks.onReconnecting();
    wsHooks.onReconnected();
    state.checkConnection(Date.now() + 999999);
    assert.equal(failures, 0, 'a completed reconnect resets the window');
  } finally { f.stop(); }
});
