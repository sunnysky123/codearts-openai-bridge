#!/usr/bin/env node
// 纯逻辑回归测试（无需启动服务、无需上游）：npm run test:unit
// 覆盖历史审计中修复的关键行为，避免再次回归。
import { ChatAccumulator } from '../src/chat-builder.js';
import { normalizeChatMessages, trimHistory } from '../src/messages.js';
import { authenticate } from '../src/auth.js';
import { resolveModel, modelIds, config } from '../src/config.js';

let pass = 0;
let fail = 0;
const ok = (n) => {
  pass += 1;
  console.log(`  ✔ ${n}`);
};
const bad = (n, d = '') => {
  fail += 1;
  console.log(`  ✖ ${n}${d ? '  ' + d : ''}`);
};
const check = (name, cond, detail = '') => (cond ? ok(name) : bad(name, detail));

const make = () => new ChatAccumulator({ id: 'c1', model: 'm', createdAt: 1 });

console.log('');

// ---- ChatAccumulator：文本增量 ----
{
  const a = make();
  const d1 = a.handle({ type: 'text', part: { id: 't', text: '你' } });
  const d2 = a.handle({ type: 'text', part: { id: 't', text: '你好' } });
  const d3 = a.handle({ type: 'text', part: { id: 't', text: '你好' } });
  check('累计快照差分出增量', d1 === '你' && d2 === '好' && d3 === '', `${d1}|${d2}|${d3}`);
  check('全文拼接正确', a.text === '你好', a.text);
}

{
  const a = make();
  a.handle({ type: 'text', part: { id: 't', text: 'AB' } });
  const d = a.handle({ type: 'text', part: { id: 't', text: 'CD' } });
  check('增量事件原样下发', d === 'CD', d);
  check('改写内容整体补发', a.text === 'ABCD', a.text);
}

// ---- ChatAccumulator：截断与用量 ----
{
  const a = make();
  a.handle({ type: 'text', part: { id: 't', text: 'cut' } });
  a.handle({ type: 'step_finish', part: { reason: 'length', tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } } } });
  check('reason=length → max_output_tokens', a.incompleteReason === 'max_output_tokens', a.incompleteReason);
  check('prompt_tokens 含缓存读写', a.usage.prompt_tokens === 14, String(a.usage.prompt_tokens));
  check('completion_tokens 含 reasoning', a.usage.completion_tokens === 7, String(a.usage.completion_tokens));
  check('total_tokens 等于两项之和', a.usage.total_tokens === 21, String(a.usage.total_tokens));
}

{
  const a = make();
  a.handle({ type: 'step_finish', part: { reason: 'stop', tokens: {} } });
  check('reason=stop → incompleteReason=null', a.incompleteReason === null);
}

// ---- ChatAccumulator：工具调用 ----
{
  const a = make();
  a.handle({ type: 'tool_call', part: { callID: 'call_1', tool: 'get_weather', arguments: '{"city":"SH"}' } });
  check('tool_call 记录 call_id', a.toolCalls[0]?.call_id === 'call_1', a.toolCalls[0]?.call_id);
  check('tool_call 记录 name', a.toolCalls[0]?.name === 'get_weather', a.toolCalls[0]?.name);
  check(
    'arguments 保持 JSON 字符串',
    typeof a.toolCalls[0]?.arguments === 'string' && JSON.parse(a.toolCalls[0].arguments).city === 'SH',
    typeof a.toolCalls[0]?.arguments,
  );
}

{
  const a = make();
  a.handle({ type: 'tool_call', part: { callID: 'c2', tool: 'f', arguments: '' } });
  a.handle({ type: 'tool_call', part: { tool: 'g' } });
  check('空 arguments 兜底为 {}', a.toolCalls[0]?.arguments === '{}', a.toolCalls[0]?.arguments);
  check('缺省 arguments 兜底为 {}', a.toolCalls[1]?.arguments === '{}', a.toolCalls[1]?.arguments);
  check('缺省 callID 自动生成', typeof a.toolCalls[1]?.call_id === 'string' && a.toolCalls[1].call_id.length > 0);
  check('多个工具调用全部保留', a.toolCalls.length === 2);
}

// ---- messages：assistant 的 tool_calls 不再丢失 ----
{
  const out = normalizeChatMessages([
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', function: { name: 'f', arguments: '{"a":1}' } }],
    },
    { role: 'tool', content: 'result' },
  ]);
  check('assistant tool_calls 被保留', out.length === 2, `len=${out.length}`);
  check(
    'tool_calls 转成文本',
    out[0]?.role === 'assistant' && out[0].content.includes('call_1') && out[0].content.includes('{"a":1}'),
    JSON.stringify(out[0]),
  );
  check('tool 角色回落为 user', out[1]?.role === 'user');
}

{
  const out = normalizeChatMessages([{ role: 'user', content: '' }, null, { role: 'user', content: 'x' }]);
  check('空消息仍被跳过', out.length === 1 && out[0].content === 'x');
}

// ---- trimHistory：保留 system ----
{
  const sys = { role: 'system', content: 's' };
  const msgs = [sys, ...Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `u${i}` }))];
  const trimmed = trimHistory(msgs, 2);
  check('trimHistory 保留 system', trimmed[0].role === 'system');
  check('trimHistory 只留最近 N 条', trimmed.length === 3, `len=${trimmed.length}`);
}

// ---- auth：免鉴权模式 ----
{
  check('allowNoAuth 放行空 key', authenticate({ headers: {} }, [], true).ok);
  check('未配置 key 时默认拒绝', authenticate({ headers: {} }, [], false).ok === false);
  check('配置了 key 仍需 token', authenticate({ headers: {} }, ['k'], true).ok === false);
  check('错误 token 被拒绝', authenticate({ headers: { authorization: 'Bearer x' } }, ['k']).ok === false);
  check('正确 token 放行', authenticate({ headers: { authorization: 'Bearer k' } }, ['k']).ok === true);
}

// ---- config：默认模型必须出现在模型列表里 ----
{
  const ids = modelIds();
  check('/v1/models 含默认模型', ids.includes(config.defaultModel), config.defaultModel);
  check('/v1/models 无重复', ids.length === new Set(ids).size);
  check('resolveModel 去 provider 前缀', resolveModel('huaweicloud-maas/glm-5.3') === 'glm-5.3');
  check('resolveModel 未知模型回落默认', resolveModel('gpt-4o') === config.defaultModel);
  check('resolveModel 未来模型透传', resolveModel('glm-9.9') === 'glm-9.9');
}

console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);
