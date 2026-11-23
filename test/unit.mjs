#!/usr/bin/env node
// 纯逻辑回归测试（无需启动服务、无需上游）：npm run test:unit
// 覆盖历史审计中修复的关键行为，避免再次回归。
import { ChatAccumulator } from '../src/chat-builder.js';
import { normalizeChatMessages } from '../src/messages.js';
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

// ---- ChatAccumulator：正文与推理增量 ----
{
  const a = make();
  const d1 = a.handle({ type: 'text', part: { id: 't', text: '你' } });
  const d2 = a.handle({ type: 'text', part: { id: 't', text: '你好' } });
  const d3 = a.handle({ type: 'text', part: { id: 't', text: '你好' } });
  check('累计快照差分出增量', d1.content === '你' && d2.content === '好' && d3.content === '', JSON.stringify([d1, d2, d3]));
  check('全文拼接正确', a.text === '你好', a.text);
}

{
  const a = make();
  const r1 = a.handle({ type: 'reasoning', part: { text: '想' } });
  const r2 = a.handle({ type: 'reasoning', part: { text: '想一下' } });
  check('推理内容差分出增量', r1.reasoning === '想' && r2.reasoning === '一下', JSON.stringify([r1, r2]));
  check('推理内容全文保留', a.reasoning === '想一下', a.reasoning);
  check('正文与推理互不干扰', a.text === '', a.text);
}

{
  const a = make();
  a.handle({ type: 'text', part: { id: 't', text: 'AB' } });
  const d = a.handle({ type: 'text', part: { id: 't', text: 'CD' } });
  check('改写内容整体补发', d.content === 'CD' && a.text === 'ABCD', `${d.content}|${a.text}`);
}

// ---- ChatAccumulator：finish_reason 与用量明细 ----
{
  const a = make();
  a.handle({ type: 'text', part: { id: 't', text: 'cut' } });
  a.handle({
    type: 'step_finish',
    part: {
      reason: 'length',
      tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
    },
  });
  check('finish_reason 原样保留', a.finishReason === 'length', a.finishReason);
  check('prompt_tokens 含缓存读写', a.usage.prompt_tokens === 14, String(a.usage.prompt_tokens));
  check('completion_tokens 含 reasoning', a.usage.completion_tokens === 7, String(a.usage.completion_tokens));
  check('total_tokens 等于两项之和', a.usage.total_tokens === 21, String(a.usage.total_tokens));
  check('cached_tokens 明细', a.usage.prompt_tokens_details.cached_tokens === 3, String(a.usage.prompt_tokens_details.cached_tokens));
  check(
    'reasoning_tokens 明细',
    a.usage.completion_tokens_details.reasoning_tokens === 2,
    String(a.usage.completion_tokens_details.reasoning_tokens),
  );
}

{
  const a = make();
  a.handle({ type: 'step_finish', part: { reason: 'content_filter', tokens: {} } });
  check('content_filter 不被改写成 stop', a.finishReason === 'content_filter', a.finishReason);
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

// ---- messages：工具调用与结果保持结构化 ----
{
  const out = normalizeChatMessages([
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '42' },
  ]);
  check('assistant tool_calls 保持结构化', out[0]?.tool_calls?.[0]?.id === 'call_1', JSON.stringify(out[0]));
  check('assistant 无文本时 content=null', out[0]?.content === null, JSON.stringify(out[0]?.content));
  check('tool 消息保持 role=tool', out[1]?.role === 'tool', out[1]?.role);
  check('tool 消息保留 tool_call_id', out[1]?.tool_call_id === 'call_1', out[1]?.tool_call_id);
  check('tool 消息保留内容', out[1]?.content === '42', out[1]?.content);
}

{
  const out = normalizeChatMessages([
    { role: 'assistant', content: '稍等', tool_calls: [{ id: 'c', function: { name: 'f', arguments: { a: 1 } } }] },
  ]);
  check('对象形式 arguments 转成 JSON 字符串', out[0]?.tool_calls?.[0]?.function?.arguments === '{"a":1}', JSON.stringify(out[0]));
  check('缺省 tool_call id 自动补齐', typeof out[0]?.tool_calls?.[0]?.id === 'string');
}

// ---- messages：图片占位与文本拼接 ----
{
  const out = normalizeChatMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'https://x/y.png' } },
      ],
    },
  ]);
  check('image_url 降级为占位符', out[0]?.content === '看图[image omitted: https://x/y.png]', out[0]?.content);
}

{
  const out = normalizeChatMessages([
    { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
    { role: 'user', content: [{ type: 'input_image', image_url: 'https://x/z.png' }] },
  ]);
  check('多文本分片直接拼接', out[0]?.content === 'ab', out[0]?.content);
  check('input_image 同样有占位符', out[1]?.content === '[image omitted: https://x/z.png]', out[1]?.content);
}

// ---- messages：完全信任客户端，不裁剪、不丢消息 ----
{
  const raw = [
    { role: 'system', content: 's' },
    ...Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: `u${i}` })),
  ];
  const out = normalizeChatMessages(raw);
  check('不再裁剪历史', out.length === raw.length, `len=${out.length}`);
  const interleaved = normalizeChatMessages([
    { role: 'system', content: 's1' },
    { role: 'user', content: 'u1' },
    { role: 'system', content: 's2' },
  ]);
  check('不重排 system 消息', interleaved.map((m) => m.content).join(',') === 's1,u1,s2', JSON.stringify(interleaved));
}

{
  const out = normalizeChatMessages([{ role: 'user', content: '' }, null, { role: 'user', content: 'x' }]);
  check('空内容消息不再静默丢弃', out.length === 2 && out[0].content === '', JSON.stringify(out));
  check('非对象消息被跳过', out.length === 2);
}

{
  const out = normalizeChatMessages([
    { role: 'assistant', content: '' },
    { role: 'user', name: 'alice', content: 'hi' },
  ]);
  check('空 assistant 消息被跳过', out.length === 1, JSON.stringify(out));
  check('消息 name 字段保留', out[0]?.name === 'alice', out[0]?.name);
}

{
  const out = normalizeChatMessages([{ role: 'function', name: 'f', content: '42' }]);
  check('旧版 function 消息转成文本', out[0]?.role === 'user' && out[0].content.includes('name="f"'), JSON.stringify(out));
}

// ---- messages：非法输入返回 400 ----
{
  let err = null;
  try {
    normalizeChatMessages([{ role: 'robot', content: 'x' }]);
  } catch (e) {
    err = e;
  }
  check('未知 role 抛 400', err?.statusCode === 400 && err?.param === 'messages[0].role', err?.message);

  let err2 = null;
  try {
    normalizeChatMessages([{ role: 'tool', content: '42' }]);
  } catch (e) {
    err2 = e;
  }
  check('tool 消息缺 tool_call_id 抛 400', err2?.statusCode === 400, err2?.message);

  let err3 = null;
  try {
    normalizeChatMessages([{ role: 'assistant', tool_calls: [{ id: 'c', function: {} }] }]);
  } catch (e) {
    err3 = e;
  }
  check('tool_calls 缺 function.name 抛 400', err3?.statusCode === 400, err3?.message);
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
