// 转换层 HTTP 服务入口
import './load-env.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, modelIds } from './config.js';
import { authenticate } from './auth.js';
import { handleResponses } from './routes/responses.js';
import { handleChatCompletions } from './routes/chat.js';
import { store } from './store.js';
import { Semaphore, log, now, sendJson } from './util.js';

const MAX_BODY = 32 * 1024 * 1024; // 32MB，够放长上下文
const ctx = { semaphore: new Semaphore(config.maxConcurrency) };

/** 读取自身版本号（直接 node 启动时没有 npm_package_version） */
const VERSION = (() => {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', onData);
    function onData(chunk) {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        // 继续 drain 而不是 destroy：立即断开会让客户端只看到 ECONNRESET
        req.removeListener('data', onData);
        req.resume();
        fail(Object.assign(new Error('Request body too large'), { statusCode: 413, tooLarge: true }));
        return;
      }
      chunks.push(chunk);
    }
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON body: ${err.message}`), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, OpenAI-Beta');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
}

function clientIp(req) {
  return (req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

/** 统一的 404（Responses 对象不存在） */
function sendNotFound(res, id) {
  return sendJson(res, 404, {
    error: {
      message: `Response ${id} not found`,
      type: 'invalid_request_error',
      param: null,
      code: 'not_found',
    },
  });
}

/** 统一处理鉴权失败：返回 OpenAI 风格错误体，并带 WWW-Authenticate */
function rejectUnauthorized(req, res, auth) {
  log.warn(`401 ${req.method} ${req.url} from ${clientIp(req)} reason=${auth.reason}`);
  sendJson(
    res,
    401,
    {
      error: {
        message: auth.message,
        type: 'invalid_request_error',
        param: null,
        code: 'invalid_api_key',
      },
    },
    { 'WWW-Authenticate': 'Bearer realm="codearts-bridge", error="invalid_token"' },
  );
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method || 'GET';

  setCors(res);
  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // 健康检查免鉴权，只暴露最小信息，便于探活
  if (path === '/healthz' || path === '/') {
    return sendJson(res, 200, { status: 'ok', service: 'codearts-openai-bridge' });
  }

  const auth = authenticate(req, config.apiKeys, config.allowNoAuth);
  if (!auth.ok) return rejectUnauthorized(req, res, auth);

  try {
    // 鉴权后才返回详细运行信息（不含任何密钥）
    if (path === '/v1/info' && method === 'GET') {
      return sendJson(res, 200, {
        service: 'codearts-openai-bridge',
        version: process.env.npm_package_version || VERSION,
        model: config.defaultModel,
        upstream: `https://${config.upstreamHost}${config.upstreamPath}`,
        sessions: store.size,
        concurrency: config.maxConcurrency,
        auth: { scheme: 'bearer', keys: config.apiKeys.length },
        uptime_s: Math.round(process.uptime()),
      });
    }

    if (path === '/v1/models' && method === 'GET') {
      return sendJson(res, 200, {
        object: 'list',
        data: modelIds().map((id) => ({
          id,
          object: 'model',
          created: now(),
          owned_by: 'huaweicloud-codearts',
        })),
      });
    }

    if (path === '/v1/responses' && method === 'POST') {
      const body = await readBody(req);
      return await handleResponses(req, res, body, ctx);
    }

    const respMatch = path.match(/^\/v1\/responses\/([^/]+)$/);
    if (respMatch) {
      const id = decodeURIComponent(respMatch[1]);
      if (method === 'GET') {
        const record = store.get(id);
        if (!record?.response) return sendNotFound(res, id);
        return sendJson(res, 200, record.response);
      }
      if (method === 'DELETE') {
        const existed = store.delete(id);
        return sendJson(res, 200, {
          id,
          object: 'response.deleted',
          deleted: existed,
        });
      }
    }

    const inputItemsMatch = path.match(/^\/v1\/responses\/([^/]+)\/input_items$/);
    if (inputItemsMatch && method === 'GET') {
      const id = decodeURIComponent(inputItemsMatch[1]);
      const record = store.get(id);
      if (!record?.response) return sendNotFound(res, id);
      return sendJson(res, 200, { object: 'list', data: record.inputItems || [], has_more: false });
    }

    if ((path === '/v1/chat/completions' || path === '/chat/completions') && method === 'POST') {
      const body = await readBody(req);
      return await handleChatCompletions(req, res, body, ctx);
    }

    return sendJson(res, 404, {
      error: {
        message: `Unknown endpoint: ${method} ${path}`,
        type: 'invalid_request_error',
        param: null,
        code: 'not_found',
      },
    });
  } catch (err) {
    const status = err?.statusCode || 500;
    log.error(`request failed ${method} ${path}: ${err?.message || err}`);
    if (!res.headersSent) {
      // 请求体过大时先回 413 再断开，避免客户端只看到 ECONNRESET
      const extra = err?.tooLarge ? { Connection: 'close' } : null;
      return sendJson(
        res,
        status,
        {
          error: {
            message: err?.message || 'internal error',
            type: status >= 500 ? 'api_error' : 'invalid_request_error',
            param: null,
            code: err?.tooLarge ? 'request_too_large' : null,
          },
        },
        extra,
      );
    }
    if (!res.writableEnded) res.end();
  }
});

server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
server.requestTimeout = 0; // 长任务不设限，由 CLI 超时控制

// ---- 启动前校验 ----
if (config.portError) {
  log.error(config.portError);
  process.exit(1);
}

if (config.apiKeys.length === 0 && !config.allowNoAuth) {
  log.error('BRIDGE_API_KEY 未设置，接口将无人能调用（默认强制鉴权）。');
  log.error('生成一个：  openssl rand -hex 24');
  log.error('然后启动：  export BRIDGE_API_KEY="<上一步的输出>"');
  log.error('确实不需要鉴权时，请显式设置 BRIDGE_ALLOW_NO_AUTH=1（仅建议本地调试）。');
  process.exit(1);
}

if (config.apiKeys.length === 0) {
  log.warn('BRIDGE_ALLOW_NO_AUTH=1 生效：接口无鉴权保护，请勿对外暴露。');
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log.error(`端口 ${config.port} 已被占用，换一个：BRIDGE_PORT=8788 npm start`);
  } else if (err.code === 'EACCES') {
    log.error(`没有权限监听端口 ${config.port}（1024 以下需要 root 或 capabilities）`);
  } else if (err.code === 'EADDRNOTAVAIL') {
    log.error(`监听地址不可用：${config.host}，检查 BRIDGE_HOST`);
  } else {
    log.error(`服务监听失败：${err.message}`);
  }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : config.port;
  config.port = actualPort;
  log.info(
    `codearts-openai-bridge listening on http://${config.host}:${actualPort}` +
      (config.portSource === 'env' ? ' (port from env)' : ''),
  );
  log.info(`upstream: https://${config.upstreamHost}${config.upstreamPath}`);
  log.info(`default model: ${config.defaultModel}`);
  log.info(
    `concurrency: ${config.maxConcurrency} | auth: ${
      config.apiKeys.length > 0 ? `bearer (${config.apiKeys.length} key)` : 'disabled'
    }`,
  );
  if (!config.ak || !config.sk) {
    log.warn('CODEARTS_CLI_AK / CODEARTS_CLI_SK 未设置，所有上游调用都会因签名失败而返回 502');
  }
});

function shutdown(sig) {
  log.info(`received ${sig}, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log.error('unhandledRejection', err?.message || String(err)));

export { server };
