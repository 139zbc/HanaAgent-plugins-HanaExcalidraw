const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const contextFields = ['agentName', 'agentId', 'sessionPath', 'callToken'];
const hasAny = (value, fields) => fields.some(key => Object.hasOwn(value, key));

// Hana supplies either a joined input or a call ID, arguments and host context.
// JSON is tool data only. It cannot supply host context or a call token.
export function normalizeToolCall(args, fields) {
  const objects = args.filter(record);
  const joined = objects.find(value => record(value.context) && hasAny(value, fields));
  if (joined) return joined;
  const envelope = objects.find(value => record(value.context));
  const context = envelope?.context ?? objects.find(value => hasAny(value, contextFields) && !hasAny(value, fields));
  const candidate = objects.find(value => hasAny(value, fields));
  if (candidate) return context ? { ...candidate, context } : candidate;
  const json = args.find(value => typeof value === 'string' && /^\s*[\[{]/.test(value));
  if (json !== undefined) {
    let parsed;
    try { parsed = JSON.parse(json); } catch { return null; }
    if (!record(parsed)) return null;
    delete parsed.context;
    return context ? { ...parsed, context } : parsed;
  }
  // An omitted argument list and an explicit empty object are valid defaults.
  // Never turn a malformed positional payload into a default board_create.
  if (!args.length) return {};
  const payload = args.find(value => record(value) && Object.keys(value).length === 0);
  if (!payload && args.some(value => !record(value))) return null;
  if (payload && args.some((value, i) => !record(value) && !(i === 0 && typeof value === 'string' && value.trim()))) return null;
  return context ? { context } : {};
}

function failure(code, reason, text) {
  return { content: [{ type: 'text', text }], details: { ok: false, code, reason } };
}

export function wrapBoardTool(tool) {
  const fields = Object.keys(tool.parameters?.properties ?? {});
  return {
    ...tool,
    invocationStyle: 'pi_tool',
    // Preserve execute.length === 1 for host dispatchers that inspect arity.
    async execute(args) {
      try {
        const input = normalizeToolCall(Array.from(arguments), fields);
        if (input === null) return failure('INVALID_ARGUMENT', 'invalid-argument', '工具参数需要 JSON 对象，请核对后重试。');
        return await tool.execute(input);
      } catch (err) {
        console.warn('[excalidraw] tool failed', tool.name, err?.code ?? 'unknown');
        if (/存在歧义/.test(err?.message)) return failure('AMBIGUOUS_BOARD', 'ambiguous-board', '同一画板对应多个文件，请先核对副本或硬链接。');
        return failure('TOOL_FAILED', 'tool-failed', '白板操作未能确认完成。请先重新读取画板，核对结果后再操作。');
      }
    },
  };
}
