import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { AcpRuntime } from '../src/runtime.ts';
import { Bridge } from '../src/bridge.ts';
import { Store } from '../src/store.ts';
import type { Runtime } from '../src/types.ts';
import { fileURLToPath } from 'node:url';

const user = { account: 'a', chat: 'c', thread: '', user: 'u' };
const planRequest: RequestPermissionRequest = {
  sessionId: 's',
  toolCall: { toolCallId: 't1', title: 'ExitPlanMode', rawInput: { plan: '## 计划\n1. 改 runtime.ts\n2. 补测试' } },
  options: [
    { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_always' },
    { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' },
    { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
  ],
};

async function until(predicate: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) assert.fail('condition not met in time');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function planRuntime() {
  const recorded: { request?: RequestPermissionRequest; response?: RequestPermissionResponse } = {};
  let cancelled = false;
  const runtime: Runtime = {
    async open(_old, _cb, permission) {
      recorded.request = undefined;
      (runtime as unknown as { ask: (r: RequestPermissionRequest) => Promise<RequestPermissionResponse> }).ask = async request => {
        recorded.request = request;
        const response = await permission(request);
        recorded.response = response;
        return response;
      };
      return 's';
    },
    async prompt() {
      const ask = (runtime as unknown as { ask?: (r: RequestPermissionRequest) => Promise<RequestPermissionResponse> }).ask!;
      const response = await ask(planRequest);
      return cancelled || response.outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn';
    },
    async cancel() { cancelled = true; }, async stop() {},
  };
  return { runtime, recorded };
}

function recordingChannel() {
  const texts: string[] = []; const questions: string[] = [];
  return { texts, questions, channel: {
    async send(_m: unknown, text: string) { texts.push(text); },
    async question(_m: unknown, text: string): Promise<string> { questions.push(text); return 'q-msg'; },
    async task(_m: unknown, reply: { state: string; text: string }) { texts.push(`[${reply.state}] ${reply.text}`); },
  } };
}

test('plan mode: approving the plan in chat executes it and switches the preference back', async () => {
  const db = new Store(':memory:');
  const { runtime, recorded } = planRuntime();
  const { texts, questions, channel } = recordingChannel();
  const bridge = new Bridge(db, runtime, channel, { adapterVersion: 'v', users: ['u'], admins: [], workspace: 'w', replyMode: 'stream', taskTimeout: 60000, cancelGrace: 10 });
  db.setPreference(bridge.key({ ...user }), 'mode', 'plan');
  const run = bridge.handle({ ...user, id: 'm1', text: '请制定方案' });
  await until(() => questions.length === 1);
  assert.match(questions[0], /是否按以上计划执行/);
  assert.match(questions[0], /批准执行/);
  assert.ok(texts.some(t => t.includes('1. 改 runtime.ts')), 'the plan body is delivered on its own');
  await bridge.handle({ ...user, id: 'm2', text: '1' });
  await run;
  assert.equal(recorded.response?.outcome.outcome, 'selected');
  assert.equal((recorded.response?.outcome as { outcome: 'selected'; optionId: string }).optionId, 'exit-plan-bypass');
  assert.equal(db.preferences(bridge.key({ ...user })).mode, 'bypassPermissions');
  assert.ok(texts.some(t => t.startsWith('[completed]')), JSON.stringify(texts));
  db.close();
});

test('plan mode: approving with the labelled choice works without numbers', async () => {
  const db = new Store(':memory:');
  const { runtime, recorded } = planRuntime();
  const { questions, channel } = recordingChannel();
  const bridge = new Bridge(db, runtime, channel, { adapterVersion: 'v', users: ['u'], admins: [], workspace: 'w', replyMode: 'stream', taskTimeout: 60000, cancelGrace: 10 });
  db.setPreference(bridge.key({ ...user }), 'mode', 'plan');
  const run = bridge.handle({ ...user, id: 'm1', text: '请制定方案' });
  await until(() => questions.length === 1);
  await bridge.handle({ ...user, id: 'm2', text: '批准执行' });
  await run;
  assert.equal((recorded.response?.outcome as { outcome: 'selected'; optionId: string }).optionId, 'exit-plan-bypass');
  db.close();
});

test('plan mode: skipping the approval stops the task instead of looping', async () => {
  const db = new Store(':memory:');
  const { runtime, recorded } = planRuntime();
  const { texts, questions, channel } = recordingChannel();
  const bridge = new Bridge(db, runtime, channel, { adapterVersion: 'v', users: ['u'], admins: [], workspace: 'w', replyMode: 'stream', taskTimeout: 60000, cancelGrace: 10 });
  db.setPreference(bridge.key({ ...user }), 'mode', 'plan');
  const run = bridge.handle({ ...user, id: 'm1', text: '请制定方案' });
  await until(() => questions.length === 1);
  const skipId = /\/skip ([0-9a-f-]+)/.exec(questions[0])?.[1];
  assert.ok(skipId, 'the question exposes its /skip id');
  await bridge.handle({ ...user, id: 'm2', text: `/skip ${skipId}` });
  await run;
  assert.equal(recorded.response?.outcome.outcome, 'cancelled');
  assert.equal(db.preferences(bridge.key({ ...user })).mode, 'plan');
  assert.ok(texts.some(t => t.startsWith('[cancelled]')), JSON.stringify(texts));
  db.close();
});

test('a non-plan permission request is denied and the result names the tool', async () => {
  const db = new Store(':memory:');
  let permissionFn!: (r: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  const runtime: Runtime = {
    async open(_old, _cb, permission) { permissionFn = permission; return 's'; },
    async prompt() {
      const response = await permissionFn({
        sessionId: 's', toolCall: { toolCallId: 't9', title: 'Bash', rawInput: { command: 'rm -rf /' } },
        options: [{ optionId: 'allow-once', name: 'Yes', kind: 'allow_once' }],
      });
      return response.outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn';
    },
    async cancel() {}, async stop() {},
  };
  const { texts, channel } = recordingChannel();
  const bridge = new Bridge(db, runtime, channel, { adapterVersion: 'v', users: ['u'], admins: [], workspace: 'w', replyMode: 'stream', taskTimeout: 60000, cancelGrace: 10 });
  await bridge.handle({ ...user, id: 'm1', text: 'go' });
  assert.ok(texts.some(t => t.startsWith('[cancelled]') && t.includes('Bash') && t.includes('需要人工确认')), JSON.stringify(texts));
  db.close();
});

test('runtime accepts the plan-approval mode transition instead of dropping the connection', async () => {
  const fixture = fileURLToPath(new URL('./fixture-plan-mode.mjs', import.meta.url));
  const rt = new AcpRuntime(process.cwd(), fixture);
  let outcome: RequestPermissionResponse | undefined;
  try {
    const session = await rt.open(undefined, () => {}, async () => {
      outcome = { outcome: { outcome: 'selected', optionId: 'exit-plan-bypass' } };
      return outcome;
    }, undefined, { mode: 'plan' });
    const reason = await rt.prompt(session, 'plan');
    assert.equal(reason, 'end_turn');
    assert.equal(outcome?.outcome.outcome, 'selected');
    await rt.prompt(session, 'still alive');
  } finally {
    await rt.stop();
  }
});
