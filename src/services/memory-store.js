/**
 * 记忆服务 mixin（由 memory.js Object.assign 到 MemoryService.prototype）。
 */

import { ensureDir, atomicWrite, readText, safeName } from '../util/fsx.js';
import { normalizeSpace, truncate, fmtTime, todayKey } from '../util/text.js';
import { metaOf, itemFromRow, tombstoneFromRow } from './memory-helpers.js';

export const storeMethods = {
  get(id) {
    const row = this.db.get('SELECT * FROM memory_item WHERE id = ?', String(id));
    return row ? itemFromRow(row) : null;
  },
  activeRows(owner, topic) {
    return this.db
      .all(
        "SELECT * FROM memory_item WHERE owner_id = ? AND topic = ? AND superseded_by IS NULL AND archived = 0 AND deleted_at IS NULL ORDER BY updated_at DESC",
        owner,
        topic,
      )
      .map(itemFromRow);
  },
  supersededRows(owner, topic) {
    return this.db
      .all(
        "SELECT * FROM memory_item WHERE owner_id = ? AND topic = ? AND superseded_by IS NOT NULL AND archived = 0 AND deleted_at IS NULL ORDER BY updated_at DESC",
        owner,
        topic,
      )
      .map(itemFromRow);
  },
  tombstoneRows(owner, topic) {
    return this.db.all('SELECT * FROM memory_tombstone WHERE owner_id = ? AND topic = ? ORDER BY deleted_at DESC', owner, topic).map(tombstoneFromRow);
  },
  read(owner, topic, { includeSuperseded = true } = {}) {
    const ownerId = safeName(owner || 'local', 'local');
    const topicName = safeName(topic || 'general', 'general');
    const items = this.activeRows(ownerId, topicName);
    const superseded = includeSuperseded ? this.supersededRows(ownerId, topicName) : [];
    const tombstones = includeSuperseded ? this.tombstoneRows(ownerId, topicName) : [];
    return { ownerId, topic: topicName, items, superseded, tombstones, markdown: readText(this.topicFile(ownerId, topicName), '') || '' };
  },
  list(owner, { topic = null, includeSuperseded = false, includeArchived = false, limit = 200 } = {}) {
    const ownerId = safeName(owner || 'local', 'local');
    const clauses = ['owner_id = ?', 'deleted_at IS NULL'];
    const params = [ownerId];
    if (topic) {
      clauses.push('topic = ?');
      params.push(safeName(topic, 'general'));
    }
    if (!includeSuperseded) clauses.push('superseded_by IS NULL');
    if (!includeArchived) clauses.push('archived = 0');
    const rows = this.db.all(
      `SELECT * FROM memory_item WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
      ...params,
      Math.max(1, Math.min(2000, Number(limit) || 200)),
    );
    return rows.map(itemFromRow);
  },
  listTopics(owner) {
    const ownerId = safeName(owner || 'local', 'local');
    return this.db
      .all(
        `SELECT topic,
                SUM(CASE WHEN superseded_by IS NULL AND archived = 0 THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN superseded_by IS NOT NULL AND archived = 0 THEN 1 ELSE 0 END) AS superseded,
                MAX(updated_at) AS updated
           FROM memory_item WHERE owner_id = ? AND deleted_at IS NULL
          GROUP BY topic ORDER BY updated DESC`,
        ownerId,
      )
      .map((r) => ({ topic: r.topic, active: Number(r.active || 0), superseded: Number(r.superseded || 0), updatedAt: Number(r.updated || 0) }));
  },
  bumpUsage(owner, topic, kind = 'read', n = 1, now = Date.now()) {
    const ownerId = safeName(owner || 'local', 'local');
    const topicName = safeName(topic || '', '');
    if (!topicName) return;
    this.bumpUsageRow(ownerId, topicName, kind, n, now);
    this.writeUsageFile(ownerId, now);
  },
  /** 只写 memory_usage 一行，不碰 usage.json（给批量用）。 */
  bumpUsageRow(ownerId, topicName, kind = 'read', n = 1, now = Date.now()) {
    const column = kind === 'search' ? 'searches' : kind === 'inject' ? 'injects' : 'reads';
    this.db.run(
      `INSERT INTO memory_usage(owner_id, topic, reads, searches, injects, last_used_at) VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, topic) DO UPDATE SET ${column} = ${column} + ?, last_used_at = excluded.last_used_at`,
      ownerId,
      topicName,
      kind === 'read' ? n : 0,
      kind === 'search' ? n : 0,
      kind === 'inject' ? n : 0,
      now,
      n,
    );
  },
  /** 一次记多个 topic 的热度：全写完后只重写一次 usage.json（原来每个 topic 都整份写盘）。 */
  bumpUsageMany(owner, topics, kind = 'read', n = 1, now = Date.now()) {
    const ownerId = safeName(owner || 'local', 'local');
    let changed = 0;
    for (const raw of topics || []) {
      const topicName = safeName(raw || '', '');
      if (!topicName) continue;
      this.bumpUsageRow(ownerId, topicName, kind, n, now);
      changed += 1;
    }
    if (changed) this.writeUsageFile(ownerId, now);
    return changed;
  },
  writeUsageFile(owner, now = Date.now()) {
    try {
      const ownerId = safeName(owner || 'local', 'local');
      const rows = this.db.all('SELECT * FROM memory_usage WHERE owner_id = ? ORDER BY last_used_at DESC', ownerId);
      const out = {};
      for (const row of rows) {
        const entry = {
          count: Number(row.reads || 0) + Number(row.searches || 0) + 0.5 * Number(row.injects || 0),
          reads: Number(row.reads || 0),
          searches: Number(row.searches || 0),
          injects: Number(row.injects || 0),
          hot: Number(this.decayedHot(row, now).toFixed(3)),
          lastUsed: fmtTime(row.last_used_at, 480).slice(0, 10),
          lastUsedAt: Number(row.last_used_at || 0),
        };
        out[`topic:${row.topic}`] = entry;
      }
      ensureDir(this.ownerDir(ownerId));
      atomicWrite(this.usageFile(ownerId), `${JSON.stringify(out, null, 2)}\n`);
    } catch {
      /* usage.json 写不了不影响记忆 */
    }
  },
  usageOf(owner, now = Date.now()) {
    const ownerId = safeName(owner || 'local', 'local');
    const rows = this.db.all('SELECT * FROM memory_usage WHERE owner_id = ?', ownerId);
    const topics = rows
      .map((row) => ({
        topic: row.topic,
        reads: Number(row.reads || 0),
        searches: Number(row.searches || 0),
        injects: Number(row.injects || 0),
        count: Number(row.reads || 0) + Number(row.searches || 0) + 0.5 * Number(row.injects || 0),
        lastUsedAt: Number(row.last_used_at || 0),
        hotness: Number(this.decayedHot(row, now).toFixed(3)),
      }))
      .sort((a, b) => b.hotness - a.hotness || b.lastUsedAt - a.lastUsedAt);
    return { ownerId, topics, totalHot: Number(topics.reduce((n, t) => n + t.hotness, 0).toFixed(3)), file: this.usageFile(ownerId) };
  },
  hotnessMap(owner, now = Date.now()) {
    const map = new Map();
    try {
      for (const t of this.usageOf(owner, now).topics) map.set(t.topic, t.hotness);
    } catch {
      /* ignore */
    }
    return map;
  },
  heatFactor(hot) {
    const weight = Math.max(0, Math.min(1, Number(this.config.hotWeight) || 0));
    return 1 + weight * Math.min(1, (Number(hot) || 0) / 5);
  },
  decayedHot(row, now = Date.now()) {
    const count = Number(row?.reads || 0) + Number(row?.searches || 0) + 0.5 * Number(row?.injects || 0);
    if (!count) return 0;
    const ageDays = Math.max(0, now - Number(row?.last_used_at || now)) / 86400000;
    const half = Math.max(1, Number(this.config.hotHalfLifeDays) || 30);
    return count * Math.pow(0.5, ageDays / half);
  },
  markConsulted(sessionId, topic) {
    if (!sessionId || !topic) return;
    const key = String(sessionId);
    if (!this.consulted.has(key)) this.consulted.set(key, new Map());
    const map = this.consulted.get(key);
    map.delete(String(topic));
    map.set(String(topic), Date.now());
    if (map.size > 64) map.delete(map.keys().next().value);
  },
  markCompaction(sessionId) {
    if (!sessionId) return;
    this.compactionPending.set(String(sessionId), true);
  },
  takeCompactionTopics(sessionId, ownerId, limit = 5) {
    const key = String(sessionId || '');
    if (!key || !this.compactionPending.get(key)) return [];
    this.compactionPending.delete(key);
    const map = this.consulted.get(key);
    if (!map || map.size === 0) return [];
    const owner = safeName(ownerId || 'local', 'local');
    const wanted = [...map.keys()].slice(-Math.max(1, Math.min(20, Number(limit) || 5)));
    const out = [];
    for (const topic of wanted) {
      const row = this.db.get(
        'SELECT topic, text, updated_at FROM memory_item WHERE owner_id = ? AND topic = ? AND superseded_by IS NULL AND archived = 0 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1',
        owner,
        topic,
      );
      if (row) out.push({ topic, text: truncate(normalizeSpace(row.text).replace(/\s+/g, ' '), 180), updatedAt: Number(row.updated_at) });
    }
    const hotMap = this.hotnessMap(owner);
    out.sort((a, b) => (hotMap.get(b.topic) || 0) - (hotMap.get(a.topic) || 0) || b.updatedAt - a.updatedAt);
    try {
      this.bumpUsageMany(owner, out.map((item) => item.topic), 'inject', 1);
    } catch {
      /* ignore */
    }
    return out;
  },
  autoQuotaToday(owner) {
    const ownerId = safeName(owner || 'local', 'local');
    return Number(this.db.get('SELECT count FROM auto_quota WHERE owner_id = ? AND day = ?', ownerId, todayKey())?.count || 0);
  },
  consumeAutoQuota(owner, n, limit) {
    const ownerId = safeName(owner || 'local', 'local');
    const ceiling = Math.max(0, Number(limit) || 0);
    const used = this.autoQuotaToday(ownerId);
    const allowed = Math.max(0, Math.min(Number(n) || 0, ceiling - used));
    if (allowed > 0) {
      this.db.run(
        'INSERT INTO auto_quota(owner_id, day, count) VALUES(?, ?, ?) ON CONFLICT(owner_id, day) DO UPDATE SET count = auto_quota.count + excluded.count',
        ownerId,
        todayKey(),
        allowed,
      );
    }
    return allowed;
  },
  stats() {
    const row = this.db.get(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN superseded_by IS NULL AND archived = 0 AND deleted_at IS NULL THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN superseded_by IS NOT NULL AND deleted_at IS NULL THEN 1 ELSE 0 END) AS superseded,
              SUM(CASE WHEN archived = 1 AND deleted_at IS NULL THEN 1 ELSE 0 END) AS archived,
              SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deleted
         FROM memory_item`,
    );
    const core = this.db.get("SELECT COUNT(*) AS n FROM memory_item WHERE layer = 'core'");
    return {
      total: Number(row?.total || 0),
      active: Number(row?.active || 0),
      superseded: Number(row?.superseded || 0),
      archived: Number(row?.archived || 0),
      deleted: Number(row?.deleted || 0),
      coreItems: Number(core?.n || 0),
    };
  },
  setRelated(id, terms) {
    const list = [...new Set((terms || []).map((x) => String(x).trim()).filter((x) => x.length >= 1 && x.length <= 12))].slice(0, 12);
    this.db.run('UPDATE memory_item SET related = ? WHERE id = ?', JSON.stringify(list), String(id));
    return list;
  },
  emitChanged(ownerId, topic, extra = {}) {
    try {
      this.bus?.emit('memory/changed', { ownerId, topic, ...extra });
    } catch {
      /* ignore */
    }
  },
  setPerson(person) {
    this.person = person || null;
  },
  setMoodSignal(fn) {
    this.moodSignal = typeof fn === 'function' ? fn : null;
  },
  setEmbedder(embedder) {
    this.embedder = embedder || null;
  },
  /** recall 挂进来的向量预热入口（新记忆写入/改写时调用）。 */
  setVecWarm(fn) {
    this.vecWarm = typeof fn === 'function' ? fn : null;
  },
  setLlm(fn, config = {}) {
    this.llm = typeof fn === 'function' ? fn : null;
    this.llmConfig = config || {};
  },
  init() {
    try {
      this.archiveStale();
    } catch (error) {
      this.logger?.warn?.(`[memory] 归档检查失败: ${error?.message ?? error}`);
    }
  },
  /** 当前情绪信号（只读一次 DB）；给排序时每个候选复用，别每行都查一次库。 */
  moodSignalOf(owner = null) {
    if (!this.moodSignal) return null;
    try {
      return this.moodSignal(owner);
    } catch {
      return null;
    }
  },
  moodFactor(row, owner = null, signal = undefined) {
    if (!this.moodSignal) return 1;
    const weight = Number(this.config.moodWeight ?? 0.3);
    if (!(weight > 0)) return 1;
    const emotion = metaOf(row).emotion;
    if (!emotion || typeof emotion !== 'object') return 1;
    const polarity = Number(emotion.polarity) || 0;
    if (!polarity) return 1;
    // 不传 signal 时按老行为自己查；排序处会传一次查好的 signal
    const sig = signal === undefined ? this.moodSignalOf(owner) : signal;
    if (!sig || !sig.polarity || !(Number(sig.strength) > 0)) return 1;
    const align = polarity === sig.polarity ? 1 : -0.5;
    const strength = Math.max(0, Math.min(1, Number(sig.strength) || 0));
    return Math.max(0.5, 1 + weight * align * strength);
  },
};
