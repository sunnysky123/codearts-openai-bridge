// 每日签到：领取华为云 CodeArts 的「每日签到」类活动积分。
//
// 协议要点（移植自 codearts2api 的 internal/upstream/checkin.go）：
//   活动接口位于 snap-access 根路径（不带 /snap-manager）：
//     GET  /v1/ops/delivery?channel=IDE  查询可领取活动
//     POST /v1/ops/claim                 领取（带幂等键）
//     POST /v1/ops/confirm               确认到账
//   鉴权同聊天接口：SDK-HMAC-SHA256 签名，另带 Agent-Type: PromptCenter。
//   上游决定资格与每日刷新：ELIGIBLE 才 claim，CLAIMED 只补 confirm，
//   CONFIRMED / CONSUMED 视为已完成；HTTP 200 仍必须检查业务 code=0。
import crypto from 'node:crypto';
import { config } from './config.js';
import { sdkDate, signHeaders } from './upstream.js';

const EP_DELIVERY = '/v1/ops/delivery';
const EP_CLAIM = '/v1/ops/claim';
const EP_CONFIRM = '/v1/ops/confirm';
const CHANNEL = 'IDE';
// 上游活动 ID 会随运营更换（早期 1 已失效，当前为 34「每日签到领100积分」、
// 40「Skill创新赛每日签到礼」等），因此不硬编码任何 ID，只按上游返回的活动标题识别。
const DAILY_CHECKIN_TITLE = /每日签到/;
// 标题里出现这些词的活动并非纯签到（如「新用户…签到礼」），不参与领取。
const NON_CHECKIN_TITLE = /新用户|注册|认证|邀请|抽奖|抽取/;
const REQUEST_TIMEOUT_MS = 60000;

/** 是否属于「每日签到」类活动（完全依据上游返回的活动标题判断） */
export function isDailyCheckinCampaign(campaign) {
  if (!campaign || typeof campaign !== 'object') return false;
  const title = String(campaign.title || '');
  return DAILY_CHECKIN_TITLE.test(title) && !NON_CHECKIN_TITLE.test(title);
}

const parseJsonSafe = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * 调用一次活动接口，返回 envelope.data。
 * HTTP 非 2xx、响应缺少业务 code、code != 0 都抛错。
 */
async function creditRequest(method, path, { query = '', body = null } = {}) {
  const raw = body == null ? '' : JSON.stringify(body);
  const headers = {
    'content-type': 'application/json',
    host: config.upstreamHost,
    'x-language': config.language,
    'agent-type': 'PromptCenter',
    'X-Sdk-Date': sdkDate(),
    'x-snap-traceid': crypto.randomBytes(16).toString('hex'),
  };
  headers.Authorization = signHeaders({
    method,
    path,
    query,
    headers,
    body: raw,
    ak: config.ak,
    sk: config.sk,
  });

  let res;
  try {
    res = await fetch(`https://${config.upstreamHost}${path}${query ? `?${query}` : ''}`, {
      method,
      headers,
      body: raw || undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`活动接口请求失败：${err?.message || err}`);
  }

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const be = parseJsonSafe(text);
    throw new Error(
      be
        ? `${be.error_code || res.status}: ${be.error_msg || be.message || 'upstream returned an error'}`
        : `HTTP ${res.status}: ${text.slice(0, 300) || res.statusText}`,
    );
  }
  const envelope = parseJsonSafe(text);
  if (!envelope || typeof envelope !== 'object' || !('code' in envelope)) {
    throw new Error('活动接口响应缺少业务 code');
  }
  if (envelope.code !== 0) {
    throw new Error(`${envelope.code}: ${envelope.message || '活动接口返回错误'}`);
  }
  return envelope.data;
}

/** 只读查询活动列表（脱敏字段，不保留活动票据） */
export async function fetchCreditCampaigns() {
  const data = await creditRequest('GET', EP_DELIVERY, { query: `channel=${CHANNEL}` });
  const items = data?.items;
  if (!Array.isArray(items)) throw new Error('活动接口响应缺少 data.items');
  return items;
}

/**
 * 领取单个活动：ELIGIBLE → claim + confirm；CLAIMED → 只补 confirm；
 * CONFIRMED / CONSUMED → 已领取；空状态 → 未获得资格。
 */
async function claimCampaign(campaign, now = new Date()) {
  const id = Number(campaign.campaignId);
  const res = {
    campaignId: id,
    title: campaign.title || `积分活动 ${id}`,
    ok: true,
    status: String(campaign.status || '').trim(),
    credits: 0,
    message: '',
  };

  const end = Date.parse(campaign.extra?.endTime || '');
  if (Number.isFinite(end) && now.getTime() >= end) {
    res.message = '活动已结束';
    return res;
  }
  const start = Date.parse(campaign.extra?.startTime || '');
  if (Number.isFinite(start) && now.getTime() < start) {
    res.message = '活动尚未开始';
    return res;
  }

  switch (res.status) {
    case 'CONFIRMED':
    case 'CONSUMED':
      res.message = '已领取';
      return res;
    case 'CLAIMED':
      // 已到账但尚未确认；不得重复领取
      break;
    case 'ELIGIBLE': {
      if (!campaign.claimable) {
        res.ok = false;
        res.message = '暂不可领取，稍后重试';
        return res;
      }
      try {
        await creditRequest('POST', EP_CLAIM, {
          body: { campaignId: id, channel: CHANNEL, idempotentKey: `claim_${id}_${Date.now()}` },
        });
      } catch (err) {
        res.ok = false;
        res.message = err.message;
        return res;
      }
      res.status = 'CLAIMED';
      res.credits = Number(campaign.pendingTotalAmount) || Number(campaign.benefitAmount) || 0;
      break;
    }
    case '':
      res.message = '未获得活动资格';
      return res;
    default:
      res.ok = false;
      res.message = `未知活动状态: ${res.status}`;
      return res;
  }

  try {
    await creditRequest('POST', EP_CONFIRM, { body: { campaignId: id } });
  } catch (err) {
    res.ok = false;
    res.message = `已领取，确认失败，稍后重试: ${err.message}`;
    return res;
  }
  res.status = 'CONFIRMED';
  res.message = res.credits > 0 ? `领取成功（${res.credits} 积分）` : '已补确认';
  return res;
}

/**
 * 执行签到：查询活动 → 领取「每日签到」类活动积分 → 逐项确认。
 * 失败不会抛出，统一收敛到返回值的 ok / message 里，便于 CLI 与测试消费。
 *
 * @returns {Promise<{ok: boolean, credits: number, message: string,
 *                    campaigns: Array<{campaignId: number, title: string,
 *                                       ok: boolean, status: string,
 *                                       credits: number, message: string}>}>}
 */
export async function checkin() {
  const out = { ok: true, credits: 0, message: '', campaigns: [] };

  let campaigns;
  try {
    campaigns = await fetchCreditCampaigns();
  } catch (err) {
    return { ...out, ok: false, message: err.message };
  }

  for (const campaign of campaigns) {
    if (!isDailyCheckinCampaign(campaign)) continue;
    const unit = campaign.benefitUnit || '';
    if (unit && unit !== 'CREDIT') continue;
    out.campaigns.push(await claimCampaign(campaign));
  }

  for (const res of out.campaigns) {
    out.ok = out.ok && res.ok;
    out.credits += res.credits;
  }
  out.message = out.campaigns.map((c) => `${c.title}: ${c.message}`).join('; ');
  if (!out.campaigns.length) out.message = '无可领取的签到活动';
  return out;
}
