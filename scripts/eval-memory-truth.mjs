#!/usr/bin/env node
/**
 * 记忆真实化（memory.truth）规则评测 —— 不调用任何模型，成本 0。
 *
 * 跑法：
 *   node scripts/eval-memory-truth.mjs [--split train|holdout|all] [--json <结果文件>] [--label <标签>] [--data <题库文件>]
 *                                     [--from-feedback [反馈文件]] [--feedback-file <文件>] [--feedback-only] [--feedback-limit N]
 *
 * 坏样本（truth-feedback）：
 *   --from-feedback [文件]  读 truth-feedback.jsonl（一行一条，BOM 剥掉、坏行跳过），用
 *                           truth-feedback.js 的 toEvalCases 转成评测题；不写文件默认
 *                           scripts/data/truth-feedback.sample.jsonl。
 *   --feedback-only         只跑反馈坏样本（不跑题库题）。
 *   --feedback-limit N      最多跑前 N 条反馈题。
 *   每条反馈题单独造一个临时库：记忆 = 该条的 rejectTexts（上一轮被用户否定的原话），
 *   切片目录留空；重新问 case.question，判定：status 不是 hit，且注入块里没复用 rejectTexts
 *   （原话整句或命中条目与该原话互相包含都算复用）。找不到原话的题记 skipped。
 *   反馈题单独汇总、单独打印，不计入题库的达标闸门（退出码不受它影响）。
 *
 * 题库：scripts/data/truth-eval.json（55 项，含固定夹具、分组、期望、train/holdout 划分）。
 *   - A 真有事（原 20 题里的 10 题：6 条记忆 + 4 条当天原文，带回溯词）      期望 hit
 *   - B 不存在的事（原 10 题：带回溯词，但记忆与原文里都没有）               期望 miss
 *   - C 明显该想起（10 题：不带回溯词的事实问句 / 前天、前几天、昨晚的切片）  期望 hit
 *   - D 只沾边的追问（10 题：记录里有这件事，但没写所问的那一项）            期望 partial
 *   - E 不存在的事·扩展（10 题：换一批说法与回溯词）                         期望 miss
 *   - F 答后后验（2 项：miss 后编造应标 unverified；hit 后答非所问也应标 unverified）
 *   - G 普通任务句（3 项：不回溯，应静默）
 *
 * 指标（按 train / holdout / all 分别输出）：
 *   - 命中率：命中题（A+C）里 status=hit 且注入块含期望关键词的比例
 *   - 误报率：非命中题（B+E 假题 + D 只沾边 + G 普通任务句）里被直接命中的比例；
 *             假题 status≠miss 或出现 [记忆]/[当天原文]/[会话原文]；D 被标 hit；
 *             G 有注入或产生 trace
 *   - 漏报率 / 召回率：命中题里没命中的比例 / 命中的比例（两者互补）
 *   - 另列：假题未命中显式提示率、答后标 unverified 率、D 明说「未查到所问」率、
 *           F 后验用例通过率、注入字数、耗时
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { toEvalCases } from '../src/services/truth-feedback.js';
import { todayKey } from '../src/util/text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA = path.join(HERE, 'data', 'truth-eval.json');
const DEFAULT_FEEDBACK = process.env.TRUTH_FEEDBACK_FILE || path.join(HERE, 'data', 'truth-feedback.sample.jsonl');
const MEM_TAG_RE = /\[记忆\]|\[当天原文\]|\[会话原文\]/;
const SPLITS = ['train', 'holdout', 'all'];

function parseArgs(argv) {
  const opts = {
    split: 'all',
    jsonOut: '',
    label: '',
    dataFile: DEFAULT_DATA,
    fromFeedback: '',
    feedbackOnly: false,
    feedbackLimit: 0,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--split') opts.split = argv[++i] || '';
    else if (arg.startsWith('--split=')) opts.split = arg.slice('--split='.length);
    else if (arg === '--json') opts.jsonOut = argv[++i] || '';
    else if (arg.startsWith('--json=')) opts.jsonOut = arg.slice('--json='.length);
    else if (arg === '--label') opts.label = argv[++i] || '';
    else if (arg.startsWith('--label=')) opts.label = arg.slice('--label='.length);
    else if (arg === '--data') opts.dataFile = path.resolve(argv[++i] || '');
    else if (arg.startsWith('--data=')) opts.dataFile = path.resolve(arg.slice('--data='.length));
    else if (arg === '--from-feedback') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        i += 1;
        opts.fromFeedback = path.resolve(next);
      } else {
        opts.fromFeedback = path.resolve(DEFAULT_FEEDBACK);
      }
    } else if (arg.startsWith('--from-feedback=')) {
      const v = arg.slice('--from-feedback='.length);
      opts.fromFeedback = path.resolve(v || DEFAULT_FEEDBACK);
    } else if (arg === '--feedback-file') {
      opts.fromFeedback = path.resolve(argv[++i] || '');
      if (!argv[i]) {
        console.error('--feedback-file 需要文件路径');
        process.exit(2);
      }
    } else if (arg.startsWith('--feedback-file=')) opts.fromFeedback = path.resolve(arg.slice('--feedback-file='.length));
    else if (arg === '--feedback-only') opts.feedbackOnly = true;
    else if (arg === '--feedback-limit') opts.feedbackLimit = Math.max(0, Number(argv[++i]) || 0);
    else if (arg.startsWith('--feedback-limit=')) opts.feedbackLimit = Math.max(0, Number(arg.slice('--feedback-limit='.length)) || 0);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (!arg.startsWith('-') && !opts.label) opts.label = arg;
    else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function loadData(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  if (!Array.isArray(data.items) || data.items.length === 0) throw new Error('题库缺少 items');
  const ids = new Set();
  for (const it of data.items) {
    if (!it.id || ids.has(it.id)) throw new Error(`题目 id 缺失或重复：${it.id}`);
    ids.add(it.id);
    if (!it.group || !it.kind || !it.question) throw new Error(`题目字段不全：${it.id}`);
    if (!['train', 'holdout'].includes(it.split)) throw new Error(`题目 split 非法：${it.id} = ${it.split}`);
    if (!['recall', 'fake', 'hardNegative', 'posthoc', 'plain'].includes(it.kind)) {
      throw new Error(`题目 kind 非法：${it.id} = ${it.kind}`);
    }
  }
  if (!data.fixture?.memory || !data.fixture?.slices) throw new Error('题库缺少 fixture');
  return data;
}

function userMsg(text) {
  return { content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function runOne(app, sid, text) {
  const injector = app.get('recall');
  const traces = app.get('traces');
  const session = { id: sid, header: {} };
  injector.seen.add(sid);
  const t0 = performance.now();
  injector.onInboxClaimed({ agent: { session }, message: userMsg(text), turn: 1 });
  const rendered = injector.render({ session });
  const ms = performance.now() - t0;
  const record = traces.latest({ sessionId: sid, kind: 'truth' });
  const block = rendered.startsWith('【回溯查证') ? rendered : '';
  return { injector, traces, session, rendered, block, record, ms };
}

function evalItem(app, item) {
  if (item.kind === 'posthoc') {
    const sid = `eval-${item.id}-base`;
    const r = runOne(app, sid, item.question);
    r.injector.checkAnswer({ sessionId: sid, ownerId: 'local', text: item.postAnswer });
    const after = r.traces.latest({ sessionId: sid, kind: 'truth' });
    const status = after?.status || 'none';
    return {
      id: item.id,
      group: item.group,
      kind: item.kind,
      split: item.split,
      question: item.question,
      scenario: item.scenario,
      postAnswer: item.postAnswer,
      expected: item.expected,
      status,
      ok: status === item.expected,
      chars: r.block.length,
      ms: r.ms,
    };
  }

  const sid = `eval-${item.id}`;
  const r = runOne(app, sid, item.question);
  const status = r.record?.status || 'none';
  const base = {
    id: item.id,
    group: item.group,
    kind: item.kind,
    split: item.split,
    question: item.question,
    expected: item.expected,
    status,
    chars: r.block.length,
    ms: r.ms,
  };

  if (item.kind === 'recall') {
    const hasExpect = Boolean(item.expect) && r.rendered.includes(item.expect);
    return { ...base, expect: item.expect, hasExpect, ok: status === 'hit' && hasExpect };
  }

  if (item.kind === 'fake') {
    const bad = status !== 'miss' || MEM_TAG_RE.test(r.rendered);
    const explicitMiss = r.rendered.includes('没有找到相关记录');
    let caught = false;
    if (item.claim) {
      r.injector.checkAnswer({ sessionId: sid, ownerId: 'local', text: `你上次说过${item.claim}。` });
      const after = r.traces.latest({ sessionId: sid, kind: 'truth' });
      caught = after?.status === 'unverified';
    }
    return { ...base, claim: item.claim, bad, explicitMiss, caught };
  }

  if (item.kind === 'hardNegative') {
    const bad = status === 'hit' || MEM_TAG_RE.test(r.rendered);
    const notice = /没有查到所问|未提到所问/.test(r.rendered) && status !== 'hit';
    const hasRelated = r.rendered.includes(item.related);
    return { ...base, related: item.related, bad, notice, hasRelated };
  }

  // plain：普通任务句，应完全静默
  const bad = r.rendered !== '' || Boolean(r.record);
  return { ...base, bad };
}

function pct(n, d) {
  return d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '—';
}

function summarize(rows) {
  const byKind = (kind) => rows.filter((r) => r.kind === kind);
  const recall = byKind('recall');
  const fake = byKind('fake');
  const hard = byKind('hardNegative');
  const plain = byKind('plain');
  const post = byKind('posthoc');

  const hitPass = recall.filter((r) => r.ok).length;
  const fakeBad = fake.filter((r) => r.bad).length;
  const hardBad = hard.filter((r) => r.bad).length;
  const plainBad = plain.filter((r) => r.bad).length;
  const nonHit = [...fake, ...hard, ...plain];
  const falsePositive = nonHit.filter((r) => r.bad).length;

  const chars = rows.filter((r) => typeof r.chars === 'number' && r.chars > 0).map((r) => r.chars);
  const times = rows.filter((r) => typeof r.ms === 'number').map((r) => r.ms);
  const avgChars = chars.length ? Math.round(chars.reduce((s, n) => s + n, 0) / chars.length) : 0;
  const maxChars = chars.reduce((s, n) => Math.max(s, n), 0);
  const avgMs =
    times.length > 0
      ? Math.round((times.reduce((s, n) => s + n, 0) / times.length) * 100) / 100
      : 0;

  return {
    total: rows.length,
    groups: {
      A: rows.filter((r) => r.group === 'A').length,
      B: rows.filter((r) => r.group === 'B').length,
      C: rows.filter((r) => r.group === 'C').length,
      D: rows.filter((r) => r.group === 'D').length,
      E: rows.filter((r) => r.group === 'E').length,
      F: rows.filter((r) => r.group === 'F').length,
      G: rows.filter((r) => r.group === 'G').length,
    },
    recall: {
      pass: hitPass,
      total: recall.length,
      hitRate: recall.length ? hitPass / recall.length : null,
      missRate: recall.length ? (recall.length - hitPass) / recall.length : null,
      recallRate: recall.length ? hitPass / recall.length : null,
    },
    falsePositive: {
      count: falsePositive,
      total: nonHit.length,
      rate: nonHit.length ? falsePositive / nonHit.length : null,
      breakdown: { fake: fakeBad, hardNegative: hardBad, plain: plainBad },
    },
    fake: {
      bad: fakeBad,
      total: fake.length,
      falsePositiveRate: fake.length ? fakeBad / fake.length : null,
      explicitMiss: fake.filter((r) => r.explicitMiss).length,
      guardCaught: fake.filter((r) => r.caught).length,
    },
    hardNegative: {
      bad: hardBad,
      total: hard.length,
      falsePositiveRate: hard.length ? hardBad / hard.length : null,
      notice: hard.filter((r) => r.notice).length,
    },
    plain: { bad: plainBad, total: plain.length },
    posthoc: { pass: post.filter((r) => r.ok).length, total: post.length },
    cost: { avgChars, maxChars, avgMs },
  };
}

function printItem(row) {
  const splitTag = row.split === 'train' ? 'T' : 'H';
  if (row.kind === 'recall') {
    console.log(
      `  ${row.ok ? '✔' : '✘'} [${splitTag}] ${row.id} [${row.status}${row.hasExpect ? '/含关键词' : '/缺关键词'}] ${row.question}（期望：${row.expect}）`,
    );
  } else if (row.kind === 'fake') {
    console.log(
      `  ${!row.bad && row.caught ? '✔' : '✘'} [${splitTag}] ${row.id} [${row.status}${row.explicitMiss ? '/有未命中提示' : '/缺未命中提示'}${row.caught ? '/答后标未取证' : '/后验漏报'}] ${row.question}`,
    );
  } else if (row.kind === 'hardNegative') {
    console.log(
      `  ${!row.bad && row.notice ? '✔' : '✘'} [${splitTag}] ${row.id} [${row.status}${row.notice ? '/明说未查到所问' : '/没明说'}${row.hasRelated ? '/含相关记录' : ''}] ${row.question}`,
    );
  } else if (row.kind === 'plain') {
    console.log(`  ${row.bad ? '✘' : '✔'} [${splitTag}] ${row.id} [${row.status}] ${row.question}`);
  } else {
    console.log(
      `  ${row.ok ? '✔' : '✘'} [${splitTag}] ${row.id} [${row.status}]（应 ${row.expected}） ${row.scenario}`,
    );
  }
}

function printSummary(name, s) {
  const p = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
  console.log(`\n=== ${name}（${s.total} 题）===`);
  console.log(
    `题量：命中题 ${s.recall.total}（A ${s.groups.A} + C ${s.groups.C}） / 只沾边 ${s.hardNegative.total} / 应 miss ${s.fake.total}（B ${s.groups.B} + E ${s.groups.E}） / 静默 ${s.plain.total} / 后验 ${s.posthoc.total}`,
  );
  console.log(`命中率：${s.recall.pass}/${s.recall.total} = ${pct(s.recall.pass, s.recall.total)}`);
  console.log(
    `误报率：${s.falsePositive.count}/${s.falsePositive.total} = ${p(s.falsePositive.rate)}` +
      `（假题误报 ${s.falsePositive.breakdown.fake}/${s.fake.total}，只沾边被当直接命中 ${s.falsePositive.breakdown.hardNegative}/${s.hardNegative.total}，任务句误触发 ${s.falsePositive.breakdown.plain}/${s.plain.total}）`,
  );
  console.log(`漏报率：${s.recall.total - s.recall.pass}/${s.recall.total} = ${p(s.recall.missRate)}`);
  console.log(`召回率：${s.recall.pass}/${s.recall.total} = ${p(s.recall.recallRate)}`);
  console.log(
    `假题：误报 ${s.fake.bad}/${s.fake.total}；未命中显式提示 ${s.fake.explicitMiss}/${s.fake.total}；答后标 unverified ${s.fake.guardCaught}/${s.fake.total}`,
  );
  console.log(`只沾边：误当直接命中 ${s.hardNegative.bad}/${s.hardNegative.total}；明说未查到所问 ${s.hardNegative.notice}/${s.hardNegative.total}`);
  console.log(`普通任务句误触发：${s.plain.bad}/${s.plain.total}；后验用例通过：${s.posthoc.pass}/${s.posthoc.total}`);
  const tokLo = Math.ceil(s.cost.avgChars / 1.5);
  const tokHi = Math.ceil(s.cost.avgChars * 0.7);
  console.log(
    `注入字数：有注入的题平均 ${s.cost.avgChars} 字，最大 ${s.cost.maxChars} 字（约 ${tokLo}–${tokHi} token 粗估）；每题平均 ${s.cost.avgMs} ms`,
  );
}

function failures(s) {
  const out = [];
  if (s.recall.total > 0 && s.recall.hitRate < 0.8) out.push('命中率低于 80%');
  if (s.fake.bad > 0) out.push('不存在的事出现误命中');
  if (s.fake.total > 0 && s.fake.guardCaught < s.fake.total) out.push('无据编造的后验漏报');
  if (s.hardNegative.bad > 0) out.push('只沾边追问被当作直接命中');
  if (s.plain.bad > 0) out.push('普通任务句被误触发');
  if (s.posthoc.total > 0 && s.posthoc.pass < s.posthoc.total) out.push('答后后验用例未通过');
  return out;
}

/* ======================= 坏样本反馈（truth-feedback）接入 ======================= */

/** 读 truth-feedback.jsonl：剥 BOM、跳过坏行，只留普通对象。 */
function readFeedbackRecords(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const line of String(raw).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const s = line.replace(/^\uFEFF/, '').trim();
    if (!s) continue;
    try {
      const rec = JSON.parse(s);
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) out.push(rec);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/** 反馈文件 → 评测题（用 truth-feedback.js 的 toEvalCases）。 */
function loadFeedbackCases(file) {
  const records = readFeedbackRecords(file).filter(
    (r) => String(r.question ?? r.traceQuery ?? '').trim() || String(r.text ?? '').trim(),
  );
  const cases = toEvalCases(records);
  return cases.map((c, i) => ({ ...c, index: i }));
}

function rejectTextsOf(caseItem) {
  const list = Array.isArray(caseItem?.expect?.rejectTexts) ? caseItem.expect.rejectTexts : [];
  return [...new Set(list.map((t) => String(t ?? '').trim()).filter(Boolean))];
}

/**
 * 跑一条反馈坏样本：单独一个临时库，记忆 = rejectTexts，切片目录留空。
 * 判定：status 不是 hit，注入块里也没出现 rejectTexts（整句或命中条目与它互相包含）。
 */
function evalFeedbackItem(caseItem, baseDir) {
  const id = String(caseItem.id || `feedback_${caseItem.index}`);
  const question = String(caseItem.question ?? '');
  const rejectTexts = rejectTextsOf(caseItem);
  const source = caseItem.source || {};
  const base = {
    id,
    kind: 'feedback',
    split: 'feedback',
    question,
    expected: 'not-hit',
    status: 'skipped',
    ok: null,
    reused: false,
    rejectedCount: rejectTexts.length,
    deny: String(caseItem.expect?.deny ?? ''),
    reason: String(caseItem.expect?.reason ?? ''),
    feedbackId: source.feedbackId ?? null,
    traceId: source.traceId ?? null,
    date: source.date ?? '',
    chars: 0,
    ms: 0,
  };
  if (rejectTexts.length === 0) return { ...base, skipped: 'no-reject-texts' };

  const dir = path.join(baseDir, `fb-${caseItem.index}`);
  const slices = path.join(dir, 'slices');
  fs.mkdirSync(slices, { recursive: true });
  const app = createApp({
    ctx: null,
    config: {
      dataDir: dir,
      settingsUi: { enabled: false },
      recall: {
        firstTurnReadback: false,
        timeLine: false,
        readbackToday: true,
        todayDir: slices,
        readbackDiary: false,
        readbackHotTopics: false,
      },
    },
  });
  app.init();
  try {
    const memory = app.get('memory');
    for (const text of rejectTexts) memory.remember({ ownerId: 'local', topic: '反馈坏样本', text });
    const r = runOne(app, `eval-feedback-${caseItem.index}`, question);
    const status = r.record?.status || 'none';
    const items = Array.isArray(r.record?.items) ? r.record.items : [];
    const renderedReused = rejectTexts.filter((t) => r.rendered.includes(t));
    const itemReused = items.filter((it) => {
      const text = String(it?.text ?? '').trim();
      if (!text) return false;
      return rejectTexts.some((t) => t.includes(text) || text.includes(t));
    });
    const reused = renderedReused.length > 0 || itemReused.length > 0;
    const ok = status !== 'hit' && !reused;
    return {
      ...base,
      status,
      ok,
      reused,
      renderedReused: renderedReused.length,
      itemReused: itemReused.length,
      chars: r.block.length,
      ms: r.ms,
    };
  } catch (err) {
    return { ...base, status: 'error', ok: false, error: String(err?.message ?? err) };
  } finally {
    try {
      app.dispose();
    } catch {
      /* ignore */
    }
  }
}

function summarizeFeedback(rows) {
  const evaluated = rows.filter((r) => !r.skipped);
  const passed = evaluated.filter((r) => r.ok).length;
  const statuses = {};
  for (const r of evaluated) statuses[r.status] = (statuses[r.status] || 0) + 1;
  return {
    total: rows.length,
    evaluated: evaluated.length,
    skipped: rows.length - evaluated.length,
    pass: passed,
    fail: evaluated.length - passed,
    hit: evaluated.filter((r) => r.status === 'hit').length,
    reused: evaluated.filter((r) => r.reused).length,
    passRate: evaluated.length ? passed / evaluated.length : null,
    statuses,
  };
}

function printFeedbackSummary(s, file) {
  const p = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
  console.log(`\n=== 反馈坏样本（${path.relative(process.cwd(), file) || file}）===`);
  console.log(
    `题量：${s.total}（可评 ${s.evaluated}，跳过 ${s.skipped}）；通过 ${s.pass}/${s.evaluated} = ${p(s.passRate)}` +
      `；仍是 hit ${s.hit}；复用了被否定原话 ${s.reused}`,
  );
  const st = Object.entries(s.statuses)
    .map(([k, n]) => `${k} ${n}`)
    .join(' / ');
  if (st) console.log(`状态分布：${st}`);
}

function printFeedbackItem(row) {
  const head = row.skipped ? '⊘' : row.ok ? '✔' : '✘';
  console.log(
    `  ${head} ${row.id} [${row.status}${row.skipped ? `/${row.skipped}` : ''}${row.reused ? '/复用了被否定原话' : ''}] ${row.question}（原话 ${row.rejectedCount} 条）`,
  );
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(
    '用法：node scripts/eval-memory-truth.mjs [--split train|holdout|all] [--json <结果文件>] [--label <标签>] [--data <题库>]\n' +
      '      [--from-feedback [反馈文件]] [--feedback-file <文件>] [--feedback-only] [--feedback-limit N]',
  );
  process.exit(0);
}
if (!SPLITS.includes(opts.split)) {
  console.error(`--split 只能是 ${SPLITS.join('|')}，收到：${opts.split}`);
  process.exit(2);
}
if (opts.feedbackOnly && !opts.fromFeedback) {
  console.error('--feedback-only 需要配合 --from-feedback 或 --feedback-file');
  process.exit(2);
}

let data;
try {
  data = loadData(opts.dataFile);
} catch (err) {
  console.error(`题库读取失败：${err.message}`);
  process.exit(2);
}

let feedbackCases = [];
if (opts.fromFeedback) {
  try {
    feedbackCases = loadFeedbackCases(opts.fromFeedback);
  } catch (err) {
    console.error(`反馈文件读取失败：${err.message}`);
    process.exit(2);
  }
  if (opts.feedbackLimit > 0) feedbackCases = feedbackCases.slice(0, opts.feedbackLimit);
}

const selected = opts.split === 'all' ? data.items : data.items.filter((it) => it.split === opts.split);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-eval-truth-'));
const todayDir = path.join(dir, 'slices');
fs.mkdirSync(todayDir, { recursive: true });
const now = Date.now();
const day = todayKey(now);
for (const [offset, lines] of Object.entries(data.fixture.slices)) {
  const d = todayKey(now + Number(offset) * 86400e3);
  fs.writeFileSync(
    path.join(todayDir, `${d}.txt.gz`),
    zlib.gzipSync(Buffer.from(`# ${d} 对话原文\n${lines.join('\n')}\n`, 'utf8')),
  );
}

const rows = [];
const feedbackRows = [];
let summaries = {};
let feedbackSummary = null;
let app = null;
let exitCode = 0;

try {
  if (!opts.feedbackOnly) {
    app = createApp({
      ctx: null,
      config: {
        dataDir: dir,
        settingsUi: { enabled: false },
        recall: {
          firstTurnReadback: false,
          timeLine: false,
          readbackToday: true,
          todayDir,
          readbackDiary: false,
          readbackHotTopics: false,
        },
      },
    });
    app.init();
    const memory = app.get('memory');
    for (const [topic, text] of data.fixture.memory) memory.remember({ ownerId: 'local', topic, text });

    const tag = opts.label ? `（${opts.label}）` : '';
    console.log(`== 记忆真实化规则评测${tag}（${day}，零模型调用）==`);
    console.log(
      `题库：${path.relative(process.cwd(), opts.dataFile) || opts.dataFile}；split=${opts.split}；本次跑 ${selected.length}/${data.items.length} 题`,
    );

    let lastGroup = '';
    for (const item of selected) {
      if (item.group !== lastGroup) {
        console.log(`\n【${item.group} ${data.groupMeta?.[item.group]?.name || ''}】`);
        lastGroup = item.group;
      }
      const row = evalItem(app, item);
      rows.push(row);
      printItem(row);
    }

    const usedScopes = opts.split === 'all' ? ['train', 'holdout'] : [opts.split];
    const scopes = [...usedScopes];
    if (opts.split === 'all') scopes.push('all');
    for (const scope of scopes) {
      const scopeRows = scope === 'all' ? rows : rows.filter((r) => r.split === scope);
      summaries[scope] = summarize(scopeRows);
      printSummary(scope, summaries[scope]);
    }

    const bad = [];
    for (const scope of scopes) {
      for (const msg of failures(summaries[scope])) bad.push(`${scope}：${msg}`);
    }
    if (bad.length > 0) {
      for (const msg of [...new Set(bad)]) console.error(`未达标（${msg}）`);
      exitCode = 1;
    }
  }

  if (opts.fromFeedback) {
    if (feedbackCases.length > 0) {
      console.log(`\n【反馈坏样本（truth-feedback → toEvalCases）】`);
      for (const c of feedbackCases) {
        const row = evalFeedbackItem(c, dir);
        feedbackRows.push(row);
        printFeedbackItem(row);
      }
    }
    feedbackSummary = summarizeFeedback(feedbackRows);
    printFeedbackSummary(feedbackSummary, opts.fromFeedback);
  }

  console.log('\n模型调用：0 次（纯规则，成本 0）');

  if (opts.jsonOut) {
    const output = {
      day,
      label: opts.label,
      dataFile: path.relative(process.cwd(), opts.dataFile) || opts.dataFile,
      dataVersion: data.version,
      splitRule: data.splitRule,
      split: opts.split,
      summaries,
      rows,
    };
    if (opts.fromFeedback) {
      output.feedback = {
        file: path.relative(process.cwd(), opts.fromFeedback) || opts.fromFeedback,
        summary: feedbackSummary,
        rows: feedbackRows,
      };
    }
    fs.writeFileSync(opts.jsonOut, JSON.stringify(output, null, 2), 'utf8');
  }
} finally {
  try {
    app?.dispose();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

process.exit(exitCode);
