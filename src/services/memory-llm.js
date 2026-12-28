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

export const llmMethods = {
  async expandRelated({ owner = 'local', topic = null, limit = 12, force = false, agent = null, llm = null } = {}) {
    const fn = llm || this.llm;
    if (!fn) return { ok: false, expanded: 0, message: '没有可用的模型（ctx.llm 不可用）' };
    const ownerId = safeName(owner || 'local', 'local');
    const params = [ownerId];
    let sql = 'SELECT id, text FROM memory_item WHERE owner_id = ? AND superseded_by IS NULL AND archived = 0 AND deleted_at IS NULL';
    if (topic) {
      sql += ' AND topic = ?';
      params.push(safeName(topic, 'general'));
    }
    if (!force) sql += " AND (related IS NULL OR related = '' OR related = '[]')";
    sql += ' ORDER BY updated_at DESC LIMIT ?';
    params.push(Math.max(1, Math.min(30, Number(limit) || 12)));
    const rows = this.db.all(sql, ...params);
    if (rows.length === 0) return { ok: true, expanded: 0, message: '没有需要扩词的记忆' };
    const prompt = rows.map((r, i) => `${i + 1}|${truncate(normalizeSpace(r.text).replace(/\s+/g, ' '), 200)}`).join('\n');
    const res = await fn({ system: EXPAND_SYSTEM_PROMPT, prompt, maxTokens: 500, temperature: 0.1, agent });
    if (!res || res.ok === false) return { ok: false, expanded: 0, message: res?.message || '模型调用失败' };
    let expanded = 0;
    for (const line of String(res.text || '').split('\n')) {
      const m = /^\s*(\d+)\s*\|\s*(.+)$/.exec(line);
      if (!m) continue;
      const row = rows[Number(m[1]) - 1];
      if (!row) continue;
      const terms = m[2]
        .split(/[\s,，、]+/)
        .map((x) => x.trim())
        .filter((x) => x.length >= 1 && x.length <= 12)
        .slice(0, 8);
      if (terms.length) {
        this.setRelated(row.id, terms);
        expanded += 1;
      }
    }
    if (expanded) this.emitChanged(ownerId, topic || '*', { expanded });
    return { ok: true, expanded, message: `扩词 ${expanded}/${rows.length} 条` };
  },
  async distill({ owner = 'local', source, topic = 'general', apply = true, maxItems = 8, agent = null, llm = null, sessionId = null } = {}) {
    const fn = llm || this.llm;
    if (!fn) return { ok: false, message: '没有可用的模型（ctx.llm 不可用）', candidates: [] };
    const text = String(source ?? '').trim();
    if (!text) return { ok: false, message: 'source 为空', candidates: [] };
    const ownerId = safeName(owner || 'local', 'local');
    const prompt = `会话片段：\n${truncate(text, 6000)}\n\n现有记忆索引（避免重复）：\n${this.renderIndex(ownerId, 800) || '（空）'}\n\n最多 ${Math.max(1, Math.min(20, Number(maxItems) || 8))} 条，只输出 JSON 数组。`;
    const res = await fn({ system: DISTILL_SYSTEM_PROMPT, prompt, maxTokens: 900, temperature: 0.1, agent });
    if (!res || res.ok === false) return { ok: false, message: res?.message || '模型调用失败', candidates: [] };
    const raw = String(res.text || '');
    let parsed = [];
    const start = raw.indexOf('[');
    const end = raw.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        const arr = JSON.parse(raw.slice(start, end + 1));
        if (Array.isArray(arr)) parsed = arr.filter((x) => x && typeof x === 'object' && typeof x.text === 'string' && x.text.trim());
      } catch {
        parsed = [];
      }
    }
    if (parsed.length === 0) {
      parsed = raw
        .split('\n')
        .map((l) => l.replace(/^[-*•\d.\s]+/, '').trim())
        .filter((l) => l.length >= 4)
        .slice(0, Number(maxItems) || 8)
        .map((line) => ({ text: line }));
    }
    const candidates = parsed.slice(0, Math.max(1, Math.min(20, Number(maxItems) || 8))).map((c) => ({
      text: String(c.text).trim(),
      topic: safeName(c.topic || topic || 'general', 'general'),
      key: c.key ? String(c.key).trim() : null,
      importance: Number(c.importance) || 1,
    }));
    const applied = apply && candidates.length ? this.applyCandidates(ownerId, candidates, { source: 'llm:distill', kind: 'llm', sessionId }) : null;
    return { ok: true, candidates, applied, message: `提炼出 ${candidates.length} 条` };
  },
  async judgeTurn({ owner = 'local', userText, assistantText = '', llm = null, agent = null, maxItems = 3 } = {}) {
    const fn = llm || this.llm;
    if (!fn) return { ok: false, shouldRemember: false, candidates: [], message: '没有可用的模型（ctx.llm 不可用）' };
    const user = String(userText ?? '').trim();
    if (!user) return { ok: true, shouldRemember: false, candidates: [] };
    const prompt = `这一轮对话：\n用户：${truncate(user, 2000)}\n助手：${truncate(String(assistantText ?? ''), 1500)}\n\n判断这一轮里有没有值得长期记住的事实。最多 ${Math.max(1, Math.min(8, Number(maxItems) || 3))} 条。只输出 JSON。`;
    let res;
    try {
      res = await fn({ system: JUDGE_SYSTEM_PROMPT, prompt, maxTokens: 700, temperature: 0.1, agent });
    } catch (error) {
      return { ok: false, shouldRemember: false, candidates: [], message: String(error?.message ?? error) };
    }
    if (!res || res.ok === false) return { ok: false, shouldRemember: false, candidates: [], message: res?.message || '模型调用失败' };
    const raw = String(res.text || '');
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    let obj = null;
    if (start >= 0 && end > start) {
      try {
        obj = JSON.parse(raw.slice(start, end + 1));
      } catch {
        obj = null;
      }
    }
    if (!obj || typeof obj !== 'object') return { ok: true, shouldRemember: false, candidates: [], message: '模型输出无法解析（按不记处理）' };
    const items = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.candidates) ? obj.candidates : [];
    const candidates = items
      .filter((c) => c && typeof c === 'object' && typeof c.text === 'string' && c.text.trim())
      .slice(0, Math.max(1, Math.min(8, Number(maxItems) || 3)))
      .map((c) => ({
        text: c.text.trim(),
        topic: safeName(c.topic || 'general', 'general'),
        key: c.key ? String(c.key).trim() : null,
        importance: Number(c.importance) || 1,
      }));
    const shouldRemember = obj.shouldRemember === true && candidates.length > 0;
    return { ok: true, shouldRemember, candidates: shouldRemember ? candidates : [] };
  },
};
