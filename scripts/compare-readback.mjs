#!/usr/bin/env node
/**
 * 对比旧 readback 脚本的实际输出与鲸鱼工具箱第一轮读回（只读旧文件；鲸鱼工具箱侧不写业务数据）。
 * 用法：node scripts/compare-readback.mjs [--dataDir DIR] [--old FILE] [--json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../src/app.js';

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));
const oldScript = option('--old', '');

function bySection(text) {
  const map = new Map();
  const marks = [];
  const re = /^##\s+(.+?)\s*$/gm;
  let m;
  while ((m = re.exec(text))) marks.push({ at: m.index, end: m.index + m[0].length, title: m[1] });
  for (let i = 0; i < marks.length; i += 1) {
    const body = text.slice(marks[i].end, i + 1 < marks.length ? marks[i + 1].at : text.length).trim();
    map.set(marks[i].title, body);
  }
  return map;
}

let oldOut = '';
let oldErr = '';
if (oldScript) {
  try {
    oldOut = execFileSync(process.execPath, [oldScript], { encoding: 'utf8', timeout: 30000 });
  } catch (error) {
    oldErr = String(error?.message ?? error);
  }
}

const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: true });
app.init();
let newOut = '';
try {
  const injector = app.get('recall');
  const sid = '__compare_readback__';
  injector.onInboxClaimed({
    agent: { session: { id: sid, header: { origin: 'compare-script' } } },
    message: { content: [{ type: 'text', text: '读回对照' }], source: { kind: 'user' } },
    turn: 1,
  });
  newOut = injector.states.get(sid)?.readback || '';
} finally {
  app.dispose();
}

const oldSections = bySection(oldOut);
const newSections = bySection(newOut);
const norm = (s) =>
  String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2}/g, '<NOW>')
    .replace(/[ \t]+$/gm, '')
    .trim();
const comparisons = [];
for (const title of oldSections.keys()) {
  if (newSections.has(title)) {
    comparisons.push({ title, inOld: true, inNew: true, same: norm(oldSections.get(title)) === norm(newSections.get(title)), oldLen: oldSections.get(title).length, newLen: newSections.get(title).length });
  } else {
    comparisons.push({ title, inOld: true, inNew: false, same: false, oldLen: oldSections.get(title).length, newLen: 0 });
  }
}
for (const title of newSections.keys()) {
  if (!oldSections.has(title)) comparisons.push({ title, inOld: false, inNew: true, same: false, oldLen: 0, newLen: newSections.get(title).length });
}
const result = {
  generatedAt: new Date().toISOString(),
  oldScript: oldScript || null,
  oldError: oldErr || null,
  dataDir,
  oldChars: oldOut.length,
  newChars: newOut.length,
  comparisons,
  sameSections: comparisons.filter((c) => c.same).map((c) => c.title),
  differentSections: comparisons.filter((c) => c.inOld && c.inNew && !c.same).map((c) => c.title),
  oldOut,
  newOut,
};

if (argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  console.log(`旧 readback：${oldOut.length} 字${oldErr ? `（出错：${oldErr}）` : ''}；鲸鱼工具箱第一轮读回：${newOut.length} 字`);
  console.log(`旧有段：${[...oldSections.keys()].join(' | ')}`);
  console.log(`新有段：${[...newSections.keys()].join(' | ')}`);
  console.log('\n逐段对照（旧 vs 新）：');
  for (const c of comparisons) {
    console.log(`- ${c.same ? '同' : c.inOld && c.inNew ? '不同' : c.inOld ? '仅旧有' : '仅新有'}  ${c.title}  (old ${c.oldLen} / new ${c.newLen})`);
  }
  const outDir = path.join(os.tmpdir(), 'gz-readback-compare');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'old.txt'), oldOut, 'utf8');
  fs.writeFileSync(path.join(outDir, 'new.txt'), newOut, 'utf8');
  fs.writeFileSync(path.join(outDir, 'compare.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`\n原文写到 ${outDir}（old.txt / new.txt / compare.json）`);
}
