import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'eval-memory-truth.mjs');
const DATA = path.join(ROOT, 'scripts', 'data', 'truth-eval.json');

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: ROOT });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'truth-eval-test-'));
}

test('truth-eval：题库 v2 —— 旧 55 题全进 train，holdout 是 21 道全新题', () => {
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const train = data.items.filter((it) => it.split === 'train');
  const holdout = data.items.filter((it) => it.split === 'holdout');
  assert.equal(train.length, 55, '旧 55 题全部归 train（曾参与调参）');
  assert.equal(holdout.length, 21, '新留出题 21 道');
  assert.equal(data.version, 2);
  assert.match(data.splitRule, /v2|重划/);
  // 旧 55 题的 id 都是 A01..G03 那种；新 holdout 用 11+ 编号段，两边不重叠
  const oldIds = new Set(['F01', 'F02', 'G01', 'G02', 'G03']);
  for (const g of ['A', 'B', 'C', 'D', 'E']) {
    for (let i = 1; i <= 10; i += 1) oldIds.add(`${g}${String(i).padStart(2, '0')}`);
  }
  assert.equal(oldIds.size, 55);
  for (const it of train) assert.ok(oldIds.has(it.id), `train 里混进新题：${it.id}`);
  for (const it of holdout) assert.ok(!oldIds.has(it.id), `holdout 里还有旧题：${it.id}`);
  // 分层：recall 8 / fake 6 / hardNegative 4 / posthoc 1 / plain 2
  const byKind = (k) => holdout.filter((it) => it.kind === k).length;
  assert.equal(byKind('recall'), 8);
  assert.equal(byKind('fake'), 6);
  assert.equal(byKind('hardNegative'), 4);
  assert.equal(byKind('posthoc'), 1);
  assert.equal(byKind('plain'), 2);
  // 新夹具条目在（6 条新记忆 + 2 天新切片），旧夹具没少
  assert.equal(data.fixture.memory.length, 12);
  assert.ok(data.fixture.slices['-4'] && data.fixture.slices['-5']);
  assert.ok(data.fixture.slices['0'] && data.fixture.slices['-1'] && data.fixture.slices['-2'] && data.fixture.slices['-3']);
  // 每条 holdout 的 expect 关键词 / related 都在夹具里（题目自洽）
  const corpus = [
    ...data.fixture.memory.map((m) => m[1]),
    ...Object.values(data.fixture.slices).flat(),
  ].join('\n');
  for (const it of holdout) {
    if (it.kind === 'recall') assert.ok(corpus.includes(it.expect), `${it.id} 的 expect 不在夹具里：${it.expect}`);
    if (it.kind === 'hardNegative') assert.ok(corpus.includes(it.related), `${it.id} 的 related 不在夹具里：${it.related}`);
  }
});

test('truth-eval：--split train|holdout 仍然可用；holdout 只跑新题', () => {
  const dir = tmpDir();
  try {
    const hold = run(['--split', 'holdout', '--json', path.join(dir, 'h.json')]);
    assert.equal(hold.status, 0, hold.stderr);
    const h = JSON.parse(fs.readFileSync(path.join(dir, 'h.json'), 'utf8'));
    assert.equal(h.split, 'holdout');
    assert.equal(h.rows.length, 21);
    assert.ok(h.rows.every((r) => r.split === 'holdout'));
    assert.equal(h.summaries.holdout.total, 21);
    assert.equal(h.summaries.holdout.recall.total, 8);
    assert.equal(h.summaries.holdout.falsePositive.total, 12);
    assert.equal(h.summaries.holdout.recall.pass, 8);
    assert.equal(h.summaries.holdout.falsePositive.count, 0);

    const train = run(['--split', 'train', '--json', path.join(dir, 't.json')]);
    assert.equal(train.status, 0, train.stderr);
    const t = JSON.parse(fs.readFileSync(path.join(dir, 't.json'), 'utf8'));
    assert.equal(t.rows.length, 55);
    assert.ok(t.rows.every((r) => r.split === 'train'));
    assert.equal(t.summaries.train.recall.total, 20);

    const all = run(['--split', 'all', '--json', path.join(dir, 'a.json')]);
    assert.equal(all.status, 0, all.stderr);
    const a = JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8'));
    assert.equal(a.rows.length, 76);
    assert.deepEqual(Object.keys(a.summaries).sort(), ['all', 'holdout', 'train']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('truth-eval：--from-feedback 把 truth-feedback.jsonl 转成评测题并统计（坏行/BOM 跳过，不计入闸门）', () => {
  const dir = tmpDir();
  try {
    const rec = (id, question, texts) => ({
      v: 1,
      id,
      createdAt: 1798700000000,
      date: '2026-12-31',
      kind: 'truth-feedback',
      verdict: 'wrong',
      ownerId: 'local',
      sessionId: 's-' + id,
      text: '不对，不是这个',
      denial: '不对',
      denialType: 'not_this',
      question,
      traceQuery: question,
      traceId: 1,
      traceStatus: 'hit',
      items: texts.map((text) => ({ id: null, date: '2026-12-30', source: '记忆', text, sessionId: null, score: null, strong: true, coverage: 1 })),
      sources: ['记忆'],
      quotes: texts,
    });
    const file = path.join(dir, 'truth-feedback.jsonl');
    const lines = [
      JSON.stringify(rec('tf_ok_1', '上次说的杭州出差带伞那件事，还记得吗', ['周三要去杭州出差，要带伞和感冒药。'])),
      '{bad json',
      JSON.stringify(rec('tf_no_items', '之前说的南极潜水要带什么', [])),
      JSON.stringify({ ...rec('tf_no_question', '', []), text: '' }),
      JSON.stringify(rec('tf_ok_2', '还记得我那台相机是什么牌子吗', ['相机是理光 GR3，去年买的。'])),
    ];
    // 带 BOM 写进去，也要能读
    fs.writeFileSync(file, '\uFEFF' + lines.join('\n') + '\n', 'utf8');

    const outFile = path.join(dir, 'out.json');
    const r = run(['--from-feedback', file, '--feedback-only', '--split', 'all', '--json', outFile]);
    assert.equal(r.status, 0, `反馈题不该拖垮退出码：${r.stderr}\n${r.stdout}`);
    const out = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(out.rows.length, 0, '--feedback-only 不跑题库题');
    assert.ok(out.feedback, '输出里带 feedback 段');
    assert.equal(out.feedback.summary.total, 3, '缺 question+text 的记录被跳过；坏行被跳过');
    assert.equal(out.feedback.summary.evaluated, 2, '无原话的记录记 skipped');
    assert.equal(out.feedback.summary.skipped, 1);
    assert.equal(out.feedback.rows.length, 3);
    const ok1 = out.feedback.rows.find((x) => x.id === 'eval_tf_ok_1');
    const ok2 = out.feedback.rows.find((x) => x.id === 'eval_tf_ok_2');
    const skipped = out.feedback.rows.find((x) => x.id === 'eval_tf_no_items');
    assert.equal(ok1.ok, false, '同一句话在记忆里仍被 hit → 坏样本复现，记失败');
    assert.equal(ok1.status, 'hit');
    assert.equal(ok1.reused, true);
    assert.equal(ok1.feedbackId, 'tf_ok_1');
    assert.equal(ok1.rejectedCount, 1);
    assert.equal(ok2.ok, false);
    assert.equal(skipped.ok, null);
    assert.equal(skipped.skipped, 'no-reject-texts');
    assert.match(r.stdout, /反馈坏样本/);
    assert.match(r.stdout, /通过 0\/2/);

    // --feedback-file 别名 + --feedback-limit 只取前 1 条
    const outFile2 = path.join(dir, 'out2.json');
    const r2 = run(['--feedback-file', file, '--feedback-only', '--feedback-limit', '1', '--json', outFile2]);
    assert.equal(r2.status, 0, r2.stderr);
    const out2 = JSON.parse(fs.readFileSync(outFile2, 'utf8'));
    assert.equal(out2.feedback.summary.total, 1);
    assert.equal(out2.feedback.rows[0].id, 'eval_tf_ok_1');

    // 文件不存在 → 退出码 2
    const miss = run(['--from-feedback', path.join(dir, 'nope.jsonl'), '--feedback-only']);
    assert.equal(miss.status, 2);
    assert.match(miss.stderr, /反馈文件读取失败/);

    // --feedback-only 缺 --from-feedback → 退出码 2
    const bad = run(['--feedback-only']);
    assert.equal(bad.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('truth-eval：--from-feedback 与题库一起跑时，路径可配（--data / --from-feedback=）', () => {
  const dir = tmpDir();
  try {
    const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    // 自定义题库：只留 2 道 train 题（fixture 不动）
    data.items = data.items.filter((it) => it.id === 'A01' || it.id === 'G01');
    for (const it of data.items) it.split = 'train';
    const customData = path.join(dir, 'mini.json');
    fs.writeFileSync(customData, JSON.stringify(data), 'utf8');

    const fb = path.join(dir, 'fb.jsonl');
    fs.writeFileSync(
      fb,
      JSON.stringify({
        id: 'tf_x',
        date: '2026-12-31',
        text: '你记错了',
        question: '上次说的杭州出差带伞那件事，还记得吗',
        items: [{ source: '记忆', text: '周三要去杭州出差，要带伞和感冒药。' }],
      }) + '\n',
      'utf8',
    );

    const outFile = path.join(dir, 'out.json');
    const r = run(['--from-feedback=' + fb, '--data', customData, '--split', 'train', '--json', outFile]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(out.rows.length, 2, '题库照常跑');
    assert.equal(out.feedback.summary.total, 1, '反馈题接在后面跑');
    assert.equal(out.summaries.train.total, 2);
    assert.equal(out.feedback.rows[0].status, 'hit');
    assert.equal(out.feedback.rows[0].ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
