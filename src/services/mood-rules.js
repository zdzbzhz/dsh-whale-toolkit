/**
 * 情绪规则层：词表/耦合/衰减/纯函数（无 IO、无状态）。
 * 由 src/services/mood.js 导入并原样再导出，对外导出路径不变。
 */

export const EMOTION_GROUPS = ['暖', '亲近', '酸/负', '自己错'];

export const EMOTIONS = [
  { id: '开心', group: '暖', polarity: 1 },
  { id: '安心', group: '暖', polarity: 1 },
  { id: '得意', group: '暖', polarity: 1 },
  { id: '好奇', group: '暖', polarity: 1 },
  { id: '心疼', group: '暖', polarity: -1 },
  { id: '黏人', group: '亲近', polarity: 1 },
  { id: '害羞', group: '亲近', polarity: 1 },
  { id: '心动', group: '亲近', polarity: 1 },
  { id: '委屈', group: '酸/负', polarity: -1 },
  { id: '低落', group: '酸/负', polarity: -1 },
  { id: '吃醋', group: '酸/负', polarity: -1 },
  { id: '炸毛', group: '酸/负', polarity: -1 },
  { id: '担心', group: '酸/负', polarity: -1 },
  { id: '心虚', group: '自己错', polarity: -1 },
  { id: '慌', group: '自己错', polarity: -1 },
];

export const EMOTION_IDS = EMOTIONS.map((e) => e.id);
export const EMOTION_POLARITY = Object.fromEntries(EMOTIONS.map((e) => [e.id, e.polarity]));

export const ENERGY_LEVELS = ['困', '一般', '精神'];

export const CUES = ['被夸', '被哄', '被冷落', '被凶', '做错事', '心虚被补好', '被回应', '被忽略'];

export const CUE_DEFAULT_EMOTION = {
  被夸: '开心',
  被哄: '安心',
  被冷落: '委屈',
  被凶: '炸毛',
  做错事: '心虚',
  心虚被补好: '安心',
  被回应: '开心',
  被忽略: '委屈',
};

/** 情绪触发连锁：[目标, 比例]（比例相对主涨幅；负值表示下降）。 */
export const EMOTION_COUPLING = {
  开心: [['低落', -0.5]],
  安心: [
    ['慌', -0.5],
    ['担心', -0.5],
  ],
  吃醋: [
    ['安心', -0.5],
    ['黏人', 0.5],
  ],
  担心: [['黏人', 0.5]],
  心虚: [
    ['慌', 0.5],
    ['得意', -0.3],
  ],
  炸毛: [
    ['委屈', 0.5],
    ['黏人', -0.5],
  ],
};

/** 场景 cue 的连锁：[目标, 比例]（比例相对基础增量；主情绪本身跳过）。 */
export const CUE_COUPLING = {
  被夸: [
    ['开心', 0.8],
    ['得意', 0.8],
    ['低落', -0.4],
  ],
  被哄: [
    ['委屈', -1.2],
    ['炸毛', -1.2],
    ['安心', 0.8],
  ],
  被冷落: [
    ['委屈', 0.8],
    ['黏人', 0.6],
  ],
  被凶: [
    ['炸毛', 0.8],
    ['委屈', 0.6],
    ['黏人', -0.5],
  ],
  做错事: [
    ['心虚', 0.8],
    ['慌', 0.6],
    ['得意', -0.3],
  ],
  心虚被补好: [
    ['心虚', -1.2],
    ['安心', 0.8],
  ],
  被回应: [],
  被忽略: [],
};

export const DEFAULTS = {
  enabled: true,
  threshold: 3,
  primaryHigh: 7,
  decayPerHour: 1,
  sleepDrop: 0.3,
  sleepGapHours: 6,
  smallBase: 2,
  bigBase: 4,
  max: 10,
  clingThreshold: 6,
  proactiveClung: 6,
  memoryColor: true,
  memoryTopic: '情绪事',
  memoryWeight: 0.3,
  readback: false,
  readbackLimit: 4,
  readbackChars: 300,
  writeBehaviorFile: true,
  behaviorFile: '',
  refreshMinutes: 5,
  behavior: {
    baseMaxChars: 90,
    baseMaxBubbles: 4,
    msPerChar: 200,
    minDelayMs: 900,
    maxDelayMs: 5500,
    firstDelayMs: 800,
  },
};

/* ---------- 纯函数 ---------- */

export function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

export function clampNum(n, lo, hi) {
  return Math.min(hi, Math.max(lo, Number(n)));
}

export function blankValues() {
  const out = {};
  for (const id of EMOTION_IDS) out[id] = 0;
  return out;
}

export function normalizeValues(raw) {
  const out = blankValues();
  if (!raw || typeof raw !== 'object') return out;
  for (const id of EMOTION_IDS) {
    const n = Number(raw[id]);
    if (Number.isFinite(n)) out[id] = round1(clampNum(n, 0, 10));
  }
  return out;
}

/** 边际递减：越接近上限越难涨。 */
export function diminish(base, current, max = 10) {
  const room = Math.max(0, max - Number(current || 0));
  if (room <= 0) return 0;
  return Number(base) * Math.pow(Math.min(1, room / max), 0.7);
}

export function isNight(ms) {
  const h = new Date(Number(ms)).getHours();
  return h >= 23 || h < 7;
}

/** 一段间隔后的衰减：久无对话/跨入夜间 → 睡一觉（× (1−sleepDrop)，精力回精神）；否则线性 − decayPerHour × 小时。 */
export function decayValues(values, from, to, cfg = {}) {
  const v = normalizeValues(values);
  const gapMs = Math.max(0, Number(to) - Number(from));
  if (!(gapMs >= 60_000)) return { values: v, energy: null, kind: 'none', hours: 0 };
  const hours = gapMs / 3_600_000;
  const sleepGap = Math.max(0.5, Number(cfg.sleepGapHours ?? DEFAULTS.sleepGapHours));
  const sleep = hours >= sleepGap || (hours >= 1 && isNight(to) && !isNight(from));
  if (sleep) {
    const drop = clampNum(cfg.sleepDrop ?? DEFAULTS.sleepDrop, 0, 1);
    for (const id of EMOTION_IDS) v[id] = round1(v[id] * (1 - drop));
    return { values: v, energy: '精神', kind: 'sleep', hours };
  }
  const drop = Math.max(0, Number(cfg.decayPerHour ?? DEFAULTS.decayPerHour)) * hours;
  if (drop > 0) for (const id of EMOTION_IDS) v[id] = round1(Math.max(0, v[id] - drop));
  return { values: v, energy: null, kind: 'hour', hours };
}

/** 超过阈值的情绪，按分值从高到低（同分按词表顺序）。 */
export function topEmotions(values, threshold = 3) {
  return EMOTION_IDS.map((id) => ({ id, value: round1(Number(values?.[id]) || 0) }))
    .filter((x) => x.value >= threshold)
    .sort((a, b) => b.value - a.value || EMOTION_IDS.indexOf(a.id) - EMOTION_IDS.indexOf(b.id));
}

export function energyUp(tier) {
  const index = ENERGY_LEVELS.indexOf(tier);
  return ENERGY_LEVELS[Math.min(ENERGY_LEVELS.length - 1, Math.max(0, index < 0 ? 1 : index + 1))];
}

export function energyDown(tier) {
  const index = ENERGY_LEVELS.indexOf(tier);
  return ENERGY_LEVELS[Math.max(0, (index < 0 ? 1 : index) - 1)];
}

/** 发送层协议：emoji 档位语义（0 不加 / 1 正常不追加不删 / 2 多些可追加轻量颜文字）。 */
export const EMOJI_LEVEL_MEANINGS = Object.freeze({
  0: '不加颜文字/语气词',
  1: '正常（发送层不追加也不删）',
  2: '多些（发送层可给纯文字气泡追加轻量颜文字）',
});

/** 发送层协议：proactive 只表示「允许主动开口」的意图；鲸鱼工具箱自己不发送消息。 */
export function canProactiveOpen(behavior) {
  return !!(behavior && behavior.enabled !== false && behavior.proactive === true);
}

export function jsonOr(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}
