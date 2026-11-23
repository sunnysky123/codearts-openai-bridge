// 直接调用华为云 CodeArts 上游模型网关（纯 HTTP，不依赖 CLI 二进制）
//
// 协议要点（已用真实流量逐字校验）：
//   POST https://<host>/api/v2/chat/completions
//   认证：华为云 APIG 的 SDK-HMAC-SHA256 三段式签名（AK/SK）
//   请求体：标准 OpenAI Chat Completions（明文 JSON，无需加密协商）
//   响应：标准 SSE chunk，末尾带 usage
import crypto from 'node:crypto';
import { config } from './config.js';
import { log } from './util.js';

const sha256hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest('hex');

/** APIG 要求的时间格式：YYYYMMDDTHHmmssZ */
export function sdkDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getUTCFullYear() +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    'T' +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds()) +
    'Z'
  );
}

/**
 * 华为云 APIG 签名（SDK-HMAC-SHA256，三段式）。
 * 注意：只有传入 headers 里的字段参与签名，因此 content-type 等不要在 send 前混进来。
 */
export function signHeaders({ method, path, query = '', headers, body, ak, sk }) {
  const names = Object.keys(headers).map((k) => k.toLowerCase()).sort();
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;

  // canonicalURI 每段编码后必须补尾斜杠，这是 APIG 的硬要求
  const uri = path.split('/').map(encodeURIComponent).join('/') + (path.endsWith('/') ? '' : '/');
  const canonicalHeaders = names.map((n) => `${n}:${String(lower[n] ?? '').trim()}\n`).join('');
  const signedHeaders = names.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    uri,
    query,
    canonicalHeaders,
    signedHeaders,
    sha256hex(body),
  ].join('\n');

  const stringToSign = [
    'SDK-HMAC-SHA256',
    lower['x-sdk-date'],
    sha256hex(canonicalRequest),
  ].join('\n');

  return `SDK-HMAC-SHA256 Access=${ak}, SignedHeaders=${signedHeaders}, Signature=${hmac(sk, stringToSign)}`;
}

/** 构造参与签名的业务头（顺序无关，签名为排序后处理） */
export function buildHeaders({ model, ak, sk, path, body, sessionId }) {
  const now = new Date();
  const h32 = () => crypto.randomBytes(16).toString('hex');
  const sid = sessionId || 'ses_' + h32();

  const headers = {
    host: config.upstreamHost,
    'X-Sdk-Date': sdkDate(now),
    'X-Security-Token': '',
    'client-ip': config.clientIp,
    'created-time': now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'ide-name': 'CLI',
    'model-id': model,
    'model-name': encodeURIComponent(config.modelDisplayName[model] || model),
    'plugin-name': 'CLI',
    'plugin-version': config.pluginVersion,
    'user-msg-id': 'msg_' + h32().slice(0, 20),
    'user-session-id': sid,
    'x-language': config.language,
    'x-ot-client-type': 'CLI',
    'x-ot-client-version': config.pluginVersion,
    'x-ot-function': 'agent-tui',
    'x-ot-parent-session-id': '',
    'x-ot-session-id': sid,
    'x-ot-span-id': h32().slice(0, 16),
    'x-ot-trace-id': h32(),
    'x-snap-traceid': h32() + '_' + h32().slice(0, 16),
  };

  headers.Authorization = signHeaders({
    method: 'POST',
    path,
    headers,
    body,
    ak,
    sk,
  });

  return headers;
}

/** 安全解析 JSON，失败返回 null */
function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 上游只接受 Chat Completions 的 tools 结构：{ type:'function', function:{...} } */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const type = tool.type || 'function';

    if (type !== 'function') {
      // 内置工具（web_search_preview 等）原样透传
      out.push(tool);
      continue;
    }

    // 已经是 Chat Completions 结构
    if (tool.function && typeof tool.function === 'object') {
      if (!tool.function.name) continue; // 空 function 会被上游拒绝
      out.push(tool);
      continue;
    }

    // Responses 风格：name/description/parameters 在顶层，需要包一层 function
    if (!tool.name) continue;
    const fn = { name: tool.name };
    if (tool.description != null) fn.description = tool.description;
    if (tool.parameters != null) fn.parameters = tool.parameters;
    else fn.parameters = { type: 'object', properties: {} };
    if (tool.strict != null) fn.strict = tool.strict;
    out.push({ type: 'function', function: fn });
  }
  return out;
}

/** tool_choice 在两种 API 里结构一致，但函数名可能写成 {name} 而非 {function:{name}} */
export function normalizeToolChoice(choice) {
  if (choice == null || typeof choice === 'string') return choice;
  if (typeof choice !== 'object') return undefined;
  if (choice.type === 'function' && choice.function) return choice;
  if (choice.type === 'function' && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return choice;
}

/** 上游把部分业务错误包在 200 里，需要单独识别 */
function detectBusinessError(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.error_code) {
    return {
      code: String(json.error_code),
      message: String(json.error_msg || json.message || 'upstream returned an error'),
    };
  }
  if (json.error && typeof json.error === 'object') {
    return {
      code: String(json.error.code || json.error.type || 'upstream_error'),
      message: String(json.error.message || 'upstream returned an error'),
    };
  }
  return null;
}

const FAILURE_HINTS = [
  [/APIG\.0301|signature fail/i, 'AK/SK 签名被拒绝，请检查 CODEARTS_CLI_AK / CODEARTS_CLI_SK 是否正确（注意不要带空格或引号）'],
  [/APIG\.0613|IAM service is currently unavailable/i, '上游 IAM 校验失败，通常是 AK/SK 错误或已被吊销'],
  [/TM\.000010051|无权调用该模型/i, '当前账号无权调用该模型，请换一个 model 或在 CodeArts 控制台申请开通'],
  [/ENOTFOUND|EAI_AGAIN|getaddrinfo/i, `无法解析上游域名 ${config.upstreamHost}，请检查云函数的出网/网络配置`],
  [/ETIMEDOUT|ECONNRESET|fetch failed|socket hang up/i, '连接上游超时或被重置，请检查云函数所在网络能否访问华为云'],
];

export function describeUpstreamError(err) {
  const raw = err?.message || String(err);
  for (const [re, hint] of FAILURE_HINTS) {
    if (re.test(raw)) return `${hint}。原始信息：${raw}`;
  }
  return raw;
}

/**
 * 调用一次上游对话，按统一事件格式回调，便于 ChatAccumulator 累积文本与工具调用。
 *
 * @param {object} options messages/model/signal/timeoutMs
 * @param {object} handlers onEvent(evt)
 * @returns {Promise<{structured:boolean, sessionId:string, exitCode:number,
 *                    stderr:string, rawLines:string[], aborted:boolean, killedBy?:string}>}
 */
async function runUpstreamInner(options, handlers = {}) {
  const {
    messages,
    model,
    signal = null,
    timeoutMs = config.timeoutMs,
    temperature,
    maxTokens,
    topP,
    stop,
    presencePenalty,
    frequencyPenalty,
    seed,
    logitBias,
    user,
    responseFormat,
    tools,
    toolChoice,
    parallelToolCalls,
  } = options;

  const { sessionId } = options;
  const rawLines = [];

  const payload = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (temperature != null) payload.temperature = temperature;
  if (topP != null) payload.top_p = topP;
  if (maxTokens != null) payload.max_tokens = maxTokens;
  else if (config.maxTokens > 0) payload.max_tokens = config.maxTokens;
  if (stop != null) payload.stop = stop;
  if (presencePenalty != null) payload.presence_penalty = presencePenalty;
  if (frequencyPenalty != null) payload.frequency_penalty = frequencyPenalty;
  if (seed != null) payload.seed = seed;
  if (logitBias != null) payload.logit_bias = logitBias;
  if (user != null) payload.user = user;
  if (responseFormat != null) payload.response_format = responseFormat;
  // 工具定义必须透传，否则模型永远不会返回 tool_calls
  if (Array.isArray(tools) && tools.length > 0) {
    const normalized = normalizeTools(tools);
    if (normalized.length > 0) payload.tools = normalized;
  }
  if (payload.tools && toolChoice != null) payload.tool_choice = normalizeToolChoice(toolChoice);
  if (payload.tools && parallelToolCalls != null) payload.parallel_tool_calls = parallelToolCalls;

  const body = JSON.stringify(payload);
  const headers = buildHeaders({
    model,
    ak: config.ak,
    sk: config.sk,
    path: config.upstreamPath,
    body,
    sessionId,
  });

  const ac = new AbortController();
  let aborted = false;
  let killedBy;

  const onAbort = () => {
    aborted = true;
    killedBy = 'abort';
    ac.abort();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const timer = setTimeout(() => {
    killedBy = 'timeout';
    aborted = true;
    ac.abort();
  }, timeoutMs);
  timer.unref?.();

  const done = (extra = {}) => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    return {
      structured: true,
      sessionId,
      exitCode: 0,
      stderr: '',
      rawLines,
      aborted,
      killedBy,
      ...extra,
    };
  };

  const fail = (message, extra = {}) => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    rawLines.push(message);
    return {
      structured: false,
      sessionId,
      exitCode: 1,
      stderr: message,
      rawLines,
      aborted,
      killedBy,
      ...extra,
    };
  };

  let res;
  try {
    res = await fetch(`https://${config.upstreamHost}${config.upstreamPath}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body,
      signal: ac.signal,
    });
  } catch (err) {
    if (aborted && killedBy === 'timeout') {
      const message = `上游请求超时（${timeoutMs}ms）`;
      return done({ exitCode: null, structured: false, stderr: message });
    }
    if (aborted) return done({ exitCode: null, structured: false });
    return fail(describeUpstreamError(err));
  }

  // 非 2xx：上游一般返回 APIG 错误体
  if (!res.ok) {
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* 忽略 */
    }
    const parsed = parseJsonSafe(text);
    const be = detectBusinessError(parsed);
    const msg = be
      ? `${be.code}: ${be.message}`
      : `HTTP ${res.status}: ${text.slice(0, 300) || res.statusText}`;
    log.error(`upstream ${res.status} model=${model}`);
    return fail(describeUpstreamError(new Error(msg)), { upstreamStatus: res.status });
  }

  // 只接受 SSE。上游偶发返回 200 + JSON 错误体，或其他类型（如 text/plain），
  // 后者若继续走 SSE 解析会得到「静默成功但内容为空」，必须显式判失败。
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('event-stream')) {
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* 忽略 */
    }
    const be = detectBusinessError(parseJsonSafe(text));
    if (be) return fail(`${be.code}: ${be.message}`);
    return fail(`上游返回了非预期的响应类型（${ct || '无 content-type'}）：${text.slice(0, 200)}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let textAll = '';
  let reasoningAll = '';
  let usage = null;
  let finishReason = null;
  let errored = null;
  /** 流式工具调用累积：index -> { id, name, arguments } */
  const toolAcc = new Map();

  handlers.onEvent?.({ type: 'step_start', sessionID: sessionId, part: { type: 'step-start', sessionID: sessionId } });

  // 解析一行 SSE data；返回 true 表示应停止读取（遇到业务错误）
  const consumeLine = (line) => {
    if (!line || line.startsWith(':') || !line.startsWith('data:')) return false;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return false;

    const chunk = parseJsonSafe(data);
    if (chunk == null) {
      rawLines.push(line.slice(0, 200));
      return false;
    }

    const be = detectBusinessError(chunk);
    if (be) {
      errored = be;
      return true;
    }

    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return false;

    const delta = choice.delta || {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoningAll += delta.reasoning_content;
      // 传累计全文，ChatAccumulator 会自行算出增量
      handlers.onEvent?.({
        type: 'reasoning',
        part: { type: 'reasoning', text: reasoningAll },
      });
    }
    if (typeof delta.content === 'string' && delta.content) {
      textAll += delta.content;
      handlers.onEvent?.({
        type: 'text',
        part: { id: 'txt_main', type: 'text', text: textAll },
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number.isInteger(call?.index) ? call.index : toolAcc.size;
        const acc = toolAcc.get(index) || { id: '', name: '', arguments: '' };
        const id = typeof call?.id === 'string' && call.id ? call.id : undefined;
        const name = typeof call?.function?.name === 'string' && call.function.name ? call.function.name : undefined;
        const args =
          typeof call?.function?.arguments === 'string' && call.function.arguments
            ? call.function.arguments
            : undefined;

        if (id) acc.id = id;
        if (name) acc.name += name;
        if (args) acc.arguments += args;
        toolAcc.set(index, acc);

        // 立即下发分片，让客户端可以按 OpenAI 的 tool_calls 增量语义消费
        handlers.onEvent?.({
          type: 'tool_call_delta',
          part: { index, id, name, arguments: args },
        });
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
    return false;
  };

  try {
    while (true) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
      buf += dec.decode(value, { stream: true });

      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (consumeLine(line)) break;
      }
      if (errored) break;
    }

    // 上游最后一行可能没有换行符，flush 掉尾部残留，避免截断回答
    if (!errored && buf.trim()) {
      buf += dec.decode();
      for (const line of buf.split('\n')) {
        if (consumeLine(line.trim())) break;
      }
    }
  } catch (err) {
    if (aborted && killedBy === 'timeout') {
      handlers.onEvent?.({
        type: 'step_finish',
        part: {
          type: 'step-finish',
          reason: 'length',
          tokens: { input: usage?.prompt_tokens || 0, output: 0, reasoning: 0 },
        },
      });
      return done({ exitCode: null, structured: true });
    }
    if (aborted) return done({ exitCode: null, structured: false });
    return fail(describeUpstreamError(err));
  }

  if (errored) return fail(`${errored.code}: ${errored.message}`);

  // 上游 completion_tokens 已包含 reasoning_tokens，这里拆开以匹配 ChatAccumulator 的累加口径
  const reasoningTokens = Number(usage?.completion_tokens_details?.reasoning_tokens) || 0;
  const completionTokens = Number(usage?.completion_tokens) || 0;
  const promptTokens = Number(usage?.prompt_tokens) || 0;
  const cachedTokens = Number(usage?.prompt_tokens_details?.cached_tokens) || 0;

  // 工具调用聚合结果必须在 step_finish 之前下发，供非流式响应汇总
  for (const [, acc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
    if (!acc.name) continue;
    handlers.onEvent?.({
      type: 'tool_call',
      part: {
        type: 'tool_call',
        callID: acc.id || undefined,
        tool: acc.name,
        // OpenAI 规范要求 arguments 是 JSON 字符串，这里保持上游原始文本
        arguments: acc.arguments || '{}',
      },
    });
  }

  handlers.onEvent?.({
    type: 'step_finish',
    part: {
      type: 'step-finish',
      // 原始 finish_reason 透传，交给 ChatAccumulator / 路由决定最终映射
      reason: finishReason || 'stop',
      tokens: {
        input: Math.max(0, promptTokens - cachedTokens),
        output: Math.max(0, completionTokens - reasoningTokens),
        reasoning: reasoningTokens,
        cache: { read: cachedTokens, write: 0 },
      },
    },
  });

  log.debug(
    `upstream done model=${model} chars=${textAll.length} reasoning=${reasoningAll.length} tokens=${promptTokens}/${completionTokens}`,
  );

  return done({ exitCode: 0, finishReason, textLength: textAll.length });
}

/**
 * 释放会话槽位。
 *
 * 上游对每个 user-session-id 计并发（实测上限 3），请求结束不释放会导致
 * 后续请求返回 TM.00001041「并发会话数已达上限」。CLI 自己也是靠这个心跳释放的。
 */
export async function releaseSession(sessionId) {
  if (!sessionId || !config.ak || !config.sk) return false;
  const path = '/snap-manager/v1/chat-session/heartbeat';
  const query = 'status=idle';
  const body = '{}';

  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    host: config.upstreamHost,
    'user-session-id': sessionId,
    'x-client-type': 'kernel',
    'x-language': config.language,
    'X-Sdk-Date': sdkDate(),
    'x-snap-traceid': crypto.randomBytes(16).toString('hex'),
  };
  headers.Authorization = signHeaders({
    method: 'PUT',
    path,
    query,
    headers,
    body,
    ak: config.ak,
    sk: config.sk,
  });

  try {
    // 注意：headers 已经是签名时的完整集合，不能再补同名头（会破坏签名）
    const res = await fetch(`https://${config.upstreamHost}${path}?${query}`, {
      method: 'PUT',
      headers,
      body,
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      log.debug(`releaseSession ${sessionId} -> ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    log.debug(`releaseSession ${sessionId} failed: ${err?.message || err}`);
    return false;
  }
}

/** 轻量连通性探测，供 doctor 使用 */
export async function probe(messages = [{ role: 'user', content: 'ping' }]) {
  const started = Date.now();
  const result = await runUpstream(
    { messages, model: config.defaultModel, timeoutMs: 60000 },
    {},
  );
  return { ...result, elapsedMs: Date.now() - started };
}

/**
 * 对外入口：保证返回前会话槽位已释放。
 *
 * 上游按会话计并发（上限 3），若不等释放就返回，紧跟其后的请求会拿到
 * TM.00001041。这里串行等待释放，代价是一次很短的 HTTP 往返。
 */
export async function runUpstream(options, handlers = {}) {
  const sessionId = options.sessionId || 'ses_' + crypto.randomBytes(16).toString('hex');
  try {
    return await runUpstreamInner({ ...options, sessionId }, handlers);
  } finally {
    await releaseSession(sessionId);
  }
}
