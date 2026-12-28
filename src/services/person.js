/**
 * 人称/称呼替换（规则集 2026-12-28 重写）：
 *   写记忆前：自己的名字 → 自称，用户称呼 → 「你」；说名字本身的句子（叫/名字叫/引号里）不换。
 *   注入前：把指用户的 ta 按当前会话的 userPronoun 统一（不改库里的原文）。
 *   每会话可单独设（sessions[sid]）。
 */
// 不当作名字来替换的通用称呼
const GENERIC_NAME_REFS = new Set(['自己', '人', 'ai', 'AI', '助手', '用户', 'tA', 'Ta', 'TA', 'ta', '你', '我', '他', '她', '咱', '本人']);
export const NOT_NAME_WORDS = GENERIC_NAME_REFS;

// 「名字被提到」的上下文线索：落在这些说法前/后的名字不替换
const NAME_CUE_BEFORE = /(?:叫做|名叫|名字[是叫]|称呼|自称|绰号|昵称|成为|变成|就是|才是|是|叫)$/u;
const NAME_CUE_AFTER = /^(?:这个名字|的名字|这个称呼|就是|即|是|[＝=])/u;
const QUOTE_BEFORE = new Set(['「', '『', '"', '“', "'", '‘']);
const QUOTE_AFTER = new Set(['」', '』', '"', '”', "'", '’']);

export class PersonService {
  constructor({ config = {} } = {}) {
    this.config = {
      userPronoun: 'ta',
      selfPronoun: '我',
      ownerName: '',
      selfName: '',
      sessions: {},
      replaceNames: true,
      ...config,
    };
  }

  forSession(sessionId) {
    const sid = String(sessionId ?? '');
    const override = sid && this.config.sessions && this.config.sessions[sid] ? this.config.sessions[sid] : {};
    const pick = (field, fallback) => String(override[field] || this.config[field] || fallback).trim() || fallback;
    const name = (field) => String(override[field] ?? this.config[field] ?? '').trim();
    return {
      userPronoun: pick('userPronoun', 'ta'),
      selfPronoun: pick('selfPronoun', '我'),
      ownerName: name('ownerName'),
      selfName: name('selfName'),
    };
  }

  /** 写记忆前去人称化。 */
  normalizeForMemory(text, sessionId) {
    if (this.config.replaceNames === false) return String(text ?? '');
    const who = this.forSession(sessionId);
    let out = String(text ?? '');
    if (who.selfName) out = replaceName(out, who.selfName, who.selfPronoun || '我');
    if (who.ownerName) out = replaceName(out, who.ownerName, '你');
    return out;
  }

  /** 注入前按会话统一用户代词。 */
  localize(text, sessionId) {
    const { userPronoun } = this.forSession(sessionId);
    if (!userPronoun || userPronoun === 'ta') return String(text ?? '');
    return String(text ?? '').replace(/(^|[^A-Za-z])ta(?![A-Za-z])/g, (_m, lead) => `${lead}${userPronoun}`);
  }
}

function nameMentioned(text, at, name) {
  const before = text.slice(Math.max(0, at - 4), at);
  const after = text.slice(at + name.length, at + name.length + 8);
  if (QUOTE_BEFORE.has(before.charAt(before.length - 1))) return true;
  if (QUOTE_AFTER.has(after.charAt(0))) return true;
  if (NAME_CUE_BEFORE.test(before)) return true;
  return NAME_CUE_AFTER.test(after);
}

/** 把 name 换成 to，跳过「说名字本身」的位置。 */
export function replaceName(text, name, to) {
  const source = String(text ?? '');
  if (!name || name.length < 2 || NOT_NAME_WORDS.has(name) || !to || !source.includes(name)) return source;
  let cursor = 0;
  let out = '';
  for (;;) {
    const at = source.indexOf(name, cursor);
    if (at < 0) {
      out += source.slice(cursor);
      break;
    }
    out += source.slice(cursor, at) + (nameMentioned(source, at, name) ? name : to);
    cursor = at + name.length;
  }
  return out;
}

/** 把旧称呼换成新的（ta 只换独立词）。 */
export function replacePronoun(text, from, to) {
  const src = String(from ?? '').trim();
  const dst = String(to ?? '').trim();
  const source = String(text ?? '');
  if (!src || !dst || src === dst) return source;
  if (src === 'ta') return source.replace(/(^|[^A-Za-z])ta(?![A-Za-z])/g, (_m, lead) => `${lead}${dst}`);
  return source.split(src).join(dst);
}

/** 把 patch 合并进 names 配置（只认认识的键；可带一条会话级覆盖）。 */
export function mergeNamesConfig(base, patch = {}) {
  const out = {
    userPronoun: 'ta',
    selfPronoun: '我',
    ownerName: '',
    selfName: '',
    sessions: {},
    replaceNames: true,
    ...(base || {}),
  };
  const fieldNames = ['userPronoun', 'selfPronoun', 'ownerName', 'selfName'];
  for (const field of fieldNames) {
    if (typeof patch[field] === 'string') out[field] = patch[field];
  }
  if (typeof patch.replaceNames === 'boolean') out.replaceNames = patch.replaceNames;
  if (patch.sessionId && patch.session && typeof patch.session === 'object') {
    const sid = String(patch.sessionId);
    const next = { ...(out.sessions?.[sid] || {}) };
    for (const field of fieldNames) {
      if (typeof patch.session[field] === 'string') next[field] = patch.session[field];
    }
    out.sessions = { ...(out.sessions || {}), [sid]: next };
  }
  return out;
}
