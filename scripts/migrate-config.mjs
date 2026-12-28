#!/usr/bin/env node
/**
 * 配置迁移（一次性；可重复跑）：补上旧版默认里才有的两个路径配置。
 *
 * 旧版把 recall.readbackDiaryFile（日记文件）和 recall.todayDir（会话切片目录）的默认值
 * 写死在代码里；重写版不硬编码个人路径，默认留空。所以换新版后，如果旧默认文件还在，
 * 跑一次本脚本把路径写进 <dataDir>/config.json（只写「当前没设」且目标存在的项，已有值不动）。
 *
 * 不碰旧插件、不删任何文件，只改 <dataDir>/config.json。
 *
 * 用法（路径按本机实际填；也认环境变量 GUIZHOU_LEGACY_DIARY_FILE / GUIZHOU_LEGACY_TODAY_DIR）：
 *   node scripts/migrate-config.mjs --diary-file PATH [--today-dir PATH] [--dataDir DIR] [--dry-run]
 * 例：
 *   node scripts/migrate-config.mjs --diary-file "D:\\notes\\diary.txt" --today-dir "%DSH_HOME%\\sessions-text"
 *
 * 脚本只校验存在性；读回里要不要带日记/切片由 recall.readbackDiary / recall.todayDigest 控制。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadFileConfig, persistConfigPatch } from '../src/config.js';

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dryRun = argv.includes('--dry-run');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));
const diaryRaw = String(option('--diary-file', process.env.GUIZHOU_LEGACY_DIARY_FILE || '')).trim();
const todayRaw = String(option('--today-dir', process.env.GUIZHOU_LEGACY_TODAY_DIR || '')).trim();

const diaryFile = diaryRaw ? path.resolve(diaryRaw) : '';
const todayDir = todayRaw ? path.resolve(todayRaw) : '';

function statOf(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

const fileConfig = loadFileConfig(dataDir);
const recall = fileConfig.recall && typeof fileConfig.recall === 'object' ? fileConfig.recall : {};
const currentDiary = String(recall.readbackDiaryFile ?? '').trim();
const currentToday = String(recall.todayDir ?? '').trim();
const patch = {};
const report = { dataDir, dryRun, diary: null, today: null, written: [] };

if (diaryFile) {
  const stat = statOf(diaryFile);
  if (currentDiary) {
    report.diary = { skipped: 'already-set', current: currentDiary };
  } else if (!stat || !stat.isFile()) {
    report.diary = { skipped: 'missing-file', path: diaryFile };
  } else {
    patch['recall.readbackDiaryFile'] = diaryFile;
    report.diary = { set: diaryFile };
  }
}
if (todayDir) {
  const stat = statOf(todayDir);
  if (currentToday) {
    report.today = { skipped: 'already-set', current: currentToday };
  } else if (!stat || !stat.isDirectory()) {
    report.today = { skipped: 'missing-dir', path: todayDir };
  } else {
    patch['recall.todayDir'] = todayDir;
    report.today = { set: todayDir };
  }
}

const keys = Object.keys(patch);
if (!diaryFile) report.diary = report.diary ?? { skipped: 'not-given' };
if (!todayRaw) report.today = report.today ?? { skipped: 'not-given' };

if (keys.length && !dryRun) {
  persistConfigPatch(dataDir, patch);
  report.written = keys;
} else if (keys.length) {
  report.wouldWrite = keys;
}
if (!diaryFile && !todayRaw) {
  report.hint = '没有给路径：用 --diary-file / --today-dir（或环境变量 GUIZHOU_LEGACY_DIARY_FILE / GUIZHOU_LEGACY_TODAY_DIR）';
}
console.log(JSON.stringify(report, null, 2));
