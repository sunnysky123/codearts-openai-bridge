// 把 CodeArts CLI 的 NDJSON 事件累积成 OpenAI Responses API 的 response 对象与事件流
import { genId } from './util.js';

const EMPTY_USAGE = () => ({
  input_tokens: 0,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 0,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 0,
});

export class ResponseBuilder {
  /**
   * @param {object} opts
   * @param {string} opts.id response id
   * @param {string} opts.model 对外展示的模型名
   * @param {number} opts.createdAt 秒级时间戳
   * @param {string|null} [opts.previousResponseId]
   * @param {string|null} [opts.instructions]
   * @param {object} [opts.metadata]
   */
  constructor(opts) {
    this.id = opts.id;
    this.model = opts.model;
    this.createdAt = opts.createdAt;
    this.previousResponseId = opts.previousResponseId ?? null;
    this.instructions = opts.instructions ?? null;
    this.metadata = opts.metadata && typeof opts.metadata === 'object' ? { ...opts.metadata } : {};

    this.seq = 0;
    this.items = []; // 已产出的 output item（内部结构）
    this.message = null; // 当前进行中的 message item
    this.usage = EMPTY_USAGE();
    this.textAll = '';
    this.incompleteReason = null;
    this.toolCalls = []; // 本轮的 function_call（供 /v1/chat/completions 使用）
  }

  // ---------- 事件构造 ----------

  #evt(type, payload) {
    this.seq += 1;
    return { type, payload: { ...payload, sequence_number: this.seq } };
  }

  // ---------- 生命周期 ----------

  begin() {
    const events = [];
    events.push(this.#evt('response.created', { response: this.snapshot('in_progress') }));
    events.push(this.#evt('response.in_progress', { response: this.snapshot('in_progress') }));
    return events;
  }

  /** 处理一条 CLI 事件，返回需要下发的事件数组 */
  handle(cliEvent) {
    if (!cliEvent || typeof cliEvent !== 'object') return [];
    const part = cliEvent.part || {};

    switch (cliEvent.type) {
      case 'text':
        return this.#onText(part);
      case 'tool_call':
        return this.#onToolCall(part);
      case 'step_finish':
        this.#onStepFinish(part);
        return [];
      default:
        return [];
    }
  }

  /** 上游的 tool_calls（流式累积后一次性下发）→ Responses 的 function_call item */
  #onToolCall(part) {
    const callId = part.callID || genId('call');
    const name = part.tool || 'unknown';
    // OpenAI 规范要求 arguments 为 JSON 字符串；上游可能返回空串，兜底为 {}
    let args;
    if (typeof part.arguments === 'string') {
      args = part.arguments.trim() ? part.arguments : '{}';
    } else {
      args = JSON.stringify(part.arguments ?? {});
    }

    this.toolCalls.push({ call_id: callId, name, arguments: args });

    const events = [];
    // 工具调用与文本属于不同 output item，先收尾已产出的 message
    this.#closeMessage(events);

    const item = {
      id: genId('fc'),
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name,
      arguments: args,
    };
    const outputIndex = this.items.length;
    this.items.push({ kind: 'function_call', item });
    events.push(this.#evt('response.output_item.added', { output_index: outputIndex, item }));
    events.push(this.#evt('response.output_item.done', { output_index: outputIndex, item }));
    return events;
  }

  #onText(part) {
    const text = typeof part.text === 'string' ? part.text : '';
    if (!text) return [];

    const events = [];
    const message = this.#ensureMessage(events);
    const partId = part.id || `p${message.content.length}`;

    let slot = message.content.find((c) => c.cliPartId === partId);
    if (!slot) {
      slot = { cliPartId: partId, text: '', emitted: '' };
      message.content.push(slot);
      events.push(
        this.#evt('response.content_part.added', {
          item_id: message.id,
          output_index: message.outputIndex,
          content_index: message.content.length - 1,
          part: { type: 'output_text', text: '', annotations: [] },
        }),
      );
    }

    // CLI 的 text 事件可能是增量，也可能是同一 part 的累计快照，两种都要兼容
    let delta;
    if (text.startsWith(slot.emitted)) {
      delta = text.slice(slot.emitted.length);
    } else if (text === slot.text) {
      delta = '';
    } else {
      delta = text; // 内容被改写：整体补发
    }

    slot.text = text;
    if (!delta) return events;

    slot.emitted = text;
    this.textAll += delta;

    const contentIndex = message.content.indexOf(slot);
    events.push(
      this.#evt('response.output_text.delta', {
        item_id: message.id,
        output_index: message.outputIndex,
        content_index: contentIndex,
        delta,
        logprobs: [],
      }),
    );
    return events;
  }

  #onStepFinish(part) {
    const tokens = part.tokens || {};
    const cache = tokens.cache || {};
    const input = Number(tokens.input) || 0;
    const output = Number(tokens.output) || 0;
    const reasoning = Number(tokens.reasoning) || 0;
    const cacheRead = Number(cache.read) || 0;
    const cacheWrite = Number(cache.write) || 0;

    // input 取最后一次 step（它已包含完整上下文），output 累加各 step
    this.usage.input_tokens = input + cacheRead + cacheWrite;
    this.usage.input_tokens_details.cached_tokens = cacheRead;
    this.usage.output_tokens += output;
    this.usage.output_tokens_details.reasoning_tokens += reasoning;
    this.usage.total_tokens =
      this.usage.input_tokens +
      this.usage.output_tokens +
      this.usage.output_tokens_details.reasoning_tokens;

    // 上游 reason=length 表示输出被 max_tokens 截断，应上报 incomplete
    this.incompleteReason = part.reason === 'length' ? 'max_output_tokens' : null;
  }

  #ensureMessage(events) {
    if (this.message) return this.message;
    const item = {
      id: genId('msg'),
      outputIndex: this.items.length,
      status: 'in_progress',
      content: [],
    };
    this.items.push({ kind: 'message', ref: item });
    this.message = item;
    events.push(
      this.#evt('response.output_item.added', {
        output_index: item.outputIndex,
        item: {
          id: item.id,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [],
        },
      }),
    );
    return item;
  }

  #closeMessage(events) {
    const message = this.message;
    if (!message) return;

    message.content.forEach((slot, index) => {
      events.push(
        this.#evt('response.output_text.done', {
          item_id: message.id,
          output_index: message.outputIndex,
          content_index: index,
          text: slot.text,
          logprobs: [],
        }),
      );
      events.push(
        this.#evt('response.content_part.done', {
          item_id: message.id,
          output_index: message.outputIndex,
          content_index: index,
          part: { type: 'output_text', text: slot.text, annotations: [] },
        }),
      );
    });

    message.status = 'completed';
    events.push(
      this.#evt('response.output_item.done', {
        output_index: message.outputIndex,
        item: this.#serializeMessage(message),
      }),
    );
    this.message = null;
  }

  #serializeMessage(message) {
    return {
      id: message.id,
      type: 'message',
      status: message.status,
      role: 'assistant',
      content: message.content.map((slot) => ({
        type: 'output_text',
        text: slot.text,
        annotations: [],
      })),
    };
  }

  /** 生成最终 response 对象 */
  snapshot(status, error = null) {
    const output = this.items.map((entry) =>
      entry.kind === 'function_call' ? entry.item : this.#serializeMessage(entry.ref),
    );

    const metadata = { ...this.metadata };

    return {
      id: this.id,
      object: 'response',
      created_at: this.createdAt,
      status,
      background: false,
      error,
      incomplete_details: status === 'incomplete' ? { reason: this.incompleteReason || 'other' } : null,
      instructions: this.instructions,
      max_output_tokens: null,
      max_tool_calls: null,
      model: this.model,
      output,
      parallel_tool_calls: true,
      previous_response_id: this.previousResponseId,
      prompt_cache_key: null,
      reasoning: { effort: null, summary: null },
      safety_identifier: null,
      service_tier: 'default',
      store: true,
      temperature: null,
      text: { format: { type: 'text' } },
      tool_choice: 'auto',
      tools: [],
      top_logprobs: 0,
      top_p: null,
      truncation: 'disabled',
      usage: this.usage,
      user: null,
      metadata: Object.keys(metadata).length > 0 ? metadata : null,
    };
  }

  /** 收尾：关闭未完成 item，返回终止事件 */
  finish({ status = 'completed', error = null, incompleteReason = null } = {}) {
    const events = [];
    this.#closeMessage(events);

    // 完全没有输出时补一个空 message，保证 output 数组语义正确
    if (this.items.length === 0) {
      const message = this.#ensureMessage(events);
      message.status = 'completed';
      events.push(
        this.#evt('response.output_item.done', {
          output_index: message.outputIndex,
          item: this.#serializeMessage(message),
        }),
      );
      this.message = null;
    }

    if (error) {
      // 已确认失败时不再上报「截断」，避免 incomplete_details 与 error 同时出现
      this.incompleteReason = null;
    } else if (incompleteReason) {
      this.incompleteReason = incompleteReason;
    }

    const truncated = !error && this.incompleteReason === 'max_output_tokens';
    const finalStatus = error ? 'failed' : truncated ? 'incomplete' : status;
    const response = this.snapshot(finalStatus, error);

    if (finalStatus === 'failed') {
      events.push(this.#evt('response.failed', { response }));
    } else if (finalStatus === 'incomplete') {
      events.push(this.#evt('response.incomplete', { response }));
    } else {
      events.push(this.#evt('response.completed', { response }));
    }

    return { events, response };
  }

  get text() {
    return this.textAll;
  }
}
