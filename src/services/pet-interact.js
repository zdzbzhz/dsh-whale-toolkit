/**
 * 桌宠互动（页内浮层 / 桌面窗口 戳、双击、拖）→ 情绪事件（mood.record，source: 'pet'）。
 *
 * 映射口径（2026-12-31 定）：
 *   poke 连击 1–2（小事）：头/脸 → 害羞；身体 → 开心；尾巴 → 炸毛；其它 → 好奇
 *   poke 连击 3–4（大事）：害羞；连击 ≥5（大事）：炸毛
 *   double → 开心（小事）；drag → 委屈（小事）；hover 不记
 * 防刷：同 owner 同一个 action 30 秒内只记 1 条（内存里记时间，不查库）。
 * 纯逻辑 mapPetInteraction / validatePetSay 可单测；HTTP 入口在 ui/settings-server.js：
 *   POST /api/pet/interact、POST /api/pet/say
 */
export const PET_INTERACT_ACTIONS = ['poke', 'double', 'drag', 'hover'];
export const PET_INTERACT_REGIONS = ['head', 'body', 'tail', 'other'];
export const PET_INTERACT_WINDOW_MS = 30_000;
export const PET_SAY_MAX_CHARS = 2000;

const REGION_TEXT = { head: '脸上', body: '身上', tail: '尾巴上', other: '身上' };

/** 归一化：action 小写；streak ≥ 1 的整数（缺省/非法按 1）；region 不认识按 other。 */
export function normalizePetInteraction(input = {}) {
  const action = String(input?.action ?? '').trim().toLowerCase();
  const regionRaw = String(input?.region ?? '').trim().toLowerCase();
  const region = PET_INTERACT_REGIONS.includes(regionRaw) ? regionRaw : 'other';
  const n = Number(input?.streak);
  const streak = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  return { action, region, streak };
}

/**
 * 互动 → 一条情绪事件（纯函数）。hover / 不认识的动作返回 null（不记）。
 * @returns {{emotion: string, intensity: 'small'|'big', event: string, reason: string}|null}
 */
export function mapPetInteraction(input = {}) {
  const { action, region, streak } = normalizePetInteraction(input);
  const where = REGION_TEXT[region];
  if (action === 'poke') {
    if (streak >= 5) {
      return { emotion: '炸毛', intensity: 'big', event: `被戳了（连击 ${streak} 下，戳在${where}）`, reason: '被连着戳了好多下' };
    }
    if (streak >= 3) {
      return { emotion: '害羞', intensity: 'big', event: `被戳了（连击 ${streak} 下，戳在${where}）`, reason: '被连续戳了好几下' };
    }
    if (region === 'head') return { emotion: '害羞', intensity: 'small', event: `被戳了（戳在${where}）`, reason: '被戳了戳脸' };
    if (region === 'tail') return { emotion: '炸毛', intensity: 'small', event: `被戳了（戳在${where}）`, reason: '尾巴被戳了，有点炸毛' };
    if (region === 'body') return { emotion: '开心', intensity: 'small', event: `被戳了（戳在${where}）`, reason: '被戳了戳身子' };
    return { emotion: '好奇', intensity: 'small', event: '被戳了一下', reason: '被戳了戳' };
  }
  if (action === 'double') return { emotion: '开心', intensity: 'small', event: '被双击了', reason: '被双击了' };
  if (action === 'drag') return { emotion: '委屈', intensity: 'small', event: '被拖来拖去了', reason: '被拉着到处放' };
  return null;
}

/** 给前端做反应用的「小份」情绪状态（不带 15 个分值明细）。 */
export function trimPetMoodState(state) {
  if (!state || typeof state !== 'object') return null;
  return {
    enabled: state.enabled !== false,
    energy: state.energy ?? '一般',
    primary: state.primary ?? null,
    secondary: state.secondary ?? null,
    active: Array.isArray(state.active) ? state.active.slice(0, 5).map((x) => ({ emotion: x.emotion, value: x.value })) : [],
  };
}

/* 30 秒防刷的内存表：每个 mood 服务一份（WeakMap，服务没了自动回收）。 */
const LAST_BY_MOOD = new WeakMap();

function lastMapOf(mood) {
  let map = LAST_BY_MOOD.get(mood);
  if (!map) {
    map = new Map();
    LAST_BY_MOOD.set(mood, map);
  }
  return map;
}

/** 清掉某个 mood 的防刷记录（测试 / 热重载用）。 */
export function clearPetInteractState(mood) {
  LAST_BY_MOOD.delete(mood);
}

/**
 * 记一次桌宠互动：映射 → 30 秒防刷（同 owner 同 action）→ mood.record（action:'event'，source:'pet'）。
 * 没记也照样回 state（前端拿来做反应）。mood 缺失由调用方（handleApi）先挡。
 */
export function recordPetInteraction({ mood, input = {}, ownerId = '', sessionId = null, now = Date.now(), windowMs = PET_INTERACT_WINDOW_MS } = {}) {
  const owner = typeof mood?.ownerOf === 'function' ? mood.ownerOf(ownerId) : String(ownerId || 'local');
  const nowMs = Number(now) || Date.now();
  const stateNow = () => trimPetMoodState(mood.getState(owner, { now: nowMs }));
  const { action } = normalizePetInteraction(input);
  const plan = mapPetInteraction(input);
  if (!plan) return { recorded: false, reason: action === 'hover' ? 'hover 不记情绪' : `不认识的动作：${action || '(空)'}`, state: stateNow() };

  const key = `${owner}|${action}`;
  const map = lastMapOf(mood);
  const last = map.get(key);
  if (last !== undefined && nowMs - last >= 0 && nowMs - last < windowMs) {
    return { recorded: false, reason: '刚才记过了（同样的动作 30 秒内只记一次）', state: stateNow() };
  }

  const res = mood.record({
    ownerId: owner,
    sessionId: sessionId || null,
    action: 'event',
    emotion: plan.emotion,
    intensity: plan.intensity,
    event: plan.event,
    reason: plan.reason,
    cue: null,
    energy: null,
    source: 'pet',
    now: nowMs,
  });
  if (res && res.ok && res.applied) {
    map.set(key, nowMs);
    return { recorded: true, emotion: plan.emotion, intensity: plan.intensity, event: plan.event, reason: plan.reason, state: stateNow() };
  }
  if (res && res.ok && res.applied === false && res.reason === 'dedupe') {
    map.set(key, nowMs);
    return { recorded: false, reason: '同一句互动事件刚记过（情绪模块去重）', state: stateNow() };
  }
  if (res && res.ok === false && res.reason === 'disabled') {
    return { recorded: false, reason: '情绪模块关着，没记', state: stateNow() };
  }
  return { recorded: false, reason: `没记成：${res?.reason || '情绪模块没接受这条事件'}`, state: stateNow() };
}

/** 桌宠输入框：校验 text（trim 后 1–2000 字），返回 trim 过的正文；不合法抛中文错误。 */
export function validatePetSay(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new Error('要说的话是空的（写点什么再发）');
  const len = [...text].length;
  if (len > PET_SAY_MAX_CHARS) throw new Error(`说得太长了（${len} 字，最多 ${PET_SAY_MAX_CHARS} 字）`);
  return text;
}
