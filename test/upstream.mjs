#!/usr/bin/env node
// 上游协议回归测试（mock fetch，不访问网络）：npm run test:upstream
import { runUpstream, normalizeTools, normalizeToolChoice } from '../src/upstream.js';

const realFetch = globalThis.fetch;
const keep = setInterval(() => {}, 1000);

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

const heartbeat = {
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  text: async () => '{}',
};

/** 构造一个返回固定 SSE 分片的上游 */
function mockSse(chunks, contentType = 'text/event-stream') {
  globalThis.fetch = async (url) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    let i = 0;
    return {
      ok: true,
      status: 200,
      headers: { get: () => contentType },
      body: {
        getReader: () => ({
          read: async () =>
            i < chunks.length ? { done: false, value: Buffer.from(chunks[i++], 'utf8') } : { done: true },
        }),
      },
    };
  };
}

const call = (extra = {}) =>
  runUpstream({ messages: [{ role: 'user', content: 'x' }], model: 'speed', timeoutMs: 5000, ...extra }, extra.handlers || {});

console.log('');

// ---- SSE 解析 ----
{
  mockSse(['data: {"choices":[{"delta":{"content":"AB"}}]}\ndata: {"choices":[{"delta":{"content":"CD"}}]}']);
  const r = await call();
  check('末尾无换行的最后一段不被丢弃', r.textLength === 4, `textLength=${r.textLength}`);
}

{
  mockSse([
    'data: {"choices":[{"delta":{"content":"AB"}}]}\n\ndata: {"choices":[{"delta":{"content":"CD"}}]}\n\n',
  ]);
  const r = await call();
  check('标准 SSE（带空行）正常解析', r.textLength === 4, `textLength=${r.textLength}`);
}

{
  mockSse([': keep-alive\n\ndata: {"choices":[{"delta":{"content":"X"}}]}\n\n']);
  const r = await call();
  check('注释行被忽略', r.textLength === 1, `textLength=${r.textLength}`);
}

{
  mockSse(['data: not-json\n\ndata: {"choices":[{"delta":{"content":"X"}}]}\n\n']);
  const r = await call();
  check('坏 JSON 行不会中断流', r.structured && r.textLength === 1, `structured=${r.structured}`);
}

{
  mockSse(['data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n']);
  const r = await call();
  check('finish_reason=length 透传', r.finishReason === 'length', r.finishReason);
}

// ---- 响应类型校验 ----
{
  mockSse(['hello'], 'text/plain');
  const r = await call();
  check('text/plain 判为失败', r.structured === false, `structured=${r.structured}`);
  check('text/plain 有可读错误', /非预期/.test(r.stderr), r.stderr.slice(0, 40));
}

{
  globalThis.fetch = async (url) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => '{"error_code":"TM.000010051","error_msg":"no permission"}',
    };
  };
  const r = await call();
  check('200+JSON 业务错误被识别', r.structured === false && r.stderr.includes('TM.000010051'), r.stderr);
}

{
  globalThis.fetch = async (url) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    return {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      headers: { get: () => 'application/json' },
      text: async () => '{"error_code":"APIG.0613","error_msg":"IAM service is currently unavailable"}',
    };
  };
  const r = await call();
  check('非 2xx 业务错误被识别', r.structured === false && r.upstreamStatus === 503, r.stderr.slice(0, 50));
  check('APIG.0613 有中文提示', /AK\/SK/.test(r.stderr), r.stderr.slice(0, 40));
}

// ---- 超时 ----
{
  const events = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    const signal = init.signal;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader: () => ({
          read: () =>
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
            ),
        }),
      },
    };
  };
  const r = await runUpstream(
    { messages: [{ role: 'user', content: 'x' }], model: 'speed', timeoutMs: 200 },
    { onEvent: (e) => events.push(e.part?.reason ? `${e.type}:${e.part.reason}` : e.type) },
  );
  check('超时标记 killedBy=timeout', r.killedBy === 'timeout', r.killedBy);
  check('超时标记 aborted', r.aborted === true);
  check('超时按 truncation 处理', r.structured === true, `structured=${r.structured}`);
  check('超时下发 step_finish:length', events.includes('step_finish:length'), JSON.stringify(events));
}

// ---- 工具调用 ----
{
  const chunks = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"ci' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"SH"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { usage: { prompt_tokens: 5, completion_tokens: 3 } },
  ];
  mockSse(chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n'));
  const events = [];
  const r = await runUpstream(
    { messages: [{ role: 'user', content: 'x' }], model: 'speed', timeoutMs: 5000, tools: [{ type: 'function', function: { name: 'get_weather' } }] },
    { onEvent: (e) => events.push(e) },
  );
  const call = events.find((e) => e.type === 'tool_call');
  check('分片 tool_calls 被累积成一条', events.filter((e) => e.type === 'tool_call').length === 1);
  check('tool_call 名称正确', call?.part?.tool === 'get_weather', call?.part?.tool);
  check('tool_call 参数已拼接完整', call?.part?.arguments === '{"city":"SH"}', call?.part?.arguments);
  check('arguments 保持字符串类型', typeof call?.part?.arguments === 'string');
  check('tool_call 先于 step_finish 下发', events.findIndex((e) => e.type === 'tool_call') < events.findIndex((e) => e.type === 'step_finish'));
  check('finish_reason=tool_calls 透传', r.finishReason === 'tool_calls', r.finishReason);

  const deltas = events.filter((e) => e.type === 'tool_call_delta');
  check('流式 tool_call_delta 逐片下发', deltas.length === 2, `count=${deltas.length}`);
  check(
    'tool_call_delta 保留 index/id/参数分片',
    deltas[0]?.part?.index === 0 &&
      deltas[0]?.part?.id === 'call_1' &&
      deltas[0]?.part?.name === 'get_weather' &&
      deltas[0]?.part?.arguments === '{"ci' &&
      deltas[1]?.part?.arguments === 'ty":"SH"}',
    JSON.stringify(deltas.map((d) => d.part)),
  );
}

// ---- reasoning_content 透传 ----
{
  mockSse([
    'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"一下"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n',
  ]);
  const events = [];
  await runUpstream(
    { messages: [{ role: 'user', content: 'x' }], model: 'speed', timeoutMs: 5000 },
    { onEvent: (e) => events.push(e) },
  );
  const reasoning = events.filter((e) => e.type === 'reasoning').map((e) => e.part.text);
  check('reasoning_content 逐片下发', reasoning.length === 2 && reasoning[1] === '想一下', JSON.stringify(reasoning));
}

// ---- finish_reason 不被改写 ----
{
  mockSse(['data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n']);
  const r = await call();
  check('finish_reason=content_filter 透传', r.finishReason === 'content_filter', r.finishReason);
}

{
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    const payload = JSON.parse(init.body);
    globalThis.__lastPayload = payload;
    let i = 0;
    const sse = ['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'];
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: { getReader: () => ({ read: async () => (i < sse.length ? { done: false, value: Buffer.from(sse[i++], 'utf8') } : { done: true }) }) },
    };
  };
  const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }];
  await runUpstream({ messages: [{ role: 'user', content: 'x' }], model: 'speed', timeoutMs: 5000, tools, toolChoice: 'auto', parallelToolCalls: false }, {});
  const p = globalThis.__lastPayload;
  check('tools 已透传上游', Array.isArray(p.tools) && p.tools.length === 1);
  check('tool_choice 已透传', p.tool_choice === 'auto', p.tool_choice);
  check('parallel_tool_calls 已透传', p.parallel_tool_calls === false);
  delete globalThis.__lastPayload;
}

{
  // 无 tools 时不应发送 tool_choice，避免上游报错
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    globalThis.__lastPayload2 = JSON.parse(init.body);
    let i = 0;
    const sse = ['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'];
    return { ok: true, status: 200, headers: { get: () => 'text/event-stream' },
      body: { getReader: () => ({ read: async () => (i < sse.length ? { done: false, value: Buffer.from(sse[i++], 'utf8') } : { done: true }) }) } };
  };
  await runUpstream({ messages: [{ role: 'user', content: 'x' }], model: 'speed', timeoutMs: 5000, toolChoice: 'auto' }, {});
  const p = globalThis.__lastPayload2;
  check('无 tools 时不发送 tool_choice', !('tool_choice' in p));
  check('无 tools 时不发送 tools', !('tools' in p));
  delete globalThis.__lastPayload2;
}

// ---- 生成参数透传 ----
{
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    globalThis.__paramsPayload = JSON.parse(init.body);
    let i = 0;
    const sse = ['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'];
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader: () => ({
          read: async () => (i < sse.length ? { done: false, value: Buffer.from(sse[i++], 'utf8') } : { done: true }),
        }),
      },
    };
  };
  await runUpstream(
    {
      messages: [{ role: 'user', content: 'x' }],
      model: 'speed',
      timeoutMs: 5000,
      maxTokens: 64,
      stop: ['END'],
      presencePenalty: 0.5,
      frequencyPenalty: 0.2,
      seed: 7,
      logitBias: { 123: -5 },
      user: 'u1',
      responseFormat: { type: 'json_object' },
    },
    {},
  );
  const p = globalThis.__paramsPayload;
  check('max_tokens 已透传', p.max_tokens === 64, String(p.max_tokens));
  check('stop 已透传', Array.isArray(p.stop) && p.stop[0] === 'END', JSON.stringify(p.stop));
  check('presence_penalty 已透传', p.presence_penalty === 0.5);
  check('frequency_penalty 已透传', p.frequency_penalty === 0.2);
  check('seed 已透传', p.seed === 7);
  check('logit_bias 已透传', p.logit_bias?.['123'] === -5, JSON.stringify(p.logit_bias));
  check('user 已透传', p.user === 'u1');
  check('response_format 已透传', p.response_format?.type === 'json_object', JSON.stringify(p.response_format));
  delete globalThis.__paramsPayload;
}

// ---- tools 格式归一化（Responses 扁平 vs Chat 嵌套）----
{
  const flat = [{ type: 'function', name: 'f', description: 'd', parameters: { type: 'object' } }];
  const nested = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }];

  const n1 = normalizeTools(flat);
  check('Responses 扁平 tools 转成嵌套', n1[0]?.function?.name === 'f' && n1[0]?.name === undefined, JSON.stringify(n1));
  check('扁平 tools 保留 description', n1[0]?.function?.description === 'd');
  check('扁平 tools 保留 parameters', n1[0]?.function?.parameters?.type === 'object');

  const n2 = normalizeTools(nested);
  check('Chat 嵌套 tools 保持不变', n2[0]?.function?.name === 'f', JSON.stringify(n2));

  check('内置工具原样透传', normalizeTools([{ type: 'web_search_preview' }])[0]?.type === 'web_search_preview');
  check('缺少 name 的工具被丢弃', normalizeTools([{ type: 'function', description: 'x' }]).length === 0);
  check('空 function 被丢弃', normalizeTools([{ type: 'function', function: {} }]).length === 0);
  check('缺省 parameters 补空 schema', normalizeTools([{ type: 'function', name: 'f' }])[0]?.function?.parameters?.type === 'object');
  check('strict 字段被保留', normalizeTools([{ type: 'function', name: 'f', strict: true }])[0]?.function?.strict === true);
  check('null/脏数据被安全跳过', normalizeTools([null, 'x', 42, { type: 'function', name: 'ok' }]).length === 1);

  check('tool_choice {name} 转嵌套', normalizeToolChoice({ type: 'function', name: 'f' })?.function?.name === 'f');
  check('tool_choice 字符串原样', normalizeToolChoice('auto') === 'auto');
  check('tool_choice null 原样', normalizeToolChoice(null) === null);
}

// ---- 上游收到的 tools 一定是嵌套格式（回归 Tool function cannot empty）----
{
  const received = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('heartbeat')) return heartbeat;
    const p = JSON.parse(init.body);
    received.push(p);
    // 复刻上游校验：function 为空即报错
    if (p.tools?.some((t) => t.type === 'function' && (!t.function || !t.function.name))) {
      return {
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ error_code: 'InferHub.001001015.400', error_msg: 'Tool function cannot empty' }),
      };
    }
    let i = 0;
    const sse = ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'];
    return { ok: true, status: 200, headers: { get: () => 'text/event-stream' },
      body: { getReader: () => ({ read: async () => (i < sse.length ? { done: false, value: Buffer.from(sse[i++], 'utf8') } : { done: true }) }) } };
  };

  const flat = [{ type: 'function', name: 'get_weather', description: 'w', parameters: { type: 'object' } }];
  const r = await runUpstream({ messages: [{ role: 'user', content: 'x' }], model: 'speed', timeoutMs: 5000, tools: flat }, {});
  check('Responses 风格 tools 不再触发 400', r.structured === true, r.stderr?.slice(0, 60));
  check('上游收到的是嵌套格式', Boolean(received.at(-1)?.tools?.[0]?.function?.name), JSON.stringify(received.at(-1)?.tools));
}

clearInterval(keep);
globalThis.fetch = realFetch;

console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);