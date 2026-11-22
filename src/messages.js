// 把 OpenAI Responses API 的 input 转成上游可接受的标准 messages 数组
//
// 与旧版「压平成一条提示词」不同：直连上游可以直接用多角色 message 列表，
// 模型对 system / assistant 的区分更准确，也更省 token。

/** 从 Responses 的 content 里抽取纯文本 */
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
 * 把 Responses 的 input（string 或 item 数组）转成 messages。
 * @returns {{messages: Array<{role:string, content:string}>, warnings: string[]}}
 */
export function toMessages(input, instructions) {
  const warnings = [];
  const messages = [];

  if (typeof instructions === 'string' && instructions.trim()) {
    messages.push({ role: 'system', content: instructions.trim() });
  }

  const push = (role, text) => {
    if (!text) return;
    const mapped = ROLE_MAP[role] || 'user';
    // 连续同角色消息合并，避免部分网关对重复 role 的处理差异
    const last = messages[messages.length - 1];
    if (last && last.role === mapped) {
      last.content += '\n\n' + text;
      return;
    }
    messages.push({ role: mapped, content: text });
  };

  const visit = (item) => {
    if (item == null) return;
    if (typeof item === 'string') return push('user', item);

    // 工具执行结果回灌：上游没有 tool 角色的通用约定，用 user 承载并标注来源
    if (item.type === 'function_call_output') {
      const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
      return push(
        'user',
        `<tool_result call_id="${item.call_id || ''}">\n${output}\n</tool_result>`,
      );
    }

    // 客户端回放历史里的工具调用
    if (item.type === 'function_call') {
      return push(
        'assistant',
        `<tool_call name="${item.name || ''}" call_id="${item.call_id || ''}">${
          item.arguments || ''
        }</tool_call>`,
      );
    }

    if (item.type === 'reasoning') return;

    if (typeof item.content === 'string' || Array.isArray(item.content)) {
      const text = extractText(item.content);
      if (text) return push(item.role || 'user', text);
      return;
    }

    if (typeof item.text === 'string') push(item.role || 'user', item.text);
  };

  if (Array.isArray(input)) input.forEach(visit);
  else if (typeof input === 'object') visit(input);
  else visit(String(input ?? ''));

  if (messages.length === 0) {
    warnings.push('empty input, sending empty user message');
    messages.push({ role: 'user', content: '' });
  }

  return { messages, warnings };
}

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
