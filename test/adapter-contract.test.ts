import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

// Bridge 依赖非稳定钩子和 AIR 客户端身份，而 Adapter 每周发布多个小版本。
// 本测试驱动真实 Adapter 走一遍不调用模型的会话生命周期，把 Bridge 依赖的
// 能力字段逐项断言：上游漂移在这里先于部署环境暴露。冷启动实测 5–25 秒，
// 整体超时放宽到 3 分钟。
test('the locked adapter serves the session lifecycle Bridge depends on', { timeout: 180000 }, async () => {
  const entry = join(dirname(createRequire(import.meta.url).resolve('@agentclientprotocol/claude-agent-acp/package.json')), 'dist/index.js');
  const configDir = mkdtempSync(join(tmpdir(), 'bridge-contract-'));
  const cwd = mkdtempSync(join(tmpdir(), 'bridge-contract-ws-'));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLAUDE_CONFIG_DIR: configDir };
  const child = spawn(process.execPath, [entry], { env, windowsHide: true });
  child.stderr.resume();
  const connection = client().connect(ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!)));
  const request = { cancellationSignal: AbortSignal.timeout(60000), stopWaitingOnCancel: true };
  try {
    const init = await connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        elicitation: { form: {} }, session: { notices: {} },
        _meta: { jetbrains: { air: { version: 1, capabilities: ['backgroundSubagents', 'sessionFailure'] } } },
      },
      clientInfo: { name: 'agent-bridge', version: '0.0.0-contract' },
    }, request);
    assert.equal(init.protocolVersion, PROTOCOL_VERSION);
    assert.equal(init.agentCapabilities?.promptCapabilities?.image, true, 'promptCapabilities.image');
    assert.equal(init.agentCapabilities?.loadSession, true, 'loadSession');
    const sessionCapabilities = init.agentCapabilities?.sessionCapabilities as Record<string, unknown> | undefined;
    for (const field of ['resume', 'status', 'close'] as const) {
      assert.ok(sessionCapabilities?.[field], `sessionCapabilities.${field}`);
    }
    assert.equal((init._meta?.steering as { supported?: boolean } | undefined)?.supported, true, '_meta.steering.supported');

    const session = await connection.agent.request('session/new', { cwd, mcpServers: [] }, request);
    assert.ok(session.sessionId, 'session id');
    assert.ok(session.modes?.availableModes.some(mode => mode.id === 'bypassPermissions'), 'bypass mode available');
    const configIds = (session.configOptions ?? []).map(option => option.id);
    assert.ok(configIds.includes('model') && configIds.includes('effort'), `model and effort config options: ${configIds.join(', ')}`);

    await connection.agent.request('session/set_mode', { sessionId: session.sessionId, modeId: 'bypassPermissions' }, request);

    // Bridge 恢复前用 session/status 验证转录仍在：已持有的会话报告 open，
    // 未持有但有转录的报告 saved，两者都可通过恢复前检查；从未存在的 ID
    // 以 -32002 报告。（实测新建会话即有转录文件，与 Adapter 文档注释
    // "首次 prompt 才写入"不符——契约以实测为准。）
    const status = await connection.agent.request('session/status', { sessionId: session.sessionId }, request);
    assert.ok(['open', 'saved'].includes((status as { status?: string }).status ?? ''), `a live session is open/saved, got ${JSON.stringify(status)}`);
    await assert.rejects(
      connection.agent.request('session/status', { sessionId: '00000000-0000-4000-8000-000000000000' }, request),
      (error: { code?: number }) => error.code === -32002,
      'an unknown session id is -32002',
    );

    await connection.agent.request('session/close', { sessionId: session.sessionId }, request);
  } finally {
    connection.close();
    child.kill();
    await new Promise(resolve => child.on('exit', resolve));
    // CLI 可能比被杀的 Adapter 晚几十毫秒退出，期间仍占用这两个目录（Windows 上删除会报 EPERM）。
    rmSync(configDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
