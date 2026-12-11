import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { baseConfigSchema, configFields } from '../src/config.ts';

const root = new URL('..', import.meta.url);
const example = readFileSync(new URL('.env.example', root), 'utf8');
// 默认值只在程序里：.env.example 只列部署者要决定的项，其余变量只出现在设计文档的配置表里。
const buildSettings = ['AGENTBRIDGE_IMAGE', 'BASE_IMAGE', 'NPM_REGISTRY', 'DEBIAN_MIRROR'];
const passthrough = ['CLAUDE_CODE_SUBAGENT_MODEL', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

test('every variable named in the example environment is a setting, a pass-through variable or a build setting', () => {
  const known = new Set([...Object.keys(configFields.shape), ...buildSettings, ...passthrough]);
  const unknown = [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1])
    .filter(name => !known.has(name) && !name.startsWith('ANTHROPIC_'));
  assert.deepEqual(unknown, []);
});

test('the configuration contract documents every setting the application reads', () => {
  const design = readFileSync(new URL('docs/design.md', root), 'utf8');
  const table = design.slice(design.indexOf('## 配置契约'), design.indexOf('## 构建和部署结构'));
  const undocumented = Object.keys(configFields.shape).filter(key => !new RegExp(`(\\||/) ${key}\\b`).test(table));
  assert.deepEqual(undocumented, []);
});

test('the active example environment is accepted as is beside a data directory', () => {
  const active = Object.fromEntries([...example.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map(match => [match[1], match[2]]));
  assert.equal(baseConfigSchema.safeParse({ AGENTBRIDGE_DATA_DIR: '/data', ...active }).success, true);
});

// Compose 显式列出可传入容器的变量：shell、.env 和 Portainer Stack 变量都经由它进入容器。
// 「有键无值」的写法下，未设置的变量不进入容器，程序里的默认值才生效。
const hostOnlyPaths = ['AGENTBRIDGE_DATA_DIR', 'WORKSPACE_ROOT', 'DATABASE_PATH', 'CLAUDE_CONFIG_DIR'];
const modelPassthrough = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL'];
// 镜像本身也预设这两个变量；「有键无值」在未设置时会把它们从容器里清掉，所以它们保留默认值。
const defaultedFromImage = ['TZ', 'npm_config_registry'];

test('both Compose files pass every setting through by bare name, without defaults or host-only paths', () => {
  const expectedBare = [
    ...Object.keys(configFields.shape).filter(key => !hostOnlyPaths.includes(key)),
    ...passthrough, ...modelPassthrough,
  ].sort();
  for (const file of ['compose.yaml', 'compose.image.yaml']) {
    const text = readFileSync(new URL(file, root), 'utf8');
    const lines = text.split(/\r?\n/);
    const indentOf = (line: string) => line.length - line.trimStart().length;
    const start = lines.findIndex(line => /^ +environment:\s*$/.test(line));
    assert.ok(start >= 0, `${file} has an environment section`);
    const block: string[] = [];
    for (let i = start + 1; i < lines.length && lines[i].trim() && indentOf(lines[i]) > indentOf(lines[start]); i++) block.push(lines[i].trim());
    const bare: string[] = [];
    const defaulted: string[] = [];
    for (const entry of block) {
      const bareName = /^([A-Za-z_][A-Za-z0-9_]*):$/.exec(entry);
      if (bareName) { bare.push(bareName[1]); continue; }
      const withDefault = /^([A-Za-z_][A-Za-z0-9_]*): \$\{[A-Z_]+:-\S+\}$/.exec(entry)?.[1];
      assert.ok(withDefault, `${file}: expected a bare pass-through name, got ${entry}`);
      defaulted.push(withDefault);
    }
    assert.deepEqual(bare.sort(), expectedBare, file);
    assert.deepEqual(defaulted.sort(), defaultedFromImage, file);
    // 本地 Node 专用的路径一旦进入容器会让启动指向宿主机路径；所以不用 env_file 整份传入 .env
    assert.doesNotMatch(text, /env_file/, `${file}: env_file would leak host-only paths from .env`);
  }
});
