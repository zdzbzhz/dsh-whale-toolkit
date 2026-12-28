#!/usr/bin/env node
/**
 * 一次性迁移：把 fish-memory 的每会话 JSON（$DSH_HOME/fish-memory/<session>.json）导入鲸鱼工具箱（owner 维度）。
 *   topic = 第一条 tag（否则 category，再否则 fish）；key = 原「事实键」；text = 原 text。
 *   跳过已被取代的条目；默认不导入 QQ 群会话（加 --include-groups 才导）。
 * 用法：node scripts/import-fish-memory.mjs [--from DIR] [--owner local] [--dataDir DIR] [--dry-run] [--include-groups]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { readJson } from '../src/util/fsx.js';

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dryRun = argv.includes('--dry-run');
const includeGroups = argv.includes('--include-groups');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const from = path.resolve(option('--from', path.join(dshHome, 'fish-memory')));
const ownerId = String(option('--owner', 'local'));
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));

if (!fs.existsSync(from)) {
  console.error(`找不到 fish-memory 目录：${from}`);
  process.exit(2);
}

const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: dryRun });
app.init();
try {
  const memory = app.get('memory');
  const limit = Number(memory.config.maxItemChars) || 2000;
  const files = fs.readdirSync(from).filter((n) => n.endsWith('.json'));
  let skippedFiles = 0;
  let inserted = 0;
  let unchanged = 0;
  let superseded = 0;
  let candidates = 0;
  for (const name of files) {
    const sessionId = name.replace(/\.json$/, '');
    if (!includeGroups && sessionId.startsWith('onebot-group-')) {
      skippedFiles += 1;
      continue;
    }
    const store = readJson(path.join(from, name), null);
    if (!store || typeof store !== 'object') {
      skippedFiles += 1;
      continue;
    }
    for (const item of Array.isArray(store.memories) ? store.memories : []) {
      if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
      if (item['已被取代']) continue;
      const tags = Array.isArray(item.tags) ? item.tags.filter((x) => typeof x === 'string' && x.trim()) : [];
      const topic = String(tags[0] || item.category || 'fish').slice(0, 40);
      const key = typeof item['事实键'] === 'string' && item['事实键'].trim() ? item['事实键'].trim().slice(0, 80) : null;
      const text = item.text.length > limit ? `${item.text.slice(0, limit - 20)}\n…（导入时截断）` : item.text;
      candidates += 1;
      if (dryRun) {
        console.log(`- [${sessionId}] ${topic}${key ? ` · ${key}` : ''}：${text.slice(0, 40).replace(/\s+/g, ' ')}…`);
        continue;
      }
      const res = memory.remember({ ownerId, topic, key, text, source: `import:fish-memory:${sessionId}`, importance: Number(item.importance) || 1 });
      if (res.action === 'inserted') inserted += 1;
      else if (res.action === 'unchanged') unchanged += 1;
      else superseded += 1;
    }
  }
  console.log(`fish-memory 目录：${from} ｜ 文件 ${files.length}（跳过 ${skippedFiles}）｜ 候选 ${candidates} 条${dryRun ? '（dry-run）' : ''}`);
  if (!dryRun) console.log(`完成：新增 ${inserted} ｜ 已存在 ${unchanged} ｜ 取代 ${superseded} ｜ 现在生效 ${memory.stats().active} 条`);
} finally {
  app.dispose();
}
