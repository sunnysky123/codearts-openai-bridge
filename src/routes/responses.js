// POST /v1/responses —— OpenAI Responses API 兼容实现（后端直连华为云模型网关）
import { config, resolveModel } from '../config.js';
import { runUpstream } from '../upstream.js';
import { toMessages, trimHistory } from '../messages.js';
import { store } from '../store.js';
import { ResponseBuilder } from '../response-builder.js';
import {
  attachAbort,
  errorBody,
  genId,
  log,
  now,
  openSse,
  sendJson,
  sseWrite,
  startKeepalive,
} from '../util.js';

const KEEPALIVE_MS = 15000;

/** system 消息必须排在最前，否则部分上游/网关会忽略指令 */
function hoistSystems(messages) {
  const systems = messages.filter((m) => m.role === 'system');
  if (systems.length === 0) return messages;
  return [...systems, ...messages.filter((m) => m.role !== 'system')];
}

/** 合并历史与新消息：新请求若自带 system，则以新的为准 */
function mergeHistory(history, incoming) {
  if (history.length === 0) return incoming;
  const incomingHasSystem = incoming.some((m) => m.role === 'system');
  const base = incomingHasSystem ? history.filter((m) => m.role !== 'system') : history;
  return hoistSystems([...base, ...incoming]);
}

export async function handleResponses(req, res, body, ctx) {
  // ---- 参数校验 ----
  if (body == null || typeof body !== 'object') {
    const e = errorBody('Request body must be a JSON object');
    return sendJson(res, e.status, e.body);
  }
  if (body.input === undefined && body.messages === undefined) {
    const e = errorBody("Missing required parameter: 'input'");
    return sendJson(res, e.status, e.body);
  }

  const stream = body.stream === true;
  const model = resolveModel(body.model);
  const previousResponseId = body.previous_response_id || null;

  // ---- 会话续接：从内存里取上一轮完整 messages ----
  let history = [];
  if (previousResponseId) {
    const prev = store.get(previousResponseId);
    if (!prev) {
      const e = errorBody(
        `Previous response not found: ${previousResponseId}. The bridge keeps conversation history in memory only (ttl=${config.sessionTtlMs}ms).`,
        'invalid_request_error',
        'previous_response_not_found',
      );
      return sendJson(res, e.status, e.body);
    }
    history = prev.messages || [];
  }

  const instructions =
    typeof body.instructions === 'string'
      ? body.instructions
      : typeof body.system === 'string'
        ? body.system
        : undefined;

  const { messages: incoming, warnings } = toMessages(
    body.input !== undefined ? body.input : body.messages,
    instructions,
  );
  for (const w of warnings) log.warn(`input warning: ${w}`);

  const conversation = trimHistory(mergeHistory(history, incoming), config.maxHistoryTurns);

  const responseId = genId('resp');
  const builder = new ResponseBuilder({
    id: responseId,
    model,
    createdAt: now(),
    previousResponseId,
    instructions: typeof body.instructions === 'string' ? body.instructions : null,
    metadata: body.metadata,
  });

  // 建立响应通道
  let stopKeepalive = null;
  if (stream) {
    openSse(res);
    for (const evt of builder.begin()) sseWrite(res, evt.type, evt.payload);
    stopKeepalive = startKeepalive(res, KEEPALIVE_MS);
  }

  const emit = (evt) => {
    if (stream && !res.writableEnded) sseWrite(res, evt.type, evt.payload);
  };

  const ac = attachAbort(req, res);

  log.info(
    `→ responses id=${responseId} model=${model} stream=${stream} turns=${conversation.length} ${
      previousResponseId ? `prev=${previousResponseId}` : 'new'
    }`,
  );

  // ---- 执行 ----
  let result;
  try {
    result = await ctx.semaphore.run(() =>
      runUpstream(
        {
          messages: conversation,
          model,
          signal: ac.signal,
          timeoutMs: config.timeoutMs,
          temperature: body.temperature,
          topP: body.top_p,
          maxTokens: body.max_output_tokens,
          tools: body.tools,
          toolChoice: body.tool_choice,
          parallelToolCalls: body.parallel_tool_calls,
        },
        {
          onEvent: (upstreamEvent) => {
            for (const evt of builder.handle(upstreamEvent)) emit(evt);
          },
        },
      ),
    );
  } catch (err) {
    result = {
      structured: false,
      aborted: false,
      rawLines: [],
      stderr: err?.message || String(err),
    };
  }

  if (stopKeepalive) stopKeepalive();

  // ---- 判定结果 ----
  let status = 'completed';
  let error = null;
  let incompleteReason = null;

  if (result.killedBy === 'timeout' && builder.text) {
    // 已产出部分内容：按截断上报，客户端可保留已有文本
    status = 'incomplete';
    incompleteReason = 'timeout';
  } else if (result.aborted && result.killedBy !== 'timeout') {
    status = 'incomplete';
    incompleteReason = 'cancelled';
  } else if (!result.structured || result.killedBy === 'timeout') {
    // 超时且没有任何输出，等同于上游失败
    error = {
      code: 'upstream_error',
      message: (result.stderr || 'upstream request failed').slice(0, 2000),
    };
  }

  const { events, response } = builder.finish({ status, error, incompleteReason });

  // 保存会话：本轮完整 messages + 助手回复，供 previous_response_id 续接
  const assistantTurn = builder.text ? [{ role: 'assistant', content: builder.text }] : [];
  store.set(responseId, {
    model,
    text: builder.text,
    usage: builder.usage,
    response,
    messages: trimHistory([...conversation, ...assistantTurn], config.maxHistoryTurns),
    inputItems: Array.isArray(body.input) ? body.input : [],
  });

  if (!stream) {
    if (response.status === 'failed') {
      const message = response.error?.message || 'upstream request failed';
      log.error(`← responses id=${responseId} failed: ${message.slice(0, 300)}`);
      return sendJson(res, 502, {
        error: { message, type: 'api_error', param: null, code: response.error?.code || null },
      });
    }
    log.info(
      `← responses id=${responseId} status=${response.status} out_chars=${builder.text.length} tokens=${response.usage.total_tokens}`,
    );
    return sendJson(res, 200, response);
  }

  for (const evt of events) emit(evt);
  res.end();
  log.info(
    `← responses id=${responseId} status=${response.status} out_chars=${builder.text.length} tokens=${response.usage.total_tokens}`,
  );
}
