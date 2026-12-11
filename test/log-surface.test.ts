import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { LOG_STAGES } from '../src/diagnostics.ts';

const sources = readdirSync(new URL('../src', import.meta.url), { withFileTypes: true })
  .filter(e => e.isFile() && e.name.endsWith('.ts'))
  .map(e => readFileSync(new URL(`../src/${e.name}`, import.meta.url), 'utf8'));
const found = new Set<string>();
for (const text of sources) {
  for (const m of text.matchAll(/stage: '([a-z][a-z-]*)'|\b(?:report|fatal)\((?:[^,()]|\([^()]*\))+?, '([a-z][a-z-]*)'|\bwarn\('([a-z][a-z-]*)', error|\bwarn\([^)]*?'([a-z][a-z-]*)' : '([a-z][a-z-]*)', error|StartupStorageError\('([a-z][a-z-]*)'/g)) {
    for (const g of m.slice(1)) if (g) found.add(g);
  }
}
test('every stage literal in src is a declared log stage', () => {
  const undeclared = [...found].filter(s => !(LOG_STAGES as readonly string[]).includes(s));
  assert.deepEqual(undeclared, []);
});
test('every declared log stage occurs in src', () => {
  const unused = LOG_STAGES.filter(s => !found.has(s));
  assert.deepEqual(unused, []);
});
