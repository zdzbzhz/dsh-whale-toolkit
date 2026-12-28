/**
 * 检索服务：增量切块（200–400 字）+ 中文 bigram 倒排 + BM25 + 时间衰减
 * + df/覆盖率过滤 + owner 隔离 + 短时缓存 + 重建/回填。
 */
import { tokenize, uniqueTerms, cleanQuery, splitLongText, fmtTime } from '../util/text.js';

const DEFAULTS = {
  chunkMinChars: 200,
  chunkMaxChars: 400,
  queryMaxTerms: 24,
  k1: 1.2,
  b: 0.75,
  cacheTtlMs: 5000,
  halfLifeDays: 45,
  timeFloor: 0.5,
  minDf: 5,
  maxDfRatio: 0.15,
  minCoverage: 2,
  maxTerms: 5,
};

export class RetrievalService {
  constructor({ db, config = {}, logger = null, blocklist = null }) {
    this.db = db;
    this.config = { ...DEFAULTS, ...config };
    this.logger = logger;
    this.blocklist = blocklist;
    this.cache = new Map();
    this.avgCache = new Map();
  }

  /* -------- 写入：切块 + 倒排 -------- */

  getState(sessionId) {
    const row = this.db.get('SELECT * FROM chunk_state WHERE session_id = ?', String(sessionId));
    if (!row) return null;
    let buf = [];
    try {
      buf = JSON.parse(row.buf || '[]');
    } catch {
      buf = [];
    }
    return { sessionId: row.session_id, ownerId: row.owner_id, nextIdx: Number(row.next_idx) || 0, buf: Array.isArray(buf) ? buf : [] };
  }

  saveState(state) {
    this.db.run(
      `INSERT INTO chunk_state(session_id, owner_id, next_idx, buf) VALUES(?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET owner_id = excluded.owner_id, next_idx = excluded.next_idx, buf = excluded.buf`,
      state.sessionId,
      state.ownerId,
      state.nextIdx,
      JSON.stringify(state.buf),
    );
  }

  addMessage({ sessionId, ownerId, seq, role, text, ts }) {
    const sid = String(sessionId ?? '');
    const content = String(text ?? '').trim();
    if (!sid || !content) return;
    if (this.blocklist?.blocked(sid, ts)) return;
    const state = this.getState(sid) ?? { sessionId: sid, ownerId: String(ownerId || 'local'), nextIdx: 0, buf: [] };
    state.ownerId = String(ownerId || state.ownerId || 'local');
    state.buf.push({ seq: Number(seq) || 0, role: role === 'assistant' ? 'assistant' : 'user', text: content, ts: Number(ts) || Date.now() });

    const min = Math.max(20, Number(this.config.chunkMinChars) || 200);
    const max = Math.max(min, Number(this.config.chunkMaxChars) || 400);
    let guard = 0;
    while (state.buf.length > 0 && guard < 500) {
      guard += 1;
      const total = state.buf.reduce((n, m) => n + m.text.length + 1, 0);
      if (total <= max) {
        if (total >= min) this.flushChunk(state);
        break;
      }
      const head = state.buf[0];
      if (head.text.length > max) {
        const pieces = splitLongText(head.text, max);
        state.buf.shift();
        if (pieces.length === 0) continue;
        for (const piece of pieces.slice(0, -1)) this.flushChunk(state, [{ ...head, text: piece }]);
        state.buf.unshift({ ...head, text: pieces[pieces.length - 1] });
        continue;
      }
      this.flushChunk(state);
    }
    this.saveState(state);
  }

  flushChunk(state, items = state.buf) {
    const rows = items.filter((m) => m && typeof m.text === 'string' && m.text.trim());
    if (rows.length === 0) return null;
    const text = rows.map((m) => m.text.trim()).join('\n').trim();
    if (!text) return null;
    const roles = new Set(rows.map((m) => m.role));
    const speaker = roles.size > 1 ? 'mixed' : rows[0].role;
    const ts = Math.min(...rows.map((m) => Number(m.ts) || Date.now()));
    const idx = state.nextIdx;
    state.nextIdx += 1;
    const chunk = {
      id: `${state.sessionId}:${idx}`,
      ownerId: state.ownerId,
      sessionId: state.sessionId,
      idx,
      speaker,
      text,
      ts,
      meta: JSON.stringify({ seqs: rows.map((m) => Number(m.seq) || 0) }),
    };
    this.insertChunk(chunk);
    if (Array.isArray(state.buf) && items === state.buf) state.buf.length = 0;
    return chunk;
  }

  insertChunk(chunk) {
    const counts = new Map();
    for (const term of tokenize(chunk.text)) counts.set(term, (counts.get(term) || 0) + 1);
    this.db.tx(() => {
      const previous = this.db.all('SELECT term FROM posting WHERE chunk_id = ?', chunk.id).map((r) => r.term);
      this.db.run('DELETE FROM posting WHERE chunk_id = ?', chunk.id);
      this.db.run(
        `INSERT INTO chunk(id, owner_id, session_id, idx, speaker, text, ts, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET owner_id = excluded.owner_id, session_id = excluded.session_id, idx = excluded.idx,
           speaker = excluded.speaker, text = excluded.text, ts = excluded.ts, meta = excluded.meta`,
        chunk.id,
        chunk.ownerId,
        chunk.sessionId,
        chunk.idx,
        chunk.speaker,
        chunk.text,
        chunk.ts,
        chunk.meta ?? null,
      );
      for (const [term, tf] of counts) this.db.run('INSERT INTO posting(term, chunk_id, tf) VALUES(?, ?, ?)', term, chunk.id, tf);
      const touched = new Set([...previous, ...counts.keys()]);
      for (const term of touched) {
        const df = Number(this.db.get('SELECT COUNT(*) AS df FROM posting WHERE term = ?', term)?.df || 0);
        if (df === 0) this.db.run('DELETE FROM term_stats WHERE term = ?', term);
        else this.db.run('INSERT INTO term_stats(term, df) VALUES(?, ?) ON CONFLICT(term) DO UPDATE SET df = excluded.df', term, df);
      }
    });
    this.invalidate();
  }

  flushSession(sessionId) {
    const state = this.getState(sessionId);
    if (!state) return 0;
    let flushed = 0;
    while (state.buf.length > 0 && flushed < 100) {
      if (!this.flushChunk(state)) break;
      flushed += 1;
    }
    this.saveState(state);
    return flushed;
  }

  invalidate() {
    this.cache.clear();
    this.avgCache.clear();
  }

  /* -------- 读取：BM25 -------- */

  df(term) {
    try {
      return Number(this.db.get('SELECT df FROM term_stats WHERE term = ?', String(term))?.df || 0);
    } catch {
      return 0;
    }
  }

  ownerCounts(ownerId) {
    const row = this.db.get('SELECT COUNT(*) AS n, AVG(LENGTH(text)) AS avg FROM chunk WHERE owner_id = ?', ownerId);
    const n = Number(row?.n || 0);
    const avgChars = Number(row?.avg || 0) || 200;
    return { n, avgTokens: Math.max(1, avgChars / 2) };
  }

  search(ownerId, query, { limit = 20, excludeSession = null, now = Date.now(), ruler = null, sessionId = null } = {}) {
    const owner = String(ownerId || 'local');
    const rawTerms = uniqueTerms(cleanQuery(query)).slice(0, Math.max(4, Number(this.config.queryMaxTerms) || 24));
    if (rawTerms.length === 0) return [];
    const { n: N, avgTokens } = this.ownerCounts(owner);
    if (N === 0) return [];

    const config = this.config;
    const effMinDf = Math.min(Math.max(1, Number(config.minDf) || 1), Math.max(1, Math.round(N * 0.01)));
    const maxDf = Math.max(50, N * (Number(config.maxDfRatio) || 0.15));
    const maxTermCount = Math.max(1, Number(config.maxTerms) || 5);
    const dfMap = new Map();
    for (const term of rawTerms) dfMap.set(term, this.df(term));
    const terms = rawTerms
      .filter((t) => dfMap.get(t) >= effMinDf && dfMap.get(t) <= maxDf)
      .filter((t) => !(ruler && ruler.shouldDrop(sessionId, t)))
      .sort((a, b) => dfMap.get(a) - dfMap.get(b))
      .slice(0, maxTermCount);
    const minCoverage = Math.max(1, Number(config.minCoverage) || 2);
    if (terms.length === 0 || terms.length < Math.min(2, minCoverage)) return [];
    const need = Math.min(minCoverage, terms.length);

    const cacheKey = `${owner}|${excludeSession || ''}|${sessionId || ''}|${limit}|${terms.join(' ')}`;
    const cached = this.cache.get(cacheKey);
    if (cached && now - cached.at < Math.max(0, Number(config.cacheTtlMs) || 5000)) return cached.rows;

    const k1 = Number(config.k1) || 1.2;
    const b = Number(config.b) || 0.75;
    const accum = new Map();
    for (const term of terms) {
      const df = dfMap.get(term);
      const rarity = ruler ? ruler.speakRarity(sessionId, term) : 1;
      if (!(rarity > 0)) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const hits = excludeSession
        ? this.db.all(
            `SELECT p.chunk_id AS id, p.tf AS tf, LENGTH(c.text) AS len, c.session_id AS sessionId, c.speaker AS speaker, c.ts AS ts
               FROM posting p JOIN chunk c ON c.id = p.chunk_id
              WHERE p.term = ? AND c.owner_id = ? AND c.session_id <> ?`,
            term,
            owner,
            excludeSession,
          )
        : this.db.all(
            `SELECT p.chunk_id AS id, p.tf AS tf, LENGTH(c.text) AS len, c.session_id AS sessionId, c.speaker AS speaker, c.ts AS ts
               FROM posting p JOIN chunk c ON c.id = p.chunk_id
              WHERE p.term = ? AND c.owner_id = ?`,
            term,
            owner,
          );
      for (const h of hits) {
        const dl = Math.max(1, Number(h.len || 0) / 2);
        const tfw = (Number(h.tf) * (k1 + 1)) / (Number(h.tf) + k1 * (1 - b + b * (dl / avgTokens)));
        const add = idf * tfw * rarity;
        const prev = accum.get(h.id);
        if (prev) {
          prev.bm25 += add;
          prev.matched += 1;
        } else {
          accum.set(h.id, { bm25: add, matched: 1, sessionId: h.sessionId, speaker: h.speaker, ts: Number(h.ts) || 0 });
        }
      }
    }
    for (const [id, info] of [...accum.entries()]) {
      if (info.matched < need) accum.delete(id);
    }
    if (accum.size === 0) {
      this.cache.set(cacheKey, { at: now, rows: [] });
      return [];
    }

    const floor = Math.min(1, Math.max(0, Number(config.timeFloor) || 0.5));
    const halfLife = Math.max(1, Number(config.halfLifeDays) || 45);
    const ranked = [...accum.entries()].map(([id, v]) => {
      const ageDays = Math.max(0, now - v.ts) / 86400000;
      const timeWeight = floor + (1 - floor) * Math.exp(-ageDays / halfLife);
      const roleWeight = v.speaker === 'user' ? 1.08 : v.speaker === 'mixed' ? 1.02 : 1;
      return { id, bm25: v.bm25, score: v.bm25 * timeWeight * roleWeight, ts: v.ts, speaker: v.speaker, sessionId: v.sessionId, timeWeight, roleWeight };
    });
    ranked.sort((a, b) => b.score - a.score || b.ts - a.ts);
    const top = ranked.slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
    const byId = new Map(this.fetchChunks(top.map((c) => c.id)).map((c) => [c.id, c]));
    const rows = [];
    for (const c of top) {
      const chunk = byId.get(c.id);
      if (!chunk) continue;
      if (this.blocklist?.blocked(chunk.sessionId, chunk.ts, now)) continue;
      rows.push({ ...c, text: chunk.text, date: fmtTime(chunk.ts).slice(0, 10), sourceSession: chunk.sessionId });
    }
    this.cache.set(cacheKey, { at: now, rows });
    return rows;
  }

  fetchChunks(ids) {
    const out = [];
    for (let at = 0; at < ids.length; at += 100) {
      const part = ids.slice(at, at + 100);
      const marks = part.map(() => '?').join(',');
      const rows = this.db.all(`SELECT id, owner_id, session_id, idx, speaker, text, ts FROM chunk WHERE id IN (${marks})`, ...part);
      for (const r of rows) out.push({ id: r.id, ownerId: r.owner_id, sessionId: r.session_id, idx: Number(r.idx), speaker: r.speaker, text: r.text, ts: Number(r.ts) });
    }
    return out;
  }

  /** 给有消息但没有 chunk_state 的会话补建索引。 */
  catchUp(sessionService) {
    if (!sessionService) return { sessions: 0, messages: 0 };
    const ids = this.db.all('SELECT DISTINCT session_id FROM message').map((r) => r.session_id);
    let sessions = 0;
    let messages = 0;
    for (const sid of ids) {
      if (this.db.get('SELECT session_id FROM chunk_state WHERE session_id = ?', sid)) continue;
      const ownerRow = this.db.get('SELECT owner_id FROM message WHERE session_id = ? LIMIT 1', sid);
      for (const m of sessionService.messagesOf(sid)) {
        this.addMessage({ sessionId: sid, ownerId: ownerRow?.owner_id || 'local', seq: m.seq, role: m.role, text: m.content, ts: m.ts });
        messages += 1;
      }
      this.flushSession(sid);
      sessions += 1;
    }
    return { sessions, messages };
  }

  rebuild(ownerId, sessionService = null) {
    const owner = String(ownerId || 'local');
    this.db.tx(() => {
      const chunks = this.db.all('SELECT id FROM chunk WHERE owner_id = ?', owner);
      for (const c of chunks) this.db.run('DELETE FROM posting WHERE chunk_id = ?', c.id);
      this.db.run('DELETE FROM chunk WHERE owner_id = ?', owner);
      this.db.run('DELETE FROM chunk_state WHERE owner_id = ?', owner);
      this.db.run('DELETE FROM term_stats WHERE term NOT IN (SELECT DISTINCT term FROM posting)');
    });
    this.invalidate();
    let messages = 0;
    if (sessionService) {
      const sids = this.db.all('SELECT DISTINCT session_id FROM message WHERE owner_id = ?', owner).map((r) => r.session_id);
      for (const sid of sids) {
        for (const m of sessionService.messagesOf(sid)) {
          this.addMessage({ sessionId: sid, ownerId: owner, seq: m.seq, role: m.role, text: m.content ?? m.text, ts: m.ts });
          messages += 1;
        }
        this.flushSession(sid);
      }
    }
    return { ownerId: owner, messages, chunks: Number(this.db.get('SELECT COUNT(*) AS n FROM chunk WHERE owner_id = ?', owner)?.n || 0) };
  }

  stats(ownerId = null) {
    if (ownerId) {
      const owner = String(ownerId);
      const chunks = Number(this.db.get('SELECT COUNT(*) AS n FROM chunk WHERE owner_id = ?', owner)?.n || 0);
      const postings = Number(this.db.get('SELECT COUNT(*) AS n FROM posting p JOIN chunk c ON c.id = p.chunk_id WHERE c.owner_id = ?', owner)?.n || 0);
      const terms = Number(this.db.get('SELECT COUNT(*) AS n FROM term_stats')?.n || 0);
      return { ownerId: owner, chunks, postings, terms };
    }
    return {
      chunks: Number(this.db.get('SELECT COUNT(*) AS n FROM chunk')?.n || 0),
      postings: Number(this.db.get('SELECT COUNT(*) AS n FROM posting')?.n || 0),
      terms: Number(this.db.get('SELECT COUNT(*) AS n FROM term_stats')?.n || 0),
    };
  }
}

export function createRetrievalService(opts) {
  return new RetrievalService(opts);
}
