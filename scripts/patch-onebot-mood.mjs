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
 *   node scripts/patch-onebot-mood.mjs --detect                                # 自动找本机 dsh-onebot-qq（只读，不写）
 *   node scripts/patch-onebot-mood.mjs --print helper|snippet                  # 打印现成片段（不写任何文件）
 * 可加 --dry-run 与 --revert 一起看计划。可重复跑（幂等，带标记识别）。
 * 不给 --onebot 又没给 --revert/--print 时：先打印自动检测到的候选目录，再按用法退出（不写任何文件）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dryRun = !argv.includes('--apply') || argv.includes('--dry-run');
const revert = argv.includes('--revert');
const onebot = opt('--onebot', '');
const printMode = opt('--print', '');
const detectMode = argv.includes('--detect');

const MARK_START = '/* guizhou-mood-patch:start */';
const MARK_END = '/* guizhou-mood-patch:end */';
const EMOJI_MARK = '/* guizhou-mood-patch:emoji */';
const IMPORT_LINE = "import { readGuizhouMoodBehavior, applyGuizhouEmoji } from './guizhou-mood.js';";
const USAGE = '用法：node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 插件目录> [--dry-run | --apply | --revert] [--detect] [--print helper|snippet]';

/** 自动找本机 dsh-onebot-qq 安装目录（只读探测，不写任何文件）。 */
function detectCandidates() {
  const home = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');
  const found = [];
  const push = (dir) => {
    try {
      if (!dir) return;
      const abs = path.resolve(dir);
      if (!found.includes(abs) && fs.existsSync(path.join(abs, 'lib', 'outbound.js'))) found.push(abs);
    } catch {
      /* ignore */
    }
  };
  const list = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
  };
  const profiles = path.join(home, 'profiles');
  for (const profile of list(profiles)) {
    const nm = path.join(profiles, profile, 'node_modules');
    push(path.join(nm, 'dsh-onebot-qq'));
    for (const scope of list(nm)) {
      if (scope.startsWith('@')) push(path.join(nm, scope, 'dsh-onebot-qq'));
    }
  }
  push(path.join(home, 'node_modules', 'dsh-onebot-qq'));
  push(path.join(process.cwd(), 'node_modules', 'dsh-onebot-qq'));
  return found.map((dir) => {
    let version = '';
    try {
      version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || '';
    } catch {
      /* ignore */
    }
    let outboundText = '';
    try {
      outboundText = fs.readFileSync(path.join(dir, 'lib', 'outbound.js'), 'utf8');
    } catch {
      /* ignore */
    }
    return {
      dir,
      version,
      patched: outboundText.includes(MARK_START) && outboundText.includes(EMOJI_MARK),
      helper: fs.existsSync(path.join(dir, 'lib', 'guizhou-mood.js')),
      backup: fs.existsSync(path.join(dir, 'lib', 'outbound.js.bak-guizhou-mood')),
    };
  });
}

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

/** 生成要给 outbound.js 插入的那段（读 behavior.json → 覆盖 split 六项）。 */
function splitBlockLines(indent) {
  return [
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
  ];
}

const EMOJI_TARGET = "const text = applyGuizhouEmoji(bubble.replace(/\\[\\[\\s*sticker\\s*[:：]\\s*[^\\]]*\\]\\]/gi, '').trim(), __gzMoodEmoji, textCount);";

/** 现成的可粘贴片段（给「结构不同、想手动接」的使用者直接照搬，不用去读脚本源码）。 */
function snippetText() {
  return [
    '/* ===== 鲸鱼工具箱情绪 → dsh-onebot-qq 发送层：现成片段（scripts/patch-onebot-mood.mjs --print snippet） ===== */',
    '',
    '/* 1) outbound.js 顶部（已有的 import 之后）加一行： */',
    IMPORT_LINE,
    '',
    '/* 2) const split = normalizeReplySplit(this.ctx.config.replySplit); 这一行之后插入： */',
    ...splitBlockLines('    '),
    '',
    '/* 3) 把发每个文字气泡前的：',
    ' *      const text = bubble.replace(/\\[\\[\\s*sticker\\s*[:：]\\s*[^\\]]*\\]\\]/gi, \'\').trim();',
    ' *   换成（保持原缩进，__gzMoodEmoji 来自第 2 步）： */',
    EMOJI_TARGET,
    '',
    '/* 4) 在 <onebot>/lib/guizhou-mood.js 写入 helper（用 --print helper 直接输出原文，或 --onebot <目录> --apply 自动写）。 */',
    '/* 5) proactive：需要主动开口的地方 import { allowGuizhouProactive } from "./guizhou-mood.js"; 先判断再发，见 docs/ONEBOT_MOOD.md。 */',
    '',
  ].join('\n');
}

if (printMode) {
  if (printMode === 'helper') {
    process.stdout.write(helperSource());
  } else if (printMode === 'snippet') {
    process.stdout.write(snippetText());
  } else {
    console.error('--print 只支持 helper 或 snippet');
    process.exit(2);
  }
  process.exit(0);
}

if (detectMode) {
  const candidates = detectCandidates();
  console.log(JSON.stringify({ candidates, hint: candidates.length ? '确认目录后加 --onebot <目录>（默认 dry-run，--apply 才写）' : '没找到 dsh-onebot-qq：用 --onebot <插件目录> 指定' }, null, 2));
  process.exit(0);
}

if (!onebot) {
  const candidates = detectCandidates();
  console.error(USAGE);
  if (candidates.length) {
    console.error('本机找到的 dsh-onebot-qq（只读探测）：');
    for (const c of candidates) console.error(`  ${c.dir}  v${c.version || '?'}  patched=${c.patched}  helper=${c.helper}`);
    console.error('可直接把上面某个目录传给 --onebot。');
  } else {
    console.error('本机没自动找到 dsh-onebot-qq，请用 --onebot <插件目录> 指定。');
  }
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

function patchSource(raw) {
  let text = raw;
  const notes = [];
  const hasImport = text.includes(IMPORT_LINE);
  const hasStart = text.includes(MARK_START);
  const hasEmoji = text.includes(EMOJI_MARK);
  if (hasImport && hasStart && hasEmoji) return { text: raw, changed: false, notes: ['already-patched'] };

  if (!hasImport) {
    const importRe = /^import .*;\s*$/m;
    const m = importRe.exec(text);
    if (!m) return { error: 'outbound.js 里没找到 ES import 行（结构不同），请用 --print snippet 拿现成片段，按 docs/ONEBOT_MOOD.md 手动接入' };
    text = text.slice(0, m.index + m[0].length) + '\n' + IMPORT_LINE + text.slice(m.index + m[0].length);
    notes.push('import');
  }

  if (!hasStart) {
    const splitRe = /^([ \t]*)const split = normalizeReplySplit\(this\.ctx\.config\.replySplit\);\s*$/m;
    const sm = splitRe.exec(text);
    if (!sm) return { error: 'outbound.js 里没找到 normalizeReplySplit 这行（结构不同），请用 --print snippet 拿现成片段，按 docs/ONEBOT_MOOD.md 手动接入' };
    const block = splitBlockLines(sm[1]).join('\n');
    text = text.slice(0, sm.index) + block + '\n' + text.slice(sm.index);
    notes.push('split-block');
  } else {
    notes.push('split-block-present');
  }

  if (!hasEmoji) {
    const textRe = /^([ \t]*)const text = (bubble\.replace\(.*\)\.trim\(\));\s*$/m;
    const tm = textRe.exec(text);
    if (!tm) {
      return { error: 'outbound.js 里没找到文字气泡的 const text = bubble.replace(...).trim(); 行，请用 --print snippet 拿现成片段，按 docs/ONEBOT_MOOD.md 手动接入 emoji' };
    }
    const replacement = `${tm[1]}${EMOJI_MARK} const text = applyGuizhouEmoji(${tm[2]}, __gzMoodEmoji, textCount);`;
    text = text.slice(0, tm.index) + replacement + text.slice(tm.index + tm[0].length);
    notes.push('emoji');
  } else {
    notes.push('emoji-present');
  }

  return { text, changed: text !== raw, notes };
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
const helperText = helperSource();
const needsHelper = !fs.existsSync(helper) || fs.readFileSync(helper, 'utf8') !== helperText;
const plan = { onebot: root, dryRun, outbound, helper, changed: patched.changed, notes: patched.notes, helperNeedsWrite: needsHelper };
if (!dryRun && (patched.changed || needsHelper)) {
  if (patched.changed) {
    if (!fs.existsSync(backup)) fs.copyFileSync(outbound, backup);
    fs.writeFileSync(outbound, patched.text, 'utf8');
    plan.backup = backup;
  }
  if (needsHelper) {
    fs.writeFileSync(helper, helperText, 'utf8');
    plan.helperWritten = true;
  }
  plan.applied = true;
}
console.log(JSON.stringify(plan, null, 2));
