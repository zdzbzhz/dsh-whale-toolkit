/**
 * 记忆服务：人格核心之外的事实层（memory_item + topics/*.md）、当前层（now.md）、
 * 常驻核心（core.md）。SQLite 是索引，Markdown 是人读正文；写入走同一入口。
 * 支持：去重 / 同 key 或相似取代 / 删除墓碑 / 过期归档 / 热度 / 压缩恢复 / 可选向量 / LLM 扩词与提炼。
 */
import path from 'node:path';
import { ensureDir, safeName } from '../util/fsx.js';
import { newId } from '../util/misc.js';
import { bigramSet, jaccard, sha1 } from '../util/text.js';
import { replacePronoun } from './person.js';

import { DEFAULTS, metaOf, tombstoneFromRow } from './memory-helpers.js';
import { storeMethods } from './memory-store.js';
import { markdownMethods } from './memory-markdown.js';
import { rankMethods } from './memory-rank.js';
import { llmMethods } from './memory-llm.js';

export { EXPAND_SYSTEM_PROMPT, JUDGE_SYSTEM_PROMPT, DISTILL_SYSTEM_PROMPT } from './memory-helpers.js';

export class MemoryService {
  constructor({ db, dataRoot, config = {}, logger = null, bus = null, readOnly = false }) {
    this.db = db;
    this.dataRoot = dataRoot;
    this.config = { ...DEFAULTS, ...config };
    this.logger = logger;
    this.bus = bus;
    this.readOnly = !!readOnly;
    this.root = path.join(dataRoot, 'memory');
    this.consulted = new Map();
    this.compactionPending = new Map();
    this.llm = null;
    this.llmConfig = {};
    this.person = null;
    this.embedder = null;
    this.vecWarm = null;
    this.moodSignal = null;
    if (!this.readOnly) ensureDir(this.root);
    if (this.readOnly) {
      // 只读模式：DB 只读之外，所有会写库/写 Markdown 的方法也一律拒绝，不碰磁盘
      const blockers = [
        'remember',
        'supersede',
        'forget',
        'rewriteTopic',
        'setCore',
        'appendCore',
        'setNow',
        'bumpUsage',
        'bumpUsageMany',
        'bumpUsageRow',
        'writeUsageFile',
        'rebuildTopicFile',
        'archiveStale',
        'setRelated',
        'recodePronouns',
        'embedItems',
        'consumeAutoQuota',
        'backupMd',
      ];
      for (const name of blockers) {
        if (typeof this[name] === 'function') {
          this[name] = () => {
            throw new Error('只读模式（readOnly）：不写记忆');
          };
        }
      }
    }
  }



  /** 情绪一致性加权：同极性加分、反极性减分；当前情绪在阈值以下时信号为 null → 1。 */




  /* ---------------- 路径 ---------------- */









  /* ---------------- 读 ---------------- */








  /** 主题索引：标题 + 最新一条摘要（不塞全文），按热度排前。 */

  /* ---------------- 热度（usage.json） ---------------- */







  /* ---------------- core.md ---------------- */






  /** 整篇替换一个 topic（soul-md memory_rewrite 语义）：旧条目被新条取代留痕；空内容 = 清空转墓碑。 */


  /* ---------------- 检索 ---------------- */


  /* ---------------- 写 ---------------- */

  remember({ ownerId = 'local', topic = 'general', key = null, text, source = null, importance = 1, layer = 'fact', replaces = null, related = null, sessionId = null, emotion = null } = {}) {
    const owner = safeName(ownerId || 'local', 'local');
    const topicName = safeName(topic || 'general', 'general');
    let norm = this.normalizeText(text);
    if (!norm) throw new Error('memory write: text 不能为空');
    if (norm.length > this.config.maxItemChars) throw new Error(`memory write: text 超过上限 ${this.config.maxItemChars} 字`);
    if (this.person) {
      const sid =
        sessionId ||
        (source && typeof source === 'object' ? source.sessionId : null) ||
        (typeof source === 'string' && source.startsWith('auto:') ? source.slice(5) : null);
      try {
        norm = this.normalizeText(this.person.normalizeForMemory(norm, sid));
      } catch {
        /* 人称替换失败不影响写入 */
      }
    }
    const now = Date.now();
    let keyVal = key === null || key === undefined || String(key).trim() === '' ? null : String(key).trim();
    const hash = sha1(norm);
    const active = this.activeRows(owner, topicName);

    const exact = active.find((r) => metaOf(r).hash === hash);
    if (exact && !replaces) {
      this.db.run('UPDATE memory_item SET updated_at = ?, score = score + 0.2 WHERE id = ?', now, exact.id);
      this.warmVectors([norm]);
      return { id: exact.id, action: 'unchanged', reason: 'exact' };
    }

    let supersededId = null;
    let reason = null;
    if (replaces) {
      const old = this.db.get('SELECT * FROM memory_item WHERE id = ? AND owner_id = ? AND deleted_at IS NULL', replaces, owner);
      if (!old || old.superseded_by) throw new Error(`memory supersede: "${replaces}" 不是生效中的条目`);
      supersededId = old.id;
      reason = 'explicit';
      if (!keyVal) keyVal = old.key ?? null;
    } else if (keyVal) {
      const sameKey = active.find((r) => r.key === keyVal);
      if (sameKey) {
        supersededId = sameKey.id;
        reason = 'key';
      }
    }
    if (!supersededId) {
      const incoming = bigramSet(norm);
      let best = null;
      for (const row of active) {
        const sim = jaccard(incoming, bigramSet(row.text));
        if (sim >= this.config.dedupeSimilarity && (!best || sim > best.sim)) best = { row, sim };
      }
      if (best) {
        supersededId = best.row.id;
        reason = `similar:${best.sim.toFixed(2)}`;
        if (!keyVal) keyVal = best.row.key ?? null;
      }
    }

    const id = newId('mem');
    const meta = { hash, reason: reason || null, replaces: supersededId || null, importance: Number(importance) || 1 };
    if (emotion && typeof emotion === 'object') {
      meta.emotion = {
        label: String(emotion.label ?? ''),
        polarity: Number(emotion.polarity) || 0,
        intensity: String(emotion.intensity ?? ''),
        cue: emotion.cue ? String(emotion.cue) : null,
      };
    }
    const rel = Array.isArray(related) && related.length ? JSON.stringify(related.map(String).slice(0, 16)) : null;
    const sourceValue = source === null || source === undefined ? null : typeof source === 'string' ? source : JSON.stringify(source);
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO memory_item(id, owner_id, topic, "key", text, layer, source, created_at, updated_at, superseded_by, archived, score, meta, related)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
        id,
        owner,
        topicName,
        keyVal,
        norm,
        String(layer || 'fact'),
        sourceValue,
        now,
        now,
        Math.max(0.1, Number(importance) || 1),
        JSON.stringify(meta),
        rel,
      );
      if (supersededId) this.db.run('UPDATE memory_item SET superseded_by = ?, updated_at = ? WHERE id = ?', id, now, supersededId);
    });
    this.rebuildTopicFile(owner, topicName);
    this.emitChanged(owner, topicName, { id, action: supersededId ? 'superseded' : 'inserted', supersedes: supersededId });
    // 新写入/改写的文本：提前预热它的向量（不等到查询时才现算）
    this.warmVectors([norm]);
    return supersededId ? { id, action: 'superseded', supersedes: supersededId, reason } : { id, action: 'inserted', reason: null };
  }

  /** 批量应用候选：每条都走 remember（在当前最新状态上合并，不会整批覆盖别处写入）。 */
  applyCandidates(ownerId, candidates, { source = null, kind = 'candidate', sessionId = null } = {}) {
    const out = { inserted: 0, unchanged: 0, superseded: 0, errors: [], ids: [] };
    for (const cand of candidates || []) {
      try {
        const text = typeof cand === 'string' ? cand : cand?.text;
        if (!text || !String(text).trim()) continue;
        const res = this.remember({
          ownerId,
          topic: cand?.topic || 'general',
          key: cand?.key ?? null,
          text,
          source,
          importance: Number(cand?.importance) || 1,
          layer: kind,
          sessionId,
        });
        out[res.action] = (out[res.action] || 0) + 1;
        out.ids.push(res.id);
      } catch (error) {
        out.errors.push(String(error?.message ?? error));
      }
    }
    return out;
  }

  supersede(oldId, { text, source = null, importance = 1 } = {}) {
    const old = this.db.get('SELECT * FROM memory_item WHERE id = ?', String(oldId));
    if (!old) throw new Error(`memory supersede: 找不到条目 ${oldId}`);
    if (old.deleted_at) throw new Error(`memory supersede: 条目 ${oldId} 已删除`);
    if (old.superseded_by) throw new Error(`memory supersede: 条目 ${oldId} 已被 ${old.superseded_by} 取代`);
    if (Number(old.archived) === 1) throw new Error(`memory supersede: 条目 ${oldId} 已归档`);
    const norm = this.normalizeText(text);
    if (!norm) throw new Error('memory supersede: 新 text 不能为空');
    if (sha1(norm) === sha1(old.text)) {
      this.db.run('UPDATE memory_item SET updated_at = ? WHERE id = ?', Date.now(), old.id);
      this.warmVectors([norm]);
      return { id: old.id, action: 'unchanged', reason: 'same-text' };
    }
    return this.remember({ ownerId: old.owner_id, topic: old.topic, key: old.key, text: norm, source, importance, layer: old.layer, replaces: old.id });
  }

  forget(oldId, { reason = 'manual' } = {}) {
    const old = this.get(oldId);
    if (!old) throw new Error(`memory forget: 找不到条目 ${oldId}`);
    if (old.deletedAt) return { id: old.id, action: 'unchanged' };
    const now = Date.now();
    this.db.tx(() => {
      this.db.run('UPDATE memory_item SET deleted_at = ?, deleted_reason = ? WHERE id = ?', now, String(reason), old.id);
      this.db.run(
        `INSERT INTO memory_tombstone(id, owner_id, topic, "key", text, source, deleted_at, reason) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, deleted_at = excluded.deleted_at, reason = excluded.reason`,
        old.id,
        old.ownerId,
        old.topic,
        old.key,
        old.text,
        old.source,
        now,
        String(reason),
      );
    });
    this.rebuildTopicFile(old.ownerId, old.topic);
    this.emitChanged(old.ownerId, old.topic, { id: old.id, deleted: true });
    return { id: old.id, action: 'deleted' };
  }

  listTombstones(owner, limit = 100) {
    const ownerId = safeName(owner || 'local', 'local');
    return this.db
      .all('SELECT * FROM memory_tombstone WHERE owner_id = ? ORDER BY deleted_at DESC LIMIT ?', ownerId, Math.max(1, Math.min(1000, Number(limit) || 100)))
      .map(tombstoneFromRow);
  }




  /** 归档超过 archiveAfterDays 未更新的 topic（只挪不删）：标记 archived、写 archive/<topic>.md、删 topics 文件。 */

  /* ---------------- now.md ---------------- */



  /* ---------------- 压缩后恢复：查过的主题 ---------------- */




  /* ---------------- 自动记忆配额 ---------------- */



  /* ---------------- 向量 / 语义检索（可插拔） ---------------- */



  /* ---------------- 模型：扩词 / 提炼 / 判断 ---------------- */




  /** 换称呼后把已有记忆里的旧称呼一起换掉（只改 text，重建 topic Markdown）。 */
  recodePronouns({ from, to, owner = null } = {}) {
    const rows = owner
      ? this.db.all('SELECT id, owner_id, topic, text FROM memory_item WHERE owner_id = ? AND deleted_at IS NULL', String(owner))
      : this.db.all('SELECT id, owner_id, topic, text FROM memory_item WHERE deleted_at IS NULL');
    let changed = 0;
    const touched = new Set();
    const changedTexts = [];
    for (const row of rows) {
      const next = replacePronoun(row.text, from, to);
      if (next === row.text) continue;
      const currentMeta = metaOf({ meta: this.db.get('SELECT meta FROM memory_item WHERE id = ?', row.id)?.meta });
      const meta = { ...currentMeta, hash: sha1(next) };
      this.db.run('UPDATE memory_item SET text = ?, meta = ?, updated_at = ? WHERE id = ?', next, JSON.stringify(meta), Date.now(), row.id);
      touched.add(`${row.owner_id}\u0000${row.topic}`);
      changedTexts.push(next);
      changed += 1;
    }
    for (const key of touched) {
      const [ownerId, topic] = key.split('\u0000');
      this.rebuildTopicFile(ownerId, topic);
    }
    if (changedTexts.length) this.warmVectors(changedTexts);
    return { changed, topics: touched.size };
  }

  /** 把文本交给 recall 的 truth.warmTexts 提前预热向量（没挂钩/没开真向量时静默跳过）。 */
  warmVectors(texts) {
    if (typeof this.vecWarm !== 'function') return false;
    const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '')).filter((t) => t.trim());
    if (list.length === 0) return false;
    try {
      return this.vecWarm(list) !== false;
    } catch {
      return false;
    }
  }

}

Object.assign(MemoryService.prototype, storeMethods, markdownMethods, rankMethods, llmMethods);

export function createMemoryService(opts) {
  const service = new MemoryService(opts);
  if (!opts?.skipInit) service.init();
  return service;
}
