import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpRuntime } from '../src/runtime.ts';

type Signals = Array<NodeJS.Signals | 0>;

// Bridge 的任务收尾要保证会话干净关闭：常驻的 Adapter 进程留给下一任务，完整停止时它及其 CLI 进程干净退出。
// 本组测试用已安装的真实 Adapter 和原生 CLI 走完对话后调用 release()/stop()；只模拟模型端点，
// 不使用真实凭据，也不访问外网。冷启动实测 3–25 秒，整体超时放宽到 3 分钟。运行时给每个协议请求的
// 预算是 30 秒：机器满载时冷启动会超过它，测试就以 Request cancelled 失败，和生产的「任务准备失败」同源。
/** 真实 Adapter + 本地 mock 模型端点；run 结束后恢复环境变量并清理临时目录。 */
async function withRealAdapter(run: (runtime: AcpRuntime, signals: Signals) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-lifecycle-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const server = createServer(async (req, res) => {
    if (req.url?.split('?')[0] !== '/v1/messages') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const message = {
      id: 'msg_local', type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
    };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  const previous = { ...process.env };
  const signals: Signals = [];
  class Recording extends AcpRuntime {
    protected override signalProcess(child: NonNullable<AcpRuntime['process']>, signal: NodeJS.Signals | 0) {
      signals.push(signal); return super.signalProcess(child, signal);
    }
  }
  const runtime = new Recording(workspace);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    for (const key of Object.keys(process.env)) {
      if (/^(anthropic_|.*_proxy$)/i.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
      HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config'),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: 'local-test',
      NO_PROXY: '127.0.0.1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    });
    await run(runtime, signals);
  } finally {
    await runtime.stop().catch(() => {});
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    // Windows 上 CLI 可能比 Adapter 晚几毫秒退出并占用工作目录。
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

const permission = async () => ({ outcome: { outcome: 'cancelled' as const } });

test('the locked adapter exits on stdin EOF after a turn and needs no signal', { timeout: 180000 }, async () => withRealAdapter(async (runtime, signals) => {
  let output = '';
  const session = await runtime.open(undefined, text => { output += text; }, permission);
  const pid = runtime.process?.pid;
  assert.ok(pid);
  assert.equal(await runtime.prompt(session, '只回复 OK'), 'end_turn');
  assert.equal(output.trim(), 'OK');
  await runtime.stop();
  assert.equal(runtime.process, undefined);
  assert.deepEqual(signals, [], 'the adapter and its CLI leave on their own');
  // POSIX：stop() 以「没有还会运行的成员」为准；僵尸要等父进程或 PID 1 回收才从进程组消失，
  // 所以这里限时等待整个进程组真正消失，而不是在 stop() 返回的同一刻断言。
  if (process.platform !== 'win32') {
    let gone = false;
    for (const end = Date.now() + 5000; !gone && Date.now() < end;) {
      try { process.kill(-pid, 0); }
      catch (error) { gone = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
      if (!gone) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(gone, true, 'process group still exists after stop()');
  }
}));

test('a released adapter serves the next task in the same process', { timeout: 180000 }, async () => withRealAdapter(async (runtime, signals) => {
  let first = ''; let second = '';
  const session = await runtime.open(undefined, text => first += text, permission);
  const pid = runtime.process?.pid;
  assert.ok(pid);
  assert.equal(await runtime.prompt(session, '只回复 OK'), 'end_turn');
  assert.deepEqual(await runtime.release(), { leftover: 0, resident: true });
  assert.equal(runtime.process?.pid, pid);
  await runtime.open(session, text => second += text, permission);
  assert.equal(runtime.process?.pid, pid, 'the second task reuses the resident process');
  assert.equal(runtime.lastOpenResident, true);
  assert.equal(await runtime.prompt(session, '只回复 OK'), 'end_turn');
  assert.equal(first.trim(), 'OK'); assert.equal(second.trim(), 'OK', 'the second task only receives its own output');
  assert.deepEqual(signals, [], 'no signal is ever sent to the process group');
  await runtime.release();
}));

test('a kept session serves the next task without a reload', { timeout: 180000 }, async () => withRealAdapter(async (runtime, signals) => {
  let first = ''; let second = '';
  const session = await runtime.open(undefined, text => first += text, permission);
  const pid = runtime.process?.pid;
  assert.ok(pid);
  assert.equal(await runtime.prompt(session, '只回复 OK'), 'end_turn');
  assert.deepEqual(await runtime.keep(), { leftover: 0, resident: true, live: true });
  await runtime.open(session, text => second += text, permission);
  assert.equal(runtime.process?.pid, pid); assert.equal(runtime.lastOpenLive, true);
  assert.equal(await runtime.prompt(session, '只回复 OK'), 'end_turn');
  assert.equal(first.trim(), 'OK'); assert.equal(second.trim(), 'OK');
  assert.deepEqual(signals, []);
  await runtime.release();
}));
