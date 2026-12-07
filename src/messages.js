// 把客户端的 messages 原样规整成上游可接受的标准 Chat Completions 消息数组
//
// 原则：完全信任客户端传入的消息——不裁剪历史、不重排、不丢弃有效消息。
// 只做必要的格式收敛：content 分片抽成文本，tool_calls 结构校验，旧版 function 消息转文本。
import { config } from './config.js';
import { genId } from './util.js';

const ROLE_MAP = {
  system: 'system',
  developer: 'system',
  user: 'user',
  assistant: 'assistant',
  tool: 'tool',
};

/** 构造带 400 语义的错误，交给 server.js 统一输出 */
function badRequest(message, param) {
  return Object.assign(new Error(message), {
    statusCode: 400,
    type: 'invalid_request_error',
    param: param ?? null,
  });
}

/** 从 content（字符串或分片数组）里抽取纯文本 */
export function extractText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (part == null) continue;
      if (typeof part === 'string') {
        parts.push(part);
        continue;
      }
      switch (part.type) {
        case 'text':
        case 'input_text':
        case 'output_text':
          parts.push(part.text ?? '');
          break;
        case 'image_url':
        case 'input_image': {
          const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
          parts.push(`[image omitted: ${url || 'unknown'}]`);
          break;
        }
        case 'input_audio':
        case 'audio':
          parts.push('[audio omitted]');
          break;
        case 'file':
        case 'input_file': {
          const file = part.file && typeof part.file === 'object' ? part.file : part;
          parts.push(`[file omitted: ${file.filename || file.file_id || 'unknown'}]`);
          break;
        }
        case 'refusal':
          parts.push(part.refusal ?? '');
          break;
        default:
          if (typeof part.text === 'string') parts.push(part.text);
      }
    }
    // OpenAI 对多个文本分片是直接拼接，不插入分隔符
    return parts.filter((p) => p !== '').join('');
  }

  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    return extractText([content]);
  }

  return String(content);
}

/**
 * 把图片分片统一成 Chat Completions 的 { type:'image_url', image_url:{ url, detail? } }。
 * 兼容 image_url（string 或 {url,detail}）与 Responses 风格的 input_image。
 * 只有 file_id 没有 url 时无法转换，返回 null 交给调用方降级。
 */
function toVisionPart(part) {
  const src = part.image_url ?? part;
  let url = null;
  if (typeof src === 'string') url = src;
  else if (src && typeof src === 'object' && typeof src.url === 'string') url = src.url;

  if (!url) return null;

  const imageUrl = { url };
  const detail = (typeof src === 'object' && src?.detail) ?? part.detail;
  if (typeof detail === 'string' && detail) imageUrl.detail = detail;
  return { type: 'image_url', image_url: imageUrl };
}

/**
 * 保留 content 分片结构（用于视觉透传）。返回是否含图片，
 * 调用方据此决定是走分片还是退回纯文本。
 */
export function normalizeVisionParts(content) {
  const parts = [];
  let hasImage = false;

  for (const part of content) {
    if (part == null) continue;
    if (typeof part === 'string') {
      if (part) parts.push({ type: 'text', text: part });
      continue;
    }

    switch (part.type) {
      case 'text':
      case 'input_text':
      case 'output_text': {
        const text = part.text ?? '';
        if (text) parts.push({ type: 'text', text });
        break;
      }
      case 'image_url':
      case 'input_image': {
        hasImage = true;
        const image = toVisionPart(part);
        if (image) parts.push(image);
        else parts.push({ type: 'text', text: `[image omitted: ${part.file_id || 'unknown'}]` });
        break;
      }
      default: {
        const text = extractText([part]);
        if (text) parts.push({ type: 'text', text });
      }
    }
  }

  return { parts, hasImage };
}

/** 把 assistant.tool_calls 收敛成合法结构，缺失的 id 补齐，arguments 统一为字符串 */
function normalizeToolCalls(raw, msgIndex) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  raw.forEach((call, callIndex) => {
    if (!call || typeof call !== 'object') {
      throw badRequest(
        `messages[${msgIndex}].tool_calls[${callIndex}] must be an object`,
        `messages[${msgIndex}].tool_calls`,
      );
    }
    const fn = call.function;
    if (!fn || typeof fn !== 'object' || typeof fn.name !== 'string' || !fn.name) {
      throw badRequest(
        `messages[${msgIndex}].tool_calls[${callIndex}].function.name is required`,
        `messages[${msgIndex}].tool_calls`,
      );
    }
    let args;
    if (typeof fn.arguments === 'string') args = fn.arguments;
    else if (fn.arguments == null) args = '{}';
    else args = JSON.stringify(fn.arguments);

    out.push({
      id: typeof call.id === 'string' && call.id ? call.id : genId('call'),
      type: 'function',
      function: { name: fn.name, arguments: args },
    });
  });
  return out;
}

/**
 * 标准化客户端直接传来的 chat messages（/v1/chat/completions）。
 * 保留 assistant 的 tool_calls、tool 消息的 tool_call_id，以及消息上的 name 字段。
 * 遇到非法 role / 缺失字段时抛 400，而不是静默改写。
 */
export function normalizeChatMessages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];

  for (let i = 0; i < raw.length; i += 1) {
    const m = raw[i];
    if (!m || typeof m !== 'object') continue;

    const rawRole = typeof m.role === 'string' ? m.role : '';
    if (!rawRole) throw badRequest(`messages[${i}].role is required`, `messages[${i}].role`);

    // 旧版 function 消息没有 tool_call_id，用文本承载，避免整条丢失
    if (rawRole === 'function') {
      const text = typeof m.content === 'string' ? m.content : extractText(m.content);
      if (!text) continue;
      const name = typeof m.name === 'string' ? m.name : '';
      out.push({ role: 'user', content: `<tool_result name="${name}">\n${text}\n</tool_result>` });
      continue;
    }

    const role = ROLE_MAP[rawRole];
    if (!role) {
      throw badRequest(
        `messages[${i}].role must be one of system, developer, user, assistant, tool (got "${rawRole}")`,
        `messages[${i}].role`,
      );
    }

    let content = typeof m.content === 'string' ? m.content : extractText(m.content);

    // 视觉透传：保留 image_url 分片结构（而非压成文本占位），仅在开关打开且确实含图片时生效
    if (
      config.visionPassthrough &&
      Array.isArray(m.content) &&
      role !== 'assistant' &&
      role !== 'tool'
    ) {
      const { parts, hasImage } = normalizeVisionParts(m.content);
      if (hasImage) content = parts;
    }

    if (role === 'assistant') {
      const toolCalls = normalizeToolCalls(m.tool_calls, i);
      // 有工具调用时 content 允许为 null，符合 OpenAI 语义
      const message = { role, content: content === '' && toolCalls.length > 0 ? null : content };
      if (toolCalls.length > 0) message.tool_calls = toolCalls;
      // 既无文本也无工具调用的空 assistant 消息没有信息量
      if (message.content === '' && toolCalls.length === 0) continue;
      out.push(message);
      continue;
    }

    if (role === 'tool') {
      if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) {
        throw badRequest(`messages[${i}].tool_call_id is required for tool messages`, `messages[${i}].tool_call_id`);
      }
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content });
      continue;
    }

    const message = { role, content };
    if (typeof m.name === 'string' && m.name) message.name = m.name;
    out.push(message);
  }

  return out;
}
