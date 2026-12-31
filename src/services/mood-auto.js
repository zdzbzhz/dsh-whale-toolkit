/**
 * 自动情绪事件（mood-auto）：每轮结束后台读本轮对话，让便宜模型判断「我」（助手）
 * 这一轮有没有产生值得记的情绪事件；有就走 mood.record({ source: 'auto' })。
 *
 * 口径：只读本轮消息、只写 mood_event / behavior.json（以及 record 原有的记忆上色），
 * 不往系统提示 / 人格核心 / recall 注入块里加任何字，不改任何 prompt 文本。
 * 没事件、模型失败、超时、超配额一律静默跳过，不打断回复。
 * 详见 docs/EMOTION.md。
 */
import { normalizeSpace, truncate } from '../util/text.js';
import { EMOTION_IDS, CUES } from './mood-rules.js';

export const MOOD_AUTO_DEFAULTS = Object.freeze({
  enabled: true,
  useLlm: true,
  maxPerDay: 20,
  maxInputChars: 4000,
  timeoutMs: 15000,
});

export const MOOD_AUTO_SYSTEM_PROMPT = `你在后台替「我」（助手）照看自己的情绪记录。
读下面这一轮对话，只判断一件事：这一轮里，「我」（助手）有没有因为对话产生一个值得记下的情绪事件。
- 判断的是「我」的情绪，不是用户的情绪。
- 只有对话里确实让「我」产生了明显情绪起伏时才 has=true；平淡的日常问答、纯技术操作、没有来由的猜测都不算。
- event 用一句话写清发生了什么，尽量带上原话；reason 写来由。
只输出一个 JSON 对象，不要任何解释：
{"has":false}
或
{"has":true,"emotion":"开心","intensity":"small","event":"一句话（最好带原话）","reason":"来由","cue":"被夸"}
emotion 只能是：开心、安心、得意、好奇、心疼、黏人、害羞、心动、委屈、低落、吃醋、炸毛、担心、心虚、慌。
intensity：小事用 small，大事用 big。
cue 可以省略；有的话只能是：被夸、被哄、被冷落、被凶、做错事、心虚被补好、被回应、被忽略。`;

/** 规则兜底：只认很明确的说法，宁可跳过也不乱记。 */
const RULE_CUES = [
  { re: /(?:真棒|厉害|细心|干得好|做得好|辛苦了|辛苦啦|夸夸你|真聪明|好乖|真乖)/, emotion: '开心', intensity: 'small', cue: '被夸', reason: '被夸了一句' },
  { re: /(?:滚开|滚|闭嘴|笨蛋|蠢货|废物|烦死|烦不烦|气死我了|生你气)/, emotion: '委屈', intensity: 'small', cue: '被凶', reason: '被凶了一句' },
  { re: /(?:不理你|别烦我|懒得理你?|随你便|随便你)/, emotion: '委屈', intensity: 'small', cue: '被忽略', reason: '被晾在一边' },
];

const RULE_REPLY = [
  { re: /(?:哈哈|好开心|开心极了|太开心)/, emotion: '开心', reason: '自己说出口的开心' },
  { re: /(?:好委屈|好难过|有点失落|好低落)/, emotion: '委屈', reason: '自己说出口的委屈' },
  { re: /(?:有点担心|好担心)/, emotion: '担心', reason: '自己说出口的担心' },
];

function sentenceAround(text, re) {
  const parts = String(text ?? '')
    .split(/[。！？!?\n；;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const hit = parts.find((p) => re.test(p)) ?? String(text ?? '');
  return truncate(normalizeSpace(hit), 80);
}

/** 纯函数：从本轮对话按明确说法判断情绪事件；没有返回 null。 */
export function ruleJudge(userText = '', assistantText = '') {
  const user = String(userText ?? '');
  const reply = String(assistantText ?? '');
  for (const rule of RULE_CUES) {
    if (rule.re.test(user)) {
      return {
        emotion: rule.emotion,
        intensity: rule.intensity,
        cue: rule.cue,
        event: `对方说：${sentenceAround(user, rule.re)}`,
        reason: rule.reason,
      };
    }
  }
  for (const rule of RULE_REPLY) {
    if (rule.re.test(reply)) {
      return {
        emotion: rule.emotion,
        intensity: 'small',
        cue: null,
        event: `我说：${sentenceAround(reply, rule.re)}`,
        reason: rule.reason,
      };
    }
  }
  return null;
}

/** 纯函数：解析模型输出。无 JSON/坏 JSON → null（当失败）；有 JSON 但 has 不为 true → {has:false}。 */
export function parseMoodJudge(raw) {
  const text = String(raw ?? '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  if (obj.has !== true) return { has: false };
  const emotion = String(obj.emotion ?? '').trim();
  if (!EMOTION_IDS.includes(emotion)) return { has: false };
  const intensity = obj.intensity === 'big' ? 'big' : 'small';
  const event = truncate(normalizeSpace(String(obj.event ?? '')), 200);
  const reason = truncate(normalizeSpace(String(obj.reason ?? '')), 200);
  if (!event && !reason) return { has: false };
  const cueRaw = obj.cue ? String(obj.cue).trim() : '';
  const cue = CUES.includes(cueRaw) ? cueRaw : null;
  return { has: true, emotion, intensity, event, reason, cue };
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(200, Number(ms) || MOOD_AUTO_DEFAULTS.timeoutMs));
    timer.unref?.();
  });
  const work = Promise.resolve(promise).catch(() => null);
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export class MoodAutoService {
  constructor({ mood, session, llm = null, config = null, logger = null } = {}) {
    this.mood = mood;
    this.session = session;
    this.llm = llm;
    this.config = config && typeof config === 'object' ? config : null;
    this.logger = logger;
    this.seen = new Map();
    this.inflight = new Set();
    this.lastRun = { at: 0, sessionId: '', turn: null, written: false, skipped: '' };
  }

  autoConfig() {
    const fromMood = this.mood?.config?.auto ?? {};
    return { ...MOOD_AUTO_DEFAULTS, ...fromMood, ...(this.config ?? {}) };
  }

  noteRun(sessionId, turn, written, skipped) {
    this.lastRun = { at: Date.now(), sessionId: sessionId ?? '', turn: Number.isFinite(Number(turn)) ? Number(turn) : null, written: !!written, skipped: String(skipped ?? '') };
    return { written: !!written, skipped: String(skipped ?? '') };
  }

  markSeen(key) {
    this.seen.set(key, Date.now());
    while (this.seen.size > 2000) {
      const first = this.seen.keys().next().value;
      this.seen.delete(first);
    }
  }

  dailyCount(owner, now = Date.now()) {
    const db = this.mood?.db;
    if (!db) return 0;
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    const start = d.getTime();
    const end = start + 24 * 3600_000;
    const row = db.get(
      "SELECT COUNT(*) AS n FROM mood_event WHERE owner_id = ? AND source = 'auto' AND created_at >= ? AND created_at < ?",
      owner,
      start,
      end,
    );
    return Number(row?.n ?? 0);
  }

  buildPrompt({ userText, assistantText, reasoning, cfg }) {
    const parts = [];
    if (userText) parts.push(`对方：${truncate(String(userText), 2000)}`);
    if (assistantText) parts.push(`我（助手）：${truncate(String(assistantText), 1500)}`);
    if (reasoning) parts.push(`我当时的思考：${truncate(String(reasoning), 800)}`);
    const body = parts.join('\n');
    const cap = Math.max(500, Number(cfg.maxInputChars) || MOOD_AUTO_DEFAULTS.maxInputChars);
    return `这一轮对话：\n${truncate(body, cap)}\n\n这一轮里，我有没有产生一个值得记下的情绪事件？只输出 JSON。`;
  }

  async judgeByLlm({ userText, assistantText, reasoning, cfg }) {
    if (typeof this.llm !== 'function') return null;
    const prompt = this.buildPrompt({ userText, assistantText, reasoning, cfg });
    let res = null;
    try {
      res = await withTimeout(
        Promise.resolve().then(() => this.llm({ system: MOOD_AUTO_SYSTEM_PROMPT, prompt, maxTokens: 220, temperature: 0 })),
        cfg.timeoutMs,
      );
    } catch {
      res = null;
    }
    if (!res || res.ok === false) return null;
    return parseMoodJudge(res.text);
  }

  /**
   * 每轮结束调用（fire-and-forget）。永不 throw；返回 {written, skipped} 只供测试/统计。
   * judged: null = 没判成（走规则兜底）；{has:false} = 模型说没有；{has:true,...} = 有事件。
   */
  async onTurnEnd(payload = {}) {
    const sessionId = String(payload?.sessionId ?? '').trim();
    const turn = Number(payload?.turn);
    let key = null;
    try {
      const cfg = this.autoConfig();
      if (cfg.enabled === false) return this.noteRun(sessionId, turn, false, 'disabled');
      if (!this.mood || this.mood.readOnly || this.mood.enabled?.() === false) return this.noteRun(sessionId, turn, false, 'disabled');
      if (!sessionId || !Number.isFinite(turn) || turn <= 0) return this.noteRun(sessionId, turn, false, 'no-turn');
      const owner = this.mood.ownerOf(payload?.ownerId);
      key = `${owner}|${sessionId}|${turn}`;
      if (this.inflight.has(key) || this.seen.has(key)) return this.noteRun(sessionId, turn, false, 'seen');
      this.inflight.add(key);
      try {
        const maxPerDay = Math.max(0, Number(cfg.maxPerDay) || 0);
        const now = Number(payload?.now) || Date.now();
        if (this.dailyCount(owner, now) >= maxPerDay) {
          this.markSeen(key);
          return this.noteRun(sessionId, turn, false, 'quota');
        }
        const texts = this.session?.turnTexts?.(sessionId, turn) ?? {};
        const userText = String(texts.user ?? '').trim();
        const assistantText = String(texts.assistant ?? '').trim();
        const reasoning = String(payload?.reasoning ?? payload?.thinking ?? payload?.thinkingText ?? '').trim();
        if (!userText && !assistantText && !reasoning) {
          this.markSeen(key);
          return this.noteRun(sessionId, turn, false, 'empty');
        }
        let judged = null;
        if (cfg.useLlm !== false) judged = await this.judgeByLlm({ userText, assistantText, reasoning, cfg });
        if (!judged) {
          const rule = ruleJudge(userText, assistantText);
          judged = rule ? { has: true, ...rule } : { has: false };
        }
        if (!judged.has) {
          this.markSeen(key);
          return this.noteRun(sessionId, turn, false, 'no-event');
        }
        // await 期间别处可能已写满配额：再核一次
        if (this.dailyCount(owner, now) >= maxPerDay) {
          this.markSeen(key);
          return this.noteRun(sessionId, turn, false, 'quota');
        }
        const result = this.mood.record({
          ownerId: owner,
          sessionId,
          action: 'event',
          emotion: judged.emotion,
          intensity: judged.intensity,
          event: judged.event,
          reason: judged.reason,
          cue: judged.cue ?? null,
          source: 'auto',
          now,
        });
        this.markSeen(key);
        const written = !!result?.applied;
        return this.noteRun(sessionId, turn, written, written ? '' : String(result?.reason || 'skipped'));
      } finally {
        this.inflight.delete(key);
      }
    } catch (error) {
      this.logger?.warn?.(`[mood-auto] 自动情绪失败: ${error?.message ?? error}`);
      return { written: false, skipped: 'error' };
    }
  }
}

export function createMoodAutoService(opts) {
  return new MoodAutoService(opts);
}
