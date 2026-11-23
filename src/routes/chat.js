// POST /v1/chat/completions —— OpenAI Chat Completions 兼容实现（直接透传到上游）
import { config, resolveModel } from '../config.js';
import { runUpstream } from '../upstream.js';
import { normalizeChatMessages } from '../messages.js';
import { ChatAccumulator } from '../chat-builder.js';
import {
  attachAbort,
  genId,
  log,
  now,
  openSse,
  sendJson,
  sseJson,
  startKeepalive,
} from '../util.js';

const KEEPALIVE_MS = 15000;

/** 把上游 finish_reason 映射成 Chat Completions 的取值 */
function mapFinishReason({ raw, hasToolCalls, truncated }) {
  if (truncated || raw === 'length') return 'length';
  if (raw === 'content_filter') return 'content_filter';
  if (hasToolCalls) return 'tool_calls';
  return 'stop';
}

function invalidParam(message, param) {
  return {
    error: {
      message,
      type: 'invalid_request_error',
      param,
      code: null,
    },
  };
}

export async function handleChatCompletions(req, res, body, ctx) {
  if (!body || !Array.isArray(body.messages)) {
    return sendJson(res, 400, invalidParam("Missing required parameter: 'messages'", 'messages'));
  }

  // n > 1 需要多候选累积，当前不支持时显式报错，避免静默只返回一条
  if (body.n != null && Number(body.n) !== 1) {
    return sendJson(res, 400, invalidParam('Only n=1 is supported by this bridge', 'n'));
  }

  // logprobs 无法在本桥接里完整回传，显式拒绝而不是返回 null
  if (body.logprobs === true || Number(body.top_logprobs) > 0) {
    return sendJson(
      res,
      400,
      invalidParam(
        'logprobs is not supported by this bridge',
        body.logprobs === true ? 'logprobs' : 'top_logprobs',
      ),
    );
  }

  const stream = body.stream === true || body.stream === 'true';
  const model = resolveModel(body.model);
  const responseId = genId('chatcmpl');
  const createdAt = now();

  // 完全信任客户端传入的 messages：不裁剪、不重排
  const messages = normalizeChatMessages(body.messages);
  if (messages.length === 0) {
    return sendJson(res, 400, invalidParam('No usable message content found in messages', 'messages'));
  }

  const accumulator = new ChatAccumulator({
    id: responseId,
    model,
    createdAt,
  });

  let stopKeepalive = null;
  if (stream) {
    openSse(res);
    sseJson(res, {
      id: responseId,
      object: 'chat.completion.chunk',
      created: createdAt,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    });
    stopKeepalive = startKeepalive(res, KEEPALIVE_MS);
  }

  const ac = attachAbort(req, res);

  const pushChunk = (delta) => {
    if (!stream || res.writableEnded || !delta) return;
    sseJson(res, {
      id: responseId,
      object: 'chat.completion.chunk',
      created: createdAt,
      model,
      choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
    });
  };

  const pushReasoningChunk = (delta) => {
    if (!stream || res.writableEnded || !delta) return;
    sseJson(res, {
      id: responseId,
      object: 'chat.completion.chunk',
      created: createdAt,
      model,
      choices: [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }],
    });
  };

  // 上游工具调用按 index 分片下发，这里保持 OpenAI 的增量语义
  const streamToolIds = new Map();
  const pushToolCallDelta = (part) => {
    if (!stream || res.writableEnded) return;
    const index = Number.isInteger(part.index) ? part.index : streamToolIds.size;
    const first = !streamToolIds.has(index);
    if (first) streamToolIds.set(index, part.id || genId('call'));

    const fn = {};
    if (part.name) fn.name = part.name;
    if (part.arguments) fn.arguments = part.arguments;

    const call = { index, function: fn };
    if (part.id) call.id = part.id;
    else if (first) call.id = streamToolIds.get(index);
    if (first) call.type = 'function';

    sseJson(res, {
      id: responseId,
      object: 'chat.completion.chunk',
      created: createdAt,
      model,
      choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }],
    });
  };

  let result;
  try {
    result = await ctx.semaphore.run(() =>
      runUpstream(
        {
          messages,
          model,
          signal: ac.signal,
          timeoutMs: config.timeoutMs,
          temperature: body.temperature,
          topP: body.top_p,
          maxTokens: body.max_completion_tokens ?? body.max_tokens,
          stop: body.stop,
          presencePenalty: body.presence_penalty,
          frequencyPenalty: body.frequency_penalty,
          seed: body.seed,
          logitBias: body.logit_bias,
          user: body.user,
          responseFormat: body.response_format,
          tools: body.tools,
          toolChoice: body.tool_choice,
          parallelToolCalls: body.parallel_tool_calls,
        },
        {
          onEvent: (upstreamEvent) => {
            if (upstreamEvent.type === 'tool_call_delta') {
              pushToolCallDelta(upstreamEvent.part || {});
              return;
            }
            const delta = accumulator.handle(upstreamEvent);
            if (delta.reasoning) pushReasoningChunk(delta.reasoning);
            if (delta.content) pushChunk(delta.content);
          },
        },
      ),
    );
  } catch (err) {
    result = {
      structured: false,
      rawLines: [],
      stderr: err?.message || String(err),
      aborted: false,
    };
  }

  if (stopKeepalive) stopKeepalive();

  // 客户端主动断开：上游已取消，没必要再写响应
  if (result.aborted && result.killedBy !== 'timeout') {
    if (stream && !res.writableEnded) res.end();
    return;
  }

  const timedOut = result.killedBy === 'timeout';
  const hasOutput = accumulator.text.length > 0 || accumulator.reasoning.length > 0;
  const truncated = timedOut && hasOutput;
  // 超时但已生成部分内容时按截断处理，保留已有文本；否则视为上游失败
  const failed = !result.structured && !truncated;
  if (failed) {
    const message = (result.stderr || 'upstream request failed').slice(0, 2000);
    log.error(`← chat failed: ${message.slice(0, 300)}`);
    if (stream) {
      sseJson(res, { error: { message, type: 'api_error', code: 'upstream_error' } });
      // 明确结束标记，避免简易客户端一直等 [DONE]
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    return sendJson(res, 502, {
      error: { message, type: 'api_error', param: null, code: 'upstream_error' },
    });
  }

  const usage = accumulator.usage;
  const toolCalls = accumulator.toolCalls;
  const finishReason = mapFinishReason({
    raw: accumulator.finishReason,
    hasToolCalls: toolCalls.length > 0,
    truncated,
  });
  // finish_reason 无法区分「超时截断」和「token 上限」，额外给出明确原因
  const incomplete = timedOut ? 'timeout' : accumulator.finishReason === 'length' ? 'max_tokens' : null;

  if (stream) {
    sseJson(res, {
      id: responseId,
      object: 'chat.completion.chunk',
      created: createdAt,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage,
      ...(incomplete ? { bridge_incomplete: incomplete } : {}),
    });
    res.write('data: [DONE]\n\n');
    res.end();
    log.info(`← chat id=${responseId} stream done chars=${accumulator.text.length}`);
    return;
  }

  const messagePayload = {
    role: 'assistant',
    content: accumulator.text || (toolCalls.length > 0 ? null : ''),
  };
  if (accumulator.reasoning) messagePayload.reasoning_content = accumulator.reasoning;
  if (toolCalls.length > 0) {
    messagePayload.tool_calls = toolCalls.map((call) => ({
      id: call.call_id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));
  }

  log.info(`← chat id=${responseId} chars=${accumulator.text.length} tool_calls=${toolCalls.length}`);
  return sendJson(res, 200, {
    id: responseId,
    object: 'chat.completion',
    created: createdAt,
    model,
    choices: [
      {
        index: 0,
        message: messagePayload,
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage,
    ...(incomplete ? { bridge_incomplete: incomplete } : {}),
  });
}
