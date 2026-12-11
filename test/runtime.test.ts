import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realpathSync, readFileSync } from 'node:fs';
import { AcpRuntime } from '../src/runtime.ts';
import { stateAlive, type GroupMember } from '../src/proc.ts';
import type { RuntimeOptions } from '../src/types.ts';

test('real stdio transports initialize, session, text and permission', async () => {
  const rt = new AcpRuntime(process.cwd(), fileURLToPath(new URL('./fixture-agent.mjs', import.meta.url)));
  let text = ''; let approvals = 0;
  try {
    const session = await rt.open(undefined, chunk => { text += chunk; }, async () => {
      approvals++; return { outcome: { outcome: 'selected', optionId: 'yes' } };
    });
    assert.equal(session, 'fixture');
    assert.equal(await rt.prompt(session, 'hello'), 'end_turn');
    assert.equal(text, 'hello from agent'); assert.equal(approvals, 1);
    text = '';
    assert.equal(await rt.open(session, chunk => { text += chunk; }, async () => ({ outcome: { outcome: 'cancelled' } })), session);
    assert.equal(text, '');
    assert.equal(await rt.prompt(session, 'hello again'), 'end_turn');
    assert.equal(text, 'hello from agent');
  } finally { await rt.stop(); }
});

const fixture = fileURLToPath(new URL('./fixture-agent.mjs', import.meta.url));
const permission = async () => ({ outcome: { outcome: 'cancelled' as const } });

test('ACP handshake reports the package version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const rt = new AcpRuntime(process.cwd(), fixture); let text = '';
  try {
    const session = await rt.open(undefined, chunk => { text += chunk; }, permission);
    await rt.prompt(session, 'client-info');
    assert.deepEqual(JSON.parse(text), { name: 'agent-bridge', version: pkg.version });
  } finally { await rt.stop(); }
});

test('adapter fallback to interactive mode blocks the prompt for both new and resumed sessions', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = 'fixture-mode-fallback';
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    for (const old of [undefined, 'fixture']) {
      await assert.rejects(rt.open(old, () => {}, permission), /not confirmed/);
      await assert.rejects(rt.prompt('fixture', 'go'), /not ready/);
    }
  } finally {
    await rt.stop();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test('adapter process and new/load session use the selected project instead of bridge cwd', async () => {
  const project = realpathSync(fileURLToPath(new URL('../scripts', import.meta.url)));
  assert.notEqual(project, process.cwd());
  const rt = new AcpRuntime(project, fixture);
  try {
    for (const old of [undefined, 'fixture']) {
      let text = '';
      const session = await rt.open(old, chunk => { text += chunk; }, permission);
      await rt.prompt(session, 'working-directory');
      const actual = JSON.parse(text);
      assert.equal(actual.cwd, project);
      assert.equal(actual.sessionCwd, project);
    }
  } finally { await rt.stop(); }
});

for (const old of [undefined, 'fixture']) {
  test(`noninteractive mode failure blocks prompts (${old ? 'load' : 'new'})`, async () => {
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = 'fixture-mode-failure';
    const rt = new AcpRuntime(process.cwd(), fixture);
    try {
      await assert.rejects(rt.open(old, () => {}, permission), /Mode rejected/);
      await assert.rejects(rt.prompt('fixture', 'hello'), /not connected|not ready/i);
    } finally {
      await rt.stop();
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });
}

test('stop shares cleanup and resets across two lifecycles', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  await rt.stop(); // Empty cleanup must not poison subsequent cleanup.
  for (let round = 0; round < 2; round++) {
    await rt.open(undefined, () => {}, permission);
    const first = rt.stop();
    assert.equal(rt.stop(), first);
    await first;
    assert.equal(rt.process, undefined);
    assert.equal(rt.lastStopLeftover, 0);
  }
});

test('runtime forwards deployment model, registry, proxy, locale and certificate variables without unrelated secrets', async () => {
  const values = {
    http_proxy: 'http://localhost:1234', https_proxy: 'http://localhost:1235', all_proxy: 'socks5://localhost:1236', no_proxy: 'localhost',
    LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai', npm_config_registry: 'https://registry.npmmirror.com',
    ANTHROPIC_BASE_URL: 'https://gateway.example.com', ANTHROPIC_AUTH_TOKEN: 'fixture-bearer', ANTHROPIC_API_KEY: 'fixture-key',
    ANTHROPIC_MODEL: 'fixture-main', ANTHROPIC_DEFAULT_SONNET_MODEL: 'fixture-sonnet',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'fixture-opus', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fixture-haiku',
    CLAUDE_CODE_SUBAGENT_MODEL: 'fixture-subagent', CLAUDE_CONFIG_DIR: 'fixture-config',
    NODE_EXTRA_CA_CERTS: 'fixture-ca-bundle', SSL_CERT_FILE: 'fixture-ssl-file', SSL_CERT_DIR: 'fixture-ssl-dir',
    APPDATA: 'fixture-appdata', LOCALAPPDATA: 'fixture-localappdata', SYSTEMDRIVE: 'fixture-systemdrive',
    FEISHU_APP_SECRET: 'do-not-forward', NPM_TOKEN: 'do-not-forward', UNRELATED_SECRET: 'do-not-forward',
  };
  const previous = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  Object.assign(process.env, values);
  const rt = new AcpRuntime(process.cwd(), fixture);
  let text = '';
  try {
    const session = await rt.open(undefined, chunk => { text += chunk; }, permission);
    await rt.prompt(session, 'environment');
    const environment = JSON.parse(text) as Record<string, string>;
    const actual = process.platform === 'win32'
      ? Object.fromEntries(Object.entries(environment).map(([key, value]) => [key.toUpperCase(), value]))
      : environment;
    for (const [key, value] of Object.entries(values)) {
      const name = process.platform === 'win32' ? key.toUpperCase() : key;
      assert.equal(actual[name], value === 'do-not-forward' ? undefined : value, name);
    }
  } finally {
    await rt.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('runtime passes the derived Claude config dir to the adapter unless the environment already sets it', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  const seenByAdapter = async (claudeConfigDir?: string) => {
    let text = '';
    const rt = new AcpRuntime(process.cwd(), fixture, { claudeConfigDir });
    try {
      const session = await rt.open(undefined, chunk => { text += chunk; }, permission);
      await rt.prompt(session, 'environment');
      return (JSON.parse(text) as Record<string, string>).CLAUDE_CONFIG_DIR;
    } finally { await rt.stop(); }
  };
  try {
    assert.equal(await seenByAdapter(), undefined);
    assert.equal(await seenByAdapter('derived-config'), 'derived-config');
    process.env.CLAUDE_CONFIG_DIR = 'explicit-config';
    assert.equal(await seenByAdapter('derived-config'), 'explicit-config');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test('runtime omits a blank gateway so Claude can resolve its own route', async () => {
  const previous = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = '   ';
  const rt = new AcpRuntime(process.cwd(), fixture);
  let text = '';
  try {
    const session = await rt.open(undefined, chunk => { text += chunk; }, permission);
    await rt.prompt(session, 'environment');
    assert.equal(JSON.parse(text).ANTHROPIC_BASE_URL, undefined);
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previous;
    await rt.stop();
  }
});

test('runtime omits blank certificate override paths instead of pointing Claude at empty files', async () => {
  const names = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'] as const;
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of names) process.env[name] = '   ';
  const rt = new AcpRuntime(process.cwd(), fixture);
  let text = '';
  try {
    const session = await rt.open(undefined, chunk => { text += chunk; }, permission);
    await rt.prompt(session, 'environment');
    const environment = JSON.parse(text);
    for (const name of names) assert.equal(environment[name], undefined, name);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rt.stop();
  }
});

test('open waits for cleanup and a cancelled queued open never spawns', async () => {
  let release!: () => void;
  class ControlledRuntime extends AcpRuntime {
    protected override async terminate(child: NonNullable<AcpRuntime['process']>) {
      await new Promise<void>(resolve => { release = resolve; });
      await super.terminate(child);
    }
  }
  const rt = new ControlledRuntime(process.cwd(), fixture);
  await rt.open(undefined, () => {}, permission);
  const previousChild = rt.process;
  const stop = rt.stop();
  await Promise.resolve();
  const controller = new AbortController();
  const opening = rt.open(undefined, () => {}, permission, controller.signal);
  const rejected = assert.rejects(opening, /abort/i);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(rt.process, previousChild);
  controller.abort();
  release();
  await stop;
  await rejected;
  assert.equal(rt.process, undefined);
});

test('failed cleanup is shared and can be retried on the next lifecycle', async () => {
  class FailingRuntime extends AcpRuntime {
    fail = true;
    protected override async terminate(child: NonNullable<AcpRuntime['process']>) {
      await super.terminate(child);
      if (this.fail) { this.fail = false; throw new Error('cleanup fixture failure'); }
    }
  }
  const rt = new FailingRuntime(process.cwd(), fixture);
  await rt.open(undefined, () => {}, permission);
  const stop = rt.stop();
  assert.equal(rt.stop(), stop);
  await assert.rejects(stop, /cleanup fixture failure/);
  try {
    await rt.open(undefined, () => {}, permission);
  } finally { await rt.stop(); }
});

test('missing noninteractive mode capability fails closed', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = 'fixture-no-modes';
  const rt = new AcpRuntime(process.cwd(), fixture);
  try {
    await assert.rejects(rt.open(undefined, () => {}, permission), /mode unavailable/);
    await assert.rejects(rt.prompt('fixture', 'hello'), /not ready/);
  } finally {
    await rt.stop();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test('abort during initialize closes the connection and cleans up', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = 'fixture-initialize-hang';
  const rt = new AcpRuntime(process.cwd(), fixture);
  const controller = new AbortController();
  try {
    const opening = rt.open(undefined, () => {}, permission, controller.signal);
    const rejected = assert.rejects(opening);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(rt.process);
    controller.abort();
    await rejected;
    assert.equal(rt.process, undefined);
    assert.equal(rt.connection, undefined);
  } finally {
    await rt.stop();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});


test('failed termination retains process for a real cleanup retry', async () => {
  class RetryRuntime extends AcpRuntime {
    attempts = 0;
    protected override async terminate(child: NonNullable<AcpRuntime['process']>) {
      if (++this.attempts === 1) throw new Error('EPERM fixture');
      await super.terminate(child);
    }
  }
  const rt = new RetryRuntime(process.cwd(), fixture);
  await rt.open(undefined, () => {}, permission);
  const child = rt.process;
  try {
    await assert.rejects(rt.stop(), /EPERM fixture/);
    assert.equal(rt.process, child);
    await rt.stop();
    assert.equal(rt.attempts, 2);
    assert.equal(rt.process, undefined);
  } finally { child?.kill(); await rt.stop(); }
});

class GroupRuntime extends AcpRuntime {
  protected override useProcessGroups = true;
  protected override terminationGraceMs = 1;
  protected override terminationTimeoutMs = 25;
  signals: Array<NodeJS.Signals | 0> = [];
  alive = true;
  error?: Error;
  protected override signalProcess(_child: NonNullable<AcpRuntime['process']>, signal: NodeJS.Signals | 0) {
    this.signals.push(signal);
    if (this.error) throw this.error;
    return this.alive;
  }
  constructor() {
    super(process.cwd(), fixture);
    this.process = { pid: 123, exitCode: 0, signalCode: null } as NonNullable<AcpRuntime['process']>;
  }
}

test('POSIX cleanup waits for group disappearance after leader exit and SIGKILL', async () => {
  const rt = new GroupRuntime();
  const stop = rt.stop();
  let settled = false;
  void stop.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(rt.signals.includes('SIGKILL'));
  assert.equal(settled, false);
  rt.alive = false;
  await stop;
  assert.equal(rt.process, undefined);
});

test('POSIX cleanup releases the handle after SIGKILL even while members remain', async () => {
  const rt = new GroupRuntime();
  await rt.stop();
  assert.ok(rt.signals.includes('SIGKILL'));
  assert.equal(rt.process, undefined);
});

test('cleanup propagates permission failures and retains the process', async () => {
  const rt = new GroupRuntime();
  rt.error = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  await assert.rejects(rt.stop(), /operation not permitted/);
  assert.ok(rt.process);
  rt.error = undefined;
  rt.alive = false;
  await rt.stop();
});


test('Windows cleanup waits for observed leader exit after forced kill', async () => {
  class WindowsRuntime extends GroupRuntime {
    protected override useProcessGroups = false;
    protected override terminationTimeoutMs = 200;
  }
  const rt = new WindowsRuntime();
  rt.process!.exitCode = null;
  const stop = rt.stop();
  let settled = false;
  void stop.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(rt.signals.includes('SIGKILL'));
  assert.equal(settled, false);
  rt.process!.signalCode = 'SIGKILL';
  await stop;
  assert.equal(rt.process, undefined);
});

test('Windows cleanup releases the handle when exit is never observed', async () => {
  class WindowsRuntime extends GroupRuntime { protected override useProcessGroups = false; }
  const rt = new WindowsRuntime();
  rt.process!.exitCode = null;
  await rt.stop();
  assert.ok(rt.signals.includes('SIGKILL'));
  assert.equal(rt.process, undefined);
});

/** 进程组内容由替身提供；非 0 信号只记录，测试从不对真实 pid 发信号。 */
class MemberRuntime extends AcpRuntime {
  protected override useProcessGroups = true;
  protected override terminationGraceMs = 1;
  protected override terminationTimeoutMs = 10;
  members: GroupMember[] | undefined = [];
  signals: Array<NodeJS.Signals | 0> = [];
  onSignal?: (signal: NodeJS.Signals | 0) => void;
  constructor(options: RuntimeOptions = {}) {
    super(process.cwd(), fixture, options);
    this.process = { pid: 123, exitCode: 0, signalCode: null } as NonNullable<AcpRuntime['process']>;
  }
  protected override groupMembers() { return this.members; }
  protected override signalProcess(child: NonNullable<AcpRuntime['process']>, signal: NodeJS.Signals | 0) {
    if (signal !== 0) { this.signals.push(signal); this.onSignal?.(signal); return true; }
    return super.signalProcess(child, 0);
  }
}

test('a live member is signalled, and zombies left behind count as gone so no SIGKILL follows', async () => {
  const rt = new MemberRuntime();
  rt.members = [{ pid: 1, state: 'S', name: 'claude' }];
  rt.onSignal = signal => { if (signal === 'SIGTERM') rt.members = [{ pid: 1, state: 'Z', name: 'claude' }]; };
  await rt.stop();
  assert.deepEqual(rt.signals, ['SIGTERM']);
  assert.equal(rt.process, undefined);
});

test('members still present after SIGKILL do not fail the cleanup and are reported', async () => {
  const reported: Array<{ pids: number[]; states: string; names: string[] }> = [];
  const rt = new MemberRuntime({ onLeftover: leftover => reported.push(leftover) });
  rt.members = [{ pid: 7, state: 'D', name: 'claude' }, { pid: 9, state: 'S', name: 'not a name!' }];
  await rt.stop();
  assert.deepEqual(rt.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(rt.process, undefined);
  assert.deepEqual(reported, [{ pids: [7, 9], states: 'DS', names: ['claude'] }]);
  assert.equal(rt.lastStopLeftover, 2);
});

test('Linux lists live process-group members from /proc', { skip: process.platform !== 'linux' }, async () => {
  class Listing extends AcpRuntime { list(pgid: number) { return this.groupMembers(pgid); } }
  // detached 让子进程自成进程组，组号就是它的 pid。setsid 在子进程里执行，可能晚于 spawn 返回，
  // 所以限时轮询到它出现在自己的进程组里为止。
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { detached: true, stdio: 'ignore' });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  try {
    const listing = new Listing(process.cwd(), fixture);
    let listed = listing.list(child.pid!);
    for (const end = Date.now() + 5000; !listed?.length && Date.now() < end;) {
      await new Promise(resolve => setTimeout(resolve, 25));
      listed = listing.list(child.pid!);
    }
    assert.deepEqual(listed?.map(member => member.pid), [child.pid]);
    assert.match(listed![0]!.name, /^node/);
    assert.equal(stateAlive(listed![0]!.state), true);
  } finally { child.kill('SIGKILL'); await exited; }
  assert.deepEqual(new Listing(process.cwd(), fixture).list(child.pid!), []);
});

test('failed spawn without a PID clears runtime state', async () => {
  const rt = new AcpRuntime(process.cwd(), fixture);
  rt.process = { pid: undefined, exitCode: null, signalCode: null } as NonNullable<AcpRuntime['process']>;
  await rt.stop();
  assert.equal(rt.process, undefined);
});

const closable = (rt: AcpRuntime) => {
  const state = rt as unknown as { closeSupported: boolean; closeSession?: string };
  state.closeSupported = true; state.closeSession = 'saved';
  rt.connection = { signal: new AbortController().signal, close() {}, agent: { request: async () => ({}) } } as never;
};
test('release waits for the closed session’s processes to leave before the adapter is offered for reuse', async () => {
  class Draining extends MemberRuntime {
    polls = 0;
    protected override groupMembers() {
      const listed = super.groupMembers(); this.polls++;
      queueMicrotask(() => { this.members = [{ pid: 123, state: 'S', name: 'node' }] }); // 首次轮询后 CLI 退出
      return listed;
    }
  }
  const rt = new Draining(); closable(rt);
  rt.members = [{ pid: 123, state: 'S', name: 'node' }, { pid: 9, state: 'S', name: 'claude' }];
  assert.deepEqual(await rt.release(), { leftover: 0, resident: true });
  assert.ok(rt.polls >= 2, 'the CLI process was observed leaving');
  assert.deepEqual(rt.signals, []);
});
test('release terminates the adapter when session processes remain after the bounded wait', async () => {
  class Stuck extends MemberRuntime { protected override releaseSettleMs = 10; }
  const fallbacks: Array<{ reason: string; members?: Array<{ pid: number }> }> = [];
  const rt = new Stuck({ onReleaseFallback: info => fallbacks.push(info) }); closable(rt);
  rt.members = [{ pid: 7, state: 'D', name: 'claude' }];
  assert.deepEqual(await rt.release(), { leftover: 1, resident: false });
  assert.deepEqual(rt.signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(fallbacks.map(f => [f.reason, f.members?.map(m => m.pid)]), [['group-remained', [7]]]);
});
test('release does not wait where the process group cannot be observed', async () => {
  const rt = new MemberRuntime(); closable(rt); rt.members = undefined;
  const started = Date.now();
  assert.deepEqual(await rt.release(), { leftover: 0, resident: true });
  assert.ok(Date.now() - started < 200);
});
