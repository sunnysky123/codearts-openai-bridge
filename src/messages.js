// 把客户端的消息内容规整成上游可接受的标准 messages 数组
//
// 直连上游可以直接用多角色 message 列表，模型对 system / assistant 的区分更准确，
// 也更省 token。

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
        case 'input_text':
        case 'output_text':
        case 'text':
          parts.push(part.text ?? '');
          break;
        case 'input_image': {
          const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
          parts.push(`[image omitted: ${url || 'unknown'}]`);
          break;
        }
        case 'input_file':
          parts.push(`[file omitted: ${part.filename || part.file_id || 'unknown'}]`);
          break;
        case 'refusal':
          parts.push(part.refusal ?? '');
          break;
        default:
          if (typeof part.text === 'string') parts.push(part.text);
      }
    }
    return parts.filter((p) => p !== '').join('\n');
  }

  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    return extractText([content]);
  }

  return String(content);
}

const ROLE_MAP = {
  system: 'system',
  developer: 'system',
  user: 'user',
  assistant: 'assistant',
};

/**
 * 历史裁剪：保留 system，其余只留最近 maxTurns 条，避免上下文无限增长。
 */
export function trimHistory(messages, maxTurns) {
  if (!Number.isFinite(maxTurns) || maxTurns <= 0 || messages.length <= maxTurns + 1) {
    return messages;
  }
  const systems = messages.filter((m) => m.role === 'system');
  const rest = messages.filter((m) => m.role !== 'system');
  return [...systems, ...rest.slice(-maxTurns)];
}

/** 标准化客户端直接传来的 chat messages（/v1/chat/completions） */
export function normalizeChatMessages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const role = ROLE_MAP[m.role] || 'user';

    // assistant 的 tool_calls 往往没有 content，需要转换成文本回灌，否则整条丢失
    const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    const callText = toolCalls
      .map(
        (call) =>
          `<tool_call name="${call?.function?.name || ''}" call_id="${call?.id || ''}">${
            typeof call?.function?.arguments === 'string'
              ? call.function.arguments
              : JSON.stringify(call?.function?.arguments ?? '')
          }</tool_call>`,
      )
      .join('\n');

    const text = typeof m.content === 'string' ? m.content : extractText(m.content);
    const merged = [text, callText].filter(Boolean).join('\n');
    if (!merged) continue;
    out.push({ role, content: merged });
  }
  return out;
}
