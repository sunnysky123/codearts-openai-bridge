#!/usr/bin/env node
// Chat 路由集成测试（mock 上游 fetch，不访问网络、不启动外部进程）
process.env.BRIDGE_ALLOW_NO_AUTH = '1';
process.env.BRIDGE_PORT = '0';
process.env.BRIDGE_LOG_LEVEL = 'error';

const realFetch = globalThis.fetch;
const heartbeat = {
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  text: async () => '{}',
};

let lastPayload = null;

/** 上游固定返回：reasoning + 分片 tool_calls + usage */
globalThis.fetch = async (url, init) => {
  if (String(url).includes('heartbeat')) return heartbeat;
  lastPayload = JSON.parse(init.body);

  const chunks = [
    { choices: [{ delta: { reasoning_content: '想' } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"ci' } },
            ],
          },
        },
      ],
    },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"SH"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    {
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 3 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    },
  ];

  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream' },
    body: {
      getReader: () => ({
        read: async () =>
          i < chunks.length
            ? { done: false, value: Buffer.from(`data: ${JSON.stringify(chunks[i++])}\n\n`, 'utf8') }
            : { done: true },
      }),
    },
  };
};

const { config } = await import('../src/config.js');
const { server } = await import('../src/server.js');
await new Promise((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
const base = `http://127.0.0.1:${server.address().port}`;
// 项目 .env 可能配置了 BRIDGE_API_KEY，此时需要带上 token
const authHeaders = config.apiKeys.length > 0 ? { Authorization: `Bearer ${config.apiKeys[0]}` } : {};

let pass = 0;
let fail = 0;
const ok = (n, d = '') => {
  pass += 1;
  console.log(`  ✔ ${n}${d ? '  ' + d : ''}`);
};
const bad = (n, d = '') => {
  fail += 1;
  console.log(`  ✖ ${n}${d ? '  ' + d : ''}`);
};
const check = (name, cond, detail = '') => (cond ? ok(name) : bad(name, detail));

async function readSse(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        try {
          events.push(JSON.parse(raw));
        } catch {
          events.push(raw);
        }
      }
    }
  }
  return events;
}

const messages = [
  { role: 'system', content: '你是助手' },
  {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SH"}' } }],
  },
  { role: 'tool', tool_call_id: 'call_1', content: '{"temp":26}' },
  { role: 'user', content: '总结一下' },
];

const request = {
  messages,
  max_completion_tokens: 32,
  stop: ['END'],
  response_format: { type: 'json_object' },
};

console.log('');

// ---- 流式 ----
{
  const res = await realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({ ...request, stream: true }),
  });
  const events = await readSse(res);
  const chunks = events.filter((e) => typeof e === 'object' && e.object === 'chat.completion.chunk');
  const reasoning = chunks.find((c) => c.choices?.[0]?.delta?.reasoning_content);
  const toolDeltas = chunks.filter((c) => c.choices?.[0]?.delta?.tool_calls);
  const final = chunks.at(-1);

  check('流式状态 200', res.status === 200, `HTTP ${res.status}`);
  check('流式下发 reasoning_content', reasoning?.choices[0].delta.reasoning_content === '想');
  check('tool_calls 分片下发', toolDeltas.length === 2, `count=${toolDeltas.length}`);
  check(
    '首片带 id/name，参数分片完整',
    toolDeltas[0]?.choices[0].delta.tool_calls[0].id === 'call_1' &&
      toolDeltas[0]?.choices[0].delta.tool_calls[0].function.name === 'get_weather' &&
      toolDeltas[0]?.choices[0].delta.tool_calls[0].function.arguments === '{"ci' &&
      toolDeltas[1]?.choices[0].delta.tool_calls[0].function.arguments === 'ty":"SH"}',
    JSON.stringify(toolDeltas.map((c) => c.choices[0].delta.tool_calls)),
  );
  check('finish_reason=tool_calls', final?.choices[0].finish_reason === 'tool_calls', final?.choices[0].finish_reason);
  check('usage 明细回传', final?.usage?.prompt_tokens_details?.cached_tokens === 3 && final?.usage?.completion_tokens_details?.reasoning_tokens === 2, JSON.stringify(final?.usage));
  check('以 [DONE] 结束', events.includes('[DONE]'));
}

// ---- 消息与参数透传 ----
{
  check('system 消息保留', lastPayload.messages[0]?.role === 'system', JSON.stringify(lastPayload.messages[0]));
  check(
    'assistant tool_calls 结构化透传',
    lastPayload.messages[1]?.tool_calls?.[0]?.function?.name === 'get_weather',
    JSON.stringify(lastPayload.messages[1]),
  );
  check(
    'tool 消息保留 tool_call_id',
    lastPayload.messages[2]?.role === 'tool' && lastPayload.messages[2]?.tool_call_id === 'call_1',
    JSON.stringify(lastPayload.messages[2]),
  );
  check('max_completion_tokens 映射为 max_tokens', lastPayload.max_tokens === 32, String(lastPayload.max_tokens));
  check('stop 已透传', lastPayload.stop?.[0] === 'END', JSON.stringify(lastPayload.stop));
  check('response_format 已透传', lastPayload.response_format?.type === 'json_object', JSON.stringify(lastPayload.response_format));
}

// ---- 视觉透传：开关打开后图片分片到达上游 ----
{
  const prev = config.visionPassthrough;
  config.visionPassthrough = true;
  try {
    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '图里是什么' },
              { type: 'image_url', image_url: { url: 'https://x/y.png' } },
            ],
          },
        ],
        stream: true,
      }),
    });
    await readSse(res);
    const content = lastPayload?.messages?.[0]?.content;
    check(
      'image_url 分片透传到上游',
      Array.isArray(content) && content[1]?.type === 'image_url' && content[1]?.image_url?.url === 'https://x/y.png',
      JSON.stringify(content),
    );
  } finally {
    config.visionPassthrough = prev;
  }
}

// ---- 非流式 ----
{
  const res = await realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify(request),
  });
  const j = await res.json();
  const msg = j.choices?.[0]?.message;
  check('非流式状态 200', res.status === 200, `HTTP ${res.status}`);
  check('非流式 reasoning_content', msg?.reasoning_content === '想', JSON.stringify(msg));
  check('非流式 content=null（仅有工具调用）', msg?.content === null, JSON.stringify(msg?.content));
  check(
    '非流式 tool_calls 完整',
    msg?.tool_calls?.[0]?.id === 'call_1' && msg?.tool_calls?.[0]?.function?.arguments === '{"city":"SH"}',
    JSON.stringify(msg?.tool_calls),
  );
  check('非流式 finish_reason', j.choices?.[0]?.finish_reason === 'tool_calls', j.choices?.[0]?.finish_reason);
}

// ---- 参数校验 ----
{
  const res = await realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], n: 2 }),
  });
  const j = await res.json();
  check('n>1 返回 400', res.status === 400 && j.error?.param === 'n', `HTTP ${res.status}`);
}

server.close();
globalThis.fetch = realFetch;

console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);
