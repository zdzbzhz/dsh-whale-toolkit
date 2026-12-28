#!/usr/bin/env node
/**
 * 一次性迁移：把 soul-md 的分层记忆（$DSH_HOME/soul-md/memory/<卡名>/）导入鲸鱼工具箱。
 *   core.md → topic=core 按 `## 小节` 切条 + 写鲸鱼工具箱 core.md；topics/*.md → topic=文件名；now.md → now.md。
 * 幂等：同 key 同文本不重复；文本变了取代旧条目。
 * 用法：node scripts/import-soul-md.mjs --from DIR [--owner local] [--dataDir DIR] [--dry-run]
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
const from = path.resolve(option('--from', ''));
const ownerId = String(option('--owner', 'local'));
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));

if (!option('--from') || !fs.existsSync(from) || !fs.statSync(from).isDirectory()) {
  console.error('用法：node scripts/import-soul-md.mjs --from <soul-md memory 目录> [--owner local] [--dataDir DIR] [--dry-run]');
  process.exit(2);
}

function splitSections(markdown) {
  const out = [];
  let current = { title: '', lines: [] };
  for (const line of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (current.title || current.lines.join('').trim()) out.push({ title: current.title, body: current.lines.join('\n').trim() });
      current = { title: heading[1].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.title || current.lines.join('').trim()) out.push({ title: current.title, body: current.lines.join('\n').trim() });
  return out.filter((s) => s.body && s.body.length >= 2);
}

const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: dryRun });
app.init();
try {
  const memory = app.get('memory');
  const limit = Number(memory.config.maxItemChars) || 2000;
  const plan = [];
  const planFile = (topic, file) => {
    for (const sec of splitSections(fs.readFileSync(file, 'utf8'))) {
      const text = sec.body.length > limit ? `${sec.body.slice(0, limit - 20)}\n…（导入时截断）` : sec.body;
      plan.push({ topic, key: (sec.title || topic).slice(0, 60), text });
    }
  };
  const coreFile = path.join(from, 'core.md');
  if (fs.existsSync(coreFile)) planFile('core', coreFile);
  const topicsDir = path.join(from, 'topics');
  if (fs.existsSync(topicsDir)) {
    for (const name of fs.readdirSync(topicsDir).filter((n) => n.endsWith('.md'))) planFile(path.basename(name, '.md'), path.join(topicsDir, name));
  }
  console.log(`soul-md 目录：${from}`);
  console.log(`dataDir：${dataDir} ｜ owner：${ownerId} ｜ 计划导入 ${plan.length} 条${dryRun ? '（dry-run，不写入）' : ''}`);
  let inserted = 0;
  let unchanged = 0;
  let superseded = 0;
  for (const item of plan) {
    if (dryRun) {
      console.log(`- [${item.topic}] ${item.key}（${item.text.length} 字）`);
      continue;
    }
    const res = memory.remember({ ownerId, topic: item.topic, key: item.key, text: item.text, source: `import:soul-md:${path.basename(from)}` });
    if (res.action === 'inserted') inserted += 1;
    else if (res.action === 'unchanged') unchanged += 1;
    else superseded += 1;
  }
  if (!dryRun && fs.existsSync(coreFile)) {
    try {
      memory.setCore(ownerId, fs.readFileSync(coreFile, 'utf8'));
    } catch (error) {
      console.warn(`core.md 写入失败（可能超过上限）：${error?.message ?? error}`);
    }
  }
  const nowFile = path.join(from, 'now.md');
  if (!dryRun && fs.existsSync(nowFile)) {
    const text = fs
      .readFileSync(nowFile, 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#') && !l.trim().startsWith('>'))
      .join('\n')
      .trim();
    if (text) memory.setNow(ownerId, text);
  }
  if (!dryRun) console.log(`完成：新增 ${inserted} ｜ 已存在 ${unchanged} ｜ 取代 ${superseded} ｜ 现在生效 ${memory.stats().active} 条`);
} finally {
  app.dispose();
}
