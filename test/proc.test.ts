import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectGroup, procStat, stateAlive } from '../src/proc.ts';

test('procStat reads pid, state, parent and group after a comm holding spaces and parentheses', () => {
  assert.deepEqual(procStat('4242 (Claude (agent)) S 4200 4242 4242 0 -1 4194560 100'),
    { pid: 4242, name: 'Claude (agent)', state: 'S', parent: 4200, group: 4242 });
  assert.deepEqual(procStat('7   (bash) Z 1 7 7 0'), { pid: 7, name: 'bash', state: 'Z', parent: 1, group: 7 });
  assert.equal(procStat('garbage'), undefined);
  assert.equal(procStat('4242 (unclosed S 1 1 1'), undefined);
});

test('only exited states are dead: a zombie cannot run again', () => {
  for (const state of ['Z', 'X', 'x']) assert.equal(stateAlive(state), false, state);
  for (const state of ['R', 'S', 'D', 'T', 'I', 't']) assert.equal(stateAlive(state), true, state);
});

test('collectGroup skips a process that vanishes mid-scan and refuses to guess on any other failure', () => {
  const stat = (pid: number, group: number, state = 'S') => `${pid} (node) ${state} 1 ${group} ${group} 0`;
  assert.deepEqual(collectGroup(7, ['10', '11', 'self'], pid => pid === '11' ? stat(11, 7) : stat(10, 99)),
    [{ pid: 11, state: 'S', name: 'node' }]);
  const vanished = (pid: string) => {
    if (pid === '12') throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return stat(10, 99);
  };
  assert.deepEqual(collectGroup(7, ['10', '12'], vanished), []);
  // 读不出来就不知道组里有没有活进程：必须交回 undefined 让调用方回退，不能当成「没有成员」
  for (const code of ['EIO', 'EMFILE', 'EACCES']) {
    const broken = () => { throw Object.assign(new Error('sensitive detail'), { code }); };
    assert.equal(collectGroup(7, ['10'], broken), undefined, code);
  }
  assert.equal(collectGroup(7, ['10'], () => 'not a stat line'), undefined);
});

test('procStat parses the real format of this process', { skip: process.platform !== 'linux' }, () => {
  const self = procStat(readFileSync('/proc/self/stat', 'utf8'));
  assert.equal(self?.pid, process.pid);
  assert.equal(self?.parent, process.ppid);
});
