const READ_TOOLS = new Set([
  'read',
  'read_image',
  'working_directory',
  'session_event_read',
  'list_subagent_models',
]);

const EDIT_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
]);

const SEARCH_TOOLS = new Set([
  'glob',
  'grep',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
]);

const EXECUTE_TOOLS = new Set([
  'bash',
  'pwsh',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_list',
  'terminal_close',
  'terminal_signal',
  'job_list',
  'job_output',
  'job_kill',
  'office_convert',
  'office_recalculate',
  'office_render',
]);

const FETCH_TOOLS = new Set([
  'web_fetch',
  'web_search',
]);

/**
 * Map a DSH tool name (built-in, PTC, or community plugin) to ACP ToolKind.
 */
export function classifyToolKind(toolName) {
  const lower = String(toolName || '').toLowerCase();
  if (READ_TOOLS.has(lower)) return 'read';
  if (EDIT_TOOLS.has(lower)) return 'edit';
  if (SEARCH_TOOLS.has(lower)) return 'search';
  if (EXECUTE_TOOLS.has(lower)) return 'execute';
  if (FETCH_TOOLS.has(lower)) return 'fetch';

  if (lower.includes('read') || lower.includes('view') || lower.includes('snapshot') || lower.includes('recall')) return 'read';
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('replace')) return 'edit';
  if (lower.includes('grep') || lower.includes('glob') || lower.includes('search') || lower.includes('find') || lower.includes('list')) return 'search';
  if (lower.includes('bash') || lower.includes('pwsh') || lower.includes('shell') || lower.includes('exec') || lower.includes('terminal') || lower.includes('ptc') || lower.includes('run')) return 'execute';
  if (lower.includes('fetch') || lower.includes('http') || lower.includes('web')) return 'fetch';
  return 'other';
}

export function parseToolArguments(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function extractLocations(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  const candidate = rawInput.file_path ?? rawInput.filePath ?? rawInput.path ?? rawInput.target_file ?? rawInput.targetPath;
  if (typeof candidate !== 'string' || !candidate.trim()) return undefined;
  const line = typeof rawInput.line === 'number' && Number.isSafeInteger(rawInput.line) ? rawInput.line : undefined;
  return [{ path: candidate, ...(line !== undefined ? { line } : {}) }];
}

function formatToolTitle(toolName, rawInput) {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const target = rawInput.file_path ?? rawInput.filePath ?? rawInput.path ?? rawInput.pattern ?? rawInput.query;
    if (typeof target === 'string' && target.trim().length > 0) {
      const compact = target.length > 80 ? `...${target.slice(-77)}` : target;
      return `${toolName}: ${compact}`;
    }
    if (typeof rawInput.command === 'string' && rawInput.command.trim().length > 0) {
      const firstLine = rawInput.command.trim().split(/\r?\n/, 1)[0];
      const compact = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
      return `${toolName}: ${compact}`;
    }
  }
  return toolName;
}

export function toolCallUpdate(event) {
  const { callId, name, arguments: rawArgs } = event.data;
  const rawInput = parseToolArguments(rawArgs);
  const locations = extractLocations(rawInput);
  return {
    sessionUpdate: 'tool_call',
    toolCallId: callId,
    title: formatToolTitle(name, rawInput),
    kind: classifyToolKind(name),
    status: 'in_progress',
    rawInput,
    ...(locations ? { locations } : {}),
    _meta: {
      'x.ai/tool': { name },
      goose: {
        toolCall: {
          toolName: name,
        },
      },
    },
  };
}

export async function toolResultUpdate(ctx, event, assistantBlockToAcp) {
  const message = event.data.message;
  const content = [];
  const textParts = [];
  for (const block of message.content ?? []) {
    if (block.type === 'text' && block.text.length > 0) {
      textParts.push(block.text);
    }
    const converted = await assistantBlockToAcp(ctx, block);
    if (converted !== undefined) {
      content.push({ type: 'content', content: converted });
    }
  }
  const combinedText = textParts.join('\n');
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: message.toolCallId,
    status: message.isError === true ? 'failed' : 'completed',
    content,
    ...(combinedText ? { rawOutput: { stdout: combinedText, exitCode: message.isError === true ? 1 : 0 } } : {}),
  };
}

export function usageUpdate(ctx, session, event) {
  if (event.data.usage === undefined) return undefined;
  const size = session.requestContext()?.contextWindow;
  const meter = ctx.get('tokenMeter');
  if (size === undefined || meter === undefined) return undefined;
  return {
    sessionUpdate: 'usage_update',
    used: meter.measure(session).totalTokens,
    size,
  };
}

/**
 * Convert committed assistant message to ACP updates, skipping text/reasoning blocks
 * that were already streamed live via agent/assistant-stream.
 */
export async function assistantUpdates(ctx, session, event, assistantBlockToAcp, options = {}) {
  const { skipStreamedText = false, skipStreamedReasoning = false, includeUsage = true } = options;
  const updates = [];
  for (const block of event.data.message.content ?? []) {
    if (block.type === 'reasoning') {
      if (!skipStreamedReasoning && block.text.length > 0) {
        updates.push({
          sessionUpdate: 'agent_thought_chunk',
          messageId: event.data.message.id,
          content: { type: 'text', text: block.text },
        });
      }
      continue;
    }
    if (block.type === 'text' && skipStreamedText) {
      continue;
    }
    const content = await assistantBlockToAcp(ctx, block);
    if (content !== undefined) {
      updates.push({
        sessionUpdate: 'agent_message_chunk',
        messageId: event.data.message.id,
        content,
      });
    }
  }
  if (includeUsage) {
    const usage = usageUpdate(ctx, session, event);
    if (usage !== undefined) updates.push(usage);
  }
  return updates;
}
