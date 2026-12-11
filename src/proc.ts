/** /proc/<pid>/stat 解析：comm 可含空格和括号，字段从最后一个 ) 之后开始。 */
export type GroupMember = { pid: number; state: string; name: string };

export function procStat(text: string): { pid: number; name: string; state: string; parent: number; group: number } | undefined {
  const pid = /^\s*(\d+)\s+\(/.exec(text);
  const end = text.lastIndexOf(')');
  if (!pid || end < 0) return undefined;
  const [state, parent, group] = text.slice(end + 2).split(' ');
  if (!state || !/^\d+$/.test(parent ?? '') || !/^\d+$/.test(group ?? '')) return undefined;
  return { pid: Number(pid[1]), name: text.slice(pid[0].length, end), state, parent: Number(parent), group: Number(group) };
}

/** 扫描 /proc 目录项，收集进程组内的成员。进程在扫描期间退出（ENOENT）可以跳过；其它读取失败或
 *  无法解析时返回 undefined——读不出来不等于没有成员，调用方必须回退到别的判定。 */
export function collectGroup(pgid: number, entries: string[], statOf: (pid: string) => string): GroupMember[] | undefined {
  const members: GroupMember[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let text: string;
    try { text = statOf(entry); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return undefined;
    }
    const stat = procStat(text);
    if (!stat) return undefined;
    if (stat.group === pgid) members.push({ pid: stat.pid, state: stat.state, name: stat.name });
  }
  return members;
}

/** 僵尸（Z）和已退出（X、x）的进程不会再执行代码；其余状态都算存活。 */
export function stateAlive(state: string): boolean {
  return !['Z', 'X', 'x'].includes(state);
}

/** SIGKILL 之后仍在进程组里的进程摘要：各最多 8 项，进程名只保留可安全写进日志的字符。 */
export type GroupLeftover = { pids: number[]; states: string; names: string[] };
export function groupLeftover(members: GroupMember[]): GroupLeftover {
  return {
    pids: members.slice(0, 8).map(member => member.pid),
    states: [...new Set(members.map(member => member.state))].sort().join(''),
    names: [...new Set(members.map(member => member.name).filter(name => /^[\w.-]{1,32}$/.test(name)))].slice(0, 8),
  };
}
