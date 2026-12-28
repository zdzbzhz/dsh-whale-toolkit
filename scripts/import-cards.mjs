#!/usr/bin/env node
/**
 * 一次性迁移：把 soul-md 的 cards（{ "卡名": "markdown 正文" }）导入成鲸鱼工具箱的人格核心文件。
 * 用法：node scripts/import-cards.mjs --file cards.json [--dataDir DIR] [--overwrite]
 * cards.json 形如 { "cards": {...}, "active": "卡名" }，也可以只给 cards 对象本身。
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
const file = option('--file');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));
if (!file || !fs.existsSync(file)) {
  console.error('用法：node scripts/import-cards.mjs --file cards.json [--dataDir DIR] [--overwrite]');
  process.exit(2);
}
const raw = readJson(file, null);
if (!raw || typeof raw !== 'object') {
  console.error('cards.json 读不了（不是合法 JSON）');
  process.exit(2);
}
const cards = raw && typeof raw === 'object' && raw.cards && typeof raw.cards === 'object' ? raw.cards : raw;
const active = raw && typeof raw.active === 'string' ? raw.active : '';
const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } } });
app.init();
try {
  const imported = app.get('persona').importFromCards(cards, { active, overwrite: argv.includes('--overwrite') });
  console.log(`dataDir：${dataDir} ｜ 导入 ${imported.length} 张卡：${imported.join('、') || '（都跳过了）'}${active ? ` ｜ 默认卡：${active}` : ''}`);
} finally {
  app.dispose();
}
