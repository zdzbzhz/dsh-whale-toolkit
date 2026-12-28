#!/usr/bin/env node
/**
 * 把手册（Markdown）导入鲸鱼工具箱记忆，作为 topic「手册」，让 memory_search 能搜到。
 * 按 `##` / `###` 标题切成条目，key = "二级 / 三级"（无三级用二级；前言=概述），超长小节按段落切成「（续N）」。
 * 重导：同 key 同文本不变；文本变了取代；文件里删掉的小节写墓碑。
 * 用法：node scripts/import-handbook.mjs [--file PATH] [--dataDir DIR] [--owner local] [--topic 手册] [--dry-run]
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
const topic = String(option('--topic', '手册'));
const fileOption = String(option('--file', '') ?? '').trim();
const file = fileOption ? path.resolve(fileOption) : '';
const maxChars = Math.max(200, Number(option('--max-chars', '2000')) || 2000);

/** 解析成 [{key,text}]（纯函数）。 */
export function parseHandbook(markdown, max = 2000) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let h2 = '';
  let h3 = '';
  let body = [];

  const flush = () => {
    const text = body.join('\n').trim();
    body = [];
    if (!text) return;
    const base = h3 ? (h2 ? `${h2} / ${h3}` : h3) : h2 || '概述';
    if (text.length <= max) {
      sections.push({ key: base.slice(0, 80), text });
      return;
    }
    const paragraphs = text.split(/\n{2,}/);
    let buffer = '';
    let part = 1;
    const push = () => {
      if (!buffer.trim()) return;
      sections.push({ key: `${base.slice(0, 70)}${part > 1 ? `（续${part}）` : ''}`, text: buffer.trim() });
      buffer = '';
      part += 1;
    };
    for (const para of paragraphs) {
      if (buffer && (buffer + '\n\n' + para).length > max) push();
      if (para.length > max) {
        for (let at = 0; at < para.length; at += max) {
          if (buffer) push();
          buffer = para.slice(at, at + max).trim();
          push();
        }
      } else {
        buffer = buffer ? `${buffer}\n\n${para}` : para;
      }
    }
    push();
  };

  for (const line of lines) {
    const third = /^###\s+(.+?)\s*$/.exec(line);
    if (third) {
      flush();
      h3 = third[1].trim();
      continue;
    }
    const second = /^##\s+(.+?)\s*$/.exec(line);
    if (second) {
      flush();
      h2 = second[1].trim();
      h3 = '';
      continue;
    }
    if (/^#\s+/.test(line)) continue;
    body.push(line);
  }
  flush();
  return sections;
}

function main() {
  if (!file) {
    console.error('用法：node scripts/import-handbook.mjs --file PATH [--dataDir DIR] [--owner local] [--topic 手册] [--dry-run]');
    process.exit(2);
  }
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    console.error(`找不到手册文件（需要是文件，不是目录）：${file}`);
    process.exit(2);
  }
  const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: dryRun });
  app.init();
  try {
    const memory = app.get('memory');
    const text = fs.readFileSync(file, 'utf8');
    const sections = parseHandbook(text, maxChars);
    const note = {
      key: '说明（原文件为准，可重导）',
      text: `手册以原文件 ${file} 为准。本 topic「${topic}」是导入副本，可随时重导：node scripts/import-handbook.mjs；与人设卡冲突时按更严的那条执行。`,
    };
    const items = [note, ...sections];
    const wanted = new Set(items.map((x) => x.key));
    const existing = memory.list(owner, { includeSuperseded: false, limit: 500 }).filter((m) => m.topic === topic);
    const stale = existing.filter((m) => !wanted.has(m.key ?? ''));
    const summary = { file, topic, owner, sections: sections.length, existing: existing.length, stale: stale.length, inserted: 0, unchanged: 0, superseded: 0, removed: 0, dryRun };
    if (dryRun) {
      console.log(JSON.stringify({ ...summary, keys: items.slice(0, 8).map((x) => x.key) }, null, 2));
    } else {
      for (const item of items) {
        const res = memory.remember({ ownerId: owner, topic, key: item.key, text: item.text, source: `handbook:${file}`, layer: 'fact' });
        if (res.action === 'inserted') summary.inserted += 1;
        else if (res.action === 'unchanged') summary.unchanged += 1;
        else summary.superseded += 1;
      }
      for (const old of stale) {
        try {
          memory.forget(old.id, { reason: 'handbook:reimport-removed' });
          summary.removed += 1;
        } catch {
          /* ignore */
        }
      }
      console.log(JSON.stringify(summary, null, 2));
      console.log(`手册已导入 topic「${topic}」：${items.length} 条（原文件 ${text.length} 字）`);
    }
  } finally {
    app.dispose();
  }
}

if (process.argv[1]?.endsWith('import-handbook.mjs')) main();
