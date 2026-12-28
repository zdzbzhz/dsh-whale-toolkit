/**
 * 小工具：ID、周期任务、日志、frontmatter。
 */
import { randomBytes } from 'node:crypto';

export function newId(prefix = 'm') {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
}

/** 周期任务；返回清理函数，timer 不阻止进程退出。 */
export function every(ms, fn) {
  const period = Math.max(10, Math.floor(ms));
  const timer = setInterval(() => {
    try {
      fn();
    } catch {
      /* 周期任务出错不影响主流程 */
    }
  }, period);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

/** 轻量日志：优先宿主 logger，失败吞掉。 */
export function createLogger(ctx, scope = 'guizhou') {
  let hostLogger = null;
  try {
    hostLogger = ctx?.logger ?? null;
  } catch {
    hostLogger = null;
  }
  const verbose = /^(1|true|yes)$/i.test(String(process.env.GUIZHOU_DEBUG ?? ''));
  const write = (level, args) => {
    const body = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    const line = `[${scope}] ${body}`;
    try {
      if (hostLogger && typeof hostLogger[level] === 'function') hostLogger[level](line);
      else if (level === 'warn' || level === 'error') console.warn(line);
      else if (verbose) console.log(line);
    } catch {
      /* ignore */
    }
  };
  return {
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    debug: (...args) => {
      if (verbose) write('info', args);
    },
  };
}

function scalarValue(text) {
  const s = String(text ?? '').trim();
  if (s === '') return '';
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  return s;
}

/** 极简 frontmatter：只认顶层 `key: scalar`。 */
export function parseFrontmatter(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!raw.startsWith('---\n')) return { data: {}, body: raw, hasFrontmatter: false };
  const close = raw.indexOf('\n---', 4);
  if (close < 0) return { data: {}, body: raw, hasFrontmatter: false };
  const head = raw.slice(4, close);
  let body = raw.slice(close + 4);
  if (body.startsWith('\n')) body = body.slice(1);
  const data = {};
  for (const line of head.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#') || /^\s/.test(line)) continue;
    const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (!/^["']/.test(value)) {
      const hashAt = value.indexOf(' #');
      if (hashAt >= 0) value = value.slice(0, hashAt);
    }
    data[m[1]] = scalarValue(value);
  }
  return { data, body, hasFrontmatter: true };
}

function plainScalar(value) {
  const s = String(value ?? '');
  return s === '' || /^[\w\u4e00-\u9fff .,:;!?()（）、，：；！？-]+$/u.test(s) ? s : JSON.stringify(s);
}

/** 生成 frontmatter + 正文；空值跳过。 */
export function renderFrontmatter(data, body) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined || value === null || value === '') continue;
    lines.push(`${key}: ${plainScalar(value)}`);
  }
  lines.push('---', '');
  return lines.join('\n') + String(body ?? '');
}
