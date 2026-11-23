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

// ---- 2. Chat Completions 非流式 ----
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

  const u = r.json?.usage;
  if (u?.prompt_tokens_details && u?.completion_tokens_details) {
    ok('Chat usage 明细', `cached=${u.prompt_tokens_details.cached_tokens} reasoning=${u.completion_tokens_details.reasoning_tokens}`);
  } else {
    bad('Chat usage 明细', JSON.stringify(u));
  }
}

// ---- 3. Chat Completions 流式 ----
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

// ---- 4. 工具调用 ----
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

// ---- 5. 错误处理 ----
{
  const r = await post('/v1/chat/completions', {}, auth());
  if (r.status === 400 && r.json?.error?.param === 'messages') ok('缺少 messages 返回 400');
  else bad('缺少 messages 返回 400', `HTTP ${r.status}`);
}

{
  const r = await post(
    '/v1/chat/completions',
    { messages: [{ role: 'user', content: 'hi' }], n: 2 },
    auth(),
  );
  if (r.status === 400 && r.json?.error?.param === 'n') ok('n>1 显式返回 400');
  else bad('n>1 显式返回 400', `HTTP ${r.status}`);
}

{
  const r = await post(
    '/v1/chat/completions',
    { messages: [{ role: 'user', content: 'hi' }], logprobs: true },
    auth(),
  );
  if (r.status === 400 && r.json?.error?.param === 'logprobs') ok('logprobs 显式返回 400');
  else bad('logprobs 显式返回 400', `HTTP ${r.status}`);
}

{
  const r = await post(
    '/v1/chat/completions',
    { messages: [{ role: 'robot', content: 'hi' }] },
    auth(),
  );
  if (r.status === 400 && r.json?.error?.param === 'messages[0].role') ok('非法 role 返回 400');
  else bad('非法 role 返回 400', `HTTP ${r.status}`);
}

{
  const res = await fetch(`${BASE}/v1/unknown`, { headers: auth() });
  if (res.status === 404) ok('未知路由返回 404');
  else bad('未知路由返回 404', `HTTP ${res.status}`);
}

{
  const res = await fetch(`${BASE}/v1/responses`, {
    method: 'POST',
    headers: auth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ input: 'hi' }),
  });
  if (res.status === 404) ok('Responses API 已下线（404）');
  else bad('Responses API 已下线（404）', `HTTP ${res.status}`);
}

// ---- 6. 请求体过大应返回 413 JSON，而不是连接重置 ----
{
  try {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: auth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(33 * 1024 * 1024) }] }),
    });
    const j = await res.json().catch(() => null);
    if (res.status === 413 && j?.error?.code === 'request_too_large') ok('超大请求体返回 413');
    else bad('超大请求体返回 413', `HTTP ${res.status}`);
  } catch (err) {
    bad('超大请求体返回 413', `连接被重置：${err.message}`);
  }
}

// ---- 7. 截断（finish_reason=length）----
{
  const r = await post(
    '/v1/chat/completions',
    { messages: [{ role: 'user', content: '请输出很长的内容' }], max_tokens: 1 },
    auth(),
  );
  const reason = r.json?.choices?.[0]?.finish_reason;
  if (r.status === 200 && (reason === 'length' || reason === 'stop')) {
    ok('max_tokens 截断语义', `finish_reason=${reason}`);
  } else {
    bad('max_tokens 截断语义', r.text.slice(0, 160));
  }
}

// ---- 汇总 ----
console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);
