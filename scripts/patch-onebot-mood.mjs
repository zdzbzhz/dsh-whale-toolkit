#!/usr/bin/env node
/**
 * 可选：给 dsh-onebot-qq 打「鲸鱼工具箱情绪 → 发送层」补丁（只在你指定的 onebot 插件目录里操作）。
 * 本脚本不会自己去改你机器上的 node_modules；由使用者显式 --onebot 指向 dsh-onebot-qq 的安装目录，
 * 并且只有加 --apply 才会写文件（默认 dry-run 只打印计划）。原文件备份为 lib/outbound.js.bak-guizhou-mood。
 *
 * 做的事：
 *   1) 写入 lib/guizhou-mood.js：readGuizhouMoodBehavior()（读 behavior.json 的 reply/emoji/proactive，
 *      不含任何情绪数值）、applyGuizhouEmoji(text, emoji, index)（emoji 档位 0/1/2 的发送规则）、
 *      allowGuizhouProactive(behavior)。
 *   2) 在 lib/outbound.js 的 normalizeReplySplit 之后插入一段带标记的代码：读 behavior.json，把
 *      reply 的 6 个字段覆盖到 split（字数上限/气泡数/打字停顿等；与已有本地补丁同时存在时重复赋同值无害）。
 *   3) 在发每个文字气泡前按 emoji 档位处理文本：0/1 不改，2 追加一个轻量颜文字（已有括号颜文字则跳过）。
 * 4) proactive 只在 helper 里暴露 allowGuizhouProactive(behavior)；onebot 本身没有「主动开口」发送入口，
 *    需要你那边（或宿主）的主动发消息逻辑在开口前调用它，见 docs/ONEBOT_MOOD.md。
 *
 * 用法：
 *   node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 目录>            # 看计划（dry-run）
 *   node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 目录> --apply    # 写入（先备份）
 *   node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 目录> --revert   # 用备份还原并删 helper
 * 可加 --dry-run 与 --revert 一起看计划。可重复跑（幂等，带标记识别）。
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dryRun = !argv.includes('--apply') || argv.includes('--dry-run');
const revert = argv.includes('--revert');
const onebot = opt('--onebot', '');

if (!onebot) {
  console.error('用法：node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 插件目录> [--dry-run | --apply | --revert]');
  process.exit(2);
}
const root = path.resolve(onebot);
const outbound = path.join(root, 'lib', 'outbound.js');
const helper = path.join(root, 'lib', 'guizhou-mood.js');
const backup = `${outbound}.bak-guizhou-mood`;
if (!fs.existsSync(outbound)) {
  console.error(`找不到 ${outbound}；请确认 --onebot 指向 dsh-onebot-qq 的安装目录`);
  process.exit(2);
}

const MARK_START = '/* guizhou-mood-patch:start */';
const MARK_END = '/* guizhou-mood-patch:end */';
const EMOJI_MARK = '/* guizhou-mood-patch:emoji */';
const IMPORT_LINE = "import { readGuizhouMoodBehavior, applyGuizhouEmoji } from './guizhou-mood.js';";

function helperSource() {
  return `/**
 * 鲸鱼工具箱（guizhou）情绪 → dsh-onebot-qq 发送层：行为参数读取与文本处理。
 * 由 scripts/patch-onebot-mood.mjs 生成，可被 outbound.js 或主动开口逻辑 import。
 * 只读 behavior.json 的行为参数（reply 六项 / emoji / proactive），不读、不包含任何情绪分值。
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 颜文字/语气词档位（emoji=2 时按气泡序号确定性轮换，不是随机）。 */
export const GUIZHOU_MOOD_KAOMOJI = ['（笑）', '（点头）', '（小声）', '（认真）'];

/** 读鲸鱼工具箱写的行为文件；缺失/读坏/enabled=false 返回 null（发送层保持原配置）。 */
export function readGuizhouMoodBehavior(file) {
  try {
    const target =
      file ||
      process.env.GUIZHOU_MOOD_BEHAVIOR ||
      join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'guizhou', 'mood', 'behavior.json');
    const cfg = JSON.parse(readFileSync(target, 'utf8').replace(/^\\uFEFF/, ''));
    if (!cfg || typeof cfg !== 'object' || cfg.enabled === false) return null;
    const rawEmoji = Number(cfg.emoji);
    return {
      reply: cfg.reply && typeof cfg.reply === 'object' ? cfg.reply : null,
      emoji: Number.isFinite(rawEmoji) ? Math.min(2, Math.max(0, Math.round(rawEmoji))) : 1,
      proactive: cfg.proactive === true,
      owner: typeof cfg.owner === 'string' ? cfg.owner : '',
      ts: Number(cfg.ts) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * emoji 档位规则：
 *   0 不加：原样返回（不追加，也不删模型自己写的）；
 *   1 正常：原样返回；
 *   2 多些：纯文字气泡末尾追加一个轻量颜文字（按 index 确定性轮换）；
 *      已经有括号颜文字/语气词结尾的不重复加。
 */
export function applyGuizhouEmoji(text, emoji, index = 0) {
  const s = String(text ?? '');
  if (!s || Number(emoji) < 2) return s;
  if (/[（(][^（）()]{0,8}[）)]\\s*$/.test(s)) return s;
  const marks = GUIZHOU_MOOD_KAOMOJI;
  const at = Math.abs(Math.floor(Number(index) || 0)) % marks.length;
  return s + marks[at];
}

/** proactive=true 时发送层才允许「主动开口」（黏人高且不困才为 true；鲸鱼工具箱不负责主动发消息）。 */
export function allowGuizhouProactive(behavior) {
  return !!(behavior && behavior.proactive === true);
}
`;
}

function patchSource(raw) {
  if (raw.includes(MARK_START) && raw.includes(EMOJI_MARK)) {
    return { text: raw, changed: false, notes: ['already-patched'] };
  }
  let text = raw;
  const notes = [];

  if (!text.includes(IMPORT_LINE)) {
    const importRe = /^import .*;\s*$/m;
    const m = importRe.exec(text);
    if (!m) return { error: 'outbound.js 里没找到 ES import 行（结构不同），请按 docs/ONEBOT_MOOD.md 手动接入' };
    text = text.slice(0, m.index + m[0].length) + '\n' + IMPORT_LINE + text.slice(m.index + m[0].length);
    notes.push('import');
  }

  const splitRe = /^([ \t]*)const split = normalizeReplySplit\(this\.ctx\.config\.replySplit\);\s*$/m;
  const sm = splitRe.exec(text);
  if (!sm) return { error: 'outbound.js 里没找到 normalizeReplySplit 这行（结构不同），请按 docs/ONEBOT_MOOD.md 手动接入' };
  const indent = sm[1];
  const block = [
    `${indent}${MARK_START}`,
    `${indent}const __gzMood = readGuizhouMoodBehavior();`,
    `${indent}const __gzMoodEmoji = __gzMood ? __gzMood.emoji : 1;`,
    `${indent}if (__gzMood && __gzMood.reply) {`,
    `${indent}    const __r = __gzMood.reply;`,
    `${indent}    if (Number.isFinite(Number(__r.maxChars))) split.maxChars = Math.min(400, Math.max(20, Number(__r.maxChars)));`,
    `${indent}    if (Number.isFinite(Number(__r.maxBubbles))) split.maxBubbles = Math.min(9, Math.max(1, Number(__r.maxBubbles)));`,
    `${indent}    if (Number.isFinite(Number(__r.msPerChar))) split.msPerChar = Math.max(0, Number(__r.msPerChar));`,
    `${indent}    if (Number.isFinite(Number(__r.minDelayMs))) split.minDelayMs = Math.max(0, Number(__r.minDelayMs));`,
    `${indent}    if (Number.isFinite(Number(__r.maxDelayMs))) split.maxDelayMs = Math.max(0, Number(__r.maxDelayMs));`,
    `${indent}    if (Number.isFinite(Number(__r.firstDelayMs))) split.firstDelayMs = Math.max(0, Number(__r.firstDelayMs));`,
    `${indent}}`,
    `${indent}${MARK_END}`,
  ].join('\n');
  text = text.slice(0, sm.index) + block + '\n' + text.slice(sm.index);
  notes.push('split-block');

  const textRe = /^([ \t]*)const text = (bubble\.replace\(.*\)\.trim\(\));\s*$/m;
  const tm = textRe.exec(text);
  if (!tm) return { error: 'outbound.js 里没找到文字气泡的 const text = bubble.replace(...).trim(); 行，请按 docs/ONEBOT_MOOD.md 手动接入 emoji' };
  const replacement = `${tm[1]}${EMOJI_MARK} const text = applyGuizhouEmoji(${tm[2]}, __gzMoodEmoji, textCount);`;
  text = text.slice(0, tm.index) + replacement + text.slice(tm.index + tm[0].length);
  notes.push('emoji');

  return { text, changed: true, notes };
}

if (revert) {
  if (!fs.existsSync(backup)) {
    console.error(`没有找到备份 ${backup}；无从还原`);
    process.exit(1);
  }
  const plan = { revert: true, dryRun, onebot: root, outbound, backup, helper };
  if (!dryRun) {
    fs.copyFileSync(backup, outbound);
    fs.rmSync(backup, { force: true });
    if (fs.existsSync(helper)) fs.rmSync(helper, { force: true });
    plan.ok = true;
  }
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

const original = fs.readFileSync(outbound, 'utf8');
const patched = patchSource(original);
if (patched.error) {
  console.error(patched.error);
  process.exit(1);
}
const plan = { onebot: root, dryRun, outbound, helper, changed: patched.changed, notes: patched.notes };
if (patched.changed && !dryRun) {
  if (!fs.existsSync(backup)) fs.copyFileSync(outbound, backup);
  fs.writeFileSync(helper, helperSource(), 'utf8');
  fs.writeFileSync(outbound, patched.text, 'utf8');
  plan.applied = true;
  plan.backup = backup;
  plan.helperWritten = true;
}
console.log(JSON.stringify(plan, null, 2));
