import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpRuntime } from '../src/runtime.ts';
const permission = async () => ({ outcome: { outcome: 'cancelled' as const } });
class ShortSessionTtl extends AcpRuntime { protected override sessionTtlMs = 20; }
async function scenario(config: object, run: (rt: AcpRuntime, calls: () => any[]) => Promise<void>, Runtime: typeof AcpRuntime = AcpRuntime) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-lifecycle-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  const rt = new Runtime(process.cwd(), fileURLToPath(new URL('./fixture-lifecycle.mjs', import.meta.url)));
  try { await run(rt, () => readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))); }
  finally { await rt.stop(); if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; rmSync(dir, { recursive: true }); }
}
test('new task restores context in a fresh process with fresh callbacks and no history', async () => scenario({}, async (rt, calls) => {
  let first = ''; let second = ''; let approvals = 0; const events: any[] = [];
  const session = await rt.open(undefined, t => first += t, permission);
  await rt.prompt(session, 'one');
  const child = rt.process;
  await rt.open(session, t => second += t, async () => { approvals++; return permission(); }, undefined, { onEvent: e => events.push(e) });
  assert.notEqual(rt.process!.pid, child!.pid);
  assert.equal(second, '');
  assert.ok(events.some(e => e.type === 'update' && e.update.sessionUpdate === 'available_commands_update'));
  assert.ok(!events.some(e => e.type === 'update' && e.update.sessionUpdate === 'tool_call'));
  await rt.prompt(session, 'two');
  assert.equal(first, 'live'); assert.equal(second, 'live'); assert.equal(approvals, 1);
  assert.equal(calls().filter(c => c.method === 'initialize').length, 2);
  assert.equal(calls().filter(c => c.method === 'session/resume').length, 1);
}));
for (const resume of [true, false]) test(`restore chooses ${resume ? 'resume' : 'load'}`, async () => scenario({ resume }, async (rt, calls) => {
  await rt.open('saved', () => {}, permission);
  assert.equal(calls().filter(c => ['session/resume', 'session/load'].includes(c.method))[0].method, resume ? 'session/resume' : 'session/load');
}));
for (const config of [{ fail: true }, { resume: false, load: false }]) test(`restoration fails closed ${JSON.stringify(config)}`, async () => scenario(config, async (rt, calls) => {
  await assert.rejects(rt.open('saved', () => {}, permission), { name: 'SessionRestoreError' });
  assert.equal(calls().filter(c => c.method === 'session/new').length, 0);
  assert.equal(calls().filter(c => c.method === 'session/load').length, 0);
  await assert.rejects(rt.prompt('saved', 'input'), /not ready/);
}));
test('a missing transcript skips the doomed resume and reports the session as missing', async () => scenario({ status: 'missing' }, async (rt, calls) => {
  await assert.rejects(rt.open('saved', () => {}, permission), { name: 'SessionMissingError' });
  assert.equal(calls().filter(c => c.method === 'session/status').length, 1);
  assert.equal(calls().filter(c => c.method === 'session/resume').length, 0);
  assert.equal(calls().filter(c => c.method === 'session/new').length, 0);
  await assert.rejects(rt.prompt('saved', 'input'), /not ready/);
}));
test('a proven-alive transcript resumes without skipping status', async () => scenario({ status: 'saved' }, async (rt, calls) => {
  await rt.open('saved', () => {}, permission);
  assert.equal(calls().filter(c => c.method === 'session/status').length, 1);
  assert.equal(calls().filter(c => c.method === 'session/resume').length, 1);
}));
test('a responsive adapter exits on stdin EOF and collects its worker before any signal', async () => {
  const signals: Array<NodeJS.Signals | 0> = [];
  class Recording extends AcpRuntime {
    protected override signalProcess(child: NonNullable<AcpRuntime['process']>, signal: NodeJS.Signals | 0) {
      signals.push(signal); return super.signalProcess(child, signal);
    }
  }
  // A signal-first shutdown orphans the worker; nothing may be left running after the test.
  const workers: number[] = [];
  try { await scenario({ drainWorker: true }, async (rt, calls) => {
    await rt.open(undefined, () => {}, permission);
    for (const call of calls()) if (call.method === 'worker-spawned') workers.push(call.pid);
    await rt.stop();
    assert.ok(calls().some(call => call.method === 'worker-reaped'), 'the adapter collects its worker before it exits');
    assert.equal(rt.process, undefined);
    assert.deepEqual(signals, [], 'no signal is needed when the adapter exits on its own');
  }, Recording); }
  finally { for (const pid of workers) { try { process.kill(pid); } catch { /* already gone */ } } }
});
test('negotiated close precedes termination and has bounded grace', async () => scenario({ hangClose: true }, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  const start = Date.now(); await rt.stop();
  assert.equal(calls().filter(c => c.method === 'session/close').length, 1);
  assert.ok(Date.now() - start < 3000); assert.equal(rt.process, undefined);
}));
test('cancel ends pending prompt and invalidates reuse', async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission); const child = rt.process;
  const prompting = rt.prompt('saved', 'hang'); await rt.cancel('saved');
  assert.equal(await prompting, 'cancelled');
  await rt.open('saved', () => {}, permission);
  assert.notEqual(rt.process, child);
  assert.equal(calls().filter(c => c.method === 'session/cancel').length, 1);
}));
test('steering preserves attachments', async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  const attachments = [{ type: 'image' as const, data: 'YQ==', mimeType: 'image/png' }];
  await rt.steer('saved', 'image', attachments);
  assert.deepEqual(calls().find(c => c.method === '_session/steering').params.prompt, [{ type: 'text', text: 'image' }, ...attachments]);
}));
for (const changed of [{ mode: 'acceptEdits' }, { model: 'b' }, { effort: 'b' }]) test(`changed configuration repeats setup ${JSON.stringify(changed)}`, async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission); const pid = rt.process!.pid;
  await rt.open('saved', () => {}, permission, undefined, changed);
  assert.notEqual(rt.process!.pid, pid);
  assert.equal(calls().filter(c => c.method === 'initialize').length, 2);
  assert.equal(calls().filter(c => c.method === 'session/resume').length, 1);
}));
test('closed transport is replaced and stale child exit cannot invalidate replacement', async () => scenario({}, async rt => {
  await rt.open(undefined, () => {}, permission); const old = rt.process!;
  rt.connection!.close(new Error('broken transport'));
  await rt.open('saved', () => {}, permission);
  assert.notEqual(rt.process!.pid, old.pid);
  old.emit('exit', 1, null);
  assert.equal(await rt.prompt('saved', 'still live'), 'end_turn');
}));
test('steering validates image capability before sending', async () => scenario({ image: false }, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  await assert.rejects(rt.steer('saved', 'image', [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }]), /image input unavailable/);
  assert.equal(calls().filter(c => c.method === '_session/steering').length, 0);
}));
test('cancel prevents any further prompt on the cancelled connection', async () => scenario({}, async rt => {
  await rt.open(undefined, () => {}, permission);
  await rt.cancel('saved');
  await assert.rejects(rt.prompt('saved', 'too late'), /not ready/);
}));
test('unadvertised close is omitted while process is terminated', async () => scenario({ close: false }, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  await rt.stop();
  assert.equal(calls().filter(c => c.method === 'session/close').length, 0);
  assert.equal(rt.process, undefined);
}));
test('a different session never reuses the previous process', async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission); const pid = rt.process!.pid;
  await rt.open('other', () => {}, permission);
  assert.notEqual(rt.process!.pid, pid);
  assert.equal(calls().filter(c => c.method === 'session/resume')[0].params.sessionId, 'other');
  assert.equal(await rt.prompt('other', 'next owner'), 'end_turn');
}));
for (const preference of ['model', 'effort'] as const) test(`effective ${preference} drift is reset for the next task without interrupting the turn`, async () => scenario({}, async (rt, calls) => {
  const hooks = { [preference]: 'a' };
  await rt.open(undefined, () => {}, permission, undefined, hooks); const pid = rt.process!.pid;
  assert.equal(await rt.prompt('saved', `drift:${preference}`), 'end_turn');
  assert.equal(rt.process!.pid, pid);
  await rt.open('saved', () => {}, permission, undefined, hooks);
  assert.notEqual(rt.process!.pid, pid);
  assert.equal(calls().filter(c => c.method === 'session/set_config_option' && c.params.configId === preference && c.params.value === 'a').length, 2);
}));
test('late output from an old task cannot arrive during the next task prompt', async () => scenario({}, async rt => {
  let first = ''; let second = '';
  await rt.open(undefined, text => first += text, permission);
  await rt.prompt('saved', 'late');
  await rt.open('saved', text => second += text, permission);
  assert.equal(await rt.prompt('saved', 'delayed'), 'end_turn');
  assert.equal(first, 'live');
  assert.equal(second, 'new task');
}));
test('multiple prompts within one open retain the same connection and session', async () => scenario({}, async (rt, calls) => {
  let text = '';
  await rt.open(undefined, chunk => text += chunk, permission); const pid = rt.process!.pid;
  await rt.prompt('saved', 'first');
  await rt.prompt('saved', 'second');
  assert.equal(rt.process!.pid, pid);
  assert.equal(text, 'livelive');
  assert.deepEqual(calls().filter(c => c.method === 'session/prompt').map(c => c.params.sessionId), ['saved', 'saved']);
  assert.equal(calls().filter(c => c.method === 'initialize').length, 1);
}));

for (const variant of ['background', 'background-failed']) {
  test(`retains background work and a follow-up question after end_turn (${variant})`, { timeout: 5000 }, async () => scenario({}, async (rt, calls) => {
    const events: string[] = [];
    const counts: number[] = [];
    const answer = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const session = await rt.open('saved', chunk => events.push(chunk), permission, undefined, {
      async onQuestion() { started.resolve(); await answer.promise; return { action: 'accept', content: {} }; },
      onEvent(event) { if (event.type === 'background') counts.push(event.activity.running); },
    });
    const run = rt.prompt(session, variant);
    try {
      assert.equal(await Promise.race([run, started.promise]), undefined, 'end_turn must not release the task before the follow-up finishes');
      assert.deepEqual(events, ['started']);
      assert.ok(calls().find(c => c.method === 'initialize').params.clientCapabilities._meta.jetbrains.air.capabilities.includes('backgroundSubagents'));
    } finally { answer.resolve(); }
    assert.equal(await run, variant === 'background-failed' ? 'background_failed' : 'end_turn');
    assert.deepEqual(counts, [2, 1, 0]);
    assert.match(events.join(''), /follow-up summary/);
    assert.doesNotMatch(events.join(''), /Stale failure/);
  }));
}

for (const interruptedBy of ['cancel', 'disconnect']) {
  test(`releases the wait for background work after ${interruptedBy}`, { timeout: 5000 }, async () => scenario({}, async rt => {
    const waiting = Promise.withResolvers<void>();
    const session = await rt.open(undefined, () => {}, permission, undefined, {
      onEvent(event) { if (event.type === 'background') waiting.resolve(); },
    });
    const run = rt.prompt(session, 'background-hang');
    await waiting.promise;
    if (interruptedBy === 'cancel') {
      await rt.cancel(session);
      assert.equal(await run, 'cancelled');
    } else {
      rt.connection!.close(new Error('lost background transport'));
      await assert.rejects(run);
    }
  }));
}

test('the inner Claude worker can fail the background wait while the adapter process remains alive', async () => scenario({}, async (rt, calls) => {
  const session = await rt.open(undefined, () => {}, permission);
  const adapter = rt.process!;
  const run = rt.prompt(session, 'background-worker-exit');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<string>(resolve => { timer = setTimeout(() => resolve('still waiting'), 1000); });
    await assert.rejects(Promise.race([run, timeout]), /Claude worker connection was lost/);
    assert.equal(adapter.exitCode, null);
    assert.ok(calls().find(c => c.method === 'initialize').params.clientCapabilities._meta.jetbrains.air.capabilities.includes('sessionFailure'));
  } finally { clearTimeout(timer); }
}));

test('a typed provider error in an end_turn response is not recorded as success', async () => scenario({}, async rt => {
  const session = await rt.open(undefined, () => {}, permission);
  await assert.rejects(rt.prompt(session, 'foreground-provider-error'), /Claude prompt failed/);
}));

test('release closes the session and the next task reuses the adapter process', async () => scenario({}, async (rt, calls) => {
  const session = await rt.open(undefined, () => {}, permission); const pid = rt.process!.pid;
  assert.equal(rt.lastOpenResident, false);
  assert.deepEqual(await rt.release(), { leftover: 0, resident: true });
  assert.equal(calls().filter(c => c.method === 'session/close').length, 1);
  assert.equal(rt.process!.pid, pid, 'the adapter stays up');
  await rt.open(session, () => {}, permission);
  assert.equal(rt.process!.pid, pid, 'the next task adopts the resident process');
  assert.equal(rt.lastOpenResident, true);
  assert.equal(await rt.prompt(session, 'next'), 'end_turn');
}));
test('release falls back to a full stop when the negotiated close fails', async () => scenario({ hangClose: true }, async rt => {
  await rt.open(undefined, () => {}, permission);
  assert.deepEqual(await rt.release(), { leftover: 0, resident: false });
  assert.equal(rt.process, undefined);
}));
test('release falls back to a full stop when close is not advertised', async () => scenario({ close: false }, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  assert.deepEqual(await rt.release(), { leftover: 0, resident: false });
  assert.equal(calls().filter(c => c.method === 'session/close').length, 0);
  assert.equal(rt.process, undefined);
}));
test('stop terminates a released adapter', async () => scenario({}, async rt => {
  await rt.open(undefined, () => {}, permission);
  await rt.release();
  assert.ok(rt.process);
  await rt.stop();
  assert.equal(rt.process, undefined);
}));
test('stop during an in-flight release still terminates the process', async () => scenario({ closeDelayMs: 150 }, async rt => {
  await rt.open(undefined, () => {}, permission);
  const [released] = await Promise.all([rt.release(), rt.stop()]);
  assert.deepEqual(released, { leftover: 0, resident: true });
  assert.equal(rt.process, undefined, 'a full stop is never swallowed by an in-flight release');
}));
test('a resident adapter that died is replaced on the next open', async () => scenario({}, async rt => {
  const session = await rt.open(undefined, () => {}, permission); const pid = rt.process!.pid;
  await rt.release();
  const exited = new Promise(resolve => rt.process!.once('exit', resolve));
  rt.process!.kill('SIGKILL'); await exited;
  await rt.open(session, () => {}, permission);
  assert.notEqual(rt.process!.pid, pid);
  assert.equal(rt.lastOpenResident, false);
}));
test('a failed open on a resident adapter terminates it', async () => scenario({ fail: true }, async rt => {
  await rt.open(undefined, () => {}, permission);
  await rt.release();
  await assert.rejects(rt.open('saved', () => {}, permission));
  assert.equal(rt.process, undefined);
}));
test('notifications that arrive between tasks are dropped after release', async () => scenario({}, async rt => {
  let first = ''; let second = '';
  const session = await rt.open(undefined, text => first += text, permission);
  await rt.prompt(session, 'late'); // fixture 在 100 毫秒后补发一条同会话的通知
  await rt.release();
  await new Promise(resolve => setTimeout(resolve, 200));
  await rt.open(session, text => second += text, permission);
  assert.equal(await rt.prompt(session, 'delayed'), 'end_turn');
  assert.equal(first, 'live'); assert.equal(second, 'new task');
}));

test('a failed negotiated close reports the fallback reason', async () => scenario({ hangClose: true }, async rt => {
  const fallbacks: string[] = [];
  (rt as unknown as { options: { onReleaseFallback?: (info: { reason: string }) => void } }).options.onReleaseFallback = info => fallbacks.push(info.reason);
  await rt.open(undefined, () => {}, permission);
  await rt.release();
  assert.deepEqual(fallbacks, ['close-failed']);
}));

test('a kept session is reused live by the next task', async () => scenario({}, async (rt, calls) => {
  const session = await rt.open(undefined, () => {}, permission); const pid = rt.process!.pid;
  await rt.prompt(session, 'next');
  assert.deepEqual(await rt.keep(), { leftover: 0, resident: true, live: true });
  assert.equal(rt.process!.pid, pid);
  await rt.open(session, () => {}, permission);
  assert.equal(rt.process!.pid, pid); assert.equal(rt.lastOpenLive, true); assert.equal(rt.lastOpenResident, true);
  assert.equal(calls().filter(c => c.method === 'session/close').length, 0, 'the kept session is never closed between the two tasks');
  assert.equal(calls().filter(c => c.method === 'session/resume').length, 1);
  assert.equal(await rt.prompt(session, 'next'), 'end_turn');
}));
test('switching to another session closes the kept one first', async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  await rt.keep();
  await rt.open('other', () => {}, permission);
  const methods = calls().map(c => c.method);
  const closed = methods.indexOf('session/close'); const resumed = methods.indexOf('session/resume');
  assert.ok(closed >= 0 && closed < resumed, 'close precedes the switch');
  assert.equal(calls().filter(c => c.method === 'session/close')[0].params.sessionId, 'saved');
  assert.equal(rt.lastOpenLive, false);
  assert.equal(await rt.prompt('other', 'next'), 'end_turn');
}));
test('a new session closes the kept one first', async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  await rt.keep();
  await rt.open(undefined, () => {}, permission);
  const methods = calls().map(c => c.method);
  assert.ok(methods.indexOf('session/close') >= 0 && methods.indexOf('session/close') < methods.lastIndexOf('session/new'));
  assert.equal(rt.lastOpenLive, false);
}));
test('a kept session is released when no next task arrives before the session TTL', async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission); const pid = rt.process!.pid;
  await rt.keep();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(calls().filter(c => c.method === 'session/close').length, 1);
  assert.equal(rt.process!.pid, pid, 'the adapter stays');
  await rt.open('saved', () => {}, permission);
  assert.equal(rt.lastOpenLive, false); assert.equal(rt.process!.pid, pid, 'the process is still reused');
}, ShortSessionTtl));
test('open waits for an in-flight release of the kept session', async () => scenario({ closeDelayMs: 150 }, async rt => {
  await rt.open(undefined, () => {}, permission); const pid = rt.process!.pid;
  await rt.keep();
  const closing = rt.release(); // 模拟到期关闭正在进行时下一任务开始
  await rt.open('saved', () => {}, permission);
  await closing;
  assert.equal(rt.process!.pid, pid); assert.equal(rt.lastOpenLive, false);
  assert.equal(await rt.prompt('saved', 'next'), 'end_turn');
}));
test('preferences are re-applied when a kept session is reused', async () => scenario({}, async (rt, calls) => {
  const hooks = { model: 'a' };
  await rt.open(undefined, () => {}, permission, undefined, hooks); const pid = rt.process!.pid;
  await rt.prompt('saved', 'drift:model'); // 把会话里的当前值改成 b
  await rt.keep();
  await rt.open('saved', () => {}, permission, undefined, hooks);
  assert.equal(rt.process!.pid, pid, 'same process, same live session');
  assert.equal(rt.lastOpenLive, true);
  assert.equal(calls().filter(c => c.method === 'session/set_config_option' && c.params.configId === 'model' && c.params.value === 'a').length, 2);
}));
test('keep falls back to release when the connection is gone', async () => scenario({}, async rt => {
  await rt.open(undefined, () => {}, permission);
  const exited = new Promise(resolve => rt.process!.once('exit', resolve));
  rt.process!.kill('SIGKILL'); await exited;
  assert.deepEqual(await rt.keep(), { leftover: 0, resident: false });
}));
test('stop terminates a kept session and its adapter', async () => scenario({}, async (rt, calls) => {
  await rt.open(undefined, () => {}, permission);
  await rt.keep();
  await rt.stop();
  assert.equal(calls().filter(c => c.method === 'session/close').length, 1);
  assert.equal(rt.process, undefined);
}));
test('the cost baseline is the kept session’s last reading', async () => scenario({}, async rt => {
  const usage = (amount: number) => (rt as unknown as { notification: (params: unknown, connection: unknown) => void })
    .notification({ sessionId: 'saved', update: { sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount, currency: 'USD' } } }, rt.connection);
  await rt.open(undefined, () => {}, permission);
  assert.equal(rt.costBaseline, undefined, 'a fresh session has no baseline');
  usage(0.66);
  await rt.keep();
  await rt.open('saved', () => {}, permission);
  assert.equal(rt.lastOpenLive, true);
  assert.equal(rt.costBaseline, 0.66);
  await rt.keep();
  await rt.open('other', () => {}, permission);
  assert.equal(rt.costBaseline, undefined, 'another session has no baseline');
}));
test('notifications that arrive between tasks are dropped after keep', async () => scenario({}, async rt => {
  let first = ''; let second = '';
  const session = await rt.open(undefined, text => first += text, permission);
  await rt.prompt(session, 'late'); // fixture 在 100 毫秒后补发一条同会话的通知
  await rt.keep();
  await new Promise(resolve => setTimeout(resolve, 200));
  await rt.open(session, text => second += text, permission);
  assert.equal(await rt.prompt(session, 'delayed'), 'end_turn');
  assert.equal(first, 'live'); assert.equal(second, 'new task');
}));
