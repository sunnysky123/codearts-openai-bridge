// Bearer token 鉴权
import crypto from 'node:crypto';

const digest = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest();

/**
 * 从 Authorization 头里取出 Bearer token。
 * @returns {{token: string|null, reason: 'missing'|'scheme'|null}}
 */
export function extractBearer(header) {
  if (header == null || String(header).trim() === '') {
    return { token: null, reason: 'missing' };
  }
  const matched = /^Bearer\s+(.+)$/i.exec(String(header).trim());
  if (!matched) return { token: null, reason: 'scheme' };
  const token = matched[1].trim();
  if (!token) return { token: null, reason: 'missing' };
  return { token, reason: null };
}

/**
 * 常量时间比较，避免通过响应耗时逐字符猜测 token。
 * 先做 SHA-256 摘要，既保证定长，也不泄露原始长度。
 */
export function verifyToken(token, keys) {
  if (!token || !Array.isArray(keys) || keys.length === 0) return false;
  const candidate = digest(token);
  let matched = false;
  // 遍历全部 key 且不提前 break，避免时序侧信道
  for (const key of keys) {
    if (crypto.timingSafeEqual(candidate, digest(key))) matched = true;
  }
  return matched;
}

/**
 * @param {object} req
 * @param {string[]} keys
 * @param {boolean} [allowNoAuth] 显式关闭鉴权（BRIDGE_ALLOW_NO_AUTH=1）
 * @returns {{ok: boolean, reason: string, message: string}}
 */
export function authenticate(req, keys, allowNoAuth = false) {
  if (!Array.isArray(keys) || keys.length === 0) {
    if (allowNoAuth) return { ok: true, reason: 'anonymous', message: '' };
    return {
      ok: false,
      reason: 'not_configured',
      message: 'Server is not configured with BRIDGE_API_KEY.',
    };
  }

  const { token, reason } = extractBearer(req.headers.authorization);

  if (reason === 'missing') {
    return {
      ok: false,
      reason: 'missing',
      message: 'Missing API key. Provide it as "Authorization: Bearer <BRIDGE_API_KEY>".',
    };
  }
  if (reason === 'scheme') {
    return {
      ok: false,
      reason: 'scheme',
      message: 'Authorization header must use the Bearer scheme: "Authorization: Bearer <token>".',
    };
  }
  if (!verifyToken(token, keys)) {
    return { ok: false, reason: 'invalid', message: 'Invalid API key provided.' };
  }

  return { ok: true, reason: 'ok', message: '' };
}
