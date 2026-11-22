#!/usr/bin/env node
// 纯逻辑回归测试（无需启动服务、无需上游）：npm run test:unit
// 覆盖历史审计中修复的关键行为，避免再次回归。
import { ResponseBuilder } from '../src/response-builder.js';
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

console.log('');

// ---- ResponseBuilder：截断与错误语义 ----
{
  const b = new ResponseBuilder({ id: 'r1', model: 'm', createdAt: 1 });
  b.begin();
  b.handle({ type: 'text', part: { id: 't', text: 'cut' } });
  b.handle({ type: 'step_finish', part: { reason: 'length', tokens: { input: 1, output: 1 } } });
  const { response, events } = b.finish({});

  check('reason=length → status=incomplete', response.status === 'incomplete', response.status);
  check(
    'reason=length → max_output_tokens',
    response.incomplete_details?.reason === 'max_output_tokens',
    JSON.stringify(response.incomplete_details),
  );
  check('reason=length → response.incomplete 事件', events.at(-1).type === 'response.incomplete');
  check('残留在 metadata 里的工具调用计数已移除', !JSON.stringify(response.metadata || {}).includes('codearts_tool_calls'));
}

{
  const b = new ResponseBuilder({ id: 'r2', model: 'm', createdAt: 1 });
  b.begin();
  b.handle({ type: 'text', part: { id: 't', text: 'ok' } });
  b.handle({ type: 'step_finish', part: { reason: 'stop', tokens: {} } });
  const { response } = b.finish({});
  check('reason=stop → status=completed', response.status === 'completed', response.status);
  check('reason=stop → incomplete_details=null', response.incomplete_details === null);
}

{
  const b = new ResponseBuilder({ id: 'r3', model: 'm', createdAt: 1 });
  b.begin();
  b.handle({ type: 'text', part: { id: 't', text: 'partial' } });
  b.handle({ type: 'step_finish', part: { reason: 'length' } });
  const { response } = b.finish({ error: { code: 'x', message: 'boom' } });
  check('error 覆盖截断状态', response.status === 'failed', response.status);
  check('error 时不上报 incomplete_details', response.incomplete_details === null);
  check('error 会出现在响应体里', response.error?.message === 'boom');
}

// ---- ResponseBuilder：CLI 遗留工具事件不再被消费 ----
{
  const b = new ResponseBuilder({ id: 'r4', model: 'm', createdAt: 1 });
  const events = b.handle({ type: 'tool_use', part: { tool: 'x', callID: 'c1' } });
  check('tool_use 事件已忽略', events.length === 0);
  const errEvents = b.handle({ type: 'error', error: { message: 'x' } });
  check('未使用的 error 事件已移除', errEvents.length === 0);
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