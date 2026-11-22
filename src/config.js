// 集中配置：全部可通过环境变量覆盖
import './load-env.js';

const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};

const bool = (v, d = false) => {
  if (v == null || v === '') return d;
  return /^(1|true|yes|on)$/i.test(String(v));
};

/**
 * 监听端口：仅由 BRIDGE_PORT 控制，未设置则 8787。
 * 非法值不直接抛异常（否则静态 import 时报错难读），交给启动脚本统一提示。
 */
function parsePort() {
  const raw = process.env.BRIDGE_PORT;
  if (raw == null || String(raw).trim() === '') {
    return { port: 8787, source: 'default', error: null };
  }
  const text = String(raw).trim();
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    return {
      port: 8787,
      source: 'env',
      error: `监听端口无效：${text}（应为 0-65535 的整数，0 表示随机端口）`,
    };
  }
  return { port: n, source: 'env', error: null };
}

/** 入站鉴权 token，支持逗号分隔多个（便于轮换） */
function parseApiKeys() {
  const raw = process.env.BRIDGE_API_KEY || '';
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

function parseList(v) {
  return [
    ...new Set(
      String(v || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

const DEFAULT_MODELS = [
  'speed',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-1017',
  'glm-5.2',
  'glm-5.3',
  'glm-5.3-flash',
  'kimi-k3',
  'kimi-k3.1-pro',
  'openpangu-2.0-flash',
  'openpangu-2.0-pro',
  'openpangu-2.1-pro',
];

const portInfo = parsePort();
const envModels = parseList(process.env.CODEARTS_MODELS);

export const config = {
  // ---- 转换层自身监听 ----
  host: process.env.BRIDGE_HOST || '127.0.0.1',
  port: portInfo.port,
  portSource: portInfo.source,
  portError: portInfo.error,

  // ---- 入站鉴权 ----
  apiKeys: parseApiKeys(),
  allowNoAuth: bool(process.env.BRIDGE_ALLOW_NO_AUTH, false),

  // ---- 上游模型网关 ----
  // 华为云 CodeArts 的模型网关（APIG）
  upstreamHost: process.env.CODEARTS_API_HOST || 'snap-access.cn-north-4.myhuaweicloud.com',
  upstreamPath: process.env.CODEARTS_API_PATH || '/api/v2/chat/completions',
  ak: (process.env.CODEARTS_CLI_AK || '').trim(),
  sk: (process.env.CODEARTS_CLI_SK || '').trim(),
  // 参与签名的 client-ip，上游不校验，可保持默认
  clientIp: process.env.CODEARTS_CLIENT_IP || '127.0.0.1',
  language: process.env.CODEARTS_LANGUAGE || 'zh-cn',
  pluginVersion: process.env.CODEARTS_PLUGIN_VERSION || '26.11.11',

  // ---- 模型 ----
  defaultModel: process.env.CODEARTS_DEFAULT_MODEL || 'speed',
  models: envModels.length ? envModels : DEFAULT_MODELS,
  modelDisplayName: { speed: '智速模式' },

  // ---- 生成参数 ----
  maxTokens: int(process.env.CODEARTS_MAX_TOKENS, 0), // 0 表示不限制，由上游决定
  // 多轮历史保留的最近条数（不含 system）
  maxHistoryTurns: int(process.env.BRIDGE_MAX_HISTORY_TURNS, 40),
  timeoutMs: int(process.env.CODEARTS_TIMEOUT_MS, 300000),
  // 上游对同一账号的并发会话有硬上限（实测 3），默认不超过它
  maxConcurrency: int(process.env.BRIDGE_MAX_CONCURRENCY, 3),

  // ---- 兼容项 ----
  sessionTtlMs: int(process.env.BRIDGE_SESSION_TTL_MS, 12 * 60 * 60 * 1000),
  maxStoreEntries: int(process.env.BRIDGE_MAX_SESSIONS, 2000),
};

/** 去掉历史配置里的 provider 前缀，如 huaweicloud-maas/glm-5.3 */
function stripProvider(name) {
  const idx = name.lastIndexOf('/');
  return idx >= 0 ? name.slice(idx + 1) : name;
}

const lowerModels = () => config.models.map((m) => m.toLowerCase());

/**
 * 解析客户端传来的 model。
 * - 空值 / 明确的 OpenAI 通用名（gpt-4o 之类）→ 回落默认模型，保证任意客户端开箱可用
 * - huaweicloud-maas/glm-5.3 这类带前缀的 → 去前缀
 * - 已知模型或形似已知家族 → 原样透传（大小写不敏感）
 */
export function resolveModel(model) {
  if (model == null) return config.defaultModel;
  const raw = String(model).trim();
  if (!raw) return config.defaultModel;

  const name = stripProvider(raw).toLowerCase();
  if (lowerModels().includes(name)) return name;

  // 形如 glm-5.4 / kimi-k4 / deepseek-v5 的未来模型名，直接透传
  if (/^(speed|glm-|kimi-|deepseek-|openpangu-|pangu-|qwen-|llama-)/.test(name)) return name;

  return config.defaultModel;
}

/** 供 /v1/models 使用：保证默认模型一定在列表里 */
export function modelIds() {
  return [...new Set([config.defaultModel, ...config.models])];
}
