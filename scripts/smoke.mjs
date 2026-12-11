import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(root, 'dist/index.cjs');
// 每次 --check 都会启动原生 CLI 探测版本，冷启动可能超过 10 秒；留出与启动测试一致的余量。
const check = env => spawnSync(process.execPath, [entry, '--check'], { cwd: root, env, encoding: 'utf8', timeout: 45000 });
const passed = run => assert.equal(run.status, 0, run.error?.message ?? `${run.stdout}\n${run.stderr}`);
const version = spawnSync(process.execPath, [entry, '--version'], {
  cwd: tmpdir(), env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: 'utf8', timeout: 15000,
});
assert.equal(version.status, 0, version.error?.message ?? version.stdout + version.stderr);
assert.equal(version.stdout.trim(), JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version);
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  FEISHU_APP_ID: 'cli_0123456789abcdef', FEISHU_APP_SECRET: 'smoke-secret', FEISHU_BOT_OPEN_ID: 'smoke-bot',
  ALLOWED_USERS: 'smoke-user', WORKSPACE_ROOT: root,
  ANTHROPIC_BASE_URL: 'https://gateway.example.invalid',
};
const result = check(env);
passed(result);
assert.match(result.stdout, /Configuration and runtime dependency check passed/);
const fresh = mkdtempSync(resolve(tmpdir(), 'bridge-bundle-'));
const firstStart = check({
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WORKSPACE_ROOT: fresh,
  DATABASE_PATH: resolve(fresh, 'bridge.db'), ANTHROPIC_BASE_URL: '',
});
passed(firstStart);
assert.match(firstStart.stdout, /Feishu binding required/);
assert.equal(existsSync(resolve(fresh, 'feishu-binding.json')), false);
// 容器式启动：只给数据目录，路径全部由程序推导；镜像和 Compose 不再设置 WORKSPACE_ROOT 等变量。
const volume = mkdtempSync(resolve(tmpdir(), 'bridge-volume-'));
mkdirSync(resolve(volume, 'workspace'));
const containerStyle = check({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AGENTBRIDGE_DATA_DIR: volume });
passed(containerStyle);
assert.match(containerStyle.stdout, /Configuration and runtime dependency check passed/);
assert.equal(existsSync(resolve(volume, 'claude')), false);
// 进程退出后清理临时目录；Windows 上可能需要重试。
for (const directory of [fresh, volume]) rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
console.log('Bundled entry, imports, configuration, adapter and native CLI checks passed.');
