/**
 * 情绪模块（mood）：后台的一把尺子。
 *
 * 口径：模型只写「发生了什么、什么情绪、来由」；分值/耦合/衰减由这里的规则引擎换算。
 * 数值永远不进系统提示 / 人格核心 / core.md / 静态前缀；只影响发送层行为参数与可选的读回「最近的事」。
 * 详见 docs/EMOTION.md。
 */
import path from 'node:path';
import { atomicWrite, ensureDir } from '../util/fsx.js';
import { sha1, normalizeSpace, fmtTime, todayKey, truncate } from '../util/text.js';
import * as rules from './mood-rules.js';
import { computeMoodBehavior } from './mood-behavior.js';

export * from './mood-rules.js';

const {
  EMOTION_IDS,
  EMOTION_POLARITY,
  ENERGY_LEVELS,
  CUES,
  CUE_DEFAULT_EMOTION,
  EMOTION_COUPLING,
  CUE_COUPLING,
  DEFAULTS,
  round1,
  clampNum,
  blankValues,
  normalizeValues,
  diminish,
  decayValues,
  topEmotions,
  energyUp,
  energyDown,
  jsonOr,
} = rules;

/* ---------- 服务 ---------- */

export class MoodService {
  constructor({ db, dataRoot, config = {}, logger = null, ownerConfig = {}, memory = null, readOnly = false }) {
    this.db = db;
    this.dataRoot = dataRoot;
    this.config = { ...DEFAULTS, ...config, behavior: { ...DEFAULTS.behavior, ...(config.behavior ?? {}) } };
    this.logger = logger;
    this.ownerConfig = ownerConfig ?? {};
    this.memory = memory;
    this.readOnly = !!readOnly;
    if (!this.readOnly) {
      try {
        ensureDir(path.join(dataRoot, 'mood'));
      } catch {
        /* ignore */
      }
    }
    if (this.readOnly) {
      // 只读模式：不写库、不写 behavior.json
      this.record = () => ({ ok: false, applied: false, reason: 'readonly' });
      this.setValue = () => {
        throw new Error('只读模式（readOnly）：不写情绪');
      };
      this.setEnergy = () => {
        throw new Error('只读模式（readOnly）：不写情绪');
      };
      this.writeBehaviorFile = () => null;
      this.refresh = () => null;
    }
  }

  enabled() {
    return this.config.enabled !== false;
  }

  threshold() {
    const value = Number(this.config.threshold);
    return Number.isFinite(value) ? clampNum(value, 0, 10) : DEFAULTS.threshold;
  }

  ownerOf(value) {
    const text = String(value ?? '').trim();
    return text || String(this.ownerConfig?.ownerId || 'local');
  }

  /* -------- 状态读写 -------- */

  loadRaw(owner, now) {
    const row = this.db.get('SELECT * FROM mood_state WHERE owner_id = ?', owner);
    if (!row) return { values: blankValues(), energy: '一般', primary: null, secondary: null, updatedAt: now, exists: false };
    return {
      values: normalizeValues(jsonOr(row.vals, {})),
      energy: ENERGY_LEVELS.includes(row.energy) ? row.energy : '一般',
      primary: row['primary'] ?? null,
      secondary: row['secondary'] ?? null,
      updatedAt: Number(row.updated_at),
      exists: true,
    };
  }

  /** 读 + 惰性衰减（不落库）。 */
  decayed(owner, now = Date.now()) {
    const raw = this.loadRaw(owner, now);
    const from = Number.isFinite(raw.updatedAt) ? raw.updatedAt : now;
    const dec = decayValues(raw.values, from, now, this.config);
    const state = {
      ownerId: owner,
      values: dec.values,
      energy: dec.energy || raw.energy,
      updatedAt: now,
      persistedAt: raw.updatedAt,
      decay: dec.kind,
    };
    this.setTop(state);
    return state;
  }

  setTop(state) {
    const top = topEmotions(state.values, this.threshold());
    state.primary = top[0]?.id ?? null;
    state.secondary = top[1]?.id ?? null;
    state.active = top;
    return state;
  }

  persist(state, now, { history = true } = {}) {
    this.setTop(state);
    const vals = JSON.stringify(normalizeValues(state.values));
    this.db.run(
      `INSERT INTO mood_state(owner_id, vals, energy, "primary", "secondary", updated_at) VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET vals = excluded.vals, energy = excluded.energy,
         "primary" = excluded."primary", "secondary" = excluded."secondary", updated_at = excluded.updated_at`,
      state.ownerId,
      vals,
      state.energy,
      state.primary,
      state.secondary,
      now,
    );
    if (history) this.db.run('INSERT INTO mood_history(owner_id, vals, energy, ts) VALUES(?, ?, ?, ?)', state.ownerId, vals, state.energy, now);
    state.updatedAt = now;
  }

  addEvent(owner, { sessionId = null, action = 'event', emotion = null, intensity = null, event = '', reason = '', cue = null, changes = null, dedupeKey = null, source = 'tool', now }) {
    try {
      const info = this.db.run(
        `INSERT INTO mood_event(owner_id, session_id, action, emotion, intensity, event, reason, cue, changes, dedupe_key, source, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        owner,
        sessionId || null,
        action,
        emotion || null,
        intensity || null,
        event || '',
        reason || '',
        cue || null,
        JSON.stringify(changes || []),
        dedupeKey || null,
        source || 'tool',
        now,
      );
      return Number(info?.lastInsertRowid ?? 0) || null;
    } catch (error) {
      this.logger?.warn?.(`[mood] 写事件失败: ${error?.message ?? error}`);
      return null;
    }
  }

  alreadyLogged(owner, key) {
    if (!key) return false;
    return !!this.db.get('SELECT id FROM mood_event WHERE owner_id = ? AND dedupe_key = ?', owner, key);
  }

  /* -------- 读接口 -------- */

  getState(ownerRaw, { now = Date.now() } = {}) {
    const owner = this.ownerOf(ownerRaw);
    const st = this.decayed(owner, now);
    return {
      ownerId: owner,
      enabled: this.enabled(),
      threshold: this.threshold(),
      values: st.values,
      energy: st.energy,
      primary: st.primary,
      secondary: st.secondary,
      active: st.active.map((x) => ({ emotion: x.id, value: x.value })),
      updatedAt: st.updatedAt,
      decay: st.decay,
    };
  }

  events(ownerRaw, limit = 30) {
    const owner = this.ownerOf(ownerRaw);
    const n = Math.max(1, Math.min(200, Number(limit) || 30));
    return this.db
      .all('SELECT * FROM mood_event WHERE owner_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', owner, n)
      .map((r) => ({
        id: r.id,
        sessionId: r.session_id ?? null,
        action: r.action,
        emotion: r.emotion ?? null,
        intensity: r.intensity ?? null,
        event: r.event ?? '',
        reason: r.reason ?? '',
        cue: r.cue ?? null,
        changes: jsonOr(r.changes, []),
        source: r.source ?? '',
        createdAt: Number(r.created_at),
      }));
  }

  history(ownerRaw, limit = 120) {
    const owner = this.ownerOf(ownerRaw);
    const n = Math.max(1, Math.min(1000, Number(limit) || 120));
    return this.db
      .all('SELECT * FROM mood_history WHERE owner_id = ? ORDER BY ts DESC, id DESC LIMIT ?', owner, n)
      .reverse()
      .map((r) => ({ ts: Number(r.ts), energy: r.energy ?? '一般', values: normalizeValues(jsonOr(r.vals, {})) }));
  }

  summary(ownerRaw, { now = Date.now() } = {}) {
    const owner = this.ownerOf(ownerRaw);
    const row = this.db.get('SELECT owner_id, updated_at FROM mood_state WHERE owner_id = ?', owner);
    const st = this.decayed(owner, now);
    return {
      enabled: this.enabled(),
      energy: st.energy,
      hasState: !!row,
      primary: st.primary,
      secondary: st.secondary,
      updatedAt: row ? Number(row.updated_at) : null,
    };
  }

  /* -------- 写接口 -------- */

  record(input = {}) {
    const now = Number(input.now) || Date.now();
    if (!this.enabled()) return { ok: false, applied: false, reason: 'disabled' };
    const owner = this.ownerOf(input.ownerId);
    const action = String(input.action || 'event').trim();
    if (!['event', 'coax', 'sleep', 'energy'].includes(action)) return { ok: false, applied: false, reason: 'bad-action' };
    if (action === 'sleep') return this.sleep(owner, { ...input, now });
    if (action === 'energy') return this.reportEnergy(owner, { ...input, now });

    let cue = input.cue ? String(input.cue).trim() : null;
    if (cue && !CUES.includes(cue)) cue = null;
    if (action === 'coax' && !cue) cue = '被哄';
    let emotion = input.emotion ? String(input.emotion).trim() : null;
    if (emotion && !EMOTION_IDS.includes(emotion)) return { ok: false, applied: false, reason: 'bad-emotion' };
    if (!emotion && cue) emotion = CUE_DEFAULT_EMOTION[cue];
    if (!emotion) return { ok: false, applied: false, reason: 'missing-emotion' };

    const intensity = input.intensity === 'big' ? 'big' : 'small';
    const eventText = normalizeSpace(String(input.event ?? '')).slice(0, 500);
    const reason = normalizeSpace(String(input.reason ?? '')).slice(0, 500);
    if (!eventText && !reason) return { ok: false, applied: false, reason: 'missing-event' };

    const dedupeKey = sha1([owner, action, emotion, cue || '', eventText, reason].join('|'));
    if (this.alreadyLogged(owner, dedupeKey)) return { ok: true, applied: false, reason: 'dedupe', emotion };

    const cfg = this.config;
    const st = this.decayed(owner, now);
    const before = { ...st.values };
    const values = { ...st.values };
    const base = intensity === 'big' ? Math.max(1, Number(cfg.bigBase) || DEFAULTS.bigBase) : Math.max(1, Number(cfg.smallBase) || DEFAULTS.smallBase);
    const energyInput = input.energy && ENERGY_LEVELS.includes(String(input.energy)) ? String(input.energy) : null;
    let energy = energyInput || st.energy;

    let topName = null;
    let topVal = 0;
    for (const id of EMOTION_IDS) {
      if (values[id] > topVal) {
        topVal = values[id];
        topName = id;
      }
    }
    const topHigh = topVal > Number(cfg.primaryHigh ?? DEFAULTS.primaryHigh);
    const clingHigh = values['黏人'] >= Number(cfg.clingThreshold ?? DEFAULTS.clingThreshold);

    const applyGain = (target, amount) => {
      if (!(amount > 0)) return 0;
      let factor = 1;
      if (energy === '困' && EMOTION_POLARITY[target] > 0) factor *= 0.5;
      if (topHigh && target !== topName) factor *= 0.5;
      if (cue === '被回应' && clingHigh && (target === '开心' || target === '安心')) factor *= 2;
      if (cue === '被忽略' && clingHigh && target === '委屈') factor *= 1.5;
      const gain = diminish(amount * factor, values[target], 10);
      values[target] = clampNum(round1(values[target] + gain), 0, 10);
      return gain;
    };
    const subtract = (target, amount) => {
      if (!(amount > 0)) return 0;
      const drop = Math.min(values[target], amount);
      values[target] = clampNum(round1(values[target] - drop), 0, 10);
      return drop;
    };

    const primaryGain = applyGain(emotion, base);
    for (const [target, ratio] of EMOTION_COUPLING[emotion] || []) {
      if (target === emotion) continue;
      if (ratio > 0) applyGain(target, primaryGain * ratio);
      else subtract(target, primaryGain * -ratio);
    }
    if (cue) {
      for (const [target, ratio] of CUE_COUPLING[cue] || []) {
        if (target === emotion) continue;
        if (ratio > 0) applyGain(target, base * ratio);
        else subtract(target, base * -ratio);
      }
    }

    if (!energyInput) {
      if ((emotion === '炸毛' || emotion === '慌' || cue === '被凶') && primaryGain >= 1) energy = energyDown(energy);
      if ((emotion === '开心' || emotion === '安心') && primaryGain >= 1) energy = energyUp(energy);
    }

    const normalized = normalizeValues(values);
    const changes = [];
    for (const id of EMOTION_IDS) {
      const delta = round1(normalized[id] - before[id]);
      if (Math.abs(delta) >= 0.05) changes.push({ emotion: id, delta });
    }

    const next = { ownerId: owner, values: normalized, energy, updatedAt: now };
    this.persist(next, now);
    const eventId = this.addEvent(owner, {
      sessionId: input.sessionId,
      action,
      emotion,
      intensity,
      event: eventText,
      reason,
      cue,
      changes,
      dedupeKey,
      source: input.source || 'tool',
      now,
    });
    this.writeBehaviorFile(owner, now);
    this.colorMemory(owner, { emotion, intensity, event: eventText, reason, cue, source: input.source || 'tool' });
    return { ok: true, applied: true, emotion, changes, energy, primary: next.primary, secondary: next.secondary, eventId };
  }

  /** 睡一觉：× (1 − sleepDrop)，精力回精神；同一天只记一次。 */
  sleep(owner, input) {
    const now = input.now;
    const dedupeKey = sha1([owner, 'sleep', todayKey(now)].join('|'));
    if (this.alreadyLogged(owner, dedupeKey)) return { ok: true, applied: false, reason: 'dedupe' };
    const drop = clampNum(this.config.sleepDrop ?? DEFAULTS.sleepDrop, 0, 1);
    const st = this.decayed(owner, now);
    const before = { ...st.values };
    const values = blankValues();
    for (const id of EMOTION_IDS) values[id] = round1(st.values[id] * (1 - drop));
    const changes = [];
    for (const id of EMOTION_IDS) {
      const delta = round1(values[id] - before[id]);
      if (Math.abs(delta) >= 0.05) changes.push({ emotion: id, delta });
    }
    const next = { ownerId: owner, values, energy: '精神', updatedAt: now };
    this.persist(next, now);
    this.addEvent(owner, {
      sessionId: input.sessionId,
      action: 'sleep',
      event: normalizeSpace(String(input.event ?? '')) || '睡了一觉',
      reason: normalizeSpace(String(input.reason ?? '')),
      changes,
      dedupeKey,
      source: input.source || 'tool',
      now,
    });
    this.writeBehaviorFile(owner, now);
    return { ok: true, applied: true, action: 'sleep', changes, energy: '精神', primary: next.primary, secondary: next.secondary };
  }

  /** 报精力档（同一天同档只记一次）。 */
  reportEnergy(owner, input) {
    const now = input.now;
    const tier = input.energy && ENERGY_LEVELS.includes(String(input.energy)) ? String(input.energy) : null;
    if (!tier) return { ok: false, applied: false, reason: 'missing-energy' };
    const eventText = normalizeSpace(String(input.event ?? '')) || `精力：${tier}`;
    const reason = normalizeSpace(String(input.reason ?? ''));
    const dedupeKey = sha1([owner, 'energy', tier, eventText, todayKey(now)].join('|'));
    if (this.alreadyLogged(owner, dedupeKey)) return { ok: true, applied: false, reason: 'dedupe' };
    const st = this.decayed(owner, now);
    const next = { ownerId: owner, values: st.values, energy: tier, updatedAt: now };
    this.persist(next, now);
    this.addEvent(owner, {
      sessionId: input.sessionId,
      action: 'energy',
      emotion: null,
      intensity: null,
      event: eventText,
      reason,
      cue: null,
      changes: [],
      dedupeKey,
      source: input.source || 'tool',
      now,
    });
    this.writeBehaviorFile(owner, now);
    return { ok: true, applied: true, action: 'energy', energy: tier, primary: next.primary, secondary: next.secondary, changes: [] };
  }

  setValue(ownerRaw, emotion, value, { now = Date.now(), reason = '手动调整', source = 'panel' } = {}) {
    if (!this.enabled()) return { ok: false, applied: false, reason: 'disabled' };
    const owner = this.ownerOf(ownerRaw);
    const id = String(emotion || '');
    if (!EMOTION_IDS.includes(id)) throw new Error(`没有这个情绪：${emotion}`);
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error('数值不是数字');
    const nextValue = round1(clampNum(n, 0, 10));
    const st = this.decayed(owner, now);
    const before = st.values[id];
    if (Math.abs(before - nextValue) < 0.05) return { ok: true, applied: false, reason: 'unchanged', value: nextValue, emotion: id };
    const next = { ownerId: owner, values: { ...st.values, [id]: nextValue }, energy: st.energy, updatedAt: now };
    this.persist(next, now);
    this.addEvent(owner, {
      action: 'manual',
      emotion: id,
      event: '手动调整',
      reason: String(reason || ''),
      changes: [{ emotion: id, delta: round1(nextValue - before) }],
      source,
      now,
    });
    this.writeBehaviorFile(owner, now);
    return { ok: true, applied: true, value: nextValue, emotion: id, primary: next.primary, secondary: next.secondary };
  }

  setEnergy(ownerRaw, energy, { now = Date.now(), source = 'panel' } = {}) {
    if (!this.enabled()) return { ok: false, applied: false, reason: 'disabled' };
    const owner = this.ownerOf(ownerRaw);
    const tier = String(energy || '');
    if (!ENERGY_LEVELS.includes(tier)) throw new Error(`没有这个精力档：${energy}`);
    const st = this.decayed(owner, now);
    if (st.energy === tier) return { ok: true, applied: false, reason: 'unchanged', energy: tier };
    const next = { ownerId: owner, values: st.values, energy: tier, updatedAt: now };
    this.persist(next, now);
    this.addEvent(owner, { action: 'manual', emotion: null, event: '手动调整精力', reason: tier, changes: [], source, now });
    this.writeBehaviorFile(owner, now);
    return { ok: true, applied: true, energy: tier, primary: next.primary, secondary: next.secondary };
  }

  /* -------- 记忆上色 -------- */

  colorMemory(owner, { emotion, intensity, event, reason, cue, source }) {
    if (this.config.memoryColor === false) return null;
    const memory = this.memory;
    if (!memory || typeof memory.remember !== 'function') return null;
    if (!event && !reason) return null;
    const head = cue ? `${emotion}（${cue}）` : String(emotion);
    const body = [];
    if (event) body.push(event);
    if (reason && reason !== event) body.push(`来由：${reason}`);
    try {
      return memory.remember({
        ownerId: owner,
        topic: String(this.config.memoryTopic || '情绪事'),
        text: `${head}：${body.join('；')}`,
        source: source === 'panel' ? 'mood-panel' : 'mood',
        importance: intensity === 'big' ? 3 : 1.5,
        layer: 'mood',
        emotion: { label: emotion, polarity: EMOTION_POLARITY[emotion] || 0, intensity, cue: cue || null },
      });
    } catch (error) {
      this.logger?.warn?.(`[mood] 记忆上色失败: ${error?.message ?? error}`);
      return null;
    }
  }

  /* -------- 检索信号 / 读回钩子 -------- */

  searchSignal(ownerRaw, { now = Date.now() } = {}) {
    if (!this.enabled()) return null;
    const st = this.decayed(this.ownerOf(ownerRaw), now);
    const threshold = this.threshold();
    let balance = 0;
    let mass = 0;
    for (const id of EMOTION_IDS) {
      const v = st.values[id];
      if (v < threshold) continue;
      balance += v * EMOTION_POLARITY[id];
      mass += v;
    }
    if (mass <= 0) return null;
    const polarity = balance > 0.5 ? 1 : balance < -0.5 ? -1 : 0;
    if (!polarity) return null;
    return { polarity, strength: Math.min(1, mass / 10), primary: st.primary, secondary: st.secondary };
  }

  /** 读回只写「最近的事」（事 + 当时情绪 + 来由），不带分值；默认关，低于阈值的情绪不出现。 */
  renderReadback(ownerRaw, { now = Date.now() } = {}) {
    const cfg = this.config;
    if (!this.enabled() || cfg.readback !== true) return '';
    const owner = this.ownerOf(ownerRaw);
    const st = this.decayed(owner, now);
    const threshold = this.threshold();
    const limit = Math.max(1, Math.min(20, Number(cfg.readbackLimit) || 4));
    const rows = this.db.all("SELECT * FROM mood_event WHERE owner_id = ? AND action IN ('event','coax') ORDER BY created_at DESC, id DESC LIMIT ?", owner, 60);
    const lines = [];
    for (const r of rows) {
      if (!r.emotion || (st.values[r.emotion] || 0) < threshold) continue;
      const eventText = truncate(String(r.event || r.reason || '').replace(/\s+/g, ' '), 80);
      if (!eventText) continue;
      const when = fmtTime(Number(r.created_at)).slice(5);
      const why = r.reason && r.reason !== r.event ? `：${truncate(String(r.reason), 60)}` : '';
      lines.push(`- ${when} · ${eventText}（${r.emotion}${why}）`);
      if (lines.length >= limit) break;
    }
    if (lines.length === 0) return '';
    return truncate(lines.join('\n'), Math.max(60, Number(cfg.readbackChars) || 300));
  }

  /* -------- 发送层行为参数 -------- */

  getMoodBehavior(ownerRaw, { now = Date.now() } = {}) {
    const owner = this.ownerOf(ownerRaw);
    const threshold = this.threshold();
    if (!this.enabled()) return computeMoodBehavior({ owner, enabled: false, threshold, state: null, config: this.config });
    const st = this.decayed(owner, now);
    return computeMoodBehavior({
      owner,
      enabled: true,
      threshold,
      config: this.config,
      state: { values: st.values, energy: st.energy, primary: st.primary, secondary: st.secondary, active: st.active },
    });
  }

  behaviorFilePath() {
    const explicit = String(this.config.behaviorFile || '').trim();
    return explicit ? path.resolve(explicit) : path.join(this.dataRoot, 'mood', 'behavior.json');
  }

  /** 写发送层行为文件：只有行为参数，没有情绪数值/标签。 */
  writeBehaviorFile(ownerRaw, now = Date.now()) {
    if (this.config.writeBehaviorFile === false) return null;
    try {
      const owner = this.ownerOf(ownerRaw);
      const behavior = this.getMoodBehavior(owner, { now });
      const file = this.behaviorFilePath();
      ensureDir(path.dirname(file));
      atomicWrite(
        file,
        JSON.stringify({ v: 1, enabled: behavior.enabled, ts: now, owner, reply: behavior.reply, proactive: behavior.proactive, emoji: behavior.emoji }, null, 2),
      );
      return file;
    } catch (error) {
      this.logger?.warn?.(`[mood] 写行为文件失败: ${error?.message ?? error}`);
      return null;
    }
  }

  refresh(now = Date.now()) {
    return this.writeBehaviorFile(null, now);
  }
}

export function createMoodService(opts) {
  return new MoodService(opts);
}
