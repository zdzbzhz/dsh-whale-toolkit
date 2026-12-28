#!/usr/bin/env node
/**
 * 把数据目录里沿用来的旧工具名 / 旧 readback 指令就地适配（只动 <dataDir>，不碰旧插件与 profile）。
 * 改动前把可能被改到的 md 备份到 <dataDir>/import/adapt-backup-<时间>/。
 * 用法：node scripts/adapt-guizhou-data.mjs [--dataDir DIR] [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/app.js';
import { sha1 } from '../src/util/text.js';

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dryRun = argv.includes('--dry-run');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));

const TOOL_RENAMES = [
  ['memory_search', 'guizhou_memory_search'],
  ['memory_read', 'guizhou_memory_read'],
  ['memory_append', 'guizhou_memory_append'],
  ['memory_rewrite', 'guizhou_memory_rewrite'],
  ['soul_update', 'guizhou_soul_update'],
  ['soul_read', 'guizhou_persona_read'],
];

/** 旧 readback 脚本文本的通用替换（不写死具体路径；任意盘符/相对路径/反引号写法都认）。 */
function replaceReadbackCommands(text, counter) {
  let out = text;
  out = out.replace(/`[^`\n]*readback\.mjs[^`\n]*`/gi, () => {
    counter.readback += 1;
    return '鲸鱼工具箱自动读回（不用再跑旧脚本）';
  });
  out = out.replace(/(?:[A-Za-z]:[\\/]|[^\s`'"（），。；]*[\\/])[^\s`'"（），。；]*readback\.mjs/gi, () => {
    counter.readback += 1;
    return '鲸鱼工具箱自动读回（不用再跑旧脚本）';
  });
  const plain = [
    ['跑 readback', '看鲸鱼工具箱自动读回（不用再跑旧脚本）'],
    ['（readback）', '（鲸鱼工具箱自动读回，不用再跑旧脚本）'],
    ['readback.mjs', '鲸鱼工具箱自动读回'],
    ['readback', '鲸鱼工具箱自动读回'],
  ];
  for (const [from, to] of plain) {
    if (!out.includes(from)) continue;
    counter.readback += out.split(from).length - 1;
    out = out.split(from).join(to);
  }
  return out;
}

const TIDY_UPS = [
  [/先看鲸鱼工具箱自动读回（不用再跑旧脚本） \+ 读/g, '先看鲸鱼工具箱自动读回（不用再跑旧脚本），再读'],
  [/开场只跑 鲸鱼工具箱自动读回（不用再跑旧脚本） \+ 读/g, '开场只靠鲸鱼工具箱自动读回（不用再跑旧脚本），再读'],
  [/靠读回（鲸鱼工具箱自动读回，不用再跑旧脚本）/g, '靠鲸鱼工具箱自动读回（不用再跑旧脚本）'],
  [/只看鲸鱼工具箱自动读回（不用再跑旧脚本） 接上/g, '只看鲸鱼工具箱自动读回（不用再跑旧脚本）接上'],
  [/要看鲸鱼工具箱自动读回（不用再跑旧脚本） 接上/g, '要靠鲸鱼工具箱自动读回（不用再跑旧脚本）接上'],
  [/鲸鱼工具箱自动读回 全按它剔/g, '鲸鱼工具箱自动读回全按它剔'],
  [/最终走的是 鲸鱼工具箱自动读回/g, '最终走的是鲸鱼工具箱自动读回'],
  [/鲸鱼工具箱自动读回\/search 查询/g, '鲸鱼工具箱自动读回/搜索查询'],
  [/^\.\s+鲸鱼工具箱的记忆热度/m, '3. 鲸鱼工具箱的记忆热度'],
];

/** 整段文本适配（纯函数）。返回 { text, count }。 */
export function adaptText(input) {
  let text = String(input ?? '');
  const count = { tools: 0, readback: 0 };

  text = text
    .replace(
      /^- \*\*新会话第一句之前先读回\*\*[:：].*$/m,
      '- **新会话第一句之前先读回**：鲸鱼工具箱会自动读回（现在/待办/最近摘要/主题索引），不用再跑旧脚本；开口要接得上，不许从自我介绍开始。隔了半天以上回来也一样。',
    )
    .replace(
      /^- \*\*醒来读回\*\*[:：].*$/m,
      '- **醒来读回**：鲸鱼工具箱自动读回（现在/待办/最近摘要/主题索引），不用再跑旧脚本；新会话开头、隔了半天以上回来、或用户说「读回」时已经带上，不必每轮跑。',
    )
    .replace(
      /^(\s*)3\.\s*[`']?[^\s`']*readback\.mjs[`']?——加「topic 热度」块.*$/m,
      (_m, lead) => `${lead}3. 鲸鱼工具箱的记忆热度（\`memory_usage\` / \`usage.json\`）——加「topic 热度」块，分数 = count × 0.5^(距上次天数/30)，设置页「记忆热度」可见。`,
    );

  for (const [from, to] of TOOL_RENAMES) {
    const re = new RegExp(`(?<!guizhou_)\\b${from}\\b`, 'g');
    const hits = text.match(re);
    if (hits && hits.length) {
      text = text.replace(re, to);
      count.tools += hits.length;
    }
  }

  text = replaceReadbackCommands(text, count);
  for (const [re, to] of TIDY_UPS) text = text.replace(re, to);
  return { text, count };
}

function backupMarkdown(stamp) {
  const root = path.join(dataDir, 'import', `adapt-backup-${stamp}`);
  const files = [];
  const collect = (abs) => {
    try {
      for (const name of fs.readdirSync(abs)) {
        if (name.endsWith('.md')) files.push(abs);
      }
    } catch {
      return;
    }
  };
  try {
    for (const name of fs.readdirSync(path.join(dataDir, 'personas'))) if (name.endsWith('.md')) files.push(path.join(dataDir, 'personas', name));
  } catch {
    /* ignore */
  }
  try {
    for (const owner of fs.readdirSync(path.join(dataDir, 'memory'))) {
      const base = path.join(dataDir, 'memory', owner);
      for (const name of ['core.md', 'now.md']) if (fs.existsSync(path.join(base, name))) files.push(path.join(base, name));
      collect(path.join(base, 'topics'));
    }
  } catch {
    /* ignore */
  }
  let copied = 0;
  for (const src of files) {
    const dst = path.join(root, path.relative(dataDir, src));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied += 1;
  }
  return { root, copied };
}

function main() {
  if (!fs.existsSync(dataDir)) {
    console.error(`dataDir 不存在：${dataDir}`);
    process.exit(2);
  }
  const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: dryRun });
  app.init();
  const memory = app.get('memory');
  const persona = app.get('persona');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const changedFiles = [];
  const summary = { personas: 0, memoryItems: 0, tombstones: 0, now: 0, coreFiles: 0, topicsRebuilt: 0 };
  try {
    if (!dryRun) {
      const backup = backupMarkdown(stamp);
      console.log(`改前备份 ${backup.copied} 个 md → ${backup.root}`);
    }
    console.log(`dataDir：${dataDir}${dryRun ? '（dry-run，不写入）' : ''}`);

    for (const meta of persona.list()) {
      const card = persona.get(meta.id);
      if (!card) continue;
      const adapted = adaptText(card.body);
      if (adapted.text === card.body) continue;
      console.log(`[persona] ${card.name}（${card.id}）：工具名 ${adapted.count.tools} 处 / readback ${adapted.count.readback} 处`);
      changedFiles.push(`personas/${card.id}.md`);
      if (!dryRun) persona.save({ id: card.id, name: card.name, body: adapted.text, description: card.description, note: 'adapt: guizhou tool names / auto readback' });
      summary.personas += 1;
    }

    const touched = new Map();
    let changedItems = 0;
    for (const row of app.db.all('SELECT id, owner_id, topic, text, meta FROM memory_item')) {
      const adapted = adaptText(row.text);
      if (adapted.text === row.text) continue;
      changedItems += 1;
      let meta = {};
      try {
        meta = JSON.parse(row.meta || '{}') || {};
      } catch {
        meta = {};
      }
      meta.hash = sha1(adapted.text);
      if (!dryRun) app.db.run('UPDATE memory_item SET text = ?, meta = ? WHERE id = ?', adapted.text, JSON.stringify(meta), row.id);
      touched.set(`${row.owner_id}\u0000${row.topic}`, [row.owner_id, row.topic]);
      if (dryRun && changedItems <= 8) console.log(`  [memory_item ${row.id}] ${row.topic}：工具名 ${adapted.count.tools} / readback ${adapted.count.readback}`);
    }
    summary.memoryItems = changedItems;
    if (changedItems) console.log(`[memory_item] 改到 ${changedItems} 条，涉及 ${touched.size} 个 topic`);

    let changedTombs = 0;
    for (const row of app.db.all('SELECT id, text FROM memory_tombstone')) {
      const adapted = adaptText(row.text);
      if (adapted.text === row.text) continue;
      changedTombs += 1;
      if (!dryRun) app.db.run('UPDATE memory_tombstone SET text = ? WHERE id = ?', adapted.text, row.id);
    }
    summary.tombstones = changedTombs;

    const ownerRows = app.db.all('SELECT DISTINCT owner_id FROM memory_usage UNION SELECT DISTINCT owner_id FROM memory_item UNION SELECT DISTINCT owner_id FROM session');
    const owners = [...new Set(ownerRows.map((r) => r.owner_id).filter(Boolean))];
    for (const owner of owners) {
      const nowRow = memory.getNow(owner);
      if (nowRow.text) {
        const adapted = adaptText(nowRow.text);
        if (adapted.text !== nowRow.text) {
          summary.now += 1;
          changedFiles.push(`memory/${owner}/now.md`);
          if (!dryRun) memory.setNow(owner, adapted.text);
          console.log(`[now] ${owner}：工具名 ${adapted.count.tools} / readback ${adapted.count.readback}`);
        }
      }
      const coreFile = memory.coreFile(owner);
      if (fs.existsSync(coreFile)) {
        const raw = fs.readFileSync(coreFile, 'utf8');
        const adapted = adaptText(raw);
        if (adapted.text !== raw) {
          summary.coreFiles += 1;
          changedFiles.push(`memory/${owner}/core.md`);
          console.log(`[core] ${owner}：工具名 ${adapted.count.tools} / readback ${adapted.count.readback}`);
          if (!dryRun) {
            memory.backupMd(coreFile, memory.backupDir(owner), 'core');
            fs.writeFileSync(coreFile, adapted.text, 'utf8');
          }
        }
      }
    }

    for (const [owner, topic] of touched.values()) {
      summary.topicsRebuilt += 1;
      changedFiles.push(`memory/${owner}/topics/${topic}.md`);
      if (!dryRun) memory.rebuildTopicFile(owner, topic);
    }

    if (!dryRun && changedFiles.length) {
      fs.mkdirSync(path.join(dataDir, 'import'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'import', `adapt-${stamp}.json`), JSON.stringify({ at: Date.now(), summary, files: changedFiles }, null, 2));
    }

    console.log(JSON.stringify({ dataDir, dryRun, changed: summary, files: changedFiles.length, ok: dryRun ? 'dry-run（没有写入）' : 'done' }, null, 2));
  } finally {
    app.dispose();
  }
}

if (process.argv[1]?.endsWith('adapt-guizhou-data.mjs')) main();
