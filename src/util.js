import crypto from 'node:crypto';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[process.env.BRIDGE_LOG_LEVEL || 'info'] ?? 20;

function emit(level, msg, extra) {
  if ((LEVELS[level] ?? 20) < threshold) return;
  const line = `[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} ${msg}`;
  const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  out.write(extra === undefined ? line + '\n' : `${line} ${safe(extra)}\n`);
}

function safe(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const log = {
  debug: (m, e) => emit('debug', m, e),
  info: (m, e) => emit('info', m, e),
  warn: (m, e) => emit('warn', m, e),
  error: (m, e) => emit('error', m, e),
};

/** 生成 OpenAI 风格的资源 id */
export function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

export function now() {
  return Math.floor(Date.now() / 1000);
}

/** 写一条 SSE 消息（同时带 event 与 data.type，兼容各家客户端） */
export function sseWrite(res, type, payload) {
  const data = payload === undefined ? { type } : { type, ...payload };
  res.write(`event: ${type}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/** 只写 data 的标准 SSE（Chat Completions 用，不带 type 包装） */
export function sseJson(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/** SSE 注释行，用于保活，客户端会忽略 */
export function sseComment(res, text = 'keep-alive') {
  res.write(`: ${text}\n\n`);
}

/** 建立流式 SSE 响应通道（Responses / Chat 共用） */
export function openSse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
}

/** 客户端断开或响应结束时触发 abort，供上游请求取消 */
export function attachAbort(req, res) {
  const ac = new AbortController();
  req.on('aborted', () => ac.abort());
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });
  return ac;
}

/** SSE 保活定时器，返回清理函数 */
export function startKeepalive(res, ms) {
  const timer = setInterval(() => {
    if (!res.writableEnded) sseComment(res);
  }, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** 写一个 JSON 响应（含 Content-Length） */
export function sendJson(res, status, payload, extraHeaders = null) {
  if (res.writableEnded) return;
  const data = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(status, headers);
  res.end(data);
}

/** 简易信号量，限制并发 CLI 进程数 */
export class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit | 0);
    this.active = 0;
    this.queue = [];
  }

  acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  release() {
    const next = this.queue.shift();
    if (next) {
      next();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

/** 把任意异常转成 OpenAI 风格的错误体 */
export function errorBody(message, type = 'invalid_request_error', code = null, status = 400) {
  return {
    status,
    body: {
      error: {
        message,
        type,
        param: null,
        code: code ?? null,
      },
    },
  };
}
