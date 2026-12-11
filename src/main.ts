/** 入口：校验配置和项目路径、组装实例、启动飞书长连接、响应退出信号。 */
import { pino } from 'pino';
import { baseConfigSchema, configSchema } from './config.ts';
import { workspacePath } from './workspace.ts';
import { Store } from './store.ts';
import { AcpRuntime, adapterPackageVersion } from './runtime.ts';
import { loadRuntimeConfig } from './runtime-config.ts';
import { Feishu } from './feishu.ts';
import { Bridge } from './bridge.ts';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { errorFacts, StartupStorageError } from './diagnostics.ts';
import { TaskLimits } from './task.ts';
import { dirname, join, resolve } from 'node:path';
import { resolveFeishu, SetupError } from './bootstrap.ts';
import { createSetupServices } from './feishu-registration.ts';
import { version } from './version.ts';

const log = pino();
async function main() {
  if (process.argv.includes('--version')) { console.log(version); return; }
  // 先校验基础配置（网关、工作区、超时）；飞书字段待绑定解析后由完整 Schema 二次校验。
  const parsed = baseConfigSchema.safeParse(process.env);
  if (!parsed.success) { log.error({ fields: parsed.error.issues.map(i => i.path.join('.')) }, 'Invalid configuration'); process.exitCode = 1; return; }
  const base = parsed.data;
  const checkOnly = process.argv.includes('--check');
  const dataVolume = base.AGENTBRIDGE_DATA_DIR;
  if (!checkOnly && dataVolume && base.WORKSPACE_ROOT === join(dataVolume, 'workspace')) {
    try {
      mkdirSync(base.WORKSPACE_ROOT, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new StartupStorageError('workspace-directory', base.WORKSPACE_ROOT, error);
    }
  }
  const cwd = workspacePath(base.WORKSPACE_ROOT, base.WORKSPACE_PROJECT);
  const runtime = new AcpRuntime(cwd, undefined, {
    ...loadRuntimeConfig(base.CLAUDE_RUNTIME_CONFIG, cwd),
    claudeConfigDir: base.CLAUDE_CONFIG_DIR,
    onLeftover: leftover => log.warn({ ...leftover, stage: 'runtime-cleanup' }, 'Adapter processes remained after SIGKILL; they cannot run anymore'),
    onReleaseFallback: info => log.warn({ stage: 'session-close', reason: info.reason, ...errorFacts(info.error),
      ...(info.members ? { pids: info.members.map(member => member.pid), states: info.members.map(member => member.state).join(''), names: info.members.map(member => member.name) } : {}) },
      'Session close did not leave a quiet process group; the adapter process was terminated instead'),
  });
  accessSync(runtime.entry);
  const databasePath = base.DATABASE_PATH;
  const stateDirectory = resolve(dirname(databasePath));
  if (!checkOnly && databasePath !== ':memory:') {
    try {
      mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
      accessSync(stateDirectory, constants.W_OK | constants.X_OK);
    } catch (error) {
      throw new StartupStorageError('state-directory', stateDirectory, error);
    }
    try {
      accessSync(databasePath, constants.R_OK | constants.W_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new StartupStorageError('database', resolve(databasePath), error);
      }
    }
  }
  // 数据卷里的 Claude 配置目录由 Bridge 创建并确认可写；显式设置在别处的目录不归 Bridge 管。
  if (!checkOnly && dataVolume && base.CLAUDE_CONFIG_DIR === join(dataVolume, 'claude')) {
    try {
      mkdirSync(base.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
      accessSync(base.CLAUDE_CONFIG_DIR, constants.W_OK | constants.X_OK);
    } catch (error) {
      throw new StartupStorageError('claude-config-directory', base.CLAUDE_CONFIG_DIR, error);
    }
  }
  const startup = new AbortController();
  let cleanup = async () => {};
  let closing = false;
  const stop = async () => {
    if (closing) return; closing = true;
    startup.abort(); await cleanup(); log.info('AgentBridge stopped');
  };
  const onFatal = () => {
    if (closing) return;
    process.exitCode = 1;
    // Adapter 无法退出时，给结果投递留出时间，再让部署环境接管重启。
    const deadline = setTimeout(() => process.exit(1), 40000);
    void stop().catch(error => {
      log.error({ ...errorFacts(error), stage: 'shutdown' }, 'Shutdown failed');
      process.exit(1);
    }).finally(() => clearTimeout(deadline));
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void stop().catch(error => { log.error({ ...errorFacts(error), stage: 'shutdown' }, 'Shutdown failed'); process.exitCode = 1; }); });
  try {
    const binding = await resolveFeishu(process.env, { path: join(stateDirectory, 'feishu-binding.json'), checkOnly, signal: startup.signal },
      createSetupServices(text => process.stdout.write(text), {
        qrCodePath: join(stateDirectory, 'feishu-qr.svg'), appName: base.FEISHU_APP_NAME,
        selectExistingApp: base.FEISHU_SELECT_EXISTING_APP,
      }));
    startup.signal.throwIfAborted();
    if (checkOnly) {
      // Adapter 自身的 --version 不会加载 Claude，--cli 才会将版本参数转发给原生二进制。
      // 与 runtime 的 30 秒协议启动预算一致：CLI 2.1.328+ 冷启动可能超过 10 秒。
      const probe = spawnSync(process.execPath, [runtime.entry, '--cli', '--version'], {
        cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        stdio: 'ignore', timeout: 30000, killSignal: 'SIGKILL', windowsHide: true,
      });
      if (probe.error || probe.status !== 0) throw new SetupError('Claude native CLI check failed; verify installation of the platform-specific dependency.');
      log.info('Configuration and runtime dependency check passed');
      if (!binding) log.info('Feishu binding required on first normal startup; no network requests made');
      return;
    }
    const c = configSchema.parse({ ...process.env, ...binding });
    let db: Store;
    try {
      db = new Store(databasePath, c.DATA_RETENTION_MS);
    } catch (error) {
      throw new StartupStorageError('database', databasePath === ':memory:' ? databasePath : resolve(databasePath), error);
    }
    // 运行期间按固定间隔重复保留期清理；失败只记录，下次间隔再试。
    const stopSweep = db.scheduleSweep(c.DATA_RETENTION_MS, TaskLimits.RetentionSweepMs,
      error => log.error({ ...errorFacts(error), stage: 'retention-sweep' }, 'Retention sweep failed'));
    const channel = new Feishu(c.FEISHU_APP_ID, c.FEISHU_APP_SECRET, c.FEISHU_BOT_OPEN_ID, log);
    const bridge = new Bridge(db, runtime, channel, {
      users: c.ALLOWED_USERS, admins: c.ADMIN_USERS, workspace: cwd, taskTimeout: c.TASK_TIMEOUT_MS, cancelGrace: c.CANCEL_GRACE_MS,
      adapterVersion: adapterPackageVersion(),
      replyMode: c.TASK_REPLY_MODE,
      backgroundNoticeMs: c.TASK_BACKGROUND_NOTICE_MS,
      sessionIdleMs: c.SESSION_IDLE_TIMEOUT_MS,
      queuePerSessionLimit: c.QUEUE_PER_SESSION_LIMIT,
      onFatal,
    }, log);
    // 唯一的停机出口：停飞书、清任务、停扫表计时器，最后关库（不重复赋值 cleanup）。
    cleanup = async () => {
      channel.stop();
      try { await bridge.stop(); }
      finally { stopSweep(); db.close(); }
    };
    await channel.start(m => bridge.handle(m), { onFatal, disconnectLimitMs: c.FEISHU_DISCONNECT_LIMIT_MS });
    startup.signal.throwIfAborted();
    // 预热 Adapter：失败只记录，不影响服务启动；首个任务按需冷启动。
    void runtime.preheat().catch(error => log.warn({ ...errorFacts(error), stage: 'preheat' }, 'Adapter preheat failed; the first task will start it on demand'));
    log.info({ version }, 'AgentBridge started');
  } catch (error) {
    if (closing && startup.signal.aborted) return;
    await stop(); throw error;
  }
}
main().catch(error => {
  if (error instanceof StartupStorageError) {
    log.error({ ...errorFacts(error.cause), stage: error.stage, path: error.storagePath, uid: process.getuid?.() },
      'Startup storage is unavailable. Check volume ownership and permissions for the runtime user');
  } else {
    log.error({ ...errorFacts(error), stage: 'startup' }, error instanceof SetupError ? error.message : 'Startup failed; verify configuration, workspace and network');
  }
  process.exitCode = 1;
});
