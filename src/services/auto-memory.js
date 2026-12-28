/**
 * 自动记忆：每轮结束从用户的话里抽「值得记」的候选（规则 + 可选模型），遵守日配额。
 * 规则只认明确句式；模型判断由 useLlm 控制；写入一律走 memory.applyCandidates（在最新状态上合并）。
 */
import { normalizeSpace, truncate, sha1 } from '../util/text.js';
import { sessionSwitchState } from './memory-switch.js';

/** 规则句式：称呼 / 记住… / 我喜欢… / 我叫… / 约定…。 */
const RULES = [
  { topic: '称呼', key: '称呼', weight: 3, re: /(?:以后|今后|往后|从今以后|之后)(?:都|请|你要|你可以)?(?:叫|喊|称呼)我\s*[「“"'']?([^，。,.!?！？；;「」“”"'\s]{1,12})/ },
  { topic: '约定', key: null, weight: 3, re: /(?:记住|记一下|别忘了|不要忘了|帮我记住)[：:，,\s]*(.{4,120})/ },
  { topic: '偏好', key: null, weight: 2, re: /我(?:很|最|特别|超|非常|比较|挺|不太|不)?(?:喜欢|爱|讨厌|不喜欢|习惯|害怕|想要|想去|想买|不吃|爱吃)(.{2,60})/ },
  { topic: '关于我', key: null, weight: 1, re: /我(?:叫|是|住|生日是|手机号是|邮箱是|公司在|学校在)(.{1,40})/ },
  { topic: '约定', key: null, weight: 2, re: /(?:我们说好|说定了|约定|答应我|约好)(.{2,80})/ },
];

/** 从一段用户发言里按规则抽候选（纯函数）。 */
export function extractRuleCandidates(text, { minChars = 4 } = {}) {
  const raw = normalizeSpace(text);
  if (!raw || raw.length < minChars) return [];
  if (raw.includes('```') || /https?:\/\//i.test(raw)) return [];
  const sentences = raw
    .split(/[。！？!?\n；;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const sentence of sentences) {
    if (sentence.length < minChars || sentence.length > 160) continue;
    for (const rule of RULES) {
      if (!rule.re.test(sentence)) continue;
      const textOut = sentence.length > 140 ? sentence.slice(0, 140) : sentence;
      const hash = sha1(textOut);
      if (seen.has(hash)) continue;
      seen.add(hash);
      out.push({ text: textOut, topic: rule.topic, key: rule.key, importance: rule.weight });
      break;
    }
  }
  return out;
}

export class AutoMemoryService {
  constructor({ session, memory, config = {}, llm = null, llmConfig = {}, logger = null }) {
    this.session = session;
    this.memory = memory;
    this.config = { enabled: true, dailyQuota: 8, useLlm: true, maxPerTurn: 3, minChars: 4, ...config };
    this.llm = llm;
    this.llmConfig = llmConfig || {};
    this.logger = logger;
    this.inflight = new Set();
    this.lastRun = { at: 0, sessionId: '', added: 0, skipped: '' };
  }

  noteRun(sessionId, added, skipped) {
    this.lastRun = { at: Date.now(), sessionId, added, skipped };
    return { added, skipped };
  }

  async onTurnEnd(payload = {}) {
    if (this.config.enabled === false) return { added: 0, skipped: 'disabled' };
    const sessionId = payload?.sessionId;
    const ownerId = payload?.ownerId || 'local';
    const turn = payload?.turn;
    if (!sessionId) return { added: 0, skipped: 'no-session' };
    if (!sessionSwitchState(this.memory?.config, sessionId)) return { added: 0, skipped: 'session-off' };
    if (this.inflight.has(sessionId)) return { added: 0, skipped: 'inflight' };
    this.inflight.add(sessionId);
    try {
      const texts = this.session.turnTexts(sessionId, turn);
      const userText = String(texts?.user || '').trim();
      if (!userText) return this.noteRun(sessionId, 0, 'no-user-text');
      let candidates = extractRuleCandidates(userText, { minChars: this.config.minChars });
      if (this.config.useLlm !== false && this.llm) {
        try {
          const judged = await this.memory.judgeTurn({
            owner: ownerId,
            userText: truncate(userText, Number(this.config.maxInputChars) || 4000),
            assistantText: truncate(String(texts?.assistant || ''), 1500),
            llm: this.llm,
            maxItems: Math.max(1, Number(this.config.maxPerTurn) || 3),
          });
          if (judged?.ok && judged.shouldRemember && Array.isArray(judged.candidates)) candidates = candidates.concat(judged.candidates);
        } catch (error) {
          this.logger?.warn?.(`[auto-memory] 模型判断失败: ${error?.message ?? error}`);
        }
      }
      const unique = [];
      const seen = new Set();
      const minLength = Math.max(2, Number(this.config.minChars) || 6);
      for (const cand of candidates) {
        const text = normalizeSpace(cand?.text || '');
        if (text.length < minLength) continue;
        const hash = sha1(text);
        if (seen.has(hash)) continue;
        seen.add(hash);
        unique.push({ text, topic: cand.topic || 'general', key: cand.key ?? null, importance: Number(cand.importance) || 1 });
      }
      const capped = unique.slice(0, Math.max(0, Number(this.config.maxPerTurn) || 3));
      if (capped.length === 0) return this.noteRun(sessionId, 0, 'no-candidate');
      const allowed = this.memory.consumeAutoQuota(ownerId, capped.length, this.config.dailyQuota);
      if (allowed <= 0) return this.noteRun(sessionId, 0, 'quota');
      const chosen = capped.slice(0, allowed);
      const applied = this.memory.applyCandidates(ownerId, chosen, { source: `auto:${sessionId}`, kind: 'auto', sessionId });
      const added = Number(applied?.inserted || 0) + Number(applied?.superseded || 0);
      this.noteRun(sessionId, added, '');
      if (this.llmConfig?.autoExpand && this.llm) {
        this.memory.expandRelated({ owner: ownerId, limit: 8, llm: this.llm }).catch((error) => this.logger?.warn?.(`[auto-memory] 扩词失败: ${error?.message ?? error}`));
      }
      return { added, applied };
    } catch (error) {
      this.logger?.warn?.(`[auto-memory] 自动抽取失败: ${error?.message ?? error}`);
      return { added: 0, skipped: 'error' };
    } finally {
      this.inflight.delete(sessionId);
    }
  }
}
