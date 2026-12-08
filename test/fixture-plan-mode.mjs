import { createInterface } from 'node:readline';

// Fixture: a plan-mode session. Answering the ExitPlanMode permission request with
// exit-plan-bypass makes the adapter switch the mode, like the real one does.
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = u => send({ method: 'session/update', params: { sessionId: 's', update: u } });
const modes = { currentModeId: 'plan', availableModes: ['bypassPermissions', 'plan'].map(id => ({ id, name: id })) };
const configOptions = ['model', 'effort'].map(id => ({ id, name: id, category: id === 'effort' ? 'thought_level' : 'model', type: 'select', currentValue: 'a', options: ['a', 'b'].map(value => ({ value, name: value })) }));
let promptId;

createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  const ok = result => send({ id: m.id, result });
  if (m.method === 'initialize') return ok({ protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} }, promptCapabilities: { image: true } },
    _meta: { steering: { supported: true } } });
  if (m.method === 'session/new') return ok({ sessionId: 's', modes, configOptions });
  if (m.method === 'session/set_mode') { update({ sessionUpdate: 'current_mode_update', currentModeId: m.params.modeId }); return ok({}); }
  if (m.method === 'session/set_config_option') return ok({ configOptions });
  if (m.method === 'session/close') return ok({});
  if (m.method === 'session/prompt') {
    promptId = m.id;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '计划就绪' } });
    return send({ id: 'permission', method: 'session/request_permission', params: { sessionId: 's',
      toolCall: { toolCallId: 't1', title: 'ExitPlanMode', rawInput: { plan: '## 计划\n1. 改代码' } },
      options: [
        { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_always' },
        { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' }] } });
  }
  if (m.id === 'permission') {
    const outcome = m.result?.outcome?.outcome;
    if (outcome === 'selected' && m.result.outcome.optionId === 'exit-plan-bypass') {
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'bypassPermissions' });
    } else {
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '继续' } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
});
