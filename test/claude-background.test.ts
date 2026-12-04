import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ClaudeBackground } from '../src/claude-background.ts';
import { TaskLimits } from '../src/task.ts';

function event(run: ClaudeBackground, subtype: string, fields: Record<string, unknown>) {
  run.apply({ type: 'system', subtype, ...fields });
}

test('an idle session with a silent background subagent settles after the grace window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = new ClaudeBackground();
  const controller = new AbortController();
  try {
    event(run, 'task_started', { task_id: 'review', task_type: 'local_agent', is_backgrounded: true });
    event(run, 'session_state_changed', { state: 'idle' });
    const settled = run.drain(controller.signal);
    event(run, 'task_notification', { task_id: 'review', status: 'completed' });
    await nextTurn();
    t.mock.timers.tick(TaskLimits.BackgroundFollowupGraceMs);
    assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'done');
  } finally { controller.abort(); }
});

test('a duplicate idle keeps the subagent grace timer running', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = new ClaudeBackground();
  const controller = new AbortController();
  try {
    event(run, 'task_started', { task_id: 'review', task_type: 'local_agent', is_backgrounded: true });
    event(run, 'session_state_changed', { state: 'idle' });
    const settled = run.drain(controller.signal);
    event(run, 'task_notification', { task_id: 'review', status: 'completed' });
    event(run, 'session_state_changed', { state: 'idle' });
    await nextTurn();
    assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'pending');
    t.mock.timers.tick(TaskLimits.BackgroundFollowupGraceMs);
    assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'done');
  } finally { controller.abort(); }
});

test('an idle shell session settles after the command exits without a follow-up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = new ClaudeBackground();
  const controller = new AbortController();
  try {
    event(run, 'task_started', { task_id: 'shell', task_type: 'local_bash', is_backgrounded: true });
    event(run, 'session_state_changed', { state: 'idle' });
    const settled = run.drain(controller.signal);
    event(run, 'task_notification', { task_id: 'shell', status: 'completed' });
    await nextTurn();
    t.mock.timers.tick(TaskLimits.BackgroundFollowupGraceMs);
    assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'done');
  } finally { controller.abort(); }
});

for (const typing of ['foreground', 'foreground-with-stale-frame', 'snapshot-after-idle']) {
  test(`a shell moved to the background settles with type from ${typing}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = new ClaudeBackground();
    const controller = new AbortController();
    try {
      if (typing !== 'snapshot-after-idle') {
        event(run, 'task_started', { task_id: 'shell', run_id: '02', task_type: 'local_bash', is_backgrounded: false });
        if (typing === 'foreground-with-stale-frame') {
          event(run, 'task_started', { task_id: 'shell', run_id: '01', task_type: 'local_bash', is_backgrounded: false });
        }
        assert.equal(run.tracked, false);
      }
      event(run, 'task_updated', { task_id: 'shell', run_id: '02', patch: { is_backgrounded: true } });
      event(run, 'session_state_changed', { state: 'idle' });
      if (typing === 'snapshot-after-idle') {
        event(run, 'background_tasks_changed', { tasks: [{ task_id: 'shell', run_id: '02', task_type: 'local_bash' }] });
      }
      const settled = run.drain(controller.signal);
      event(run, 'task_notification', { task_id: 'shell', run_id: '02', status: 'completed' });
      await nextTurn();
      t.mock.timers.tick(TaskLimits.BackgroundFollowupGraceMs);
      assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'done');
    } finally { controller.abort(); }
  });
}

test('a resumed background subagent without a run ID holds the task', () => {
  const run = new ClaudeBackground();
  event(run, 'task_started', { task_id: 'review', task_type: 'local_agent', is_backgrounded: true });
  event(run, 'task_notification', { task_id: 'review', status: 'completed' });
  event(run, 'task_updated', { task_id: 'review', patch: { status: 'running' } });
  assert.equal(run.activity().running, 1);
  assert.equal(run.activity().completed, 0);
});

test('an early idle cannot hide the error result of a native follow-up', async () => {
  const run = new ClaudeBackground();
  const controller = new AbortController();
  const origin = { kind: 'task-notification', runId: '02' };
  try {
    event(run, 'task_started', { task_id: 'review', task_type: 'local_agent', is_backgrounded: true });
    event(run, 'task_notification', { task_id: 'review', status: 'completed' });
    run.apply({ type: 'user', origin });
    event(run, 'session_state_changed', { state: 'idle' });
    const settled = run.drain(controller.signal);
    assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'pending');
    run.apply({ type: 'result', origin, is_error: true, num_turns: 1 });
    await settled;
    assert.equal(run.followupFailed, true);
  } finally { controller.abort(); }
});

test('a batched follow-up consumes placeholders and still waits for the shared result', async () => {
  const run = new ClaudeBackground();
  const controller = new AbortController();
  const first = { kind: 'task-notification', runId: '01' };
  const last = { kind: 'task-notification', runId: '02' };
  try {
    for (const id of ['first', 'last']) {
      event(run, 'task_started', { task_id: id, task_type: 'local_agent', is_backgrounded: true });
      event(run, 'task_notification', { task_id: id, status: 'completed' });
    }
    run.apply({ type: 'user', origin: first });
    run.apply({ type: 'result', origin: first, is_error: false, num_turns: 0 });
    event(run, 'session_state_changed', { state: 'idle' });
    const settled = run.drain(controller.signal);
    assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'pending');
    run.apply({ type: 'user', origin: last });
    run.apply({ type: 'result', origin: last, is_error: false, num_turns: 1 });
    assert.equal(await Promise.race([settled.then(() => 'done'), nextTurn('pending')]), 'done');
    assert.equal(run.followupFailed, false);
  } finally { controller.abort(); }
});
