/**
 * 编排增强（0.2）：协作任务状态机（纯本地状态，不认识 DSH）。
 *
 * 一个「协作任务」= 目标 + 任务列表（id / 标题 / 状态 todo|doing|review|done|failed / 依赖 /
 * 角色 / 写作用域 / 验收）+ 轮次/并发/任务数上限 + 阶段 + findings + 日志。
 * 互审循环：coder submit → review（pass 且无未解决 findings → done；fail → 记 findings，退回 doing
 * 并累计轮次；轮次到上限 → failed(review_round_limit)）。
 * 写作用域只做提示（overlappingScopes / activeScopeConflicts），不阻止任何操作。
 * 数据落在 <dataDir>/modules/orchestration/orchestrations.json（JSON，原子写）。
 */
import path from 'node:path';
import { readJson, atomicWrite } from '../util/fsx.js';
import { createLogger } from '../util/misc.js';
import { truncate } from '../util/text.js';

export const ORCH_ROLES = ['planner', 'coder', 'reviewer', 'tester', 'integrator'];
export const TASK_STATUSES = ['todo', 'doing', 'review', 'done', 'failed'];
export const ORCH_STATUSES = ['active', 'done', 'failed', 'stopped'];
export const FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'note'];
export const ORCH_DEFAULTS = { maxParallel: 3, maxRounds: 2, maxTasks: 20, maxOpen: 20 };
const HARD_CAPS = { maxParallel: 8, maxRounds: 10, maxTasks: 50, maxOpen: 50 };
const LOG_LIMIT = 200;
const TASK_HISTORY_LIMIT = 30;
const MAX_TEXT = 4000;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;

/** 角色模板：给 Lead 的操作指令 / 子代理 prompt 共用。 */
export const ROLE_TEMPLATES = {
  planner: {
    key: 'planner',
    title: '拆任务',
    duty: '把目标拆成可验收的小任务：写清依赖、写作用域和验收标准；能用 guizhou_orch_plan 追加/调整任务列表，然后 submit 交回 Lead。',
  },
  coder: {
    key: 'coder',
    title: '写码',
    duty: '只改自己任务写作用域里的文件；改完运行相关测试，用 guizhou_orch_advance(action="submit") 交给审查；审查退回（有 findings）就逐条修、resolve 后再 submit。',
  },
  reviewer: {
    key: 'reviewer',
    title: '审查',
    duty: '对照任务验收标准读改动（文件 / diff / 测试输出），找出问题；用 guizhou_orch_review 给出 verdict=pass 或 fail 和 findings。只审不改——不要动别人的文件。',
  },
  tester: {
    key: 'tester',
    title: '跑测试 / 验收',
    duty: '运行测试和验收命令，把命令与结果写进 note；通过就 submit，不通过就 fail 并写清原因和证据。',
  },
  integrator: {
    key: 'integrator',
    title: '合并 / 收口',
    duty: '核对全部任务完成、没有未解决 findings，整理最终结果、改动清单与遗留问题，submit 自己的收口任务；由 Lead 在全部任务 done 后调用 guizhou_orch_finish 收口。不自动 git commit / push。',
  },
};

export class OrchestrationError extends Error {
  constructor(message, code = 'ORCH_ERROR') {
    super(message);
    this.name = 'OrchestrationError';
    this.code = code;
  }
}

function fail(message, code = 'ORCH_ERROR') {
  throw new OrchestrationError(message, code);
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** 子代理名取最后一段（模型面名字是 root/.../child 的斜杠路径 → child）。 */
export function normalizeAgentName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return '';
  const parts = raw.split('/').map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** 从 subagent/end 的 lastAssistantMessage（ContentBlock[]）或字符串里抽文本。 */
function extractSubagentOutput(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => extractSubagentOutput(item)).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.output === 'string') return value.output;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return extractSubagentOutput(value.content);
  }
  return '';
}

function cleanText(value, maxChars, label, { required = false } = {}) {
  const text = String(value ?? '').trim();
  if (required && !text) fail(`${label} 不能为空`, 'ORCH_BAD_ARG');
  if (text.length > maxChars) fail(`${label} 太长（${text.length} > ${maxChars} 字）`, 'ORCH_BAD_ARG');
  return text;
}

function strList(value, label, max = 32) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${label} 要是字符串数组`, 'ORCH_BAD_ARG');
  const out = [];
  for (const item of value) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    if (s.length > 400) fail(`${label} 里有一项太长`, 'ORCH_BAD_ARG');
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > max) fail(`${label} 最多 ${max} 项`, 'ORCH_BAD_ARG');
  return out;
}

function clampLimit(value, { min = 1, max, fallback } = {}) {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/* ------------------------------ 写作用域（只提示，不阻止） ------------------------------ */

/** 写作用域归一化：反斜杠转 /、去掉 ./ 与多余 /、去掉尾 /。大小写按 Windows 习惯不区分。 */
export function normalizeScope(scope) {
  let s = String(scope ?? '').trim().replace(/\\/g, '/');
  if (!s) return '';
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/+/g, '/').replace(/\/+$/, '');
  return s;
}

function scopeInfo(scope) {
  const raw = String(scope ?? '').trim();
  const trailing = /[\\/]$/.test(raw);
  const s = normalizeScope(raw).toLowerCase();
  if (!s) return null;
  const parts = s.split('/');
  const fixed = [];
  let wildcard = false;
  for (const part of parts) {
    if (part === '**' || /[*?[\]{}]/.test(part)) {
      wildcard = true;
      break;
    }
    fixed.push(part);
  }
  const last = fixed[fixed.length - 1] ?? '';
  // 目录判定（启发式）：带尾斜杠、带通配符，或最后一段没有扩展名（点）
  const dir = trailing || wildcard || !!(last && !last.includes('.'));
  return { prefix: fixed, wildcard, dir };
}

/** 两个写作用域是否可能重叠：公共前缀相同，且较短的一侧是目录/通配（或两边完全相同）。 */
export function scopeConflict(a, b) {
  const A = scopeInfo(a);
  const B = scopeInfo(b);
  if (!A || !B) return false;
  // 从根开始的通配（** 或 *.js 这类）：粗略当成和任何 scope 都可能重叠
  if ((A.wildcard && A.prefix.length === 0) || (B.wildcard && B.prefix.length === 0)) return true;
  const common = Math.min(A.prefix.length, B.prefix.length);
  if (common === 0) return false;
  for (let i = 0; i < common; i += 1) if (A.prefix[i] !== B.prefix[i]) return false;
  if (A.prefix.length === B.prefix.length) return true;
  const shorter = A.prefix.length < B.prefix.length ? A : B;
  return !!(shorter.wildcard || shorter.dir);
}

/** 两组写作用域的重叠对（返回 "a × b" 字符串列表）。 */
export function overlappingScopes(scopesA = [], scopesB = []) {
  const out = [];
  for (const a of scopesA ?? []) {
    for (const b of scopesB ?? []) {
      if (scopeConflict(a, b)) out.push(`${normalizeScope(a)} × ${normalizeScope(b)}`);
    }
  }
  return out;
}

/** 一对任务之间的写作用域重叠。 */
export function taskScopeOverlap(taskA, taskB) {
  return overlappingScopes(taskA?.writeScopes ?? [], taskB?.writeScopes ?? []);
}

/**
 * 写作用域冲突清单：默认看「正在进行（doing/review）」的任务 vs 其它未结束（todo/doing/review）任务。
 * 只是提示——不阻止开始，也不锁文件。
 */
export function activeScopeConflicts(orch) {
  const tasks = Array.isArray(orch?.tasks) ? orch.tasks : [];
  const live = tasks.filter((t) => t.status === 'todo' || t.status === 'doing' || t.status === 'review');
  const active = live.filter((t) => t.status === 'doing' || t.status === 'review');
  const out = [];
  const seen = new Set();
  for (const a of active) {
    for (const b of live) {
      if (a.id === b.id) continue;
      const key = [a.id, b.id].sort().join('|');
      if (seen.has(key)) continue;
      const shared = taskScopeOverlap(a, b);
      if (shared.length) {
        seen.add(key);
        out.push({ a: a.id, b: b.id, shared });
      }
    }
  }
  return out;
}

/** 规划阶段的写作用域冲突（所有未结束任务两两比较，用于 plan / create 的提示）。 */
export function planScopeConflicts(tasks) {
  const list = (tasks ?? []).filter((t) => t && t.status !== 'done' && t.status !== 'failed');
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const shared = taskScopeOverlap(list[i], list[j]);
      if (shared.length) out.push({ a: list[i].id, b: list[j].id, shared });
    }
  }
  return out;
}

/* ------------------------------ 任务图 ------------------------------ */

/** 拓扑序（依赖在前）；有环 / 未知依赖 / 重复 id 都抛 OrchestrationError。 */
export function topoOrder(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map();
  for (const t of list) {
    if (!t || typeof t.id !== 'string' || !t.id) fail('任务缺少 id', 'ORCH_BAD_TASK');
    if (byId.has(t.id)) fail(`任务 id 重复：${t.id}`, 'ORCH_DUPLICATE_TASK');
    byId.set(t.id, t);
  }
  for (const t of list) {
    for (const dep of t.dependsOn ?? []) {
      if (!byId.has(dep)) fail(`任务 ${t.id} 依赖了不存在的任务 ${dep}`, 'ORCH_BAD_DEP');
      if (dep === t.id) fail(`任务 ${t.id} 不能依赖自己`, 'ORCH_BAD_DEP');
    }
  }
  const mark = new Map();
  const order = [];
  const visit = (task, chain) => {
    const state = mark.get(task.id) ?? 0;
    if (state === 2) return;
    if (state === 1) fail(`任务依赖成环：${[...chain, task.id].join(' → ')}`, 'ORCH_CYCLE');
    mark.set(task.id, 1);
    for (const dep of task.dependsOn ?? []) visit(byId.get(dep), [...chain, task.id]);
    mark.set(task.id, 2);
    order.push(task.id);
  };
  for (const t of list) visit(t, []);
  return order;
}

/**
 * 一句话需求 → 默认 4 步计划：planner 拆任务 → coder 写码 → tester 跑测试 → integrator 收口。
 * reviewer 不需要单独建任务：任何任务 submit 进入 review 后，派一个 reviewer 子代理用
 * guizhou_orch_review 审查（pass → done；fail 带 findings → 退回 doing 返工并累计轮次）。
 */
export function defaultPlan(goal, writeScopes = []) {
  const scopes = strList(writeScopes, 'writeScopes', 16).map(normalizeScope).filter(Boolean);
  return [
    { id: 't1', title: '拆解任务与验收标准', role: 'planner', detail: `把目标拆成可验收的小任务：${truncate(String(goal ?? ''), 300)}`, acceptance: '任务列表含依赖、写作用域和验收标准' },
    { id: 't2', title: '实现目标改动', role: 'coder', dependsOn: ['t1'], writeScopes: scopes, acceptance: '改动完成，相关测试通过；审查无未解决 findings 或到轮次上限' },
    { id: 't3', title: '测试与验收', role: 'tester', dependsOn: ['t2'], acceptance: '测试命令全部通过，命令与结果写进 submit summary' },
    { id: 't4', title: '收口与总结', role: 'integrator', dependsOn: ['t2', 't3'], acceptance: '全部任务 done、无未解决 findings，整理最终结果后由 Lead 调用 guizhou_orch_finish' },
  ];
}

/**
 * 依赖是否满足：普通任务要求依赖全部 done；reviewer 角色的任务（审查任务）允许依赖处于
 * review（已提交待审）或 done——因为审查对象就是那个依赖任务。
 */
export function depsSatisfied(tasks, task) {
  const byId = new Map((tasks ?? []).map((t) => [t.id, t]));
  return (task?.dependsOn ?? []).every((dep) => {
    const status = byId.get(dep)?.status;
    if (task.role === 'reviewer') return status === 'done' || status === 'review';
    return status === 'done';
  });
}

/** 把调用方给的任务 spec 归一化成内部任务（缺 id 时用 t<N> 自动编号）。 */
function normalizeTaskSpec(spec, index, nextAutoId) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) fail(`第 ${index + 1} 个任务不是对象`, 'ORCH_BAD_ARG');
  const role = spec.role === undefined || spec.role === null || spec.role === '' ? 'coder' : String(spec.role);
  if (!ORCH_ROLES.includes(role)) fail(`任务 ${spec.id ?? index + 1} 的角色 "${spec.role}" 不认识；可用：${ORCH_ROLES.join('/')}`, 'ORCH_BAD_ARG');
  let id = spec.id === undefined || spec.id === null || spec.id === '' ? nextAutoId() : String(spec.id).trim();
  if (!TASK_ID_RE.test(id)) fail(`任务 id "${id}" 不合规（字母/数字开头，只含字母数字 _ -，最长 24）`, 'ORCH_BAD_ARG');
  const title = cleanText(spec.title, 200, `任务 ${id} 的 title`, { required: true });
  const detail = cleanText(spec.detail, MAX_TEXT, `任务 ${id} 的 detail`);
  const acceptance = cleanText(spec.acceptance, 2000, `任务 ${id} 的 acceptance`);
  const dependsOn = strList(spec.dependsOn, `任务 ${id} 的 dependsOn`, 16);
  const writeScopes = strList(spec.writeScopes, `任务 ${id} 的 writeScopes`, 16).map(normalizeScope).filter(Boolean);
  const assignee = spec.assignee === undefined || spec.assignee === null || spec.assignee === '' ? null : String(spec.assignee).slice(0, 80);
  return { id, title, detail, acceptance, role, dependsOn, writeScopes, assignee };
}

/* ------------------------------ 服务 ------------------------------ */

export class OrchestrationService {
  constructor({ dir = '', store = null, config = {}, logger = null, now = () => Date.now(), readOnly = false } = {}) {
    this.dir = dir || '';
    this.file = dir ? path.join(dir, 'orchestrations.json') : '';
    this.externalStore = store || null;
    this.config = { ...ORCH_DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
    this.logger = logger ?? createLogger(null, 'guizhou:orchestration');
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.readOnly = !!readOnly;
    this.data = this._load();
  }

  _load() {
    if (this.externalStore) {
      try {
        const loaded = this.externalStore.load?.();
        if (loaded && typeof loaded === 'object' && loaded.orchestrations) return this._normalizeStore(loaded);
      } catch (error) {
        this.logger?.warn?.(`[orchestration] 读数据失败：${error?.message ?? error}`);
      }
      return { version: 1, nextId: 1, orchestrations: {} };
    }
    if (this.file) {
      const loaded = readJson(this.file, null);
      if (loaded && typeof loaded === 'object' && loaded.orchestrations && typeof loaded.orchestrations === 'object') return this._normalizeStore(loaded);
    }
    return { version: 1, nextId: 1, orchestrations: {} };
  }

  _normalizeStore(raw) {
    const out = { version: 1, nextId: Number.isFinite(Number(raw.nextId)) ? Number(raw.nextId) : 1, orchestrations: {} };
    for (const [id, orch] of Object.entries(raw.orchestrations ?? {})) {
      if (!orch || typeof orch !== 'object') continue;
      out.orchestrations[id] = {
        ...orch,
        id: orch.id ?? id,
        team: Array.isArray(orch.team) ? orch.team : [],
        tasks: Array.isArray(orch.tasks) ? orch.tasks : [],
        findings: Array.isArray(orch.findings) ? orch.findings : [],
        logs: Array.isArray(orch.logs) ? orch.logs : [],
        limits: { ...ORCH_DEFAULTS, ...(orch.limits ?? {}) },
        teamSync: orch.teamSync ?? null,
        nextFindingId: Number(orch.nextFindingId) || 1,
        nextTaskNumber: Number(orch.nextTaskNumber) || 1,
      };
    }
    return out;
  }

  _persist() {
    if (this.readOnly) return;
    if (this.externalStore) {
      this.externalStore.save?.(this.data);
      return;
    }
    if (!this.file) return;
    try {
      atomicWrite(this.file, JSON.stringify(this.data));
    } catch (error) {
      fail(`编排数据写入失败：${error?.message ?? error}`, 'ORCH_IO');
    }
  }

  _writable() {
    if (this.readOnly) fail('编排服务是只读模式，不能修改', 'ORCH_READONLY');
  }

  _limits() {
    const cfg = this.config ?? {};
    return {
      maxParallel: clampLimit(cfg.maxParallel, { min: 1, max: HARD_CAPS.maxParallel, fallback: ORCH_DEFAULTS.maxParallel }),
      maxRounds: clampLimit(cfg.maxRounds, { min: 1, max: HARD_CAPS.maxRounds, fallback: ORCH_DEFAULTS.maxRounds }),
      maxTasks: clampLimit(cfg.maxTasks, { min: 1, max: HARD_CAPS.maxTasks, fallback: ORCH_DEFAULTS.maxTasks }),
      maxOpen: clampLimit(cfg.maxOpen, { min: 1, max: HARD_CAPS.maxOpen, fallback: ORCH_DEFAULTS.maxOpen }),
    };
  }

  _find(ownerId, id) {
    const key = String(id ?? '').trim();
    const orch = this.data.orchestrations[key];
    if (!orch || orch.ownerId !== ownerId) fail(`找不到协作任务 ${key || '（未给 orchId）'}`, 'ORCH_NOT_FOUND');
    return orch;
  }

  _task(orch, taskId) {
    const task = (orch.tasks ?? []).find((t) => t.id === String(taskId ?? '').trim());
    if (!task) fail(`协作任务 ${orch.id} 里没有任务 ${taskId || '（未给 taskId）'}`, 'ORCH_NO_TASK');
    return task;
  }

  _active(ownerId, id) {
    const orch = this._find(ownerId, id);
    if (orch.status !== 'active') fail(`协作任务 ${orch.id} 已 ${orch.status}，不能再改任务；要再推进请新建一个协作任务`, 'ORCH_CLOSED');
    return orch;
  }

  _log(orch, type, message, extra = {}) {
    const at = this.now();
    orch.logs.push({ at, type, message, ...extra });
    if (orch.logs.length > LOG_LIMIT) orch.logs.splice(0, orch.logs.length - LOG_LIMIT);
    orch.updatedAt = at;
  }

  _pushHistory(task, entry) {
    task.history.push(entry);
    if (task.history.length > TASK_HISTORY_LIMIT) task.history.splice(0, task.history.length - TASK_HISTORY_LIMIT);
    task.updatedAt = this.now();
  }

  _counts(orch) {
    const counts = { todo: 0, doing: 0, review: 0, done: 0, failed: 0 };
    for (const t of orch.tasks ?? []) if (t.status in counts) counts[t.status] += 1;
    return counts;
  }

  _activeCount(orch) {
    return (orch.tasks ?? []).filter((t) => t.status === 'doing' || t.status === 'review').length;
  }

  _openFindings(orch, taskId = null) {
    return (orch.findings ?? []).filter((f) => f.status === 'open' && (taskId === null || f.taskId === taskId));
  }

  /* ---------- 对外：创建 / 查看 / 列表 ---------- */

  create({ ownerId = 'local', sessionId = null, title, goal, tasks, team, maxRounds, maxParallel, maxTasks, writeScopes } = {}) {
    this._writable();
    const owner = String(ownerId || 'local');
    const cleanGoal = cleanText(goal, MAX_TEXT, 'goal', { required: true });
    const cleanTitle = cleanText(title, 200, 'title') || truncate(cleanGoal.replace(/\s+/g, ' '), 40);
    const limits = this._limits();
    const roundLimit = clampLimit(maxRounds, { min: 1, max: HARD_CAPS.maxRounds, fallback: limits.maxRounds });
    const parallelLimit = clampLimit(maxParallel, { min: 1, max: HARD_CAPS.maxParallel, fallback: limits.maxParallel });
    const taskLimit = clampLimit(maxTasks, { min: 1, max: HARD_CAPS.maxTasks, fallback: limits.maxTasks });
    const openCount = Object.values(this.data.orchestrations).filter((o) => o.ownerId === owner && o.status === 'active').length;
    if (openCount >= limits.maxOpen) fail(`活跃协作任务已有 ${openCount} 个（上限 ${limits.maxOpen}），先收口旧任务`, 'ORCH_TOO_MANY');

    const rawTasks = Array.isArray(tasks) && tasks.length ? tasks : defaultPlan(cleanGoal, writeScopes);
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) fail('任务列表不能为空', 'ORCH_BAD_ARG');
    if (rawTasks.length > taskLimit) fail(`任务数 ${rawTasks.length} 超过上限 ${taskLimit}`, 'ORCH_TOO_MANY_TASKS');

    // 自动 id 不能和别的 spec 的手动 id 撞：先收手动 id，再逐条生成
    const manualIds = new Set(rawTasks.map((t) => (t && typeof t === 'object' && t.id ? String(t.id).trim() : '')).filter(Boolean));
    let counter = 1;
    const usedAuto = new Set();
    const genId = () => {
      while (manualIds.has(`t${counter}`) || usedAuto.has(`t${counter}`)) counter += 1;
      const id = `t${counter}`;
      usedAuto.add(id);
      return id;
    };
    const normalized = rawTasks.map((spec, index) => normalizeTaskSpec(spec, index, genId));
    const teamList = normalizeTeam(team);
    const orch = this._buildOrch({ owner, sessionId, title: cleanTitle, goal: cleanGoal, taskSpecs: normalized, teamList, roundLimit, parallelLimit, taskLimit });

    // 任务图校验（重复 / 未知依赖 / 环）
    topoOrder(orch.tasks);

    const id = this._nextOrchId();
    orch.id = id;
    this.data.orchestrations[id] = orch;
    this._log(orch, 'created', `创建协作任务《${cleanTitle}》，${orch.tasks.length} 个任务，轮次上限 ${roundLimit}，并发上限 ${parallelLimit}`);
    this._persist();
    return clone(orch);
  }

  _nextOrchId() {
    let n = Math.max(1, Number(this.data.nextId) || 1);
    while (this.data.orchestrations[`orch-${n}`]) n += 1;
    this.data.nextId = n + 1;
    return `orch-${n}`;
  }

  _buildOrch({ owner, sessionId, title, goal, taskSpecs, teamList, roundLimit, parallelLimit, taskLimit }) {
    const at = this.now();
    const tasks = taskSpecs.map((spec) => ({
      id: spec.id,
      title: spec.title,
      detail: spec.detail,
      role: spec.role,
      dependsOn: [...spec.dependsOn],
      writeScopes: [...spec.writeScopes],
      acceptance: spec.acceptance,
      assignee: spec.assignee,
      agent: null,
      dispatch: null,
      activeRun: null,
      backfill: null,
      lastRun: null,
      subagentRuns: [],
      teamLink: null,
      teamSyncNotice: null,
      status: 'todo',
      round: 0,
      reviews: 0,
      failedReason: null,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      submittedAt: null,
      doneAt: null,
      submitSummary: '',
      history: [],
    }));
    return {
      id: '',
      ownerId: owner,
      sessionId: sessionId ?? null,
      title,
      goal,
      status: 'active',
      limits: { maxRounds: roundLimit, maxParallel: parallelLimit, maxTasks: taskLimit },
      team: teamList,
      tasks,
      findings: [],
      nextFindingId: 1,
      teamSync: null,
      logs: [],
      createdAt: at,
      updatedAt: at,
      finishedAt: null,
      finishNote: '',
    };
  }

  /** 公开读取：返回深拷贝，调用方改不坏内部状态。 */
  get(ownerId, id) {
    return clone(this._find(ownerId, id));
  }

  list(ownerId, { status = null, sessionId = null } = {}) {
    const out = [];
    for (const orch of Object.values(this.data.orchestrations)) {
      if (orch.ownerId !== ownerId) continue;
      if (status && orch.status !== status) continue;
      if (sessionId && orch.sessionId !== sessionId) continue;
      out.push(this.summary(orch));
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return out;
  }

  summary(orch) {
    return {
      id: orch.id,
      title: orch.title,
      goal: orch.goal,
      status: orch.status,
      counts: this._counts(orch),
      tasks: (orch.tasks ?? []).length,
      openFindings: this._openFindings(orch).length,
      limits: { ...orch.limits },
      createdAt: orch.createdAt,
      updatedAt: orch.updatedAt,
    };
  }

  /** 状态视图（纯计算，不改状态）。 */
  view(orch) {
    const counts = this._counts(orch);
    const ready = (orch.tasks ?? []).filter((t) => t.status === 'todo' && depsSatisfied(orch.tasks, t)).map((t) => t.id);
    const active = (orch.tasks ?? []).filter((t) => t.status === 'doing' || t.status === 'review').map((t) => t.id);
    const conflicts = activeScopeConflicts(orch);
    const openFindings = this._openFindings(orch);
    const next = this._nextActions(orch, { ready, active });
    const backfill = (orch.tasks ?? []).filter((t) => t.backfill).map((t) => ({ taskId: t.id, ...t.backfill }));
    return {
      id: orch.id,
      title: orch.title,
      goal: orch.goal,
      status: orch.status,
      counts,
      ready,
      active,
      capacity: { used: active.length, max: orch.limits.maxParallel },
      conflicts,
      openFindings: openFindings.length,
      limits: { ...orch.limits },
      backfill,
      teamSync: orch.teamSync ? { ...orch.teamSync } : null,
      next,
    };
  }

  _nextActions(orch, { ready, active }) {
    if (orch.status !== 'active') return [{ kind: 'closed', text: `协作任务已 ${orch.status}，不再推进` }];
    const actions = [];
    const byId = new Map(orch.tasks.map((t) => [t.id, t]));
    if (orch.tasks.length > 0 && orch.tasks.every((t) => t.status === 'done')) {
      actions.push({ kind: 'finish', text: `全部任务完成 → guizhou_orch_finish(orchId="${orch.id}", status="done")` });
    }
    for (const t of orch.tasks.filter((x) => x.status === 'review')) {
      actions.push({ kind: 'review', taskId: t.id, text: `派 reviewer 审 ${t.id}《${t.title}》 → guizhou_orch_dispatch(orchId="${orch.id}", taskId="${t.id}")` });
    }
    if (ready.length) {
      if (active.length >= orch.limits.maxParallel) {
        actions.push({ kind: 'wait', text: `并发已满（${active.length}/${orch.limits.maxParallel}）：等 ${active.join(', ')} 收尾或提交后再派 ${ready.join(', ')}` });
      } else {
        for (const id of ready) {
          const t = byId.get(id);
          actions.push({ kind: 'start', taskId: t.id, text: `派 ${t.role} 做 ${t.id}《${t.title}》 → guizhou_orch_dispatch(orchId="${orch.id}", taskId="${t.id}")` });
        }
      }
    }
    for (const t of orch.tasks.filter((x) => x.status === 'doing')) {
      const open = this._openFindings(orch, t.id);
      if (open.length) {
        actions.push({ kind: 'rework', taskId: t.id, text: `${t.id} 返工中：修完先解决 findings（${open.map((f) => f.id).join(', ')}）再 submit` });
      } else {
        actions.push({ kind: 'doing', taskId: t.id, text: `${t.id} 进行中：等 ${t.assignee || t.role} 完成后 submit` });
      }
    }
    for (const t of orch.tasks.filter((x) => x.status === 'failed')) {
      actions.push({ kind: 'failed', taskId: t.id, text: `${t.id} 失败（${t.failedReason || '—'}）→ guizhou_orch_advance(orchId="${orch.id}", taskId="${t.id}", action="reopen") 或 guizhou_orch_finish(orchId="${orch.id}", status="failed")` });
    }
    for (const t of orch.tasks.filter((x) => x.backfill?.text)) {
      actions.push({ kind: 'backfill', taskId: t.id, text: t.backfill.text });
    }
    return actions;
  }

  /* ---------- 对外：计划 / 改任务 ---------- */

  plan(ownerId, id, { tasks, replace = false } = {}) {
    this._writable();
    const orch = this._active(ownerId, id);
    if (!Array.isArray(tasks) || tasks.length === 0) fail('guizhou_orch_plan 需要非空的 tasks 数组（改单个任务用 taskId + patch）', 'ORCH_BAD_ARG');
    if (tasks.length > orch.limits.maxTasks) fail(`任务数 ${tasks.length} 超过上限 ${orch.limits.maxTasks}`, 'ORCH_TOO_MANY_TASKS');
    let counter = 1;
    const manualIds = new Set(tasks.map((t) => (t && typeof t === 'object' && t.id ? String(t.id).trim() : '')).filter(Boolean));
    const usedAuto = new Set();
    const genId = () => {
      while (manualIds.has(`t${counter}`) || usedAuto.has(`t${counter}`)) counter += 1;
      const out = `t${counter}`;
      usedAuto.add(out);
      return out;
    };
    const normalized = tasks.map((spec, index) => normalizeTaskSpec(spec, index, genId));
    const built = normalized.map((spec) => ({
      id: spec.id, title: spec.title, detail: spec.detail, role: spec.role,
      dependsOn: [...spec.dependsOn], writeScopes: [...spec.writeScopes], acceptance: spec.acceptance,
      assignee: spec.assignee, agent: null, dispatch: null, activeRun: null,
      backfill: null, lastRun: null, subagentRuns: [], teamLink: null, teamSyncNotice: null,
      status: 'todo', round: 0, reviews: 0,
      failedReason: null, createdAt: this.now(), updatedAt: this.now(), startedAt: null, submittedAt: null,
      doneAt: null, submitSummary: '', history: [],
    }));
    if (replace) {
      const progressed = orch.tasks.some((t) => t.status !== 'todo');
      if (progressed) fail('已有任务离开 todo，不能整体替换任务列表；用追加（不传 replace）或 guizhou_orch_advance(action="reopen")', 'ORCH_BAD_STATUS');
      if (orch.findings.length) fail('已有 findings，不能整体替换任务列表', 'ORCH_BAD_STATUS');
      topoOrder(built); // 先校验（失败不落盘、不改内存）
      orch.tasks = built;
      this._log(orch, 'planned', `整体替换任务列表：${built.length} 个任务`);
    } else {
      if (orch.tasks.length + built.length > orch.limits.maxTasks) fail(`追加后任务数 ${orch.tasks.length + built.length} 超过上限 ${orch.limits.maxTasks}`, 'ORCH_TOO_MANY_TASKS');
      const existingIds = new Set(orch.tasks.map((t) => t.id));
      for (const t of built) {
        if (existingIds.has(t.id)) fail(`任务 id 已存在：${t.id}`, 'ORCH_DUPLICATE_TASK');
      }
      topoOrder([...orch.tasks, ...built]); // 先校验（失败不落盘、不改内存）
      orch.tasks.push(...built);
      this._log(orch, 'planned', `追加 ${built.length} 个任务：${built.map((t) => t.id).join(', ')}`);
    }
    this._persist();
    return clone(orch);
  }

  updateTask(ownerId, id, taskId, patch = {}) {
    this._writable();
    const orch = this._active(ownerId, id);
    const task = this._task(orch, taskId);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('patch 要是对象', 'ORCH_BAD_ARG');
    const allowed = ['title', 'detail', 'role', 'dependsOn', 'writeScopes', 'acceptance', 'assignee', 'agent'];
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (keys.length === 0) fail('patch 里没有可改的字段', 'ORCH_BAD_ARG');
    for (const k of keys) if (!allowed.includes(k)) fail(`不能改字段 ${k}；可改：${allowed.join('/')}`, 'ORCH_BAD_ARG');
    const structural = ['role', 'dependsOn', 'writeScopes'];
    if (task.status !== 'todo' && keys.some((k) => structural.includes(k))) {
      fail(`任务 ${task.id} 已是 ${task.status}，不能再改 role / dependsOn / writeScopes（只允许 title/detail/acceptance/assignee）`, 'ORCH_BAD_STATUS');
    }
    const next = { ...task };
    if (keys.includes('title')) next.title = cleanText(patch.title, 200, 'title', { required: true });
    if (keys.includes('detail')) next.detail = cleanText(patch.detail, MAX_TEXT, 'detail');
    if (keys.includes('acceptance')) next.acceptance = cleanText(patch.acceptance, 2000, 'acceptance');
    if (keys.includes('role')) {
      const role = String(patch.role);
      if (!ORCH_ROLES.includes(role)) fail(`角色 "${patch.role}" 不认识；可用：${ORCH_ROLES.join('/')}`, 'ORCH_BAD_ARG');
      next.role = role;
    }
    if (keys.includes('dependsOn')) next.dependsOn = strList(patch.dependsOn, 'dependsOn', 16);
    if (keys.includes('writeScopes')) next.writeScopes = strList(patch.writeScopes, 'writeScopes', 16).map(normalizeScope).filter(Boolean);
    if (keys.includes('assignee')) next.assignee = patch.assignee ? String(patch.assignee).slice(0, 80) : null;
    if (keys.includes('agent')) next.agent = patch.agent ? String(patch.agent).slice(0, 80) : null;
    // 图校验用候选任务列表
    const candidate = orch.tasks.map((t) => (t.id === task.id ? next : t));
    topoOrder(candidate);
    Object.assign(task, next, { updatedAt: this.now() });
    this._log(orch, 'task.updated', `更新任务 ${task.id}：${keys.join(', ')}`);
    this._persist();
    return clone(orch);
  }

  /* ---------- 对外：任务流转 ---------- */

  advance(ownerId, id, { action, taskId, by = '', note = '', summary = '', findingIds, reason = '' } = {}) {
    this._writable();
    const orch = this._active(ownerId, id);
    const task = this._task(orch, taskId);
    const from = task.status;
    const who = cleanText(by, 80, 'by') || task.assignee || '';
    const notices = [];
    let headline = '';

    switch (String(action)) {
      case 'start': {
        if (task.status !== 'todo') fail(`非法状态流转：任务 ${task.id} 是 ${task.status}，只有 todo 才能 start`, 'ORCH_BAD_STATUS');
        const byId = new Map(orch.tasks.map((t) => [t.id, t]));
        if (!depsSatisfied(orch.tasks, task)) {
          const unmet = (task.dependsOn ?? []).filter((d) => byId.get(d)?.status !== 'done');
          fail(`依赖未完成，不能 start ${task.id}：${unmet.map((d) => `${d}(${byId.get(d)?.status ?? '?'})`).join('、')}`, 'ORCH_DEP_UNMET');
        }
        const activeCount = this._activeCount(orch);
        if (activeCount >= orch.limits.maxParallel) {
          fail(`并发上限 ${orch.limits.maxParallel} 已满（进行中：${orch.tasks.filter((t) => t.status === 'doing' || t.status === 'review').map((t) => t.id).join(', ')}）；等一个收尾或提交后再 start`, 'ORCH_CONCURRENCY');
        }
        task.status = 'doing';
        task.startedAt = this.now();
        task.dispatch = null;
        task.submitSummary = '';
        if (who) task.assignee = who;
        this._pushHistory(task, { at: this.now(), action: 'start', from, to: 'doing', by: who || null });
        this._log(orch, 'task.start', `${task.id}《${task.title}》 todo → doing${who ? `（${who}）` : ''}`, { taskId: task.id });
        headline = '已开工';
        for (const c of activeScopeConflicts(orch)) {
          if (c.a === task.id || c.b === task.id) notices.push(`写作用域提示：${c.a} 与 ${c.b} 重叠（${c.shared.join('；')}）——只是提示，不锁文件`);
        }
        break;
      }
      case 'submit': {
        if (task.status !== 'doing') fail(`非法状态流转：任务 ${task.id} 是 ${task.status}，只有 doing 才能 submit`, 'ORCH_BAD_STATUS');
        if (Array.isArray(findingIds) && findingIds.length) this._resolve(orch, task, findingIds, note || summary, who);
        task.status = 'review';
        task.submittedAt = this.now();
        task.dispatch = null;
        task.submitSummary = truncate(summary || '', 1000);
        if (who) task.assignee = who;
        this._pushHistory(task, { at: this.now(), action: 'submit', from, to: 'review', by: who || null, summary: truncate(summary || '', 300) });
        this._log(orch, 'task.submit', `${task.id}《${task.title}》 doing → review${summary ? `：${truncate(summary, 200)}` : ''}`, { taskId: task.id });
        headline = '已提交审查';
        const open = this._openFindings(orch, task.id);
        if (open.length) notices.push(`注意：还有 ${open.length} 条未解决 findings（${open.map((f) => f.id).join(', ')}）；审查要 pass 之前必须先 resolve`);
        break;
      }
      case 'resolve': {
        const ids = Array.isArray(findingIds) ? findingIds : [];
        if (!ids.length) fail('resolve 需要 findingIds（字符串数组）', 'ORCH_BAD_ARG');
        this._resolve(orch, task, ids, note || '', who);
        headline = `已解决 findings：${ids.join(', ')}`;
        break;
      }
      case 'fail': {
        if (task.status === 'done' || task.status === 'failed') fail(`非法状态流转：任务 ${task.id} 已是 ${task.status}，不能 fail`, 'ORCH_BAD_STATUS');
        const why = cleanText(reason, 2000, 'reason') || cleanText(note, 2000, 'note') || 'failed';
        task.status = 'failed';
        task.failedReason = why;
        task.dispatch = null;
        this._pushHistory(task, { at: this.now(), action: 'fail', from, to: 'failed', by: who || null, reason: why });
        this._log(orch, 'task.fail', `${task.id}《${task.title}》 ${from} → failed：${truncate(why, 200)}`, { taskId: task.id });
        headline = '标记失败';
        break;
      }
      case 'reopen': {
        if (task.status !== 'done' && task.status !== 'failed') fail(`非法状态流转：任务 ${task.id} 是 ${task.status}，只有 done/failed 才能 reopen`, 'ORCH_BAD_STATUS');
        task.status = 'todo';
        task.round = 0;
        task.failedReason = null;
        task.dispatch = null;
        task.doneAt = null;
        task.submitSummary = '';
        this._pushHistory(task, { at: this.now(), action: 'reopen', from, to: 'todo', by: who || null });
        this._log(orch, 'task.reopen', `${task.id}《${task.title}》 ${from} → todo（轮次清零）`, { taskId: task.id });
        headline = '重新打开（轮次清零）';
        break;
      }
      case 'assign': {
        if (task.status === 'done' || task.status === 'failed') fail(`任务 ${task.id} 已是 ${task.status}，不能再指派`, 'ORCH_BAD_STATUS');
        if (!who) fail('assign 需要 by（负责人名字）', 'ORCH_BAD_ARG');
        task.assignee = who;
        this._log(orch, 'task.assign', `${task.id} 指派给 ${who}`, { taskId: task.id });
        headline = `已指派给 ${who}`;
        break;
      }
      default:
        fail(`未知 action "${action}"；可用：start / submit / resolve / fail / reopen / assign`, 'ORCH_BAD_ARG');
    }
    // 任务推进了（状态变了或 resolve 了 findings）→ 旧的回填提醒/Team 提醒清掉
    if (task.backfill && (task.status !== from || action === 'resolve')) task.backfill = null;
    if (task.teamSyncNotice && task.status !== from) task.teamSyncNotice = null;
    task.updatedAt = this.now();
    this._persist();
    return { orch: clone(orch), task: clone(task), from, to: task.status, headline, notices };
  }

  _resolve(orch, task, findingIds, note = '', who = '') {
    const ids = [...new Set((findingIds ?? []).map((v) => String(v)))];
    const targets = [];
    for (const fid of ids) {
      const f = (orch.findings ?? []).find((x) => x.id === fid);
      if (!f) fail(`找不到 finding ${fid}`, 'ORCH_NO_FINDING');
      if (f.taskId !== task.id) fail(`finding ${fid} 属于任务 ${f.taskId}，不属于 ${task.id}`, 'ORCH_NO_FINDING');
      if (f.status !== 'open') fail(`finding ${fid} 已经解决过了`, 'ORCH_FINDING_CLOSED');
      targets.push(f);
    }
    for (const f of targets) {
      f.status = 'resolved';
      f.resolvedAt = this.now();
      f.resolution = truncate(note || '', 500);
      f.resolvedBy = who || null;
    }
    this._log(orch, 'findings.resolved', `解决 ${ids.join(', ')}${note ? `：${truncate(note, 160)}` : ''}`, { taskId: task.id, findingIds: ids });
  }

  /* ---------- 对外：互审 ---------- */

  review(ownerId, id, { taskId, reviewer = '', verdict, findings = [], summary = '' } = {}) {
    this._writable();
    const orch = this._active(ownerId, id);
    const task = this._task(orch, taskId);
    if (task.status !== 'review') fail(`任务 ${task.id} 当前是 ${task.status}，只有 review 状态能审查（先 guizhou_orch_advance(action="submit")）`, 'ORCH_BAD_STATUS');
    if (verdict !== 'pass' && verdict !== 'fail') fail('verdict 只能是 pass 或 fail', 'ORCH_BAD_ARG');
    const who = cleanText(reviewer, 80, 'reviewer') || task.assignee || 'reviewer';
    const list = Array.isArray(findings) ? findings : [];
    const created = [];
    let roundLimitHit = false;
    const from = task.status;

    if (verdict === 'pass') {
      if (list.length) fail('verdict=pass 不能带 findings；有要改的就用 verdict=fail 并写清楚', 'ORCH_BAD_ARG');
      const open = this._openFindings(orch, task.id);
      if (open.length) fail(`还有 ${open.length} 条未解决 findings（${open.map((f) => f.id).join(', ')}）；先 guizhou_orch_advance(action="resolve") 解决，或改判 fail`, 'ORCH_OPEN_FINDINGS');
      task.status = 'done';
      task.doneAt = this.now();
      task.reviews += 1;
      task.dispatch = null;
      task.lastReviewer = who;
      this._pushHistory(task, { at: this.now(), action: 'review.pass', from, to: 'done', by: who, summary: truncate(summary || '', 300) });
      this._log(orch, 'review.pass', `${task.id} 审查通过（${who}）→ done${summary ? `：${truncate(summary, 200)}` : ''}`, { taskId: task.id });
    } else {
      if (list.length === 0) fail('verdict=fail 至少要带一条 finding（message 必填）', 'ORCH_BAD_ARG');
      const normalized = list.map((raw, index) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`第 ${index + 1} 条 finding 不是对象`, 'ORCH_BAD_ARG');
        const message = cleanText(raw.message, 2000, `第 ${index + 1} 条 finding 的 message`, { required: true });
        const severity = raw.severity === undefined || raw.severity === null || raw.severity === '' ? 'major' : String(raw.severity);
        if (!FINDING_SEVERITIES.includes(severity)) fail(`finding severity "${raw.severity}" 不认识；可用：${FINDING_SEVERITIES.join('/')}`, 'ORCH_BAD_ARG');
        const file = raw.file ? String(raw.file).slice(0, 400) : '';
        let line = null;
        if (raw.line !== undefined && raw.line !== null && raw.line !== '') {
          const n = Number(raw.line);
          if (!Number.isInteger(n) || n < 1) fail(`finding 的 line 要是正整数，收到 ${raw.line}`, 'ORCH_BAD_ARG');
          line = n;
        }
        return { severity, file, line, message };
      });
      task.round += 1;
      task.reviews += 1;
      for (const f of normalized) {
        const item = {
          id: `f${orch.nextFindingId}`,
          taskId: task.id,
          round: task.round,
          severity: f.severity,
          file: f.file,
          line: f.line,
          message: f.message,
          status: 'open',
          createdAt: this.now(),
          createdBy: who,
          resolvedAt: null,
          resolution: '',
          resolvedBy: null,
        };
        orch.nextFindingId += 1;
        orch.findings.push(item);
        created.push(item);
      }
      roundLimitHit = task.round >= orch.limits.maxRounds;
      if (roundLimitHit) {
        task.status = 'failed';
        task.failedReason = 'review_round_limit';
        task.dispatch = null;
        this._pushHistory(task, { at: this.now(), action: 'review.fail', from, to: 'failed', by: who, round: task.round, findings: created.map((f) => f.id), roundLimitHit: true });
        this._log(orch, 'review.fail', `${task.id} 第 ${task.round}/${orch.limits.maxRounds} 轮审查未通过（${who}），到轮次上限 → failed(review_round_limit)；新增 findings ${created.map((f) => f.id).join(', ')}`, { taskId: task.id });
      } else {
        task.status = 'doing';
        task.dispatch = null;
        this._pushHistory(task, { at: this.now(), action: 'review.fail', from, to: 'doing', by: who, round: task.round, findings: created.map((f) => f.id) });
        this._log(orch, 'review.fail', `${task.id} 第 ${task.round}/${orch.limits.maxRounds} 轮审查未通过（${who}），退回返工；新增 findings ${created.map((f) => f.id).join(', ')}`, { taskId: task.id });
      }
      task.lastReviewer = who;
      if (summary) task.lastReviewSummary = truncate(summary, 500);
    }
    task.backfill = null;
    task.teamSyncNotice = null;
    task.updatedAt = this.now();
    this._persist();
    return { orch: clone(orch), task: clone(task), created: clone(created), from, to: task.status, roundLimitHit, openFindings: this._openFindings(orch, task.id).length };
  }

  /* ---------- 对外：记录派发（防重复自动派发） ---------- */

  recordDispatch(ownerId, id, taskId, info = {}) {
    this._writable();
    const orch = this._active(ownerId, id);
    const task = this._task(orch, taskId);
    if (task.status === 'done' || task.status === 'failed') fail(`任务 ${task.id} 是 ${task.status}，不再派发`, 'ORCH_BAD_STATUS');
    task.dispatch = {
      at: this.now(),
      mode: info.mode === 'auto' ? 'auto' : 'instruct',
      agent: info.agent ? String(info.agent).slice(0, 120) : null,
      provider: info.provider ? String(info.provider).slice(0, 40) : null,
      kind: info.kind ? String(info.kind).slice(0, 20) : null,
      round: task.round,
      // 子代理的 child session id（startActivation 回执）+ runId（如果宿主给）：subagent/end 靠它对上任务
      childId: info.childId ? String(info.childId).slice(0, 200) : null,
      runId: info.runId ? String(info.runId).slice(0, 200) : null,
    };
    if (info.agent) task.agent = String(info.agent).slice(0, 120);
    // 运行时链接单独存（start/submit 会清 dispatch，但子会话结束事件还得对上任务）
    task.activeRun = info.childId || info.runId
      ? { at: task.dispatch.at, childId: task.dispatch.childId, runId: task.dispatch.runId, agent: task.dispatch.agent, kind: task.dispatch.kind, round: task.dispatch.round }
      : null;
    this._log(orch, 'dispatched', `${task.id} 已派发（${task.dispatch.mode}${task.dispatch.agent ? `，agent=${task.dispatch.agent}` : ''}，kind=${task.dispatch.kind || '-'}）`, { taskId: task.id });
    this._persist();
    return clone(orch);
  }

  /* ---------- 对外：子代理运行回填（subagent/start、subagent/end） ---------- */

  /** 这个名字可能对应哪个任务：task.agent / dispatch.agent / 建议名 coder-t1 / reviewer-t1 / assignee。 */
  _agentNamesOf(task) {
    const out = new Set();
    const push = (value) => {
      const n = normalizeAgentName(value);
      if (n) out.add(n);
    };
    push(task?.agent);
    push(task?.dispatch?.agent);
    if (/^[A-Za-z][A-Za-z0-9-]{1,31}$/.test(String(task?.assignee ?? ''))) push(task.assignee);
    push(`${task?.role ?? 'coder'}-${task?.id ?? ''}`);
    push(`reviewer-${task?.id ?? ''}`);
    return out;
  }

  /**
   * 在全部协作任务里找某个子代理 run 对应的任务：
   * 1) childId（subagent/end 的 id，等于 startActivation 回执的 childId）精确匹配；
   * 2) runId；
   * 3) agent 名（只在未收口的协作任务里找，且 parentSessionId 要对得上 orch.sessionId）。
   * 找不到返回 null（不是编排派的子代理）。
   */
  locateSubagent(info = {}, { name = '' } = {}) {
    const runId = info.runId ? String(info.runId) : '';
    const childId = info.id ? String(info.id) : '';
    const agentName = normalizeAgentName(name || info.name || info.agentName || '');
    const parentSessionId = info.parentSessionId ? String(info.parentSessionId) : '';
    const orchs = Object.values(this.data.orchestrations ?? {});
    const scan = (pred, list = orchs) => {
      for (const orch of list) {
        for (const task of orch.tasks ?? []) if (pred(task, orch)) return { orch, task };
      }
      return null;
    };
    if (childId) {
      const hit = scan((t) => t.activeRun?.childId === childId || t.dispatch?.childId === childId || t.lastRun?.childId === childId);
      if (hit) return hit;
    }
    if (runId) {
      const hit = scan((t) => t.activeRun?.runId === runId || t.dispatch?.runId === runId || t.lastRun?.runId === runId);
      if (hit) return hit;
    }
    if (agentName) {
      const candidates = orchs
        .filter((o) => o.status === 'active')
        .filter((o) => !parentSessionId || !o.sessionId || o.sessionId === parentSessionId)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const hit = scan((task) => {
        if (task.dispatch?.agent === agentName || task.agent === agentName) return true;
        return this._agentNamesOf(task).has(agentName);
      }, candidates);
      if (hit) return hit;
    }
    return null;
  }

  /** subagent/start：把 childId/runId 记到任务上（instruct 模式派的也记一条运行链接，结束时能回填）。 */
  noteSubagentStart(info = {}, { name = '' } = {}) {
    this._writable();
    const hit = this.locateSubagent(info, { name });
    if (!hit) return { matched: false };
    const { orch, task } = hit;
    const agentName = normalizeAgentName(name || info.name || info.agentName || '');
    const at = this.now();
    const childId = info.id ? String(info.id).slice(0, 200) : null;
    const runId = info.runId ? String(info.runId).slice(0, 200) : null;
    task.activeRun = {
      at: task.activeRun?.at ?? at,
      childId: childId ?? task.activeRun?.childId ?? null,
      runId: runId ?? task.activeRun?.runId ?? null,
      agent: agentName || task.activeRun?.agent || task.dispatch?.agent || task.agent || null,
      kind: task.dispatch?.kind ?? task.activeRun?.kind ?? null,
      round: task.round,
    };
    if (task.dispatch) {
      if (childId) task.dispatch.childId = childId;
      if (runId) task.dispatch.runId = runId;
      if (agentName && !task.dispatch.agent) task.dispatch.agent = agentName.slice(0, 120);
    } else if (orch.status === 'active') {
      task.dispatch = {
        at,
        mode: 'instruct',
        agent: agentName ? agentName.slice(0, 120) : null,
        provider: info.provider ? String(info.provider).slice(0, 40) : null,
        kind: null,
        round: task.round,
        childId,
        runId,
        linkedBy: 'subagent/start',
      };
    }
    if (!task.agent && agentName) task.agent = agentName.slice(0, 120);
    task.updatedAt = at;
    orch.updatedAt = at;
    this._log(orch, 'subagent.start', `子代理 ${agentName || task.dispatch?.agent || '?'} 开始（child=${childId || '-'}）→ 关联任务 ${task.id}`, { taskId: task.id });
    this._persist();
    return { matched: true, ownerId: orch.ownerId, orchId: orch.id, taskId: task.id, agent: agentName || null };
  }

  /**
   * subagent/end 回填：成功但任务没推进 → 写回填提醒（半自动）；异常停止 → 自动标 failed；其余只记 lastRun。
   * 任何情况都清掉这次 run 的 dispatch（下次可重派），任务已推进/收口时不改状态。
   */
  backfillSubagentEnd(info = {}, { name = '' } = {}) {
    this._writable();
    const hit = this.locateSubagent(info, { name });
    if (!hit) return { matched: false };
    const { orch, task } = hit;
    const at = this.now();
    const stopReason = String(info.stopReason ?? info.reason ?? 'unknown').slice(0, 80) || 'unknown';
    const ok = stopReason === 'completed';
    const agentName =
      normalizeAgentName(name || info.name || info.agentName || '') || task.dispatch?.agent || task.agent || null;
    const childId = info.id ? String(info.id).slice(0, 200) : null;
    const runId = info.runId ? String(info.runId).slice(0, 200) : null;
    const output = truncate(extractSubagentOutput(info.lastAssistantMessage ?? info.output ?? info.lastMessage), 600);
    const from = task.status;
    let to = from;
    let action = 'recorded';
    let reminder = null;
    let failedReason = null;

    const dispatchMatches =
      !!task.dispatch &&
      ((childId && task.dispatch.childId === childId) ||
        (runId && task.dispatch.runId === runId) ||
        (!task.dispatch.childId && !task.dispatch.runId && !!agentName && (task.dispatch.agent === agentName || task.agent === agentName)));

    if (orch.status === 'active') {
      if (!ok) {
        if (task.status === 'todo' || task.status === 'doing') {
          task.status = 'failed';
          task.failedReason = `subagent_${stopReason}`.slice(0, 90);
          failedReason = task.failedReason;
          to = 'failed';
          action = 'failed';
          this._pushHistory(task, { at, action: 'subagent.fail', from, to: 'failed', by: agentName, reason: task.failedReason });
        } else {
          reminder = `子代理 ${agentName || '?'} 以 ${stopReason} 结束，任务 ${task.id} 仍是 ${task.status}：看它的汇报后决定重派 / 手动推进`;
        }
      } else if (task.status === 'todo' || task.status === 'doing') {
        reminder = `子代理 ${agentName || '?'} 已结束（completed），但任务 ${task.id} 还是 ${task.status}（没 start/submit）：看交付说明后 guizhou_orch_advance(action="submit"|"fail")，或重新派`;
      } else if (task.status === 'review') {
        reminder = `审查子代理 ${agentName || '?'} 已结束（completed），但任务 ${task.id} 还在 review（没调 guizhou_orch_review）：看它的结论后手动 review，或重派 reviewer`;
      }
    }
    if (dispatchMatches) task.dispatch = null;
    // 这次 run 结束了：运行时链接清掉（别动后来新派的另一个 run）
    const active = task.activeRun;
    if (
      active &&
      ((childId && active.childId === childId) ||
        (runId && active.runId === runId) ||
        (!active.childId && !active.runId && !!agentName && active.agent === agentName))
    ) {
      task.activeRun = null;
    }

    task.lastRun = { at, runId, childId, agent: agentName, stopReason, ok, from, to, action, output };
    task.subagentRuns = [...(Array.isArray(task.subagentRuns) ? task.subagentRuns : []), { at, runId, childId, agent: agentName, stopReason, ok, outcome: action }].slice(-10);
    if (reminder) action = action === 'recorded' ? 'reminder' : action;
    const text = reminder || (action === 'failed' ? `子代理 ${agentName || '?'} 以 ${stopReason} 结束 → 自动标 failed(${failedReason})` : '');
    if (text) task.backfill = { at, kind: action, text, stopReason, agent: agentName, childId };
    task.updatedAt = at;
    orch.updatedAt = at;
    this._log(orch, 'subagent.end', `${task.id}《${task.title}》子代理 ${agentName || '?'} 结束（${stopReason}）→ ${action}${text ? `：${truncate(text, 160)}` : ''}`, { taskId: task.id });
    this._persist();
    return { matched: true, ownerId: orch.ownerId, orchId: orch.id, taskId: task.id, from, to, action, reminder, stopReason, ok };
  }

  /* ---------- 对外：Team 任务板同步结果 ---------- */

  /** 记下 Team 镜像结果（teamLink/teamRevision/teamSyncNotice/teamSync 摘要）；不改任务状态。 */
  recordTeamSync(ownerId, id, { links = [], notices = [], summary = null } = {}) {
    this._writable();
    const orch = this._find(ownerId, id);
    const at = this.now();
    for (const link of Array.isArray(links) ? links : []) {
      const task = (orch.tasks ?? []).find((t) => t.id === String(link?.taskId ?? ''));
      if (!task) continue;
      task.teamLink = {
        teamTaskId: link.teamTaskId ? String(link.teamTaskId) : null,
        teamRevision: Number.isFinite(Number(link.teamRevision)) ? Number(link.teamRevision) : null,
        teamStatus: link.teamStatus ? String(link.teamStatus) : null,
        syncedAt: at,
      };
      task.updatedAt = at;
    }
    for (const notice of Array.isArray(notices) ? notices : []) {
      const task = (orch.tasks ?? []).find((t) => t.id === String(notice?.taskId ?? ''));
      if (!task) continue;
      task.teamSyncNotice = {
        at,
        kind: notice.kind ? String(notice.kind) : 'team_notice',
        text: truncate(String(notice.text ?? ''), 500),
        teamTaskId: notice.teamTaskId ? String(notice.teamTaskId) : null,
      };
      task.updatedAt = at;
    }
    orch.teamSync = {
      at,
      mode: 'mirror',
      mirrored: (orch.tasks ?? []).filter((t) => t.teamLink?.teamTaskId).length,
      total: (orch.tasks ?? []).length,
      created: Number(summary?.created) || 0,
      updated: Number(summary?.updated) || 0,
      unchanged: Number(summary?.unchanged) || 0,
      errors: Array.isArray(summary?.errors) ? summary.errors.slice(0, 5) : [],
      text: String(summary?.text ?? `已镜像 ${(orch.tasks ?? []).filter((t) => t.teamLink?.teamTaskId).length}/${(orch.tasks ?? []).length} 个任务`),
    };
    orch.updatedAt = at;
    this._log(orch, 'team.sync', `Team 任务板同步：${orch.teamSync.text}`);
    this._persist();
    return clone(orch);
  }

  /* ---------- 对外：收口 ---------- */

  finish(ownerId, id, { status = 'done', note = '', force = false } = {}) {
    this._writable();
    const orch = this._find(ownerId, id);
    if (orch.status !== 'active') fail(`协作任务 ${orch.id} 已经 ${orch.status} 了`, 'ORCH_CLOSED');
    if (!['done', 'failed', 'stopped'].includes(status)) fail('finish 的 status 只能是 done / failed / stopped', 'ORCH_BAD_ARG');
    const cleanNote = cleanText(note, 2000, 'note');
    if (status === 'done' && !force) {
      const unfinished = orch.tasks.filter((t) => t.status !== 'done');
      if (unfinished.length) fail(`还有 ${unfinished.length} 个任务没完成（${unfinished.map((t) => `${t.id}:${t.status}`).join(', ')}）；先推进到 done，或传 force=true 并写明 note`, 'ORCH_UNFINISHED');
      const open = this._openFindings(orch);
      if (open.length) fail(`还有 ${open.length} 条未解决 findings（${open.map((f) => f.id).join(', ')}）；先解决或传 force=true`, 'ORCH_OPEN_FINDINGS');
    }
    orch.status = status;
    orch.finishedAt = this.now();
    orch.finishForced = !!force && status === 'done';
    orch.finishNote = cleanNote;
    this._log(orch, 'finished', `协作任务收口：${status}${force ? '（force）' : ''}${cleanNote ? `：${truncate(cleanNote, 200)}` : ''}`);
    this._persist();
    return clone(orch);
  }
}

/** 分工名单校验：允许一人兼多角色，但必须用 note 写明理由。 */
export function normalizeTeam(team) {
  if (team === undefined || team === null) return [];
  if (!Array.isArray(team)) fail('team 要是数组：[{ name, roles, note? }]', 'ORCH_BAD_ARG');
  const out = [];
  const names = new Set();
  for (const [index, raw] of team.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`team 第 ${index + 1} 项不是对象`, 'ORCH_BAD_ARG');
    const name = cleanText(raw.name, 80, `team 第 ${index + 1} 项的 name`, { required: true });
    if (names.has(name)) fail(`team 里成员重名：${name}`, 'ORCH_BAD_ARG');
    names.add(name);
    const roles = Array.isArray(raw.roles) ? raw.roles.map((r) => String(r)) : raw.role ? [String(raw.role)] : [];
    if (!roles.length) fail(`team 成员 ${name} 没有 roles`, 'ORCH_BAD_ARG');
    for (const r of roles) if (!ORCH_ROLES.includes(r)) fail(`team 成员 ${name} 的角色 "${r}" 不认识；可用：${ORCH_ROLES.join('/')}`, 'ORCH_BAD_ARG');
    const uniq = [...new Set(roles)];
    const note = cleanText(raw.note, 500, `team 成员 ${name} 的 note`);
    if (uniq.length > 1 && !note) fail(`team 成员 ${name} 兼多个角色（${uniq.join('+')}），必须在 note 里说明为什么可以兼`, 'ORCH_BAD_ARG');
    out.push({ name, roles: uniq, note });
  }
  return out;
}

export function createOrchestrationService(opts = {}) {
  return new OrchestrationService(opts);
}
