import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('--version prints the package version without configuration or registration', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url)), '--version'], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(run.stdout.trim(), pkg.version);
});

test('fresh --check works without a gateway and writes no credentials', () => {
  const data = mkdtempSync(join(tmpdir(), 'bridge-startup-'));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url)), '--check'], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WORKSPACE_ROOT: data,
      DATABASE_PATH: join(data, 'bridge.db') },
    // Leave room for startup and cleanup around the CLI probe's own 30-second budget.
    encoding: 'utf8', timeout: 45000,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr + run.stdout);
  assert.match(run.stdout, /Feishu binding required/);
  assert.equal(existsSync(join(data, 'feishu-binding.json')), false);
  assert.equal(existsSync(join(data, 'bridge.db')), false);
});

test('--check fails when the adapter cannot launch its native CLI', () => {
  const data = mkdtempSync(join(tmpdir(), 'bridge-startup-'));
  const manifest = pathToFileURL(join(data, 'package.json')).href;
  const main = new URL('../src/main.ts', import.meta.url).href;
  mkdirSync(join(data, 'dist'));
  writeFileSync(join(data, 'package.json'), '{}');
  writeFileSync(join(data, 'dist', 'index.js'), `
    if (process.argv.slice(2).join(' ') === '--cli --version') {
      console.error('native-cli-fixture-sensitive');
      process.exitCode = 1;
    }
  `);
  const source = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@agentclientprotocol/claude-agent-acp/package.json') {
        return { url: ${JSON.stringify(manifest)}, shortCircuit: true };
      }
      return next(specifier, context);
    } });
    await import(${JSON.stringify(main)});`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source, '--', '--check'], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WORKSPACE_ROOT: data,
      DATABASE_PATH: join(data, 'bridge.db') },
    encoding: 'utf8', timeout: 45000,
  });
  const output = run.stdout + run.stderr;
  assert.equal(run.status, 1, run.error?.message ?? output);
  assert.match(output, /Claude native CLI check failed/);
  assert.doesNotMatch(output, /native-cli-fixture-sensitive/);
  assert.equal(existsSync(join(data, 'feishu-binding.json')), false);
  assert.equal(existsSync(join(data, 'bridge.db')), false);
});

test('startup identifies a denied data directory without logging raw errors or registering', () => {
  const data = mkdtempSync(join(tmpdir(), 'bridge-startup-'));
  const state = join(data, 'denied-state');
  const main = new URL('../src/main.ts', import.meta.url).href;
  const source = `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = function (path, ...options) {
      if (path === ${JSON.stringify(state)}) {
        throw Object.assign(new Error('fixture-sensitive-fs-error'), {code:'EACCES'});
      }
      return mkdir.call(this,path,...options);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(main)});`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WORKSPACE_ROOT: data,
      DATABASE_PATH: join(state, 'bridge.db') },
    encoding: 'utf8', timeout: 10000,
  });
  const output = run.stdout + run.stderr;
  assert.equal(run.status, 1, run.error?.message ?? output);
  assert.match(output, /"stage":"state-directory"/);
  assert.match(output, /"errorCode":"EACCES"/);
  assert.match(output, /denied-state/);
  assert.doesNotMatch(output, /fixture-sensitive-fs-error/);
  assert.equal(existsSync(state), false);
});

test('invalid model config fails before QR registration starts', () => {
  const data = mkdtempSync(join(tmpdir(), 'bridge-startup-'));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WORKSPACE_ROOT: data, DATABASE_PATH: join(data, 'bridge.db'), ANTHROPIC_BASE_URL: 'not-a-url' },
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 1); assert.match(run.stdout, /ANTHROPIC_BASE_URL/);
  assert.equal(existsSync(join(data, 'feishu-binding.json')), false);
});

test('terminal connection failure after readiness shuts down the application with a nonzero exit', () => {
  const data = mkdtempSync(join(tmpdir(), 'bridge-startup-'));
  const feishu = new URL('../src/feishu.ts', import.meta.url).href;
  const main = new URL('../src/main.ts', import.meta.url).href;
  // Replace only the channel's network entry point; run real main/Store/Bridge cleanup.
  const source = `import { Feishu } from ${JSON.stringify(feishu)};
    Feishu.prototype.start = async function (_handle, options) {
      setImmediate(() => options.onFatal());
    };
    await import(${JSON.stringify(main)});`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AGENTBRIDGE_DATA_DIR: data,
      WORKSPACE_ROOT: '', WORKSPACE_PROJECT: '', DATABASE_PATH: '', ANTHROPIC_BASE_URL: 'https://gateway.example.invalid',
      FEISHU_APP_ID: 'cli_0123456789abcdef', FEISHU_APP_SECRET: 'fixture', FEISHU_BOT_OPEN_ID: 'bot', ALLOWED_USERS: 'u' },
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(run.status, 1, run.error?.message ?? run.stderr + run.stdout);
  assert.match(run.stdout, /AgentBridge started/); assert.match(run.stdout, /AgentBridge stopped/);
  assert.equal(existsSync(join(data, 'workspace')), true);
  assert.equal(existsSync(join(data, 'bridge', 'agentbridge.db')), true);
  // 数据卷里的 Claude 配置目录由 Bridge 创建，空挂载盖住镜像里的目录时也能启动
  assert.equal(existsSync(join(data, 'claude')), true);
});

test('--check derives every path from the data directory and creates nothing', () => {
  const data = mkdtempSync(join(tmpdir(), 'bridge-startup-'));
  mkdirSync(join(data, 'workspace'));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url)), '--check'], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AGENTBRIDGE_DATA_DIR: data },
    encoding: 'utf8', timeout: 45000,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr + run.stdout);
  assert.match(run.stdout, /Configuration and runtime dependency check passed/);
  assert.equal(existsSync(join(data, 'claude')), false);
  assert.equal(existsSync(join(data, 'bridge')), false);
  assert.equal(existsSync(join(data, 'feishu-binding.json')), false);
});

test('startup names a Claude config directory it cannot create', () => {
  const data = mkdtempSync(join(tmpdir(), 'bridge-startup-'));
  const claude = join(data, 'claude');
  const feishu = new URL('../src/feishu.ts', import.meta.url).href;
  const main = new URL('../src/main.ts', import.meta.url).href;
  const source = `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { Feishu } from ${JSON.stringify(feishu)};
    Feishu.prototype.start = async function (_handle, options) {
      setImmediate(() => options.onFatal());
    };
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = function (path, ...options) {
      if (path === ${JSON.stringify(claude)}) {
        throw Object.assign(new Error('fixture-sensitive-fs-error'), {code:'EACCES'});
      }
      return mkdir.call(this,path,...options);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(main)});`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AGENTBRIDGE_DATA_DIR: data,
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid',
      FEISHU_APP_ID: 'cli_0123456789abcdef', FEISHU_APP_SECRET: 'fixture', FEISHU_BOT_OPEN_ID: 'bot', ALLOWED_USERS: 'u' },
    encoding: 'utf8', timeout: 15000,
  });
  const output = run.stdout + run.stderr;
  assert.equal(run.status, 1, run.error?.message ?? output);
  assert.match(output, /"stage":"claude-config-directory"/);
  assert.match(output, /"errorCode":"EACCES"/);
  assert.doesNotMatch(output, /fixture-sensitive-fs-error/);
  assert.equal(existsSync(join(data, 'feishu-binding.json')), false);
});
