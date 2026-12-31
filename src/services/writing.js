/**
 * 写作服务（鲸鱼工具箱 0.2 写作能力块）：写作提升 = 体检 → 诊断 → 改 → 再审。
 * 只做「结构、存储、规则检查」：
 *  - 写作体检 = 机械层规则（长句/节奏/重复/套话/修饰词密度/对白/段落/同主语/同义/被动/叹号/视角/环境描写），
 *    写 critiques/round-<n>.md + critiques/ledger.json；语义层标记【待评】交主会话，可用 semantic 入参回写；
 *    可选篇幅检查（minChars/maxChars/targetChars）
 *  - 改法示范 = 规则库（删/换/拆/并/改视角/加动作/留潜台词…）+ 给主会话的改写请求
 *  - 迭代记录 = 对比多轮体检（首现轮/复发/上一轮 Top 是否已修/进步曲线），写 critiques/progress.md
 *  - 文风档案（可选）= 文本统计（句长 / 高频词 / 标点 / 对白 / 人称 / 段落）
 *  - 大纲 = 题材 + 字数 → 模板（不写正文）
 *  - 设定集 = bible.md（角色 / 地点 / 时间线 / 关系 / 线索）
 *  - 连续性检查 = 规则可判的名字 / 时间线 / 线索冲突，写 check.log
 *  - 润色 = 按档案（或通用规则）给「引原句 + 理由」的清单，不改写
 * 不内置样文、不内置模型、不调用 LLM；需要模型判断的地方返回 modelRequests 交主会话。
 *
 * 存储：<dataDir>/writing/<项目名>/{style.json, outline.md, bible.md, check.log, critiques/}
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, ensureDir, readJson, safeName } from '../util/fsx.js';

/* ───────────────────────── 基础工具 ───────────────────────── */

function coded(code, message, hint) {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  return error;
}

const argError = (message, hint) => coded('E_INVALID_ARG', message, hint);

function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function charCount(text) {
  return [...String(text ?? '').replace(/\s+/g, '')].length;
}

function countOccurrences(text, term) {
  const t = String(term ?? '');
  if (!t) return 0;
  return String(text ?? '').split(t).length - 1;
}

function normalizeSection(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const map = {
    characters: 'characters', character: 'characters', '角色': 'characters', '人物': 'characters',
    locations: 'locations', location: 'locations', '地点': 'locations', '场景': 'locations',
    timeline: 'timeline', '时间线': 'timeline', '事件': 'timeline',
    relations: 'relations', relation: 'relations', '关系': 'relations', '人物关系': 'relations',
    clues: 'clues', clue: 'clues', '线索': 'clues', '伏笔': 'clues',
  };
  return map[raw.toLowerCase()] ?? map[raw] ?? null;
}

export const SECTION_LABELS = {
  characters: '角色',
  locations: '地点',
  timeline: '时间线',
  relations: '关系',
  clues: '线索',
};
const SECTION_ORDER = ['characters', 'locations', 'timeline', 'relations', 'clues'];

/* ───────────────────────── 文本统计 ───────────────────────── */

const SENTENCE_ENDERS = new Set(['。', '！', '？', '!', '?', '…']);
const SENTENCE_CLOSERS = new Set(['”', '’', '"', '』', '」', "'", '）', ')', '】']);

export function splitSentences(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const out = [];
  let buf = '';
  const flush = () => {
    const s = buf.trim();
    if (s) out.push(s);
    buf = '';
  };
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\n') {
      flush();
      continue;
    }
    buf += ch;
    if (SENTENCE_ENDERS.has(ch)) {
      while (i + 1 < src.length && (SENTENCE_ENDERS.has(src[i + 1]) || SENTENCE_CLOSERS.has(src[i + 1]))) {
        buf += src[++i];
      }
      flush();
    }
  }
  flush();
  return out;
}

function paragraphList(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').split(/\n+/).map((p) => p.trim()).filter(Boolean);
}

function numericStats(numbers) {
  const list = numbers.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!list.length) return { count: 0, mean: 0, median: 0, p90: 0, min: 0, max: 0 };
  const sum = list.reduce((a, b) => a + b, 0);
  const median = list.length % 2
    ? list[Math.floor(list.length / 2)]
    : (list[list.length / 2 - 1] + list[list.length / 2]) / 2;
  const p90 = list[Math.min(list.length - 1, Math.max(0, Math.ceil(list.length * 0.9) - 1))];
  return {
    count: list.length,
    mean: round1(sum / list.length),
    median: round1(median),
    p90: round1(p90),
    min: list[0],
    max: list[list.length - 1],
  };
}

const STOP_CHARS = '的了呢吧啊吗嘛哦呀着过地得';

function wordCountsOf(text) {
  const counts = new Map();
  const add = (word) => {
    if (!word) return;
    counts.set(word, (counts.get(word) || 0) + 1);
  };
  const source = String(text ?? '');
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    const chars = [...run];
    for (let len = 2; len <= 4; len += 1) {
      for (let i = 0; i + len <= chars.length; i += 1) {
        const piece = chars.slice(i, i + len);
        if (piece.every((c) => STOP_CHARS.includes(c))) continue;
        add(piece.join(''));
      }
    }
  }
  for (const m of source.match(/[A-Za-z][A-Za-z'-]{2,}/g) ?? []) add(m.toLowerCase());
  return counts;
}

/** 高频词（无分词器：中文用 2–4 字切分按频次挑，拉丁按单词）。 */
export function topWordsOf(text, limit = 20) {
  const candidates = [];
  for (const [word, count] of wordCountsOf(text)) {
    if (count < 2) continue;
    candidates.push({ word, count, len: [...word].length });
  }
  candidates.sort((a, b) => b.count - a.count || b.len - a.len || a.word.localeCompare(b.word));
  const selected = [];
  for (const c of candidates) {
    if (selected.length >= limit) break;
    if (selected.some((s) => s.word.includes(c.word) || c.word.includes(s.word))) continue;
    selected.push(c);
  }
  return selected.map(({ word, count }) => ({ word, count }));
}

/* 重复词（体检用）：切片边界过滤 + 长切片覆盖 + 白名单，去掉无意义 n-gram。 */
const FUNCTION_CHARS = new Set([...'的了呢吧啊吗嘛哦呀着过地得一二十两半几个只条件张位名句次回点些把被也没就都又还再才很太更最挺这那哪谁啥怎我你他她它们您咱是在不有和与及或而且却之其已将以于对向从到给让等每各某该此所']);

function isNoiseNgram(word) {
  const chars = [...word];
  if (!chars.length) return true;
  if (FUNCTION_CHARS.has(chars[0]) || FUNCTION_CHARS.has(chars[chars.length - 1])) return true;
  return chars.every((c) => STOP_CHARS.includes(c));
}

/**
 * 重复词（纯函数）：改成「局部扎堆」口径——全文频次只做 metric，只有同一段内或连续
 * windowSize 句内出现 ≥minLocal 次才报，避免人名/常用名词因为全文出现多就刷屏。
 *  - 2–4 字切片，首/尾是功能词（的/了/一/个/那/我…）的切片不要（棉袄/枣红棉/袄的 只留最长的）
 *  - 被更长且计数不少于它的切片包住的短切片不再单报
 *  - ignoreWords：专名 / 主题词白名单，精确匹配不报
 *  - 人名/称谓自动识别（对白+说话动词相邻，或内置称谓），自动跳过
 *  - 口头禅/连接词（然后/接着/也没/都没/一个…）单独走「扎堆」通道，不混进内容词 items
 */
const NOISE_WORDS = new Set([
  '什么', '怎么', '这么', '那么', '多么', '为什么', '这样', '那样', '这里', '那里', '起来', '出来', '下来', '上来',
  '过来', '过去', '一个', '一只', '也没', '都没', '之后', '之前', '以后', '以前', '时候', '一会儿', '这会儿', '那会儿',
  '的话', '一样', '一直', '一下', '一点', '一些', '已经', '可以', '没有', '不是', '就是', '还是', '只是', '不过',
]);

// 亲属/称谓：作为人物指代自动跳过（“爷爷”“老人”反复出现是指代，不是口水词）
const COMMON_APPELLATIONS = [
  '爷爷', '奶奶', '爸爸', '妈妈', '父亲', '母亲', '爸妈', '外公', '外婆', '姥爷', '姥姥', '哥哥', '姐姐', '弟弟', '妹妹',
  '叔叔', '阿姨', '伯伯', '婶婶', '舅舅', '姑姑', '姑父', '姨夫', '表哥', '表姐', '堂哥', '堂姐', '老头', '老太太',
  '老爷子', '老人', '老伴', '老婆', '老公', '媳妇', '丈夫', '妻子', '儿子', '女儿', '孙子', '孙女', '孩子',
];

// 通用角色/身份词：不当专名——避免把“司机说/姑娘说”这类动作主语当人名跳过
const GENERIC_ROLES = new Set([
  '司机', '老师', '医生', '护士', '老板', '老板娘', '掌柜', '师傅', '姑娘', '小伙', '小伙子', '少年', '少女', '男人', '女人',
  '老头', '老太太', '老人', '学生', '客人', '服务员', '店员', '警察', '保安', '大爷', '大妈', '大哥', '大姐', '小姐',
  '先生', '女士', '太太', '朋友', '同事', '同学', '孩子', '父亲', '母亲', '爸爸', '妈妈', '爷爷', '奶奶',
]);

// 口头禅/连接词：这些词反复出现是句式问题，单独按「局部扎堆」报，不进内容词 items
const REPEAT_TIC_WORDS = [
  '然后', '接着', '于是', '其实', '真的', '非常', '十分', '特别', '有点', '有些', '稍微', '略微', '几乎', '简直',
  '缓缓', '轻轻', '微微', '默默', '悄悄', '暗暗', '也没', '都没', '一个', '一只', '就是', '还是', '只是', '不过',
  '但是', '可是', '所以', '因为', '那个', '这个', '这样', '那样', '这么', '那么', '什么', '怎么', '起来', '出来',
  '下来', '上来', '过来', '过去', '反正', '大概', '可能', '应该', '就是说',
];
const REPEAT_TIC_SET = new Set(REPEAT_TIC_WORDS);

// 名字里不该出现的字（动作/虚词/身体/代词…）：把「看了一眼」「见自己」「里面」这类误抓挡掉
const NOT_NAME_CHARS = new Set([...'的了着过地得说问答喊叫应看听想来找走站坐抬低回转身点摇哭笑把被让给对向从到和与及或而且却之已将以于里外上下中自己你他她它我咱谁什么怎这那哪很太更最都又还再才就只不没出进起开成去来头眼手脚口脸身心面声气']);

const SPEECH_PREFIX_SRC = '(?:才|又|也|只|都|便|就|忽|低声|轻声|冷冷地|淡淡地|笑着|忙|连忙|赶紧|突然|忽然|顿了顿|停了停|半晌|半天)?';
const SPEECH_VERBS_SRC = '说|问|道|答|喊|叫|嘟囔|嘀咕|哼|应|骂|吼|笑道|叹道|说道|问道|答道|喊道|叫道';

/**
 * 自动识别人名/称谓（启发式，宁少勿滥）：
 *  1) 名字/称谓 + 说话动词（爷爷问 / 陈守仁只答 / 对阿哲说 / 老周问）；
 *  2) 名字…：「 或 ”名字说 这种引号前后结构；
 *  - 通用角色词（司机/姑娘/老板…）不当专名；
 *  - 只在全文出现 ≥2 次的才认，避免把一次性的误抓当人名；
 *  - 返回 = 识别出的专名 + 文中出现的亲属/称谓。
 */
export function detectPersonTerms(text) {
  const raw = String(text ?? '');
  const found = new Set();
  const take = (token) => {
    let t = String(token ?? '').trim();
    if (!t) return;
    while (t.length > 2 && FUNCTION_CHARS.has(t[0])) t = t.slice(1);
    while (t.length > 2 && (FUNCTION_CHARS.has(t[t.length - 1]) || '说问道答喊叫应'.includes(t[t.length - 1]))) t = t.slice(0, -1);
    const len = [...t].length;
    if (len < 2 || len > 4) return;
    if (NOISE_WORDS.has(t)) return;
    if (GENERIC_ROLES.has(t)) return;
    if (isNoiseNgram(t)) return;
    if ([...t].some((c) => NOT_NAME_CHARS.has(c))) return;
    found.add(t);
  };
  // 对阿哲说 / 向老周问 —— 介词后的名字一定是人
  for (const m of raw.matchAll(new RegExp(`(?:对|向|跟|朝|冲)([\\u4e00-\\u9fff]{2,4})${SPEECH_PREFIX_SRC}(?:${SPEECH_VERBS_SRC})`, 'g'))) take(m[1]);
  // ”爷爷问 / ”陈守仁只答 —— 引号后的说话人
  for (const m of raw.matchAll(new RegExp(`[”」』][^。！？\\n]{0,6}([\\u4e00-\\u9fff]{2,4})${SPEECH_PREFIX_SRC}(?:${SPEECH_VERBS_SRC})`, 'g'))) take(m[1]);
  // 老周说：“… / 陈守仁：“… —— 带冒号的说话人（take 会把尾部的“说”修掉）
  for (const m of raw.matchAll(/([\u4e00-\u9fff]{2,4})[：:]\s*[“「『]/g)) take(m[1]);
  // 爷爷说“…”（无冒号）
  for (const m of raw.matchAll(new RegExp(`([\\u4e00-\\u9fff]{2,4})${SPEECH_PREFIX_SRC}(?:${SPEECH_VERBS_SRC})\\s*[“「『]`, 'g'))) take(m[1]);
  const out = [];
  for (const t of found) if (countOccurrences(raw, t) >= 2) out.push(t);
  for (const t of COMMON_APPELLATIONS) if (countOccurrences(raw, t) >= 2) out.push(t);
  return [...new Set(out)].sort((a, b) => [...b].length - [...a].length || a.localeCompare(b));
}

/** 某个词在句序上的分布：全文次数、windowSize 句滑窗最大、同段最大。 */
function clusterStatsOf(sentences, positions, word, windowSize) {
  const occ = sentences.map((s) => countOccurrences(s, word));
  let windowMax = 0;
  let windowStart = 1;
  let windowEnd = 1;
  let sum = 0;
  for (let i = 0; i < occ.length; i += 1) {
    sum += occ[i];
    if (i >= windowSize) sum -= occ[i - windowSize];
    if (sum > windowMax) {
      windowMax = sum;
      windowEnd = i + 1;
      windowStart = Math.max(0, i - windowSize + 1) + 1;
    }
  }
  const byPara = new Map();
  positions.forEach((p, i) => byPara.set(p.paragraph, (byPara.get(p.paragraph) || 0) + occ[i]));
  let paragraphMax = 0;
  let paragraph = 1;
  for (const [no, n] of byPara) {
    if (n > paragraphMax) {
      paragraphMax = n;
      paragraph = no;
    }
  }
  const total = occ.reduce((a, b) => a + b, 0);
  const localCount = Math.max(windowMax, paragraphMax);
  let hitStart = windowStart;
  for (let i = windowStart - 1; i < windowEnd; i += 1) {
    if (occ[i] > 0) {
      hitStart = i + 1;
      break;
    }
  }
  return {
    word, total, windowMax, windowStart, windowEnd, paragraphMax, paragraph, localCount, hitStart,
    // 局部统计落在同段时就以段为准
    localKind: paragraphMax >= windowMax ? 'paragraph' : 'window',
  };
}

/**
 * 重复词体检（局部扎堆）：
 *  - items：内容词，仅当同一段/连续 windowSize 句内 ≥minLocal 次才进 items，按局部次数排序；
 *  - fillerClusters：口头禅/连接词，同样只在局部扎堆时列出；
 *  - globalTop：全文频次榜（只做 metric，不直接报）；
 *  - personTerms：自动识别并跳过的人名/称谓。
 */
export function findRepeatedClusters(text, { ignoreWords = [], minCount = 3, minLocal = 3, windowSize = 5 } = {}) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n');
  const ignore = new Set((Array.isArray(ignoreWords) ? ignoreWords : []).map((w) => String(w ?? '').trim()).filter(Boolean));
  const sentences = splitSentences(raw);
  const positions = locateSentencePositions(raw, sentences);
  const personTerms = detectPersonTerms(raw);
  const counts = wordCountsOf(raw);
  const isPersonWord = (w) => personTerms.some((t) => t === w || t.includes(w) || w.includes(t));
  const clusters = [];
  const tics = [];
  const globalTop = [];
  for (const [word, count] of counts) {
    if (count < minCount) continue;
    if (ignore.has(word) || isPersonWord(word)) continue;
    const len = [...word].length;
    const isLatin = /^[a-z]/.test(word);
    if (len < 2 || (!isLatin && len > 4)) continue;
    if (NOISE_WORDS.has(word)) continue;
    globalTop.push({ word, count });
    if (REPEAT_TIC_SET.has(word)) {
      const c = clusterStatsOf(sentences, positions, word, windowSize);
      if (c.localCount >= minLocal) tics.push(c);
      continue;
    }
    if (isNoiseNgram(word)) continue;
    clusters.push({ word, count, len });
  }
  const kept = clusters.filter((c) => !clusters.some((o) => o.len > c.len && o.word.includes(c.word) && o.count >= c.count));
  const items = [];
  for (const c of kept) {
    const st = clusterStatsOf(sentences, positions, c.word, windowSize);
    if (st.localCount < minLocal) continue;
    items.push({ ...c, ...st });
  }
  items.sort((a, b) => b.localCount - a.localCount || b.total - a.total || b.len - a.len || a.word.localeCompare(b.word));
  tics.sort((a, b) => b.localCount - a.localCount || b.total - a.total || a.word.localeCompare(b.word));
  globalTop.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));
  return { items, fillerClusters: tics, globalTop: globalTop.slice(0, 20), personTerms };
}

/** 兼容旧调用（polish 等）：返回内容词扎堆列表。 */
export function findRepeatedWords(text, opts = {}) {
  return findRepeatedClusters(text, opts).items.map(({ word, count, len, localCount, windowStart, paragraph }) => ({
    word, count, len, localCount, windowStart, paragraph,
  }));
}

const PUNCT_CHARS = [
  '，', '。', '！', '？', '；', '：', '、', '…', '—',
  '“', '”', '「', '」', '『', '』', '（', '）',
  ',', '.', '!', '?', ';', ':', '"', "'", '(', ')', '-',
];

function punctuationStats(text, totalChars, sentenceCount) {
  const counts = {};
  for (const ch of PUNCT_CHARS) counts[ch] = countOccurrences(text, ch);
  const per1000 = {};
  for (const ch of PUNCT_CHARS) per1000[ch] = totalChars ? round1((counts[ch] / totalChars) * 1000) : 0;
  const comma = counts['，'] + counts[','] + counts['、'];
  const exclamation = counts['！'] + counts['!'];
  const question = counts['？'] + counts['?'];
  const ellipsis = counts['…'];
  const dash = counts['—'] + counts['-'];
  return {
    counts,
    per1000,
    commaPerSentence: sentenceCount ? round2(comma / sentenceCount) : 0,
    exclamationPer1000: totalChars ? round1((exclamation / totalChars) * 1000) : 0,
    questionPer1000: totalChars ? round1((question / totalChars) * 1000) : 0,
    ellipsisPer1000: totalChars ? round1((ellipsis / totalChars) * 1000) : 0,
    dashPer1000: totalChars ? round1((dash / totalChars) * 1000) : 0,
    quoteStyle: {
      curly: counts['“'],
      corner: counts['「'],
      double: counts['"'],
    },
  };
}

function dialogueStats(text, totalChars, paragraphs, sentences) {
  const patterns = [/“([^”]*)”/g, /「([^」]*)」/g, /『([^』]*)』/g, /"([^"\n]*)"/g];
  let quotedChars = 0;
  let spans = 0;
  for (const re of patterns) {
    for (const m of String(text).matchAll(re)) {
      quotedChars += charCount(m[1] ?? '');
      spans += 1;
    }
  }
  const hasQuote = (s) => /[“”「」『』"]/.test(s);
  const dialogueParagraphs = paragraphs.filter(hasQuote).length;
  const dialogueSentences = sentences.filter(hasQuote).length;
  return {
    ratio: round2(quotedChars / Math.max(1, totalChars)),
    quotedChars,
    spans,
    paragraphRatio: round2(dialogueParagraphs / Math.max(1, paragraphs.length)),
    sentenceRatio: round2(dialogueSentences / Math.max(1, sentences.length)),
  };
}

const PRONOUN_TABLE = [
  ['我们', 'first'], ['咱们', 'first'], ['你们', 'second'], ['他们', 'third'], ['她们', 'third'], ['它们', 'third'],
  ['本人', 'first'], ['我', 'first'], ['你', 'second'], ['您', 'second'], ['他', 'third'], ['她', 'third'], ['它', 'third'], ['咱', 'first'],
];

const PERSON_LABELS = { first: '第一人称', second: '第二人称', third: '第三人称' };

function personStats(text, totalChars) {
  const counts = {};
  const groups = { first: 0, second: 0, third: 0 };
  let rest = String(text ?? '');
  for (const [word, group] of PRONOUN_TABLE) {
    const re = new RegExp(word, 'g');
    const matches = rest.match(re);
    if (!matches) continue;
    counts[word] = matches.length;
    groups[group] += matches.length;
    rest = rest.replace(re, '·');
  }
  const per1000 = {};
  for (const [word, n] of Object.entries(counts)) per1000[word] = totalChars ? round1((n / totalChars) * 1000) : 0;
  let dominant = null;
  let best = 0;
  for (const group of ['first', 'second', 'third']) {
    if (groups[group] > best) {
      best = groups[group];
      dominant = group;
    }
  }
  return {
    counts,
    groups,
    per1000,
    dominant,
    dominantLabel: dominant ? PERSON_LABELS[dominant] : '无明显人称',
  };
}

function sentenceDistribution(lengths) {
  const dist = { lt10: 0, '10-20': 0, '20-30': 0, '30-50': 0, gte50: 0 };
  for (const n of lengths) {
    if (n < 10) dist.lt10 += 1;
    else if (n < 20) dist['10-20'] += 1;
    else if (n < 30) dist['20-30'] += 1;
    else if (n < 50) dist['30-50'] += 1;
    else dist.gte50 += 1;
  }
  return dist;
}

/** 样文 → 文风档案（纯统计，不调模型）。 */
export function analyzeStyle(text, { sourceKind = 'text', sourcePath = '' } = {}) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  const totalChars = charCount(raw);
  const paragraphs = paragraphList(raw);
  const sentences = splitSentences(raw);
  const sentenceLens = sentences.map((s) => charCount(s));
  const paragraphLens = paragraphs.map((p) => charCount(p));
  const sentence = { ...numericStats(sentenceLens), distribution: sentenceDistribution(sentenceLens) };
  const paragraph = { ...numericStats(paragraphLens), distribution: sentenceDistribution(paragraphLens) };
  if (!sentence.count) return null;
  const rules = [];
  const analysis = {
    version: 1,
    source: { kind: sourceKind, ...(sourcePath ? { path: sourcePath } : {}), chars: totalChars, sentences: sentence.count, paragraphs: paragraph.count },
    sentence,
    words: { top: topWordsOf(raw, 20), note: '无分词器：中文按 2–4 字切片按频次挑选，拉丁按单词' },
    punctuation: punctuationStats(raw, totalChars, sentence.count),
    dialogue: dialogueStats(raw, totalChars, paragraphs, sentences),
    person: personStats(raw, totalChars),
    paragraph,
  };
  rules.push(
    `句长：均值 ${sentence.mean} 字，中位 ${sentence.median}，P90 ${sentence.p90}，最长 ${sentence.max}（样本 ${sentence.count} 句）`,
    `段落：均值 ${paragraph.mean} 字，P90 ${paragraph.p90}，最长 ${paragraph.max}（样本 ${paragraph.count} 段）`,
    `对白：占比 ${(analysis.dialogue.ratio * 100).toFixed(1)}%，含对白段落占 ${(analysis.dialogue.paragraphRatio * 100).toFixed(1)}%`,
    `人称：${analysis.person.dominantLabel}（我 ${analysis.person.groups.first} / 你 ${analysis.person.groups.second} / 他·她·它 ${analysis.person.groups.third}）`,
    `标点：逗号 ${analysis.punctuation.commaPerSentence} 个/句，叹号 ${analysis.punctuation.exclamationPer1000} 个/千字，问号 ${analysis.punctuation.questionPer1000} 个/千字，省略号 ${analysis.punctuation.ellipsisPer1000} 个/千字`,
    `高频词：${analysis.words.top.slice(0, 10).map((w) => `${w.word}(${w.count})`).join('、') || '（样本太短，没有重复词）'}`,
  );
  analysis.summary = rules;
  return analysis;
}

/* ───────────────────────── 大纲模板 ───────────────────────── */

const GENRE_PRESETS = {
  通用: {
    beats: ['开场：日常被打破', '激励事件：主角被迫做出选择', '进入新局：目标明确、阻力出现', '中点转折：局势反转、代价升级', '低谷：计划失败、失去依靠', '高潮：正面对决、核心抉择', '收束：结果落地、余波', '结尾：留下回味'],
    focus: ['主角想要什么', '最大的阻碍', '失败的代价'],
  },
  悬疑: {
    beats: ['异常/案件呈现', '主角介入调查', '第一条线索与第一个误导', '嫌疑人/前史浮出水面', '中点反转：线索指向身边人', '第二次代价升级', '真相逼近：关键证据', '揭晓：动机与手法', '收束：公道与余味'],
    focus: ['谜面是什么', '读者能拿到的线索（公平性）', '真凶/真相的动机'],
  },
  言情: {
    beats: ['初遇与错位', '被迫靠近：共同目标', '心动信号与自我否认', '误会/阻力：外部或内心', '中点：关系升温与坦白', '危机：旧伤或第三方', '追回/抉择：放下心防', '确认关系', '结尾：日常里的甜'],
    focus: ['两人各自缺什么', '为什么非对方不可', '冲突不是硬凑的误会'],
  },
  科幻: {
    beats: ['设定落地：一个不可逆的新变量', '主角卷入', '第一次使用/误用规则', '代价显现', '中点：世界规则被推翻', '绝境：技术或人性的难题', '高潮：用规则解决规则', '收束：新常态', '结尾：留一个余味'],
    focus: ['核心设定一句话说清', '规则限制与代价', '技术怎样改变人的选择'],
  },
  奇幻: {
    beats: ['日常世界与召唤', '拒绝召唤', '跨越门槛', '试炼与伙伴', '中点：真相/力量代价', '强敌逼近', '至暗时刻', '高潮：最终试炼', '带着变化回归'],
    focus: ['力量体系与代价', '世界规则', '主角的旧身份与新身份'],
  },
  武侠: {
    beats: ['江湖恩怨初现', '主角入局', '拜师/得秘籍/结义', '初试锋芒', '中点：师门或身世真相', '背叛与失去', '绝境悟道', '决战', '收束：江湖去处'],
    focus: ['武学规矩', '恩义两难', '谁欠谁'],
  },
  现实: {
    beats: ['生活切片：现状与隐痛', '打破平衡的事件', '尝试解决', '关系变化', '中点：真相/立场翻转', '代价与低谷', '主动选择', '结果', '余味：生活继续'],
    focus: ['时代/环境细节', '人物的困境是否真实', '不回避代价'],
  },
  恐怖: {
    beats: ['不安的日常', '异象出现', '确认规则/禁忌', '第一次生还', '中点：规则被破', '孤立无援', '逼近真相', '高潮：直面', '结尾：余悸'],
    focus: ['恐惧来源（可解释/不可解释）', '规则与未知', '读者的代入点'],
  },
  历史: {
    beats: ['时代切片与位置', '事件牵动主角', '入局', '第一次得失', '中点：立场翻转', '危局', '抉择', '高潮', '余波与评说'],
    focus: ['年代与制度细节', '虚构人物不抢历史结论', '语言分寸'],
  },
};

function resolveGenre(genre) {
  const raw = String(genre ?? '').trim();
  if (!raw) return { key: '通用', label: '通用', preset: GENRE_PRESETS['通用'] };
  const key = Object.keys(GENRE_PRESETS).find((k) => raw.includes(k) || k.includes(raw));
  if (key) return { key, label: key, preset: GENRE_PRESETS[key] };
  return { key: '通用', label: raw, preset: GENRE_PRESETS['通用'] };
}

/** 题材 + 字数 → 大纲模板（只是结构与占位，不写正文）。 */
export function buildOutlineTemplate({ project, genre, wordCount = 8000, chapterWords = 3000, title = '' }) {
  const g = resolveGenre(genre);
  const total = Math.max(100, Math.min(2_000_000, Math.round(Number(wordCount) || 8000)));
  const perChapter = Math.max(300, Math.min(20_000, Math.round(Number(chapterWords) || 3000)));
  const chapterCount = Math.max(1, Math.min(200, Math.ceil(total / perChapter)));
  const beats = g.preset.beats;
  const lines = [];
  lines.push(`# 大纲 · ${title || project}`, '');
  lines.push(`> 题材：${g.label} ｜ 目标字数：${total} ｜ 章节数：${chapterCount}（按每章约 ${perChapter} 字估算）`);
  lines.push('> 由 whale_write_outline 生成的模板：只有结构，没有正文。', '');
  lines.push('## 一句话梗概', '【用一句话写清：谁、想要什么、被什么挡住】', '');
  lines.push('## 题材要点', ...g.preset.focus.map((f) => `- ${f}：【待填】`), '');
  lines.push('## 主要人物（详见 bible.md）', '- 【主角】：目标 / 弱点 / 变化', '- 【对手或阻力】：动机 / 手段', '- 【关键配角】：作用', '');
  lines.push('## 结构三幕', '### 第一幕 · 建置（约前 25%）', '- 开场状态：', '- 触发事件：', '- 主角的选择：', '');
  lines.push('### 第二幕 · 对抗（约 25%–75%）', '- 目标升级：', '- 中点转折：', '- 至暗时刻：', '');
  lines.push('### 第三幕 · 解决（约 75%–100%）', '- 高潮对决：', '- 核心抉择：', '- 结局与余味：', '');
  lines.push('## 章节大纲', '');
  for (let i = 1; i <= chapterCount; i += 1) {
    const ratio = (i - 1) / chapterCount;
    const act = ratio < 0.25 ? '第一幕' : ratio < 0.75 ? '第二幕' : '第三幕';
    const beat = beats[Math.min(beats.length - 1, Math.floor((i - 1) / chapterCount * beats.length))];
    lines.push(`### 第 ${i} 章 · 【章名待定】（${act} ｜ 节拍：${beat}）`);
    lines.push('- 本章目标：', '- 核心冲突：', '- 情节推进：', '- 人物变化：', '- 结尾钩子：', '- 伏笔/回收：', '');
  }
  lines.push('## 连续性清单', '- 人物与地点：对照 bible.md', '- 时间线：按顺序列出每章发生的时间', '- 线索：埋设章节 / 回收章节（写进 bible.md 的「线索」）', '');
  return { markdown: lines.join('\n'), genre: g.key, genreLabel: g.label, wordCount: total, chapterWords: perChapter, chapterCount };
}

/* ───────────────────────── 设定集（bible.md） ───────────────────────── */

function emptyBible(project) {
  const sections = {};
  for (const key of SECTION_ORDER) sections[key] = [];
  return { project, updatedAt: '', sections };
}

function normalizeFieldValue(value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map((v) => String(v)).join('、');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function normalizeFields(fields, content) {
  const out = {};
  if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
    for (const [k, v] of Object.entries(fields)) {
      const key = String(k).trim();
      if (!key) continue;
      const value = normalizeFieldValue(v).trim();
      if (!value) continue;
      out[key] = value;
    }
  }
  if (typeof content === 'string' && content.trim()) out['说明'] = content.trim();
  return out;
}

function parseBible(markdown, project) {
  const bible = emptyBible(project);
  let section = null;
  let entry = null;
  for (const line of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      const key = normalizeSection(h2[1]);
      section = key || null;
      entry = null;
      continue;
    }
    const h3 = line.match(/^###\s+(.+?)\s*$/);
    if (h3) {
      if (section) {
        entry = { name: h3[1].trim(), fields: {} };
        bible.sections[section].push(entry);
      }
      continue;
    }
    if (!section || !entry) continue;
    const bullet = line.match(/^\s*-\s*(.+?)\s*$/);
    if (!bullet) continue;
    const body = bullet[1];
    const idx = body.search(/[：:]/);
    if (idx > 0) {
      entry.fields[body.slice(0, idx).trim()] = body.slice(idx + 1).trim();
    } else {
      entry.fields['说明'] = entry.fields['说明'] ? `${entry.fields['说明']}；${body}` : body;
    }
  }
  return bible;
}

function serializeBible(bible) {
  const lines = [];
  lines.push(`# 设定集 · ${bible.project}`, '');
  lines.push(`> 更新时间：${bible.updatedAt || '（未记录）'}`);
  lines.push('> 结构：## 分区 ｜ ### 条目 ｜ - 字段：值（由 whale_write_bible 维护）', '');
  for (const key of SECTION_ORDER) {
    lines.push(`## ${SECTION_LABELS[key]}`, '');
    for (const entry of bible.sections[key] ?? []) {
      lines.push(`### ${entry.name}`);
      for (const [k, v] of Object.entries(entry.fields ?? {})) lines.push(`- ${k}：${v}`);
      lines.push('');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function readBibleFile(file, project) {
  try {
    return parseBible(fs.readFileSync(file, 'utf8'), project);
  } catch {
    return null;
  }
}

function bibleCounts(bible) {
  const counts = {};
  for (const key of SECTION_ORDER) counts[key] = bible.sections[key]?.length ?? 0;
  return counts;
}

function briefBible(bible) {
  if (!bible) return null;
  const out = {};
  for (const key of SECTION_ORDER) {
    out[key] = (bible.sections[key] ?? []).map((entry) => {
      const fields = {};
      for (const [k, v] of Object.entries(entry.fields ?? {})) {
        fields[k] = String(v).slice(0, 80);
      }
      return { name: entry.name, fields };
    });
  }
  return out;
}

/* ───────────────────────── 正文输入 ───────────────────────── */

/** text 优先；文件路径同时接受 path 与 filePath（同义）。 */
function resolveText({ text, path: pathInput, filePath }) {
  if (typeof text === 'string' && text.trim()) return { text, source: 'text', path: '' };
  const filePathText = typeof pathInput === 'string' && pathInput.trim()
    ? pathInput
    : (typeof filePath === 'string' ? filePath : '');
  if (filePathText.trim()) {
    const file = filePathText.trim();
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      throw coded('E_NOT_FOUND', `输入文件不存在：${file}`);
    }
    if (!stat.isFile()) throw argError(`不是文件：${file}`);
    if (stat.size > 4 * 1024 * 1024) throw argError('文件超过 4MB，请先截取一段');
    return { text: fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), source: 'file', path: file };
  }
  throw argError('需要提供 text（正文）或 path（文件路径）之一（filePath 与 path 同义）');
}

function normalizeProject(project) {
  const raw = String(project ?? '').trim();
  if (!raw) throw argError('缺少项目名 project');
  const name = safeName(raw, '');
  if (!name) throw argError('项目名不合法');
  return name;
}

/* ───────────────────────── 连续性 / 润色辅助 ───────────────────────── */

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

export function parseChineseNumber(raw) {
  const s = String(raw ?? '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0;
  let current = 0;
  for (const ch of s) {
    if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else if (CN_DIGITS[ch] !== undefined) {
      current = CN_DIGITS[ch];
    }
  }
  return total + current;
}

function chapterNumber(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  const m = s.match(/第?\s*([0-9零〇一二两三四五六七八九十百]+)\s*[章回节]/);
  if (!m) return /^\d+$/.test(s) ? Number(s) : null;
  return parseChineseNumber(m[1]);
}

function dayNumber(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  const m = s.match(/第\s*([0-9零〇一二两三四五六七八九十百]+)\s*[天日]/) || s.match(/(?:Day|D)\s*(\d+)/i);
  if (!m) return null;
  return parseChineseNumber(m[1]);
}

function aliasesOf(entry) {
  const raw = entry.fields?.['别名'] || entry.fields?.['alias'] || '';
  if (!raw) return [];
  return String(raw).split(/[、，,\/;；]/).map((s) => s.trim()).filter(Boolean);
}

/* ───────────────────────── 写作体检（critique） ───────────────────────── */

export const CRITIQUE_DIMENSIONS = [
  { key: 'long_sentence', label: '长句' },
  { key: 'sentence_rhythm', label: '句长节奏' },
  { key: 'repeat_word', label: '重复词' },
  { key: 'repeat_char', label: '重复字' },
  { key: 'cliche', label: '套话/口水词' },
  { key: 'modifier_density', label: '形容词/副词密度' },
  { key: 'dialogue_ratio', label: '对白占比' },
  { key: 'long_paragraph', label: '段落长度' },
  { key: 'same_subject_run', label: '连续同主语' },
  { key: 'synonym_repeat', label: '同义重复' },
  { key: 'passive', label: '被动句' },
  { key: 'exclamation_run', label: '感叹号连用' },
  { key: 'pov_mixed', label: '视角标记' },
  { key: 'environment', label: '环境描写' },
  { key: 'ai_flavor', label: 'AI 味 / 金句腔' },
];

export const SEMANTIC_DIMENSIONS = [
  { key: 'motivation', label: '人物动机', question: '每个人物这一步为什么这么做？动机是否在前文有铺垫、是否只靠旁白解释？' },
  { key: 'scene', label: '场景', question: '每场戏有没有目标、障碍、转折？删掉这场戏会少什么？' },
  { key: 'structure', label: '结构', question: '开头有没有钩子？冲突是否在推进？结尾有没有收束或悬念？' },
  { key: 'logic', label: '逻辑硬伤', question: '时间、地点、人物位置、已知信息有没有前后矛盾？' },
];

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* 体检与 polish 共用的长句阈值（统一 45 字；polish 有档案时从档案派生）。 */
export const LONG_SENTENCE_THRESHOLD = 45;

function positiveNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** 篇幅检查：minChars / maxChars 硬边界；targetChars 按 ±10% 区间；都不传 → status 'unchecked'。 */
export function buildLengthInfo(chars, { minChars, maxChars, targetChars } = {}) {
  const min = positiveNumber(minChars);
  const max = positiveNumber(maxChars);
  const target = positiveNumber(targetChars);
  const n = Number(chars) || 0;
  if (min === null && max === null && target === null) return { chars: n, status: 'unchecked' };
  let lower = min;
  let upper = max;
  if (target !== null) {
    if (lower === null) lower = Math.floor(target * 0.9);
    if (upper === null) upper = Math.ceil(target * 1.1);
  }
  const status = lower !== null && n < lower ? 'under' : upper !== null && n > upper ? 'over' : 'ok';
  return {
    chars: n,
    ...(target !== null ? { target } : {}),
    ...(min !== null ? { min } : {}),
    ...(max !== null ? { max } : {}),
    lower,
    upper,
    ok: status === 'ok',
    status,
  };
}

/* 语义层补评（主会话四项：通过 / 问题+建议）→ 统一结构，供 ledger / round-n.md 回写。 */
const SEMANTIC_DIM_MAP = (() => {
  const map = new Map();
  for (const d of SEMANTIC_DIMENSIONS) {
    map.set(d.key, d.key);
    map.set(d.label, d.key);
  }
  map.set('动机', 'motivation');
  map.set('逻辑', 'logic');
  map.set('硬伤', 'logic');
  return map;
})();

function toDimensionKey(raw) {
  const dim = String(raw ?? '').trim();
  if (!dim) return null;
  return SEMANTIC_DIM_MAP.get(dim) ?? SEMANTIC_DIM_MAP.get(dim.toLowerCase()) ?? null;
}

function normalizeSemanticEntry(raw) {
  if (typeof raw === 'string') {
    const text = raw.trim();
    let verdict = text || '已评';
    if (/通过|pass|ok/i.test(text) && !/问题/.test(text)) verdict = '通过';
    else if (/问题|fail|issue/i.test(text)) verdict = '问题';
    return { verdict, note: text };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const statusText = String(raw.status ?? raw.verdict ?? raw.result ?? '').trim();
    const note = String(raw.note ?? raw.comment ?? raw.summary ?? '').trim();
    const issue = String(raw.issue ?? raw.problem ?? raw.reason ?? '').trim();
    const suggestion = String(raw.suggestion ?? raw.advice ?? '').trim();
    let verdict = statusText;
    if (/通过|pass|ok/i.test(statusText)) verdict = '通过';
    else if (/问题|fail|issue/i.test(statusText)) verdict = '问题';
    else if (!verdict) verdict = issue || suggestion ? '问题' : '已评';
    return { verdict, note, issue, suggestion };
  }
  return null;
}

export function normalizeSemantic(input) {
  if (input === undefined || input === null) return null;
  const out = new Map();
  const put = (dimRaw, value) => {
    const key = toDimensionKey(dimRaw);
    if (!key) {
      throw argError(`不认识的语义维度：${dimRaw}`, '可用：motivation(人物动机) / scene(场景) / structure(结构) / logic(逻辑硬伤)');
    }
    const entry = normalizeSemanticEntry(value);
    if (!entry) throw argError(`语义维度「${dimRaw}」的补评必须是字符串或对象（通过 / 问题+建议）`);
    out.set(key, entry);
  };
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw argError('semantic 数组的每一项必须是对象（dimension + status）');
      put(item.dimension ?? item.key ?? item.dim, item);
    }
  } else if (typeof input === 'object') {
    const ENTRY_FIELDS = new Set(['dimension', 'key', 'status', 'verdict', 'result', 'note', 'comment', 'summary', 'issue', 'problem', 'reason', 'suggestion', 'advice']);
    const singleDim = typeof input.dimension === 'string'
      ? input.dimension
      : (typeof input.key === 'string' && toDimensionKey(input.key) && Object.keys(input).every((k) => ENTRY_FIELDS.has(k)) ? input.key : null);
    if (singleDim) {
      put(singleDim, input);
    } else {
      for (const [k, v] of Object.entries(input)) {
        if (ENTRY_FIELDS.has(k)) continue;
        put(k, v);
      }
    }
  } else {
    throw argError('semantic 必须是对象或数组（四项语义补评：通过 / 问题+建议）');
  }
  return out.size ? out : null;
}

/* 环境描写词表（机械层启发式：时间/天气/场所/物象 + 人物动作/心理/感官锚点）。 */
const ENV_MARKERS = [
  '清晨', '黎明', '早晨', '上午', '中午', '下午', '黄昏', '傍晚', '夜里', '夜晚', '深夜', '半夜', '凌晨',
  '暮色', '夜色', '天光', '天亮', '天黑', '天空', '天上', '天色', '夕阳', '落日', '晚霞', '朝阳', '月光', '星光', '月色',
  '雨', '雪', '风', '雾', '霜', '露水', '雷声', '云层', '乌云', '云彩', '阳光', '日光', '灯光', '霓虹', '寒气', '热气',
  '潮气', '积水', '水洼', '水汽', '烟尘', '炊烟', '烟雾', '雨里', '雪里', '雾里', '风里', '声控灯',
  '街道', '街上', '街头', '街角', '大街', '马路', '小路', '路口', '路灯', '巷子', '巷口', '胡同', '桥', '河', '湖', '海',
  '码头', '站台', '车站', '广场', '院子', '走廊', '楼梯', '台阶', '门口', '门前', '窗外', '窗边', '窗台', '屋顶', '屋檐',
  '墙上', '墙根', '地面', '路面', '水面', '河面', '湖面', '海边', '路边', '楼道', '车厢', '车里', '车窗',
  '招牌', '霓虹灯', '树枝', '树叶', '树影', '树下', '老树', '草丛', '草地', '青草', '花瓣', '花朵', '瓦片', '铁皮',
  '石板', '玻璃', '窗户', '门框', '栏杆', '砖缝', '锈迹', '青苔', '尘土', '影子', '倒影', '汽笛', '钟声', '鸟叫',
  '虫鸣', '雨声', '车声', '人声', '摊子', '烧烤摊', '早点摊',
];
const ENV_MARKERS_SORTED = [...new Set(ENV_MARKERS)].sort((a, b) => [...b].length - [...a].length);

const HUMAN_ANCHORS = [
  '我们', '你们', '他们', '她们', '咱们', '我', '你', '您', '他', '她',
  // 称谓/人物指代（带对白或动作的都是人物，不是纯背景）
  '爷爷', '奶奶', '爸爸', '妈妈', '父亲', '母亲', '老人', '老头', '老太太', '老爷子', '姑娘', '小伙', '小伙子',
  '孩子', '少年', '少女', '男人', '女人', '先生', '女士', '太太', '师傅', '老板', '老板娘', '掌柜', '医生', '护士',
  '老师', '学生', '朋友', '客人', '叔叔', '阿姨', '伯伯', '婶',
  '抬头', '低头', '回头', '转身', '侧身', '起身', '弯腰', '伸手', '抬手', '摆手', '招手', '点头', '摇头', '皱眉',
  '下巴', '点了点', '指了指', '侧头', '转头', '抬眼', '眯眼', '睁眼', '闭眼', '看向', '望向', '瞥', '瞪', '凑近',
  '后退', '退后', '上前', '走到', '走近', '站在', '坐在', '蹲在', '靠在', '躺在', '扶着', '拎起', '抱起',
  '笑', '哭', '望', '盯', '看', '听', '闻', '摸', '踩', '踏', '推', '拉', '拿', '握', '攥', '拎', '提', '抱', '背',
  '穿', '脱', '戴', '递', '接', '躲', '追', '赶', '等', '停', '找', '想', '怕', '挪', '扭', '跨', '爬', '跳',
  '觉得', '感到', '知道', '记得', '明白', '希望', '后悔', '心里', '眼眶', '喉咙', '手指', '指尖', '手心', '肩膀',
  '后背', '脚步', '呼吸', '心跳', '眼睛', '眼神', '嘴角', '脸上', '额头', '鼻子',
  '身子', '身体', '胸口', '胳膊', '手臂', '手腕', '手掌', '指头', '膝盖', '耳朵', '头发', '眉头', '眼皮', '嘴唇',
  '脖子', '喉咙', '肩', '腰', '腿', '脚',
  '走', '跑', '站', '坐', '蹲', '靠', '躺', '睡', '醒', '喊', '叫', '问', '答', '说', '道', '应',
  '嘟囔', '嘀咕', '哼', '叹', '骂', '吼', '开口', '接话', '没接', '没说话', '不说话', '说道', '问道', '答道', '喊道', '叫道',
];

const ENV_CONCRETE = [
  '路灯', '招牌', '霓虹', '树枝', '树叶', '树影', '老树', '草丛', '草地', '花瓣', '瓦片', '铁皮', '石板', '玻璃', '窗框',
  '门框', '栏杆', '砖缝', '锈迹', '青苔', '尘土', '影子', '倒影', '水洼', '积水', '雨滴', '雨点', '雪片', '雪花', '落叶',
  '炊烟', '汽笛', '钟声', '鸟叫', '虫鸣', '雨声', '车声', '人声', '台阶', '屋檐', '窗台', '炉子', '保温杯', '工牌', '扫码器',
];

const ENV_SENSE = ['声', '响', '气味', '味道', '湿', '潮', '粗糙', '光滑', '硬', '软', '刺', '扎', '冰', '烫', '干燥', '甜', '苦', '咸', '辣', '香', '臭', '腥', '反光', '光斑', '温度'];

const ENV_VAGUE_PHRASES = [
  '天很黑', '天黑了', '天已经黑了', '天很暗', '天色暗', '天色很暗', '夜色很深', '夜深了', '夜很深', '一片漆黑', '漆黑一片',
  '风很大', '风好大', '风刮得很大', '雨很大', '雨下得很大', '雪很大', '雪下得很大',
  '天气很好', '天气不错', '天气很冷', '天气很热', '空气很冷', '空气很好', '空气清新', '阳光明媚', '阳光很好', '阳光灿烂',
  '风和日丽', '秋高气爽', '月明星稀', '夜色迷人', '景色很美', '风景很美', '景色宜人',
  '很安静', '十分安静', '安静极了', '静悄悄', '很冷', '很热', '很美',
];

const INNER_VERBS = ['觉得', '知道', '明白', '记得', '意识到', '以为', '希望', '害怕', '担心', '后悔', '心想', '心里想', '暗自', '认定', '察觉', '猜到', '盘算', '琢磨'];

const FILLER_WORDS = ['仿佛', '似乎', '不禁', '不由得', '竟然', '居然', '突然', '忽然', '顿时', '瞬间', '其实', '真的', '非常', '十分', '特别', '有点', '有些', '稍微', '略微', '几乎', '简直', '缓缓', '轻轻', '微微', '默默', '悄悄', '暗暗', '然后', '接着', '于是'];

const CLICHE_PHRASES = ['总而言之', '总的来说', '不得不说', '毫无疑问', '显而易见', '众所周知', '值得一提的是', '与此同时', '可想而知', '不言而喻', '不由自主', '情不自禁', '一如既往', '独一无二', '前所未有', '琳琅满目', '五颜六色', '心花怒放', '津津有味', '依依不舍', '恍然大悟', '目瞪口呆', '毛骨悚然', '兴高采烈', '无精打采', '垂头丧气', '面红耳赤', '泪流满面', '热泪盈眶', '气喘吁吁', '小心翼翼', '一丝不苟', '聚精会神', '全神贯注', '若有所思', '意味深长', '语重心长', '苦口婆心', '莫名其妙', '无可奈何', '不知所措', '迫不及待', '毫不犹豫', '不约而同', '想方设法', '千方百计', '绞尽脑汁', '灵机一动', '茅塞顿开', '井然有序', '络绎不绝', '人山人海', '张灯结彩', '喜气洋洋', '风和日丽', '阳光明媚', '秋高气爽', '春意盎然', '万籁俱寂', '鸦雀无声', '嘴角微微上扬', '嘴角勾起一抹', '眼中闪过一丝', '心里一紧', '心里咯噔一下', '缓缓开口', '淡淡地说', '轻声道', '沉声道', '冷冷地说', '冷冷道', '点了点头', '摇了摇头', '叹了口气', '皱了皱眉', '耸了耸肩', '摊了摊手', '翻了个白眼', '苦笑一声', '微微一笑', '嘴角上扬', '时间仿佛静止', '空气仿佛凝固', '死一般的寂静', '如同一道闪电', '像一把利刃'];

const TERM_INDEX = (() => {
  const byTerm = new Map();
  for (const term of FILLER_WORDS) byTerm.set(term, '口水词');
  for (const term of CLICHE_PHRASES) byTerm.set(term, '套话');
  const terms = [...byTerm.keys()].sort((a, b) => [...b].length - [...a].length);
  return { byTerm, re: new RegExp(terms.map(escapeRegExp).join('|'), 'g') };
})();

/**
 * 词表子串误伤防护：像「十分」落在「四十分钟/二十分钟/十分之一」里不是副词；
 * 「于是」落在「由于是」里、「真的」落在「认真的」里、「瞬间」落在「一瞬间」里、
 * 「轻声道」落在「轻声道歉」里都不是口水词/套话。命中 index 处的 term 时返回 true 表示跳过。
 */
function isFalseTermMatch(text, index, term) {
  const s = String(text ?? '');
  const prev = index > 0 ? s[index - 1] : '';
  const next = s.slice(index + term.length);
  switch (term) {
    case '十分': // 十分=非常；排除 十分+钟/分之/里/左右、以及 数词+十分（四十分钟）
      return /^[钟之里]/.test(next) || /^(?:左右|上下|以内|之内|以后|之后)/.test(next) ||
        /[一二三四五六七八九十百千万亿两几半零]/.test(prev);
    case '于是': // 由于是 / 因于是
      return /[由因]/.test(prev);
    case '真的': // 认真的 / 天真的 / 当真的 / 较真(的)…
      return /[认天当较单纯简率直果]/.test(prev);
    case '瞬间': // 一瞬间
      return prev === '一';
    case '轻声道':
    case '沉声道': // 轻声道歉 / 沉声道歉
      return /^歉/.test(next);
    default:
      return false;
  }
}

const MODIFIER_ADVERBS = ['非常', '十分', '特别', '极其', '格外', '分外', '相当', '有点', '有些', '略微', '稍微', '微微', '缓缓', '轻轻', '静静', '默默', '暗暗', '悄悄', '偷偷', '猛烈', '剧烈', '狠狠', '死死', '紧紧', '急忙', '连忙', '赶紧', '匆匆', '慢慢', '渐渐', '越发', '愈发', '尤其', '简直', '几乎', '不禁', '不由得'];

const ADVERB_INDEX = (() => {
  const terms = [...MODIFIER_ADVERBS].sort((a, b) => [...b].length - [...a].length);
  return { re: new RegExp(terms.map(escapeRegExp).join('|'), 'g') };
})();

const SYNONYM_GROUPS = [
  { name: '突然', words: ['突然', '忽然', '猛地', '骤然', '陡然'] },
  { name: '立刻', words: ['立刻', '马上', '立即', '顿时'] },
  { name: '美丽', words: ['美丽', '漂亮', '好看', '秀丽'] },
  { name: '高兴', words: ['高兴', '开心', '快乐', '愉快', '欢喜'] },
  { name: '生气', words: ['生气', '愤怒', '恼怒', '恼火'] },
  { name: '害怕', words: ['害怕', '恐惧', '惊恐', '畏惧'] },
  { name: '安静', words: ['安静', '寂静', '宁静', '静谧'] },
  { name: '悲伤', words: ['悲伤', '难过', '伤心', '忧伤'] },
  { name: '仿佛', words: ['仿佛', '好像', '似乎'] },
  { name: '非常', words: ['非常', '十分', '特别', '极其'] },
  { name: '缓慢', words: ['缓缓', '慢慢', '徐徐'] },
];

const SUBJECT_PRONOUNS = ['他们', '她们', '我们', '你们', '他', '她', '我', '你', '它'];
const NON_SUBJECT_STARTS = new Set(['然后', '接着', '于是', '但是', '可是', '不过', '所以', '因为', '只是', '这时', '此时', '此刻', '那天', '后来', '最后', '终于', '果然', '忽然', '突然', '竟然', '当然', '虽然', '如果', '要是', '等到', '直到', '原来', '其实', '幸好', '偏偏', '天亮', '听到', '看见', '想到', '窗内', '窗外', '屋里', '门外', '街上']);

const REPEAT_CHAR_RE = /([的了是在我他她你就也又很不和把被着过地得])\1/;

function locateSentencePositions(raw, sentences) {
  let cursor = 0;
  return sentences.map((s, index) => {
    let idx = raw.indexOf(s, cursor);
    if (idx < 0) idx = raw.indexOf(s);
    if (idx >= 0) cursor = idx + s.length;
    const before = idx >= 0 ? raw.slice(0, idx) : '';
    return {
      sentence: index + 1,
      paragraph: before.split(/\n+/).filter((p) => p.trim()).length + 1,
      char: (idx >= 0 ? idx : 0) + 1,
    };
  });
}

function subjectKeyOf(sentence) {
  const t = String(sentence ?? '').replace(/^[“"「『（(\s]+/, '');
  for (const p of SUBJECT_PRONOUNS) if (t.startsWith(p)) return p;
  const m = t.match(/^[\u4e00-\u9fff]{2,3}/);
  if (!m) return null;
  const two = [...m[0]].slice(0, 2).join('');
  if (NON_SUBJECT_STARTS.has(two)) return null;
  return two;
}

function stripDialogue(s) {
  return String(s).replace(/“[^”]*”/g, '').replace(/「[^」]*」/g, '').replace(/『[^』]*』/g, '').replace(/"[^"\n]*"/g, '');
}

/**
 * 一句是不是环境描写：
 *  - 句子里有引号对白 → 整句算对白，不算纯环境（哪怕只有一句「搬进去。」）；
 *  - 去掉对白后，在遮掉景物词之后的文本里找人物锚点（代词/称谓/人名/身体动作/说话动词）；
 *  - 找不到人物锚点才算纯环境句。
 * 返回 { env, human, vague, vaguePhrase, dialogue, len }；纯启发式，不求全对。
 */
function envSentenceInfo(sentence, personTerms = []) {
  const full = String(sentence ?? '');
  const len = charCount(full);
  if (/[“”「」『』"]/.test(full)) return { env: false, human: true, vague: false, vaguePhrase: '', dialogue: true, len };
  const stripped = stripDialogue(full).trim();
  if (!stripped) return { env: false, human: false, vague: false, vaguePhrase: '', dialogue: true, len };
  if (charCount(stripped) < len * 0.5) return { env: false, human: false, vague: false, vaguePhrase: '', dialogue: true, len };
  let masked = stripped;
  let envHits = 0;
  for (const marker of ENV_MARKERS_SORTED) {
    if (!masked.includes(marker)) continue;
    envHits += masked.split(marker).length - 1;
    masked = masked.split(marker).join('□');
  }
  const human = HUMAN_ANCHORS.some((a) => masked.includes(a))
    || personTerms.some((t) => t && masked.includes(t));
  const vaguePhrase = ENV_VAGUE_PHRASES.find((p) => stripped.includes(p)) || '';
  const concrete = ENV_CONCRETE.some((c) => stripped.includes(c)) || ENV_SENSE.some((c) => stripped.includes(c));
  return { env: envHits > 0, human, vague: !!vaguePhrase && envHits > 0 && !concrete, vaguePhrase, dialogue: false, len };
}

/* ───────── AI 味 / 金句腔（机械层启发式，宁少勿滥：只认句式痕迹，不下语义结论） ───────── */

const AI_APHORISM_PATTERNS = [
  { name: '不是…而是…', re: /不是[^，。！？；\n]{1,14}[，,]\s*(?:而是|就是)/ },
  { name: '真正的…是…', re: /真正的[^，。！？；\n]{1,12}[，,]?\s*(?:是|就是|在于)/ },
  { name: '与其…不如…', re: /与其[^，。！？；\n]{1,14}[，,]\s*不如/ },
  { name: '…才是…', re: /[^，。！？；\n]{1,10}才是[^，。！？；\n]{1,10}/ },
  { name: '…不过是…', re: /[^，。！？；\n]{1,10}(?:不过是|无非是)[^，。！？；\n]{1,10}/ },
];
const AI_ABSTRACT_WORDS = ['人生', '命运', '生活', '日子', '岁月', '时光', '世界', '温柔', '治愈', '答案', '归来', '守候', '意义', '归处', '全部', '一切', '自己', '人心', '灵魂', '自由', '孤独', '宿命', '救赎', '远方', '烟火', '人间'];
const AI_SUBLIMATION_WORDS = ['命运', '岁月', '时光', '人生', '世界', '温柔', '治愈', '答案', '归来', '守候', '远方', '孤独', '灵魂', '宿命', '救赎', '烟火', '人间', '归途', '心事', '光阴', '流年', '红尘', '众生', '星辰', '山海', '底色'];
const AI_CLOSING_MARKERS = ['才是', '就是', '不过是', '无非', '终究', '到底', '原来', '总归', '其实'];
const AI_CLOSING_OBJECTS = ['人生', '命运', '日子', '生活', '时间', '世界', '人心', '意义', '答案', '归处', '东西', '自己'];
const AI_SLOGAN_CUE_RE = /[就才还便]/;

function aiClauses(text) {
  return String(text ?? '').split(/[，,、；;：:]/).map((c) => c.replace(/[。！？!?…\s“”「」『』"]/g, '')).filter(Boolean);
}

/** 三连以上的短分句是否「结构相近」（同尾字 / 同尾二字 / 同头 / 等长同头）。 */
function aiParallelShape(clauses) {
  if (clauses.length < 3) return false;
  if (clauses.some((c) => {
    const n = [...c].length;
    return n < 2 || n > 10;
  })) return false;
  const starts = new Map();
  const tails2 = new Map();
  const ends = new Map();
  for (const c of clauses) {
    starts.set(c.slice(0, 2), (starts.get(c.slice(0, 2)) || 0) + 1);
    tails2.set(c.slice(-2), (tails2.get(c.slice(-2)) || 0) + 1);
    ends.set(c.slice(-1), (ends.get(c.slice(-1)) || 0) + 1);
  }
  const max = (m) => Math.max(0, ...m.values());
  if (max(ends) >= 3) return true;
  if (max(tails2) >= (clauses.length === 3 ? 2 : 3)) return true;
  if (max(starts) >= 3) return true;
  if (max(starts) >= 2 && max(tails2) >= 2 && clauses.every((c) => [...c].length === [...clauses[0]].length)) return true;
  return false;
}

/** 连续 ≥3 句短句（≤10 字）且收尾同字：像排比口号，而不是普通叙述三连句。 */
function aiShortParallelRuns(sentences) {
  const out = [];
  const endOf = (s) => {
    const m = String(s).replace(/[”』」"’）)】。！？!?…，,；;：:\s]/g, '');
    const chars = [...m];
    return chars.length ? chars[chars.length - 1] : '';
  };
  let i = 0;
  while (i < sentences.length) {
    if (charCount(sentences[i]) > 10) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < sentences.length && charCount(sentences[j]) <= 10) j += 1;
    let a = i;
    while (a < j) {
      const end = endOf(sentences[a]);
      let b = a + 1;
      while (b < j && endOf(sentences[b]) === end) b += 1;
      if (end && b - a >= 3) out.push({ start: a, length: b - a });
      a = b;
    }
    i = j;
  }
  return out;
}

/** 引号对白里的口号/格言式短句：三连短句带「就/才/还/便」收尾，或「不…，不/就…」两连短句。 */
function aiQuotedSlogan(sentence) {
  const quotes = [];
  for (const re of [/“([^”]*)”/g, /「([^」]*)」/g, /『([^』]*)』/g, /"([^"\n]*)"/g]) {
    for (const m of String(sentence).matchAll(re)) quotes.push(m[1]);
  }
  for (const q of quotes) {
    for (const part of q.split(/[。！？!?…]/)) {
      const clauses = aiClauses(part);
      if (!clauses.length) continue;
      const lens = clauses.map((c) => [...c].length);
      if (clauses.length >= 3 && lens.every((n) => n >= 2 && n <= 8)) {
        const last = clauses[clauses.length - 1];
        const cue = AI_SLOGAN_CUE_RE.test(last)
          || (/^[我你他她咱人谁]/.test(last) && /[不要]/.test(last) && [...last].length <= 4);
        if (cue) return { part: part.trim(), clauses };
      }
      if (clauses.length === 2 && lens[0] >= 2 && lens[0] <= 6 && lens[1] >= 2 && lens[1] <= 6) {
        if (/[不没别只就才再]/.test(clauses[0]) && (/[就才还便]/.test(clauses[1]) || /[不没]/.test(clauses[1]))) {
          return { part: part.trim(), clauses };
        }
      }
    }
  }
  return null;
}

/** 机械层体检（纯函数，不写盘、不调模型）。 */
export function critiqueText(text, { topN = 5, ignoreWords = [], minChars, maxChars, targetChars, semantic } = {}) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  const totalChars = charCount(raw);
  const sentences = splitSentences(raw);
  const paragraphs = paragraphList(raw);
  const sentencePositions = locateSentencePositions(raw, sentences);
  const posOf = (idx) => sentencePositions[idx - 1] ?? { sentence: idx, paragraph: 1, char: 1 };
  const all = [];
  const metrics = {};
  const pushFinding = ({ category, severity = 'info', sentenceIndex = 0, quote, position, message, advice, kind }) => {
    const i = Number.isInteger(sentenceIndex) && sentenceIndex > 0 ? sentenceIndex : 0;
    const pos = position ?? (i ? posOf(i) : null);
    const q = String(quote ?? (i ? sentences[i - 1] : '')).replace(/\s+/g, ' ').trim().slice(0, 160);
    all.push({ category, severity, ...(kind ? { kind } : {}), ...(pos ? { position: pos } : {}), quote: q, message, advice });
  };

  /* 1. 长句 */
  const lens = sentences.map((s) => charCount(s));
  const longSents = sentences.map((s, i) => ({ i: i + 1, len: charCount(s) })).filter((x) => x.len > LONG_SENTENCE_THRESHOLD);
  metrics.long_sentence = { threshold: LONG_SENTENCE_THRESHOLD, count: longSents.length, longest: lens.length ? Math.max(...lens) : 0 };
  longSents.forEach((x) => pushFinding({
    category: 'long_sentence', severity: 'warn', sentenceIndex: x.i,
    message: `句长 ${x.len} 字（阈值 ${LONG_SENTENCE_THRESHOLD}）`,
    advice: '拆成 2–3 句，按“动作 / 观察 / 心理”各放一件事；最重的那一拍单独成句。',
  }));

  /* 2. 句长节奏 */
  const meanLen = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
  const stdLen = lens.length ? Math.sqrt(lens.reduce((a, b) => a + (b - meanLen) ** 2, 0) / lens.length) : 0;
  const cv = meanLen ? round2(stdLen / meanLen) : 0;
  let longRun = 0;
  let bestLong = 0;
  let bestLongStart = 0;
  lens.forEach((n, i) => {
    if (n > 38) {
      longRun += 1;
      if (longRun > bestLong) {
        bestLong = longRun;
        bestLongStart = i - longRun + 2;
      }
    } else {
      longRun = 0;
    }
  });
  let shortRun = 0;
  let bestShort = 0;
  let bestShortStart = 0;
  lens.forEach((n, i) => {
    if (n <= 8) {
      shortRun += 1;
      if (shortRun > bestShort) {
        bestShort = shortRun;
        bestShortStart = i - shortRun + 2;
      }
    } else {
      shortRun = 0;
    }
  });
  metrics.sentence_rhythm = { mean: round1(meanLen), std: round1(stdLen), cv, longestLongRun: bestLong, longestShortRun: bestShort };
  if (bestLong >= 4) pushFinding({
    category: 'sentence_rhythm', severity: 'warn', sentenceIndex: bestLongStart,
    message: `连续 ${bestLong} 句都超过 38 字，读起来没有换气口`,
    advice: '每隔一两句放一个短句或对白，让节奏有起伏。',
  });
  if (bestShort >= 4) pushFinding({
    category: 'sentence_rhythm', severity: 'info', sentenceIndex: bestShortStart,
    message: `连续 ${bestShort} 句都在 8 字以内，节奏偏碎`,
    advice: '把其中两句并成一句，或补一个动作/细节。',
  });
  if (cv < 0.22 && sentences.length >= 8) pushFinding({
    category: 'sentence_rhythm', severity: 'info', sentenceIndex: 1,
    message: `句长变化小（均值 ${round1(meanLen)}，标准差 ${round1(stdLen)}，变异系数 ${cv}）`,
    advice: '故意穿插长句和短句：紧张处短，铺陈处长。',
  });

  /* 3. 重复词（局部扎堆：同段/连续 5 句 ≥3 次才报；人名/称谓/ignoreWords 自动跳过；全文频次只做 metric） */
  const ignoreList = [...new Set((Array.isArray(ignoreWords) ? ignoreWords : []).map((w) => String(w ?? '').trim()).filter(Boolean))];
  const repeated = findRepeatedClusters(raw, { ignoreWords: ignoreList, minCount: 3, minLocal: 3, windowSize: 5 });
  metrics.repeat_word = {
    mode: 'local-cluster',
    threshold: 3,
    warnThreshold: 5,
    window: 5,
    minLocal: 3,
    ignored: ignoreList,
    autoIgnored: repeated.personTerms,
    items: repeated.items.slice(0, 10).map((w) => ({
      word: w.word, count: w.count, localCount: w.localCount, windowStart: w.windowStart, paragraph: w.paragraph,
      per1000: totalChars ? round1((w.count / totalChars) * 1000) : 0,
    })),
    fillerClusters: repeated.fillerClusters.slice(0, 10).map((w) => ({
      word: w.word, count: w.count, localCount: w.localCount, windowStart: w.windowStart, paragraph: w.paragraph,
    })),
    globalTop: repeated.globalTop.slice(0, 10).map((w) => ({ word: w.word, count: w.count })),
  };
  repeated.items.slice(0, 5).forEach((w) => {
    pushFinding({
      category: 'repeat_word', severity: w.localCount >= 5 ? 'warn' : 'info', sentenceIndex: w.hitStart ?? w.windowStart,
      message: `「${w.word}」在连续 5 句内扎堆出现 ${w.localCount} 次（同段最多 ${w.paragraphMax} 次；全文 ${w.count} 次；局部 3–4 次仅提示，≥5 次算警告）`,
      advice: '人名、称谓自动跳过，也可用 ignoreWords 补白名单；只在同一段/连续 5 句内扎堆才报——能换具体名词/动作就换，或删掉重复的那句。',
    });
  });
  repeated.fillerClusters.slice(0, 5).forEach((w) => {
    pushFinding({
      category: 'repeat_word', severity: w.localCount >= 5 ? 'warn' : 'info', sentenceIndex: w.hitStart ?? w.windowStart,
      message: `口头禅「${w.word}」在连续 5 句内扎堆 ${w.localCount} 次（全文 ${w.count} 次）`,
      advice: '口头禅/连接词扎堆：删掉一半，或换成动作、停顿、具体细节。',
    });
  });

  /* 4. 重复字 */
  sentences.forEach((s, i) => {
    const m = s.match(REPEAT_CHAR_RE);
    if (!m) return;
    pushFinding({
      category: 'repeat_char', severity: 'warn', sentenceIndex: i + 1,
      message: `出现重复字「${m[1]}${m[1]}」`,
      advice: '删掉多打的那个字；先确认不是“慢慢地”这类有意叠词。',
    });
  });
  metrics.repeat_char = { count: all.filter((f) => f.category === 'repeat_char').length };

  /* 5. 套话/口水词 */
  const clicheCounts = new Map();
  sentences.forEach((s, i) => {
    for (const m of s.matchAll(TERM_INDEX.re)) {
      const term = m[0];
      if (isFalseTermMatch(s, m.index, term)) continue;
      const type = TERM_INDEX.byTerm.get(term) || '套话';
      clicheCounts.set(term, (clicheCounts.get(term) || 0) + 1);
      pushFinding({
        category: 'cliche', severity: type === '套话' ? 'warn' : 'info', sentenceIndex: i + 1,
        message: `${type}「${term}」`,
        advice: type === '套话'
          ? '换成这一个场景里独有的细节或动作，别用现成成语/句式。'
          : '先删掉试试；删除后意思不丢就删，要保留程度就换成一个具体动作。',
      });
    }
  });
  metrics.cliche = {
    count: [...clicheCounts.values()].reduce((a, b) => a + b, 0),
    unique: clicheCounts.size,
    top: [...clicheCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([term, count]) => ({ term, count, type: TERM_INDEX.byTerm.get(term) })),
  };

  /* 6. 形容词/副词密度 */
  const adverbHits = new Map();
  let adverbTotal = 0;
  sentences.forEach((s) => {
    for (const m of s.matchAll(ADVERB_INDEX.re)) {
      if (isFalseTermMatch(s, m.index, m[0])) continue;
      adverbTotal += 1;
      adverbHits.set(m[0], (adverbHits.get(m[0]) || 0) + 1);
    }
  });
  const diCount = countOccurrences(raw, '地');
  const deCount = countOccurrences(raw, '的');
  const modifierDensity = totalChars ? round1(((adverbTotal + diCount) / totalChars) * 1000) : 0;
  const topAdverbs = [...adverbHits.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  metrics.modifier_density = { adverbTotal, diCount, deCount, density: modifierDensity, threshold: 15, topAdverbs: topAdverbs.map(([word, count]) => ({ word, count })) };
  if (modifierDensity >= 15) {
    const worst = sentences.map((s, i) => ({
      i: i + 1,
      n: [...s.matchAll(ADVERB_INDEX.re)].length + (s.split('地').length - 1),
    })).sort((a, b) => b.n - a.n)[0];
    pushFinding({
      category: 'modifier_density', severity: 'warn', sentenceIndex: worst?.i ?? 1,
      message: `修饰词密度 ${modifierDensity} 个/千字（副词 ${adverbTotal} + 「地」${diCount}，阈值 15）；最多：${topAdverbs.slice(0, 5).map(([w, c]) => `${w}×${c}`).join('、') || '—'}`,
      advice: '删掉一半副词，用动作和细节承载程度；每个「地」都问一遍：删掉它句子还成立吗？',
    });
  }

  /* 7. 对白占比 */
  const dlg = dialogueStats(raw, totalChars, paragraphs, sentences);
  metrics.dialogue_ratio = {
    ratio: dlg.ratio,
    percent: round1(dlg.ratio * 100),
    paragraphRatio: dlg.paragraphRatio,
    spans: dlg.spans,
  };
  if (totalChars >= 200 && dlg.ratio < 0.03) pushFinding({
    category: 'dialogue_ratio', severity: 'info', sentenceIndex: 1,
    message: `对白占比 ${round1(dlg.ratio * 100)}%，几乎全是叙述`,
    advice: '如果这是小说，考虑把关键信息改成人物对话或动作；如果是散文/说明文可略过。',
  });
  else if (dlg.ratio > 0.72) {
    const di = sentences.findIndex((s) => /[“”「」『』"]/.test(s)) + 1;
    pushFinding({
      category: 'dialogue_ratio', severity: 'info', sentenceIndex: di || 1,
      message: `对白占比 ${round1(dlg.ratio * 100)}%，偏高`,
      advice: '补动作、场景和停顿，让对话之间有人物的身体和空间。',
    });
  }

  /* 8. 段落长度 */
  const longParas = paragraphs.map((p, i) => ({ p, i: i + 1, len: charCount(p) })).filter((x) => x.len > 160);
  metrics.long_paragraph = { count: longParas.length, longest: paragraphs.length ? Math.max(...paragraphs.map((p) => charCount(p))) : 0, threshold: 160 };
  longParas.forEach((x) => {
    const at = raw.indexOf(x.p.slice(0, 20));
    pushFinding({
      category: 'long_paragraph', severity: 'warn', sentenceIndex: 0, quote: x.p.slice(0, 160),
      position: { paragraph: x.i, char: at >= 0 ? at + 1 : 1 },
      message: `第 ${x.i} 段 ${x.len} 字（阈值 160）`,
      advice: '一段只做一件事；按动作节点或话题转折换行。',
    });
  });

  /* 9. 连续同主语 */
  const keys = sentences.map(subjectKeyOf);
  let runStart = 0;
  let runLen = 1;
  let bestRun = 1;
  let bestStart = 0;
  for (let i = 1; i < keys.length; i += 1) {
    if (keys[i] && keys[i] === keys[i - 1]) runLen += 1;
    else {
      runLen = 1;
      runStart = i;
    }
    if (keys[i] && runLen > bestRun) {
      bestRun = runLen;
      bestStart = runStart;
    }
  }
  metrics.same_subject_run = { longest: sentences.length ? bestRun : 0, key: bestRun >= 3 ? keys[bestStart] : null };
  if (bestRun >= 3) pushFinding({
    category: 'same_subject_run', severity: 'warn', sentenceIndex: bestStart + 1,
    quote: sentences.slice(bestStart, bestStart + bestRun).join('').slice(0, 160),
    message: `连续 ${bestRun} 句都以「${keys[bestStart]}」开头`,
    advice: '换主语、换观察角度，或把其中几句并进一句；排比如果不是有意为之就拆开。',
  });

  /* 10. 同义重复 */
  const synHits = [];
  SYNONYM_GROUPS.forEach((group) => {
    paragraphs.forEach((p, i) => {
      const members = group.words.filter((w) => p.includes(w));
      if (members.length < 2) return;
      synHits.push({ group: group.name, members, paragraph: i + 1 });
      const at = raw.indexOf(p.slice(0, 20));
      pushFinding({
        category: 'synonym_repeat', severity: 'info', sentenceIndex: 0, quote: p.slice(0, 160),
        position: { paragraph: i + 1, char: at >= 0 ? at + 1 : 1 },
        message: `同一段里用了近义词 ${members.map((w) => `「${w}」`).join('')}`,
        advice: '近义重复不等于强调，留一个最准的，其余删掉。',
      });
    });
  });
  metrics.synonym_repeat = { groups: synHits.map((h) => ({ group: h.group, members: h.members, paragraph: h.paragraph })) };

  /* 11. 被动句 */
  const passiveRe = /被(?!子|告|动)/g;
  let passiveTotal = 0;
  const passiveSentences = [];
  sentences.forEach((s, i) => {
    const n = [...s.matchAll(passiveRe)].length;
    if (n) {
      passiveTotal += n;
      passiveSentences.push({ i: i + 1, n });
    }
  });
  metrics.passive = { count: passiveTotal, per1000: totalChars ? round1((passiveTotal / totalChars) * 1000) : 0, threshold: 2 };
  if (passiveTotal >= 2) {
    passiveSentences.slice(0, 3).forEach((x) => pushFinding({
      category: 'passive', severity: 'info', sentenceIndex: x.i,
      message: `被动句（「被」×${x.n}）；全文被动 ${passiveTotal} 处`,
      advice: '把动作还给施动者：“信被他撕碎了”→“他把信撕碎了”。',
    }));
  }

  /* 12. 感叹号连用 */
  const exRuns = [...raw.matchAll(/[！!]{2,}/g)];
  const exclamations = countOccurrences(raw, '！') + countOccurrences(raw, '!');
  metrics.exclamation_run = { runs: exRuns.length, exclamations, per1000: totalChars ? round1((exclamations / totalChars) * 1000) : 0 };
  sentences.forEach((s, i) => {
    if (!/[！!]{2,}/.test(s)) return;
    pushFinding({
      category: 'exclamation_run', severity: 'warn', sentenceIndex: i + 1,
      message: `感叹号连用「${s.match(/[！!]{2,}/)[0]}」`,
      advice: '一个感叹号就够；情绪靠动作和上下文，不靠连叹号。',
    });
  });

  /* 13. 视角标记（放宽：第一人称叙事里提到别人不算混用；只看“写到别人内心”/势均力敌） */
  const narration = stripDialogue(raw);
  const np = personStats(narration, charCount(narration));
  const firstN = np.groups.first;
  const thirdN = np.groups.third;
  const countInner = (patterns) => {
    let n = 0;
    for (const s of sentences) {
      const t = stripDialogue(s);
      for (const re of patterns) {
        for (const m of t.matchAll(re)) {
          const after = t.slice(m.index + m[0].length, m.index + m[0].length + 6);
          if (INNER_VERBS.some((v) => after.startsWith(v) || after.slice(0, 4).includes(v))) n += 1;
        }
      }
    }
    return n;
  };
  const thirdInner = countInner([/(?<!其)(他们|她们|他|她)/g]);
  const firstInner = countInner([/(?<![自])(我们|咱们|我|咱)/g]);
  const povRatio = firstN && thirdN ? round2(Math.min(firstN, thirdN) / Math.max(firstN, thirdN)) : 0;
  let povIssue = null;
  if (firstN >= 3 && thirdN >= 3 && povRatio >= 0.2) {
    if (firstN === thirdN) {
      povIssue = { rule: 'even', message: `叙述里第一人称 ${firstN} 次、第三人称 ${thirdN} 次，两相持平，视角不够稳（引号内对白已排除）` };
    } else if (firstN > thirdN && thirdInner >= 2) {
      povIssue = { rule: 'third_inner', message: `第一人称叙述里 ${thirdInner} 处写到「他/她觉得/知道…」的他人内心（我 ${firstN} / 他她 ${thirdN}）` };
    } else if (thirdN > firstN && thirdInner >= 2 && firstInner >= 2) {
      povIssue = { rule: 'inner_both', message: `叙述里同时写到「我」的内心 ${firstInner} 处和「他/她」的内心 ${thirdInner} 处（我 ${firstN} / 他她 ${thirdN}）` };
    }
  }
  metrics.pov_mixed = {
    narrationChars: charCount(narration), first: firstN, second: np.groups.second, third: thirdN,
    dominant: np.dominantLabel, ratio: povRatio, firstInner, thirdInner, detected: !!povIssue,
  };
  if (povIssue) {
    const words = firstN <= thirdN ? ['我', '我们', '咱', '咱们'] : ['他', '她', '他们', '她们'];
    const idx = sentences.findIndex((s) => words.some((w) => stripDialogue(s).includes(w))) + 1;
    pushFinding({
      category: 'pov_mixed', severity: 'warn', sentenceIndex: idx || 1,
      message: povIssue.message,
      advice: '先定视角：第一人称只写“我”所见所感，写到别人内心时用“我看见/我猜”把它拉回视角人物；第三人称删叙述里的“我”。引号内对白不算。',
    });
  }

  /* 14. 环境描写（以景衬人：句占比 / 背景板 / 纯环境堆叠 / 空泛细节） */
  const envPersonTerms = repeated.personTerms;
  const envInfos = sentences.map((s) => envSentenceInfo(s, envPersonTerms));
  const envSentCount = envInfos.filter((x) => x.env && !x.dialogue).length;
  const envChars = envInfos.reduce((acc, x) => acc + (x.env && !x.dialogue ? x.len : 0), 0);
  const envRatio = totalChars ? envChars / totalChars : 0;
  const envPercent = round1(envRatio * 100);
  let envRun = 0;
  let maxEnvRun = 0;
  let maxEnvRunStart = 0;
  envInfos.forEach((x, i) => {
    if (x.env && !x.dialogue && !x.human) {
      envRun += 1;
      if (envRun > maxEnvRun) {
        maxEnvRun = envRun;
        maxEnvRunStart = i - envRun + 2;
      }
    } else {
      envRun = 0;
    }
  });
  const backdropParas = [];
  paragraphs.forEach((p, i) => {
    if (charCount(p) < 20) return;
    // 段里有引号对白 / 人物动作 / 心理承接，就不算「只有环境」的背景板
    if (/[“”「」『』"]/.test(p)) return;
    if (envPersonTerms.some((t) => t && p.includes(t))) return;
    const infos = splitSentences(p).map((s) => envSentenceInfo(s, envPersonTerms));
    if (infos.length && infos.some((x) => x.human || x.dialogue)) return;
    if (infos.every((x) => x.env && !x.dialogue && !x.human)) {
      const at = raw.indexOf(p.slice(0, 20));
      backdropParas.push({ paragraph: i + 1, quote: p.slice(0, 160), at });
    }
  });
  const vagueSents = envInfos.map((x, i) => ({ ...x, i: i + 1 })).filter((x) => x.vague);
  metrics.environment = {
    thresholdPercent: 5,
    envPercent,
    envSentences: envSentCount,
    totalSentences: sentences.length,
    backdropParagraphs: backdropParas.length,
    maxEnvRun,
    vagueCount: vagueSents.length,
  };
  if (totalChars >= 200 && envRatio < 0.05) pushFinding({
    category: 'environment', severity: 'info', sentenceIndex: 1,
    message: `环境描写句占 ${envPercent}%（${envSentCount}/${sentences.length} 句），偏低（阈值 5%）`,
    advice: '给关键动作配一两句环境：用光线、声音、天气、物候把人物此刻的处境托出来；别孤立地写景。',
  });
  if (maxEnvRun >= 3) pushFinding({
    category: 'environment', severity: 'info', sentenceIndex: maxEnvRunStart,
    message: `连续 ${maxEnvRun} 句只有环境、没有人物动作/心理/感官承接`,
    advice: '把人物嵌进景里：让环境的变化落到人物的动作或感受上，或删掉只为凑气氛的那几句。',
  });
  backdropParas.slice(0, 3).forEach((b) => pushFinding({
    category: 'environment', severity: 'info', sentenceIndex: 0, quote: b.quote,
    position: { paragraph: b.paragraph, char: b.at >= 0 ? b.at + 1 : 1 },
    message: `第 ${b.paragraph} 段只有环境句，没有人物动作/心理/感官承接——景物成了背景板`,
    advice: '要么让段里的人物对景做出反应（看/听/触/动作），要么把这段景并进有人物的句子里。',
  }));
  vagueSents.slice(0, 5).forEach((x) => pushFinding({
    category: 'environment', severity: 'info', sentenceIndex: x.i,
    message: `环境细节偏空泛（「${x.vaguePhrase}」），缺具体物象或五感`,
    advice: '把“天很黑/风很大”换成一个能被看见、听见或摸到的东西：光落在哪、声音从哪来、冷从哪钻进来。',
  }));

  /* 15. AI 味 / 金句腔（启发式：排比短句 / 格言句式 / 对白口号 / 升华词扎堆 / 段尾点题） */
  sentences.forEach((s, idx) => {
    const i = idx + 1;
    /* 15a. 引号对白里的三连短句口号 / 两连格言式短句 */
    const slog = aiQuotedSlogan(s);
    if (slog) {
      pushFinding({
        category: 'ai_flavor', severity: 'info', sentenceIndex: i, kind: 'quoted_slogan',
        message: `对白像口号/格言：${slog.clauses.map((c) => `「${c}」`).join('')} 短句排得整整齐齐`,
        advice: '拆回活人话：把话改短、改歪一点——添个具体由头（地点/物件/谁托付的），或只留半句、改成反问；让话从有身体的人嘴里出来，别让对白替作者喊道理。',
      });
    }
    /* 15b. 格言/文案腔句式 */
    let aphName = '';
    for (const p of AI_APHORISM_PATTERNS) {
      if (p.re.test(s)) {
        aphName = p.name;
        break;
      }
    }
    if (!aphName) {
      const jm = s.match(/[^，。！？；\n]{0,10}就是([^，。！？；\n]{1,8})[。！？]?$/);
      if (jm && AI_ABSTRACT_WORDS.some((w) => jm[1].includes(w))) aphName = '…就是…（+道理词）';
    }
    if (aphName) {
      pushFinding({
        category: 'ai_flavor', severity: 'info', sentenceIndex: i, kind: 'aphorism',
        message: `格言/文案腔句式「${aphName}」`,
        advice: '如果是在交代事实（不是A，而是B 说两个选项），可以留；若是在总结人生/讲道理，拆掉对仗：换成具体动作或物件，或让说话人说得更口语、更笨一点。',
      });
    }
    /* 15c/15d. 叙述里的三连排比短句、升华词扎堆（对白已由 15a 管） */
    const narr = stripDialogue(s);
    if (narr.trim()) {
      const clauses = aiClauses(narr);
      let a = 0;
      let parallelHit = null;
      while (a < clauses.length) {
        const lenA = [...clauses[a]].length;
        if (lenA < 2 || lenA > 10) {
          a += 1;
          continue;
        }
        let b = a;
        while (b < clauses.length) {
          const n = [...clauses[b]].length;
          if (n < 2 || n > 10) break;
          b += 1;
        }
        if (aiParallelShape(clauses.slice(a, b))) {
          parallelHit = clauses.slice(a, b);
          break;
        }
        a = b;
      }
      if (parallelHit) {
        pushFinding({
          category: 'ai_flavor', severity: 'info', sentenceIndex: i, kind: 'parallel',
          message: `叙述里三连以上排比短句（${parallelHit.join(' / ')}）`,
          advice: '若不是有意的节奏，就拆开：留最具体的一句，其余换成动作、物件或一个让步转折；排比最容易读成文案。普通叙述三连（每句各说一件事、结构不同）不算。',
        });
      }
      const busy = AI_SUBLIMATION_WORDS.filter((w) => narr.includes(w));
      if (busy.length >= 2) {
        pushFinding({
          category: 'ai_flavor', severity: 'info', sentenceIndex: i, kind: 'sublimation',
          message: `叙述里升华词扎堆（${busy.map((w) => `「${w}」`).join('')}）`,
          advice: '把抽象大词换成本场景里看得见的东西：一个动作、一件旧物、一句没说出口的话；道理留给读者自己得出。',
        });
      }
    }
  });
  /* 15e. 连续短句同尾字（跨句排比） */
  for (const run of aiShortParallelRuns(sentences)) {
    pushFinding({
      category: 'ai_flavor', severity: 'info', sentenceIndex: run.start + 1, kind: 'parallel',
      quote: sentences.slice(run.start, run.start + run.length).join('').slice(0, 160),
      message: `连续 ${run.length} 句短句同节奏、同尾字，像排比口号`,
      advice: '留一句最有力的，其余并进动作或删掉；正常叙述不必三连。',
    });
  }
  /* 15f. 段尾点题总结句（只看长度 + 句式 + 位置，宁少勿滥） */
  const lastSentenceOfPara = new Map();
  sentencePositions.forEach((pos, idx) => lastSentenceOfPara.set(pos.paragraph, idx));
  for (const idx of lastSentenceOfPara.values()) {
    const s = sentences[idx];
    const narr = stripDialogue(s).trim();
    if (!narr || charCount(s) > 20) continue;
    if (AI_CLOSING_MARKERS.some((m) => narr.includes(m)) && AI_CLOSING_OBJECTS.some((w) => narr.includes(w))) {
      pushFinding({
        category: 'ai_flavor', severity: 'info', sentenceIndex: idx + 1, kind: 'closing',
        message: `段尾冒出一句短哲理/点题总结（${charCount(s)} 字）`,
        advice: '叙事段末尾别替读者总结：删掉它，或换成一个具体动作/物件把意思留在画面里。',
      });
    }
  }
  const aiFindings = all.filter((f) => f.category === 'ai_flavor');
  metrics.ai_flavor = {
    count: aiFindings.length,
    byKind: aiFindings.reduce((acc, f) => {
      const k = f.kind || 'other';
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {}),
    rules: '三连排比短句 / 格言句式 / 对白口号 / 升华词扎堆 / 段尾点题（全部 info，启发式）',
  };

  const dimensionByKey = new Map(CRITIQUE_DIMENSIONS.map((d) => [d.key, d]));
  const dimensions = CRITIQUE_DIMENSIONS.map(({ key, label }) => {
    const list = all.filter((f) => f.category === key);
    const sortedList = [...list].sort((a, b) => (a.position?.sentence ?? 9999) - (b.position?.sentence ?? 9999) || (a.position?.paragraph ?? 0) - (b.position?.paragraph ?? 0));
    return {
      key, label, status: '已检', count: list.length, metrics: metrics[key] ?? {},
      findings: sortedList.slice(0, 8),
      ...(list.length > 8 ? { findingLimit: 8 } : {}),
    };
  });
  const semanticMap = normalizeSemantic(semantic);
  const pending = SEMANTIC_DIMENSIONS.map((d) => {
    const base = { key: d.key, label: d.label, status: '【待评】', owner: '主会话', checklist: d.question };
    const s = semanticMap?.get(d.key);
    if (!s) return base;
    return {
      ...base,
      status: '已评',
      verdict: s.verdict || '已评',
      ...(s.note ? { note: s.note } : {}),
      ...(s.issue ? { issue: s.issue } : {}),
      ...(s.suggestion ? { suggestion: s.suggestion } : {}),
    };
  });
  const length = buildLengthInfo(totalChars, { minChars, maxChars, targetChars });
  const issues = all.map((f, i) => ({ id: `c${String(i + 1).padStart(2, '0')}`, ...f, label: dimensionByKey.get(f.category)?.label ?? f.category }));
  const sevRank = { error: 0, warn: 1, info: 2 };
  const sorted = [...issues].sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) || (a.position?.sentence ?? 9999) - (b.position?.sentence ?? 9999));
  const top = sorted.slice(0, Math.max(1, Math.min(10, Math.round(Number(topN) || 5))));
  const byCategory = {};
  const bySeverity = { error: 0, warn: 0, info: 0 };
  for (const f of issues) {
    byCategory[f.category] = (byCategory[f.category] || 0) + 1;
    if (bySeverity[f.severity] !== undefined) bySeverity[f.severity] += 1;
  }
  return {
    chars: totalChars, sentences: sentences.length, paragraphs: paragraphs.length,
    dimensions, pending, semantic: pending.filter((p) => p.status === '已评'), length, issues, top,
    counts: { total: issues.length, byCategory, bySeverity },
  };
}

function briefDimension(d) {
  const m = d.metrics || {};
  switch (d.key) {
    case 'long_sentence': return `阈值 ${LONG_SENTENCE_THRESHOLD} 字，最长 ${m.longest ?? 0} 字`;
    case 'sentence_rhythm': return `均值 ${m.mean ?? 0}，标准差 ${m.std ?? 0}，变异系数 ${m.cv ?? 0}`;
    case 'repeat_word': {
      const local = (m.items ?? []).slice(0, 5).map((w) => `${w.word}×${w.localCount ?? w.count}（局部）`).join('、');
      const auto = (m.autoIgnored ?? []).length ? `；自动跳过：${m.autoIgnored.slice(0, 6).join('、')}` : '';
      return (local || '无局部扎堆（同段/连续 5 句 ≥3 次才报）') + auto;
    }
    case 'repeat_char': return `${m.count ?? 0} 处`;
    case 'cliche': return (m.top ?? []).slice(0, 6).map((w) => `${w.term}×${w.count}`).join('、') || '无';
    case 'modifier_density': return `密度 ${m.density ?? 0}/千字（阈值 15）：副词 ${m.adverbTotal ?? 0} + 地 ${m.diCount ?? 0}`;
    case 'dialogue_ratio': return `占 ${m.percent ?? 0}%，含对白段落 ${Math.round((m.paragraphRatio ?? 0) * 100)}%`;
    case 'long_paragraph': return `阈值 160 字，最长 ${m.longest ?? 0} 字`;
    case 'same_subject_run': return `最长连续 ${m.longest ?? 0} 句${m.key ? `（${m.key}）` : ''}`;
    case 'synonym_repeat': return (m.groups ?? []).map((g) => g.members.join('/')).join('；') || '无';
    case 'passive': return `${m.count ?? 0} 处（${m.per1000 ?? 0}/千字）`;
    case 'exclamation_run': return `连用 ${m.runs ?? 0} 处，叹号共 ${m.exclamations ?? 0}`;
    case 'pov_mixed': return `我 ${m.first ?? 0} / 他她 ${m.third ?? 0}（对白外）；内心 我 ${m.firstInner ?? 0} / 他她 ${m.thirdInner ?? 0}`;
    case 'environment': return `环境句占 ${m.envPercent ?? 0}%（阈值 ${m.thresholdPercent ?? 5}%）；纯环境段 ${m.backdropParagraphs ?? 0}，纯景堆叠 ${m.maxEnvRun ?? 0} 句，空泛 ${m.vagueCount ?? 0}`;
    case 'ai_flavor': {
      const names = { parallel: '排比', aphorism: '格言句式', quoted_slogan: '对白口号', sublimation: '升华词', closing: '段尾点题' };
      const parts = Object.entries(m.byKind ?? {}).filter(([, n]) => n > 0).map(([k, n]) => `${names[k] ?? k} ${n}`);
      return parts.length ? `${m.count ?? 0} 条：${parts.join('、')}` : '无（启发式：排比/格言句式/对白口号/升华词/段尾点题）';
    }
    default: return '';
  }
}

function lengthNote(length) {
  if (!length || length.status === 'unchecked') return '';
  const band = length.lower !== null || length.upper !== null
    ? `区间 ${length.lower ?? '—'}–${length.upper ?? '—'} 字`
    : '';
  const target = length.target ? `目标 ${length.target} 字` : '';
  return [target, band].filter(Boolean).join('，');
}

function renderCritiqueMarkdown({ project, round, createdAt, source, label, result, resolvedFromPrevious = [], ledgerTotals = {} }) {
  const lines = [];
  lines.push(`# 写作体检 · ${project} · 第 ${round} 轮`, '');
  lines.push(`> 时间：${createdAt} ｜ 来源：${source} ｜ 字数：${result.chars} ｜ 句数：${result.sentences} ｜ 段数：${result.paragraphs}${label ? ` ｜ 标签：${label}` : ''}`);
  if (result.length && result.length.status !== 'unchecked') {
    const verdict = result.length.status === 'ok' ? '达标' : result.length.status === 'under' ? '不足' : '超长';
    lines.push(`> 篇幅检查：${result.chars} 字，${lengthNote(result.length)} → ${verdict}（${result.length.status}）`);
  }
  lines.push('> 本报告由 whale_write_critique 按规则生成（机械层，纯统计不调模型）。');
  lines.push('> 语义层（人物动机 / 场景 / 结构 / 逻辑硬伤）规则判不了：未补评的标【待评】，主会话补评后用 semantic 入参回写会标「已评」。', '');
  lines.push('## 维度总览', '', '| 维度 | 状态 | 发现数 | 要点 |', '|---|---|---|---|');
  for (const d of result.dimensions) lines.push(`| ${d.label} | ${d.status} | ${d.count} | ${briefDimension(d).replace(/\|/g, '/')} |`);
  for (const p of result.pending) lines.push(`| ${p.label} | ${p.status} | — | ${p.owner}补评 |`);
  lines.push('', '## 机械层发现（引原句 + 位置）', '');
  let any = false;
  for (const d of result.dimensions) {
    if (!d.count) continue;
    any = true;
    lines.push(`### ${d.label}（\`${d.key}\`）· ${d.count} 条`, '');
    d.findings.forEach((f, i) => {
      const pos = f.position ? `第 ${f.position.sentence ?? '?'} 句${f.position.paragraph ? ` / 第 ${f.position.paragraph} 段` : ''} / 字符 ${f.position.char ?? '?'}` : '—';
      lines.push(`${i + 1}. **[${f.severity}]** ${pos}：原句「${f.quote}」`);
      lines.push(`   - 问题：${f.message}`);
      lines.push(`   - 改法：${f.advice}`);
      lines.push(`   - 改法清单：\`whale_write_rewrite_hint({ category: "${d.key}", quote: "…" })\``);
    });
    if (d.count > d.findings.length) lines.push(`- （其余 ${d.count - d.findings.length} 条略，见 JSON 返回）`);
    lines.push('');
  }
  if (!any) lines.push('（机械层没有发现明显问题。）', '');
  lines.push('## 语义层（由主会话补评）', '');
  for (const p of result.pending) {
    if (p.status === '【待评】') {
      lines.push(`- [ ] **${p.label}**：${p.checklist}`);
      continue;
    }
    lines.push(`- [x] **${p.label}**：${p.verdict ?? '已评'}${p.note ? ` — ${p.note}` : ''}`);
    if (p.issue) lines.push(`  - 问题：${p.issue}`);
    if (p.suggestion) lines.push(`  - 建议：${p.suggestion}`);
  }
  lines.push('', '## 上一轮 Top 项复核', '');
  if (!resolvedFromPrevious.length) lines.push('（上一轮没有 Top 项，或这是第一轮。）');
  else for (const r of resolvedFromPrevious) lines.push(`- [${r.status}] ${r.label}「${r.quote}」${r.basis ? ` — ${r.basis}` : ''}`);
  lines.push('', `## Top ${result.top.length} 优先改（按严重度）`, '');
  result.top.forEach((t, i) => lines.push(`${i + 1}. **[${t.severity}] ${t.label}**「${t.quote}」— ${t.message}`));
  lines.push('', '## Ledger（类别 + 计数）', '', '| 类别 | 本轮 | 累计 |', '|---|---|---|');
  for (const d of result.dimensions) {
    if (!d.count) continue;
    lines.push(`| ${d.label}（${d.key}） | ${d.count} | ${ledgerTotals[d.key] ?? d.count} |`);
  }
  lines.push('', `> 下一步：主会话补评语义层 → 从 Top 里挑 1–3 条 → \`whale_write_rewrite_hint\` 取改法 → 改完再跑 \`whale_write_critique\`（自动进入第 ${round + 1} 轮）。`, '');
  return lines.join('\n');
}

function renderProgressMarkdown({ project, rounds, categories, curve, previousTop, trend, generatedAt }) {
  const lines = [`# 写作进步曲线 · ${project}`, ''];
  lines.push(`> 更新时间：${generatedAt} ｜ 体检轮数：${rounds.length} ｜ 趋势：${trend.label}（${trend.note}）`, '');
  lines.push('## 每轮体检', '', '| 轮次 | 时间 | 字数 | 问题数 | 问题/千字 | 上一轮 Top 已改写 | 已减轻 | 仍存在 |', '|---|---|---|---|---|---|---|---|');
  for (const c of curve) lines.push(`| ${c.round} | ${c.createdAt ?? ''} | ${c.chars ?? ''} | ${c.total} | ${c.per1000} | ${c.resolvedFromPrevious} | ${c.reducedFromPrevious ?? 0} | ${c.stillPresent} |`);
  lines.push('', '## 各类问题出现轮次与复发', '', '| 类别 | 首现轮 | 最后出现 | 出现轮次 | 累计 | 复发 | 各轮计数 |', '|---|---|---|---|---|---|---|');
  if (!categories.length) lines.push('| （无机械层问题） | — | — | — | — | — | — |');
  for (const c of categories) {
    lines.push(`| ${c.label}（${c.key}） | ${c.firstRound} | ${c.lastRound} | ${c.appearanceRounds.join('、')} | ${c.total} | ${c.recurrences ? `复发 ${c.recurrences} 次` : '—'} | ${Object.entries(c.countsByRound).map(([r, n]) => `R${r}:${n}`).join(' ')} |`);
  }
  lines.push('', '## 上一轮 Top 项复核', '');
  if (!previousTop.length) lines.push('（上一轮没有 Top 项，或这是第一轮。）');
  else for (const t of previousTop) lines.push(`- [${t.status}] **${t.label}**「${t.quote}」${t.basis ? ` — ${t.basis}` : ''}`);
  lines.push('', '## 怎么读', '', '- 「复发」= 出现过 → 某一轮消失 → 又出现，说明改法没稳定，回到对应改法清单练一遍。', '- 趋势看“问题/千字”，不只看总数；篇幅变了总数不可比。', '- 上一轮 Top 复核三种状态：已改写（原句不在本轮文本里）/ 已减轻（原句还在，但同类计数下降）/ 仍存在（原句还在且计数未降），依据写在每条后面。', '- 机械层只查表面，语义层（人物动机/场景/结构/逻辑）仍由主会话在每轮 critique 里补评。', '');
  return lines.join('\n');
}

/* ───────────────────────── 改法规则库（rewrite_hint） ───────────────────────── */

export const REWRITE_LIBRARY = {
  long_sentence: {
    label: '长句',
    principle: '一句话里塞了太多动作/观察/心理，读者会失去重心。',
    moves: [
      { name: '拆', how: '按“动作 / 观察 / 心理”切成 2–3 句，一句只放一件事，最重的一拍单独成句。', example: '原句把 A、B、C 连在一起 → 改成：A。B。C。', caution: '拆完要保留原句最重的那层意思，别拆成流水账。' },
      { name: '删', how: '删掉可有可无的修饰和补充说明，只留推动情节或人物变化的部分。', example: '原句：[修饰][修饰]核心动作 → 删成：[核心动作]。', caution: '别把必要的时间/空间信息一起删掉。' },
      { name: '换主轴', how: '把最关键的那个动词提成主句，其余降为状语或短句。', example: '原句：他一边…一边…还… → 改：他做了最关键的 X。剩下的放下一句。', caution: '主句只能有一个重心。' },
    ],
    checklist: ['读一遍，能不能一口气读完？', '删掉一半后，原意还成立吗？', '最想让读者看见的那一拍，是不是单独成句了？'],
  },
  sentence_rhythm: {
    label: '句长节奏',
    principle: '全是长句读者喘不过气，全是短句读者找不到重点；节奏要有起伏。',
    moves: [
      { name: '长短交替', how: '紧张、动作、转折处用短句；铺陈、回忆、环境用长句。', example: '长句铺陈 → 短句落点：他终于开口。', caution: '短句别连用太多，否则像清单。' },
      { name: '合并', how: '把连续的碎短句并成一句，用一个逗号或顿号串起来。', example: '他进屋。他坐下。他点烟。 → 他进屋坐下，点了一支烟。', caution: '合并后主语别丢。' },
      { name: '用对白/动作切拍', how: '在整段长句中间插一句对白或一个单动作，制造换气口。', example: '长句…「你来了。」长句…', caution: '对白要像这个人物会说的话。' },
    ],
    checklist: ['把句子长度画出来，是不是一条直线？', '高潮处的句子是不是最短的？', '有没有一句话只是凑字数？'],
  },
  repeat_word: {
    label: '重复词',
    principle: '普通词高频重复会显得词汇贫乏；人名、专名不算。',
    moves: [
      { name: '换', how: '换一个更具体的名词或动作，而不是换一个近义词。', example: '他走过去。→ 他穿过走廊，停在门口。', caution: '别用华丽近义词硬换，会更假。' },
      { name: '删', how: '删掉重复的那句或那个词，上下文常常已经说明了。', example: '很安静，非常安静。 → 很安静。', caution: '确认删掉后信息没有丢。' },
      { name: '代词/省略', how: '第二句以后省略已知的主语或名词。', example: '沈青抬手。沈青把伞递过去。 → 沈青抬手，把伞递过去。', caution: '省略后别造成指代不清。' },
    ],
    checklist: ['这个词是人物名字还是普通词？', '重复是刻意强调，还是没话找话？', '换成动作会更具体吗？'],
  },
  repeat_char: {
    label: '重复字',
    principle: '多半是手误，少数是有意叠词。',
    moves: [
      { name: '删', how: '删掉多打的那个字。', example: '慢慢的的走 → 慢慢地走。', caution: '先确认不是“慢慢地”“悄悄地”这类有意叠词。' },
      { name: '拆句', how: '如果重复是口吃或情绪，就把它做成人物语言，而不是叙述里的错字。', example: '变成对白：「我、我……」', caution: '叙述里不要把错字当风格。' },
    ],
    checklist: ['这个字是手误还是有意？', '朗读一遍会不会打结？'],
  },
  cliche: {
    label: '套话/口水词',
    principle: '现成词句省事，但没有画面；“非常”“似乎”“突然”这类词一多就虚。',
    moves: [
      { name: '删', how: '先删掉，读一遍；意思没丢就留删。', example: '他非常生气。 → 他生气了。（或直接写动作）', caution: '删完语气变硬时要补一个动作，而不是补回副词。' },
      { name: '换动作', how: '用这个人物此刻会做的一个具体动作替代情绪词。', example: '他很紧张。 → 他把杯子放下，又拿起来。', caution: '动作要符合人物和场景，别变成通用动作库。' },
      { name: '换细节', how: '把现成成语换成只有这个场景才有的观察。', example: '她气得说不出话。 → 她张了张嘴，把到嘴边的话咽了回去。', caution: '细节最多两个，不要堆。' },
      { name: '留潜台词', how: '情绪别直说，让人物说反话或答非所问。', example: '“你没事吧？”“今天的汤咸了。”', caution: '潜台词要让读者接得住，前文得埋一点线索。' },
    ],
    checklist: ['这个词删了，句子的意思变了吗？', '这一句换成动作，会不会更有画面？', '有没有只属于这个场景的细节？'],
  },
  modifier_density: {
    label: '形容词/副词密度',
    principle: '“非常”“缓缓”“轻轻地”一多，程度被说满了，画面反而空了。',
    moves: [
      { name: '删副词', how: '删掉一半副词，看句子还成不成立。', example: '他非常缓慢地轻轻推开门。 → 他推开门。', caution: '必要的方向/速度信息可以留下一个。' },
      { name: '用动作承载程度', how: '把程度改写成动作的次数、力度、结果。', example: '他狠狠地关门 → 门被摔上，玻璃一响。', caution: '别把每个副词都换成长句。' },
      { name: '换具体名词', how: '用具体物象替代“很好看”“很大”这类评价词。', example: '房子很大。 → 客厅放得下一张十人桌。', caution: '物象要和视角人物的经验一致。' },
      { name: '留白', how: '删掉评价，只写发生了什么，让读者自己判断。', example: '她很难过。 → 她没动那碗饭。', caution: '留白前要有足够的动作铺垫。' },
    ],
    checklist: ['每个“地”删掉后句子成立吗？', '程度靠动作能看出来吗？', '有没有两个修饰词说的是同一件事？'],
  },
  dialogue_ratio: {
    label: '对白占比',
    principle: '对白太少会变成梗概，太多会变成没有身体的问答。',
    moves: [
      { name: '补动作', how: '在对白之间加人物的手、眼、身体和空间位置。', example: '“你来了。”“嗯。” → “你来了。”他往门边让了半步。“嗯。”', caution: '动作别抢对白的重点。' },
      { name: '把信息改成对话', how: '把旁白里解释设定/前情的句子，改成人物的互相试探。', example: '他是她哥哥。 → “你还认得我吗？”“你回来了。”', caution: '人物不能为了交代信息而说出彼此早就知道的事。' },
      { name: '加潜台词', how: '让一句话说出口的和心里想的不一样，另一句答非所问或者反问。', example: '“你要走？”“灯还亮着。”', caution: '潜台词不是不让人听懂，是让人物各说各话。' },
      { name: '删寒暄', how: '删掉“你好”“再见”“吃了吗”这类不推进的寒暄。', example: '“好久不见。”“是啊。” → 只留下一句有分量的话。', caution: '寒暄如果是人物关系的信号，就别删。' },
    ],
    checklist: ['每句对白是不是两个人在各说各的？', '删掉这句，情节会变吗？', '对白之间有没有身体的停顿？'],
  },
  long_paragraph: {
    label: '段落长度',
    principle: '一大段文字会让读者找不到落点；一段最好只做一件事。',
    moves: [
      { name: '按动作换段', how: '每换一个动作或场景就换行。', example: '长段 → 进门一段、发现一段、反应一段。', caution: '别切得太碎，让同一动作被硬拆。' },
      { name: '按话题换段', how: '从环境转到人物内心、从回忆转回现在时换段。', example: '环境描写一段，人物反应另起一段。', caution: '换段处检查视角有没有跳。' },
      { name: '抽出一句', how: '把最关键的一句单独成段，制造停顿。', example: '长段末尾 → 他什么都没说。', caution: '单独成段的那句要值得被停一下。' },
    ],
    checklist: ['这段在讲几件事？', '新场景出现时换行了吗？', '有没有一句可以单独拎出来？'],
  },
  same_subject_run: {
    label: '连续同主语',
    principle: '连续几句都用同一个主语开头，读起来像流水账。',
    moves: [
      { name: '换主语', how: '把其中一句的主语换成对方、环境或一个物件。', example: '他走。他停。 → 他走。风把门带上。他停。', caution: '新主语要和场景有关。' },
      { name: '并句', how: '把两三句并成一句，省掉重复的主语。', example: '他开门。他进去。他坐下。 → 他开门进去，在窗边坐下。', caution: '并完保留动作顺序。' },
      { name: '改视角', how: '从另一个人的眼睛看同一串动作。', example: '他看了她一眼。 → 她感到一道目光。', caution: '只在一个视角内换，不要跳到全知。' },
      { name: '加动作细节', how: '把其中一句从“他做了 X”改成从环境/身体细节入笔。', example: '他点烟。 → 打火机亮了两次才点着。', caution: '细节不要离题。' },
    ],
    checklist: ['这几句能不能并成一句？', '换个主语会更自然吗？', '是不是有重复的主语可以省掉？'],
  },
  synonym_repeat: {
    label: '同义重复',
    principle: '同一段里连用几个近义词，不是在强调，是在打转。',
    moves: [
      { name: '留一删余', how: '选一个最准的词，其余删掉。', example: '他突然忽然猛地站起 → 他突然站起。', caution: '确认留下的那个词最贴人物。' },
      { name: '换层次', how: '用动作/结果代替第二个近义词，推进一层。', example: '他愤怒、恼火 → 他恼火，把筷子拍在桌上。', caution: '结果要符合场景。' },
      { name: '拆到不同句', how: '如果确实要两次情绪，就放到前后两个动作之后。', example: '先“他愣住”，隔一个动作再写“他火了”。', caution: '两次之间要真的有事情发生。' },
    ],
    checklist: ['这两个词说的是同一件事吗？', '删掉一个会损失意思吗？', '能不能用动作代替第二个词？'],
  },
  passive: {
    label: '被动句',
    principle: '“被”字句让动作找不到人，画面会发虚；有意的被动要留。',
    moves: [
      { name: '改主动', how: '把动作还给施动者：“被……”改成“某某把……”。', example: '信被他撕碎了。 → 他把信撕碎了。', caution: '施动者不明或有意义地隐去时，保留被动。' },
      { name: '换结果', how: '不写谁做的，直接写结果。', example: '门被踢开了。 → 门开了，门框还在响。', caution: '结果要能暗示动作。' },
    ],
    checklist: ['这个被动是有意隐身施动者吗？', '改成主动后句子更清楚吗？', '两个被动有没有连在一起？'],
  },
  exclamation_run: {
    label: '感叹号连用',
    principle: '感叹号是稀缺资源，连用会把情绪用满，读者反而没感觉。',
    moves: [
      { name: '删到只剩一个', how: '一句最多一个感叹号，其余改成句号或省略号。', example: '快走！！ → 快走！', caution: '对白里的语气词不要一起删。' },
      { name: '用动作/停顿替代', how: '让语气落在动作、呼吸或沉默上。', example: '不要过来！！ → 不要过来。她后退半步，后背抵住门。', caution: '动作要具体，不要写“很害怕”。' },
      { name: '改成短句', how: '情绪强时用短句承压，而不是叠标点。', example: '快走！！ → 走！', caution: '短句也要有上下文。' },
    ],
    checklist: ['这里真的需要感叹号吗？', '删掉一个读者还听得见吗？', '能不能用动作让情绪更重？'],
  },
  pov_mixed: {
    label: '视角标记',
    principle: '同一段叙述里第一人称和第三人称代词混着用，读者会不知道是谁在说。',
    moves: [
      { name: '定视角', how: '先确定这段是第几人称叙述：第一人称只写“我”所见所感，第三人称删掉叙述里的“我”。', example: '第一人称：我看着他把门关上。第三人称：他看着门关上。', caution: '引号内对白里的“我”不算混用。' },
      { name: '删多余代词', how: '把叙述里多余的我/他删掉，让句子自己站稳。', example: '我看见他走过来。 → 他走过来。', caution: '删完确认视角还清楚。' },
      { name: '加锚点', how: '在视角转换处明确换段或点明“她后来才知道”，别在一句里漂移。', example: '“我听见……。后来她才知道……”', caution: '全知视角要有意为之，不能滑来滑去。' },
    ],
    checklist: ['这段的视角人物是谁？', '“我”和“他/她”是不是指同一个人？', '对白里的“我”有没有被误算？'],
  },
  environment: {
    label: '环境描写',
    principle: '环境不是背景板：它要替人物说话——用光线、声音、天气、物件去映照或反衬人物此刻的处境和动作。',
    moves: [
      { name: '反衬', how: '让环境与人物的心境相反：人越慌，景越静；人越冷，屋里越暖。用落差把人物情绪推出来。', example: '原句（人物刚被拒绝，天很晴）→ 改：太阳照在台阶上，晒得人发亮，她站在那儿，把外套的扣子一颗颗扣好。', caution: '反衬要落在人物的动作上，别让环境自己唱独角戏。' },
      { name: '呼应', how: '让景物的动静映射人物的动作或情绪：风把门带上，对应他压下去的话；雨停了，对应她松开的手。', example: '原句（他攥紧了拳）→ 改：他把拳头攥紧，窗外的风把晾衣绳拉得笔直，一下一下地抖。', caution: '呼应不是比喻，别写成“像他的心情一样”。' },
      { name: '五感/细节', how: '把环境写到能摸到：光落在哪里、声音从哪里来、冷从哪道缝钻进来、空气里有什么味道。', example: '原句（天很黑）→ 改：楼道里的声控灯坏了，她数着台阶往上走，手指蹭过扶手上一层薄灰。', caution: '一两处具体的就够，别堆成景物清单。' },
      { name: '删', how: '砍掉和人物无关的景：不推动动作、不照应情绪、不提供信息的景物描写，整句删。', example: '原句（赶车前先写一段晚霞）→ 把晚霞压到一句，或直接删掉，让人物先动起来。', caution: '删之前确认这句景没有承担时间/地点的交代。' },
      { name: '嵌', how: '把人物动作嵌进景里，别分开写“环境一段、人物一段”：让人在景里做一件事。', example: '原句（雨很大。她很急。）→ 改：雨顺着伞骨往她肩膀上淌，她跑了两步，鞋里已经进水。', caution: '动作和环境要互相影响：环境改变人物的动作，动作也改变环境里的东西。' },
    ],
    checklist: ['这段环境是在替人物说话，还是只在报天气？', '删掉它，人物这场戏会不会变弱？', '环境里有没有一个能被看见/听见/摸到的具体东西？', '人物有没有和这个环境发生关系（动作、感受、改变）？'],
  },
  ai_flavor: {
    label: 'AI 味 / 金句腔',
    principle: '句子太像文案：三连排比、格言收尾、空泛大词，读着顺，细想没人这么说话——人物一开口像在替作者喊道理，活人气就没了。',
    moves: [
      { name: '拆排比', how: '三连短句只留一句最具体的，其余改成动作、废话或转折；排比不成立，口号腔就散了。', example: '原句：说好的日子，人家来取，我就在。→ 改：人家把表搁我这儿，是信我。日子应下了，人来了我不在，那成什么话。', caution: '别把排比改成另一种工整对仗（如“我不走，门不关”），那只是换个姿势喊口号。' },
      { name: '删总结句', how: '段尾、对白末自己冒出来的那道理，先整句删掉，读一遍看意思丢了没有；多半丢不了。', example: '原句：修好了，它还是它。→ 删掉，前面“坏了还有人想着修”已经说完了。', caution: '删完要补一个动作或停顿，别让段落硬生生断在半空。' },
      { name: '换口语（像老人的话）', how: '按人物身份改成他会说的口头话：短问句、反问、口癖（“哪能”“你说是不是”“那成什么话”），少用书面连接词。', example: '原句：真正重要的不是结果，而是等待。→ 改：等着吧，急也没用。', caution: '年龄、地域、文化程度要对得上；不能让老人说网络语，也不能让粗人说书面排比。' },
      { name: '加具体动作/物件', how: '让话从一个有身体的人嘴里出来：说话前他手在干嘛、眼睛看哪、手里攥着什么，写进去，话就落地了。', example: '原句：日子再难也要过下去。→ 改：老人把抹布搭在椅背上，“面煮多了。你多吃点。”', caution: '动作要跟这句话有关，别变成随手插进去的通用动作。' },
      { name: '改细节不喊道理', how: '把“命运/生活/答案”这类大词换成这把伞、这只表、这半袋米糕——读者自己会得出那个道理。', example: '原句：这就是生活。→ 改：汤洒了，他拿抹布擦，擦到一半笑了。', caution: '细节要独属于这个场景，别拿通用意象（雨、远方、落日）充数。' },
      { name: '留废话/口癖', how: '真人说话有起头、停顿、重复和没用的半句：加“那个”“你看”“怎么说呢”，允许一句话不完整。', example: '原句：我就在。→ 改：……反正我哪儿也不去。你让他们来吧。', caution: '口癖一两句就够，通篇“那个那个”会变成口头禅噪音。' },
      { name: '改问句或半截话', how: '把结论句改成反问、半截话或答非所问，让话停在没说尽的地方，别把道理讲满。', example: '原句：人总要学会告别。→ 改：门我锁了？……算了，你拿着钥匙吧。', caution: '半截话要能从上下文补全；读者补不上就是故弄玄虚。' },
    ],
    checklist: ['遮住人物名字，这句像他自己会说的话，还是像海报文案？', '把这句的道理删掉，情节少了什么吗？', '这一句里有没有一个能摸到的动作或物件？', '口气是不是全篇都一样顺、一样工整？'],
  },
};

const REWRITE_ALIASES = {
  long_sentence: ['长句'], sentence_rhythm: ['句长节奏', '节奏'], repeat_word: ['重复词'], repeat_char: ['重复字'],
  cliche: ['套话', '口水词', '套话/口水词'], modifier_density: ['形容词/副词密度', '形容词副词', '副词', '修饰词'], dialogue_ratio: ['对白占比', '对白'],
  long_paragraph: ['段落长度', '段落'], same_subject_run: ['连续同主语', '同主语', '主语'], synonym_repeat: ['同义重复', '近义词'],
  passive: ['被动句', '被动'], exclamation_run: ['感叹号连用', '感叹号'], pov_mixed: ['视角标记', '视角'],
  environment: ['环境描写', '环境', '景物', '景物描写', '以景衬人', '景'],
  ai_flavor: ['AI味', 'AI 味', 'ai味', 'ai 味', '金句', '格言', '口号', '金句腔', '文案腔'],
};

export function resolveRewriteCategory(category) {
  const raw = String(category ?? '').trim();
  if (!raw) return null;
  if (REWRITE_LIBRARY[raw]) return raw;
  const lower = raw.toLowerCase();
  if (REWRITE_LIBRARY[lower]) return lower;
  for (const [key, aliases] of Object.entries(REWRITE_ALIASES)) {
    if (raw === REWRITE_LIBRARY[key].label || aliases.includes(raw)) return key;
  }
  return null;
}

/* ───────────────────────── 服务 ───────────────────────── */

export function createWritingService({ dataDir }) {
  const root = path.resolve(String(dataDir ?? ''));
  if (!dataDir || !String(dataDir).trim()) throw coded('E_NO_DATA_DIR', '写作服务缺少 dataDir');

  const projectDir = (project) => path.join(root, 'writing', normalizeProject(project));
  const files = (project) => {
    const dir = projectDir(project);
    return {
      dir,
      style: path.join(dir, 'style.json'),
      outline: path.join(dir, 'outline.md'),
      bible: path.join(dir, 'bible.md'),
      checkLog: path.join(dir, 'check.log'),
      critiquesDir: path.join(dir, 'critiques'),
      ledger: path.join(dir, 'critiques', 'ledger.json'),
      progress: path.join(dir, 'critiques', 'progress.md'),
    };
  }

  function readLedger(project) {
    const f = files(project);
    const ledger = readJson(f.ledger, null);
    if (ledger && typeof ledger === 'object' && Array.isArray(ledger.rounds)) return ledger;
    return null;
  }

  function ledgerTotalsOf(ledger) {
    const totals = {};
    for (const d of CRITIQUE_DIMENSIONS) {
      const sum = (ledger?.rounds ?? []).reduce((acc, r) => acc + Number(r.counts?.byCategory?.[d.key] || 0), 0);
      if (sum) totals[d.key] = sum;
    }
    return totals;
  };

  function readStyleProfile(project) {
    const f = files(project);
    const profile = readJson(f.style, null);
    if (!profile || typeof profile !== 'object') {
      throw coded('E_NOT_FOUND', `项目「${normalizeProject(project)}」还没有文风档案：先调用 whale_write_style_learn`, `期望文件：${f.style}`);
    }
    return { ok: true, project: normalizeProject(project), path: f.style, profile, summary: profile.summary ?? [] };
  }

  function learnStyle({ project, text, path: pathInput, filePath }) {
    const source = resolveText({ text, path: pathInput, filePath });
    const profile = analyzeStyle(source.text, { sourceKind: source.source, sourcePath: source.path });
    if (!profile) throw argError('样文里没有可用句子（需要至少一句带标点或换行的文字）');
    const f = files(project);
    profile.project = normalizeProject(project);
    profile.updatedAt = new Date().toISOString();
    ensureDir(f.dir);
    atomicWrite(f.style, `${JSON.stringify(profile, null, 2)}\n`);
    return { ok: true, project: profile.project, path: f.style, profile, summary: profile.summary };
  }

  function createOutline({ project, genre, wordCount, chapterWords, title }) {
    const tpl = buildOutlineTemplate({ project: normalizeProject(project), genre, wordCount, chapterWords, title });
    const f = files(project);
    ensureDir(f.dir);
    atomicWrite(f.outline, tpl.markdown);
    return { ok: true, project: normalizeProject(project), path: f.outline, ...tpl };
  }

  function bibleAction({ project, action = 'show', section, name, fields, content }) {
    const f = files(project);
    const name0 = normalizeProject(project);
    const act = String(action ?? 'show').trim();
    const model = readBibleFile(f.bible, name0);
    if (act === 'show') {
      return {
        ok: true,
        project: name0,
        action: 'show',
        path: f.bible,
        exists: !!model,
        counts: model ? bibleCounts(model) : bibleCounts(emptyBible(name0)),
        model: model ?? emptyBible(name0),
        markdown: model ? fs.readFileSync(f.bible, 'utf8') : '',
      };
    }
    if (!['add', 'set', 'remove'].includes(act)) {
      throw argError('action 必须是 show / add / set / remove');
    }
    const key = normalizeSection(section);
    if (!key) throw argError('section 必须是 角色(characters) / 地点(locations) / 时间线(timeline) / 关系(relations) / 线索(clues)');
    const entryName = String(name ?? '').trim();
    if (!entryName) throw argError('缺少 name（条目名）');
    if (fields !== undefined && fields !== null && (typeof fields !== 'object' || Array.isArray(fields))) {
      throw argError('fields 必须是对象（字段名 → 值）');
    }
    const bible = model ?? emptyBible(name0);
    const list = bible.sections[key];
    const idx = list.findIndex((entry) => entry.name === entryName);
    if (act === 'add') {
      if (idx >= 0) throw coded('E_EXISTS', `「${SECTION_LABELS[key]}」里已经有「${entryName}」；要改请用 set`);
      list.push({ name: entryName, fields: normalizeFields(fields, content) });
    } else if (act === 'set') {
      const next = normalizeFields(fields, content);
      if (!Object.keys(next).length) throw argError('set 需要 fields（对象）或 content（字符串）');
      if (idx >= 0) list[idx].fields = { ...list[idx].fields, ...next };
      else list.push({ name: entryName, fields: next });
    } else {
      if (idx < 0) throw coded('E_NOT_FOUND', `「${SECTION_LABELS[key]}」里没有「${entryName}」`);
      list.splice(idx, 1);
    }
    bible.updatedAt = new Date().toISOString();
    ensureDir(f.dir);
    atomicWrite(f.bible, serializeBible(bible));
    return {
      ok: true,
      project: name0,
      action: act,
      section: key,
      sectionLabel: SECTION_LABELS[key],
      name: entryName,
      path: f.bible,
      counts: bibleCounts(bible),
      model: bible,
    };
  }

  function checkContinuity({ project, text, path: pathInput, filePath, names = [] }) {
    const source = resolveText({ text, path: pathInput, filePath });
    const name0 = normalizeProject(project);
    const f = files(name0);
    const raw = source.text.replace(/\r\n?/g, '\n').trim();
    const totalChars = charCount(raw);
    const bible = readBibleFile(f.bible, name0);
    const issues = [];
    const push = (rule, severity, message, evidence) => {
      issues.push({ rule, severity, message, ...(evidence ? { evidence } : {}) });
    };
    const chars = bible?.sections.characters ?? [];
    const knownNames = new Set();
    const aliasOwners = new Map();
    for (const c of chars) {
      knownNames.add(c.name);
      for (const alias of aliasesOf(c)) {
        knownNames.add(alias);
        if (!aliasOwners.has(alias)) aliasOwners.set(alias, new Set());
        aliasOwners.get(alias).add(c.name);
      }
    }

    /* 名字 */
    for (const c of chars) {
      const main = countOccurrences(raw, c.name);
      const aliases = aliasesOf(c);
      const usedAlias = aliases.filter((a) => countOccurrences(raw, a) > 0);
      if (main === 0) {
        if (usedAlias.length) {
          push('name', 'warn', `角色「${c.name}」正文里只出现别名「${usedAlias.join('、')}」，正名没出现（检查名称是否一致）`);
        } else {
          push('name', 'info', `设定角色「${c.name}」正文里没出现`);
        }
      }
    }
    for (const [alias, owners] of aliasOwners) {
      if (owners.size > 1) push('name', 'warn', `别名「${alias}」同时属于多个角色：${[...owners].join('、')}`);
    }
    for (const rawName of Array.isArray(names) ? names : []) {
      const nm = String(rawName ?? '').trim();
      if (!nm) continue;
      if (!knownNames.has(nm)) push('name', 'warn', `检查名单里的名字「${nm}」没登记到设定集（bible.md 角色）`);
      if (countOccurrences(raw, nm) === 0) push('name', 'info', `检查名单里的名字「${nm}」正文里没出现`);
    }

    /* 时间线 */
    const timeline = bible?.sections.timeline ?? [];
    const hits = [];
    for (const entry of timeline) {
      const keyword = String(entry.fields?.['关键词'] || entry.fields?.['事件'] || entry.name || '').trim();
      if (!keyword) continue;
      const pos = raw.indexOf(keyword);
      if (pos >= 0) hits.push({ entry, keyword, pos });
    }
    for (let i = 1; i < hits.length; i += 1) {
      if (hits[i].pos < hits[i - 1].pos) {
        push(
          'timeline',
          'warn',
          `时间线顺序和设定不符：「${hits[i].entry.name}·${hits[i].keyword}」在正文里出现在「${hits[i - 1].entry.name}·${hits[i - 1].keyword}」之前`,
          `${hits[i].entry.name}@${hits[i].pos} < ${hits[i - 1].entry.name}@${hits[i - 1].pos}`,
        );
      }
    }
    let prevDay = null;
    let prevDayEntry = '';
    for (const entry of timeline) {
      const day = dayNumber(entry.fields?.['时间']);
      if (day === null) continue;
      if (prevDay !== null && day < prevDay) {
        push('timeline', 'warn', `设定时间线倒退：「${entry.name}」在第 ${day} 天，早于前一条「${prevDayEntry}」的第 ${prevDay} 天`);
      }
      prevDay = day;
      prevDayEntry = entry.name;
    }

    /* 线索 */
    for (const clue of bible?.sections.clues ?? []) {
      const keyword = String(clue.fields?.['关键词'] || clue.name || '').trim();
      const count = countOccurrences(raw, keyword);
      const status = String(clue.fields?.['状态'] ?? '').trim();
      if (/已回收|回收完成|已揭晓|已解决/.test(status)) {
        if (count < 2) push('clue', 'warn', `线索「${clue.name}」标记「${status}」，但关键词「${keyword}」正文只出现 ${count} 次（回收场景可能缺失）`);
      } else if (/埋设|未回收|待回收|待揭晓/.test(status)) {
        if (count === 0) push('clue', 'info', `线索「${clue.name}」标记「${status}」，但关键词「${keyword}」正文没出现`);
      }
      const bury = chapterNumber(clue.fields?.['埋设章']);
      const recover = chapterNumber(clue.fields?.['回收章']);
      if (bury !== null && recover !== null && recover < bury) {
        push('clue', 'error', `线索「${clue.name}」回收章（${recover}）早于埋设章（${bury}）`);
      }
    }

    /* 关系 */
    const relationMap = new Map();
    for (const rel of bible?.sections.relations ?? []) {
      const type = String(rel.fields?.['类型'] ?? rel.fields?.['关系'] ?? '').trim();
      if (!type) continue;
      // 长的箭头写法放前面：否则 "A --> B" 会先被 "->" 吃掉，切成 "A -" 和 "B"
      const parts = rel.name.split(/\s*(?:-->|—>|->|→|到|与)\s*/).map((s) => s.trim()).filter(Boolean);
      if (parts.length !== 2) continue;
      const pair = [...parts].sort().join(' ↔ ');
      const prev = relationMap.get(pair);
      if (prev && prev.type !== type) {
        push('relation', 'warn', `关系冲突：${pair} 同时写成「${prev.type}」和「${type}」`);
      } else if (!prev) {
        relationMap.set(pair, { type, name: rel.name });
      }
    }

    /* 写 check.log */
    ensureDir(f.dir);
    const stamp = new Date().toISOString();
    const logLines = [
      `[${stamp}] check · project=${name0} · source=${source.source} · chars=${totalChars} · issues=${issues.length}`,
      ...issues.map((i) => `- [${i.severity}][${i.rule}] ${i.message}`),
      '',
    ].join('\n');
    fs.appendFileSync(f.checkLog, logLines, 'utf8');
    const counts = {
      error: issues.filter((i) => i.severity === 'error').length,
      warn: issues.filter((i) => i.severity === 'warn').length,
      info: issues.filter((i) => i.severity === 'info').length,
    };
    const modelRequests = [
      {
        kind: 'continuity_review',
        purpose: '语义级连续性（事实矛盾、人物动机、伏笔是否合理）规则判不了，交给主会话判断',
        input: { project: name0, chars: totalChars, bible: briefBible(bible), issues },
        expected: { issues: [{ type: 'contradiction|foreshadow|motivation|other', quote: '原句', reason: '为什么冲突' }] },
        note: 'whale_write_check 不调用模型；请主会话按这段请求判断，不要当作已确认的结论',
      },
    ];
    return {
      ok: true,
      project: name0,
      path: f.checkLog,
      source: source.source,
      chars: totalChars,
      issues,
      counts,
      modelRequests,
    };
  }

  function critique({ project, text, path: pathInput, filePath, top = 3, label = '', semantic, ignoreWords, minChars, maxChars, targetChars }) {
    const source = resolveText({ text, path: pathInput, filePath });
    const name0 = normalizeProject(project);
    const f = files(name0);
    const raw = source.text.replace(/\r\n?/g, '\n').trim();
    const ledger = readLedger(name0) ?? { version: 1, project: name0, updatedAt: '', rounds: [] };
    const round = ledger.rounds.length + 1;
    const result = critiqueText(raw, { topN: top, ignoreWords, minChars, maxChars, targetChars, semantic });
    const createdAt = new Date().toISOString();
    const prev = ledger.rounds[ledger.rounds.length - 1] ?? null;
    const compact = (s) => String(s ?? '').replace(/\s+/g, '');
    const rawNoSpace = compact(raw);
    const prevCounts = prev?.counts?.byCategory ?? {};
    const resolvedFromPrevious = (prev?.top ?? []).map((t) => {
      const quoteKey = compact(t.quote);
      const still = quoteKey !== '' && rawNoSpace.includes(quoteKey);
      const before = Number(prevCounts[t.category] ?? 0);
      const after = Number(result.counts.byCategory[t.category] ?? 0);
      if (still) {
        if (after < before) {
          return { category: t.category, label: t.label, quote: t.quote, status: '已减轻', basis: `原句仍在；「${t.label}」计数 ${before}→${after}`, previousCount: before, currentCount: after };
        }
        return { category: t.category, label: t.label, quote: t.quote, status: '仍存在', basis: `原句仍在；「${t.label}」计数 ${before}→${after}，未减少`, previousCount: before, currentCount: after };
      }
      const note = after > 0 && after >= before ? '（同类未减少，留意是否只换了句子）' : '';
      return { category: t.category, label: t.label, quote: t.quote, status: '已改写', basis: `原句不在本轮文本里；「${t.label}」计数 ${before}→${after}${note}`, previousCount: before, currentCount: after };
    });
    const labelText = String(label ?? '').trim();
    ledger.project = name0;
    ledger.rounds.push({
      round,
      createdAt,
      source: source.source,
      label: labelText,
      chars: result.chars,
      sentences: result.sentences,
      paragraphs: result.paragraphs,
      length: result.length,
      counts: result.counts,
      top: result.top.map(({ category, label: l, severity, quote, message }) => ({ category, label: l, severity, quote, message })),
      pending: result.pending.map((p) => ({
        key: p.key, label: p.label, status: p.status,
        ...(p.verdict ? { verdict: p.verdict } : {}),
        ...(p.note ? { note: p.note } : {}),
        ...(p.issue ? { issue: p.issue } : {}),
        ...(p.suggestion ? { suggestion: p.suggestion } : {}),
      })),
      resolvedFromPrevious,
    });
    ledger.updatedAt = createdAt;
    const markdown = renderCritiqueMarkdown({
      project: name0,
      round,
      createdAt,
      source: source.source,
      label: labelText,
      result,
      resolvedFromPrevious,
      ledgerTotals: ledgerTotalsOf(ledger),
    });
    ensureDir(f.critiquesDir);
    const reportPath = path.join(f.critiquesDir, `round-${round}.md`);
    atomicWrite(reportPath, markdown);
    atomicWrite(f.ledger, `${JSON.stringify(ledger, null, 2)}\n`);
    const remainingPending = result.pending.filter((p) => p.status === '【待评】');
    const modelRequests = remainingPending.length ? [{
      kind: 'critique_semantic',
      purpose: '机械层规则查不到的语义问题（人物动机 / 场景 / 结构 / 逻辑硬伤），由主会话补评【待评】',
      input: {
        project: name0,
        round,
        chars: result.chars,
        reportPath,
        top: result.top,
        pending: remainingPending.map((p) => ({ key: p.key, label: p.label, question: p.checklist })),
      },
      expected: {
        semanticIssues: [{ dimension: 'motivation|scene|structure|logic', quote: '原句', reason: '为什么是问题', suggestion: '怎么改' }],
        verdict: '通过 / 还需一轮',
      },
      note: 'whale_write_critique 不调用模型；语义层未经主会话评过的，一律是【待评】。补评后用 semantic 入参回写（落 ledger 与 round-n.md）。',
    }] : [];
    return {
      ok: true,
      project: name0,
      round,
      path: reportPath,
      ledgerPath: f.ledger,
      createdAt,
      source: source.source,
      chars: result.chars,
      length: result.length,
      counts: result.counts,
      dimensions: result.dimensions,
      pending: result.pending,
      semantic: result.semantic,
      issues: result.issues,
      top: result.top,
      resolvedFromPrevious,
      modelRequests,
      next: {
        rewriteHint: 'whale_write_rewrite_hint({ category, quote })',
        rerun: '改完再跑 whale_write_critique（自动进入下一轮）',
        progress: 'whale_write_progress({ project })',
      },
    };
  }

  function rewriteHint({ category, quote }) {
    if (!(typeof category === 'string' && category.trim())) {
      return {
        ok: true,
        categories: Object.entries(REWRITE_LIBRARY).map(([key, lib]) => ({ key, label: lib.label, principle: lib.principle })),
        note: '用 category 取该类的改法清单；再给 quote（原句）可生成给主会话的 rewrite_suggestion 请求',
      };
    }
    const key = resolveRewriteCategory(category);
    if (!key) {
      const available = Object.keys(REWRITE_LIBRARY).join(' / ');
      throw argError(`不认识的类别：${category}`, `可用类别：${available}（也支持中文名，如 长句 / 套话 / 视角）`);
    }
    const lib = REWRITE_LIBRARY[key];
    const q = typeof quote === 'string' ? quote.trim().slice(0, 300) : '';
    const modelRequests = q
      ? [{
          kind: 'rewrite_suggestion',
          purpose: '按规则库给原句 2–3 种改法和“为什么更强”',
          input: { category: key, label: lib.label, quote: q, moves: lib.moves.map((m) => m.name), checklist: lib.checklist },
          expected: {
            suggestions: [{ text: '改写后的句子', move: '用了哪一招', whyStronger: '为什么更强（对照原句的毛病说）' }],
            note: '给 2–3 种，不改变原意和视角；只改这一句或必要时拆成几句',
          },
          note: 'whale_write_rewrite_hint 不调用模型；由主会话给出改法示范，再回到 whale_write_critique 复核',
        }]
      : [];
    return {
      ok: true,
      category: key,
      label: lib.label,
      principle: lib.principle,
      moves: lib.moves,
      checklist: lib.checklist,
      ...(q ? { quote: q, modelRequests } : { modelRequests, tip: '给 quote（原句）可生成 rewrite_suggestion 请求；不给则只返回规则库' }),
    };
  }

  function progress({ project }) {
    const name0 = normalizeProject(project);
    const f = files(name0);
    const ledger = readLedger(name0);
    if (!ledger || !ledger.rounds.length) {
      throw coded('E_NOT_FOUND', `项目「${name0}」还没有写作体检记录：先调用 whale_write_critique`, `期望文件：${f.ledger}`);
    }
    const rounds = [...ledger.rounds].sort((a, b) => Number(a.round) - Number(b.round));
    const categories = [];
    for (const dim of CRITIQUE_DIMENSIONS) {
      const series = rounds.map((r) => ({ round: r.round, count: Number(r.counts?.byCategory?.[dim.key] || 0) }));
      const appearances = series.filter((s) => s.count > 0);
      if (!appearances.length) continue;
      let seen = false;
      let gap = false;
      let recurrences = 0;
      for (const s of series) {
        if (s.count > 0) {
          if (seen && gap) recurrences += 1;
          seen = true;
          gap = false;
        } else if (seen) {
          gap = true;
        }
      }
      categories.push({
        key: dim.key,
        label: dim.label,
        firstRound: appearances[0].round,
        lastRound: appearances[appearances.length - 1].round,
        appearanceRounds: appearances.map((s) => s.round),
        countsByRound: Object.fromEntries(series.map((s) => [String(s.round), s.count])),
        total: appearances.reduce((acc, s) => acc + s.count, 0),
        recurrences,
        recurring: recurrences > 0,
      });
    }
    const curve = rounds.map((r) => {
      const total = Number(r.counts?.total || 0);
      const resolved = (r.resolvedFromPrevious ?? []).filter((x) => /已改写/.test(x.status)).length;
      const still = (r.resolvedFromPrevious ?? []).filter((x) => /仍存在/.test(x.status)).length;
      const reduced = (r.resolvedFromPrevious ?? []).filter((x) => /已减轻/.test(x.status)).length;
      return {
        round: r.round,
        createdAt: r.createdAt,
        chars: r.chars,
        total,
        per1000: r.chars ? round1((total / r.chars) * 1000) : 0,
        byCategory: r.counts?.byCategory ?? {},
        bySeverity: r.counts?.bySeverity ?? {},
        resolvedFromPrevious: resolved,
        reducedFromPrevious: reduced,
        stillPresent: still,
      };
    });
    const last = rounds[rounds.length - 1];
    const previousTop = last.resolvedFromPrevious ?? [];
    const firstCurve = curve[0];
    const latestCurve = curve[curve.length - 1];
    let trend;
    if (rounds.length < 2) {
      trend = { direction: 'new', label: '首轮', note: '只有一轮体检；改完再审一轮，才看得出变化。' };
    } else {
      const base = firstCurve.per1000 || 0;
      const now = latestCurve.per1000 || 0;
      const ratio = base > 0 ? now / base : now > 0 ? 99 : 1;
      if (ratio <= 0.8) trend = { direction: 'improving', label: '进步', note: `问题密度从 ${base}/千字 降到 ${now}/千字（${Math.round((1 - ratio) * 100)}%）` };
      else if (ratio < 1) trend = { direction: 'slight', label: '略有好转', note: `问题密度 ${base} → ${now}/千字` };
      else if (ratio === 1) trend = { direction: 'steady', label: '持平', note: `问题密度保持 ${now}/千字` };
      else trend = { direction: 'worse', label: '密度上升', note: `问题密度 ${base} → ${now}/千字，先看复发项和 Top 是否真改了` };
    }
    const generatedAt = new Date().toISOString();
    const markdown = renderProgressMarkdown({ project: name0, rounds, categories, curve, previousTop, trend, generatedAt });
    ensureDir(f.critiquesDir);
    atomicWrite(f.progress, markdown);
    return {
      ok: true,
      project: name0,
      path: f.progress,
      ledgerPath: f.ledger,
      roundCount: rounds.length,
      rounds: rounds.map((r) => ({ round: r.round, createdAt: r.createdAt, chars: r.chars, counts: r.counts })),
      categories,
      recurrences: categories.filter((c) => c.recurring),
      previousTop,
      curve,
      trend,
      markdown,
    };
  }

  function polish({ project, text, path: pathInput, filePath, limit = 20, ignoreWords }) {
    const source = resolveText({ text, path: pathInput, filePath });
    const name0 = normalizeProject(project);
    const f = files(name0);
    const saved = readJson(f.style, null);
    const hasStyle = !!(saved && typeof saved === 'object');
    const profile = hasStyle ? saved : {};
    const raw = source.text.replace(/\r\n?/g, '\n').trim();
    const totalChars = charCount(raw);
    const sentences = splitSentences(raw);
    const paragraphs = paragraphList(raw);
    const items = [];
    const add = (item) => items.push(item);
    const p = profile.sentence ?? {};
    const styleMean = Number(p.mean) || 0;
    const p90 = Number(p.p90) || 30;
    const longThreshold = hasStyle ? Math.max(p90 * 1.25, 25) : LONG_SENTENCE_THRESHOLD;

    // 句长
    sentences.forEach((s, i) => {
      const len = charCount(s);
      if (len > longThreshold) {
        add({
          rule: 'long_sentence', severity: 'warn', sentenceIndex: i + 1, quote: s.slice(0, 120),
          reason: hasStyle
            ? `句长 ${len} 字，超过文风档案 P90（${p90} 字）的 1.25 倍`
            : `句长 ${len} 字，超过通用阈值 ${longThreshold} 字（没有文风档案，按通用规则）`,
        });
      }
    });
    // 连续短句
    for (let i = 0; i < sentences.length;) {
      let j = i;
      while (j < sentences.length && charCount(sentences[j]) <= 6) j += 1;
      const run = j - i;
      if (run >= 3) {
        add({
          rule: 'short_run', severity: 'info', sentenceIndex: i + 1, quote: sentences.slice(i, j).join('').slice(0, 120),
          reason: hasStyle
            ? `连续 ${run} 句都在 6 字以内，节奏偏碎（档案句长均值 ${styleMean} 字）`
            : `连续 ${run} 句都在 6 字以内，节奏偏碎（没有文风档案，按通用规则）`,
        });
        i = j;
      } else {
        i += 1;
      }
    }
    // 重复字
    sentences.forEach((s, i) => {
      const m = s.match(/([的了是在我他她你就也又很不和把被着过地得])\1/);
      if (m) add({ rule: 'repeat_char', severity: 'warn', sentenceIndex: i + 1, quote: s.slice(0, 120), reason: `出现重复字「${m[1]}${m[1]}」` });
    });
    // 叹号偏多
    const exPer1000 = totalChars ? ((countOccurrences(raw, '！') + countOccurrences(raw, '!')) / totalChars) * 1000 : 0;
    const styleEx = Number(profile.punctuation?.exclamationPer1000) || 0;
    const exThreshold = hasStyle ? Math.max(styleEx * 2.5, 3) : 5;
    if (exPer1000 > exThreshold) {
      const s = sentences.find((x) => /[！!]/.test(x)) || sentences[0];
      if (s) {
        add({
          rule: 'exclamation', severity: 'info', sentenceIndex: sentences.indexOf(s) + 1, quote: s.slice(0, 120),
          reason: hasStyle
            ? `叹号密度 ${round1(exPer1000)} 个/千字，高于档案（${round1(styleEx)} 个/千字）`
            : `叹号密度 ${round1(exPer1000)} 个/千字，超过通用阈值（5 个/千字；没有文风档案）`,
        });
      }
    }
    // 高频词密度（与 critique 的 repeat_word 同一套过滤：边界 + 覆盖 + ignoreWords）
    const styleTop = new Map((profile.words?.top ?? []).map((w) => [w.word, w.count]));
    const styleChars = Number(profile.source?.chars) || 0;
    for (const w of findRepeatedWords(raw, { ignoreWords, minCount: 3 }).slice(0, 5)) {
      const styleCount = styleTop.get(w.word);
      const curRate = totalChars ? (w.count / totalChars) * 1000 : 0;
      const styleRate = styleCount && styleChars ? (styleCount / styleChars) * 1000 : 0;
      if (!styleCount || curRate > styleRate * 3) {
        const s = sentences.find((x) => x.includes(w.word));
        if (s) {
          add({
            rule: 'word_density',
            severity: 'info',
            sentenceIndex: sentences.indexOf(s) + 1,
            quote: s.slice(0, 120),
            reason: styleCount
              ? `「${w.word}」密度 ${round1(curRate)} 个/千字，高于档案（${round1(styleRate)}）的 3 倍以上`
              : hasStyle
                ? `「${w.word}」在本段出现 ${w.count} 次，档案高频词里没有`
                : `「${w.word}」在本段出现 ${w.count} 次（通用规则：重复 ≥3 次；没有文风档案）`,
          });
        }
      }
    }
    // 对白占比
    const d = dialogueStats(raw, totalChars, paragraphs, sentences);
    const profileDialogue = Number(profile.dialogue?.ratio);
    if (hasStyle && Number.isFinite(profileDialogue) && Math.abs(d.ratio - profileDialogue) > 0.25) {
      const s = sentences.find((x) => /[“”「」『』"]/.test(x)) || sentences[0];
      if (s) add({ rule: 'dialogue_ratio', severity: 'info', quote: s.slice(0, 120), reason: `对白占比 ${(d.ratio * 100).toFixed(1)}%，档案为 ${(profileDialogue * 100).toFixed(1)}%` });
    }
    // 人称
    const person = personStats(raw, totalChars);
    const stylePerson = profile.person?.dominant;
    const totalPronouns = person.groups.first + person.groups.second + person.groups.third;
    if (hasStyle && stylePerson && person.dominant && stylePerson !== person.dominant && totalPronouns >= 5) {
      const words = PRONOUN_TABLE.filter(([, g]) => g === person.dominant).map(([w]) => w);
      const s = sentences.find((x) => words.some((w) => x.includes(w))) || sentences[0];
      if (s) add({ rule: 'person', severity: 'info', quote: s.slice(0, 120), reason: `本段是${PERSON_LABELS[person.dominant]}为主，档案是${PERSON_LABELS[stylePerson]}` });
    }
    // 句长均值
    if (hasStyle && styleMean) {
      const curMean = numericStats(sentences.map((s) => charCount(s))).mean;
      if (Math.abs(curMean - styleMean) / styleMean > 0.35 && Math.abs(curMean - styleMean) > 5) {
        const s = sentences[0];
        if (s) add({ rule: 'sentence_mean', severity: 'info', quote: s.slice(0, 120), reason: `句长均值 ${curMean} 字，档案 ${styleMean} 字` });
      }
    }

    items.sort((a, b) => ((a.sentenceIndex ?? 0) - (b.sentenceIndex ?? 0)) || (a.rule.localeCompare(b.rule)));
    const maxItems = Math.max(1, Math.min(50, Math.round(Number(limit) || 20)));
    const cut = items.slice(0, maxItems);
    const modelRequests = cut.length
      ? [{
          kind: 'polish_rewrite',
          purpose: '按清单里的理由改写引句；工具只给清单，不改原文',
          input: { project: name0, items: cut.map(({ rule, quote, reason }) => ({ rule, quote, reason })) },
          expected: '逐条给出引句的改写版本和改动说明；不要改没列出的句子',
        }]
      : [];
    return {
      ok: true,
      project: name0,
      path: hasStyle ? f.style : null,
      style: {
        used: hasStyle,
        path: hasStyle ? f.style : null,
        note: hasStyle ? '按文风档案（可选）润色' : '没有文风档案，按通用规则润色（whale_write_style_learn 是可选的）',
      },
      thresholds: {
        long_sentence: longThreshold,
        long_sentence_default: LONG_SENTENCE_THRESHOLD,
      },
      source: source.source,
      chars: totalChars,
      sentences: sentences.length,
      itemCount: items.length,
      returned: cut.length,
      items: cut,
      modelRequests,
      note: '工具只给润色清单（引原句 + 理由），不直接改写正文',
    };
  }

  return {
    dataDir: root,
    projectDir,
    files,
    analyzeStyle,
    learnStyle,
    readStyleProfile,
    createOutline,
    bibleAction,
    checkContinuity,
    polish,
    critique,
    rewriteHint,
    progress,
    readLedger,
  };
}
