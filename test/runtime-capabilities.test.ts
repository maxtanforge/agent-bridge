import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AcpRuntime } from '../src/runtime.ts';

const fixture = fileURLToPath(new URL('./fixture-capabilities.mjs', import.meta.url));
const permission = async () => ({ outcome: { outcome: 'cancelled' as const } });

test('native setup forwards scoped commands, config preferences, plan mode and MCP', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture, {
    maxTurns: 12, maxBudgetUsd: 3.5,
    mcpServers: [{ name: 'local', command: 'node', args: [], env: [] }],
  });
  const events: any[] = [];
  let text = '';
  try {
    const s = await rt.open(undefined, c => text += c, permission, undefined, {
      mode: 'plan', model: 'b', effort: 'high', onEvent: e => events.push(e),
    });
    assert.equal(text, '');
    assert.ok(events.some(e => e.type === 'capabilities' && e.steering));
    assert.ok(events.some(e => e.update?.availableCommands?.[0]?.name === 'compact'));
    assert.ok(!JSON.stringify(events).includes('wrong'));
    await rt.prompt(s, 'inspect');
    const result = JSON.parse(text);
    assert.deepEqual(result.options.map((o: any) => o.currentValue), ['b', 'high']);
    assert.equal(result.setup.mcpServers[0].name, 'local');
    assert.equal(result.setup._meta.claudeCode.options.maxTurns, 12);
    assert.equal(result.setup._meta.claudeCode.options.maxBudgetUsd, 3.5);
    // Form elicitation is advertised unconditionally so a preheated connection
    // can serve a first task that asks questions; without onQuestion the
    // runtime still cancels every request at arrival.
    assert.deepEqual(result.capabilities.elicitation, { form: {} });
    assert.ok(events.some(e => e.update?.sessionUpdate === 'plan'));
  } finally {
    await rt.stop();
  }
});

test('steering uses advertised extension and returns native outcome', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    const s = await rt.open(undefined, () => {}, permission);
    assert.equal(await rt.steer(s, 'go'), 'injected');
    assert.equal(await rt.steer(s, 'idle'), 'promptRequired');
  } finally {
    await rt.stop();
  }
});

test('invalid preferences fail before prompt', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    await assert.rejects(
      rt.open(undefined, () => {}, permission, undefined, { model: 'missing' }),
      /model.*unavailable/i,
    );
  } finally {
    await rt.stop();
  }
});

test('form elicitation is advertised and answered by hook', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  let text = '';
  try {
    const s = await rt.open(undefined, c => text += c, permission, undefined, {
      onQuestion: async (q, signal) => {
        assert.equal(q.message, 'Choose');
        assert.equal(signal?.aborted, false);
        return { action: 'accept', content: { choice: 'yes' } };
      },
    });
    await rt.prompt(s, 'question');
    assert.deepEqual(JSON.parse(text), { action: 'accept', content: { choice: 'yes' } });
  } finally {
    await rt.stop();
  }
});

for (const scenario of ['unsupported', 'fallback']) test(`native ${scenario} fails closed`, async () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = scenario;
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    if (scenario === 'fallback') {
      await assert.rejects(rt.open(undefined, () => {}, permission, undefined, { mode: 'plan' }), /not confirmed/);
    } else {
      const session = await rt.open(undefined, () => {}, permission);
      await assert.rejects(rt.steer(session, 'go'), /unavailable/);
    }
  } finally {
    await rt.stop();
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

for (const old of [undefined, 'native']) test(`native attribution disabled on ${old ? 'load' : 'new'}`, async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  let text = '';
  try {
    const s = await rt.open(old, c => text += c, permission);
    await rt.prompt(s, 'inspect');
    const meta = JSON.parse(text).setup._meta;
    const options = meta.claudeCode.options;
    assert.deepEqual(options.settings.attribution, { commit: '', pr: '', sessionUrl: false });
    assert.equal(options.settingSources, undefined);
    assert.equal(options.settings.includeCoAuthoredBy, false);
    assert.match(meta.systemPrompt?.append ?? '', /Do not add AI attribution.*unless the user explicitly requests it/);
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const copy = /^COPY --chmod=0644 (src\/\S+\.json) \/etc\/claude-code\/managed-settings\.d\/\S+\.json$/m.exec(dockerfile);
    assert.ok(copy, 'image must install native attribution settings outside the mounted data directory');
    const imageSettings = JSON.parse(readFileSync(new URL(`../${copy[1]}`, import.meta.url), 'utf8'));
    assert.deepEqual(imageSettings, options.settings);
  } finally {
    await rt.stop();
  }
});

test('cancel aborts an outstanding user question', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  let signal: AbortSignal | undefined;
  let started!: () => void;
  const ready = new Promise<void>(resolve => started = resolve);
  try {
    const s = await rt.open(undefined, () => {}, permission, undefined, {
      onQuestion: async (_q, sig) => {
        signal = sig;
        started();
        return new Promise(() => {});
      },
    });
    const prompt = rt.prompt(s, 'question');
    await ready;
    await rt.cancel(s);
    assert.equal(signal?.aborted, true);
    await prompt;
  } finally {
    await rt.stop();
  }
});

test('stop cancels outstanding steering without a prompt fallback', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    const s = await rt.open(undefined, () => {}, permission);
    const steering = rt.steer(s, 'hang');
    const rejected = assert.rejects(steering);
    await rt.stop();
    await rejected;
  } finally {
    await rt.stop();
  }
});

test('unexpected live mode transition rejects the active prompt', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    const s = await rt.open(undefined, () => {}, permission);
    await assert.rejects(rt.prompt(s, 'mode-change'), /mode.*changed/i);
    await assert.rejects(rt.prompt(s, 'again'), /not ready/);
  } finally {
    await rt.stop();
  }
});

test('images and file text are forwarded as ACP blocks', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  let text = '';
  try {
    const s = await rt.open(undefined, c => text += c, permission);
    const blocks = [
      { type: 'image' as const, data: 'abc', mimeType: 'image/png' },
      { type: 'text' as const, text: 'file' },
    ];
    await rt.prompt(s, 'inspect', blocks);
    assert.deepEqual(JSON.parse(text).blocks, [{ type: 'text', text: 'inspect' }, ...blocks]);
  } finally {
    await rt.stop();
  }
});

test('old adapters reject images before prompt', async () => {
  const rt = new AcpRuntime(process.cwd(), fileURLToPath(new URL('./fixture-agent.mjs', import.meta.url)));
  try {
    const s = await rt.open(undefined, () => {}, permission);
    await assert.rejects(rt.prompt(s, 'inspect', [{ type: 'image', data: 'abc', mimeType: 'image/png' }]), /image.*unavailable/i);
  } finally {
    await rt.stop();
  }
});

test('notices are forwarded as updates and the capability is advertised', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  const events: any[] = [];
  let text = '';
  try {
    const s = await rt.open(undefined, c => text += c, permission, undefined, { onEvent: e => events.push(e) });
    await rt.prompt(s, 'notice');
    assert.ok(events.some(e => e.type === 'update' && e.update?.sessionUpdate === 'notice'
      && e.update.title === 'Retrying API request'), JSON.stringify(events));
    // The fixture echoes the clientCapabilities it received at initialize.
    text = '';
    await rt.prompt(s, 'inspect');
    assert.ok(JSON.parse(text).capabilities.session?.notices, 'session.notices must be advertised');
  } finally {
    await rt.stop();
  }
});

test('a turn ending with a session failure rejects with the structured cause', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    const s = await rt.open(undefined, () => {}, permission);
    await assert.rejects(rt.prompt(s, 'failure'), (error: any) => {
      assert.equal(error.name, 'ClaudeFailureError');
      assert.equal(error.kind, 'rate_limited');
      assert.equal(error.title, 'Usage limit reached');
      assert.match(String(error.details), /resets at 17:00/);
      return true;
    });
  } finally {
    await rt.stop();
  }
});

test('mode config notification remains latest after ACK', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  const configs: any[] = [];
  try {
    await rt.open(undefined, () => {}, permission, undefined, {
      mode: 'plan',
      onEvent: e => {
        if (e.type === 'config') configs.push(e.options);
      },
    });
    assert.equal(configs.at(-1).find((o: any) => o.id === 'mode')?.currentValue, 'plan');
  } finally {
    await rt.stop();
  }
});

const pdfBlock = { type: 'resource' as const, resource: { uri: 'file:///doc.pdf', mimeType: 'application/pdf', blob: Buffer.from('%PDF-1.4 test').toString('base64') } };

test('PDF input is refused without the negotiated embeddedContext capability', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    const s = await rt.open(undefined, () => {}, permission);
    await assert.rejects(rt.prompt(s, 'look', [pdfBlock]), /PDF attachment unavailable/);
    await assert.rejects(rt.steer(s, 'look', [pdfBlock]), /PDF attachment unavailable/);
  } finally {
    await rt.stop();
  }
});

test('a resource attachment is forwarded as a prompt content block when negotiated', async () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = 'embedded';
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    let text = '';
    const s = await rt.open(undefined, c => text += c, permission);
    await rt.prompt(s, 'read this', [pdfBlock]);
    const blocks = JSON.parse(text).blocks;
    assert.deepEqual(blocks[1], pdfBlock);
  } finally {
    await rt.stop();
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test('asyncTasks are declared and individually stoppable via the adapter extension', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  let text = '';
  try {
    const s = await rt.open(undefined, c => text += c, permission);
    await rt.prompt(s, 'bg');
    const echoed = JSON.parse(text);
    assert.ok(echoed.capabilities._meta.jetbrains.air.capabilities.includes('asyncTasks'), 'initialize declares asyncTasks');
    assert.equal(await rt.stopAsyncTask!(s, 'at-1'), true);
  } finally {
    await rt.stop();
  }
});
