#!/usr/bin/env node
// 纯逻辑回归测试（无需启动服务、无需上游）：npm run test:unit
// 覆盖历史审计中修复的关键行为，避免再次回归。
import { ChatAccumulator } from '../src/chat-builder.js';
import { normalizeChatMessages } from '../src/messages.js';
import { authenticate } from '../src/auth.js';
import { resolveModel, modelIds, config } from '../src/config.js';
import { checkin, isDailyCheckinCampaign } from '../src/checkin.js';

const realFetch = globalThis.fetch;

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

// ---- messages：图片占位与文本拼接（强制关闭视觉透传，避免受 .env 影响）----
{
  const prev = config.visionPassthrough;
  config.visionPassthrough = false;
  try {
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
  } finally {
    config.visionPassthrough = prev;
  }
}

{
  const prev = config.visionPassthrough;
  config.visionPassthrough = false;
  try {
    const out = normalizeChatMessages([
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
      { role: 'user', content: [{ type: 'input_image', image_url: 'https://x/z.png' }] },
    ]);
    check('多文本分片直接拼接', out[0]?.content === 'ab', out[0]?.content);
    check('input_image 同样有占位符', out[1]?.content === '[image omitted: https://x/z.png]', out[1]?.content);
  } finally {
    config.visionPassthrough = prev;
  }
}

// ---- messages：BRIDGE_VISION_PASSTHROUGH 打开后保留图片分片 ----
{
  const prev = config.visionPassthrough;
  config.visionPassthrough = true;
  try {
    const out = normalizeChatMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: '这张图是什么' },
          { type: 'image_url', image_url: { url: 'https://x/y.png', detail: 'high' } },
        ],
      },
      { role: 'user', content: [{ type: 'input_image', image_url: 'https://x/z.png' }] },
      { role: 'user', content: [{ type: 'text', text: '纯文本分片' }] },
    ]);
    const parts = out[0]?.content;
    check('image_url 分片原样保留', Array.isArray(parts) && parts[1]?.type === 'image_url', JSON.stringify(parts));
    check('image_url 的 url/detail 保留', parts?.[1]?.image_url?.url === 'https://x/y.png' && parts?.[1]?.image_url?.detail === 'high', JSON.stringify(parts?.[1]));
    check('input_image 转成 image_url 结构', out[1]?.content?.[0]?.type === 'image_url' && out[1].content[0].image_url.url === 'https://x/z.png', JSON.stringify(out[1]));
    check('无图片的分片仍收敛为文本', out[2]?.content === '纯文本分片', JSON.stringify(out[2]));
  } finally {
    config.visionPassthrough = prev;
  }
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

// ---- checkin：每日签到领取 ----
{
  const calls = [];
  const jsonRes = (data) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ code: 0, message: 'ok', data }),
  });
  const campaigns = [
    { campaignId: 34, title: '每日签到领100积分', status: 'ELIGIBLE', claimable: true, benefitUnit: 'CREDIT', benefitAmount: 100, pendingTotalAmount: 100, extra: { startTime: '2026-01-01T00:00:00Z', endTime: '2099-01-01T00:00:00Z' } },
    { campaignId: 4, title: '新用户注册送 4000 积分', status: 'ELIGIBLE', claimable: true, benefitUnit: 'CREDIT', benefitAmount: 4000, pendingTotalAmount: 4000, extra: { startTime: '2026-01-01T00:00:00Z', endTime: '2099-01-01T00:00:00Z' } },
    { campaignId: 2, title: '学生认证领积分', status: 'ELIGIBLE', claimable: true, benefitUnit: 'CREDIT', benefitAmount: 4000, extra: {} },
  ];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ method: init.method, path: new URL(u, 'https://x').pathname, body: init.body ? JSON.parse(init.body) : null });
    if (u.includes('/v1/ops/delivery')) return jsonRes({ items: campaigns });
    return jsonRes({});
  };

  const r = await checkin();
  check('签到返回 ok', r.ok === true, r.message);
  check('签到只处理每日签到活动 34', r.campaigns.length === 1 && r.campaigns[0].campaignId === 34, JSON.stringify(r.campaigns.map((c) => c.campaignId)));
  check('新用户注册活动 4 不参与领取', !r.campaigns.some((c) => c.campaignId === 4) && !calls.some((c) => c.body?.campaignId === 4), JSON.stringify(calls));
  check('签到积分仅计每日签到', r.credits === 100, String(r.credits));
  check('ELIGIBLE 先 claim 后 confirm', calls.some((c) => c.path === '/v1/ops/claim' && c.body.campaignId === 34) && calls.some((c) => c.path === '/v1/ops/confirm' && c.body.campaignId === 34), JSON.stringify(calls));
  check('claim 携带 channel=IDE 与幂等键', calls.find((c) => c.path === '/v1/ops/claim')?.body.channel === 'IDE' && /^claim_34_\d+$/.test(calls.find((c) => c.path === '/v1/ops/claim')?.body.idempotentKey || ''), JSON.stringify(calls.find((c) => c.path === '/v1/ops/claim')?.body));
  check('领取后状态为 CONFIRMED', r.campaigns.every((c) => c.status === 'CONFIRMED'), JSON.stringify(r.campaigns.map((c) => c.status)));
}

{
  // 已领取（CLAIMED）只补 confirm，不重复 claim
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ path: new URL(u, 'https://x').pathname });
    if (u.includes('/v1/ops/delivery')) {
      return {
        ok: true, status: 200, headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ code: 0, data: { items: [{ campaignId: 34, title: '每日签到领100积分', status: 'CLAIMED', benefitUnit: 'CREDIT', benefitAmount: 100, extra: {} }] } }),
      };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 0, data: {} }) };
  };
  const r = await checkin();
  check('CLAIMED 不再重复领取', calls.filter((c) => c.path === '/v1/ops/claim').length === 0, JSON.stringify(calls));
  check('CLAIMED 仍会补确认', calls.some((c) => c.path === '/v1/ops/confirm'), JSON.stringify(calls));
  check('CLAIMED 补确认不计积分', r.credits === 0, String(r.credits));
}

{
  // CONFIRMED / CONSUMED 已完成；活动查询失败收敛到 ok=false
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/ops/delivery')) {
      return {
        ok: true, status: 200, headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ code: 0, data: { items: [{ campaignId: 34, title: '每日签到领100积分', status: 'CONFIRMED', benefitUnit: 'CREDIT', benefitAmount: 100, extra: {} }] } }),
      };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 0, data: {} }) };
  };
  const r = await checkin();
  check('CONFIRMED 视为已领取', r.campaigns[0]?.message === '已领取', r.campaigns[0]?.message);

  globalThis.fetch = async () => ({ ok: false, status: 503, statusText: 'Service Unavailable', headers: { get: () => 'application/json' }, text: async () => '' });
  const r2 = await checkin();
  check('活动接口故障时签到判失败', r2.ok === false && r2.message.includes('503'), r2.message);

  // 业务 code != 0 也必须判失败（HTTP 200 包装的错误）
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 123, message: '活动服务暂不可用' }) });
  const r3 = await checkin();
  check('业务 code 非 0 判失败', r3.ok === false && r3.message.includes('123'), r3.message);
}

{
  // 识别规则：完全依据上游返回的活动标题，不硬编码任何活动 ID
  check('按标题识别当前每日签到活动 34', isDailyCheckinCampaign({ campaignId: 34, title: '每日签到领100积分' }));
  check('按标题识别赛事每日签到活动 40', isDailyCheckinCampaign({ campaignId: 40, title: 'Skill创新赛每日签到礼' }));
  check('ID 1 失效后不再兜底识别', isDailyCheckinCampaign({ campaignId: 1, title: '积分活动' }) === false);
  check('标题含「每日签到」仍按签到识别（与 ID 无关）', isDailyCheckinCampaign({ campaignId: 999, title: '每日签到领积分' }));
  check('排除新用户注册活动', isDailyCheckinCampaign({ campaignId: 4, title: '新用户注册送 4000 积分' }) === false);
  check('标题含签到但带「新用户」仍被排除', isDailyCheckinCampaign({ campaignId: 4, title: '新用户每日签到礼' }) === false);
  check('标题含签到但带「认证/邀请/抽取」被排除', isDailyCheckinCampaign({ title: '学生认证每日签到礼' }) === false && isDailyCheckinCampaign({ title: '邀请每日签到礼' }) === false);
  check('排除学生认证 / 邀请 / 其它非签到活动', isDailyCheckinCampaign({ campaignId: 2, title: '学生认证领积分' }) === false && isDailyCheckinCampaign({ campaignId: 58, title: '提交作品抽取咖啡券' }) === false);
  check('脏数据不误判', isDailyCheckinCampaign(null) === false && isDailyCheckinCampaign({}) === false);
}

{
  // 未获得资格的每日签到仍处理结果；新用户注册与其它活动一律忽略
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ path: new URL(u, 'https://x').pathname, body: init.body ? JSON.parse(init.body) : null });
    if (u.includes('/v1/ops/delivery')) {
      return {
        ok: true, status: 200, headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ code: 0, data: { items: [
          { campaignId: 4, title: '新用户注册送积分', status: 'ELIGIBLE', claimable: true, benefitUnit: 'CREDIT', benefitAmount: 4000, extra: {} },
          { campaignId: 5, title: '邀请活动', status: 'ELIGIBLE', claimable: true, benefitUnit: 'CREDIT', benefitAmount: 500, extra: {} },
          { campaignId: 34, title: '每日签到领100积分', status: '', benefitUnit: '', benefitAmount: 100, extra: {} },
        ] } }),
      };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 0, data: {} }) };
  };
  const r = await checkin();
  check('仅每日签到活动进入领取流程', r.campaigns.length === 1 && r.campaigns[0].title === '每日签到领100积分', JSON.stringify(r.campaigns));
  check('其它活动不产生领取请求', calls.filter((c) => c.path === '/v1/ops/claim' || c.path === '/v1/ops/confirm').length === 0, JSON.stringify(calls));
  check('无资格状态标记 ok=true', r.ok === true && r.campaigns[0].message === '未获得活动资格', r.campaigns[0]?.message);
}

{
  // 非 CREDIT 单位的每日签到活动被跳过
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/ops/delivery')) {
      return {
        ok: true, status: 200, headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ code: 0, data: { items: [
          { campaignId: 34, title: '每日签到流量包', status: 'ELIGIBLE', claimable: true, benefitUnit: 'TRAFFIC', benefitAmount: 10, extra: {} },
        ] } }),
      };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 0, data: {} }) };
  };
  const r = await checkin();
  check('非 CREDIT 单位被跳过', r.campaigns.length === 0 && r.message === '无可领取的签到活动', JSON.stringify(r));
}

globalThis.fetch = realFetch;

console.log('');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('');
process.exit(fail === 0 ? 0 : 1);
