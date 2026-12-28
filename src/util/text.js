/**
 * 文本纯函数：中文 bigram 分词、查询清洗、摘要、相似度、时间格式化。
 * 无外部依赖。
 */
import { createHash } from 'node:crypto';

const HAN_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff]/u;

/** 提问里常出现的虚词/时间词/代词：查询清洗时换成空格。长词排前面。 */
const FILLER_WORDS = [
  '你还记得', '还记不记得', '记不记得', '为什么', '能不能', '是不是', '有没有',
  '怎么样', '什么', '怎么', '多少', '哪些', '之前', '上次', '以前', '刚才',
  '今天', '昨天', '明天', '现在', '那个', '这个', '还有', '然后', '所以',
  '但是', '如果', '因为', '可以', '一下', '东西', '事情', '问题', '觉得',
  '知道', '告诉', '我们', '你们', '他们', '她们', '它们', '我的', '你的',
  '他的', '她的', '它的',
].sort((a, b) => b.length - a.length);
const FILLER_RE = new RegExp(`(${FILLER_WORDS.join('|')})`, 'gu');

/** 没有区分度的日常二字虚词（空格分隔的一张词表）：建索引与查词都跳过。 */
const STOP_WORDS =
  '说的 一个 一些 这个 那个 哪个 我们 你们 他们 她们 它们 ' +
  '什么 怎么 是不 不是 有没 没有 可以 能不 不能 一下 ' +
  '现在 刚才 今天 昨天 明天 之前 以后 然后 所以 但是 ' +
  '如果 因为 还是 就是 也是 都是 我的 你的 他的 她的 ' +
  '它的 东西 事情 问题 觉得 知道 告诉 帮我 给你 给我 ' +
  '看看 说说 时候 这样 那样 对呀 对吧 好的 行的 的话 ' +
  '了吗 呢吗 在吗 嗯嗯 哈哈 呵呵 谢谢 还有 那么 这么';
export const STOP_TERMS = new Set(STOP_WORDS.split(/\s+/).filter(Boolean));

export function normalizeSpace(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 查询清洗：小写、去 URL、去虚词。 */
export function cleanQuery(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(FILLER_RE, ' ');
}

/** 切词（保留重复，供 TF 统计）：中文 bigram + ASCII 词。 */
export function tokenize(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = [];
  let hanRun = '';
  const drain = () => {
    if (!hanRun) return;
    if (hanRun.length === 1) {
      if (!STOP_TERMS.has(hanRun)) tokens.push(hanRun);
    } else {
      for (let at = 0; at + 2 <= hanRun.length; at += 1) {
        const pair = hanRun.slice(at, at + 2);
        if (!STOP_TERMS.has(pair)) tokens.push(pair);
      }
    }
    hanRun = '';
  };
  for (const ch of lower) {
    if (HAN_CHAR.test(ch)) hanRun += ch;
    else drain();
  }
  drain();
  for (const word of lower.match(/[a-z0-9][a-z0-9._-]*/g) ?? []) {
    if (word.length > 1 && !STOP_TERMS.has(word)) tokens.push(word);
  }
  return tokens;
}

/** 去重词项，保持首次出现顺序。 */
export function uniqueTerms(text) {
  const seen = new Set();
  const out = [];
  for (const term of tokenize(text)) {
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

export function bigramSet(text) {
  return new Set(uniqueTerms(text));
}

/** Jaccard 相似度（0..1），空集合记 0。 */
export function jaccard(left, right) {
  const A = left instanceof Set ? left : bigramSet(left);
  const B = right instanceof Set ? right : bigramSet(right);
  if (A.size === 0 || B.size === 0) return 0;
  let common = 0;
  const [small, large] = A.size <= B.size ? [A, B] : [B, A];
  for (const x of small) if (large.has(x)) common += 1;
  return common / (A.size + B.size - common);
}

export function sha1(text) {
  return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 按字符数截断并加省略号。 */
export function truncate(text, maxChars) {
  const s = String(text ?? '');
  const limit = Math.max(0, Math.floor(maxChars));
  if (s.length <= limit) return s;
  return `${s.slice(0, Math.max(0, limit - 1))}…`;
}

/** 从一段文字里截出包含查询词的片段，最多 maxChars 字。 */
export function snippetOf(text, terms, maxChars = 200) {
  const plain = normalizeSpace(String(text ?? '').replace(/<\/?[a-zA-Z_][^>]*>/g, ' '));
  if (!plain) return '';
  const lower = plain.toLowerCase();
  let first = -1;
  for (const term of terms || []) {
    const pos = lower.indexOf(String(term).toLowerCase());
    if (pos >= 0 && (first < 0 || pos < first)) first = pos;
  }
  if (first < 0) first = 0;
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, first - half);
  let end = Math.min(plain.length, start + maxChars);
  if (end - start < maxChars) start = Math.max(0, end - maxChars);
  let body = plain.slice(start, end).trim();
  if (body.length > maxChars) body = `${body.slice(0, Math.max(0, maxChars - 1))}…`;
  return `${start > 0 ? '…' : ''}${body}${end < plain.length ? '…' : ''}`;
}

/** 按 maxChars 切长文，尽量落在句读/换行处。 */
export function splitLongText(text, maxChars) {
  const s = String(text ?? '');
  const cap = Math.max(20, Math.floor(maxChars));
  if (s.length <= cap) return s ? [s] : [];
  const breaks = /[。！？；.!?;\n]/;
  const pieces = [];
  let rest = s;
  while (rest.length > cap) {
    const window = rest.slice(0, cap);
    let cut = -1;
    for (let i = window.length - 1; i >= Math.floor(cap / 2); i -= 1) {
      if (breaks.test(window[i])) {
        cut = i + 1;
        break;
      }
    }
    if (cut <= 0) cut = cap;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest.trim()) pieces.push(rest.trim());
  return pieces.filter(Boolean);
}

/** 固定时区（默认 UTC+8）格式：YYYY-MM-DD HH:mm。 */
export function fmtTime(ms, tzOffsetMinutes = 480) {
  const stamp = Number(ms);
  if (!Number.isFinite(stamp) || stamp <= 0) return '时间未知';
  const d = new Date(stamp + tzOffsetMinutes * 60_000);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function todayKey(ms = Date.now(), tzOffsetMinutes = 480) {
  return fmtTime(ms, tzOffsetMinutes).slice(0, 10);
}

/** 从消息 content（字符串或 block 数组）取纯文本。 */
export function textOfMessage(msg) {
  const content = msg && typeof msg === 'object' ? msg.content : msg;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}


