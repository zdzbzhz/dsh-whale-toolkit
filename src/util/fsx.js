/**
 * 文件小工具：原子写、JSON 读写、目录枚举、路径安全。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 同目录临时文件 + rename，避免写出半截文件。 */
export function atomicWrite(file, content) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.copyFileSync(tmp, file);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export function readText(file, fallback = null) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
}

export function readJson(file, fallback = null) {
  try {
    // JSON.parse 不认 BOM：带 BOM 的 config.json 等文件先剥掉再解析
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function exists(file) {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}



export function listFiles(dir, ext) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const suffix = ext ? String(ext).toLowerCase() : null;
  const out = [];
  for (const name of names) {
    if (suffix && !name.toLowerCase().endsWith(suffix)) continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isFile()) out.push(full);
    } catch {
      /* 读不到就算了 */
    }
  }
  return out;
}

/** 文件名安全化：保留文字/数字/点/横线/下划线，其它换成下划线，去掉开头点。 */
export function safeName(value, fallback = 'x') {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^\.+/, '_')
    .slice(0, 80);
  return cleaned || fallback;
}

/** target 是否在 base 目录之内（防目录穿越）。 */
export function isInside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
