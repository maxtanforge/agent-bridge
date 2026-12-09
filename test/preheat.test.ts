import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AcpRuntime } from '../src/runtime.ts';

const fixture = fileURLToPath(new URL('./fixture-capabilities.mjs', import.meta.url));
const permission = async () => ({ outcome: { outcome: 'cancelled' as const } });

test('preheat reuses the adapter process for the first task', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    await rt.preheat();
    const pid = rt.process!.pid;
    assert.ok(pid);
    const session = await rt.open(undefined, () => {}, permission);
    assert.equal(rt.process!.pid, pid, 'the preheated process is adopted, not replaced');
    assert.equal(await rt.prompt(session, 'inspect'), 'end_turn');
  } finally {
    await rt.stop();
  }
});

test('an expired prepared process is replaced transparently on the next open', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    (rt as unknown as { preheatTtlMs: number }).preheatTtlMs = 20;
    await rt.preheat();
    const preheatPid = rt.process!.pid;
    await new Promise(resolve => setTimeout(resolve, 120));
    const session = await rt.open(undefined, () => {}, permission);
    assert.notEqual(rt.process!.pid, preheatPid, 'the expired process is replaced, not adopted');
    assert.ok(session);
    assert.equal(await rt.prompt(session, 'inspect'), 'end_turn');
  } finally {
    await rt.stop();
  }
});

test('a failed preheat never breaks the first task', async () => {
  const directory = join(tmpdir(), `agentbridge-preheat-${process.pid}-${Date.now()}`);
  mkdirSync(directory, { recursive: true });
  const exiting = join(directory, 'fixture-exit.mjs');
  writeFileSync(exiting, 'process.exit(0);\n');
  const rt = new AcpRuntime(process.cwd(), exiting);
  try {
    await assert.rejects(rt.preheat());
    rt.entry = fixture;
    const session = await rt.open(undefined, () => {}, permission);
    assert.ok(session);
  } finally {
    await rt.stop();
  }
});
