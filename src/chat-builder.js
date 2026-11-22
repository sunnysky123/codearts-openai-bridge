// 把上游 SSE 事件累积成 Chat Completions 需要的文本、用量与工具调用
import { genId } from './util.js';

const EMPTY_USAGE = () => ({
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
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
    this.emitted = ''; // 已下发的前缀，用于把累计全文差分出增量
    this.usage = EMPTY_USAGE();
    // 本轮上游返回的 function_call，供 Chat Completions 的 tool_calls 使用
    this.toolCalls = [];
    this.incompleteReason = null;
  }

  /**
   * 处理一条上游事件。
   * @returns {string} 新增的文本增量（无文本时为 ''）
   */
  handle(evt) {
    if (!evt || typeof evt !== 'object') return '';
    const part = evt.part || {};

    switch (evt.type) {
      case 'text':
        return this.#onText(part);
      case 'tool_call':
        this.#onToolCall(part);
        return '';
      case 'step_finish':
        this.#onStepFinish(part);
        return '';
      default:
        return '';
    }
  }

  #onText(part) {
    const text = typeof part.text === 'string' ? part.text : '';
    if (!text) return '';

    // 上游的 text 事件可能是增量，也可能是同一 part 的累计快照，两种都要兼容
    let delta;
    if (text.startsWith(this.emitted)) {
      delta = text.slice(this.emitted.length);
    } else if (text === this.textAll) {
      delta = '';
    } else {
      delta = text; // 内容被改写：整体补发
    }

    if (!delta) return '';
    this.emitted = text;
    this.textAll += delta;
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

    // 上游 reason=length 表示输出被 max_tokens 截断
    this.incompleteReason = part.reason === 'length' ? 'max_output_tokens' : null;
  }

  get text() {
    return this.textAll;
  }
}
