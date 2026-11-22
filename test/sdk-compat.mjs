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

// 1) Responses 非流式
let firstId = null;
try {
  const r = await client.responses.create({ model: 'glm-5.3', input: '只回复两个字：你好' });
  if (r.status === 'completed' && r.output_text) {
    firstId = r.id;
    ok('responses.create', `tokens=${r.usage?.total_tokens} text=${r.output_text.slice(0, 20)}`);
  } else bad('responses.create', JSON.stringify(r).slice(0, 200));
} catch (err) {
  bad('responses.create', err.message);
}

// 2) Responses 流式
try {
  const stream = await client.responses.create({
    model: 'glm-5.3',
    input: '数到三',
    stream: true,
  });
  const seen = new Set();
  let text = '';
  let final = null;
  for await (const event of stream) {
    seen.add(event.type);
    if (event.type === 'response.output_text.delta') text += event.delta;
    if (event.type === 'response.completed') final = event.response;
  }
  const need = ['response.created', 'response.output_text.delta', 'response.completed'];
  const missing = need.filter((n) => !seen.has(n));
  if (missing.length === 0 && text && final?.status === 'completed') {
    ok('responses.create(stream)', `${seen.size} 种事件 text=${text.slice(0, 16).replace(/\n/g, '|')}`);
  } else bad('responses.create(stream)', missing.join(',') || 'no text');
} catch (err) {
  bad('responses.create(stream)', err.message);
}

// 3) previous_response_id 多轮
try {
  const r1 = await client.responses.create({
    model: 'glm-5.3',
    input: '请记住数字 4321，只回复：好的',
  });
  const r2 = await client.responses.create({
    model: 'glm-5.3',
    input: '我刚才让你记的数字是多少？只回答数字',
    previous_response_id: r1.id,
  });
  if (r2.output_text) ok('previous_response_id 续接', r2.output_text.slice(0, 24).replace(/\n/g, ' '));
  else bad('previous_response_id 续接', 'empty');
} catch (err) {
  bad('previous_response_id 续接', err.message);
}

// 4) Chat Completions 非流式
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

// 5) Chat Completions 流式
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

console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);
