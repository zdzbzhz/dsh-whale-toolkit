/**
 * DSH 事件 → 桌宠事件 JSON 的映射（从 whale-pet 的 bridge 搬来，插件内用）。
 *
 * 输入两类：
 *   ctx.on('agent/assistant-stream', ({ agent, frame }))
 *     frame.type start|chunk|end；chunk.type = reasoning-delta|text-delta|tool-call-delta|block-start|block-end|usage|finish
 *   ctx.on('session/event', (session, event))
 *     event.type = turn/start|turn/end|tool/call|tool/result|user/message|assistant/message|...
 *
 * 输出（一条一行 SSE data）：
 *   { t, type: 'reasoning'|'text'|'tool'|'turn'|'user', agent, text?, name?, phase?, id?, error?, parent?, origin? }
 *
 * 口径：
 *   - reasoning / text：原样转发每个 delta 片段（不累计、不聚合）。
 *   - tool：tool/call → phase:'start'（text = 原始 arguments 字符串，id = callId）；
 *           tool/result → phase:'end'（name 从上一次 tool/call 找回，id = callId；error:true 表示工具报错）。
 *   - turn：turn/start → phase:'start'；turn/end → phase:'end'。
 *   - user：user/message 且 source.kind 为 'user'（或没有 source）才算真人输入。
 *   - 父子关系：从 session.header 取 parentSession / origin；事件带 parent 和 origin。
 *   - agents 轻列表：记录最近活跃过的 agent（id / parent / origin / subagent / lastT）。
 */

function safeString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function agentIdOfAgent(agent) {
  if (!agent || typeof agent !== 'object') return 'unknown';
  try {
    const sid = safeString(agent.session?.id);
    if (sid) return sid;
  } catch {
    /* session 可能是未就绪的 getter，忽略 */
  }
  return safeString(agent.id) ?? 'unknown';
}

export function agentIdOfSession(session) {
  if (!session || typeof session !== 'object') return 'unknown';
  try {
    return safeString(session.id) ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function normalizeMeta(parent, origin) {
  return { parent: safeString(parent), origin: safeString(origin) };
}

/** 读一个 session 对象上的父/子代理信息（session.header.parentSession / origin）。 */
export function lineageOfSession(session) {
  if (!session || typeof session !== 'object') return { parent: null, origin: null };
  try {
    const h = session.header;
    if (h && typeof h === 'object') return normalizeMeta(h.parentSession, h.origin);
  } catch {
    /* 忽略 */
  }
  try {
    return normalizeMeta(session.parentSession, session.origin);
  } catch {
    return { parent: null, origin: null };
  }
}

/** 从 assistant-stream 的 agent 上读父子信息：agent.session.header 优先，其次 agent.header / 直接字段。 */
export function lineageOfAgent(agent) {
  if (!agent || typeof agent !== 'object') return { parent: null, origin: null };
  try {
    const m = lineageOfSession(agent.session);
    if (m.parent || m.origin) return m;
  } catch {
    /* ignore */
  }
  try {
    const m = lineageOfSession(agent);
    if (m.parent || m.origin) return m;
  } catch {
    /* ignore */
  }
  try {
    const h = agent.header;
    if (h && typeof h === 'object') return normalizeMeta(h.parentSession, h.origin);
  } catch {
    /* ignore */
  }
  return { parent: null, origin: null };
}

/** 从消息里抽纯文本块（type === 'text'）。 */
export function textOfMessage(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

export function createPetBridge({ hub, now = () => Date.now() } = {}) {
  if (!hub || typeof hub.publish !== 'function') throw new TypeError('createPetBridge 需要 hub');
  /** callId → 工具名，用来给 tool/result 补 name。上限防止长会话无限增长。 */
  const toolNames = new Map();
  const MAX_TOOL_NAMES = 512;

  /** 最近活跃的 agent（id → { id, parent, origin, lastT, derived }）。 */
  const agents = new Map();
  const MAX_AGENTS = 128;

  function rememberTool(id, name) {
    if (!id || !name) return;
    if (toolNames.size >= MAX_TOOL_NAMES) {
      const oldest = toolNames.keys().next().value;
      toolNames.delete(oldest);
    }
    toolNames.set(id, name);
  }

  function putAgent(id, parent, origin, t, derived) {
    let entry = agents.get(id);
    if (!entry) {
      if (agents.size >= MAX_AGENTS) agents.delete(agents.keys().next().value);
      entry = { id, parent: parent ?? null, origin: origin ?? null, lastT: t, derived: Boolean(derived) };
      agents.set(id, entry);
      return entry;
    }
    if (parent) entry.parent = parent;
    if (origin) entry.origin = origin;
    if (!derived) {
      entry.lastT = t;
      entry.derived = false;
    } else if (entry.derived) {
      entry.lastT = t;
    }
    return entry;
  }

  /** 记一个 agent 的活跃时间；顺带把它的直接父会话也记进来。 */
  function recordAgent(id, meta, t) {
    if (!id || id === 'unknown') return;
    putAgent(id, meta.parent, meta.origin, t, false);
    if (meta.parent && meta.parent !== id) {
      putAgent(meta.parent, null, null, t, true);
    }
  }

  /** 最近活跃的 agent 列表（lastT 倒序）。 */
  function listAgents() {
    return [...agents.values()]
      .filter((a) => a.lastT !== null && a.lastT !== undefined)
      .sort((a, b) => b.lastT - a.lastT)
      .map((a) => {
        const out = {
          id: a.id,
          parent: a.parent ?? null,
          origin: a.origin ?? null,
          subagent: a.origin === 'subagent',
          lastT: a.lastT,
        };
        if (a.derived) out.derived = true;
        return out;
      });
  }

  function emit(agent, meta, t, body) {
    recordAgent(agent, meta, t);
    const out = { t, ...body, agent };
    if (meta.parent) out.parent = meta.parent;
    if (meta.origin) out.origin = meta.origin;
    hub.publish(out);
  }

  function handleAssistantStream(payload) {
    const frame = payload?.frame;
    if (!frame || typeof frame !== 'object' || frame.type !== 'chunk') return;
    const chunk = frame.chunk;
    if (!chunk || typeof chunk !== 'object') return;
    const agentObj = payload?.agent;
    const agent = agentIdOfAgent(agentObj);
    const meta = lineageOfAgent(agentObj);
    const t = now();
    if (chunk.type === 'reasoning-delta') {
      const text = typeof chunk.text === 'string' ? chunk.text : '';
      if (text.length > 0) emit(agent, meta, t, { type: 'reasoning', text });
      return;
    }
    if (chunk.type === 'text-delta') {
      const text = typeof chunk.text === 'string' ? chunk.text : '';
      if (text.length > 0) emit(agent, meta, t, { type: 'text', text });
      return;
    }
    // tool-call-delta / block-start / block-end / usage / finish：不转发
  }

  function handleSessionEvent(session, event) {
    if (!event || typeof event !== 'object') return;
    const agent = agentIdOfSession(session);
    const meta = lineageOfSession(session);
    const t = now();
    const data = event.data ?? {};
    switch (event.type) {
      case 'turn/start':
        emit(agent, meta, t, { type: 'turn', phase: 'start' });
        return;
      case 'turn/end':
        emit(agent, meta, t, { type: 'turn', phase: 'end' });
        return;
      case 'user/message': {
        const kind = data?.source?.kind;
        if (kind !== undefined && kind !== 'user') return; // 合成/注入消息不算真人输入
        const text = textOfMessage(data);
        if (!text) return;
        emit(agent, meta, t, { type: 'user', text });
        return;
      }
      case 'tool/call': {
        const id = typeof data.callId === 'string' ? data.callId : undefined;
        const name = typeof data.name === 'string' ? data.name : undefined;
        rememberTool(id, name);
        const out = { type: 'tool', phase: 'start' };
        if (name) out.name = name;
        if (id) out.id = id;
        if (typeof data.arguments === 'string') out.text = data.arguments;
        emit(agent, meta, t, out);
        return;
      }
      case 'tool/result': {
        const message = data?.message ?? data;
        const id = typeof message?.toolCallId === 'string' ? message.toolCallId : undefined;
        const name = id ? toolNames.get(id) : undefined;
        if (id) toolNames.delete(id);
        const out = { type: 'tool', phase: 'end' };
        if (name) out.name = name;
        if (id) out.id = id;
        if (data?.error || message?.isError === true) out.error = true;
        emit(agent, meta, t, out);
        return;
      }
      default:
        return;
    }
  }

  return {
    handleAssistantStream,
    handleSessionEvent,
    toolNames,
    listAgents,
    agents,
  };
}
