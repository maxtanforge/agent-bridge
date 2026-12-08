/** 有界的运行时事件投影；不保存工具输入、输出、凭据或模型思考。 */
import type { BackgroundActivity, RuntimeEvent } from './types.ts';
import { basename, isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import { BackgroundStatusLabel } from './task.ts';

export const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max = 240) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
type Tool = { title: string; status: string; files: Set<string> };
type AsyncTask = { title: string; state: string; canStop: boolean };
const activeTool = (tool: Tool) => tool.status === 'pending' || tool.status === 'in_progress';
const AsyncTaskLabel: Record<string, string> = { running: '运行中', paused: '已暂停', completed: '已完成', failed: '失败', stopped: '已停止' };

export class AgentState {
  private readonly workspace?: string;
  constructor(workspace?: string) { this.workspace = workspace; }
  tools = new Map<string, Tool>();
  private asyncTasks = new Map<string, AsyncTask>();
  title?: string;
  private diffFiles = new Set<string>();
  private commands: { name: string; description: string }[] = [];
  private plan: { content: string; status: string }[] = [];
  private usage?: { used: number; size: number; amount?: number; currency: string };
  private capabilities?: { steering: boolean; image: boolean };
  private background?: BackgroundActivity;
  private notice?: { title: string; severity: string; description?: string };
  private options: { id: string; name: string; value: string; values: string[] }[] = [];
  private rawConfig: Record<string, unknown>[] = [];
  apply(event: RuntimeEvent) {
    if (event.type === 'capabilities') { this.capabilities = { steering: event.steering, image: event.image }; return; }
    if (event.type === 'config') { this.config(event.options); return; }
    if (event.type === 'background') {
      this.background = event.activity;
      // SDK schema 尚不认识 async_task_* 更新；/bg 的列表从原始 SDK 消息投影的
      // background 事件取 id 与状态，async_task_* 到达时再叠加。
      for (const item of event.activity.items) {
        if (item.id) this.asyncTasks.set(item.id, { title: item.title, state: item.status, canStop: item.canStop !== false });
      }
      return;
    }
    if (event.type === 'usage') return;
    const u = event.update;
    switch (u.sessionUpdate) {
      case 'session_info_update':
        if (typeof u.title === 'string') this.title = text(u.title.replace(/\s+/g, ' ').trim(), 120);
        break;
      case 'available_commands_update':
        this.commands = list(u.availableCommands).slice(0, 100).map(object).map(c => ({ name: text(c.name, 80), description: text(c.description) })); break;
      case 'config_option_update': this.config(list(u.configOptions)); break;
      case 'tool_call': case 'tool_call_update': {
        const id = text(u.toolCallId, 200); if (!id) return;
        const previous = this.tools.get(id);
        this.tools.delete(id);
        const status = text(u.status, 50) || previous?.status || 'pending';
        const files = previous?.files ?? new Set<string>();
        for (const raw of list(u.content)) {
          if (files.size >= 20) break;
          const item = object(raw);
          if (item.type !== 'diff' || typeof item.path !== 'string') continue;
          const name = this.displayPath(item.path);
          if (name) files.add(name);
        }
        if (status === 'completed') for (const name of files) {
          if (this.diffFiles.size >= 20) break;
          this.diffFiles.add(name);
        }
        this.tools.set(id, { title: text(u.title) || previous?.title || '工具', status, files });
        while (this.tools.size > 30) {
          const finished = [...this.tools].find(([, tool]) => !activeTool(tool));
          this.tools.delete(finished?.[0] ?? this.tools.keys().next().value!);
        }
        break;
      }
      case 'plan': this.plan = list(u.entries).slice(0, 50).map(object).map(e => ({ content: text(e.content), status: text(e.status, 40) })); break;
      case 'notice': {
        const title = text(u.title, 240);
        if (title) {
          const description = text(u.description, 240);
          this.notice = { title, severity: text(u.severity, 20), ...(description ? { description } : {}) };
        }
        break;
      }
      case 'async_task_spawned': {
        const id = text(u.asyncTaskId, 200);
        if (id) this.asyncTasks.set(id, { title: text(u.description, 120) || text(u.name, 120) || '后台任务', state: 'running', canStop: u.canStop !== false });
        break;
      }
      case 'async_task_state_update': {
        const task = this.asyncTasks.get(text(u.asyncTaskId, 200));
        if (task) task.state = text(u.state, 40) || task.state;
        break;
      }
      case 'async_task_progress': break;
      case 'usage_update': {
        if (typeof u.used !== 'number' || typeof u.size !== 'number' || !Number.isFinite(u.used) || !Number.isFinite(u.size)) return;
        const cost = object(u.cost);
        this.usage = { used: u.used, size: u.size, amount: typeof cost.amount === 'number' && Number.isFinite(cost.amount) ? cost.amount : undefined, currency: text(cost.currency, 12) };
        break;
      }
    }
  }
  private displayPath(path: string) {
    let name = basename(path.replace(/\\/g, '/'));
    if (this.workspace && !(win32.isAbsolute(path) && !isAbsolute(path))) {
      const rel = relative(this.workspace, resolve(this.workspace, path));
      if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) name = rel.split(sep).join('/');
    }
    return text(name.replace(/[\x00-\x1f\x7f]/g, ''), 240);
  }
  changeSummary() {
    return this.diffFiles.size ? `ACP 报告的文件变更（最多 20 项）：\n${[...this.diffFiles].map(name => `- ${name}`).join('\n')}` : '';
  }
  /** 有界的执行进度投影：最近 10 个工具与至多 20 个改动文件；供进度快照落库。 */
  progressSnapshot(): { tools: { title: string; status: string }[]; files: string[] } {
    return { tools: [...this.tools.values()].slice(-10).map(t => ({ title: t.title, status: t.status })), files: [...this.diffFiles].slice(0, 20) };
  }
  /** 当前会话已报告的后台任务，按报告顺序；/bg 的列表与停止目标。 */
  backgroundTasks(): { id: string; title: string; state: string; canStop: boolean }[] {
    return [...this.asyncTasks].map(([id, task]) => ({ id, ...task, state: AsyncTaskLabel[task.state] ?? task.state }));
  }
  private config(values: unknown[]) {
    this.rawConfig = values.slice(0, 30).map(object);
    this.options = this.rawConfig.map(o => ({ id: text(o.id, 80), name: text(o.name, 80), value: text(o.currentValue, 120),
      values: list(o.options).flatMap(item => { const v = object(item); return Array.isArray(v.options) ? v.options : [v]; }).slice(0, 50).map(object).map(v => text(v.value, 100)).filter(Boolean) }));
  }
  /** 最近一次协商的 select 选项可选值；没有快照时返回 undefined。 */
  optionValues(id: string): string[] | undefined {
    const values = this.options.find(o => o.id === id)?.values;
    return values?.length ? values : undefined;
  }
  /** 指定模型（缺省为当前模型）的 effort 可选值：优先读条目上的
   *  `_meta.jetbrains.air.reasoningEfforts`，否则回退 effort 选项自身的可选值。 */
  effortValues(model?: string): string[] | undefined {
    const raw = this.rawConfig.find(o => text(o.id, 80) === 'model');
    const entries = list(raw?.options).map(object);
    const current = model ?? text(raw?.currentValue, 120);
    const selected = entries.find(entry => entry.value === current);
    const efforts = object(object(object(selected?._meta)?.jetbrains)?.air)?.reasoningEfforts;
    const values = object(efforts).values;
    if (Array.isArray(values) && values.length && values.every(v => typeof v === 'string')) return values as string[];
    return this.optionValues('effort');
  }
  commandsText() { return this.commands.length ? this.commands.map(c => `/${c.name.replace(/^\//, '')} — ${c.description}`).join('\n') : '尚未收到当前会话的 Claude 命令列表；先运行一次任务。'; }
  toolsText() {
    const tools = [...this.tools.values()];
    return tools.length ? [...tools.filter(activeTool).reverse(), ...tools.filter(t => !activeTool(t)).reverse()]
      .slice(0, 10).map(t => `${t.title}：${t.status}`).join('\n') : '尚未收到工具执行事件。';
  }
  brief() {
    const latest = [...this.tools.values()].at(-1);
    return this.activityText(latest ? `最近工具：${latest.title}（${latest.status}）` : '');
  }
  clearBackground() {
    const wasWaiting = this.background !== undefined;
    this.background = undefined;
    return wasWaiting;
  }
  activityText(fallback = '正在处理') {
    if (this.background) {
      const { running, completed, failed, stopped, items } = this.background;
      const counts = [
        running ? `后台还有 ${running} 项正在运行` : '后台任务已结束，正在等待 Claude 收尾',
        completed ? `已完成 ${completed} 项` : '',
        failed ? `失败 ${failed} 项` : '',
        stopped ? `已停止 ${stopped} 项` : '',
      ].filter(Boolean).join('，');
      const details = items.map(item => `${item.title}（${BackgroundStatusLabel[item.status]}）`).join('；');
      return details ? `${counts}\n${details}` : counts;
    }
    const active = [...this.tools.values()].filter(activeTool);
    if (active.length) return `正在执行工具（${active.length} 项）：${active.slice(0, 3).map(t => t.title).join('；')}`;
    if (this.notice) {
      return `${this.notice.severity === 'error' ? '⚠ ' : '提示：'}${this.notice.title}${this.notice.description ? `：${this.notice.description}` : ''}`;
    }
    const step = this.plan.find(e => e.status === 'in_progress');
    return step ? `当前计划：${step.content}` : fallback;
  }
  planText() { return this.plan.length ? this.plan.map(e => `[${e.status}] ${e.content}`).join('\n') : '尚未收到任务计划事件。'; }
  usageText() { const u = this.usage; return u ? `运行时报告的上下文：${u.used} / ${u.size}${u.amount === undefined ? '' : `\n运行时费用估算：${u.amount} ${u.currency}（以服务商账单为准）`}` : '尚未收到运行时用量数据。'; }
  capabilitiesText() { return this.capabilities ? `steering：${this.capabilities.steering ? '支持' : '不支持'}\n图片输入协议：${this.capabilities.image ? '支持' : '不支持'}\n以上为运行时协商结果，渠道入口支持情况见 /help。` : '尚未与 Claude 协商能力；先运行一次任务。'; }
  configText() { return this.options.length ? this.options.map(o => `${o.name || o.id} (${o.id})：${o.value}\n可选：${o.values.join(', ') || '未提供'}`).join('\n\n') : '尚未收到可用配置选项。'; }
}
