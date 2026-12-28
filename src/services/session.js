/**
 * 会话服务：owner / session / message / turn / todo、读回原料、别的会话在场、最近消息。
 * 只负责「记下来」与「读回去」；召回注入由 recall 模块负责。
 */
import { resolveOwner } from './owner.js';
import { textOfMessage, truncate, fmtTime, normalizeSpace } from '../util/text.js';

const SHORT_REPLY_WORDS = ['嗯', '恩', '哦', '噢', '啊', '好', '行', '好的', '行吧', '可以', '在吗', '在', '对', '是的', '没问题', '收到', 'ok', 'okay', '那这样吧', '就这样吧'];
const SHORT_REPLY_RE = new RegExp(`^(?:哈+|呵+|嘿+|${SHORT_REPLY_WORDS.join('|')})[。！？.!?~～\\s]*$`, 'i');

function shortSessionId(id) {
  const text = String(id || '会话');
  return text.length > 24 ? `${text.slice(0, 10)}…${text.slice(-6)}` : text;
}

function turnNumber(data, event) {
  const t = data?.turn;
  if (typeof t === 'number' && Number.isFinite(t)) return t;
  if (typeof t === 'string' && t.trim() && Number.isFinite(Number(t))) return Number(t);
  if (t && typeof t === 'object') {
    if (Number.isFinite(Number(t.seq))) return Number(t.seq);
    if (Number.isFinite(Number(t.id))) return Number(t.id);
  }
  return Number.isFinite(Number(event?.seq)) ? Number(event.seq) : 0;
}

function presentSession(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    channel: row.channel ?? '',
    workspace: row.workspace ?? '',
    title: row.title ?? '',
    startedAt: Number(row.started_at),
    lastAt: Number(row.last_at),
    summary: row.summary ?? '',
  };
}

export class SessionService {
  constructor({ db, config = {}, ownerConfig = {}, logger = null, bus = null, blocklist = null }) {
    this.db = db;
    this.config = { readbackTurns: 6, readbackTodos: 10, ...config };
    this.ownerConfig = ownerConfig;
    this.logger = logger;
    this.bus = bus;
    this.blocklist = blocklist;
  }

  /* -------- owner / session -------- */

  ensureOwner({ ownerId, kind = 'local', externalId = '' }) {
    const id = String(ownerId || 'local');
    if (!this.db.get('SELECT id FROM owner WHERE id = ?', id)) {
      this.db.run('INSERT OR IGNORE INTO owner(id, kind, external_id, created_at) VALUES(?, ?, ?, ?)', id, String(kind), String(externalId ?? ''), Date.now());
    }
    return id;
  }

  ensureSession(session) {
    const sid = String(session?.id ?? '');
    if (!sid) return null;
    const header = session?.header && typeof session.header === 'object' ? session.header : {};
    const resolved = resolveOwner(session, this.ownerConfig);
    this.ensureOwner(resolved);
    const now = Date.now();
    const started = Number(header.createdAt ?? header.startedAt ?? header.time ?? now) || now;
    const title = (typeof session?.title === 'string' && session.title.trim()) || (typeof header.title === 'string' && header.title.trim()) || null;
    const workspace = typeof header.cwd === 'string' ? header.cwd : typeof session?.cwd === 'string' ? session.cwd : null;
    const channel = typeof header.channel === 'string' && header.channel ? header.channel : sid.startsWith('onebot') ? 'qq' : 'local';
    if (!this.db.get('SELECT id FROM session WHERE id = ?', sid)) {
      this.db.run(
        'INSERT INTO session(id, owner_id, channel, workspace, title, started_at, last_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        sid,
        resolved.ownerId,
        channel,
        workspace,
        title,
        started,
        now,
      );
    } else {
      this.db.run(
        'UPDATE session SET last_at = ?, title = COALESCE(?, title), workspace = COALESCE(?, workspace), channel = COALESCE(?, channel) WHERE id = ?',
        now,
        title,
        workspace,
        channel,
        sid,
      );
    }
    return { sessionId: sid, ownerId: resolved.ownerId, resolved };
  }

  sessionInfo(sessionId) {
    const row = this.db.get('SELECT * FROM session WHERE id = ?', String(sessionId ?? ''));
    return row ? presentSession(row) : null;
  }

  listSessions(ownerId, limit = 50) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 50));
    return this.db.all('SELECT * FROM session WHERE owner_id = ? ORDER BY last_at DESC LIMIT ?', String(ownerId ?? 'local'), cap).map(presentSession);
  }

  /* -------- 事件接入 -------- */

  ingest(session, event) {
    try {
      const type = String(event?.type ?? '');
      const data = event?.data ?? {};
      const ts = Number(event?.time ?? event?.ts ?? Date.now()) || Date.now();
      if (this.blocklist && this.blocklist.blocked(session?.id, ts)) return;
      const info = this.ensureSession(session);
      if (!info) return;
      const seq = Number.isFinite(Number(event?.seq)) ? Number(event.seq) : this.nextSeq(info.sessionId);
      if (type === 'user/message') {
        const msg = data?.message ?? data;
        const kind = msg?.source && typeof msg.source === 'object' ? msg.source.kind : undefined;
        if (kind && kind !== 'user') {
          this.touchSession(info.sessionId, ts);
          return;
        }
        const text = this.cleanMessageText(textOfMessage(msg));
        if (!text) return;
        this.addMessage({ ...info, seq, role: 'user', text, ts, source: kind || 'user' });
      } else if (type === 'assistant/message') {
        const msg = data?.message ?? data;
        const text = this.cleanMessageText(textOfMessage(msg));
        if (!text) return;
        this.addMessage({ ...info, seq, role: 'assistant', text, ts, source: msg?.source?.kind || 'assistant' });
      } else if (type === 'turn/start') {
        const turnSeq = turnNumber(data, event);
        this.db.run(
          `INSERT INTO turn(session_id, owner_id, seq, start_seq, started_at) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(session_id, seq) DO UPDATE SET start_seq = COALESCE(turn.start_seq, excluded.start_seq), started_at = COALESCE(turn.started_at, excluded.started_at)`,
          info.sessionId,
          info.ownerId,
          turnSeq,
          seq,
          ts,
        );
        this.touchSession(info.sessionId, ts);
      } else if (type === 'turn/end') {
        const turnSeq = turnNumber(data, event);
        if (!this.db.get('SELECT id FROM turn WHERE session_id = ? AND seq = ?', info.sessionId, turnSeq)) {
          this.db.run('INSERT OR IGNORE INTO turn(session_id, owner_id, seq, started_at) VALUES(?, ?, ?, ?)', info.sessionId, info.ownerId, turnSeq, ts);
        }
        this.db.run('UPDATE turn SET end_seq = ?, ended_at = ?, owner_id = ? WHERE session_id = ? AND seq = ?', seq, ts, info.ownerId, info.sessionId, turnSeq);
        const summary = this.summarizeTurn(info.sessionId, turnSeq, seq);
        if (summary) {
          this.db.run('UPDATE turn SET summary = ? WHERE session_id = ? AND seq = ?', summary, info.sessionId, turnSeq);
          this.db.run('UPDATE session SET summary = ?, last_at = ? WHERE id = ?', summary, ts, info.sessionId);
        } else {
          this.touchSession(info.sessionId, ts);
        }
        this.emit('turn/end', { ownerId: info.ownerId, sessionId: info.sessionId, turn: turnSeq, summary });
      } else if (type === 'todo/write') {
        const todos = Array.isArray(data?.todos) ? data.todos : [];
        this.db.run(
          `INSERT INTO todo(session_id, owner_id, todos, updated_at) VALUES(?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET todos = excluded.todos, owner_id = excluded.owner_id, updated_at = excluded.updated_at`,
          info.sessionId,
          info.ownerId,
          JSON.stringify(todos),
          ts,
        );
      } else if (type === 'session/title') {
        const title = typeof data?.title === 'string' ? data.title : typeof data?.text === 'string' ? data.text : null;
        if (title && title.trim()) this.db.run('UPDATE session SET title = ? WHERE id = ?', title.trim().slice(0, 200), info.sessionId);
      } else if ((type === 'compaction/end' && data?.error === undefined) || type === 'compaction/prune') {
        this.emit('compaction/end', { sessionId: info.sessionId, ownerId: info.ownerId, type });
      }
    } catch (error) {
      this.logger?.warn?.(`[session] 接入事件失败: ${error?.message ?? error}`);
    }
  }

  cleanMessageText(text) {
    const cleaned = normalizeSpace(text);
    return cleaned ? truncate(cleaned, 20000) : '';
  }

  nextSeq(sessionId) {
    const row = this.db.get('SELECT MAX(seq) AS m FROM message WHERE session_id = ?', sessionId);
    return Number(row?.m ?? 0) + 1;
  }

  touchSession(sessionId, ts) {
    try {
      this.db.run('UPDATE session SET last_at = MAX(last_at, ?) WHERE id = ?', ts, sessionId);
    } catch {
      /* ignore */
    }
  }

  addMessage({ sessionId, ownerId, seq, role, text, ts, source }) {
    const id = `${sessionId}:${seq}`;
    const result = this.db.run(
      'INSERT OR IGNORE INTO message(id, session_id, owner_id, seq, role, content, ts, source) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      sessionId,
      ownerId,
      seq,
      role,
      text,
      ts,
      source ?? null,
    );
    this.touchSession(sessionId, ts);
    const inserted = !!(result && Number(result.changes) > 0);
    if (inserted) this.emit('message/added', { ownerId, sessionId, seq, role, text, ts, id });
    return { id, inserted };
  }

  /** 规则版一轮摘要：最后一条用户消息 + 最后一条助手消息，截断到 340 字。 */
  summarizeTurn(sessionId, turnSeq, endSeq) {
    const turn = this.db.get('SELECT start_seq FROM turn WHERE session_id = ? AND seq = ?', sessionId, turnSeq);
    const startSeq = Number(turn?.start_seq ?? 0);
    const rows = this.db.all(
      'SELECT role, content FROM message WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq',
      sessionId,
      startSeq,
      Number.isFinite(endSeq) ? endSeq : Number.MAX_SAFE_INTEGER,
    );
    if (rows.length === 0) return '';
    const lastOf = (role) => {
      const hit = rows.filter((r) => r.role === role);
      return hit.length ? hit[hit.length - 1].content : '';
    };
    const parts = [];
    const user = lastOf('user');
    const assistant = lastOf('assistant');
    if (user) parts.push(`用户：${truncate(user.replace(/\s+/g, ' '), 140)}`);
    if (assistant) parts.push(`助手：${truncate(assistant.replace(/\s+/g, ' '), 180)}`);
    return truncate(parts.join(' ｜ '), 340);
  }

  /* -------- 读回原料 -------- */

  todoLinesOf(owner, limit = this.config.readbackTodos) {
    const rows = this.db.all(
      `SELECT t.session_id, t.todos, s.title FROM todo t LEFT JOIN session s ON s.id = t.session_id
        WHERE t.owner_id = ? ORDER BY t.updated_at DESC LIMIT 12`,
      owner,
    );
    const lines = [];
    for (const row of rows) {
      if (this.blocklist?.sessionBlocked(row.session_id)) continue;
      let todos = [];
      try {
        todos = JSON.parse(row.todos || '[]');
      } catch {
        todos = [];
      }
      if (!Array.isArray(todos)) continue;
      for (const item of todos) {
        if (!item || typeof item !== 'object') continue;
        const status = String(item.status || 'pending');
        if (status === 'completed' || status === 'cancelled') continue;
        const mark = status === 'in_progress' ? '[~]' : '[ ]';
        const source = row.title || shortSessionId(row.session_id);
        lines.push(`- ${mark} ${truncate(String(item.content ?? item.text ?? '').replace(/\s+/g, ' '), 100)}（${source}）`);
        if (lines.length >= limit) break;
      }
      if (lines.length >= limit) break;
    }
    return lines;
  }

  recentSummaryLines(owner, currentSessionId, turns) {
    const rows = this.db.all(
      `SELECT t.session_id, t.summary, t.ended_at, s.title FROM turn t LEFT JOIN session s ON s.id = t.session_id
        WHERE t.owner_id = ? AND t.summary IS NOT NULL AND t.summary <> ''
        ORDER BY (t.ended_at IS NULL), t.ended_at DESC, t.id DESC LIMIT ?`,
      owner,
      Math.max(1, Math.min(30, Number(turns) || 6)),
    );
    return rows
      .filter((r) => !this.blocklist?.sessionBlocked(r.session_id) && !this.blocklist?.dayBlocked(r.ended_at))
      .map((r) => {
        const label = r.title || shortSessionId(r.session_id);
        const here = currentSessionId && r.session_id === currentSessionId ? ' · 本会话' : '';
        return `- ${fmtTime(r.ended_at)} · ${label}${here} · ${r.summary}`;
      });
  }

  readback(ownerId, currentSessionId = null, { maxChars = 8000, turns = this.config.readbackTurns, topicsText = '' } = {}) {
    const owner = String(ownerId || 'local');
    const sections = [];
    const nowRow = this.db.get('SELECT text FROM now WHERE owner_id = ?', owner);
    if (nowRow && nowRow.text && nowRow.text.trim()) sections.push(`## 现在\n${nowRow.text.trim()}`);
    const todos = this.todoLinesOf(owner);
    if (todos.length) sections.push(`## 待办\n${todos.join('\n')}`);
    const recent = this.recentSummaryLines(owner, currentSessionId, turns);
    if (recent.length) sections.push(`## 最近会话摘要\n${recent.join('\n')}`);
    if (topicsText && topicsText.trim()) sections.push(`## 记忆主题\n${topicsText.trim()}`);
    if (sections.length === 0) return '';
    const body = `【新会话读回 · 现在 / 待办 / 最近摘要 / 记忆主题】\n（跨会话接着上次聊；不确定的先用工具核对）\n\n${sections.join('\n\n')}`;
    const cap = Math.max(500, Number(maxChars) || 8000);
    return body.length <= cap ? body : `${truncate(body, cap)}\n\n（读回内容过长已截断）`;
  }

  readbackChunks(ownerId, currentSessionId = null, { turns = this.config.readbackTurns, topicsText = '' } = {}) {
    const owner = String(ownerId || 'local');
    const nowRow = this.db.get('SELECT text FROM now WHERE owner_id = ?', owner);
    return {
      nowText: nowRow?.text || '',
      todoTable: this.todoLinesOf(owner).join('\n'),
      recent: this.recentSummaryLines(owner, currentSessionId, turns).join('\n'),
      topicsText: String(topicsText || ''),
    };
  }

  recentMessages(sessionId, limit = 6, excludeEndSeq = null) {
    const rows = this.db.all(
      `SELECT role, content, seq, ts FROM message WHERE session_id = ? AND role IN ('user','assistant')
       ORDER BY seq DESC LIMIT ?`,
      String(sessionId ?? ''),
      Math.max(1, Math.min(40, Number(limit) + (excludeEndSeq ? 1 : 0))),
    );
    const kept = excludeEndSeq ? rows.filter((r) => Number(r.seq) !== Number(excludeEndSeq)) : rows;
    return kept
      .slice(0, limit)
      .reverse()
      .map((r) => ({ role: r.role, text: r.content, seq: Number(r.seq), ts: Number(r.ts) }));
  }

  lastUserMessage(sessionId) {
    const row = this.db.get("SELECT content, seq, ts FROM message WHERE session_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", String(sessionId ?? ''));
    return row ? { text: row.content, seq: Number(row.seq), ts: Number(row.ts) } : null;
  }

  messagesOf(sessionId) {
    return this.db
      .all('SELECT seq, role, content, ts FROM message WHERE session_id = ? ORDER BY seq', String(sessionId ?? ''))
      .map((r) => ({ seq: Number(r.seq), role: r.role, content: r.content, ts: Number(r.ts) }));
  }

  turnTexts(sessionId, turnSeq) {
    const turn = this.db.get('SELECT start_seq, end_seq FROM turn WHERE session_id = ? AND seq = ?', String(sessionId ?? ''), Number(turnSeq));
    const from = Number(turn?.start_seq ?? 0);
    const to = turn && turn.end_seq !== null && turn.end_seq !== undefined ? Number(turn.end_seq) : Number.MAX_SAFE_INTEGER;
    const rows = this.db.all('SELECT role, content, seq FROM message WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq', String(sessionId ?? ''), from, to);
    return {
      user: rows.filter((r) => r.role === 'user').map((r) => r.content).join('\n'),
      assistant: rows.filter((r) => r.role === 'assistant').map((r) => r.content).join('\n'),
      messages: rows.map((r) => ({ role: r.role, content: r.content, seq: Number(r.seq) })),
    };
  }

  /** 别的会话实时在场：同 owner、最近 windowMs 内其他会话的发言。 */
  recentOtherSessions(ownerId, excludeSessionId = null, { windowMs = 30 * 60e3, maxSessions = 3, maxRows = 3, now = Date.now() } = {}) {
    const owner = String(ownerId || 'local');
    let rows = [];
    try {
      rows = this.db.all(
        `SELECT m.session_id, m.role, m.content, m.ts, s.title
           FROM message m LEFT JOIN session s ON s.id = m.session_id
          WHERE m.owner_id = ? AND m.role IN ('user', 'assistant') AND m.ts >= ?
          ORDER BY m.ts DESC LIMIT 600`,
        owner,
        now - 24 * 60 * 60e3,
      );
    } catch {
      return { groups: [], lastOld: null };
    }
    const groups = new Map();
    let lastOld = null;
    for (const row of rows) {
      if (excludeSessionId && row.session_id === excludeSessionId) continue;
      if (this.blocklist?.sessionBlocked(row.session_id) || this.blocklist?.dayBlocked(row.ts)) continue;
      if (now - Number(row.ts || 0) > windowMs) {
        if (!lastOld) lastOld = row;
        continue;
      }
      const text = String(row.content || '').replace(/\s+/g, ' ').trim();
      if (!text || SHORT_REPLY_RE.test(text)) continue;
      let group = groups.get(row.session_id);
      if (!group) {
        group = { sessionId: row.session_id, title: row.title || shortSessionId(row.session_id), lastTs: 0, rows: [] };
        groups.set(row.session_id, group);
      }
      group.lastTs = Math.max(group.lastTs, Number(row.ts) || 0);
      if (group.rows.length < Math.max(1, Number(maxRows) || 3)) group.rows.unshift({ role: row.role, content: text, ts: Number(row.ts) || 0 });
    }
    const list = [...groups.values()]
      .sort((a, b) => b.lastTs - a.lastTs)
      .slice(0, Math.max(1, Number(maxSessions) || 3))
      .map((group) => {
        const byUser = group.rows.filter((r) => r.role === 'user');
        const pick = byUser.length ? byUser[byUser.length - 1] : group.rows[group.rows.length - 1];
        return { sessionId: group.sessionId, title: group.title, lastTs: group.lastTs, role: pick.role, text: truncate(pick.content, 60) };
      });
    return {
      groups: list,
      lastOld: lastOld
        ? {
            sessionId: lastOld.session_id,
            title: lastOld.title || shortSessionId(lastOld.session_id),
            ts: Number(lastOld.ts) || 0,
            text: truncate(String(lastOld.content || '').replace(/\s+/g, ' '), 60),
          }
        : null,
    };
  }

  stats() {
    const count = (sql) => Number(this.db.get(sql)?.n || 0);
    return {
      owners: count('SELECT COUNT(*) AS n FROM owner'),
      sessions: count('SELECT COUNT(*) AS n FROM session'),
      messages: count('SELECT COUNT(*) AS n FROM message'),
      turns: count('SELECT COUNT(*) AS n FROM turn'),
    };
  }

  emit(type, payload) {
    try {
      this.bus?.emit(type, payload);
    } catch {
      /* ignore */
    }
  }
}

export function createSessionService(opts) {
  return new SessionService(opts);
}
