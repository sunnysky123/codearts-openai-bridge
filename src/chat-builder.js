// 把上游 SSE 事件累积成 Chat Completions 需要的文本、推理内容、用量与工具调用
import { genId } from './util.js';

const EMPTY_USAGE = () => ({
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  prompt_tokens_details: { cached_tokens: 0 },
  completion_tokens_details: { reasoning_tokens: 0 },
});

export class ChatAccumulator {
  /**
   * @param {object} opts
   * @param {string} opts.id 对外展示的 chatcmpl id
   * @param {string} opts.model 对外展示的模型名
   * @param {number} opts.createdAt 秒级时间戳
   */
  constructor({ id, model, createdAt }) {
    this.id = id;
    this.model = model;
    this.createdAt = createdAt;

    this.textAll = '';
    this.emitted = ''; // 已下发的正文前缀，用于把累计全文差分出增量
    this.reasoningAll = '';
    this.reasoningEmitted = ''; // 已下发的推理前缀

    this.usage = EMPTY_USAGE();
    // 本轮上游返回的 function_call，供 Chat Completions 的 tool_calls 使用
    this.toolCalls = [];
    this.finishReason = null;
  }

  /**
   * 处理一条上游事件。
   * @returns {{content?: string, reasoning?: string}} 新增的正文 / 推理增量
   */
  handle(evt) {
    if (!evt || typeof evt !== 'object') return {};
    const part = evt.part || {};

    switch (evt.type) {
      case 'text':
        return { content: this.#diff(part.text, 'textAll', 'emitted') };
      case 'reasoning':
        return { reasoning: this.#diff(part.text, 'reasoningAll', 'reasoningEmitted') };
      case 'tool_call':
        this.#onToolCall(part);
        return {};
      case 'step_finish':
        this.#onStepFinish(part);
        return {};
      default:
        return {};
    }
  }

  /**
   * 上游的 text 事件可能是增量，也可能是同一 part 的累计快照，两种都要兼容。
   * @param {unknown} text
   * @param {'textAll'|'reasoningAll'} allKey
   * @param {'emitted'|'reasoningEmitted'} emittedKey
   */
  #diff(text, allKey, emittedKey) {
    if (typeof text !== 'string' || !text) return '';

    const emitted = this[emittedKey];
    const all = this[allKey];
    let delta;
    if (text.startsWith(emitted)) {
      delta = text.slice(emitted.length);
    } else if (text === all) {
      delta = '';
    } else {
      delta = text; // 内容被改写：整体补发
    }

    if (!delta) return '';
    this[emittedKey] = text;
    this[allKey] += delta;
    return delta;
  }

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
    this.usage.prompt_tokens = input + cacheRead + cacheWrite;
    this.usage.completion_tokens += output + reasoning;
    this.usage.total_tokens = this.usage.prompt_tokens + this.usage.completion_tokens;
    this.usage.prompt_tokens_details.cached_tokens = cacheRead;
    this.usage.completion_tokens_details.reasoning_tokens += reasoning;

    this.finishReason = typeof part.reason === 'string' && part.reason ? part.reason : null;
  }

  get text() {
    return this.textAll;
  }

  get reasoning() {
    return this.reasoningAll;
  }
}
