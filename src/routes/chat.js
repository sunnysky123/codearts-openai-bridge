// POST /v1/chat/completions —— 兼容只支持 Chat Completions 的客户端（直接透传到上游）
import { config, resolveModel } from '../config.js';
import { runUpstream } from '../upstream.js';
import { normalizeChatMessages, trimHistory } from '../messages.js';
import { ResponseBuilder } from '../response-builder.js';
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

export async function handleChatCompletions(req, res, body, ctx) {
  if (!body || !Array.isArray(body.messages)) {
    return sendJson(res, 400, {
      error: {
        message: "Missing required parameter: 'messages'",
        type: 'invalid_request_error',
        param: 'messages',
        code: null,
      },
    });
  }

  const stream = body.stream === true;
  const model = resolveModel(body.model);
  const responseId = genId('chatcmpl');
  const createdAt = now();

  const messages = trimHistory(normalizeChatMessages(body.messages), config.maxHistoryTurns);
  if (messages.length === 0) {
    return sendJson(res, 400, {
      error: {
        message: 'No usable message content found in messages',
        type: 'invalid_request_error',
        param: 'messages',
        code: null,
      },
    });
  }

  const builder = new ResponseBuilder({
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

  const pushToolCalls = (calls) => {
    if (!stream || res.writableEnded || !calls.length) return;
    sseJson(res, {
      id: responseId,
      object: 'chat.completion.chunk',
      created: createdAt,
      model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.call_id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          },
          finish_reason: null,
        },
      ],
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
          maxTokens: body.max_tokens,
          tools: body.tools,
          toolChoice: body.tool_choice,
          parallelToolCalls: body.parallel_tool_calls,
        },
        {
          onEvent: (upstreamEvent) => {
            for (const evt of builder.handle(upstreamEvent)) {
              if (evt.type === 'response.output_text.delta') pushChunk(evt.payload.delta);
            }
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
  const truncated = timedOut && builder.text.length > 0;
  // 超时但已生成部分内容时按截断处理，保留已有文本；否则视为上游失败
  const failed = !result.structured && !truncated;
  if (failed) {
    const message = (result.stderr || 'upstream request failed').slice(0, 2000);
    log.error(`← chat failed: ${message.slice(0, 300)}`);
    if (stream) {
      sseJson(res, { error: { message, type: 'api_error', code: 'upstream_error' } });
      res.end();
      return;
    }
    return sendJson(res, 502, {
      error: { message, type: 'api_error', param: null, code: 'upstream_error' },
    });
  }

  const usage = {
    prompt_tokens: builder.usage.input_tokens,
    completion_tokens: builder.usage.output_tokens + builder.usage.output_tokens_details.reasoning_tokens,
    total_tokens: builder.usage.total_tokens,
  };

  // 上游工具调用在 step_finish 前一次性下发，这里按 chat 语义补发 delta
  const toolCalls = builder.toolCalls;
  if (toolCalls.length > 0) pushToolCalls(toolCalls);
  const finishReason =
    truncated || builder.incompleteReason === 'max_output_tokens'
      ? 'length'
      : toolCalls.length > 0
        ? 'tool_calls'
        : 'stop';

  if (stream) {
    sseJson(res, {
      id: responseId,
      object: 'chat.completion.chunk',
      created: createdAt,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage,
    });
    res.write('data: [DONE]\n\n');
    res.end();
    log.info(`← chat id=${responseId} stream done chars=${builder.text.length}`);
    return;
  }

  const messagePayload = { role: 'assistant', content: builder.text || (toolCalls.length > 0 ? null : '') };
  if (toolCalls.length > 0) {
    messagePayload.tool_calls = toolCalls.map((call) => ({
      id: call.call_id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));
  }

  log.info(`← chat id=${responseId} chars=${builder.text.length} tool_calls=${toolCalls.length}`);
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
  });
}
