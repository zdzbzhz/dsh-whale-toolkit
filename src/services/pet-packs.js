/**
 * 桌宠 DIY 形象包（角色包）：发现、校验、索引合并与静态文件解析。
 *
 * 两个来源（优先级从低到高）：
 *   1. 内置 web/pet/packs/<id>/        随插件发布，只读
 *   2. 用户 <dataDir>/pet-packs/<id>/  自己放的形象包；同 id 覆盖内置（内置那份不再生效）
 * 用户包里校验不过的包不会进索引、也不会覆盖同名内置包，原因在 GET /pet/packs（或 /api/pet/packs）里用中文列出。
 *
 * 图片路径一律相对 pet.json 所在目录；不允许绝对路径 / URL / ".."，只收 png/jpg/jpeg/webp/gif。
 * 校验规则与 web/pet/packs/pet.schema.json 对齐；本文件不依赖第三方库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn as spawnProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PET_PACK_SCHEMA = 'whale-pet-pack/1';
export const PET_PACKS_SCHEMA = 'whale-pet-packs/1';
export const PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const EXPR_KEY_RE = /^[a-z][a-z0-9_]{0,23}$/;
/** 用户形象包默认目录名：<dataDir>/pet-packs/<id>/pet.json */
export const PET_PACKS_DIR_NAME = 'pet-packs';
export const BUILTIN_PACKS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'pet', 'packs');

const TYPES = {
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};
const RASTER_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([^;{}]{1,80}\)|[a-zA-Z]{3,20})$/;
const CSS_DANGEROUS_RE = /[;{}<>]|url\s*\(/i;
const LAYER_KEYS = ['base', 'handLeft', 'handRight', 'desk'];
const LAYER_OBJ_KEYS = ['src', 'x', 'y', 'w', 'h', 'pressedSrc', 'pressedOffset'];
const BEHAVIOR_KEYS = ['idle', 'thinking', 'happy', 'surprised', 'sleepy', 'tool'];
const MOTION_FLAGS = ['breathe', 'sway', 'talk', 'think', 'tool', 'sleep', 'poke', 'jump'];
const MOTION_NUMS = ['speed', 'amplitude'];
/** 点击交互 reactions（可选）：expr 字段名 → 表情名；lines 类别 → 台词数组。 */
const REACTION_EXPR_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const REACTION_LINES_CAT_RE = /^[a-z0-9_]{1,32}$/;
const REACTION_MAX_LINES = 30;
const REACTION_MAX_LINE_CHARS = 200;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/* ---------------- 路径 ---------------- */

/** 角色包里的相对路径归一化；绝对路径 / URL / 含 ".." / NUL 一律 null。 */
export function normalizePackRel(rel) {
  if (typeof rel !== 'string') return null;
  let s = rel.replace(/\\/g, '/').trim();
  while (s.startsWith('./')) s = s.slice(2);
  if (!s || s.startsWith('/') || s.includes('\0') || s.includes('..')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return null;
  return s;
}

function isInside(root, target) {
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  return target === root || target.startsWith(rootWithSep);
}

/* ---------------- 图片嗅探（只看文件头，不依赖库） ---------------- */

/** 读图片宽高；不是受支持的位图 / 文件坏掉返回 null。 */
export function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;
  // PNG：8 字节签名 + IHDR 的宽高在 16/20
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { type: 'png', width, height } : null;
  }
  // GIF：GIF87a / GIF89a，宽高小端在 6/8
  if (buf.length >= 10) {
    const sig = buf.toString('ascii', 0, 6);
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      return width > 0 && height > 0 ? { type: 'gif', width, height } : null;
    }
  }
  // JPEG：FF D8 开头，扫段找 SOFn
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      let marker = buf[i + 1];
      while (marker === 0xff && i + 2 < buf.length) {
        i += 1;
        marker = buf[i + 1];
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (i + 3 >= buf.length) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (i + 8 < buf.length) {
          const height = buf.readUInt16BE(i + 5);
          const width = buf.readUInt16BE(i + 7);
          return width > 0 && height > 0 ? { type: 'jpeg', width, height } : null;
        }
        return null;
      }
      i += 2 + len;
    }
    return null;
  }
  // WebP：RIFF....WEBP + VP8 / VP8L / VP8X
  if (buf.length >= 25 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const fmt = buf.toString('ascii', 12, 16);
    if (fmt === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return width > 0 && height > 0 ? { type: 'webp', width, height } : null;
    }
    if (fmt === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { type: 'webp', width, height } : null;
    }
    if (fmt === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = 1 + (bits & 0x3fff);
      const height = 1 + ((bits >> 14) & 0x3fff);
      return width > 0 && height > 0 ? { type: 'webp', width, height } : null;
    }
    return null;
  }
  return null;
}

/* ---------------- 校验 ---------------- */

function numField(obj, key, label, errors, opts = {}) {
  if (!(key in obj) || obj[key] === undefined) return;
  const v = obj[key];
  if (!isNum(v)) {
    errors.add(`${label}.${key} 必须是数字（现在是 ${JSON.stringify(v)}）`);
    return;
  }
  if (opts.integer && !Number.isInteger(v)) {
    errors.add(`${label}.${key} 必须是整数（现在是 ${v}）`);
    return;
  }
  if (opts.exclusiveMin !== undefined && !(v > opts.exclusiveMin)) {
    errors.add(`${label}.${key} 必须大于 ${opts.exclusiveMin}（现在是 ${v}）`);
    return;
  }
  if (opts.min !== undefined && v < opts.min) errors.add(`${label}.${key} 不能小于 ${opts.min}（现在是 ${v}）`);
  if (opts.max !== undefined && v > opts.max) errors.add(`${label}.${key} 不能大于 ${opts.max}（现在是 ${v}）`);
}

function colorField(obj, key, label, errors) {
  if (!(key in obj) || obj[key] === undefined) return;
  const v = obj[key];
  if (typeof v !== 'string' || !COLOR_RE.test(v.trim())) {
    errors.add(`${label}.${key} 颜色格式不对（例：#ffffff、#7aa8e8、rgba(90,140,200,0.18)）`);
  }
}

function cssField(obj, key, label, errors) {
  if (!(key in obj) || obj[key] === undefined) return;
  const v = obj[key];
  if (typeof v !== 'string') {
    errors.add(`${label}.${key} 必须是字符串（CSS 写法，例：22px 34px）`);
    return;
  }
  if (CSS_DANGEROUS_RE.test(v)) errors.add(`${label}.${key} 里不能出现 ; { } < > 或 url(...)`);
}

function checkImage(rel, label, ctx) {
  const { errors } = ctx;
  const safe = normalizePackRel(rel);
  if (!safe) {
    errors.add(`${label}：图片路径不合法——不能是绝对路径、网址或包含 ..（现在写的是 ${JSON.stringify(rel)}）`);
    return null;
  }
  if (ctx.cache.has(safe)) return ctx.cache.get(safe);
  if (!ctx.dir) {
    const out = { ok: true, info: null, rel: safe, skipped: true };
    ctx.cache.set(safe, out);
    return out;
  }
  const abs = path.resolve(ctx.dir, safe);
  let out;
  if (!isInside(ctx.dir, abs)) {
    out = { ok: false, rel: safe, error: `${label}：图片路径越出了角色包目录 —— ${safe}` };
  } else {
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) {
        out = { ok: false, rel: safe, error: `${label}：找不到图片文件 —— ${safe}（同名的是目录，不是文件）` };
      } else {
        const info = sniffImage(fs.readFileSync(abs));
        const ext = path.extname(safe).toLowerCase();
        if (!info) out = { ok: false, rel: safe, error: `${label}：图片打不开或格式不支持 —— ${safe}（只收 png/jpg/jpeg/webp/gif）` };
        else if (!RASTER_EXT.has(ext)) out = { ok: false, rel: safe, error: `${label}：图片扩展名不支持 —— ${safe}（只收 png/jpg/jpeg/webp/gif）` };
        else out = { ok: true, rel: safe, info, abs };
      }
    } catch (error) {
      out = {
        ok: false,
        rel: safe,
        error: error?.code === 'ENOENT'
          ? `${label}：缺少图片文件 —— ${safe}`
          : `${label}：图片读不出来（${error?.message ?? error}）—— ${safe}`,
      };
    }
  }
  if (!out.ok) errors.add(out.error);
  ctx.cache.set(safe, out);
  return out;
}

function validateLayer(value, label, ctx, canvas) {
  const { errors, warnings } = ctx;
  if (typeof value === 'string') {
    const img = checkImage(value, label, ctx);
    return img && img.ok ? { src: img.rel, rect: null, img } : null;
  }
  if (!isPlainObj(value)) {
    errors.add(`${label} 必须是图片路径字符串，或 { "src": "图片路径", "x": 0, "y": 0, "w": 宽, "h": 高 }`);
    return null;
  }
  for (const k of Object.keys(value)) {
    if (!LAYER_OBJ_KEYS.includes(k)) warnings.add(`${label} 里有不认识的字段「${k}」，会被忽略`);
  }
  if (!isNonEmptyStr(value.src)) {
    errors.add(`${label}.src 缺图片路径（例："assets/base.png"）`);
    return null;
  }
  const img = checkImage(value.src, label, ctx);
  numField(value, 'x', label, errors);
  numField(value, 'y', label, errors);
  numField(value, 'w', label, errors, { exclusiveMin: 0 });
  numField(value, 'h', label, errors, { exclusiveMin: 0 });
  if (value.pressedSrc !== undefined && value.pressedSrc !== null) {
    if (!isNonEmptyStr(value.pressedSrc)) errors.add(`${label}.pressedSrc 必须是图片路径字符串（按下时换的图，可以不写）`);
    else checkImage(value.pressedSrc, `${label}.pressedSrc`, ctx);
  }
  if (value.pressedOffset !== undefined && value.pressedOffset !== null) {
    if (!isPlainObj(value.pressedOffset)) {
      errors.add(`${label}.pressedOffset 必须是 { "x": 数字, "y": 数字 }（按下时的位移，可以不写）`);
    } else {
      for (const k of Object.keys(value.pressedOffset)) {
        if (k !== 'x' && k !== 'y') warnings.add(`${label}.pressedOffset 里有不认识的字段「${k}」，会被忽略`);
      }
      numField(value.pressedOffset, 'x', `${label}.pressedOffset`, errors);
      numField(value.pressedOffset, 'y', `${label}.pressedOffset`, errors);
    }
  }
  // 写了矩形框：宽高比要和图片实际比例一致，否则客户端会拉伸
  if (img && img.ok && img.info && isNum(value.w) && isNum(value.h) && value.w > 0 && value.h > 0) {
    const boxAspect = value.w / value.h;
    const imgAspect = img.info.width / img.info.height;
    if (Math.abs(boxAspect - imgAspect) > 0.02) {
      warnings.add(
        `${label} 的框 ${value.w}×${value.h} 和图片实际 ${img.info.width}×${img.info.height} 宽高比不一致，显示时会被拉伸（w/h 建议等于图片原始像素，或按原比例写）`,
      );
    }
  }
  void canvas;
  return { src: normalizePackRel(value.src), rect: { w: value.w, h: value.h }, img };
}

function validateBubble(b, label, errors) {
  if (b === undefined) return;
  if (!isPlainObj(b)) {
    errors.add(`${label} 必须是对象（{ "x": 0, "y": 0, "w": 520, "h": 300, ... }）`);
    return;
  }
  numField(b, 'x', label, errors, { min: 0 });
  numField(b, 'y', label, errors, { min: 0 });
  numField(b, 'w', label, errors, { exclusiveMin: 0 });
  numField(b, 'h', label, errors, { exclusiveMin: 0 });
  numField(b, 'borderWidth', label, errors, { min: 0 });
  numField(b, 'radius', label, errors, { min: 0 });
  numField(b, 'titleSize', label, errors, { min: 0 });
  numField(b, 'fontSize', label, errors, { min: 0 });
  numField(b, 'lineHeight', label, errors, { min: 0 });
  numField(b, 'maxChars', label, errors, { exclusiveMin: 0 });
  numField(b, 'holdMs', label, errors, { min: 0 });
  for (const k of ['background', 'borderColor', 'titleColor', 'textColor']) colorField(b, k, label, errors);
  for (const k of ['padding', 'shadow']) cssField(b, k, label, errors);
  if (b.tail !== undefined) {
    if (!isPlainObj(b.tail)) {
      errors.add(`${label}.tail 必须是对象（{ "x": 230, "w": 56, "h": 44, ... }）`);
    } else {
      numField(b.tail, 'x', `${label}.tail`, errors);
      numField(b.tail, 'w', `${label}.tail`, errors, { exclusiveMin: 0 });
      numField(b.tail, 'h', `${label}.tail`, errors, { exclusiveMin: 0 });
      numField(b.tail, 'strokeWidth', `${label}.tail`, errors, { min: 0 });
      colorField(b.tail, 'fill', `${label}.tail`, errors);
      colorField(b.tail, 'stroke', `${label}.tail`, errors);
    }
  }
}

function validateSpeech(s, errors) {
  const label = 'speech';
  if (s === undefined) return;
  if (!isPlainObj(s)) {
    errors.add('speech 必须是对象（{ "x": 1040, "y": 50, "w": 300, "maxH": 300, ... }）');
    return;
  }
  numField(s, 'x', label, errors, { min: 0 });
  numField(s, 'y', label, errors, { min: 0 });
  numField(s, 'w', label, errors, { exclusiveMin: 0 });
  numField(s, 'maxH', label, errors, { exclusiveMin: 0 });
  numField(s, 'borderWidth', label, errors, { min: 0 });
  numField(s, 'radius', label, errors, { min: 0 });
  numField(s, 'fontSize', label, errors, { min: 0 });
  numField(s, 'lineHeight', label, errors, { min: 0 });
  numField(s, 'maxChars', label, errors, { exclusiveMin: 0 });
  numField(s, 'holdMs', label, errors, { min: 0 });
  for (const k of ['background', 'borderColor', 'textColor']) colorField(s, k, label, errors);
  for (const k of ['padding', 'shadow']) cssField(s, k, label, errors);
}

function checkRect(rect, label, errors, canvas) {
  if (!isPlainObj(rect)) {
    errors.add(`${label} 必须是 { "x": 0, "y": 0, "w": 宽, "h": 高 }（画布坐标）`);
    return false;
  }
  let ok = true;
  for (const k of ['x', 'y', 'w', 'h']) {
    if (!(k in rect) || !isNum(rect[k])) {
      errors.add(`${label}.${k} 缺少数值（必须是数字）`);
      ok = false;
    }
  }
  if (!ok) return false;
  if (!(rect.w > 0) || !(rect.h > 0)) {
    errors.add(`${label} 的 w/h 必须大于 0（现在是 ${rect.w}×${rect.h}）`);
    return false;
  }
  if (rect.x < 0 || rect.y < 0) {
    errors.add(`${label} 的 x/y 不能是负数（现在是 x=${rect.x}, y=${rect.y}）`);
    return false;
  }
  if (canvas && (rect.x + rect.w > canvas.w || rect.y + rect.h > canvas.h)) {
    errors.add(`${label} 超出了画布 ${canvas.w}×${canvas.h}（现在是 x=${rect.x}, y=${rect.y}, w=${rect.w}, h=${rect.h}）`);
    return false;
  }
  return true;
}

function validateHit(hit, errors, canvas) {
  if (hit === undefined) return;
  if (!isPlainObj(hit)) {
    errors.add('hit 必须是 { "x": 0, "y": 0, "w": 宽, "h": 高 } 或 { "rects": [ { "x": 0, "y": 0, "w": 宽, "h": 高 }, ... ] }（画布坐标）');
    return;
  }
  if ('rects' in hit) {
    if (!Array.isArray(hit.rects)) {
      errors.add('hit.rects 必须是矩形数组（[{ "x": 0, "y": 0, "w": 宽, "h": 高 }, ...]）');
      return;
    }
    if (hit.rects.length === 0) {
      errors.add('hit.rects 至少要有一个矩形；不想手写命中区就整段删掉 hit，由客户端按图片不透明像素自动生成');
      return;
    }
    hit.rects.forEach((r, i) => checkRect(r, `hit.rects[${i}]`, errors, canvas));
    return;
  }
  for (const k of ['x', 'y', 'w', 'h']) {
    if (!(k in hit)) {
      errors.add(`hit 缺 ${k}（要么写单个框 { "x", "y", "w", "h" }，要么写 { "rects": [ ... ] }）`);
      return;
    }
  }
  checkRect(hit, 'hit', errors, canvas);
}

function validateMotion(motion, errors, warnings) {
  if (motion === undefined) return;
  const label = 'motion';
  if (!isPlainObj(motion)) {
    errors.add('motion 必须是对象（例：{ "enabled": true, "speed": 1, "breathe": true, "sway": true }）');
    return;
  }
  if (motion.enabled !== undefined && typeof motion.enabled !== 'boolean') errors.add('motion.enabled 必须是 true 或 false');
  for (const k of MOTION_FLAGS) {
    if (motion[k] !== undefined && typeof motion[k] !== 'boolean') errors.add(`motion.${k} 必须是 true 或 false（要不要播这个动效）`);
  }
  if (motion.speed !== undefined && !(isNum(motion.speed) && motion.speed >= 0.25 && motion.speed <= 4)) {
    errors.add('motion.speed 必须是 0.25–4 的数字（1 = 原速，2 = 快一倍）');
  }
  if (motion.amplitude !== undefined && !(isNum(motion.amplitude) && motion.amplitude >= 0 && motion.amplitude <= 2)) {
    errors.add('motion.amplitude 必须是 0–2 的数字（1 = 原幅度，0 = 不动，2 = 两倍幅度）');
  }
  for (const k of Object.keys(motion)) {
    if (k !== 'enabled' && !MOTION_FLAGS.includes(k) && !MOTION_NUMS.includes(k)) {
      warnings.add(`motion 里有不认识的字段「${k}」，会被忽略（可用：enabled / ${MOTION_FLAGS.join(' / ')} / speed / amplitude）`);
    }
  }
}

/** 点击交互（reactions）浅校验：可选；expr = 字段名 → 表情名（表情不存在只提示）；lines = 类别 → 台词数组。 */
function validateReactions(reactions, errors, warnings, exprKeys) {
  if (reactions === undefined) return;
  if (!isPlainObj(reactions)) {
    errors.add('reactions 必须是对象（{ "expr": { "poke": "害羞" }, "lines": { "poke": ["别戳啦", "好痒"] } }）');
    return;
  }
  for (const k of Object.keys(reactions)) {
    if (k !== 'expr' && k !== 'lines') warnings.add(`reactions 里有不认识的字段「${k}」，会被忽略（可用：expr / lines）`);
  }
  if (reactions.expr !== undefined) {
    if (!isPlainObj(reactions.expr)) {
      errors.add('reactions.expr 必须是对象（字段名 → 表情名，例：{ "poke": "shy" }）');
    } else {
      for (const [field, expr] of Object.entries(reactions.expr)) {
        if (!REACTION_EXPR_KEY_RE.test(field)) {
          errors.add(`reactions.expr 的字段名「${field}」不合法：要用字母开头，只含字母/数字/下划线/短横线，最长 32 个字符`);
        }
        if (typeof expr !== 'string' || !expr.trim()) {
          errors.add(`reactions.expr.${field} 必须是表情名（字符串，例："shy"）`);
        } else if (!exprKeys.has(expr.trim())) {
          warnings.add(`reactions.expr.${field} 指向的表情「${expr}」不存在，会回落到 default`);
        }
      }
    }
  }
  if (reactions.lines !== undefined) {
    if (!isPlainObj(reactions.lines)) {
      errors.add('reactions.lines 必须是对象（类别 → 句子数组，例：{ "poke": ["别戳啦", "好痒"] }）');
    } else {
      for (const [cat, arr] of Object.entries(reactions.lines)) {
        if (!REACTION_LINES_CAT_RE.test(cat)) {
          errors.add(`reactions.lines 的类别名「${cat}」不合法：只能用小写字母、数字、下划线，最长 32 个字符`);
        }
        if (!Array.isArray(arr)) {
          errors.add(`reactions.lines.${cat} 必须是字符串数组（例：["别戳啦", "好痒"]）`);
          continue;
        }
        if (arr.length > REACTION_MAX_LINES) {
          errors.add(`reactions.lines.${cat} 最多 ${REACTION_MAX_LINES} 句（现在 ${arr.length} 句）`);
        }
        arr.forEach((line, i) => {
          if (typeof line !== 'string') {
            errors.add(`reactions.lines.${cat}[${i}] 必须是字符串（现在写的是 ${JSON.stringify(line)}）`);
            return;
          }
          const len = [...line].length;
          if (len > REACTION_MAX_LINE_CHARS) {
            errors.add(`reactions.lines.${cat}[${i}] 太长了（现在 ${len} 字，最多 ${REACTION_MAX_LINE_CHARS} 字）`);
          }
        });
      }
    }
  }
}

/**
 * 校验一份角色包（pet.json 的 JSON 对象 + 它所在的目录）。
 * @param {object} raw  pet.json 解析后的对象
 * @param {{dir?: string|null, dirName?: string|null, source?: string}} opts
 * @returns {{ok: boolean, id: string, name: string, meta: object, errors: string[], warnings: string[]}}
 */
export function validatePetPack(raw, { dir = null, dirName = null, source = 'user' } = {}) {
  const errors = new Set();
  const warnings = new Set();
  const meta = { id: '', name: '', author: '', version: '', description: '' };
  if (!isPlainObj(raw)) {
    return {
      ok: false,
      id: dirName || '',
      name: dirName || '',
      meta,
      errors: ['pet.json 顶层必须是一个 JSON 对象 { ... }'],
      warnings: [],
    };
  }
  const ctx = { dir: dir ? path.resolve(dir) : null, errors, warnings, cache: new Map() };

  // schema 版本
  if (raw.schema !== undefined && raw.schema !== PET_PACK_SCHEMA) {
    errors.add(`schema 只支持 "${PET_PACK_SCHEMA}"（现在写的是 ${JSON.stringify(raw.schema)}；不写按 ${PET_PACK_SCHEMA} 处理）`);
  }

  // id
  if (!isNonEmptyStr(raw.id)) {
    errors.add('缺 id（角色包编号，小写字母/数字/_/-，例如 "myfish"）');
  } else {
    meta.id = raw.id.trim();
    if (!PACK_ID_RE.test(raw.id)) {
      errors.add(`id 格式不对：「${raw.id}」只能用小写字母、数字、_ 和 -，以字母或数字开头，最长 32 个字符`);
    } else if (dirName && raw.id !== dirName) {
      errors.add(`id 必须和目录名一致：目录叫「${dirName}」，pet.json 里写的是「${raw.id}」（改其中一个）`);
    }
  }

  // 基本信息
  if (!isNonEmptyStr(raw.name)) errors.add('缺 name（显示名，例如 "我的小鱼"）');
  else meta.name = raw.name.trim();
  for (const k of ['author', 'version', 'description']) {
    if (raw[k] === undefined) continue;
    if (typeof raw[k] !== 'string') errors.add(`${k} 必须是字符串`);
    else meta[k] = raw[k];
  }

  // canvas
  let canvas = null;
  if (!isPlainObj(raw.canvas)) {
    errors.add('缺 canvas（画布尺寸，例：{ "w": 1392, "h": 1200 }）');
  } else {
    const c = raw.canvas;
    let ok = true;
    for (const k of ['w', 'h']) {
      if (!(k in c) || !isNum(c[k])) {
        errors.add(`canvas.${k} 缺少数值（必须是 64–4096 的整数像素）`);
        ok = false;
      } else if (!Number.isInteger(c[k]) || c[k] < 64 || c[k] > 4096) {
        errors.add(`canvas.${k} 必须是 64–4096 的整数（现在是 ${c[k]}）`);
        ok = false;
      }
    }
    for (const k of Object.keys(c)) {
      if (k !== 'w' && k !== 'h') warnings.add(`canvas 里有不认识的字段「${k}」，会被忽略`);
    }
    if (ok) canvas = { w: c.w, h: c.h };
  }

  // layers
  if (!isPlainObj(raw.layers)) {
    errors.add('缺 layers（图层对象，至少要有 "base": "assets/base.png"）');
  } else {
    if (!('base' in raw.layers) || raw.layers.base === undefined || raw.layers.base === null) {
      errors.add('缺 layers.base（角色底图，必须给一张图片，例："assets/base.png"）');
    }
    for (const k of Object.keys(raw.layers)) {
      if (!LAYER_KEYS.includes(k)) {
        warnings.add(`layers 里有不认识的图层「${k}」，会被忽略（可用：base / handLeft / handRight / desk）`);
        continue;
      }
      if (raw.layers[k] === undefined || raw.layers[k] === null) continue;
      validateLayer(raw.layers[k], `layers.${k}`, ctx, canvas);
    }
  }

  // expressions
  const exprKeys = new Set();
  if (!isPlainObj(raw.expressions)) {
    errors.add('缺 expressions（表情表，至少要有 "default": "assets/face_default.png"）');
  } else {
    if (!('default' in raw.expressions) || raw.expressions.default === undefined || raw.expressions.default === null) {
      errors.add('缺 expressions.default（默认表情，必须给一张图片）');
    }
    for (const k of Object.keys(raw.expressions)) {
      if (!EXPR_KEY_RE.test(k)) {
        errors.add(`表情名「${k}」不合法：只能用小写字母开头，只含小写字母/数字/下划线，最长 24 个字符`);
      }
      exprKeys.add(k);
      if (raw.expressions[k] === undefined || raw.expressions[k] === null) continue;
      validateLayer(raw.expressions[k], `expressions.${k}`, ctx, canvas);
    }
  }

  // bubble / speech
  validateBubble(raw.bubble, 'bubble', errors);
  validateSpeech(raw.speech, errors);

  // reactions（可选：点击交互的表情映射与台词；随 pet.json 原样发给前端）
  validateReactions(raw.reactions, errors, warnings, exprKeys);

  // behavior
  if (raw.behavior !== undefined) {
    if (!isPlainObj(raw.behavior)) {
      errors.add('behavior 必须是对象（{ "idleSleepMs": 180000, "expressions": { ... } }）');
    } else {
      numField(raw.behavior, 'idleSleepMs', 'behavior', errors, { min: 0 });
      for (const k of Object.keys(raw.behavior)) {
        if (k !== 'idleSleepMs' && k !== 'expressions') warnings.add(`behavior 里有不认识的字段「${k}」，会被忽略`);
      }
      if (raw.behavior.expressions !== undefined) {
        if (!isPlainObj(raw.behavior.expressions)) {
          errors.add('behavior.expressions 必须是对象（状态名 → 表情名）');
        } else {
          for (const [state, expr] of Object.entries(raw.behavior.expressions)) {
            if (!BEHAVIOR_KEYS.includes(state)) {
              warnings.add(`behavior.expressions 里的状态「${state}」不常用（可用：${BEHAVIOR_KEYS.join(' / ')}），会被忽略`);
            }
            if (typeof expr !== 'string' || !expr.trim()) {
              errors.add(`behavior.expressions.${state} 必须是表情名（字符串）`);
            } else if (raw.expressions && isPlainObj(raw.expressions) && !exprKeys.has(expr)) {
              warnings.add(`behavior.expressions.${state} 指向的表情「${expr}」不存在，会回落到 default`);
            }
          }
        }
      }
    }
  }

  // body（气泡锚点：角色头/身体框）
  if (raw.body !== undefined) {
    if (!isPlainObj(raw.body)) errors.add('body 必须是 { "x": 393, "y": 415, "w": 823, "h": 708 }（气泡锚在角色头顶，画布坐标）');
    else if (checkRect(raw.body, 'body', errors, canvas)) void 0;
  }

  // hit（命中区；为轮廓命中/手写命中留的字段）
  validateHit(raw.hit, errors, canvas);

  // motion（可选动效）
  validateMotion(raw.motion, errors, warnings);

  // displayScale
  if (raw.displayScale !== undefined) {
    if (!(isNum(raw.displayScale) && raw.displayScale >= 0.4 && raw.displayScale <= 2.5)) {
      errors.add('displayScale 必须是 0.4–2.5 的数字（不写就是 1；相对设置里的 小/中/大 再放大或缩小）');
    }
  }

  // sprites（原图 → 预缩放小图；可选，写了就必须真存在）
  if (raw.sprites !== undefined) {
    if (!isPlainObj(raw.sprites)) {
      errors.add('sprites 必须是对象（{ "assets/base.png": "sprites/base.png" }；不写就用原图）');
    } else {
      for (const [from, to] of Object.entries(raw.sprites)) {
        const fromSafe = normalizePackRel(from);
        const toSafe = normalizePackRel(to);
        if (!fromSafe) {
          errors.add(`sprites 的键「${from}」不是合法相对路径`);
          continue;
        }
        if (!toSafe) {
          errors.add(`sprites["${from}"] 的值「${String(to)}」不是合法相对路径`);
          continue;
        }
        checkImage(fromSafe, `sprites["${from}"] 的原图`, ctx);
        checkImage(toSafe, `sprites["${from}"] 的缩略图`, ctx);
      }
    }
  }

  // voice（预留，校验轻一点）
  if (raw.voice !== undefined && !isPlainObj(raw.voice)) warnings.add('voice 必须是对象（预留字段，当前窗口不播语音），会被忽略');

  const id = dirName || meta.id || '';
  const outMeta = { ...meta, id };
  return {
    ok: errors.size === 0,
    id,
    name: meta.name || id,
    meta: outMeta,
    errors: [...errors],
    warnings: [...warnings],
    source,
  };
}

function validatePackDir(dir, dirName, source) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, 'pet.json'), 'utf8'));
  } catch (error) {
    return {
      ok: false,
      id: dirName,
      name: dirName,
      meta: { id: dirName, name: dirName, author: '', version: '', description: '' },
      errors: [error?.code === 'ENOENT' ? '缺少 pet.json' : `pet.json 不是合法的 JSON（${error?.message ?? error}）`],
      warnings: [],
      source,
    };
  }
  return validatePetPack(raw, { dir, dirName, source });
}

/* ---------------- 发现 / 索引 / 刷新 ---------------- */

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function listPackDirs(root) {
  if (!root) return [];
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function statKey(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

function fingerprintOf(builtinDir, userDir) {
  const parts = [`idx:${statKey(path.join(builtinDir, 'index.json'))}`];
  for (const root of [builtinDir, userDir]) {
    if (!root) {
      parts.push('root:null');
      continue;
    }
    parts.push(`root:${statKey(root)}`);
    for (const name of listPackDirs(root)) {
      parts.push(`${name}:${statKey(path.join(root, name, 'pet.json'))}:${statKey(path.join(root, name))}`);
    }
  }
  return parts.join('|');
}

function entryOf(result, source, overrides) {
  const m = result.meta || {};
  const entry = {
    id: result.id,
    name: m.name || result.id,
    author: m.author || '',
    version: m.version || '',
    description: m.description || '',
    source,
  };
  if (overrides) entry.overrides = true;
  return entry;
}

/**
 * 创建角色包注册表。
 * 扫描时机：每次 list()/index()/packFile() 先用「目录 + pet.json 的 mtime/size + 目录列表」指纹比对，
 * 没变直接复用上次结果；变了就重扫。另有显式 refresh() 强制重扫。
 * @param {{builtinDir?: string, userDir?: string|null, now?: () => number}} opts
 */
export function createPetPackRegistry({ builtinDir = BUILTIN_PACKS_DIR, userDir = null, now = () => Date.now() } = {}) {
  const builtinRoot = path.resolve(builtinDir);
  const userRoot = userDir ? path.resolve(userDir) : null;
  let cache = null;

  function scan(force = false) {
    const fp = fingerprintOf(builtinRoot, userRoot);
    if (!force && cache && cache.fp === fp) return cache;

    const errors = [];
    const warnings = [];
    const entries = new Map();
    const dirsById = new Map();
    let builtinCount = 0;
    let userCount = 0;
    let builtinDefault = 'example';
    let builtinInvalid = 0;
    let userInvalid = 0;

    // 内置包：index.json 里的顺序优先，其次按目录名补
    const order = [];
    const builtinIndex = safeReadJson(path.join(builtinRoot, 'index.json'));
    if (isPlainObj(builtinIndex)) {
      if (isNonEmptyStr(builtinIndex.default)) builtinDefault = builtinIndex.default;
      if (Array.isArray(builtinIndex.packs)) {
        for (const p of builtinIndex.packs) {
          if (p && typeof p.id === 'string' && PACK_ID_RE.test(p.id) && !order.includes(p.id)) order.push(p.id);
        }
      }
    }
    for (const name of listPackDirs(builtinRoot)) {
      if (PACK_ID_RE.test(name) && !order.includes(name)) order.push(name);
    }
    for (const id of order) {
      const dir = path.join(builtinRoot, id);
      if (!fs.existsSync(path.join(dir, 'pet.json'))) continue;
      const r = validatePackDir(dir, id, 'builtin');
      if (r.ok) {
        entries.set(id, entryOf(r, 'builtin'));
        dirsById.set(id, dir);
        builtinCount += 1;
      } else {
        builtinInvalid += 1;
        errors.push({ source: 'builtin', id, errors: r.errors });
      }
      if (r.warnings.length) warnings.push({ source: 'builtin', id, warnings: r.warnings });
    }

    // 用户包：<userDir>/<id>/pet.json；校验通过且同 id 时覆盖内置
    if (userRoot) {
      for (const name of listPackDirs(userRoot)) {
        const dir = path.join(userRoot, name);
        if (!fs.existsSync(path.join(dir, 'pet.json'))) {
          userInvalid += 1;
          errors.push({
            source: 'user',
            id: name,
            errors: [`「${name}」目录里没有 pet.json（每个角色包目录必须有一个 pet.json；不用的目录请删掉或改名成 . 开头）`],
          });
          continue;
        }
        const r = validatePackDir(dir, name, 'user');
        if (r.ok) {
          const overrides = dirsById.has(name);
          entries.set(name, entryOf(r, 'user', overrides));
          dirsById.set(name, dir);
          userCount += 1;
        } else {
          userInvalid += 1;
          errors.push({ source: 'user', id: name, errors: r.errors });
        }
        if (r.warnings.length) warnings.push({ source: 'user', id: name, warnings: r.warnings });
      }
    }

    const packs = [...entries.values()];
    const defaultId = entries.has(builtinDefault) ? builtinDefault : packs[0]?.id || builtinDefault;
    const index = { schema: PET_PACKS_SCHEMA, default: defaultId, packs };
    if (errors.length) index.errors = errors.map((e) => ({ id: e.id, source: e.source, errors: e.errors }));

    const diagnostics = {
      schema: PET_PACKS_SCHEMA,
      default: defaultId,
      dirs: { builtin: builtinRoot, user: userRoot },
      counts: { builtin: builtinCount, user: userCount, total: packs.length, invalid: builtinInvalid + userInvalid },
      packs: packs.map((p) => ({ ...p })),
      errors,
      warnings,
      refreshedAt: now(),
    };

    cache = { fp, index, dirsById, diagnostics, entries };
    return cache;
  }

  return {
    builtinDir: builtinRoot,
    userDir: userRoot,
    /** 合并后的 index.json 对象（内置 + 用户，用户同 id 覆盖内置）。 */
    index() {
      return scan().index;
    },
    /** 全部校验通过的角色包条目。 */
    list() {
      return [...scan().entries.values()];
    },
    has(id) {
      return scan().dirsById.has(String(id || ''));
    },
    /** 诊断：哪些包能用、哪些包为什么不能用（中文）。 */
    diagnostics() {
      return scan().diagnostics;
    },
    /** 强制重扫（不看指纹）。 */
    refresh() {
      return scan(true).diagnostics;
    },
    /**
     * 解析 /pet/static/packs/ 后面的相对路径（已解码，形如 "<id>/assets/base.png"）。
     * 文件名段越界 / 未知后缀 / 文件不存在 → null。
     */
    packFile(relRaw) {
      const cur = scan();
      const rel = normalizePackRel(relRaw);
      if (!rel) return null;
      const slash = rel.indexOf('/');
      if (slash <= 0) return null;
      const id = rel.slice(0, slash);
      const rest = rel.slice(slash + 1);
      const dir = cur.dirsById.get(id);
      if (!dir) return null;
      const safeRest = normalizePackRel(rest);
      if (!safeRest) return null;
      const target = path.resolve(dir, safeRest);
      if (!isInside(dir, target)) return null;
      const type = TYPES[path.extname(target).toLowerCase()];
      if (!type) return null;
      try {
        const st = fs.statSync(target);
        if (!st.isFile()) return null;
        return { type, body: fs.readFileSync(target) };
      } catch {
        return null;
      }
    },
  };
}

/* ---------------- 形象包目录：复制示例包 / 打开用户包目录 ---------------- */

export const TEMPLATE_PACK_BASE_ID = 'my-pet';
export const TEMPLATE_PACK_NAME = '我的形象（改改看）';

/** 新模板包的 id：my-pet；被占了就 my-pet-2、my-pet-3…（不覆盖已有目录，大小写不敏感）。 */
export function nextTemplatePackId(userDir) {
  if (!userDir) throw new Error('找不到用户形象包目录（dataDir 未配置）');
  const root = path.resolve(userDir);
  const taken = new Set();
  try {
    for (const name of fs.readdirSync(root)) taken.add(name.toLowerCase());
  } catch {
    /* 目录还不存在就当空的 */
  }
  if (!taken.has(TEMPLATE_PACK_BASE_ID)) return TEMPLATE_PACK_BASE_ID;
  for (let i = 2; i <= 9999; i += 1) {
    const id = `${TEMPLATE_PACK_BASE_ID}-${i}`;
    if (!taken.has(id)) return id;
  }
  throw new Error('用户形象包目录里 my-pet 系列已经占了 9999 个，请先清理一下');
}

function copyDirTree(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) copyDirTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

/**
 * 把内置 example 包复制成用户目录里的一个新包（id 自动避开已有目录，pet.json 里改 id/name、去掉 $schema）。
 * 只写 userDir/<新 id>/；中途失败会把新建的目录清掉。返回 { id, dir }。
 */
export function createTemplatePack({ userDir, builtinDir = BUILTIN_PACKS_DIR } = {}) {
  if (!userDir) throw new Error('找不到用户形象包目录（dataDir 未配置）');
  const userRoot = path.resolve(userDir);
  const exampleDir = path.resolve(builtinDir, 'example');
  const exampleJson = path.join(exampleDir, 'pet.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(exampleJson, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`找不到内置示例形象包：${exampleJson}`);
    throw new Error(`内置示例包的 pet.json 读不出来：${error?.message ?? error}`);
  }
  if (!isPlainObj(raw)) throw new Error('内置示例包的 pet.json 不是 JSON 对象');
  fs.mkdirSync(userRoot, { recursive: true });
  const id = nextTemplatePackId(userRoot);
  if (!PACK_ID_RE.test(id)) throw new Error(`生成的形象包 id 不合法：${id}`);
  const target = path.resolve(userRoot, id);
  if (target === userRoot || !isInside(userRoot, target)) throw new Error(`形象包目录越出了用户包目录：${target}`);
  if (fs.existsSync(target)) throw new Error(`目录已经存在，不会覆盖：${target}`);
  try {
    fs.mkdirSync(target);
    for (const entry of fs.readdirSync(exampleDir, { withFileTypes: true })) {
      if (entry.name === 'pet.json' || entry.isSymbolicLink()) continue;
      const from = path.join(exampleDir, entry.name);
      const to = path.join(target, entry.name);
      if (entry.isDirectory()) copyDirTree(from, to);
      else if (entry.isFile()) fs.copyFileSync(from, to);
    }
    const next = { ...raw, id, name: TEMPLATE_PACK_NAME };
    delete next.$schema;
    fs.writeFileSync(path.join(target, 'pet.json'), JSON.stringify(next, null, 2) + '\n', 'utf8');
  } catch (error) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw new Error(`复制示例形象包失败：${error?.message ?? error}`);
  }
  return { id, dir: target };
}

/**
 * 在资源管理器里打开用户形象包目录（只接目录路径，不接请求里的任意路径）。
 * spawn 可注入便于测试；非 Windows / 打不开抛中文错误。
 */
export function openPacksDir(dir, { spawn = spawnProcess, platform = process.platform } = {}) {
  if (typeof dir !== 'string' || !dir.trim() || !path.isAbsolute(dir)) {
    throw new Error('用户形象包目录没有配置（不是绝对路径）');
  }
  if (platform !== 'win32') throw new Error(`当前系统不是 Windows，没法用资源管理器打开目录：${dir}`);
  const target = path.resolve(dir);
  try {
    fs.mkdirSync(target, { recursive: true });
  } catch (error) {
    throw new Error(`创建用户形象包目录失败：${error?.message ?? error}`);
  }
  try {
    const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
  } catch (error) {
    throw new Error(`打不开形象包目录：${error?.message ?? error}`);
  }
  return { dir: target };
}

/* ---------------- 按 app 绑定（路由 / 设置 API 共用） ---------------- */

const registryByApp = new WeakMap();

/** 用户包目录：config.pet.userPacksDir（相对路径按 dataDir 解析）> <dataDir>/pet-packs。 */
export function resolveUserPacksDir(app) {
  const dataDir = app && typeof app.dataDir === 'string' && app.dataDir.trim() ? app.dataDir : '';
  const configured = String(app?.config?.pet?.userPacksDir ?? '').trim();
  if (configured) return path.isAbsolute(configured) ? path.resolve(configured) : dataDir ? path.resolve(dataDir, configured) : null;
  return dataDir ? path.join(path.resolve(dataDir), PET_PACKS_DIR_NAME) : null;
}

/** 取（并按需创建）这个 app 实例的角色包注册表。同一个 app 复用同一个注册表（缓存有效）。 */
export function petPacksFor(app, options = {}) {
  if (!app || typeof app !== 'object') return null;
  const hit = registryByApp.get(app);
  if (hit && !options.builtinDir && !options.userDir) return hit;
  const registry = createPetPackRegistry({
    builtinDir: options.builtinDir || BUILTIN_PACKS_DIR,
    userDir: options.userDir !== undefined ? options.userDir : resolveUserPacksDir(app),
    now: options.now,
  });
  registryByApp.set(app, registry);
  return registry;
}
