import { test } from 'node:test';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { baseConfigSchema, configSchema } from '../src/config.ts';
test('image paths default inside the data volume for unset and blank settings', () => {
  const data = '/data';
  const binding = { FEISHU_APP_ID: 'cli_0123456789abcdef', FEISHU_APP_SECRET: 's', FEISHU_BOT_OPEN_ID: 'b', ALLOWED_USERS: 'u' };
  for (const value of [undefined, '', '   ']) {
    const input = { AGENTBRIDGE_DATA_DIR: data, WORKSPACE_ROOT: value, WORKSPACE_PROJECT: value, DATABASE_PATH: value, CLAUDE_CONFIG_DIR: value, ...binding };
    for (const schema of [baseConfigSchema, configSchema]) {
      const config = schema.parse(input);
      assert.equal(config.WORKSPACE_ROOT, join(data, 'workspace'));
      assert.equal(config.WORKSPACE_PROJECT, '.');
      assert.equal(config.DATABASE_PATH, join(data, 'bridge', 'agentbridge.db'));
      assert.equal(config.CLAUDE_CONFIG_DIR, join(data, 'claude'));
      assert.equal(config.AGENTBRIDGE_DATA_DIR, data);
    }
  }
  const custom = { WORKSPACE_ROOT: '/custom', WORKSPACE_PROJECT: 'my-project', DATABASE_PATH: '/custom/state.db' };
  const configured = baseConfigSchema.parse({ AGENTBRIDGE_DATA_DIR: data, ...custom, CLAUDE_CONFIG_DIR: '/custom/claude' });
  assert.equal(configured.WORKSPACE_ROOT, custom.WORKSPACE_ROOT);
  assert.equal(configured.WORKSPACE_PROJECT, custom.WORKSPACE_PROJECT);
  assert.equal(configured.DATABASE_PATH, custom.DATABASE_PATH);
  assert.equal(configured.CLAUDE_CONFIG_DIR, '/custom/claude');
  assert.equal(baseConfigSchema.safeParse({}).success, false);
  assert.equal(baseConfigSchema.parse({ WORKSPACE_ROOT: '.' }).DATABASE_PATH, 'data/agentbridge.db');
  // 不设数据目录的本地 Node 不推导 Claude 配置目录；空白的数据目录等同未设置
  assert.equal(baseConfigSchema.parse({ WORKSPACE_ROOT: '.' }).CLAUDE_CONFIG_DIR, undefined);
  const blank = baseConfigSchema.parse({ AGENTBRIDGE_DATA_DIR: '   ', WORKSPACE_ROOT: '.' });
  assert.equal(blank.AGENTBRIDGE_DATA_DIR, undefined);
  assert.equal(blank.CLAUDE_CONFIG_DIR, undefined);
});

test('application name is optional, trims whitespace and keeps the default for blank values', () => {
  const valid = { WORKSPACE_ROOT: '.', ANTHROPIC_BASE_URL: 'https://gateway.example.com' };
  for (const name of [undefined, '', '   ']) {
    assert.equal(baseConfigSchema.parse({ ...valid, FEISHU_APP_NAME: name }).FEISHU_APP_NAME, 'AgentBridge');
  }
  assert.equal(baseConfigSchema.parse({ ...valid, FEISHU_APP_NAME: ' 项目助手 ' }).FEISHU_APP_NAME, '项目助手');
});
test('long tasks default to two hours and accept overrides up to one day', () => {
  const valid = { FEISHU_APP_ID: 'cli_0123456789abcdef', FEISHU_APP_SECRET: 's', FEISHU_BOT_OPEN_ID: 'b', ALLOWED_USERS: 'u', WORKSPACE_ROOT: '.', ANTHROPIC_BASE_URL: 'https://gateway.example.com' };
  assert.equal(configSchema.parse(valid).TASK_TIMEOUT_MS, 7200000);
  assert.equal(configSchema.parse({ ...valid, TASK_TIMEOUT_MS: '10800000' }).TASK_TIMEOUT_MS, 10800000);
  for (const value of ['0', '86400001', 'NaN']) assert.equal(configSchema.safeParse({ ...valid, TASK_TIMEOUT_MS: value }).success, false);
});
test('configuration fails closed for empty allowlist and invalid limits', () => {
  const valid = { FEISHU_APP_ID: 'cli_0123456789abcdef', FEISHU_APP_SECRET: 's', FEISHU_BOT_OPEN_ID: 'b', ALLOWED_USERS: ' u , v ', WORKSPACE_ROOT: '.', ANTHROPIC_BASE_URL: 'https://gateway.example.com' };
  assert.deepEqual(configSchema.parse(valid).ALLOWED_USERS, ['u', 'v']);
  assert.deepEqual(configSchema.parse(valid).ADMIN_USERS, []);
  assert.equal(configSchema.safeParse({ ...valid, ALLOWED_USERS: ' , ' }).success, false);
  assert.equal(configSchema.safeParse({ ...valid, TASK_TIMEOUT_MS: '-1' }).success, false);
});

test('gateway is optional and validates a configured HTTP(S) URL', () => {
  const required = { FEISHU_APP_ID: 'cli_0123456789abcdef', FEISHU_APP_SECRET: 's', FEISHU_BOT_OPEN_ID: 'b', ALLOWED_USERS: 'u', WORKSPACE_ROOT: '.' };
  for (const value of [undefined, '', '   ']) {
    assert.equal(configSchema.parse({ ...required, ANTHROPIC_BASE_URL: value }).ANTHROPIC_BASE_URL, undefined);
  }
  for (const value of ['not-a-url', 'file:///tmp/gateway']) {
    assert.equal(configSchema.safeParse({ ...required, ANTHROPIC_BASE_URL: value }).success, false, String(value));
  }
  for (const value of ['https://gateway.example.com/anthropic', 'http://gateway:8080']) {
    assert.equal(configSchema.parse({ ...required, ANTHROPIC_BASE_URL: ' ' + value + ' ' }).ANTHROPIC_BASE_URL, value);
  }
});

test('Feishu App IDs must use the CLI prefix and 16 hexadecimal digits', () => {
  const required = { FEISHU_APP_SECRET: 's', FEISHU_BOT_OPEN_ID: 'b', ALLOWED_USERS: 'u', WORKSPACE_ROOT: '.' };
  assert.equal(configSchema.safeParse({ ...required, FEISHU_APP_ID: 'cli_0123456789ABCDEF' }).success, true);
  for (const value of ['cli_0123456789abcde', 'cli_0123456789abcdeg', 'cli_0123456789abcdef\n', 'app_0123456789abcdef']) {
    assert.equal(configSchema.safeParse({ ...required, FEISHU_APP_ID: value }).success, false, value);
  }
});

test('data retention defaults to thirty days and accepts overrides from one day to one year', () => {
  const required = { WORKSPACE_ROOT: '.', ANTHROPIC_BASE_URL: 'https://gateway.example.com' };
  assert.equal(baseConfigSchema.parse(required).DATA_RETENTION_MS, 2592000000);
  assert.equal(baseConfigSchema.parse({ ...required, DATA_RETENTION_MS: '86400000' }).DATA_RETENTION_MS, 86400000);
  assert.equal(baseConfigSchema.parse({ ...required, DATA_RETENTION_MS: '31536000000' }).DATA_RETENTION_MS, 31536000000);
  for (const value of ['0', '86399999', '31536000001', 'NaN']) {
    assert.equal(baseConfigSchema.safeParse({ ...required, DATA_RETENTION_MS: value }).success, false, String(value));
  }
});

test('existing-app selection during first scan is an explicit boolean flag', () => {
  const required = { WORKSPACE_ROOT: '.', ANTHROPIC_BASE_URL: 'https://gateway.example.com' };
  assert.equal(baseConfigSchema.parse(required).FEISHU_SELECT_EXISTING_APP, true);
  assert.equal(baseConfigSchema.parse({ ...required, FEISHU_SELECT_EXISTING_APP: 'true' }).FEISHU_SELECT_EXISTING_APP, true);
  assert.equal(baseConfigSchema.parse({ ...required, FEISHU_SELECT_EXISTING_APP: 'false' }).FEISHU_SELECT_EXISTING_APP, false);
  for (const value of ['', 'yes', '1', 'TRUE']) {
    assert.equal(baseConfigSchema.safeParse({ ...required, FEISHU_SELECT_EXISTING_APP: value }).success, false, String(value));
  }
});
