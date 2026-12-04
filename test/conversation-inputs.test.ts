import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ConversationInputs } from '../src/conversation-inputs.ts';

const message = { account: 'app', id: 'm', chat: 'c', thread: '', user: 'u', text: 'more' };

function fixture(controller: AbortController) {
  const replies: string[] = [];
  const inputs = new ConversationInputs({
    signal: controller.signal,
    prepare: async () => [],
    // 与 bridge.ts 的 bounded(runtime.steer(...), 30000, opening.signal) 一致：中止即拒绝。
    steer: () => new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    }),
    reply: async (_m, text) => { replies.push(text); },
  });
  return { replies, inputs };
}

test('a cancel during steering does not report the input as unconfirmed', async () => {
  const controller = new AbortController();
  const { replies, inputs } = fixture(controller);
  inputs.startTurn();
  const accepting = inputs.accept(message);
  await delay(10);
  controller.abort();
  await accepting;
  await inputs.endTurn();
  assert.deepEqual(replies, [], 'cancellation must stay silent; the task path already reports it');
});

test('an unknown steering failure still reports the input as unconfirmed', async () => {
  const controller = new AbortController();
  const replies: string[] = [];
  let failed = 0;
  const failing = new ConversationInputs({
    signal: controller.signal,
    prepare: async () => [],
    steer: async () => { failed++; throw new Error('steering unavailable'); },
    reply: async (_m, text) => { replies.push(text); },
  });
  failing.startTurn();
  await failing.accept(message);
  await failing.endTurn();
  assert.equal(failed, 1, 'an unknown outcome is never retried');
  assert.match(replies.at(-1) ?? '', /任务引导未确认/);
});
