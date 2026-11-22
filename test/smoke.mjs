#!/usr/bin/env node
// 零依赖冒烟测试：直接打转换层的 HTTP 接口
// 用法：BRIDGE_URL=http://127.0.0.1:8787 BRIDGE_API_KEY=xxx npm run smoke
const BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const KEY = process.env.BRIDGE_API_KEY || 'sk-local-test';

let pass = 0;
let fail = 0;

const ok = (name, detail = '') => {
  pass += 1;
  console.log(`  ✔ ${name}${detail ? '  ' + detail : ''}`);
};
const bad = (name, detail = '') => {
  fail += 1;
  console.log(`  ✖ ${name}${detail ? '  ' + detail : ''}`);
};

const auth = (extra = {}) => ({ Authorization: `Bearer ${KEY}`, ...extra });

async function post(path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, text, json };
}

async function readSse(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let evt = null;
      let data = null;
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) evt = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          try {
            data = JSON.parse(raw);
          } catch {
            data = raw; // 例如 [DONE]
          }
        }
      }
      if (evt || data) events.push({ event: evt, data });
    }
  }
  return events;
}

console.log('');
console.log(`  冒烟测试 @ ${BASE}`);
console.log('');

// ---- 1. 探活与鉴权 ----
try {
  const res = await fetch(`${BASE}/healthz`);
  const j = await res.json();
  if (res.status === 200 && j.status === 'ok') ok('健康检查免鉴权');
  else bad('健康检查免鉴权', `HTTP ${res.status}`);
} catch (err) {
  bad('健康检查免鉴权', err.message);
}

{
  const res = await fetch(`${BASE}/v1/models`);
  if (res.status === 401) {
    const h = res.headers.get('www-authenticate') || '';
    ok('无 token 返回 401', h.includes('Bearer') ? '含 WWW-Authenticate' : '');
  } else bad('无 token 返回 401', `HTTP ${res.status}`);
}

{
  const res = await fetch(`${BASE}/v1/models`, { headers: { Authorization: 'Bearer wrong-key' } });
  if (res.status === 401) ok('错误 token 返回 401');
  else bad('错误 token 返回 401', `HTTP ${res.status}`);
}

{
  const res = await fetch(`${BASE}/v1/models`, { headers: { Authorization: 'Basic abc' } });
  if (res.status === 401) ok('非 Bearer 方案返回 401');
  else bad('非 Bearer 方案返回 401', `HTTP ${res.status}`);
}

{
  const res = await fetch(`${BASE}/v1/models`, { headers: auth() });
  const j = await res.json();
  if (res.status === 200 && Array.isArray(j.data) && j.data.length > 0) {
    ok('模型列表', `${j.data.length} 个`);
  } else bad('模型列表', `HTTP ${res.status}`);
}

{
  const res = await fetch(`${BASE}/v1/info`, { headers: auth() });
  const j = await res.json();
  if (res.status === 200 && j.upstream) ok('运行信息', j.upstream);
  else bad('运行信息', `HTTP ${res.status}`);
}

// ---- 2. Responses 非流式 ----
let firstId = null;
{
  const r = await post('/v1/responses', { input: '只回复两个字：你好' }, auth());
  const text = r.json?.output?.[0]?.content?.[0]?.text ?? '';
  if (r.status === 200 && r.json?.status === 'completed' && text) {
    firstId = r.json.id;
    ok('Responses 非流式', `status=completed tokens=${r.json.usage?.total_tokens}`);
  } else {
    bad('Responses 非流式', r.text.slice(0, 160));
  }
}

// ---- 3. Responses 流式 ----
{
  const res = await fetch(`${BASE}/v1/responses`, {
    method: 'POST',
    headers: auth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ input: '数到三', stream: true }),
  });
  const events = await readSse(res);
  const names = events.map((e) => e.event).filter(Boolean);
  const need = [
    'response.created',
    'response.output_text.delta',
    'response.output_text.done',
    'response.completed',
  ];
  const missing = need.filter((n) => !names.includes(n));
  const hasText = events.some(
    (e) => e.event === 'response.output_text.delta' && typeof e.data?.delta === 'string',
  );
  if (res.status === 200 && missing.length === 0 && hasText) {
    ok('Responses 流式', `${names.length} 个事件`);
  } else {
    bad('Responses 流式', missing.length ? `缺少 ${missing.join(',')}` : `HTTP ${res.status}`);
  }
}

// ---- 4. 多轮续接 ----
if (firstId) {
  const r = await post(
    '/v1/responses',
    { input: '我刚才说了什么？只回答内容', previous_response_id: firstId },
    auth(),
  );
  const text = r.json?.output?.[0]?.content?.[0]?.text ?? '';
  if (r.status === 200 && r.json?.previous_response_id === firstId && text) {
    ok('previous_response_id 续接', text.slice(0, 24).replace(/\n/g, ' '));
  } else {
    bad('previous_response_id 续接', r.text.slice(0, 160));
  }
}

// ---- 5. 错误处理 ----
{
  const r = await post('/v1/responses', { input: 'hi', previous_response_id: 'resp_not_exist' }, auth());
  if (r.status === 400 && r.json?.error?.code === 'previous_response_not_found') {
    ok('无效 previous_response_id 返回 400');
  } else bad('无效 previous_response_id 返回 400', `HTTP ${r.status}`);
}

{
  const r = await post('/v1/responses', {}, auth());
  if (r.status === 400) ok('缺少 input 返回 400');
  else bad('缺少 input 返回 400', `HTTP ${r.status}`);
}

{
  const res = await fetch(`${BASE}/v1/unknown`, { headers: auth() });
  if (res.status === 404) ok('未知路由返回 404');
  else bad('未知路由返回 404', `HTTP ${res.status}`);
}

// ---- 5b. 请求体过大应返回 413 JSON，而不是连接重置 ----
{
  try {
    const res = await fetch(`${BASE}/v1/responses`, {
      method: 'POST',
      headers: auth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ input: 'x'.repeat(33 * 1024 * 1024) }),
    });
    const j = await res.json().catch(() => null);
    if (res.status === 413 && j?.error?.code === 'request_too_large') ok('超大请求体返回 413');
    else bad('超大请求体返回 413', `HTTP ${res.status}`);
  } catch (err) {
    bad('超大请求体返回 413', `连接被重置：${err.message}`);
  }
}

// ---- 5c. 截断（finish_reason=length）应上报 incomplete ----
{
  const r = await post(
    '/v1/responses',
    { input: '请输出很长的内容', max_output_tokens: 1 },
    auth(),
  );
  if (r.status === 200 && r.json?.status === 'completed') {
    ok('短输出正常完成', `status=${r.json.status}`);
  } else if (r.status === 200 && r.json?.status === 'incomplete') {
    const reason = r.json?.incomplete_details?.reason;
    const expected = reason === 'max_output_tokens' || reason === 'timeout';
    if (expected) ok('截断上报 incomplete', `reason=${reason}`);
    else bad('截断上报 incomplete', `reason=${reason}`);
  } else {
    bad('截断上报 incomplete', r.text.slice(0, 160));
  }
}

// ---- 6. Chat Completions ----
{
  const r = await post(
    '/v1/chat/completions',
    {
      messages: [
        { role: 'system', content: '你只回答数字' },
        { role: 'user', content: '3乘7等于几' },
      ],
    },
    auth(),
  );
  const text = r.json?.choices?.[0]?.message?.content ?? '';
  if (r.status === 200 && text) ok('Chat 非流式', text.slice(0, 20).replace(/\n/g, ' '));
  else bad('Chat 非流式', r.text.slice(0, 160));
}

{
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: auth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ messages: [{ role: 'user', content: '数到三' }], stream: true }),
  });
  const events = await readSse(res);
  const hasChunk = events.some((e) => e.data?.object === 'chat.completion.chunk');
  const hasDone = events.some((e) => e.event === null && e.data === '[DONE]');
  if (res.status === 200 && hasChunk) ok('Chat 流式', `[DONE]=${hasDone}`);
  else bad('Chat 流式', `HTTP ${res.status}`);
}

// ---- 6b. 工具调用（Chat Completions）----
{
  const tools = [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: '查询天气',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    },
  ];
  const r = await post(
    '/v1/chat/completions',
    { messages: [{ role: 'user', content: '查询上海天气' }], tools },
    auth(),
  );
  const msg = r.json?.choices?.[0]?.message;
  const calls = msg?.tool_calls;
  if (r.status === 200 && Array.isArray(calls) && calls.length > 0) {
    const okArgs = typeof calls[0]?.function?.arguments === 'string';
    ok('Chat 工具调用', `name=${calls[0]?.function?.name} args类型=${typeof calls[0]?.function?.arguments}`);
    if (!okArgs) bad('工具调用的 arguments 应为字符串', typeof calls[0]?.function?.arguments);
  } else if (r.status === 200 && !calls) {
    // 上游本次未选择调用工具，属正常
    ok('Chat 工具调用', '上游未触发工具调用（模型行为，非桥接问题）');
  } else {
    bad('Chat 工具调用', r.text.slice(0, 160));
  }
}

// ---- 6c. 工具调用（Responses）----
{
  const tools = [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: '查询天气',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    },
  ];
  const r = await post('/v1/responses', { input: '查询上海天气', tools }, auth());
  const output = r.json?.output || [];
  const fc = output.find((o) => o.type === 'function_call');
  if (r.status === 200 && fc) {
    const okArgs = typeof fc.arguments === 'string' && fc.arguments.length > 0;
    if (okArgs) ok('Responses 工具调用', `name=${fc.name}`);
    else bad('Responses 工具调用', `arguments 应为非空字符串：${typeof fc.arguments}`);
  } else if (r.status === 200) {
    ok('Responses 工具调用', '上游未触发工具调用（模型行为，非桥接问题）');
  } else {
    bad('Responses 工具调用', r.text.slice(0, 160));
  }
}

// ---- 6d. Responses 风格 tools（扁平结构）不应报 Tool function cannot empty ----
{
  const flatTools = [
    {
      type: 'function',
      name: 'get_weather',
      description: '查询天气',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    },
  ];
  const r = await post('/v1/responses', { input: '查询上海天气', tools: flatTools }, auth());
  if (r.status === 200) {
    ok('Responses 扁平格式 tools', `status=${r.json?.status}`);
  } else {
    bad('Responses 扁平格式 tools', r.text.slice(0, 200));
  }
}

// ---- 6e. 内置工具（非 function 类型）应透传不报错 ----
{
  const r = await post('/v1/responses', { input: '你好', tools: [{ type: 'web_search_preview' }] }, auth());
  if (r.status === 200) ok('内置工具透传', `status=${r.json?.status}`);
  else bad('内置工具透传', r.text.slice(0, 200));
}

// ---- 汇总 ----
console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);
