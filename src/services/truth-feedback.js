/**
 * 记忆真实化 · 坏样本反馈（truth-feedback）：
 *   老板对上一轮回答说「不对 / 不是这个 / 记错了 / 你记错了 / 没这回事」等否定词时，
 *   把上一轮 truth 检索（查询、命中条目、来源、原话）记成一条坏样本，追加到
 *   <dataDir>/truth-feedback.jsonl（一行一条 JSON，带 date 字段），并支持把记录
 *   一条/多条转成评测题 { question, expect }。
 *
 * 数据来源：traces 里最近一条 kind='truth' 的记录（traces.latest({ sessionId, kind: 'truth' })），
 * 也可以由调用方直接把 trace 对象传进来；本模块只读写 truth-feedback.jsonl，不碰记忆库与
 * 线上 DSH 数据。
 */
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite, ensureDir, readText } from '../util/fsx.js';
import { todayKey } from '../util/text.js';

/** 否定词：命中任意一个即可（顺序即优先级）。 */
const DENIAL_PATTERNS = [
  { type: 'misremembered', re: /(?:记错了|记混了|记岔了|记反了|你记错|搞错了|弄错了|说错了|听错了|你错了)/u },
  { type: 'no_such_thing', re: /(?:没这回事|没有这回事|没那回事|没有那回事|没这件事|没有这件事|没这茬|哪有这回事|哪有这事)/u },
  { type: 'not_this', re: /(?:不是这个|不是这样|不是这个意思|不是那个|不是那回事|不是的|不是吧|不对(?!起))/u },
  { type: 'deny_said', re: /(?:我没(?:说|提|讲|聊)(?!明)|我从没(?:说|提|讲|聊)|我(?:什么|啥)时候(?:说|提|讲)过|我几时(?:说|提|讲)过|不记得(?:我)?(?:说|提|讲)过)/u },
  { type: 'nonsense', re: /(?:瞎说|胡说|瞎编|乱说|胡编)/u },
];

/** 光秃秃的一句否定（去标点后整句相等才算，避免「不错」这类误伤）。 */
const BARE_DENIALS = new Set(['不是', '不对', '错了', '错', '没有', '没这回事', '不是啊', '不对啊', '不对呀', '不是的', '不是嘛', '不是吧', '不会吧', '不']);

/** 上一轮 truth 轨迹的新鲜窗口：超过 10 分钟的不算「上一轮」（中间隔了别的对话，latest 可能拿到旧记录）。 */
export const TRUTH_FEEDBACK_MAX_AGE_MS = 10 * 60 * 1000;

/** 文件名：<dataDir>/truth-feedback.jsonl */
export function truthFeedbackPath(dataDir) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) throw new Error('缺少 dataDir');
  return path.join(dir, 'truth-feedback.jsonl');
}

/** 识别否定词：返回 { denied, type, phrase }；没有否定返回 denied:false。 */
export function classifyTruthDenial(text) {
  const s = String(text ?? '').trim();
  if (!s) return { denied: false, type: '', phrase: '' };
  for (const { type, re } of DENIAL_PATTERNS) {
    const m = re.exec(s);
    if (m) return { denied: true, type, phrase: m[0] };
  }
  const bare = s.replace(/[\s，。！？!?,.、~～…]+/gu, '');
  if (BARE_DENIALS.has(bare)) return { denied: true, type: 'bare', phrase: bare };
  return { denied: false, type: '', phrase: '' };
}

/** 消息里有没有否定词；有则返回命中的词，没有返回空串（和 detectLookback 同风格）。 */
export function detectTruthDenial(text) {
  return classifyTruthDenial(text).phrase;
}

/** 读 jsonl：按行 JSON.parse，坏行跳过；开头 BOM 与每行前可能残留的 BOM 都剥掉。 */
function readJsonl(file) {
  const raw = readText(file, '');
  if (!raw) return [];
  const out = [];
  for (const line of String(raw).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const s = line.replace(/^\uFEFF/, '').trim();
    if (!s) continue;
    try {
      const rec = JSON.parse(s);
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) out.push(rec);
    } catch {
      /* 坏行跳过，不影响其它样本 */
    }
  }
  return out;
}

/** 追加一行：先读旧内容（去 BOM），再原子写回；旧文件末尾没换行时补一个，保证一行一条。 */
function appendLine(file, obj) {
  ensureDir(path.dirname(file));
  const prev = readText(file, '') ?? '';
  let body = String(prev).replace(/^\uFEFF/, '');
  if (body && !body.endsWith('\n')) body += '\n';
  atomicWrite(file, `${body}${JSON.stringify(obj)}\n`);
}

/**
 * 记一条坏样本。
 *   - dataDir 必填；
 *   - trace：上轮 truth 轨迹（traces.latest 返回的形状）；不传时用 traces + traceId/sessionId 自己找；
 *   - text：本轮用户说否定词的那句话（如「不对，不是这个」）；
 *   - reason：可选的补充说明（手写原因时即使句子没否定词也允许记）；
 *   - 同一 owner/session/trace/问题/否定句 重复调用只记一次（duplicate:true）；
 *   - 轨迹太旧（createdAt 距 now 超过 maxAgeMs，默认 10 分钟）返回 stale-trace，不当「上一轮」；
 *   - 轨迹的 query 和本轮否定句一字不差（拿到的是本轮自己）返回 same-turn。
 * 返回 { ok, duplicate?, record, path } 或 { ok:false, reason, ... }（不抛异常，写失败返回 write-failed）。
 */
export function recordTruthFeedback({
  dataDir,
  trace = null,
  traces = null,
  traceId = null,
  ownerId = 'local',
  sessionId = null,
  text = '',
  reason = '',
  answer = '',
  now = Date.now(),
  force = false,
  maxAgeMs = TRUTH_FEEDBACK_MAX_AGE_MS,
} = {}) {
  const owner = String(ownerId || 'local');
  const userText = String(text ?? '').trim().slice(0, 500);
  const denial = classifyTruthDenial(userText);
  const why = String(reason ?? '').trim().slice(0, 300);
  if (!denial.denied && !why && !force) {
    return { ok: false, reason: 'no-denial', denial: '' };
  }
  const stamp = Number(now) || Date.now();
  const windowMs = maxAgeMs == null ? TRUTH_FEEDBACK_MAX_AGE_MS : Math.max(0, Number(maxAgeMs) || 0);

  // 找上轮 truth 轨迹：显式 trace > traceId 查表 > sessionId 最近一条（按时间窗）
  let tr = trace && typeof trace === 'object' ? trace : null;
  if (!tr && traces) {
    try {
      if (traceId != null && typeof traces.list === 'function') {
        tr = traces.list(owner, 500).find((r) => Number(r.id) === Number(traceId)) || null;
      }
      if (!tr && sessionId && typeof traces.latest === 'function') {
        tr = traces.latest({ sessionId, kind: 'truth', maxAgeMs: windowMs, now: stamp });
      }
    } catch {
      tr = null;
    }
  }
  if (!tr) return { ok: false, reason: 'no-trace', denial: denial.phrase };
  if (userText && String(tr.query ?? '').trim() === userText) {
    return { ok: false, reason: 'same-turn', denial: denial.phrase, traceId: tr.id ?? null };
  }
  // 显式传进来的旧轨迹同样按窗口挡掉（now < createdAt 视为时钟/测试夹具，不算过期）
  const ageMs = Number(tr.createdAt) > 0 ? stamp - Number(tr.createdAt) : 0;
  if (windowMs > 0 && ageMs > windowMs) {
    return { ok: false, reason: 'stale-trace', ageMs, denial: denial.phrase, traceId: tr.id ?? null };
  }

  const file = truthFeedbackPath(dataDir);
  const items = (Array.isArray(tr.items) ? tr.items : []).slice(0, 12).map((it) => ({
    id: it?.id ?? null,
    date: it?.date ?? null,
    source: it?.source ?? null,
    text: String(it?.text ?? '').slice(0, 300),
    sessionId: it?.sessionId ?? null,
    score: it?.score ?? null,
    strong: it?.strong ?? null,
    coverage: it?.coverage ?? null,
  }));
  const question = String(tr.query ?? '').trim().slice(0, 500);
  const sid = sessionId || tr.sessionId || null;
  const sig = [owner, sid || '', tr.id ?? '', question, userText, denial.phrase || why].join('|');

  // 去重：同一 trace、同一句否定不重复记
  try {
    const prev = readJsonl(file);
    const hit = prev.find((r) => r && r.sig === sig);
    if (hit) return { ok: true, duplicate: true, record: hit, path: file };
  } catch {
    /* 读旧文件失败就继续写 */
  }

  const rec = {
    v: 1,
    id: `tf_${stamp}_${randomBytes(3).toString('hex')}`,
    createdAt: stamp,
    date: todayKey(stamp),
    kind: 'truth-feedback',
    verdict: 'wrong',
    ownerId: owner,
    sessionId: sid,
    text: userText,
    denial: denial.phrase,
    denialType: denial.type,
    reason: why || undefined,
    question,
    traceQuery: question,
    traceId: tr.id ?? null,
    traceStatus: tr.status ?? null,
    traceCreatedAt: tr.createdAt ?? null,
    items,
    sources: [...new Set(items.map((it) => it.source).filter(Boolean))],
    quotes: items.map((it) => it.text).filter(Boolean),
    answer: String(answer ?? '').trim().slice(0, 500) || undefined,
    sig,
  };

  try {
    appendLine(file, rec);
  } catch (error) {
    return { ok: false, reason: 'write-failed', error: String(error?.message ?? error), denial: denial.phrase };
  }
  return { ok: true, duplicate: false, record: rec, path: file };
}

/**
 * 一步到位：本轮用户句子是否否定 → 有就找 traces 里上轮 truth → 记坏样本。
 * 下一轮接进 recall 流程时直接调这一个函数即可（见 docs/TRUTH-FEEDBACK.md）。
 */
export function recordTruthDenial({
  dataDir,
  traces = null,
  ownerId = 'local',
  sessionId = null,
  text = '',
  reason = '',
  answer = '',
  now = Date.now(),
  maxAgeMs = TRUTH_FEEDBACK_MAX_AGE_MS,
} = {}) {
  const denial = classifyTruthDenial(text);
  const why = String(reason ?? '').trim();
  if (!denial.denied && !why) return { ok: false, reason: 'no-denial', denial: '' };
  const stamp = Number(now) || Date.now();
  const windowMs = maxAgeMs == null ? TRUTH_FEEDBACK_MAX_AGE_MS : Math.max(0, Number(maxAgeMs) || 0);
  let trace = null;
  if (traces && sessionId) {
    try {
      trace = traces.latest({ sessionId, kind: 'truth', maxAgeMs: windowMs, now: stamp }) ?? null;
      if (!trace && windowMs > 0) {
        // 窗口内没有、但更早有一条：明确报 stale-trace，别悄悄当成「没有上一轮」
        const older = traces.latest({ sessionId, kind: 'truth' }) ?? null;
        if (older) {
          return {
            ok: false,
            reason: 'stale-trace',
            ageMs: Number(older.createdAt) > 0 ? stamp - Number(older.createdAt) : null,
            denial: denial.phrase,
            traceId: older.id ?? null,
          };
        }
      }
    } catch {
      trace = null;
    }
  }
  if (!trace) return { ok: false, reason: 'no-trace', denial: denial.phrase };
  return recordTruthFeedback({ dataDir, trace, ownerId, sessionId, text, reason, answer, now: stamp, maxAgeMs: windowMs });
}

/**
 * 列反馈：默认按 createdAt 倒序，支持 ownerId / sessionId / date(YYYY-MM-DD) 过滤。
 * 文件不存在返回 []；坏行跳过。
 */
export function listTruthFeedback({ dataDir, ownerId = '', sessionId = '', date = '', limit = 50 } = {}) {
  const file = truthFeedbackPath(dataDir);
  let rows = [];
  try {
    rows = readJsonl(file);
  } catch {
    return [];
  }
  const owner = String(ownerId ?? '');
  const sid = String(sessionId ?? '');
  const day = String(date ?? '');
  rows = rows.filter((rec) => {
    if (owner && String(rec.ownerId ?? 'local') !== owner) return false;
    if (sid && String(rec.sessionId ?? '') !== sid) return false;
    if (day && String(rec.date ?? '') !== day) return false;
    return true;
  });
  rows.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const n = Math.max(1, Math.min(500, Number(limit) || 50));
  return rows.slice(0, n);
}

/**
 * 把一条反馈转成评测题：
 *   { id, question, expect: { verdict:'wrong', status:['miss','partial'], rejectTexts, rejectSources, deny, reason, note }, source }
 * question = 上一轮触发 truth 的用户问题；expect.rejectTexts = 不该再被引用的原话。
 */
export function toEvalCase(record) {
  if (!record || typeof record !== 'object') throw new Error('缺少反馈记录');
  const items = Array.isArray(record.items) ? record.items : [];
  const question = String(record.question ?? record.traceQuery ?? '').trim() || String(record.text ?? '').trim();
  if (!question) throw new Error('反馈记录里没有问题文本（question 和 text 都为空）');
  return {
    id: `eval_${record.id || record.traceId || ''}`,
    question,
    expect: {
      verdict: 'wrong',
      status: ['miss', 'partial'],
      rejectTexts: items.map((it) => String(it?.text ?? '')).filter(Boolean),
      rejectSources: [...new Set(items.map((it) => it?.source).filter(Boolean))],
      deny: String(record.text ?? ''),
      reason: String(record.reason || record.denial || ''),
      note: '用户否定了上一轮 truth 召回：重新查证应为 miss/partial，或至少不得再引用 rejectTexts 里的话作答；查不到就直说记错了/记不清。',
    },
    source: {
      feedbackId: record.id ?? null,
      traceId: record.traceId ?? null,
      date: record.date ?? '',
      traceStatus: record.traceStatus ?? '',
    },
  };
}

/** 多条反馈一起转评测题。 */
export function toEvalCases(records) {
  if (!Array.isArray(records)) return [];
  return records.map((r) => toEvalCase(r));
}
