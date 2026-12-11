/** 原生能力的应用层：状态查询、会话偏好、引导与交互，不拥有任务调度权。 */
import { AgentState } from './agent-state.ts';
import { Interactions } from './interactions.ts';
import { nativeCommand, NativeHelp } from './commands.ts';
import type { Store } from './store.ts';
import type { Inbound, Runtime, RuntimeHooks } from './types.ts';

type Ports = { workspace: string; adapterVersion: string; key(m: Inbound): string; busy(key: string): boolean; admin(m: Inbound): boolean; send(m: Inbound, text: string): Promise<boolean>; question(m: Inbound, text: string, id: string): Promise<boolean | string>; steer(m: Inbound): Promise<void> };
type Run = { key: string; state: AgentState; session?: string; executing: boolean; abort: AbortController };
export class AgentFeatures {
  private states = new Map<string, AgentState>();
  private current?: Run;
  readonly interactions = new Interactions();
  db: Store; runtime: Runtime; ports: Ports;
  constructor(db: Store, runtime: Runtime, ports: Ports) { this.db = db; this.runtime = runtime; this.ports = ports; }
  state(key: string) { return this.states.get(key); }
  clear(key: string) { this.states.delete(key); }
  begin(m: Inbound, onActivity?: (text: string) => void) {
    const key = this.ports.key(m); const state = new AgentState(this.ports.workspace);
    const run: Run = { key, state, executing: false, abort: new AbortController() };
    const waitingForAnswer = m.group ? '等待你回答，请 @机器人后回复；/questions 查看。' : '等待你回答，直接回复即可；/questions 查看。';
    this.current = run; this.states.delete(key); this.states.set(key, state);
    while (this.states.size > 128) this.states.delete(this.states.keys().next().value!);
    const hooks: RuntimeHooks = { ...this.db.preferences(key),
      onEvent: event => {
        if (this.current !== run || run.abort.signal.aborted) return;
        state.apply(event);
        if (event.type === 'background' || (event.type === 'update' && ['tool_call', 'tool_call_update', 'plan', 'notice'].includes(String(event.update.sessionUpdate)))) {
          onActivity?.(this.interactions.count(key) ? waitingForAnswer : state.activityText());
        }
      },
      onQuestion: async (question, signal) => {
        if (this.current !== run || !run.executing || run.session !== question.sessionId) return { action: 'cancel' };
        onActivity?.(waitingForAnswer);
        try {
          return await this.interactions.ask(key, question, signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal,
            (text, id) => this.ports.question(m, text, id));
        } finally {
          if (this.current === run && !run.abort.signal.aborted) onActivity?.(this.interactions.count(key)
            ? waitingForAnswer : state.activityText());
        }
      },
    };
    return { hooks, state,
      attach: (session: string) => { run.session = session; run.executing = true; },
      end: () => { run.executing = false; run.abort.abort(); this.interactions.cancel(key); if (this.current === run) this.current = undefined; },
    };
  }
  cancel(key: string) { if (this.current?.key === key) { this.current.executing = false; this.current.abort.abort(); } this.interactions.cancel(key); }
  brief(key: string) {
    return [this.state(key)?.brief(), this.interactions.count(key) ? `等待回答：${this.interactions.count(key)} 项，使用 /questions 查看。` : ''].filter(Boolean).join('\n');
  }
  async handle(m: Inbound): Promise<boolean> {
    const command = nativeCommand(m.text); if (!command) return false;
    const { name, argument } = command; const key = this.ports.key(m); const state = this.state(key) ?? new AgentState();
    const reply = (text: string) => this.ports.send(m, text);
    const questionReply = (id: string, text: string) => this.interactions.notify(key, id, text, (text, deliveryId) => this.ports.question(m, text, deliveryId));
    switch (name) {
      case 'help': await reply(NativeHelp); break;
      case 'commands': await reply(state.commandsText()); break;
      case 'tools': await reply(state.toolsText()); break;
      case 'plan': await reply(state.planText()); break;
      case 'usage': {
        const live = state.usageText();
        if (!live.startsWith('尚未收到')) { await reply(live); break; }
        const saved = this.db.lastUsage(key);
        await reply(saved ? `最近任务的用量（${new Date(saved.at).toLocaleString('zh-CN')}）：输入 ${saved.inputTokens}，缓存读 ${saved.cachedInputTokens}，缓存写 ${saved.cachedWriteTokens}，输出 ${saved.outputTokens} token${saved.contextUsed !== undefined ? `，结束上下文 ${saved.contextUsed} / ${saved.contextSize ?? '?'}` : ''}${saved.costUsd !== undefined ? `\n费用估算 ${saved.costUsd} USD` : ''}\n费用为运行时估算，以网关账单为准。` : '尚未收到运行时用量数据。');
        break;
      }
      case 'stats': {
        if (!this.ports.admin(m)) { await reply('仅管理员可查看用量汇总。'); break; }
        const rows = this.db.usageByUser();
        await reply(rows.length ? `保留期内的用量汇总（费用为 Claude 估算，以网关账单为准）：\n${rows.map(r => `${r.user}：${r.tasks} 项任务，输入 ${r.inputTokens}，输出 ${r.outputTokens} token${r.costUsd ? `，约 ${r.costUsd.toFixed(2)} USD` : ''}`).join('\n')}` : '保留期内没有用量记录。');
        break;
      }
      case 'capabilities': await reply(state.capabilitiesText()); break;
      case 'config': await reply(`下次任务偏好：${JSON.stringify(this.db.preferences(key))}\n\n最近协商的配置：\n${state.configText()}`); break;
      case 'tasks': {
        const limit = Math.min(Math.max(Number(argument) || 10, 1), 50);
        const rows = this.db.taskHistory(key, limit);
        const label: Record<string, string> = { queued: '排队中', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
        await reply(rows.length ? rows.map(r => `${r.id.slice(0, 8)}　${label[r.status] ?? r.status}　${r.at ? new Date(r.at).toLocaleString('zh-CN') : ''}\n${(r.prompt ?? '').split('\n')[0].slice(0, 80)}`).join('\n\n')
          + '\n\n/retry <编号> 重试失败任务；/result <编号> 取回结果。' : '当前会话没有任务记录。');
        break;
      }
      case 'questions': {
        const items = this.interactions.list(key);
        if (!items.length) await reply('当前没有等待回答的问题。');
        for (const item of items) await questionReply(item.id, item.text);
        break;
      }
      case 'answer': {
        const match = /^(\S+)\s+([\s\S]+)$/.exec(argument);
        const text = match ? this.interactions.answer(key, match[1], match[2]) : '用法：/answer <问题编号> <回答或 JSON>';
        if (match && this.interactions.has(key, match[1])) await questionReply(match[1], text);
        else await reply(text);
        break;
      }
      case 'skip': await reply(this.interactions.skip(key, argument)); break;
      case 'bg': {
        const run = this.current;
        const session = run && run.executing && run.key === key ? run.session : undefined;
        const tasks = session ? state.backgroundTasks() : [];
        if (!tasks.length) { await reply(session ? '当前任务没有已报告的后台任务。' : '当前没有正在执行的任务。'); break; }
        if (!argument) {
          await reply(tasks.map((t, index) => `${index + 1}. ${t.title}：${t.state}${t.canStop ? '' : '（不可单独停止）'}`).join('\n')
            + '\n\n/bg stop <编号> 单独停止一个后台任务；/cancel 停止整个任务。');
          break;
        }
        const stop = /^stop\s+(\d+)$/.exec(argument);
        if (!stop) { await reply('用法：/bg 查看后台任务；/bg stop <编号>。'); break; }
        const target = tasks[Number(stop[1]) - 1];
        if (!target) { await reply('编号不存在；/bg 查看当前列表。'); break; }
        if (!target.canStop) { await reply('该任务不支持单独停止；/cancel 停止整个任务。'); break; }
        if (!session || !this.runtime.stopAsyncTask) { await reply('当前运行时不支持单独停止后台任务。'); break; }
        try {
          const stopped = await this.runtime.stopAsyncTask(session, target.id);
          await reply(stopped ? '已请求停止该后台任务；结果会在任务收尾时汇总。' : '停止未生效，任务可能已经结束。');
        } catch { await reply('停止请求未确认，请查看 /bg 与 /status。'); }
        break;
      }
      case 'steer': {
        if (!argument) { await reply('用法：/steer <补充要求>'); break; }
        await this.ports.steer({ ...m, text: argument });
        break;
      }
      case 'sessions': {
        const sessions = this.db.sessionHistory(key);
        const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
        await reply(sessions.length ? sessions.map((s, index) =>
          `${index + 1}. ${s.title ? `${s.title}\n` : ''}${s.acp} — ${s.at ? format.format(new Date(s.at)) : '旧会话'}`).join('\n\n')
          + '\n\n/resume <序号>、会话 ID 或其前缀（至少 8 位）选择下次恢复；仅列最近 20 项。'
          : '当前会话没有可恢复的历史记录。'); break;
      }
      case 'resume': {
        if (this.ports.busy(key)) { await reply('当前会话有执行中或排队任务，请完成或取消后切换。'); break; }
        const outcome = this.db.resumeSession(key, argument, this.ports.adapterVersion);
        if (outcome === 'ok') { this.clear(key); await reply('已选择历史会话，下次任务恢复；恢复失败会保留上下文绑定并停止执行，可重试或用 /new 新开会话。'); }
        else if (outcome === 'stale') await reply('该会话创建于版本升级之前，无法恢复；发送 /new 开始新会话。');
        else await reply('会话不存在、编号越界或前缀不唯一；/sessions 查看当前列表。');
        break;
      }
      case 'mode': case 'model': case 'effort': {
        if (!argument) { await reply(`当前偏好：${JSON.stringify(this.db.preferences(key))}；/config 查看原生可选项。`); break; }
        if (this.ports.busy(key)) { await reply('当前会话有执行中或排队任务，请完成或取消后修改配置。'); break; }
        const value = argument === 'default' ? undefined : name === 'mode' && argument === 'execute' ? 'bypassPermissions' : argument;
        if (name === 'mode' && !['plan', 'bypassPermissions', undefined].includes(value)) { await reply('用法：/mode plan 或 /mode execute'); break; }
        if (value && (value.length > 160 || /\s/.test(value))) { await reply('配置值无效，请使用 /config 中的单个选项值。'); break; }
        if (value && name !== 'mode') {
          const known = name === 'model' ? state.optionValues('model') : state.effortValues(this.db.preferences(key).model);
          if (known && !known.includes(value)) {
            await reply(`「${argument}」不在当前可选值中。可选：${known.join('、')}\n/config 查看详情；/${name} default 恢复默认。`);
            break;
          }
        }
        this.db.setPreference(key, name, value); await reply('已保存下次任务偏好；启动时按 Claude 实际能力校验，不支持时不会执行任务。'); break;
      }
    }
    return true;
  }
}
