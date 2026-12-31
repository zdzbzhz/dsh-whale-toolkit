/**
 * 记忆真实化（memory.truth，默认开）：
 *   1) 自动想起：用户消息出现回溯词/时间词（上次/之前/那天/你说过/还记得吗/当时/昨天…）时，
 *      自动查「记忆条目 + 当天原文（按天切片 / 跨会话原文）」，把「日期 + 原话摘录 + [来源]」注进动态上下文。
 *      —— 不带回溯词、但明显是在问旧事的事实问句（如「窗框是什么材质」「周报整理是哪天晚上」），
 *         只要和记录的字面重合够高（≥ 60%），也自动查一次（隐式回溯）；普通任务句不触发。
 *      —— 命中分两档：直接命中（hit，「[记忆]/[当天原文]/[会话原文]」）与只沾边（partial，
 *         「[相关记录 · 未提到所问细节]」）。只沾边时明说「没有查到所问的那一项」，不许拿相关记录补细节。
 *      —— 0.2 起：命中前先做「断言比较」（所问属性在记录里对得上才算 hit）；字面弱但有向量相似度、
 *         且断言对得上 → 可升为 hit；「只沾边」即使语义相似也不许当直接命中。
 *      —— 第一轮完全没命中时，换检索词/换来源（跨会话→当天切片→记忆）最多再查两轮，仍无才下结论。
 *      每轮最多一次、总字数受 truthMaxChars（默认 800）限制；没命中时注入明确的「没有找到相关记录」。
 *   2) 没查到就不许编：命中块/未命中块都写死规则（引旧事必须带日期/原话；没有就直说「我不记得了」，不许「可能/应该」补）。
 *      有其它动态块时，也在尾部附一行同样的规则（静态系统前缀不动）。
 *   3) 轻量后验：回答里出现「你上次说过/那天…」时，逐句找证据（原话/断言），每句在 trace 里标 支持/无出处；
 *      本轮回溯没有命中 / 答非所问 → trace 标 unverified。
 * 这个模块只读，不写记忆；落痕走 traces.record(kind='truth')。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { cosine, isRealEmbeddingProvider, useRealEmbedding } from './embeddings.js';
import { cleanQuery, uniqueTerms, normalizeSpace, truncate, fmtTime, todayKey, snippetOf, sha1 } from '../util/text.js';

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/u;

/** 回溯词 / 时间词：命中任意一个就触发一次自动查证。 */
const LOOKBACK_RE = /(还记得|还记不记得|记不记得|记得|想起|回忆|上次|上回|之前|以前|那天|当天|当时|那时候|那会儿|那次|前几天|前两天|前阵子|昨天|前天|上周|上星期|上个月|去年|昨晚|刚才|刚刚|来着|(?:你|我|他|她|您)?(?:说|提|讲|聊)过)/u;

/** 事实问句（没有回溯词时，只有问句才允许隐式回溯，普通任务句不触发）。 */
const QUESTION_RE = /(吗|呢|来着|什么|啥|哪|几|多少|怎么|怎样|为什么|是不是|有没有|对不对|谁|干嘛|？|\?)/u;

/** 回答里的「引旧事断言」：用来做轻量后验（没命中还这么说 → 未取证）。 */
const ASSERT_RE = /(你(?:上次|之前|以前|那天|当时|那次|上回)[^。！？\n]{0,10}(?:说过|提过|讲过|告诉过|说|提|讲|告诉)|你说过|你提过|你跟我说过|你那天|那天你|当时你|我记得你(?:说过|提过|讲过|说|提|讲)|上次我们|我们上次)/u;

const DEFAULTS = {
  maxChars: 800,
  maxMemory: 2,
  maxOriginal: 2,
  maxCross: 2,
  maxSnippetChars: 140,
};

/** 判定门槛：字面重合（查询实字里有多少在记录原文里出现）。 */
export const TRUTH_STRONG_COVERAGE = 0.6;
export const TRUTH_WEAK_COVERAGE = 0.3;

/** 语义相似度门槛（余弦）：远程向量（ollama/openai）与本地词面哈希向量（local-hash）分开定。 */
export const TRUTH_SEMANTIC_STRONG = 0.72;
export const TRUTH_SEMANTIC_WEAK = 0.45;
export const TRUTH_SEMANTIC_LOCAL_STRONG = 0.32;
export const TRUTH_SEMANTIC_LOCAL_WEAK = 0.2;

const TRUTH_VEC_CACHE_MAX = 2000;
const TRUTH_WARM_BATCH = 24;

const NOISE = [
  'Current runtime context',
  'Time sampled while preparing turn',
  'Browser time zone for this request',
  '<system-reminder>',
  'SCHEDULE REMINDER BATCH',
  '可能相关的记忆，仅供参考',
];

export const TRUTH_RULES_LINE =
  '【记忆真实化】引旧事必须带日期或原话；记忆里没有、查不到就直说「我不记得了」，不许用「可能/应该」补成事实。';

const MISS_TEXT =
  '【回溯查证 · 记忆真实化】没有找到相关记录（记忆条目、当天原文、会话原文都没命中）。\n' +
  '规则：不许编。引旧事必须带日期和原话；查不到就直说「我不记得了」或请对方提醒，不许用「可能/应该」补成事实。';

const PARTIAL_HEADER = '【回溯查证 · 记忆真实化】只查到相关记录，没有查到所问的那一项。';
const PARTIAL_FOOTER = '规则：上面只是相关记录，所问的细节没写就是没查到，不许用「可能/应该」补；直接说「这个我不记得了」或请对方提醒。';
const RELATED_PREFIX = '[相关记录 · 未提到所问细节]';

/** 消息里有没有回溯词；返回命中的词，没有返回空串。 */
export function detectLookback(text) {
  const m = LOOKBACK_RE.exec(String(text ?? ''));
  return m ? m[0] : '';
}

/** 是不是事实问句（没有回溯词时用来决定要不要隐式回溯）。 */
export function isFactQuestion(text) {
  return QUESTION_RE.test(String(text ?? ''));
}

/** 回答里有没有「引旧事」的断言；返回命中片段，没有返回空串。 */
export function detectLookbackAssertion(text) {
  const m = ASSERT_RE.exec(String(text ?? ''));
  return m ? m[0] : '';
}

/** 断言之后的那句「声称的旧事」正文（到句号/问号/换行为止）。 */
export function claimAfterAssertion(text) {
  const s = String(text ?? '');
  const m = ASSERT_RE.exec(s);
  if (!m) return '';
  const start = m.index + m[0].length;
  let end = start;
  while (end < s.length && !/[。！？\n]/.test(s[end])) end += 1;
  return s.slice(start, end).trim();
}

/** 抽词时丢掉的虚字/代词/问句词：不参与「字面重合」计算。 */
const FUNC_CHARS = new Set(
  '的了着过吗呢吧啊呀哦嘛是我你您他她它们咱在这有会能就都也还又再把这些被给让到和与及或而但只才很太个那上下为以于之其'.split(''),
);

const LOOKBACK_STRIP_RE =
  /(你还记得吗|你还记得|还记不记得|记不记得|还记得吗|还记得|记得|你(?:当时|那天|上次|之前|以前)?(?:说过|说|提过|提|讲过|讲|告诉过我|告诉我)|跟我说过|说好|(?:说|提|讲|聊)(?:过|的)|那天|当天|当时|那时候|那会儿|那次|上回|上次|之前|以前|前几天|前两天|前阵子|昨晚|昨天|前天|上周|上星期|上个月|去年|刚才|刚刚|来着|那件事|这件事|的事情|的事)/gu;
const QA_STRIP_RE = /(哪两天|哪一天|哪天|哪个|哪些|哪里|哪儿|哪家|什么|啥|谁|多少|几点|几号|几天|怎么|怎样|为什么|干嘛|做什么|干什么)/gu;

/** 把消息洗成检索 query：去掉回溯词/问句词/虚字，留下主题词；太短则退回 cleanQuery 原文。 */
export function truthQuery(text) {
  let s = cleanQuery(text);
  s = s.replace(LOOKBACK_STRIP_RE, ' ');
  s = s.replace(QA_STRIP_RE, ' ');
  s = s.replace(/(?:做|弄|干|搞)(?:\s*(?:什么|啥))?(?:\s*(?:用(?:的)?|的))?/gu, ' ');
  let out = '';
  for (const ch of s) {
    if (HAN_RE.test(ch) && FUNC_CHARS.has(ch)) out += ' ';
    else out += ch;
  }
  out = normalizeSpace(out.replace(/[，。！？、；：,!?~～"“”'‘’（）()]+/g, ' '));
  const compact = out.replace(/\s+/g, '');
  if (compact.length >= 2) return out;
  const fallback = normalizeSpace(cleanQuery(text));
  return fallback || String(text ?? '').trim();
}

/** 查询里参与「字面重合」计算的实字（汉字单字 + 英文/数字词）。 */
export function contentUnits(text) {
  const s = String(text ?? '').toLowerCase();
  const out = [];
  for (const ch of s) {
    if (HAN_RE.test(ch) && !FUNC_CHARS.has(ch)) out.push(ch);
  }
  for (const w of s.match(/[a-z0-9][a-z0-9._-]+/g) ?? []) out.push(w);
  return [...new Set(out)];
}

/** 记录原文对查询实字的字面重合：返回 { matched, total, coverage, level: 'strong'|'weak'|'none' }。 */
export function gradeMatch(units, text) {
  const total = units.length;
  if (total === 0) return { matched: 0, total: 0, coverage: 0, level: 'none' };
  const lower = String(text ?? '').toLowerCase();
  let matched = 0;
  for (const u of units) {
    if (lower.includes(u)) matched += 1;
  }
  const coverage = matched / total;
  const minMatched = Math.min(2, total);
  let level = 'none';
  // strong：重合 ≥60%，且最多只有 2 个查询实字在记录里找不到（容忍同义/口语带出来的虚字，不容忍成句缺失）
  if (matched >= minMatched && coverage >= TRUTH_STRONG_COVERAGE && total - matched <= 2) level = 'strong';
  else if (matched >= 1 && coverage >= TRUTH_WEAK_COVERAGE) level = 'weak';
  return { matched, total, coverage, level };
}

/** 回溯提到的日期（默认今天）：昨天/昨晚 → -1；前天 → -2；其余 → 0。 */
export function targetDayOf(text, now = Date.now()) {
  const s = String(text ?? '');
  if (/前天/.test(s)) return todayKey(now - 2 * 86400e3);
  if (/昨天|昨晚/.test(s)) return todayKey(now - 86400e3);
  return todayKey(now);
}

/** 回溯提到的时间范围要翻哪些天的切片（相对今天的天数偏移，含 0=今天）。 */
export function sliceOffsetsOf(text, now = Date.now()) {
  const s = String(text ?? '');
  if (/前天/.test(s)) return [-2];
  if (/昨天|昨晚/.test(s)) return [-1];
  if (/前几天|前两天|前阵子/.test(s)) return [-3, -2, -1];
  if (/上周|上星期/.test(s)) return [-7, -6, -5, -4, -3, -2, -1];
  return [0];
}

function dayAt(offset, now = Date.now()) {
  return todayKey(now + offset * 86400e3);
}

function sessionShortId(id) {
  const text = normalizeSpace(String(id || '会话'));
  return text.length > 28 ? `${text.slice(0, 12)}…${text.slice(-8)}` : text;
}

/* ======================= 断言抽取（谁 / 何时 / 什么属性 / 什么值） ======================= */

const ATTR_LEXICON = [
  { key: 'name', label: '名称', ask: ['叫什么名字', '叫什么', '叫啥', '名字', '名称', '名叫', '标题'], seen: ['叫做', '名叫', '名为', '名称', '名字'] },
  { key: 'material', label: '材质', ask: ['什么木头', '材质', '材料', '什么料'], seen: ['材质', '材料', '木头'] },
  { key: 'color', label: '颜色', ask: ['什么颜色', '啥颜色', '颜色'], seen: ['颜色'] },
  { key: 'framework', label: '框架', ask: ['框架', '技术栈'], seen: ['框架', '技术栈'] },
  { key: 'place', label: '地点', ask: ['在哪', '哪里', '哪儿', '地点', '位置', '停在哪', '放在哪', '定在', '住在哪', '住哪'], seen: ['地点', '位置'] },
  { key: 'time', label: '时间', ask: ['哪天', '哪一天', '哪两天', '什么时候', '几点', '几号', '日期', '时间'], seen: ['日期', '时间'] },
  { key: 'channel', label: '渠道', ask: ['采购渠道', '渠道', '哪买的', '哪里买'], seen: ['渠道', '采购'] },
  { key: 'shop', label: '商店', ask: ['哪家商店', '商店', '哪家店'], seen: ['商店'] },
  { key: 'maker', label: '厂家', ask: ['哪个厂家', '厂家', '厂商', '进的货'], seen: ['厂家', '厂商'] },
  { key: 'site', label: '网站', ask: ['哪个网站', '网站', '网址'], seen: ['网站', '网址'] },
  { key: 'brand', label: '牌子', ask: ['什么牌子', '牌子', '品牌'], seen: ['牌子', '品牌'] },
  { key: 'hotel', label: '酒店', ask: ['哪个酒店', '酒店', '宾馆', '住哪个酒店'], seen: ['酒店', '宾馆'] },
  { key: 'computer', label: '电脑', ask: ['哪台电脑', '电脑'], seen: ['电脑'] },
  { key: 'software', label: '软件', ask: ['排版软件', '什么软件', '软件'], seen: ['软件'] },
  { key: 'author', label: '作者', ask: ['谁写的', '谁先提出', '谁先提', '谁做的', '谁提出', '谁写', '作者'], seen: ['作者'] },
  { key: 'metric', label: '指标', ask: ['哪项指标', '哪个指标', '指标'], seen: ['指标'] },
];

/** 从一句话里抽出「所问的属性」（属性键 / 通用提问名词 / 值型提问）。 */
export function queryAsk(text) {
  const s = String(text ?? '');
  if (!s) return null;
  // 1) 属性词表：同一句里出现多个属性时，取位置最靠后的那个（问句的落点通常在后面）
  let best = null;
  for (const entry of ATTR_LEXICON) {
    for (const term of entry.ask) {
      const at = s.lastIndexOf(term);
      if (at >= 0 && (!best || at + term.length > best.end)) {
        best = { key: entry.key, term, end: at + term.length };
      }
    }
  }
  if (best) return { key: best.key, term: best.term, mode: 'attr' };
  // 2) 「做什么用 / 干什么的」→ 值型，不卡属性
  if (/(做什么用|干什么用|干嘛用|做什么|干什么|搞什么|啥用)/.test(s)) return { key: null, term: '', mode: 'value' };
  // 3) 用（什么/啥）+ 名词
  let m = /用(?:什么|啥)([\u4e00-\u9fff]{1,6})/.exec(s);
  if (m) return { key: null, term: cleanAskedTerm(m[1]), mode: 'attr' };
  // 4) （什么/啥）+ 名词
  m = /(?:什么|啥)([\u4e00-\u9fff]{1,6})/.exec(s);
  if (m) {
    const term = cleanAskedTerm(m[1]);
    if (term) return { key: null, term, mode: 'attr' };
  }
  // 5) 主语 + 是什么/是多少/是啥 → 值型
  m = /([\u4e00-\u9fff]{1,8}?)(?:是|为)(?:什么|啥|多少|哪位|哪个)/.exec(s);
  if (m) return { key: null, term: cleanAskedTerm(m[1]), mode: 'value' };
  // 6) 哪 + 量词 + 名词
  m = /哪(?:个|家|台|项|种|两|一)?([\u4e00-\u9fff]{1,6})/.exec(s);
  if (m) {
    const term = cleanAskedTerm(m[1]);
    if (term) return { key: null, term, mode: 'attr' };
  }
  if (/多少/.test(s)) return { key: null, term: '', mode: 'value' };
  if (/谁/.test(s)) return { key: null, term: '谁', mode: 'attr' };
  return null;
}

function cleanAskedTerm(term) {
  let t = String(term ?? '');
  t = t.replace(/^(?:的|了|是|用|在|去|有|做|弄|搞|个|种|件|张|块|台|家|那|这)+/u, '');
  t = t.replace(/(?:的|了|呢|吗|啊|呀|吧|用|做|弄|搞)+$/u, '');
  return t.slice(0, 12);
}

function attrLabelOf(key) {
  const entry = ATTR_LEXICON.find((e) => e.key === key);
  return entry ? entry.label : key;
}

function trimValue(v) {
  return normalizeSpace(String(v ?? ''))
    .replace(/^[，,。.、:：\s]+/u, '')
    .replace(/[的了吧呢吗啊呀哦]+$/u, '')
    .replace(/^[（(]+|[）)]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function trimWho(v) {
  return normalizeSpace(String(v ?? '').replace(/^[，,。.、:：\s]+/u, '')).slice(-24);
}

const CLAUSE_SPLIT_RE = /[。！？!?；;\n，,]+/u;
const LEAD_CONN_RE = /^(?:是|为|叫做|叫|定在|在|用|有|是叫|都|会|要)+/u;
const TIME_INFER_RE = /(每(?:天|周|月|年)|(?:周|星期)[一二三四五六日天](?:上午|下午|晚上|早上)?|今天|明天|昨天|前天|今晚|昨晚|上午|下午|中午|晚上|早上|凌晨|\d{1,2}[:：]\d{2}|\d{1,2}[-/月]\d{1,2}日?)/u;

function inferColor(clause) {
  const m = /颜色(?:是|为|偏|发)?([\u4e00-\u9fff]{1,3}色?|[红蓝绿灰黑白黄紫粉棕橙青银金褐])/u.exec(clause);
  if (m && m[1] && m[1] !== '色') return m[1];
  const m2 = /([\u4e00-\u9fff]?色)/u.exec(clause);
  return m2 ? m2[1] : '';
}

/**
 * 把一段原文抽成结构化断言：[{ who, when, attr, attrKey, value, text, source, date, id }]
 * 规则：主语前缀 + 属性词（材质/颜色/地点/时间…）+ 值；「X叫Y」；「X用Y做」；「X是Y」；
 *       再补时间/颜色/作者三类推断。只做启发式，抽不到就返回空；不抛错。
 */
export function extractAssertions(text, { source = '', date = '', id = null } = {}) {
  const raw = normalizeSpace(String(text ?? ''));
  if (!raw) return [];
  const out = [];
  const push = (clause, attrKey, who, value) => {
    const v = trimValue(value);
    if (!v) return;
    const w = trimWho(who);
    if (out.length >= 24) return;
    out.push({
      who: w,
      when: date || '',
      attr: attrKey === 'value' ? '值' : attrLabelOf(attrKey),
      attrKey,
      value: v,
      text: clause,
      source,
      date: date || '',
      id: id ?? null,
    });
  };
  for (const piece of raw.split(CLAUSE_SPLIT_RE)) {
    const clause = piece.trim();
    if (clause.length < 2) continue;
    if (/[？?]$/.test(clause) || /(吗|呢)$/.test(clause)) continue;
    let matched = false;
    // 名称：X叫Y
    let m = /^(.{1,24}?)(?:叫做|叫|名叫|名为)(.{1,40})$/u.exec(clause);
    if (m) {
      push(clause, 'name', m[1], m[2]);
      matched = true;
    }
    // 属性词：材质/颜色/地点/时间/渠道/厂家/网站/牌子/酒店/电脑/软件/作者/指标…
    if (!matched) {
      for (const entry of ATTR_LEXICON) {
        for (const term of entry.seen) {
          if (term.length < 2) continue;
          const at = clause.indexOf(term);
          if (at < 0) continue;
          const tail = clause.slice(at + term.length).replace(LEAD_CONN_RE, '');
          if (tail && tail.length <= 40) {
            push(clause, entry.key, clause.slice(0, at), tail);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
    // 框架：X用Y做
    if (!matched) {
      m = /^(.{0,24}?)用(.{1,40}?)(?:做|做的|完成)?$/u.exec(clause);
      if (m && m[2]) {
        push(clause, 'framework', m[1], m[2].replace(/做的?$/u, ''));
        matched = true;
      }
    }
    // 一般判断：X是Y
    if (!matched) {
      m = /^(.{1,24}?)(?:是|为)(.{1,40})$/u.exec(clause);
      if (m && !/^(?:不|没|要|会|可|能|应|该)/.test(m[2])) {
        push(clause, 'value', m[1], m[2]);
        matched = true;
      }
    }
    // 推断：颜色 / 时间 / 作者
    const have = new Set(out.filter((a) => a.text === clause).map((a) => a.attrKey));
    if (!have.has('color')) {
      const color = inferColor(clause);
      if (color) push(clause, 'color', '', color);
    }
    if (!have.has('time')) {
      const tm = TIME_INFER_RE.exec(clause);
      if (tm) push(clause, 'time', '', tm[1]);
    }
    if (!have.has('author')) {
      const am = /(?:是|由)([\u4e00-\u9fffA-Za-z0-9]{1,12}?)(?:写的|先提出的|先提的|做的)/u.exec(clause);
      if (am && am[1] && !/[谁哪什么]/.test(am[1])) push(clause, 'author', '', am[1]);
    }
  }
  return out;
}

/**
 * 断言比较：记录里有没有「所问的那一项」。
 * 返回 true（对上了/无需卡属性）、false（只沾边，缺所问属性）。
 * semanticOf 可选（只有远程向量时传）：把「所问属性词」和断言的值做语义比对，同义改写的属性也能认。
 */
export function assertionCoversAsk(ask, text, assertions = [], { semanticOf = null } = {}) {
  if (!ask) return true;
  const hay = String(text ?? '');
  const list = Array.isArray(assertions) ? assertions : [];
  if (ask.key) {
    const entry = ATTR_LEXICON.find((e) => e.key === ask.key);
    if (list.some((a) => a && a.attrKey === ask.key && a.value)) return true;
    if (entry) {
      for (const term of [...entry.ask, ...entry.seen]) {
        if (term.length >= 2 && hay.includes(term)) return true;
      }
      if (ask.key === 'name' && /叫/.test(hay)) return true;
      if (ask.key === 'framework' && /用/.test(hay)) return true;
      if (ask.key === 'author' && /写的|谁写|谁先提|谁做的/.test(hay)) return true;
    }
    if (semanticOf && entry) {
      for (const a of list) {
        if (!a || !a.value) continue;
        const sim = semanticOf(ask.term || entry.ask[0], `${a.attr || ''} ${a.value}`);
        if (sim != null && sim >= TRUTH_SEMANTIC_STRONG) return true;
      }
    }
    return false;
  }
  if (ask.mode === 'value') return true;
  const terms = [ask.term, String(ask.term || '').slice(0, 2)].filter(Boolean);
  if (terms.some((t) => hay.includes(t))) return true;
  if (semanticOf && ask.term) {
    for (const a of list) {
      if (!a) continue;
      const sim = semanticOf(ask.term, `${a.who || ''} ${a.value || ''}`);
      if (sim != null && sim >= TRUTH_SEMANTIC_STRONG) return true;
    }
  }
  return false;
}

/* ======================= 逐句后验 ======================= */

/** 回答按句/分句拆开（句号/问号/叹号/分号/换行为界）。 */
export function splitAnswerSentences(text) {
  return String(text ?? '')
    .split(/[。！？!?；;\n]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

const FILLER_RE = /^(?:(?:好的?|好嘞|嗯+|哦+|行|可以|明白|收到|了解|知道了?|记下了|没问题|谢谢|不客气|那就这样|就这样|辛苦了?|好呀|好哒)[，,、。.!！~～\s]*)+$/u;

/** 断言之间是否互相支持：同属性、值有实字重合，或者整句和证据原话字面重合。 */
function assertionSupports(sentence, itemText, sAsserts, iAsserts) {
  if (claimMatchesItems(sentence, [{ text: itemText }])) return true;
  for (const sa of sAsserts || []) {
    const sUnits = contentUnits(sa.value || '');
    if (!sUnits.length) continue;
    for (const ia of iAsserts || []) {
      if (!ia || !ia.value) continue;
      const sameAttr = sa.attrKey === ia.attrKey || sa.attrKey === 'value' || ia.attrKey === 'value';
      if (!sameAttr) continue;
      const iText = `${ia.who || ''} ${ia.value || ''}`.toLowerCase();
      if (sUnits.some((u) => iText.includes(u))) return true;
    }
  }
  return false;
}

/**
 * 逐句找证据：返回 { sentences: [{ text, supported, kind, evidence, assertion? }], ... }
 * 只拿 strong 的条目当直接证据（weak/沾边的条目不算出处）；寒暄/空句记 filler，不算无出处。
 */
export function evaluateAnswerSentences(text, items = []) {
  const strong = (items || []).filter((it) => it && it.strong !== false && it.text);
  const itemAsserts = strong.map((it) =>
    extractAssertions(it.text, { source: it.source || '', date: it.date || '', id: it.id ?? null }),
  );
  const sentences = splitAnswerSentences(text).map((sentence) => {
    const assertion = detectLookbackAssertion(sentence);
    const units = contentUnits(truthQuery(sentence));
    if (FILLER_RE.test(sentence) || (!assertion && units.length === 0)) {
      return { text: sentence, supported: true, kind: 'filler', evidence: null, assertion: '' };
    }
    let evidence = -1;
    for (let i = 0; i < strong.length; i += 1) {
      if (assertionSupports(sentence, strong[i].text, extractAssertions(sentence), itemAsserts[i])) {
        evidence = i;
        break;
      }
    }
    const supported = evidence >= 0;
    return {
      text: sentence,
      supported,
      kind: assertion ? 'assertion' : 'claim',
      evidence: supported ? evidence : null,
      assertion: assertion || '',
    };
  });
  const unsupported = sentences.filter((s) => !s.supported).length;
  const assertionList = sentences.filter((s) => s.kind === 'assertion');
  return {
    sentences,
    supported: sentences.length - unsupported,
    unsupported,
    assertions: assertionList,
    assertionsUnsupported: assertionList.filter((s) => !s.supported).length,
  };
}

/** 回答里的断言和本轮查到的原话字面对不对得上（答非所问 → false）。按 bigram 覆盖率算。 */
export function claimMatchesItems(claim, items) {
  const terms = uniqueTerms(truthQuery(claim));
  if (terms.length === 0) return true; // 断言里没实字，判不了，不误伤
  const hay = (items || []).map((it) => String(it?.text ?? '')).join('\n').toLowerCase();
  let matched = 0;
  for (const term of terms) if (hay.includes(term)) matched += 1;
  return matched >= Math.min(2, terms.length) && matched / terms.length >= 0.5;
}

/* ======================= 二次检索（换检索词 / 换来源） ======================= */

const SYNONYM_PAIRS = [
  ['酒店', '宾馆'], ['宾馆', '酒店'],
  ['材质', '材料'], ['材料', '材质'],
  ['电脑', '机器'], ['机器', '电脑'],
  ['框架', '技术栈'], ['技术栈', '框架'],
  ['名字', '名称'], ['名称', '名字'],
  ['照片', '图片'], ['图片', '照片'],
  ['复制', '备份'], ['程序', '脚本'],
  ['备份', 'backup'], ['backup', '备份'],
  ['暗号', '口令'], ['口令', '暗号'],
  ['出行', '出差'], ['出差', '出行'],
  ['地方', '地点'], ['地点', '地方'],
  ['购买', '买'], ['买', '购买'],
  // 只新增「新词 → 老词」的边，不覆盖上面已有的 词→替换词 映射（retryQueries 的单遍替换靠它）
  ['木材', '木头'], ['木料', '木头'],
  ['计算机', '电脑'],
  ['相片', '照片'],
  ['饭店', '酒店'],
  ['价钱', '价格'],
  ['办法', '方法'],
];

/**
 * 同义词一次扫完（不回头再替）：
 * 原先按顺序做「A→B、B→A」两向后会互相抵消（酒店→宾馆→酒店），synonym 变体恒等于原文、等于没有。
 */
const SYNONYM_MAP = new Map(SYNONYM_PAIRS);
const SYNONYM_RE = new RegExp(
  [...new Set(SYNONYM_PAIRS.map(([from]) => from))]
    .sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'gu',
);

/**
 * 同义词组 → 规范词（并查集）：复制 / 备份 / backup 归到同一个词，
 * 这样查询和记录各自做一次单遍替换就落在同一侧（不会出现「复制→备份、备份→backup」这种不对称）。
 */
const SYNONYM_CANON = (() => {
  const parent = new Map();
  const find = (x) => {
    let p = x;
    while (parent.has(p) && parent.get(p) !== p) p = parent.get(p);
    return p;
  };
  const add = (x) => {
    if (!parent.has(x)) parent.set(x, x);
  };
  for (const [a, b] of SYNONYM_PAIRS) {
    add(a);
    add(b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  }
  const canon = new Map();
  for (const w of parent.keys()) canon.set(w, find(w));
  return canon;
})();

/**
 * truth 自己的本地「语义」向量（只在 local-hash 下用，不动 embeddings.hashEmbed，免得影响记忆检索）：
 *   1) 同义词先归到规范词（复制→备份、木头→木材…），零共享字的同义改写也能对上；
 *   2) 特征 = 单字/英文词 + 相邻汉字二元组（bigram），带符号哈希到 dim 维（bigram 权重 1）。
 * 仍然不是真语义模型：同义词表外的改写（家具 vs 窗框）认不了，要真语义得接 ollama/openai。
 */
export function localSemanticEmbed(text, dim = 256) {
  const size = Math.max(8, Math.floor(Number(dim) || 256));
  const vector = new Array(size).fill(0);
  const raw = normalizeSpace(String(text ?? '')).toLowerCase();
  if (!raw) return vector;
  // 同义词一次性归一（只扫原文， replacements 不再二次替换）
  const canon = raw.replace(SYNONYM_RE, (m) => {
    const c = SYNONYM_CANON.get(m);
    return c ?? SYNONYM_MAP.get(m) ?? m;
  });
  const q = truthQuery(canon);
  const feats = [];
  for (const ch of q) if (HAN_RE.test(ch)) feats.push(ch);
  const han = q.replace(/[^\u3400-\u4dbf\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 1 < han.length; i += 1) feats.push(han.slice(i, i + 2));
  for (const w of q.match(/[a-z0-9][a-z0-9._-]+/g) ?? []) feats.push(w);
  if (feats.length === 0) return vector;
  for (const f of feats) {
    let h = 0x811c9dc5;
    for (let i = 0; i < f.length; i += 1) {
      h ^= f.codePointAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    const bucket = h % size;
    const signed = (h >>> 9) & 1 ? 1 : -1;
    vector[bucket] += signed;
  }
  let squares = 0;
  for (const x of vector) squares += x * x;
  const norm = Math.sqrt(squares) || 1;
  return vector.map((x) => x / norm);
}

/**
 * 第一轮 miss 时换着试的检索词（最多两个）：raw=保留虚词的干净原文；synonym=同义替换。
 * 只换词、不降门槛（重试轮只认 strong）；没有任何可换的就不硬造。
 */
export function retryQueries(query, q) {
  const base = normalizeSpace(String(q ?? '')).trim();
  const out = [];
  const seen = new Set([base]);
  const add = (text, kind, order) => {
    const t = normalizeSpace(String(text ?? '')).trim();
    if (!t || seen.has(t) || contentUnits(t).length < 2) return;
    seen.add(t);
    out.push({ q: t, kind, order });
  };
  const raw = normalizeSpace(cleanQuery(query));
  if (raw && raw !== base) add(raw, 'raw', ['cross', 'slice', 'memory']);
  const syn = normalizeSpace(base.replace(SYNONYM_RE, (m) => SYNONYM_MAP.get(m) ?? m));
  if (syn !== base) add(syn, 'synonym', ['slice', 'cross', 'memory']);
  return out.slice(0, 2);
}

export class RecallTruth {
  constructor(recall) {
    this.recall = recall;
    this.dayCache = new Map();
    this.vecCache = new Map();
    this.vecQueue = new Map();
    this._warming = null;
    this._vecDiskLoaded = false;
    this._inflight = new Set();
  }

  cfg() {
    const c = this.recall.config ?? {};
    return {
      maxChars: Math.max(200, Number(c.truthMaxChars) || DEFAULTS.maxChars),
      maxMemory: DEFAULTS.maxMemory,
      maxOriginal: DEFAULTS.maxOriginal,
      maxCross: DEFAULTS.maxCross,
      maxSnippetChars: DEFAULTS.maxSnippetChars,
    };
  }

  /* -------- 向量（embeddings.js）-------- */

  embedder() {
    const emb = this.recall?.memory?.embedder;
    if (!emb || !emb.enabled) return null;
    const provider = String(emb.provider || 'none');
    if (provider === 'none') return null;
    return emb;
  }

  /** 当前是不是真语义模型（ollama/openai）在跑；local-hash / 未启用都算 false。 */
  realEmbeddingActive() {
    return useRealEmbedding(this.embedder());
  }

  semThresholds(provider) {
    const local = provider === 'local-hash';
    if (local) return { strong: TRUTH_SEMANTIC_LOCAL_STRONG, weak: TRUTH_SEMANTIC_LOCAL_WEAK, local: true };
    return { strong: TRUTH_SEMANTIC_STRONG, weak: TRUTH_SEMANTIC_WEAK, local: false };
  }

  cachedVector(text, provider, dim) {
    const s = String(text ?? '');
    const key = `${provider}|${dim}|${sha1(s)}`;
    const hit = this.vecCache.get(key);
    if (hit) return hit;
    if (this.vecQueue.size < 512 && !this._inflight.has(key) && !this._warmBlocked?.has(key)) this.vecQueue.set(key, s);
    return null;
  }

  /** 远程向量落盘路径：<dataDir>/truth-vec-cache.json（没有 dataDir 就不落盘）。 */
  vecCachePath() {
    const dir = String(this.recall?.dataDir ?? '').trim();
    return dir ? path.join(dir, 'truth-vec-cache.json') : '';
  }

  /** 首次用到远程向量时把上次落盘的向量读回来：重启后不用把老文本重新 embed 一遍。 */
  loadVecCache() {
    if (this._vecDiskLoaded) return;
    this._vecDiskLoaded = true;
    const file = this.vecCachePath();
    if (!file) return;
    try {
      const raw = JSON.parse(String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, ''));
      const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
      for (const [k, v] of Object.entries(entries)) {
        if (!this.vecCache.has(k) && Array.isArray(v) && v.length > 0) this.vecCache.set(k, v);
      }
      while (this.vecCache.size > TRUTH_VEC_CACHE_MAX) this.vecCache.delete(this.vecCache.keys().next().value);
    } catch {
      /* 没文件/文件坏了就当空缓存 */
    }
  }

  /** 把内存里的向量缓存写回盘（原子写；写失败不影响检索）。 */
  saveVecCache() {
    const file = this.vecCachePath();
    if (!file) return;
    try {
      const entries = {};
      for (const [k, v] of this.vecCache) entries[k] = v;
      const tmp = `${file}.${process.pid}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, entries }), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      try {
        fs.unlinkSync(`${file}.${process.pid}.tmp`);
      } catch {
        /* ignore */
      }
    }
  }

  /** local-hash 的查询向量只算一次：一次检索里同一个 query 会对几十上百条候选重复算。 */
  localVec(text, dim) {
    const key = `${dim}|${text}`;
    if (this._localVec && this._localVec.key === key) return this._localVec.vec;
    const vec = localSemanticEmbed(text, dim);
    this._localVec = { key, vec };
    return vec;
  }

  /** 相似度：配了真 embedding（ollama/openai）走真向量；local-hash 只在没配真模型时兜底。 */
  semanticScore(queryText, recordText) {
    const emb = this.embedder();
    if (!emb) return null;
    const provider = String(emb.provider || 'none');
    if (provider === 'none') return null;
    const dim = Number(emb.dim) || Number(emb.options?.dim) || 256;
    const a = String(queryText ?? '');
    const b = String(recordText ?? '');
    if (!a.trim() || !b.trim()) return null;
    let qv;
    let rv;
    if (!isRealEmbeddingProvider(provider)) {
      // 没配真模型（local-hash）：同步算本地同义词/字面特征向量
      qv = this.localVec(a, dim);
      rv = localSemanticEmbed(b, dim);
    } else {
      // 真模型：只用嵌入模型返回的真向量（来自预热缓存/落盘缓存）；缺向量时返回 null，绝不拿 local-hash 冒充
      this.loadVecCache();
      qv = this.cachedVector(a, provider, dim);
      rv = this.cachedVector(b, provider, dim);
      if (!qv || !rv) return null;
    }
    const score = Number(cosine(qv, rv).toFixed(4));
    if (!Number.isFinite(score)) return null;
    return { score, provider };
  }

  /**
   * 把这一轮排队到的文本批量送去 embed（远程 provider），失败就下次再试。
   * 2026-12-31 修：之前 vecQueue.clear() 会把超出 TRUTH_WARM_BATCH 的待预热文本直接丢掉，
   * 现在只移除这一批真送出去的；失败的那批放回队列，成功后落盘。
   */
  flushWarm(queryText) {
    const emb = this.embedder();
    if (!emb) return;
    const provider = String(emb.provider || 'none');
    if (provider === 'none' || provider === 'local-hash') return;
    const dim = Number(emb.dim) || Number(emb.options?.dim) || 256;
    const texts = new Map();
    const take = (key, s) => {
      if (!s.trim()) return;
      if (this.vecCache.has(key) || this._inflight.has(key) || texts.has(key) || this._warmBlocked?.has(key)) return;
      texts.set(key, s);
    };
    const q = String(queryText ?? '');
    if (q.trim()) take(`${provider}|${dim}|${sha1(q)}`, q);
    const taken = [];
    for (const [key, t] of this.vecQueue) {
      if (texts.size >= TRUTH_WARM_BATCH) break;
      if (this._inflight.has(key) || this.vecCache.has(key) || this._warmBlocked?.has(key)) {
        taken.push(key);
        continue;
      }
      take(key, t);
      if (texts.has(key)) taken.push(key);
      if (texts.size >= TRUTH_WARM_BATCH) break;
    }
    for (const k of taken) this.vecQueue.delete(k);
    if (texts.size === 0) return;
    const keys = [...texts.keys()];
    const values = [...texts.values()];
    for (const k of keys) this._inflight.add(k);
    const prev = this._warming;
    this._warming = (async () => {
      if (prev) {
        try {
          await prev;
        } catch {
          /* ignore */
        }
      }
      let ok = false;
      try {
        const res = await emb.embed(values);
        if (res && res.ok && Array.isArray(res.vectors)) {
          ok = true;
          for (let i = 0; i < keys.length; i += 1) {
            const v = res.vectors[i];
            if (!Array.isArray(v) || v.length === 0) continue;
            this.vecCache.set(keys[i], v);
            if (this.vecCache.size > TRUTH_VEC_CACHE_MAX) this.vecCache.delete(this.vecCache.keys().next().value);
          }
          this.saveVecCache();
        }
      } catch {
        /* 拿不到向量就回退字面覆盖 */
      } finally {
        for (const k of keys) this._inflight.delete(k);
        // 失败的那批放回队列，下次触发时再试（不无限重试：只有被再次遇到或显式 warmTexts 才排上）
        if (!ok) {
          for (let i = 0; i < keys.length; i += 1) {
            if (!this.vecCache.has(keys[i]) && this.vecQueue.size < 512) this.vecQueue.set(keys[i], values[i]);
          }
        }
      }
    })();
  }

  /**
   * 显式预热：把文本排进远程向量队列并立刻发起一批 embed（不等结果；本地/未启用向量时空操作）。
   * 方便调用方在「记忆刚写入 / 新一轮提问刚到」时先 warmTexts，下一轮（或同一轮晚一点）同步 run() 就能命中缓存。
   */
  warmTexts(texts = []) {
    const emb = this.embedder();
    const provider = String(emb?.provider ?? 'none');
    if (!emb || provider === 'none' || provider === 'local-hash') return false;
    const dim = Number(emb.dim) || Number(emb.options?.dim) || 256;
    for (const t of Array.isArray(texts) ? texts : [texts]) {
      const s = String(t ?? '');
      if (!s.trim()) continue;
      const key = `${provider}|${dim}|${sha1(s)}`;
      if (this.vecCache.has(key) || this._inflight.has(key) || this._warmBlocked?.has(key)) continue;
      if (this.vecQueue.size < 512) this.vecQueue.set(key, s);
    }
    this.flushWarm('');
    // 一次拨不完（TRUTH_WARM_BATCH 上限 24）就接着再拨几批，每批都串在 _warming 上
    let guard = 0;
    while (this.vecQueue.size > 0 && guard < 64) {
      const before = this.vecQueue.size;
      this.flushWarm('');
      if (this.vecQueue.size >= before) break;
      guard += 1;
    }
    return true;
  }

  /** await 当前正在跑的预热批次（没有就立刻返回）。 */
  async awaitWarming() {
    const w = this._warming;
    if (!w) return;
    try {
      await w;
    } catch {
      /* 预热失败不影响查证（该文本本轮退回字面） */
    }
  }

  /**
   * 异步版（真 embedding 的主路径）：先把本轮需要的真向量全部算完（查询 + 候选 + 断言值），
   * 再正式跑一次；同步 run() 只是没有 async 调用方时的兜底，不再让“首次见新文本回退字面”成为常态。
   */
  async runAsync(opts = {}) {
    const emb = this.embedder();
    const provider = String(emb?.provider || 'none');
    if (!emb || provider === 'none' || provider === 'local-hash') return this._run(opts, true);
    const raw = String(opts?.query ?? '');
    // 查询文本一到就预热（即使本轮还没进入 collect；与 onInboxClaimed 里的预热互补、去重靠缓存/队列）
    if (detectLookback(raw) || isFactQuestion(raw)) {
      const q0 = truthQuery(raw);
      const texts = [...new Set([q0, raw].map((t) => String(t ?? '')).filter((t) => t.trim()))];
      this.warmTexts(texts);
    }
    await this.awaitWarming();
    // 候选/断言文本只有在 _run 里被发现：反复「发现 → 预热 → await」直到没有新文本要算
    // （失败/拿不到向量的文本记进 blocked，本轮不再反复重试）
    const blocked = new Set();
    this._warmBlocked = blocked;
    try {
      for (let round = 0; round < 16; round += 1) {
        this._run(opts, false);
        const before = new Set(this._inflight);
        if (this.vecQueue.size > 0) this.flushWarm('');
        const sent = new Set([...before, ...this._inflight]);
        if (sent.size === 0 && this.vecQueue.size === 0) break;
        await this.awaitWarming();
        for (const k of sent) blocked.add(k);
      }
    } finally {
      if (this._warmBlocked === blocked) this._warmBlocked = null;
    }
    return this._run(opts, true);
  }

  /* -------- 原文读取 -------- */

  /** 当天原文目录：显式 todayDir 优先；否则沿用 readback 的解析（尊重 readbackToday 开关，测试里默认不读真实目录）。 */
  sliceDir() {
    const recall = this.recall;
    const explicit = String(recall.config?.todayDir ?? '').trim();
    if (explicit) return explicit;
    if (recall.config?.readbackToday === false) return '';
    try {
      return recall.resolveTodayDir?.() || '';
    } catch {
      return '';
    }
  }

  dayBlocked(day) {
    const ts = Date.parse(`${day}T00:00:00+08:00`);
    try {
      const bl = this.recall.session?.blocklist;
      if (bl?.dayBlocked) return bl.dayBlocked(Number.isFinite(ts) ? ts : Date.now());
    } catch {
      /* ignore */
    }
    return false;
  }

  /** 读某天的按天切片（.txt.gz；无 gz 时试 .txt），按 mtime 缓存最近 8 天。 */
  readDayLines(day) {
    if (!day || this.dayBlocked(day)) return [];
    const dir = this.sliceDir();
    if (!dir) return [];
    let file = path.join(dir, `${day}.txt.gz`);
    let isGz = true;
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      file = path.join(dir, `${day}.txt`);
      isGz = false;
      try {
        stat = fs.statSync(file);
      } catch {
        return [];
      }
    }
    const cached = this.dayCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.lines;
    try {
      const buf = fs.readFileSync(file);
      const raw = isGz ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
      const lines = raw
        .split('\n')
        .filter((l) => l && !l.startsWith('#') && !NOISE.some((n) => l.includes(n)) && l.trim());
      this.dayCache.set(file, { mtimeMs: stat.mtimeMs, lines });
      if (this.dayCache.size > 8) this.dayCache.delete(this.dayCache.keys().next().value);
      return lines;
    } catch {
      return [];
    }
  }

  /* -------- 候选分级（字面 + 语义 + 断言比较） -------- */

  classify(text, ctx) {
    const g = gradeMatch(ctx.units, text);
    const sem = this.semanticScore(ctx.q, text);
    const semScore = sem ? sem.score : null;
    const remote = ctx.provider !== 'none' && ctx.provider !== 'local-hash';
    let level = g.level;
    let fromNone = false;
    if (level === 'none') {
      if (!remote) {
        // local-hash（同义词归一 + 单字/二元组哈希）：字面零重合只在「带回溯词 + 相似度过强门槛」时考虑，
        // 且不造 partial——要么所问属性对得上直接算命中，要么当没看见（免得把无关记录说成「相关记录」）。
        if (!ctx.allowSem || semScore == null || semScore < ctx.sem.strong) return null;
        level = 'weak';
        fromNone = true;
      } else {
        // 远程语义向量（ollama/openai）：过了弱门槛就当「相关记录」
        if (semScore == null) {
          // 首轮预热：把断言文本也排进向量队列，下一轮才能做属性级语义比对
          if (ctx.allowSem) {
            const pre = extractAssertions(text, { source: ctx.source || '', date: ctx.date || '', id: ctx.id ?? null });
            assertionCoversAsk(ctx.ask, text, pre, {
              semanticOf: (a, b) => {
                const s = this.semanticScore(a, b);
                return s ? s.score : null;
              },
            });
          }
          return null;
        }
        if (semScore < ctx.sem.weak) return null;
        level = 'weak';
      }
    }
    const assertions = extractAssertions(text, { source: ctx.source || '', date: ctx.date || '', id: ctx.id ?? null });
    const covered = assertionCoversAsk(ctx.ask, text, assertions, {
      semanticOf: remote
        ? (a, b) => {
            const s = this.semanticScore(a, b);
            return s ? s.score : null;
          }
        : null,
    });
    // 按断言比较：所问属性没对上 → 字面再高也只能算相关记录
    if (level === 'strong' && covered === false) level = 'weak';
    // 值型提问（多少钱 / 是多少 / 做什么用）：断言比较没法判断记录里到底有没有这个值，语义相似不能当「对上了」
    const valueAsk = !!(ctx.ask && ctx.ask.mode === 'value');
    if (fromNone) {
      // 零字面重合的语义候选：所问属性对不上就直接不认（不产生 partial）；值型提问也不靠语义从零命中
      if (covered === false || valueAsk) return null;
      if (semScore != null && semScore >= ctx.sem.strong) level = 'strong';
    }
    // 语义补漏：字面弱、但断言对得上、相似度够高 → 升为直接命中（只对带回溯词的问题生效；值型提问除外）
    if (level === 'weak' && ctx.allowSem && !valueAsk && covered !== false && semScore != null && semScore >= ctx.sem.strong) level = 'strong';
    return {
      level,
      matched: g.matched,
      total: g.total,
      coverage: g.coverage,
      semantic: semScore,
      assertions,
      covered,
    };
  }

  /* -------- 三路检索 -------- */

  collectMemory(ownerId, { q, terms, cfg, ctx }, strong, weak, strongOnly) {
    let rows = [];
    try {
      rows = this.recall.memory?.search?.(ownerId, q, { limit: 20 }) ?? [];
    } catch {
      return;
    }
    let n = 0;
    let nw = 0;
    for (const row of rows) {
      if (!row || !row.text) continue;
      const date = fmtTime(row.updatedAt).slice(0, 10);
      const cls = this.classify(row.text, { ...ctx, source: '记忆', date, id: row.id ?? null });
      if (!cls) continue;
      const excerpt = snippetOf(row.text, terms, cfg.maxSnippetChars);
      const cand = {
        source: '记忆',
        id: row.id ?? null,
        date,
        text: excerpt,
        sessionId: null,
        score: row.score ?? null,
        coverage: Number(cls.coverage.toFixed(3)),
        semantic: cls.semantic,
        line: `[记忆] ${date}${row.id ? ` · ${row.id}` : ''} · 「${excerpt}」`,
      };
      if (cls.level === 'strong') {
        if (n < cfg.maxMemory) {
          strong.push({ ...cand, strong: true });
          n += 1;
        }
      } else if (!strongOnly && nw < cfg.maxMemory) {
        weak.push({
          ...cand,
          strong: false,
          line: `${RELATED_PREFIX} 记忆 ${date}${row.id ? ` · ${row.id}` : ''} · 「${excerpt}」`,
        });
        nw += 1;
      }
    }
  }

  collectSlices(rawQuery, { q, terms, cfg, now, ctx }, strong, weak, strongOnly) {
    try {
      const offsets = sliceOffsetsOf(rawQuery, now);
      const seenDays = new Set();
      let sCount = 0;
      let wCount = 0;
      const self = String(rawQuery ?? '').trim().slice(0, 40);
      const scan = (day) => {
        const lines = this.readDayLines(day);
        if (!lines.length) return;
        for (const line of lines) {
          if (self.length >= 4 && line.includes(self)) continue; // 别把本轮自己的提问当原话
          const cls = this.classify(line, { ...ctx, source: '当天原文', date: day, id: null });
          if (!cls) continue;
          const excerpt = snippetOf(line, terms, cfg.maxSnippetChars);
          const cand = {
            source: '当天原文',
            id: null,
            date: day,
            text: excerpt,
            sessionId: null,
            score: null,
            coverage: Number(cls.coverage.toFixed(3)),
            semantic: cls.semantic,
            line: `[当天原文] ${day} · 「${excerpt}」`,
          };
          if (cls.level === 'strong') {
            if (sCount < cfg.maxOriginal) {
              strong.push({ ...cand, strong: true });
              sCount += 1;
            }
          } else if (!strongOnly && wCount < 2) {
            weak.push({ ...cand, strong: false, line: `${RELATED_PREFIX} 当天原文 ${day} · 「${excerpt}」` });
            wCount += 1;
          }
          if (sCount >= cfg.maxOriginal && (strongOnly || wCount >= 2)) break;
        }
      };
      for (const off of offsets) {
        if (strongOnly && strong.length > 0) break;
        const day = dayAt(off, now);
        seenDays.add(day);
        scan(day);
      }
      // 参考「昨天/上周」但那些天没命中 → 再看今天（旧行为兜底）
      const today = todayKey(now);
      if (sCount === 0 && wCount === 0 && !seenDays.has(today) && !(strongOnly && strong.length > 0)) {
        scan(today);
      }
    } catch {
      /* 切片读不到不影响 */
    }
  }

  collectCross(ownerId, sid, { q, terms, cfg, ctx }, strong, weak, strongOnly) {
    try {
      const excludeSession = this.recall.config?.excludeCurrentSession !== false ? sid : null;
      const hits =
        this.recall.retrieval?.search?.(ownerId, q, { limit: 12, excludeSession, ruler: this.recall.ruler, sessionId: sid }) ?? [];
      let n = 0;
      let nw = 0;
      for (const c of hits) {
        if (!c || !c.text) continue;
        const date = c.date || fmtTime(c.ts).slice(0, 10);
        const speaker = c.speaker === 'user' ? '用户' : c.speaker === 'assistant' ? '助手' : '对话';
        const cls = this.classify(c.text, { ...ctx, source: '会话原文', date, id: c.id ?? null });
        if (!cls) continue;
        const excerpt = snippetOf(c.text, terms, cfg.maxSnippetChars);
        const base = `${date} · ${speaker} · 会话 ${sessionShortId(c.sourceSession || c.sessionId)} · 「${excerpt}」`;
        const cand = {
          source: '会话原文',
          id: c.id ?? null,
          date,
          text: excerpt,
          sessionId: c.sourceSession || c.sessionId || null,
          score: Number.isFinite(Number(c.score)) ? Number(Number(c.score).toFixed(4)) : null,
          coverage: Number(cls.coverage.toFixed(3)),
          semantic: cls.semantic,
          line: `[会话原文] ${base}`,
        };
        if (cls.level === 'strong') {
          if (n < cfg.maxCross) {
            strong.push({ ...cand, strong: true });
            n += 1;
          }
        } else if (!strongOnly && nw < cfg.maxCross) {
          weak.push({ ...cand, strong: false, line: `${RELATED_PREFIX} 会话原文 ${base}` });
          nw += 1;
        }
      }
    } catch {
      /* 跨会话检索失败不影响 */
    }
  }

  collect({ ownerId, sid, rawQuery, q, units, terms, cfg, now, order, ask, sem, provider, strongOnly, allowSem }) {
    const strong = [];
    const weak = [];
    const ctx = { q, units, terms, ask, sem, provider, allowSem: !!allowSem };
    for (const src of order) {
      if (strongOnly && strong.length > 0) break;
      if (src === 'memory') this.collectMemory(ownerId, { q, terms, cfg, ctx }, strong, weak, strongOnly);
      else if (src === 'slice') this.collectSlices(rawQuery, { q, terms, cfg, now, ctx }, strong, weak, strongOnly);
      else if (src === 'cross') this.collectCross(ownerId, sid, { q, terms, cfg, ctx }, strong, weak, strongOnly);
    }
    return { strong, weak, order };
  }

  /* -------- 主流程 -------- */

  /**
   * 自动回溯：返回 { text, record } 或 null（没触发 / 隐式回溯但没强命中）。
   * record = { status: 'hit'|'partial'|'miss', cue, day, hits, id, items, rounds, retried, ask }。
   */
  run(opts = {}) {
    return this._run(opts, true);
  }

  _run({ ownerId = 'local', sid = null, query = '', context = '', now = Date.now() } = {}, recordTrace = true) {
    const cue = detectLookback(query);
    if (!cue && !isFactQuestion(query)) return null;
    const cfg = this.cfg();
    const recall = this.recall;

    // 极短追问（「还记得吗」「那个呢」）没有实字：借上一条用户消息补全检索词
    let q = truthQuery(query);
    let units = contentUnits(q);
    if (units.length < 2 && context && String(context).trim()) {
      const merged = truthQuery(`${query}\n${context}`);
      const mergedUnits = contentUnits(merged);
      if (mergedUnits.length > units.length) {
        q = merged;
        units = mergedUnits;
      }
    }
    const ask = queryAsk(query);
    const emb = this.embedder();
    const provider = emb ? String(emb.provider || 'none') : 'none';
    const sem = this.semThresholds(provider);
    const allowSem = !!cue; // 语义补弱命中只对带回溯词的问题开放；隐式问句仍要求字面强命中

    const terms = uniqueTerms(q).slice(0, 16);
    const round1 = this.collect({
      ownerId,
      sid,
      rawQuery: query,
      q,
      units,
      terms,
      cfg,
      now,
      order: ['memory', 'slice', 'cross'],
      ask,
      sem,
      provider,
      strongOnly: false,
      allowSem,
    });
    let strong = round1.strong;
    let weak = round1.weak;
    const rounds = [{ round: 1, query: q, order: round1.order, strong: strong.length, weak: weak.length, kind: 'primary' }];

    // 第一轮完全没命中（miss）→ 换检索词/换来源，最多再两轮；重试轮只认 strong（不降门槛）
    if (strong.length === 0 && weak.length === 0) {
      const variants = retryQueries(query, q);
      for (const v of variants) {
        if (strong.length > 0) break;
        const rq = v.q;
        const ru = contentUnits(rq);
        if (ru.length === 0) continue;
        const r = this.collect({
          ownerId,
          sid,
          rawQuery: query,
          q: rq,
          units: ru,
          terms: uniqueTerms(rq).slice(0, 16),
          cfg,
          now,
          order: v.order,
          ask,
          sem,
          provider,
          strongOnly: true,
          allowSem,
        });
        rounds.push({
          round: rounds.length + 1,
          query: rq,
          order: r.order,
          strong: r.strong.length,
          weak: 0,
          kind: v.kind,
          accepted: r.strong.length > 0,
        });
        if (r.strong.length > 0) {
          strong = r.strong;
          weak = [];
        }
      }
    }

    this.flushWarm(q);

    // 隐式回溯（没有回溯词）：必须强命中才注；没强命中就当没发生（不注不记）
    if (!cue && strong.length === 0) return null;

    const status = strong.length > 0 ? 'hit' : weak.length > 0 ? 'partial' : 'miss';
    let text;
    if (status === 'miss') {
      text = MISS_TEXT;
    } else {
      const cap = cfg.maxChars;
      if (status === 'hit') {
        const header = '【回溯查证 · 记忆真实化】本轮自动查了记忆条目与当天/会话原文（每轮最多一次）';
        const hasWeak = weak.length > 0;
        const footer =
          '规则：引上面旧事必须带日期和原话；这里没有的旧事不许用「可能/应该」补成事实，直接说「我不记得了」或请对方提醒。' +
          (hasWeak ? `标了「相关记录 · 未提到所问细节」的只是沾边的记录，所问的那一项没写到，不许补。` : '');
        const lines = [header];
        let total = header.length + 1 + footer.length + 1;
        const ordered = [...strong, ...weak.slice(0, 2)];
        for (const c of ordered) {
          const avail = cap - total - 1;
          if (avail < 16) break;
          let line = c.line;
          if (line.length > avail - 1) line = truncate(line, avail - 1);
          lines.push(line);
          total += line.length + 1;
          if (line.length < c.line.length) break;
        }
        lines.push(footer);
        text = lines.join('\n');
      } else {
        const lines = [PARTIAL_HEADER];
        let total = PARTIAL_HEADER.length + 1 + PARTIAL_FOOTER.length + 1;
        for (const c of weak.slice(0, 2)) {
          const avail = cap - total - 1;
          if (avail < 16) break;
          let line = c.line;
          if (line.length > avail - 1) line = truncate(line, avail - 1);
          lines.push(line);
          total += line.length + 1;
          if (line.length < c.line.length) break;
        }
        lines.push(PARTIAL_FOOTER);
        text = lines.join('\n');
      }
    }

    const items = [...strong, ...weak].map((c) => ({
      id: c.id,
      date: c.date,
      source: c.source,
      text: c.text,
      sessionId: c.sessionId,
      score: c.score,
      strong: !String(c.line).startsWith(RELATED_PREFIX),
      coverage: c.coverage,
      semantic: c.semantic ?? null,
    }));
    let traceId = null;
    if (recordTrace) {
      try {
        traceId = recall.traces?.record?.({
          ownerId,
          sessionId: sid,
          kind: 'truth',
          query,
          items,
          status,
          allowEmpty: true,
        });
      } catch {
        traceId = null;
      }
    }
    return {
      text,
      record: {
        status,
        cue,
        hits: items.length,
        id: traceId,
        items,
        rounds,
        retried: rounds.length > 1,
        ask: ask ? { key: ask.key, term: ask.term, mode: ask.mode } : null,
      },
    };
  }
}

export function createRecallTruth(recall) {
  return new RecallTruth(recall);
}
