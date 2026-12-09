/** 保留命令集中解析；其他 slash 指令在 prompt 边界执行。 */
const names = new Set(['help', 'commands', 'tools', 'plan', 'usage', 'stats', 'capabilities', 'config', 'questions', 'answer', 'skip', 'steer', 'bg', 'tasks', 'sessions', 'resume', 'mode', 'model', 'effort']);
export function nativeCommand(text: string): { name: string; argument: string } | undefined {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
  return match && names.has(match[1]) ? { name: match[1], argument: (match[2] ?? '').trim() } : undefined;
}
export const NativeHelp = `默认对话：待答时直接回答，执行中普通文字引导本人当前任务，空闲时启动下一轮。
显式排队：/queue <任务内容>；/queue 查看队列
任务管理：/status /cancel /cancel <编号> /cancel all /result /result <编号> /result failed /new
Claude 能力：/commands /tools /plan /usage /capabilities /config
用量汇总：/usage 最近任务；/stats 管理员按用户汇总
任务引导：/steer <补充要求>（只作用于本人正在执行的任务）
后台任务：/bg 查看并可单独停止（/bg stop <编号>）；/cancel 仍停止整个任务
任务历史：/tasks 最近记录（短编号、状态、原文首行）；/retry <编号> 重试失败任务
文件回传：/file <工作区相对路径>（图片 ≤10 MiB，其它文件 ≤25 MiB）
交互回答：直接回复选项、编号或文字；“2 备注：说明”保留选项和备注；/questions 查看
计划审批：/mode plan 下 Claude 提交计划后，回复“批准执行”或编号确认；“继续规划”继续修改
多项表单：逐项回答，核对后“提交”；“修改 字段名 回答”；“跳过本项”跳过非必填项
备用命令：/answer <问题编号> <回答或 JSON> /skip <问题编号>
会话历史：/sessions；/resume <序号>、会话 ID 或其前缀（至少 8 位），仅本人当前聊天和话题
执行偏好：/mode plan 或 /mode execute；/model <值>；/effort <值>；default 恢复默认
偏好设置在本会话无执行中和排队任务时修改，下次执行生效；/config 查看运行时可选值。
可发送 PNG/JPEG/GIF/WebP 图片（最多 5 MiB）、UTF-8 文本附件（最多 256 KiB）或 PDF（最多 10 MiB）。
准备中的补充按序暂存；原生命令在下一 prompt 边界执行。任务结束回收运行资源，下次恢复上下文；闲置不清除会话。
检查点回退及独立后台任务管理尚未启用。`;
