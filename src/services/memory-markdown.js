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

export const markdownMethods = {
  ownerDir(owner) {
    return path.join(this.root, safeName(owner || 'local', 'local'));
  },
  topicsDir(owner) {
    return path.join(this.ownerDir(owner), 'topics');
  },
  archiveDir(owner) {
    return path.join(this.ownerDir(owner), 'archive');
  },
  backupDir(owner) {
    return path.join(this.ownerDir(owner), '.backup');
  },
  topicFile(owner, topic) {
    return path.join(this.topicsDir(owner), `${safeName(topic, 'general')}.md`);
  },
  nowFile(owner) {
    return path.join(this.ownerDir(owner), 'now.md');
  },
  coreFile(owner) {
    return path.join(this.ownerDir(owner), 'core.md');
  },
  usageFile(owner) {
    return path.join(this.ownerDir(safeName(owner || 'local', 'local')), 'usage.json');
  },
  renderIndex(owner, maxChars = this.config.indexMaxChars, { mode = this.config.indexMode || 'all' } = {}) {
    if (mode === 'recall') {
      return '【长期记忆 · 按需召回】主题索引已收起：用 guizhou_memory_search(query) 找相关记忆，guizhou_memory_read(topic) 读全文。';
    }
    const ownerId = safeName(owner || 'local', 'local');
    const hotMap = this.hotnessMap(ownerId);
    const topics = this.listTopics(ownerId)
      .filter((t) => t.active > 0)
      .sort((a, b) => (hotMap.get(b.topic) || 0) - (hotMap.get(a.topic) || 0) || b.updatedAt - a.updatedAt);
    if (topics.length === 0) return '';
    // 一次查出所有生效条目的最新文本（按 topic, updated_at DESC），不再每个 topic 一条 SELECT
    const latestByTopic = new Map();
    for (const row of this.db.all(
      'SELECT topic, text FROM memory_item WHERE owner_id = ? AND superseded_by IS NULL AND archived = 0 AND deleted_at IS NULL ORDER BY topic, updated_at DESC',
      ownerId,
    )) {
      if (!latestByTopic.has(row.topic)) latestByTopic.set(row.topic, normalizeSpace(row.text).replace(/\s+/g, ' ').slice(0, 80));
    }
    const lines = [];
    let used = 0;
    for (const t of topics) {
      const first = latestByTopic.get(t.topic) || '';
      const hot = hotMap.get(t.topic) || 0;
      const heat = hot >= 0.05 ? `，热 ${hot.toFixed(1)}` : '';
      const line = `- ${t.topic}（${t.active} 条，${fmtTime(t.updatedAt).slice(0, 10)}${heat}）：${first}`;
      if (used + line.length > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length === 0) return '';
    return `【长期记忆索引】（用 guizhou_memory_read(topic) 读全文；与人格核心冲突时以人格核心为准）\n${lines.join('\n')}`;
  },
  getCore(owner) {
    return readText(this.coreFile(safeName(owner || 'local', 'local')), '') || '';
  },
  backupMd(file, backupRoot, prefix, keep = this.config.mdBackupKeep) {
    try {
      if (!exists(file)) return;
      ensureDir(backupRoot);
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
      const stem = safeName(prefix, 'x');
      const target = path.join(backupRoot, `${stem}-${stamp}.md`);
      if (target !== file) fs.copyFileSync(file, target);
      const keepCount = Math.max(1, Number(keep) || 20);
      const listed = fs
        .readdirSync(backupRoot)
        .filter((n) => n.startsWith(`${stem}-`) && n.endsWith('.md'))
        .sort()
        .reverse();
      for (const old of listed.slice(keepCount)) {
        try {
          fs.rmSync(path.join(backupRoot, old), { force: true });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 备份失败不影响写入 */
    }
  },
  normalizeText(text) {
    return normalizeSpace(String(text ?? '')).replace(/^[ \t]+|[ \t]+$/gm, '');
  },
  setCore(owner, text) {
    const ownerId = safeName(owner || 'local', 'local');
    const next = this.normalizeText(text);
    if (Buffer.byteLength(next, 'utf8') > Number(this.config.coreMaxBytes || 65536)) {
      throw new Error(`core 超过上限 ${this.config.coreMaxBytes} 字节`);
    }
    const file = this.coreFile(ownerId);
    this.backupMd(file, this.backupDir(ownerId), 'core');
    ensureDir(this.ownerDir(ownerId));
    atomicWrite(file, next.endsWith('\n') ? next : `${next}\n`);
    this.emitChanged(ownerId, '__core__', { core: true });
    return { bytes: Buffer.byteLength(next, 'utf8'), chars: next.length };
  },
  appendCore(owner, section, content) {
    const ownerId = safeName(owner || 'local', 'local');
    const body = this.normalizeText(content);
    if (!body) throw new Error('core append: content 不能为空');
    const current = this.getCore(ownerId);
    const at = new Date();
    const day = at.toLocaleDateString('sv-SE');
    const clock = at.toTimeString().slice(0, 5);
    const heading = `## ${day} ${clock}${section ? ` — ${section}` : ''}`;
    const joined = `${current && !current.endsWith('\n') ? `${current}\n` : current}\n${heading}\n\n${body}\n`;
    return this.setCore(ownerId, joined);
  },
  rewriteTopic({ owner = 'local', topic = 'general', content, source = null, sessionId = null } = {}) {
    const ownerId = safeName(owner || 'local', 'local');
    const topicName = safeName(topic || 'general', 'general');
    const norm = this.normalizeText(content);
    const active = this.db
      .all(
        'SELECT id FROM memory_item WHERE owner_id = ? AND topic = ? AND superseded_by IS NULL AND archived = 0 AND deleted_at IS NULL',
        ownerId,
        topicName,
      )
      .map((r) => r.id);
    if (!norm) {
      for (const id of active) this.forget(id, { reason: 'rewrite-clear' });
      return { ok: true, cleared: active.length, bytes: 0 };
    }
    const res = this.remember({ ownerId, topic: topicName, text: norm, source, sessionId });

    let superseded = 0;
    const now = Date.now();
    for (const id of active) {
      if (id === res.id) continue;
      const change = this.db.run('UPDATE memory_item SET superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL', res.id, now, id);
      if (change && Number(change.changes) > 0) superseded += 1;
    }
    if (superseded) {
      this.rebuildTopicFile(ownerId, topicName);
      this.emitChanged(ownerId, topicName, { id: res.id, rewritten: true });
    }
    return { ok: true, id: res.id, bytes: Buffer.byteLength(norm, 'utf8'), superseded, action: res.action };
  },
  renderCore(owner, maxChars = this.config.coreMaxChars) {
    const text = this.getCore(owner);
    if (!text.trim()) return '';
    const cap = Math.max(200, Number(maxChars) || 8000);
    const head = '【核心记忆（每轮常驻，规则性内容；也可以用 guizhou_core_rewrite 更新）】\n';
    const body = text.trim();
    if (head.length + body.length <= cap) return head + body;
    return `${head}${truncate(body, Math.max(100, cap - head.length))}\n\n（core 过长已截断，完整内容用 guizhou_core_read 读取）`;
  },
  rebuildTopicFile(owner, topic) {
    const ownerId = safeName(owner || 'local', 'local');
    const topicName = safeName(topic || 'general', 'general');
    const active = this.activeRows(ownerId, topicName);
    const superseded = this.supersededRows(ownerId, topicName);
    const tombstones = this.tombstoneRows(ownerId, topicName);
    const file = this.topicFile(ownerId, topicName);
    this.backupMd(file, this.backupDir(ownerId), `topic-${topicName}`);
    const lines = [];
    lines.push(`# 记忆 · ${topicName}`, '');
    lines.push(`> owner：${ownerId} ｜ 更新：${fmtTime(Date.now())} ｜ 生效 ${active.length} 条 / 已取代 ${superseded.length} 条 / 已删除 ${tombstones.length} 条`, '');
    lines.push('> 本文件由「鲸鱼工具箱」从 SQLite 生成，可读、可备份；写入请走插件或工具。', '');
    if (active.length) {
      lines.push('## 生效', '');
      for (const item of active) {
        lines.push(`### ${item.id}${item.key ? ` ｜ key: ${item.key}` : ''} ｜ ${fmtTime(item.updatedAt)}`, '');
        lines.push(item.text, '');
        lines.push(`> 来源：${item.source || '手动'}${item.related && item.related.length ? ` ｜ 检索词：${item.related.join(' ')}` : ''}`, '');
      }
    }
    if (superseded.length) {
      lines.push('## 已取代（留痕，不删）', '');
      for (const item of superseded) {
        lines.push(`### ${item.id} ｜ 被 ${item.supersededBy} 取代 ｜ ${fmtTime(item.updatedAt)}`, '');
        lines.push(item.text, '');
        lines.push(`> 来源：${item.source || '手动'}`, '');
      }
    }
    if (tombstones.length) {
      lines.push('## 已删除（墓碑）', '');
      for (const t of tombstones) {
        lines.push(`### ${t.id} ｜ ${fmtTime(t.deletedAt)} ｜ ${t.reason || '手动'}`, '');
        lines.push(t.text, '');
        lines.push('', '');
      }
    }
    atomicWrite(file, lines.join('\n'));
  },
  archiveStale(now = Date.now()) {
    const days = Math.max(7, Number(this.config.archiveAfterDays) || 180);
    const cutoff = now - days * 86400000;
    const groups = this.db.all(
      `SELECT owner_id, topic, MAX(updated_at) AS newest FROM memory_item
        WHERE superseded_by IS NULL AND archived = 0 AND deleted_at IS NULL
        GROUP BY owner_id, topic HAVING newest < ?`,
      cutoff,
    );
    let moved = 0;
    for (const g of groups) {
      const rows = this.db
        .all('SELECT * FROM memory_item WHERE owner_id = ? AND topic = ? AND archived = 0 ORDER BY updated_at DESC', g.owner_id, g.topic)
        .map(itemFromRow);
      if (rows.length === 0) continue;
      const archiveFile = path.join(this.archiveDir(g.owner_id), `${safeName(g.topic, 'general')}.md`);
      const lines = [`# 归档记忆 · ${g.topic}`, '', `> owner：${g.owner_id} ｜ 归档时间：${fmtTime(now)} ｜ 原因：超过 ${this.config.archiveAfterDays} 天未更新`, ''];
      for (const item of rows) {
        lines.push(`## ${item.id}${item.key ? ` ｜ key: ${item.key}` : ''} ｜ ${fmtTime(item.updatedAt)}`, '', item.text, '', `> 来源：${item.source || '手动'}${item.supersededBy ? ` ｜ 被 ${item.supersededBy} 取代` : ''}`, '');
      }
      ensureDir(path.dirname(archiveFile));
      atomicWrite(archiveFile, lines.join('\n'));
      this.db.run('UPDATE memory_item SET archived = 1 WHERE owner_id = ? AND topic = ? AND archived = 0', g.owner_id, g.topic);
      try {
        const topicFile = this.topicFile(g.owner_id, g.topic);
        if (readText(topicFile, null) !== null) fs.rmSync(topicFile, { force: true });
      } catch {
        /* ignore */
      }
      this.emitChanged(g.owner_id, g.topic, { archived: true });
      moved += rows.length;
    }
    return moved;
  },
  setNow(owner, text) {
    const ownerId = safeName(owner || 'local', 'local');
    const norm = String(text ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+$/gm, '')
      .replace(/^\n+|\n+$/g, '');
    const now = Date.now();
    this.db.run(
      'INSERT INTO now(owner_id, text, updated_at) VALUES(?, ?, ?) ON CONFLICT(owner_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at',
      ownerId,
      norm,
      now,
    );
    ensureDir(this.ownerDir(ownerId));
    atomicWrite(this.nowFile(ownerId), `# 现在\n\n> owner：${ownerId} ｜ 更新：${fmtTime(now)}\n\n${norm}\n`);
    return { ownerId, updatedAt: now, chars: norm.length };
  },
  getNow(owner) {
    const ownerId = safeName(owner || 'local', 'local');
    const row = this.db.get('SELECT text, updated_at FROM now WHERE owner_id = ?', ownerId);
    return row ? { text: row.text, updatedAt: Number(row.updated_at) } : { text: '', updatedAt: 0 };
  },
};
