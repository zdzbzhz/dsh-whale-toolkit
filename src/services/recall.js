/**
 * 跨会话回忆注入器：每轮在动态上下文里拼出可用的块（有才给）：
 *   时间行 → 第一轮读回 → 压缩恢复 → 别的会话在场 → 今日切片 → 主题按需召回 → 跨会话回忆。
 * 另有：短时缓存、连续失败熔断、recall.log / status.json、召回轨迹、禁读过滤。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ownerIdOfAgent } from './owner.js';
import { sessionSwitchState } from './memory-switch.js';
import { RecallReadback, formatNowLine } from './recall-readback.js';
import { RecallTruth, TRUTH_RULES_LINE, detectLookbackAssertion, evaluateAnswerSentences, truthQuery } from './recall-truth.js';
import { recordTruthDenial } from './truth-feedback.js';

export { formatNowLine } from './recall-readback.js';
export { detectLookback, detectLookbackAssertion, truthQuery, targetDayOf, TRUTH_RULES_LINE } from './recall-truth.js';
import { cleanQuery, uniqueTerms, snippetOf, fmtTime, truncate, normalizeSpace, bigramSet, jaccard, textOfMessage } from '../util/text.js';

const DEFAULTS = {
  enabled: true,
  maxSnippets: 4,
  maxSnippetChars: 200,
  maxTotalChars: 1200,
  minQueryChars: 6,
  topK: 20,
  order: 900,
  skipSubagents: true,
  skipGroupSessions: false,
  excludeCurrentSession: true,
  readbackMaxChars: 4600,
  firstTurnReadback: true,
  cacheTtlMs: 1500,
  readbackToday: true,
  readbackTodayChars: 1200,
  readbackDiary: true,
  readbackDiaryFile: '',
  readbackDiarySections: 2,
  readbackHotTopics: true,
  readbackCoreRulesFull: false,
  timeLine: true,
  timeZone: 'Asia/Shanghai',
  livePresence: true,
  liveWindowMinutes: 30,
  liveMaxSessions: 3,
  todayDigest: false,
  todayDigestChars: 1200,
  todayDir: '',
  circuitFailures: 5,
  circuitCooldownMinutes: 10,
  compactionRecall: true,
  compactionMaxTopics: 5,
  logFile: '',
  statusFile: '',
  // 记忆真实化（memory.truth 开关同步到这里）：自动想起 + 没查到不许编
  truth: true,
  truthMaxChars: 800,
};

function sessionShortId(id) {
  const text = normalizeSpace(String(id || '会话'));
  return text.length > 28 ? `${text.slice(0, 12)}…${text.slice(-8)}` : text;
}

export class RecallInjector {
  constructor({ session, retrieval, memory, persona, traces, ruler = null, person = null, ownerConfig, config = {}, logger = null, dataDir = '', moodProvider = null }) {
    this.session = session;
    this.retrieval = retrieval;
    this.memory = memory;
    this.persona = persona;
    this.traces = traces;
    this.ruler = ruler;
    this.person = person;
    this.moodProvider = typeof moodProvider === 'function' ? moodProvider : null;
    this.ownerConfig = ownerConfig ?? {};
    this.config = { ...DEFAULTS, ...config };
    this.logger = logger;
    this.dataDir = dataDir;
    this.states = new Map();
    this.seen = new Set();
    this.digestCache = { at: 0, day: '', text: '' };
    this.readback = new RecallReadback(this);
    this.truth = new RecallTruth(this);
    this.truthBySid = new Map();
    this.truthPending = new Map();
    this.bindMemoryWarm();
    this.runtime = { failures: 0, circuitUntil: 0, lastOk: 0, lastAttempt: 0, lastError: '', lastHits: 0, lastInjected: 0, lastCompaction: 0, lastTruth: '' };
  }

  sessionOff(sessionId) {
    try {
      return !sessionSwitchState(this.memory?.config, sessionId);
    } catch {
      return false;
    }
  }

  memoryDisabled(agent) {
    const list = this.ownerConfig?.memoryDisabledCards;
    if (!Array.isArray(list) || list.length === 0) return false;
    try {
      const card = this.persona?.resolve(agent);
      return !!(card && list.includes(card.id));
    } catch {
      return false;
    }
  }

  stateOf(sid, create = false) {
    let st = this.states.get(sid);
    if (!st && create) {
      st = { query: '', readback: '', compaction: '', cacheKey: '', cacheAt: 0, cacheText: '', turn: null, compactionPending: false };
      this.states.set(sid, st);
    }
    return st ?? null;
  }

  /* -------- 宿主事件 -------- */

  onInboxClaimed({ agent, message, turn } = {}) {
    try {
      if (message?.source?.kind !== 'user') return;
      const sid = agent?.session?.id;
      if (!sid) return;
      if (this.sessionOff(sid)) return;
      const firstTime = !this.seen.has(sid);
      if (firstTime) this.seen.add(sid);
      const st = this.stateOf(sid, true);
      st.query = textOfMessage(message);
      st.turn = turn ?? null;
      try {
        if (this.ruler && st.query) {
          if (this.session?.messagesOf) {
            this.ruler.ensureHistory(sid, () => this.session.messagesOf(sid).filter((m) => m.role === 'user').map((m) => m.content));
          }
          this.ruler.record(sid, st.query);
        }
      } catch {
        /* 说话尺失败不影响注入 */
      }
      st.readback = '';
      st.compaction = '';
      st.cacheKey = '';
      st.cacheText = '';
      // 新一轮：自动回溯每轮最多跑一次
      this.truthBySid.delete(sid);
      const memoryOff = this.memoryDisabled(agent);
      const owner = ownerIdOfAgent(agent, this.ownerConfig);
      // 记忆真实化 · 坏样本反馈：用户否定上一轮时，在 render / truth.run 记新 trace 之前
      // 把上一轮 truth 轨迹记成坏样本（<dataDir>/truth-feedback.jsonl）。
      // 没有否定词时 recordTruthDenial 直接返回 no-denial；异常吞掉，不影响正常召回与真值校验。
      try {
        if (st.query && this.config.truth !== false) {
          recordTruthDenial({
            dataDir: this.dataDir,
            traces: this.traces,
            ownerId: owner,
            sessionId: sid,
            text: st.query,
          });
        }
      } catch (error) {
        this.logger?.warn?.(`[recall] 记真值反馈失败: ${error?.message ?? error}`);
      }
      // 记忆真实化 · 向量预热：查询文本刚到就预热一次；真 embedding（ollama/openai）配置时
      // 整轮异步查证（runAsync，await 向量）也在这里先跑起来，render / assemble 直接取结果。
      this.bindMemoryWarm();
      try {
        if (st.query && this.config.truth !== false && !memoryOff) {
          const q = truthQuery(st.query);
          this.truth.warmTexts([st.query, q].filter(Boolean));
          if (this.truth.realEmbeddingActive()) {
            const pending = this.prepareTruthFor(agent);
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          }
        }
      } catch (error) {
        this.logger?.warn?.(`[truth] 查询预热失败: ${error?.message ?? error}`);
      }
      if (firstTime && this.config.firstTurnReadback && this.session) {
        try {
          st.readback = this.buildFirstTurnReadback(owner, sid, { memoryOff });
        } catch (error) {
          this.logger?.warn?.(`[recall] 读回失败: ${error?.message ?? error}`);
          st.readback = '';
        }
      }
      if (this.config.compactionRecall !== false && this.memory && !memoryOff) {
        try {
          const list = this.memory.takeCompactionTopics(sid, owner, this.config.compactionMaxTopics);
          if (list.length) {
            st.compaction = `【压缩前查过的主题（仅供参考，用 guizhou_memory_read 读全文）】\n${list.map((t) => `- ${t.topic}：${t.text}`).join('\n')}`;
            this.runtime.lastCompaction = Date.now();
          }
        } catch (error) {
          this.logger?.warn?.(`[recall] 压缩恢复失败: ${error?.message ?? error}`);
        }
      }
    } catch (error) {
      this.logger?.warn?.(`[recall] inbox 处理失败: ${error?.message ?? error}`);
    }
  }

  onCompaction(payload = {}) {
    const sid = payload.sessionId;
    if (!sid) return;
    try {
      this.memory?.markCompaction(sid);
      this.stateOf(sid, true).compactionPending = true;
    } catch (error) {
      this.logger?.warn?.(`[recall] 标记压缩失败: ${error?.message ?? error}`);
    }
  }

  onTurnEnd(payload = {}) {
    const st = payload.sessionId ? this.states.get(payload.sessionId) : null;
    if (!st) return;
    st.readback = '';
    st.cacheKey = '';
  }

  onSessionDisposed(session) {
    const sid = session?.id;
    if (!sid) return;
    this.states.delete(sid);
    this.seen.delete(sid);
    this.truthBySid.delete(sid);
    this.truthPending.delete(sid);
  }

  /* -------- 渲染 -------- */

  render(agent) {
    const cfg = this.config;
    if (!cfg.enabled) return '';
    if (this.runtime.circuitUntil > Date.now()) return '';
    this.runtime.lastAttempt = Date.now();
    try {
      const session = agent?.session;
      const sid = session?.id;
      if (!sid) return '';
      if (cfg.skipSubagents && session?.header?.origin === 'subagent') return '';
      if (cfg.skipGroupSessions && String(sid).startsWith('onebot-group')) return '';
      if (this.sessionOff(sid)) return '';
      const st = this.stateOf(sid, false);
      const now = Date.now();
      const cacheKey = `${sid}|${st?.query ?? ''}|${st?.readback ? st.readback.length : 0}|${st?.compaction ? st.compaction.length : 0}`;
      if (st && st.cacheKey === cacheKey && now - st.cacheAt < Math.max(0, Number(cfg.cacheTtlMs) || 0)) return st.cacheText || '';
      const owner = ownerIdOfAgent(agent, this.ownerConfig);
      let query = (st?.query || '').trim();
      if (!query && this.session) query = this.session.lastUserMessage(sid)?.text || '';

      const blocks = [];
      if (cfg.timeLine !== false) {
        const line = formatNowLine(cfg.timeZone, now);
        if (line) blocks.push(line);
      }
      if (st?.readback) blocks.push(st.readback);
      if (st?.compaction) blocks.push(st.compaction);

      if (cfg.livePresence !== false && this.session?.recentOtherSessions) {
        const live = this.renderLive(owner, sid, now);
        if (live) blocks.push(live);
      }
      if (cfg.todayDigest === true) {
        const digest = this.readTodayDigest(now);
        if (digest) blocks.push(digest);
      }

      if (this.memory && !this.memoryDisabled(agent) && this.memory.config?.indexMode === 'recall' && query) {
        try {
          const rows = this.memory.search(owner, query, { limit: 30 });
          const picked = [];
          const usedTopics = new Set();
          const maxTopics = Math.max(1, Number(this.memory.config.topicRecallMax) || 5);
          for (const row of rows) {
            if (usedTopics.has(row.topic)) continue;
            usedTopics.add(row.topic);
            picked.push(row);
            if (picked.length >= maxTopics) break;
          }
          if (picked.length) {
            const head = '【可能相关的记忆（按需读取，仅供参考；用 guizhou_memory_read(topic) 看全文）】';
            const cap = Math.max(200, Number(this.memory.config.topicRecallChars) || 1600);
            const lines = [head];
            const injectedTopics = [];
            let total = head.length;
            for (const row of picked) {
              const hot = row.hotness ? `，热 ${Number(row.hotness).toFixed(1)}` : '';
              const line = `- ${row.topic}${hot}：${truncate(row.snippet || normalizeSpace(row.text), 220)}`;
              if (total + line.length + 1 > cap) break;
              lines.push(line);
              total += line.length + 1;
              injectedTopics.push(row.topic);
            }
            if (injectedTopics.length) {
              try {
                // 一次写完再落 usage.json：以前是每个 topic 都整份重写一遍
                this.memory.bumpUsageMany(owner, injectedTopics, 'inject', 1);
              } catch {
                /* ignore */
              }
            }
            if (lines.length > 1) blocks.push(lines.join('\n'));
          }
        } catch {
          /* 主题召回失败不影响其它块 */
        }
      }

      let hits = 0;
      let injected = 0;
      if (query) {
        const cleanLen = cleanQuery(query).replace(/\s+/g, '').length;
        let allowed = true;
        try {
          if (this.ruler && this.retrieval) {
            allowed = this.ruler.allowQuery(sid, uniqueTerms(cleanQuery(query)), (t) => this.retrieval.df(t));
          }
        } catch {
          allowed = true;
        }
        if (allowed && cleanLen >= Math.max(2, Number(cfg.minQueryChars) || 6)) {
          const enriched = this.enrichQuery(query, sid);
          const built = this.buildCrossSession(owner, query, enriched, {
            excludeSession: cfg.excludeCurrentSession ? sid : null,
            maxSnippets: cfg.maxSnippets,
            maxSnippetChars: cfg.maxSnippetChars,
            maxTotalChars: cfg.maxTotalChars,
            topK: cfg.topK,
            sessionId: sid,
          });
          if (built.text) {
            blocks.push(built.text);
            hits = built.picks.length;
            injected = built.text.length;
            this.traces?.record({ ownerId: owner, sessionId: sid, kind: 'recall', query, items: built.picks });
          }
        }
      }

      // 记忆真实化：回溯词触发一次自动查证（每轮最多一次）；规则行只在动态尾部，静态前缀不动
      // 分层记忆模块停用（memory 服务被撤）或按卡关记忆时不查证、也不注入规则行
      if (cfg.truth !== false && query && this.memory && !this.memoryDisabled(agent)) {
        const truthText = this.truthBlockFor(owner, sid, query, now);
        if (truthText) blocks.push(truthText);
        else if (blocks.length > 0) blocks.push(TRUTH_RULES_LINE);
      }

      let text = blocks.join('\n\n');
      if (text && this.person) {
        try {
          text = this.person.localize(text, sid);
        } catch {
          /* ignore */
        }
      }
      this.noteOk(hits, injected);
      if (st) {
        st.cacheKey = cacheKey;
        st.cacheAt = now;
        st.cacheText = text;
      }
      return text;
    } catch (error) {
      this.noteFailure(error);
      return '';
    }
  }

  /** 把 truth 的向量预热入口挂到 memory 上：新记忆写入/改写时先预热，不等到查询才现算。 */
  bindMemoryWarm() {
    const memory = this.memory;
    if (!memory || typeof memory.setVecWarm !== 'function') return false;
    if (memory._truthWarmHost === this) return true;
    memory._truthWarmHost = this;
    memory.setVecWarm((texts) => this.truth.warmTexts(texts));
    return true;
  }

  /** 取本轮的补全上下文（极短追问时借上一条用户消息）。 */
  truthContextOf(sid, query) {
    try {
      const recent = this.session?.recentMessages?.(sid, 2) ?? [];
      return recent
        .map((m) => m?.text ?? '')
        .filter((t) => t && t !== query)
        .join('\n');
    } catch {
      return '';
    }
  }

  /**
   * 真 embedding 主路径：异步跑本轮自动回溯（runAsync，会 await 真向量），结果缓存进 truthBySid。
   * 由 onInboxClaimed（新查询刚到）和 system-prompt/assemble 瀑布（可 await）调用；render 里读缓存。
   */
  prepareTruthFor(agent) {
    const cfg = this.config;
    if (!cfg || cfg.truth === false) return Promise.resolve(null);
    const sid = agent?.session?.id;
    if (!sid) return Promise.resolve(null);
    if (cfg.skipSubagents && agent?.session?.header?.origin === 'subagent') return Promise.resolve(null);
    if (cfg.skipGroupSessions && String(sid).startsWith('onebot-group')) return Promise.resolve(null);
    if (!this.memory || this.memoryDisabled(agent)) return Promise.resolve(null);
    const st = this.stateOf(sid, false);
    let query = (st?.query || '').trim();
    if (!query && this.session) query = this.session.lastUserMessage(sid)?.text || '';
    if (!query) return Promise.resolve(null);
    const existing = this.truthPending.get(sid);
    if (existing && existing.query === query) return existing.promise;
    const cached = this.truthBySid.get(sid);
    if (cached && cached.query === query && cached.prepared) return Promise.resolve(cached);
    const owner = ownerIdOfAgent(agent, this.ownerConfig);
    const context = this.truthContextOf(sid, query);
    this.bindMemoryWarm();
    let promise;
    promise = Promise.resolve()
      .then(() => this.truth.runAsync({ ownerId: owner, sid, query, context, now: Date.now() }))
      .then((res) => {
        const entry = { query, text: res?.text || '', record: res?.record || null, prepared: true };
        const curQuery = (this.stateOf(sid, false)?.query || '').trim();
        // 等待期间如果用户又发了新消息，就别拿旧查询的结果盖新查询
        if (!curQuery || curQuery === query) {
          this.truthBySid.set(sid, entry);
          const state = this.stateOf(sid, false);
          if (state) {
            state.cacheKey = '';
            state.cacheText = '';
          }
        }
        if (res?.record) this.runtime.lastTruth = res.record.status || '';
        return entry;
      })
      .catch((error) => {
        this.logger?.warn?.(`[truth] 异步查证失败: ${error?.message ?? error}`);
        return null;
      })
      .finally(() => {
        const pend = this.truthPending.get(sid);
        if (pend && pend.promise === promise) this.truthPending.delete(sid);
      });
    this.truthPending.set(sid, { query, promise });
    return promise;
  }

  /** 记忆真实化：本轮第一次 render 时跑一次自动回溯并缓存（同一轮不再重跑）。 */
  truthBlockFor(owner, sid, query, now) {
    let cached = this.truthBySid.get(sid);
    if (!cached || cached.query !== query) {
      // 真向量异步查证还在跑：这轮先不拿同步 run() 的字面回退凑数，等 assemble 瀑布 await 完再重算
      const pending = this.truthPending.get(sid);
      if (pending && pending.query === query) return '';
      let text = '';
      let record = null;
      const context = this.truthContextOf(sid, query);
      try {
        const res = this.truth.run({ ownerId: owner, sid, query, context, now });
        if (res) {
          text = res.text;
          record = res.record;
          this.runtime.lastTruth = record?.status || '';
        }
      } catch (error) {
        this.logger?.warn?.(`[truth] 自动回溯失败: ${error?.message ?? error}`);
      }
      cached = { query, text, record, prepared: false };
      this.truthBySid.set(sid, cached);
    }
    return cached.text;
  }

  /**
   * 轻量后验：回答里出现「你上次说过/那天…」但本轮回溯没有命中 → trace 标 unverified（未取证）。
   * 逐句找证据（原话/断言）：每句在 trace 的 sentences 里标 支持/无出处；断言句全部有出处才保持 hit。
   * 由 message/added（assistant）调；没有断言就不管。
   */
  checkAnswer({ sessionId, ownerId = 'local', text } = {}) {
    if (this.config.truth === false || !sessionId || !text) return null;
    const assertion = detectLookbackAssertion(text);
    if (!assertion) return null;
    const cur = this.truthBySid.get(sessionId);
    const record = cur?.record && typeof cur.record.status === 'string' ? cur.record : null;
    const report = evaluateAnswerSentences(text, record?.items || []);
    if (record && record.status === 'hit' && report.assertionsUnsupported === 0) {
      // 引旧事的句子都对得上 → 保持 hit，但逐句结论落痕
      try {
        this.traces?.recordTruthSentences?.({ ownerId, sessionId, sentences: report.sentences });
      } catch {
        /* ignore */
      }
      return { verified: true, id: record.id ?? null, status: 'hit', sentences: report.sentences };
    }
    // 命中但答非所问 / 本就没命中 → 标未取证，并把逐句结论一起写进 trace
    try {
      const force = !!(record && record.status === 'hit');
      const res = this.traces?.markTruthUnverified?.({ ownerId, sessionId, text: assertion, force, sentences: report.sentences }) ?? null;
      return res ? { ...res, sentences: report.sentences } : null;
    } catch {
      return null;
    }
  }

  enrichQuery(query, sid) {
    if (!this.session) return query;
    try {
      const recent = this.session.recentMessages(sid, 3);
      if (!recent.length) return query;
      return [query, ...recent.map((m) => m.text)].join('\n');
    } catch {
      return query;
    }
  }

  renderLive(owner, sid, now = Date.now()) {
    if (!this.session?.recentOtherSessions) return '';
    let data;
    try {
      data = this.session.recentOtherSessions(owner, sid, {
        windowMs: Math.max(1, Number(this.config.liveWindowMinutes) || 30) * 60e3,
        maxSessions: Math.max(1, Number(this.config.liveMaxSessions) || 3),
        now,
      });
    } catch {
      return '';
    }
    if (!data || (!data.groups?.length && !data.lastOld)) return '';
    const age = (ms) => {
      const minutes = Math.round(ms / 60000);
      if (minutes < 5) return '刚刚';
      if (minutes < 60) return '刚才';
      const hours = Math.round(minutes / 60);
      if (hours < 24) return `${hours} 小时前`;
      return `${Math.round(hours / 24)} 天前`;
    };
    const lines = [];
    for (const g of data.groups || []) lines.push(`· ${g.title}（${age(now - g.lastTs)}）：${normalizeSpace(g.text)}`);
    if (data.lastOld) lines.push(`· 上次：${data.lastOld.title}（${age(now - data.lastOld.ts)}）说到「${normalizeSpace(data.lastOld.text)}」`);
    if (!lines.length) return '';
    return `【别的会话】\n${lines.join('\n')}`;
  }

  resolveTodayDir() { return this.readback.resolveTodayDir(); }
  dayBlockedNow(now = Date.now()) { return this.readback.dayBlockedNow(now); }
  readTodayFlow(now = Date.now(), chars) { return this.readback.readTodayFlow(now, chars); }
  readDiaryTail() { return this.readback.readDiaryTail(); }
  diaryLabel() { return this.readback.diaryLabel(); }
  readDiaryRaw() { return this.readback.readDiaryRaw(); }
  renderHotTopics(owner) { return this.readback.renderHotTopics(owner); }
  buildFirstTurnReadback(owner, sid, opts) { return this.readback.buildFirstTurnReadback(owner, sid, opts); }
  readTodayDigest(now = Date.now()) { return this.readback.readTodayDigest(now); }

  /** 检索 + 去重 + 预算 → 「跨会话回忆」块。 */
  buildCrossSession(owner, query, enrichedQuery, { excludeSession = null, maxSnippets = 4, maxSnippetChars = 200, maxTotalChars = 1200, topK = 20, sessionId = null } = {}) {
    if (!this.retrieval) return { text: '', picks: [] };
    const candidates = this.retrieval.search(owner, enrichedQuery, { limit: topK, excludeSession, ruler: this.ruler, sessionId });
    if (!candidates.length) return { text: '', picks: [] };
    const terms = uniqueTerms(query);
    const picked = [];
    const seenSets = [];
    for (const c of candidates) {
      if (!c.text || c.text.length < 4) continue;
      const set = bigramSet(c.text);
      if (seenSets.some((prev) => jaccard(set, prev) >= 0.85)) continue;
      seenSets.push(set);
      picked.push(c);
      if (picked.length >= Math.max(1, Number(maxSnippets) || 4)) break;
    }
    if (!picked.length) return { text: '', picks: [] };

    const header = '[跨会话回忆 · 来自别的会话]\n（以下是过去会话里说过的话，不是现在的事实；可能已过时，需要时用 guizhou_memory_search / guizhou_cross_session_search 核对）';
    const lines = [header];
    const shown = [];
    let total = header.length;
    for (let i = 0; i < picked.length; i += 1) {
      const c = picked[i];
      const speaker = c.speaker === 'user' ? '用户' : c.speaker === 'assistant' ? '助手' : '对话';
      const date = c.date || fmtTime(c.ts).slice(0, 10);
      const snippet = snippetOf(c.text, terms, Math.max(40, Number(maxSnippetChars) || 200));
      const block = `[${i + 1}] ${date} · 会话 ${sessionShortId(c.sourceSession || c.sessionId)} · ${speaker}：${snippet}`;
      if (total + block.length + 1 > Math.max(200, Number(maxTotalChars) || 1200)) break;
      lines.push(block);
      total += block.length + 1;
      shown.push({ id: c.id, text: c.text, sessionId: c.sourceSession || c.sessionId, score: c.score });
    }
    return { text: lines.length > 1 ? lines.join('\n') : '', picks: shown };
  }

  /** 给工具用：结构化结果，不注入。 */
  search(owner, query, { limit = 5, maxSnippetChars = 300, excludeSession = null } = {}) {
    if (!this.retrieval) return [];
    const terms = uniqueTerms(query);
    return this.retrieval.search(owner, query, { limit: Math.max(1, Math.min(20, Number(limit) || 5)), excludeSession }).map((c) => ({
      id: c.id,
      date: c.date,
      sessionId: c.sourceSession || c.sessionId,
      speaker: c.speaker,
      snippet: snippetOf(c.text, terms, maxSnippetChars),
      score: Number(c.score.toFixed(4)),
    }));
  }

  /* -------- 熔断与日志 -------- */

  logPaths() {
    const dir = path.join(this.dataDir || '.', 'logs');
    return { log: this.config.logFile || path.join(dir, 'recall.log'), status: this.config.statusFile || path.join(dir, 'status.json') };
  }

  writeStatus() {
    try {
      const { status } = this.logPaths();
      fs.mkdirSync(path.dirname(status), { recursive: true });
      fs.writeFileSync(`${status}.tmp`, JSON.stringify({ ...this.runtime, updatedAt: Date.now() }, null, 2));
      fs.renameSync(`${status}.tmp`, status);
    } catch {
      /* 写不了就算了 */
    }
  }

  appendLog(message) {
    try {
      const { log } = this.logPaths();
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, `[${new Date().toISOString()}] ${message}\n`);
    } catch {
      /* ignore */
    }
  }

  noteFailure(error) {
    const rt = this.runtime;
    rt.failures += 1;
    rt.lastError = String(error?.message ?? error).slice(0, 500);
    const limit = Math.max(1, Number(this.config.circuitFailures) || 5);
    if (rt.failures >= limit) {
      rt.circuitUntil = Date.now() + Math.max(1, Number(this.config.circuitCooldownMinutes) || 10) * 60e3;
      this.appendLog(`circuit open (${rt.failures} failures): ${rt.lastError}`);
    }
    this.appendLog(`fail #${rt.failures}: ${rt.lastError}`);
    this.writeStatus();
  }

  noteOk(hits, injected) {
    const rt = this.runtime;
    const now = Date.now();
    rt.failures = 0;
    rt.lastOk = now;
    rt.lastHits = hits;
    rt.lastInjected = injected;
    rt.lastError = '';
    // status.json 不用每次 render 都同步写：内容没变就不写，有变也最多 5 秒一次
    const sig = `${rt.failures}|${rt.lastHits}|${rt.lastInjected}|${rt.lastError}`;
    if (sig !== this._statusSig || now - (this._statusWrittenAt || 0) >= 5000) {
      this._statusSig = sig;
      this._statusWrittenAt = now;
      this.writeStatus();
    }
  }
}
