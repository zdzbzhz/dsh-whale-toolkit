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

  record({ ownerId = 'local', sessionId = null, kind = 'recall', query = '', items = [] } = {}) {
    try {
      const snapshot = (items || []).slice(0, 12).map((it) => ({
        id: it.id ?? null,
        text: String(it.text ?? '').slice(0, 300),
        sessionId: it.sessionId ?? it.sourceSession ?? null,
        score: it.score ?? null,
      }));
      if (snapshot.length === 0) return null;
      const result = this.db.run(
        'INSERT INTO memory_trace(owner_id, session_id, kind, query, items, status, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        String(ownerId || 'local'),
        sessionId ? String(sessionId) : null,
        String(kind || 'recall'),
        String(query ?? '').slice(0, 500),
        JSON.stringify(snapshot),
        'assembled',
        Date.now(),
      );
      this.prune();
      return result?.lastInsertRowid ?? null;
    } catch (error) {
      this.logger?.warn?.(`[traces] 记录失败: ${error?.message ?? error}`);
      return null;
    }
  }

  list(ownerId, limit = 50) {
    const rows = this.db.all(
      'SELECT * FROM memory_trace WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?',
      String(ownerId || 'local'),
      Math.max(1, Math.min(500, Number(limit) || 50)),
    );
    return rows.map((r) => {
      let items = [];
      try {
        items = JSON.parse(r.items || '[]');
      } catch {
        items = [];
      }
      return {
        id: Number(r.id),
        ownerId: r.owner_id,
        sessionId: r.session_id,
        kind: r.kind,
        query: r.query ?? '',
        items,
        status: r.status,
        createdAt: Number(r.created_at),
        consumedAt: r.consumed_at ? Number(r.consumed_at) : null,
      };
    });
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
