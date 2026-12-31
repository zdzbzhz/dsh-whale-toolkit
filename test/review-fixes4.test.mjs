import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApp } from './_helper.mjs';
import { createApp } from '../src/app.js';
import { retryQueries } from '../src/services/recall-truth.js';
import { createWritingService } from '../src/services/writing.js';
import { RecallReadback } from '../src/services/recall-readback.js';

const clientSrc = fs.readFileSync('client.js', 'utf8');

test('truth 二次检索：双向同义词不再互相抵消（酒店 → 宾馆），多词一次替换', () => {
  const list = retryQueries('还记得之前说住哪个酒店吗', '住哪个酒店');
  const syn = list.find((v) => v.kind === 'synonym');
  assert.ok(syn, '应有同义词变体');
  assert.equal(syn.q, '住哪个宾馆');
  assert.deepEqual(syn.order, ['slice', 'cross', 'memory']);

  const two = retryQueries('之前那个复制程序', '复制程序');
  const s2 = two.find((v) => v.kind === 'synonym');
  assert.ok(s2, '应有同义词变体');
  assert.equal(s2.q, '备份脚本');
});

test('写作 check：关系写法 A --> B 与 B → A 认成同一对（箭头最长匹配优先）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-review4-'));
  try {
    const svc = createWritingService({ dataDir: dir });
    svc.bibleAction({ project: 'p', action: 'add', section: 'relations', name: '林→周', fields: { 类型: '父子' } });
    svc.bibleAction({ project: 'p', action: 'add', section: 'relations', name: '周 --> 林', fields: { 类型: '师徒' } });
    const res = svc.checkContinuity({ project: 'p', text: '林看着周，没说话。', names: [] });
    const hit = res.issues.find((i) => i.rule === 'relation');
    assert.ok(hit, '应报关系冲突');
    assert.match(hit.message, /周 ↔ 林/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('记忆热度批量记：bumpUsageMany 一次写盘、计数正确；只读模式拒绝', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    let writes = 0;
    const orig = memory.writeUsageFile.bind(memory);
    memory.writeUsageFile = (...args) => {
      writes += 1;
      return orig(...args);
    };
    assert.equal(memory.bumpUsageMany('local', ['a', 'b', 'a'], 'inject', 1), 3);
    assert.equal(writes, 1);
    const topics = memory.usageOf('local').topics;
    assert.equal(topics.find((t) => t.topic === 'a').injects, 2);
    assert.equal(topics.find((t) => t.topic === 'b').injects, 1);
  } finally {
    cleanup();
  }
  // 只读打开同一个数据目录：批量写热度也必须被拦住
  const ro = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } }, readOnly: true });
  try {
    ro.init();
    const roMemory = ro.get('memory');
    assert.ok(roMemory, '只读模式记忆服务应存在');
    assert.throws(() => roMemory.bumpUsageMany('local', ['a']), /只读模式/);
  } finally {
    try {
      ro.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读回禁读检查：session 没 blocklist 时退回 recall.retrieval.blocklist', () => {
  const blocked = new RecallReadback({ config: {}, session: null, retrieval: { blocklist: { dayBlocked: () => true } } });
  assert.equal(blocked.dayBlockedNow(1_700_000_000_000), true);
  const none = new RecallReadback({ config: {}, session: null, retrieval: null });
  assert.equal(none.dayBlockedNow(1_700_000_000_000), false);
});

test('记忆排序的情绪信号只查一次：moodFactor 复用传入的 signal', () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.remember({
      ownerId: 'local',
      topic: '情绪事',
      text: '开心：今天赢了这局',
      emotion: { label: '开心', polarity: 1, intensity: 'small' },
    });
    memory.remember({
      ownerId: 'local',
      topic: '情绪事',
      text: '开心：今天又赢了这局',
      emotion: { label: '开心', polarity: 1, intensity: 'small' },
    });
    let calls = 0;
    memory.setMoodSignal(() => {
      calls += 1;
      return { polarity: 1, strength: 0.5 };
    });
    const rows = memory.search('local', '今天赢了这局', { limit: 10 });
    assert.ok(rows.length >= 1);
    assert.equal(calls, 1);
  } finally {
    cleanup();
  }
});

test('桌宠拖拽惯性按帧间隔积分（不再写死 ×16ms）', () => {
  assert.match(clientSrc, /const dt = Number\.isFinite\(ts\) && lastFrameTs \? Math\.min\(50, Math\.max\(1, ts - lastFrameTs\)\) : 16;/);
  assert.match(clientSrc, /vx \*= decay; vy \*= decay;/);
  assert.match(clientSrc, /moveTo\(cur\.x \+ vx \* dt, cur\.y \+ vy \* dt\)/);
  assert.match(clientSrc, /inertiaRef\.current = setTimeout\(\(\) => step\(0\), 16\)/);
});
