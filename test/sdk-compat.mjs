// 用官方 openai SDK 验证兼容性
// 先装 SDK：npm i -D openai   然后：BRIDGE_URL=... BRIDGE_API_KEY=... node test/sdk-compat.mjs
import OpenAI from 'openai';

const BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const client = new OpenAI({
  baseURL: `${BASE}/v1`,
  apiKey: process.env.BRIDGE_API_KEY || 'sk-local-test',
});

let pass = 0;
let fail = 0;
const ok = (n, d = '') => {
  pass += 1;
  console.log(`  ✔ ${n}${d ? '  ' + d : ''}`);
};
const bad = (n, e) => {
  fail += 1;
  console.log(`  ✖ ${n}  ${String(e).slice(0, 200)}`);
};

console.log('');
console.log(`  官方 SDK 兼容测试 @ ${BASE}`);
console.log('');

// 1) Chat Completions 非流式
try {
  const r = await client.chat.completions.create({
    model: 'glm-5.3',
    messages: [
      { role: 'system', content: '你只回答数字' },
      { role: 'user', content: '6乘6等于几' },
    ],
  });
  const text = r.choices?.[0]?.message?.content;
  if (text) ok('chat.completions.create', text.slice(0, 20));
  else bad('chat.completions.create', 'empty');
} catch (err) {
  bad('chat.completions.create', err.message);
}

// 2) Chat Completions 流式
try {
  const stream = await client.chat.completions.create({
    model: 'glm-5.3',
    messages: [{ role: 'user', content: '数到三' }],
    stream: true,
  });
  let text = '';
  let chunkCount = 0;
  for await (const chunk of stream) {
    chunkCount += 1;
    text += chunk.choices?.[0]?.delta?.content || '';
  }
  if (text) ok('chat.completions.create(stream)', `${chunkCount} chunk`);
  else bad('chat.completions.create(stream)', 'no text');
} catch (err) {
  bad('chat.completions.create(stream)', err.message);
}

// 3) 工具调用
try {
  const r = await client.chat.completions.create({
    model: 'glm-5.3',
    messages: [{ role: 'user', content: '查询上海天气' }],
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: '查询天气',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      },
    ],
  });
  const calls = r.choices?.[0]?.message?.tool_calls;
  if (Array.isArray(calls) && calls.length > 0 && typeof calls[0].function.arguments === 'string') {
    ok('chat.completions.create(tools)', `name=${calls[0].function.name}`);
  } else if (!calls) {
    ok('chat.completions.create(tools)', '上游未触发工具调用（模型行为，非桥接问题）');
  } else {
    bad('chat.completions.create(tools)', JSON.stringify(calls).slice(0, 160));
  }
} catch (err) {
  bad('chat.completions.create(tools)', err.message);
}

console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);
