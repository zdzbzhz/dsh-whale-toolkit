#!/usr/bin/env node
/**
 * 读回对齐用的数据补齐（只改 <dataDir>）：
 *   1) now：把 soul-md 的 now.md 正文（去 #/> 行，保留缩进）写回鲸鱼工具箱 now
 *   2) topic 热度：把 soul-md 的 usage.json（topic:xxx → {count,lastUsed}）导入 memory_usage 并刷新 usage.json
 * 用法：node scripts/align-readback-data.mjs [--dataDir DIR] [--soulDir DIR] [--owner local] [--dry-run]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dryRun = argv.includes('--dry-run');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));
const owner = String(option('--owner', 'local'));
const soulDir = path.resolve(option('--soulDir', path.join(dshHome, 'soul-md', 'memory', 'default')));

function readFileOrEmpty(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: dryRun });
app.init();
try {
  const memory = app.get('memory');
  const out = { dataDir, soulDir, owner, dryRun, now: null, usage: null };

  const oldNow = readFileOrEmpty(path.join(soulDir, 'now.md'));
  const body = oldNow
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('>'))
    .join('\n')
    .trim();
  const current = memory.getNow(owner).text || '';
  if (body && body !== current) {
    out.now = { changed: true, chars: body.length };
    if (!dryRun) memory.setNow(owner, body);
  } else {
    out.now = { changed: false, chars: current.length };
  }

  let usage = {};
  try {
    usage = JSON.parse(readFileOrEmpty(path.join(soulDir, 'usage.json')).replace(/^\uFEFF/, '') || '{}');
  } catch {
    usage = {};
  }
  const rows = Object.entries(usage).filter(([k]) => k.startsWith('topic:'));
  let imported = 0;
  for (const [key, value] of rows) {
    const topic = key.slice(6);
    const count = Number(value?.count) || 0;
    const lastUsed = Date.parse(value?.lastUsed || '2000-01-01');
    const existing = app.db.get('SELECT * FROM memory_usage WHERE owner_id = ? AND topic = ?', owner, topic);
    const reads = Math.max(Number(existing?.reads || 0), count);
    const last = Math.max(Number(existing?.last_used_at || 0), Number.isFinite(lastUsed) ? lastUsed : 0);
    if (existing && Number(existing.reads || 0) === reads && Number(existing.last_used_at || 0) === last) continue;
    imported += 1;
    if (!dryRun) {
      app.db.run(
        `INSERT INTO memory_usage(owner_id, topic, reads, searches, injects, last_used_at) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, topic) DO UPDATE SET reads = excluded.reads, last_used_at = excluded.last_used_at`,
        owner,
        topic,
        reads,
        Number(existing?.searches || 0),
        Number(existing?.injects || 0),
        last,
      );
    }
  }
  if (!dryRun) memory.writeUsageFile(owner);
  out.usage = { entries: rows.length, imported };
  console.log(JSON.stringify(out, null, 2));
} finally {
  app.dispose();
}
