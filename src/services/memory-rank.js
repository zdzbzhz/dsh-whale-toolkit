/**
 * 记忆服务 mixin（由 memory.js Object.assign 到 MemoryService.prototype）。
 */

import path from 'node:path';
import fs from 'node:fs';
import { ensureDir, atomicWrite, readText, safeName, exists } from '../util/fsx.js';
import { newId } from '../util/misc.js';
import { normalizeSpace, uniqueTerms, bigramSet, jaccard, sha1, snippetOf, truncate, fmtTime, todayKey } from '../util/text.js';
import { replacePronoun } from './person.js';
import { cosine } from './embeddings.js';
import { DEFAULTS, parseJsonObject, metaOf, relatedOf, itemFromRow, tombstoneFromRow, EXPAND_SYSTEM_PROMPT, JUDGE_SYSTEM_PROMPT, DISTILL_SYSTEM_PROMPT } from './memory-helpers.js';

export const rankMethods = {
  search(owner, query, { limit = 8, includeSuperseded = false, includeArchived = false, touch = false, applyMood = true } = {}) {
    const ownerId = safeName(owner || 'local', 'local');
    const terms = uniqueTerms(query).slice(0, 32);
    if (terms.length === 0) return [];
    const rows = this.list(ownerId, { includeSuperseded, includeArchived, limit: 2000 });
    if (rows.length === 0) return [];
    const total = rows.length;
    const hotMap = this.hotnessMap(ownerId);
    const docs = rows.map((row) => {
      const textTerms = uniqueTerms(row.text);
      const tf = new Map();
      for (const t of textTerms) tf.set(t, (tf.get(t) || 0) + 1);
      return {
        row,
        tf,
        keyTerms: new Set(uniqueTerms(`${row.topic} ${row.key ?? ''} ${(row.related || []).join(' ')}`)),
        len: Math.max(1, textTerms.length),
      };
    });
    const df = new Map();
    for (const doc of docs) {
      for (const t of new Set([...doc.tf.keys(), ...doc.keyTerms])) df.set(t, (df.get(t) || 0) + 1);
    }
    const now = Date.now();
    const scored = [];
    for (const doc of docs) {
      let score = 0;
      let hits = 0;
      for (const term of terms) {
        const freq = df.get(term) || 0;
        const idf = Math.log(1 + (total - freq + 0.5) / (freq + 0.5));
        let weight = 0;
        if (doc.tf.has(term)) weight += (doc.tf.get(term) / (doc.tf.get(term) + 0.5)) * (1 / Math.sqrt(doc.len));
        if (doc.keyTerms.has(term)) weight += 0.8;
        if (weight > 0) {
          score += idf * weight;
          hits += 1;
        }
      }
      if (hits === 0) continue;
      const ageDays = Math.max(0, now - doc.row.updatedAt) / 86400000;
      score += 0.05 * Math.exp(-ageDays / 180);
      const hotness = hotMap.get(doc.row.topic) || 0;
      score *= this.heatFactor(hotness);
      if (applyMood) score *= this.moodFactor(doc.row, ownerId);
      scored.push({ ...doc.row, score, hotness, snippet: snippetOf(doc.row.text, terms, 220) });
    }
    scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    const out = scored.slice(0, Math.max(1, Math.min(50, Number(limit) || 8)));
    if (touch && out.length) {
      try {
        for (const topic of new Set(out.map((r) => r.topic))) this.bumpUsage(ownerId, topic, 'search', 1);
      } catch {
        /* ignore */
      }
    }
    return out;
  },
  async embedItems({ owner = 'local', limit = 50, force = false, batchSize = null } = {}) {
    const embedder = this.embedder;
    if (!embedder || !embedder.enabled) return { ok: false, embedded: 0, failed: 0, message: '向量检索未启用（embeddings.enabled/provider）' };
    const ownerId = safeName(owner || 'local', 'local');
    const params = [ownerId];
    let sql = 'SELECT id, text FROM memory_item WHERE owner_id = ? AND deleted_at IS NULL';
    if (!force) {
      sql += ' AND id NOT IN (SELECT item_id FROM memory_vec WHERE owner_id = ?)';
      params.push(ownerId);
    }
    sql += ' ORDER BY updated_at DESC LIMIT ?';
    params.push(Math.max(1, Math.min(1000, Number(limit) || 50)));
    const rows = this.db.all(sql, ...params);
    if (rows.length === 0) return { ok: true, embedded: 0, failed: 0, message: '没有需要建向量的条目' };
    const size = Math.max(1, Math.min(128, Number(batchSize) || Number(embedder.options?.batchSize) || 16));
    let embedded = 0;
    let failed = 0;
    let lastMessage = '';
    for (let at = 0; at < rows.length; at += size) {
      const part = rows.slice(at, at + size);
      const res = await embedder.embed(part.map((r) => r.text));
      if (!res.ok || !Array.isArray(res.vectors)) {
        failed += part.length;
        lastMessage = res.message || 'embedding 失败';
        if (failed >= size * 2) break;
        continue;
      }
      for (let k = 0; k < part.length; k += 1) {
        const vec = res.vectors[k];
        if (!Array.isArray(vec) || vec.length === 0) continue;
        this.db.run(
          `INSERT INTO memory_vec(item_id, owner_id, dim, vec, updated_at) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET owner_id = excluded.owner_id, dim = excluded.dim, vec = excluded.vec, updated_at = excluded.updated_at`,
          part[k].id,
          ownerId,
          vec.length,
          JSON.stringify(vec),
          Date.now(),
        );
        embedded += 1;
      }
    }
    return { ok: embedded > 0 || failed === 0, embedded, failed, message: embedded ? `已建向量 ${embedded} 条` : lastMessage || '没有成功' };
  },
  async searchAsync(owner, query, { limit = 8, includeSuperseded = false, includeArchived = false, touch = false } = {}) {
    const ownerId = safeName(owner || 'local', 'local');
    const lexical = this.search(owner, query, { limit, includeSuperseded, includeArchived, touch: false, applyMood: false });
    const markSearch = (rows) => {
      if (touch && rows.length) {
        try {
          for (const topic of new Set(rows.map((r) => r.topic))) this.bumpUsage(ownerId, topic, 'search', 1);
        } catch {
          /* ignore */
        }
      }
    };
    const withMood = (rows) =>
      rows
        .map((r) => ({ ...r, score: r.score * this.moodFactor(r, ownerId) }))
        .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    const emb = this.embedder;
    if (!emb || !emb.enabled) {
      markSearch(lexical);
      return withMood(lexical);
    }
    let qvec = null;
    try {
      const res = await emb.embed([String(query ?? '')]);
      if (res.ok) qvec = res.vectors[0];
    } catch {
      qvec = null;
    }
    if (!Array.isArray(qvec)) {
      markSearch(lexical);
      return withMood(lexical);
    }
    const weight = Math.max(0, Math.min(1, Number(emb.options?.vectorWeight ?? 0.3)));
    const minScore = Math.max(0, Math.min(1, Number(emb.options?.minScore ?? 0.2)));
    const rows = this.list(ownerId, { includeSuperseded, includeArchived, limit: 2000 });
    if (rows.length === 0) return [];
    const vecMap = new Map();
    for (const v of this.db.all('SELECT item_id, vec FROM memory_vec WHERE owner_id = ?', ownerId)) {
      try {
        vecMap.set(v.item_id, JSON.parse(v.vec));
      } catch {
        /* ignore */
      }
    }
    const lexMap = new Map(lexical.map((r) => [r.id, r]));
    const now = Date.now();
    const hotMap = this.hotnessMap(ownerId, now);
    const terms = uniqueTerms(query).slice(0, 32);
    const merged = [];
    for (const row of rows) {
      const lex = lexMap.get(row.id);
      const vec = vecMap.get(row.id);
      const cos = Array.isArray(vec) ? cosine(qvec, vec) : 0;
      if (!lex && cos < minScore) continue;
      const base = lex ? lex.score : 0;
      const score = (base * (1 + weight * Math.max(0, cos)) + (cos >= minScore ? weight * cos * 0.5 : 0)) * this.moodFactor(row, ownerId);
      merged.push({
        ...row,
        score,
        cosine: Number(cos.toFixed(4)),
        hotness: lex?.hotness ?? hotMap.get(row.topic) ?? 0,
        snippet: lex?.snippet || snippetOf(row.text, terms, 220),
        via: lex ? (cos >= minScore ? 'lexical+vector' : 'lexical') : 'vector',
      });
    }
    merged.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    const out = merged.slice(0, Math.max(1, Math.min(50, Number(limit) || 8)));
    markSearch(out);
    return out;
  },
};
