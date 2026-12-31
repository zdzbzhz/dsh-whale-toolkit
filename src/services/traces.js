/**
 * 召回轨迹：每次注入的片段 + 回答里是否「用上了」（按实词重合猜）。
 * 只做诊断，写失败一律吞掉。
 */
import { uniqueTerms } from '../util/text.js';

export class TraceService {
  constructor({ db, logger = null, keep = 500 } = {}) {
    this.db = db;
    this.logger = logger;
    this.keep = keep;
  }

  record({ ownerId = 'local', sessionId = null, kind = 'recall', query = '', items = [], status = 'assembled', allowEmpty = false, sentences = null } = {}) {
    try {
      const snapshot = (items || []).slice(0, 12).map((it) => ({
        id: it.id ?? null,
        text: String(it.text ?? '').slice(0, 300),
        sessionId: it.sessionId ?? it.sourceSession ?? null,
        score: it.score ?? null,
        date: it.date ?? null,
        source: it.source ?? null,
        strong: it.strong ?? null,
        coverage: it.coverage ?? null,
      }));
      // 旧行为：recall 轨迹没有片段就不记；truth（allowEmpty）连「没命中」也要留一条
      if (snapshot.length === 0 && !allowEmpty) return null;
      const result = this.db.run(
        'INSERT INTO memory_trace(owner_id, session_id, kind, query, items, status, sentences, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
        String(ownerId || 'local'),
        sessionId ? String(sessionId) : null,
        String(kind || 'recall'),
        String(query ?? '').slice(0, 500),
        JSON.stringify(snapshot),
        String(status || 'assembled'),
        Array.isArray(sentences) && sentences.length ? JSON.stringify(sentences.slice(0, 60)) : null,
        Date.now(),
      );
      this.prune();
      return result?.lastInsertRowid ?? null;
    } catch (error) {
      this.logger?.warn?.(`[traces] 记录失败: ${error?.message ?? error}`);
      return null;
    }
  }

  present(r) {
    let items = [];
    try {
      items = JSON.parse(r.items || '[]');
    } catch {
      items = [];
    }
    let sentences = [];
    try {
      sentences = JSON.parse(r.sentences || '[]');
    } catch {
      sentences = [];
    }
    return {
      id: Number(r.id),
      ownerId: r.owner_id,
      sessionId: r.session_id,
      kind: r.kind,
      query: r.query ?? '',
      items,
      sentences: Array.isArray(sentences) ? sentences : [],
      status: r.status,
      createdAt: Number(r.created_at),
      consumedAt: r.consumed_at ? Number(r.consumed_at) : null,
    };
  }

  list(ownerId, limit = 50) {
    const rows = this.db.all(
      'SELECT * FROM memory_trace WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?',
      String(ownerId || 'local'),
      Math.max(1, Math.min(500, Number(limit) || 50)),
    );
    return rows.map((r) => this.present(r));
  }

  /**
   * 某会话最近一条某类轨迹（kind='truth' 就是「这一轮想起了什么」）。
   * maxAgeMs > 0 时只认 createdAt >= now - maxAgeMs 的记录（太早的当没找到），
   * 用于「用户否定上一轮」这种必须对得上最近一轮的场景。
   */
  latest({ sessionId = null, kind = 'truth', maxAgeMs = 0, now = Date.now() } = {}) {
    if (!sessionId) return null;
    try {
      const windowMs = Number(maxAgeMs);
      const row =
        Number.isFinite(windowMs) && windowMs > 0
          ? this.db.get(
              'SELECT * FROM memory_trace WHERE session_id = ? AND kind = ? AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT 1',
              String(sessionId),
              String(kind || 'truth'),
              Number(now) - windowMs,
            )
          : this.db.get(
              'SELECT * FROM memory_trace WHERE session_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT 1',
              String(sessionId),
              String(kind || 'truth'),
            );
      return row ? this.present(row) : null;
    } catch (error) {
      this.logger?.warn?.(`[traces] 读取失败: ${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * 轻量后验：回答里断言了旧事，但本轮回溯没命中 → 标 unverified（未取证）。
   * 最近一条 truth 是 hit 就放行；是 miss 就改 unverified；压根没有 truth 记录就补一条 unverified。
   */
  markTruthUnverified({ ownerId = 'local', sessionId = null, text = '', force = false, sentences = null } = {}) {
    if (!sessionId) return null;
    try {
      const payload = Array.isArray(sentences) && sentences.length ? JSON.stringify(sentences.slice(0, 60)) : null;
      const row = this.db.get(
        "SELECT * FROM memory_trace WHERE session_id = ? AND kind = 'truth' ORDER BY created_at DESC, id DESC LIMIT 1",
        String(sessionId),
      );
      if (row) {
        if (row.status === 'hit' && !force) return { verified: true, id: Number(row.id), status: 'hit' };
        if (payload) {
          if (row.status !== 'unverified') this.db.run("UPDATE memory_trace SET status = 'unverified', sentences = ? WHERE id = ?", payload, row.id);
          else this.db.run('UPDATE memory_trace SET sentences = ? WHERE id = ?', payload, row.id);
        } else if (row.status !== 'unverified') {
          this.db.run("UPDATE memory_trace SET status = 'unverified' WHERE id = ?", row.id);
        }
        return { verified: false, id: Number(row.id), status: 'unverified' };
      }
      const id = this.record({
        ownerId,
        sessionId,
        kind: 'truth',
        query: String(text ?? '').slice(0, 200),
        items: [],
        status: 'unverified',
        allowEmpty: true,
        sentences: Array.isArray(sentences) ? sentences : null,
      });
      return { verified: false, id, status: 'unverified' };
    } catch (error) {
      this.logger?.warn?.(`[traces] 后验标记失败: ${error?.message ?? error}`);
      return null;
    }
  }

  /** 把逐句后验结论（每句 支持/无出处）写进最近一条 truth 轨迹的 sentences。 */
  recordTruthSentences({ ownerId = 'local', sessionId = null, sentences = null } = {}) {
    if (!sessionId || !Array.isArray(sentences) || sentences.length === 0) return null;
    try {
      const row = this.db.get(
        "SELECT id FROM memory_trace WHERE session_id = ? AND kind = 'truth' ORDER BY created_at DESC, id DESC LIMIT 1",
        String(sessionId),
      );
      if (!row) return null;
      this.db.run('UPDATE memory_trace SET sentences = ? WHERE id = ?', JSON.stringify(sentences.slice(0, 60)), row.id);
      return { verified: true, id: Number(row.id), status: 'hit' };
    } catch (error) {
      this.logger?.warn?.(`[traces] 逐句后验落痕失败: ${error?.message ?? error}`);
      return null;
    }
  }

  /** 回答里出现了注入条目的实词（≥2 或条目本身就短）→ 记 consumed。 */
  markConsumed({ sessionId, text } = {}) {
    if (!sessionId || !text) return 0;
    try {
      const answerTerms = new Set(uniqueTerms(text));
      if (answerTerms.size === 0) return 0;
      const rows = this.db.all("SELECT * FROM memory_trace WHERE session_id = ? AND status = 'assembled' ORDER BY created_at DESC LIMIT 5", String(sessionId));
      let marked = 0;
      for (const row of rows) {
        let items = [];
        try {
          items = JSON.parse(row.items || '[]');
        } catch {
          items = [];
        }
        const used = items.some((item) => {
          const itemTerms = [...new Set(uniqueTerms(item.text || ''))];
          if (itemTerms.length === 0) return false;
          const hits = itemTerms.filter((t) => answerTerms.has(t)).length;
          return hits >= Math.min(2, itemTerms.length);
        });
        if (used) {
          this.db.run("UPDATE memory_trace SET status = 'consumed', consumed_at = ? WHERE id = ?", Date.now(), row.id);
          marked += 1;
        }
      }
      return marked;
    } catch (error) {
      this.logger?.warn?.(`[traces] 标记失败: ${error?.message ?? error}`);
      return 0;
    }
  }

  prune() {
    try {
      const keep = Math.max(20, Number(this.keep) || 500);
      this.db.run('DELETE FROM memory_trace WHERE id NOT IN (SELECT id FROM memory_trace ORDER BY created_at DESC LIMIT ?)', keep);
    } catch {
      /* ignore */
    }
  }

  stats(ownerId) {
    const owner = String(ownerId || 'local');
    const total = Number(this.db.get('SELECT COUNT(*) AS n FROM memory_trace WHERE owner_id = ?', owner)?.n || 0);
    const consumed = Number(this.db.get("SELECT COUNT(*) AS n FROM memory_trace WHERE owner_id = ? AND status = 'consumed'", owner)?.n || 0);
    return { total, consumed };
  }
}
