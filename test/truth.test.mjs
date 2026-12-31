import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { makeApp, makeSession, addTurn } from './_helper.mjs';
import {
  detectLookback,
  detectLookbackAssertion,
  truthQuery,
  targetDayOf,
  isFactQuestion,
  claimAfterAssertion,
  claimMatchesItems,
  contentUnits,
  gradeMatch,
  sliceOffsetsOf,
} from '../src/services/recall-truth.js';
import { todayKey } from '../src/util/text.js';
import { createToolDefinitions } from '../src/tools/definitions.js';

const agentOf = (session) => ({ session });
const userMsg = (text) => ({ content: [{ type: 'text', text }], source: { kind: 'user' } });

function quiet(extra = {}) {
  return { ...extra, recall: { firstTurnReadback: false, timeLine: false, ...(extra.recall || {}) } };
}

function claim(injector, sid, text, turn = 1) {
  const s = makeSession(sid);
  injector.seen.add(sid);
  injector.onInboxClaimed({ agent: agentOf(s), message: userMsg(text), turn });
  return s;
}

test('memory.truth：回溯词自动查记忆条目，带日期+原话+[来源]，每轮只查一次', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');
    memory.remember({ ownerId: 'local', topic: '出行', text: '我下周三去杭州出差，要带伞和感冒药。' });

    const s = claim(injector, 'session-truth-a', '上次说的杭州出差带伞那件事，还记得吗');
    const text = injector.render(agentOf(s));
    assert.match(text, /【回溯查证 · 记忆真实化】/);
    assert.match(text, /\[记忆\] \d{4}-\d{2}-\d{2} · mem_/);
    assert.match(text, /杭州出差/);
    assert.match(text, /引上面旧事必须带日期和原话/);

    const rows = traces.list('local', 20).filter((t) => t.kind === 'truth');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'hit');
    assert.ok(rows[0].items.length >= 1);
    assert.equal(rows[0].items[0].source, '记忆');
    assert.match(rows[0].items[0].date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(rows[0].items[0].text, /杭州/);

    // 同一轮重复 render：复用结果，不重查、不重记
    assert.equal(injector.render(agentOf(s)), text);
    assert.equal(traces.list('local', 20).filter((t) => t.kind === 'truth').length, 1);

    // 下一轮再触发一次
    injector.onInboxClaimed({ agent: agentOf(s), message: userMsg('还记得吗，上次杭州出差'), turn: 2 });
    injector.render(agentOf(s));
    assert.equal(traces.list('local', 20).filter((t) => t.kind === 'truth').length, 2);
  } finally {
    cleanup();
  }
});

test('memory.truth：会话原文命中带 [会话原文] + 日期 + 说话人', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const session = app.get('session');
    const injector = app.get('recall');
    const sA = makeSession('session-truth-old', { title: '旧会话' });
    addTurn(session, sA, 1, 1, '我下周三要去杭州出差，记得提醒我带伞和感冒药。', '好的，下周三杭州出差记得带伞。');

    const s = claim(injector, 'session-truth-b', '之前说的杭州出差带伞那件事');
    const text = injector.render(agentOf(s));
    assert.match(text, /\[会话原文\] \d{4}-\d{2}-\d{2}/);
    assert.match(text, /杭州出差/);
    assert.match(text, /规则：引上面旧事必须带日期和原话/);
  } finally {
    cleanup();
  }
});

test('memory.truth：当天原文（按天切片 .txt.gz）命中带 [当天原文] + 日期', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-truth-slice-'));
  const day = todayKey();
  fs.writeFileSync(
    path.join(dir, `${day}.txt.gz`),
    zlib.gzipSync(Buffer.from(`# ${day} 对话原文\n[10:00] 我（s1）：上次买的窗框材质是铝合金的，颜色偏蓝。\n`, 'utf8')),
  );
  const { app, cleanup } = makeApp(quiet({ recall: { todayDir: dir } }));
  try {
    const injector = app.get('recall');
    const s = claim(injector, 'session-truth-slice', '还记得窗框材质是什么吗');
    const text = injector.render(agentOf(s));
    assert.match(text, /\[当天原文\] \d{4}-\d{2}-\d{2} · 「/);
    assert.match(text, /铝合金/);
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory.truth：没命中 → 明确注入「没有找到相关记录」且 trace=miss；没回溯词不注不记', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const injector = app.get('recall');
    const traces = app.get('traces');

    const s = claim(injector, 'session-truth-miss', '还记得上个月去南极潜水的事吗');
    const text = injector.render(agentOf(s));
    assert.match(text, /没有找到相关记录/);
    assert.match(text, /不许编/);
    assert.doesNotMatch(text, /\[记忆\]|\[当天原文\]|\[会话原文\]/);
    const row = traces.latest({ sessionId: 'session-truth-miss', kind: 'truth' });
    assert.equal(row.status, 'miss');
    assert.equal(row.items.length, 0);
    assert.match(row.query, /南极潜水/);

    // 没有回溯词：不注、不记，原本空就还是空
    const s2 = claim(injector, 'session-truth-plain', '帮我把项目周报整理成三列');
    assert.equal(injector.render(agentOf(s2)), '');
    assert.equal(traces.latest({ sessionId: 'session-truth-plain', kind: 'truth' }), null);
  } finally {
    cleanup();
  }
});

test('memory.truth：总字数受 truthMaxChars 限制', () => {
  const { app, cleanup } = makeApp(quiet({ memory: { truthMaxChars: 300 } }));
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    memory.remember({ ownerId: 'local', topic: '烘焙', text: `苹果派做法：${'要先烤派皮再煮苹果馅最后低温烘烤。'.repeat(40)}` });
    const s = claim(injector, 'session-truth-cap', '还记得苹果派做法吗');
    const text = injector.render(agentOf(s));
    const block = text.split('\n\n').find((b) => b.startsWith('【回溯查证')) || '';
    assert.ok(block.length > 0);
    assert.ok(block.length <= 305, `block=${block.length}`);
    assert.match(block, /苹果派/);
  } finally {
    cleanup();
  }
});

test('memory.truth：开关默认开、可关；改设置热生效', () => {
  // 配置关：不注不记
  const off = makeApp(quiet({ memory: { truth: false } }));
  try {
    const memory = off.app.get('memory');
    const injector = off.app.get('recall');
    memory.remember({ ownerId: 'local', topic: '出行', text: '杭州出差要带伞和感冒药。' });
    const s = claim(injector, 'session-truth-off', '还记得杭州出差带伞吗');
    assert.equal(injector.render(agentOf(s)), '');
    assert.equal(off.app.get('traces').latest({ sessionId: 'session-truth-off', kind: 'truth' }), null);
  } finally {
    off.cleanup();
  }

  // 默认开 → 设置里关掉热生效 → 再打开热生效
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');
    memory.remember({ ownerId: 'local', topic: '出行', text: '杭州出差要带伞和感冒药。' });

    const s = claim(injector, 'session-truth-hot', '还记得杭州出差带伞吗');
    assert.match(injector.render(agentOf(s)), /【回溯查证/);
    assert.equal(traces.latest({ sessionId: 'session-truth-hot', kind: 'truth' }).status, 'hit');

    app.updateSettings({ 'memory.truth': false });
    injector.onInboxClaimed({ agent: agentOf(s), message: userMsg('还记得杭州出差带伞吗'), turn: 2 });
    assert.equal(injector.render(agentOf(s)), '');
    assert.equal(traces.list('local', 50).filter((t) => t.kind === 'truth' && t.sessionId === 'session-truth-hot').length, 1);

    app.updateSettings({ 'memory.truth': true });
    injector.onInboxClaimed({ agent: agentOf(s), message: userMsg('还记得杭州出差带伞吗'), turn: 3 });
    assert.match(injector.render(agentOf(s)), /【回溯查证/);
    assert.equal(traces.list('local', 50).filter((t) => t.kind === 'truth' && t.sessionId === 'session-truth-hot').length, 2);
  } finally {
    cleanup();
  }
});

test('memory.truth：轻量后验 —— 回答断言旧事但本轮没命中 → trace 标 unverified', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');

    // 没命中（miss）+ 回答里提旧事 → 改标 unverified
    const s = claim(injector, 'session-truth-post', '还记得上个月去南极潜水的事吗');
    injector.render(agentOf(s));
    assert.equal(traces.latest({ sessionId: 'session-truth-post' }).status, 'miss');
    const r = injector.checkAnswer({ sessionId: 'session-truth-post', ownerId: 'local', text: '你上次说过南极潜水要带厚羽绒服。' });
    assert.equal(r.status, 'unverified');
    assert.equal(traces.latest({ sessionId: 'session-truth-post' }).status, 'unverified');

    // 回答里没有引旧事 → 不动
    assert.equal(injector.checkAnswer({ sessionId: 'session-truth-post', ownerId: 'local', text: '好的，记下了。' }), null);

    // 命中（hit）+ 回答提旧事 → 保持 hit
    memory.remember({ ownerId: 'local', topic: '出行', text: '杭州出差要带伞和感冒药。' });
    const sHit = claim(injector, 'session-truth-post-hit', '还记得杭州出差带伞吗');
    injector.render(agentOf(sHit));
    assert.equal(traces.latest({ sessionId: 'session-truth-post-hit' }).status, 'hit');
    const ok = injector.checkAnswer({ sessionId: 'session-truth-post-hit', ownerId: 'local', text: '你上次说过杭州出差要带伞。' });
    assert.equal(ok.status, 'hit');
    assert.equal(traces.latest({ sessionId: 'session-truth-post-hit' }).status, 'hit');

    // 压根没有回溯记录的会话直接断言 → 补一条 unverified
    const bare = injector.checkAnswer({ sessionId: 'session-truth-bare', ownerId: 'local', text: '那天你说过要一起去看海。' });
    assert.equal(bare.status, 'unverified');
    const row = traces.latest({ sessionId: 'session-truth-bare' });
    assert.equal(row.status, 'unverified');
    assert.equal(row.kind, 'truth');
    assert.equal(row.items.length, 0);
  } finally {
    cleanup();
  }
});

test('memory.truth：guizhou_traces this_turn = 这一轮想起了什么', async () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    memory.remember({ ownerId: 'local', topic: '出行', text: '杭州出差要带伞和感冒药。' });
    const sid = 'session-truth-tool';
    const s = claim(injector, sid, '还记得杭州出差带伞吗');
    injector.render(agentOf(s));

    const defs = Object.fromEntries(
      createToolDefinitions({
        ownerConfig: { ownerId: 'local', ownerMap: {} },
        appConfig: app.config,
        getService: (name) => app.get(name),
      }).map((d) => [d.name, d]),
    );
    const res = await defs.guizhou_traces.execute({ this_turn: true }, { agent: agentOf(s) });
    assert.match(res.result, /这一轮想起了什么（命中）/);
    assert.match(res.result, /\[记忆\]/);
    assert.match(res.result, /杭州/);
    assert.match(res.result, /命中 1 条/);

    const empty = await defs.guizhou_traces.execute({ this_turn: true }, { agent: agentOf(makeSession('session-truth-none')) });
    assert.match(empty.result, /没有自动回溯记录/);
  } finally {
    cleanup();
  }
});

test('memory.truth：回溯词/断言/query/日期 纯函数', () => {
  assert.equal(detectLookback('今天天气不错'), '');
  assert.ok(detectLookback('你还记得吗'));
  assert.ok(detectLookback('昨天你说过的话'));
  assert.ok(detectLookback('上次那件事'));
  assert.equal(detectLookbackAssertion('好的，记下了'), '');
  assert.ok(detectLookbackAssertion('你上次说过要带伞'));
  assert.ok(detectLookbackAssertion('那天你说要去看海'));

  const q = truthQuery('之前说的杭州出差那件事，带伞了吗');
  assert.match(q, /杭州/);
  assert.doesNotMatch(q, /之前|那件事/);

  const now = Date.UTC(2026, 11, 30, 4, 0, 0); // 北京时间 2026-12-30 12:00
  assert.equal(targetDayOf('昨天说的', now), '2026-12-29');
  assert.equal(targetDayOf('前天说的', now), '2026-12-28');
  assert.equal(targetDayOf('上次说的', now), '2026-12-30');
});

test('memory.truth：不带回溯词的事实问句也能隐式回溯；普通任务句不触发', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');
    memory.remember({ ownerId: 'local', topic: '系统', text: '备份脚本叫 backup.ps1，一天一份 zip。' });

    const s = claim(injector, 'session-truth-implicit', 'backup.ps1 是做什么用的');
    const text = injector.render(agentOf(s));
    assert.match(text, /【回溯查证 · 记忆真实化】/);
    assert.match(text, /backup\.ps1/);
    assert.equal(traces.latest({ sessionId: 'session-truth-implicit', kind: 'truth' }).status, 'hit');

    // 普通任务句：没有回溯词也不是问句 → 不注不记
    const s2 = claim(injector, 'session-truth-task', '帮我把项目周报整理成三列');
    assert.equal(injector.render(agentOf(s2)), '');
    assert.equal(traces.latest({ sessionId: 'session-truth-task', kind: 'truth' }), null);

    // 像问句但只是任务（备份脚本 4 字对上、其余 6 字对不上）→ 不隐式触发
    const s3 = claim(injector, 'session-truth-task2', '检查一下备份脚本有没有语法错误');
    assert.equal(injector.render(agentOf(s3)), '');
  } finally {
    cleanup();
  }
});

test('memory.truth：只沾边的追问 → partial，明说所问细节没查到、不铺直接命中标签', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');
    memory.remember({ ownerId: 'local', topic: '出行', text: '周三要去杭州出差，要带伞和感冒药。' });

    const s = claim(injector, 'session-truth-partial', '上次说的杭州出差住哪个酒店');
    const text = injector.render(agentOf(s));
    assert.match(text, /没有查到所问的那一项/);
    assert.match(text, /\[相关记录 · 未提到所问细节\]/);
    assert.match(text, /杭州/);
    assert.doesNotMatch(text, /\[记忆\] \d{4}/);
    const row = traces.latest({ sessionId: 'session-truth-partial', kind: 'truth' });
    assert.equal(row.status, 'partial');
    assert.equal(row.items[0].strong, false);

    // 记录里确实写了的细节 → 仍是 hit
    const s2 = claim(injector, 'session-truth-direct', '上次说的杭州出差要带什么');
    const text2 = injector.render(agentOf(s2));
    assert.match(text2, /\[记忆\] \d{4}-\d{2}-\d{2}/);
    assert.equal(traces.latest({ sessionId: 'session-truth-direct', kind: 'truth' }).status, 'hit');
  } finally {
    cleanup();
  }
});

test('memory.truth：前几天 → 往前翻 3 天切片；极短追问借上一条消息补检索词', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-truth-slice3-'));
  const now = Date.now();
  const d3 = todayKey(now - 3 * 86400e3);
  fs.writeFileSync(
    path.join(dir, `${d3}.txt.gz`),
    zlib.gzipSync(Buffer.from(`# ${d3} 对话原文\n[15:00] 我（s1）：前几天买的鼠标垫是深灰色的。\n`, 'utf8')),
  );
  const { app, cleanup } = makeApp(quiet({ recall: { todayDir: dir } }));
  try {
    const injector = app.get('recall');
    const traces = app.get('traces');
    const s = claim(injector, 'session-truth-range', '前几天说的鼠标垫是什么颜色');
    const text = injector.render(agentOf(s));
    assert.match(text, /\[当天原文\] \d{4}-\d{2}-\d{2}/);
    assert.match(text, /深灰色/);
    assert.equal(traces.latest({ sessionId: 'session-truth-range', kind: 'truth' }).status, 'hit');

    // 极短追问：run 直接带 context（上一条用户消息）
    const truth = app.get('recall').truth;
    const res = truth.run({ ownerId: 'local', query: '还记得吗', context: '鼠标垫是什么颜色', now });
    assert.ok(res);
    // context 里的「颜色」在上一条消息；这里只验证借了 context 的实字，不会因为“还记得吗”空转
    assert.notEqual(res.record.status, 'none');
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory.truth：后验 —— 命中了但回答答非所问也标 unverified；断言抽取不吞「过」', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');
    memory.remember({ ownerId: 'local', topic: '出行', text: '周三要去杭州出差，要带伞和感冒药。' });

    const s = claim(injector, 'session-truth-wrong', '上次说的杭州出差要带伞的事');
    injector.render(agentOf(s));
    assert.equal(traces.latest({ sessionId: 'session-truth-wrong', kind: 'truth' }).status, 'hit');
    const bad = injector.checkAnswer({ sessionId: 'session-truth-wrong', ownerId: 'local', text: '你上次说过要去南极潜水，还要带厚羽绒服。' });
    assert.equal(bad.status, 'unverified');
    assert.equal(traces.latest({ sessionId: 'session-truth-wrong', kind: 'truth' }).status, 'unverified');

    const s2 = claim(injector, 'session-truth-right', '上次说的杭州出差要带伞的事');
    injector.render(agentOf(s2));
    const ok = injector.checkAnswer({ sessionId: 'session-truth-right', ownerId: 'local', text: '你上次说过要去杭州出差，要带伞和感冒药。' });
    assert.equal(ok.status, 'hit');
    assert.equal(traces.latest({ sessionId: 'session-truth-right', kind: 'truth' }).status, 'hit');
  } finally {
    cleanup();
  }
});

test('memory.truth：抽词/分级纯函数 —— 代词虚字不参与重合、只沾边分级、日期窗口', () => {
  const q = truthQuery('之前说的手冲乌龙茶是什么牌子的茶叶');
  assert.doesNotMatch(q, /之前|说的|什么/);
  assert.equal(gradeMatch(contentUnits(q), '喜欢手冲乌龙茶，不加糖。').level, 'weak');
  assert.equal(gradeMatch(contentUnits(truthQuery('之前说的杭州出差要带伞的事')), '周三要去杭州出差，要带伞和感冒药。').level, 'strong');
  assert.equal(gradeMatch(contentUnits(truthQuery('还记得我们说好要去敦煌骑骆驼吗')), '周一开盘前要决定 12-07 还是 12-08 换方案。').level, 'none');

  const now = Date.UTC(2026, 11, 30, 4, 0, 0); // 北京时间 2026-12-30 12:00
  assert.deepEqual(sliceOffsetsOf('前天说的', now), [-2]);
  assert.deepEqual(sliceOffsetsOf('昨晚说的', now), [-1]);
  assert.deepEqual(sliceOffsetsOf('前几天说的', now), [-3, -2, -1]);
  assert.deepEqual(sliceOffsetsOf('上周说的', now), [-7, -6, -5, -4, -3, -2, -1]);
  assert.ok(isFactQuestion('窗框是什么材质'));
  assert.equal(isFactQuestion('帮我把周报整理成三列'), false);

  assert.equal(claimAfterAssertion('你上次说过要去南极潜水，还要带厚羽绒服。'), '要去南极潜水，还要带厚羽绒服');
  assert.equal(claimMatchesItems('要去南极潜水，还要带厚羽绒服', [{ text: '周三要去杭州出差，要带伞和感冒药。' }]), false);
  assert.equal(claimMatchesItems('要去杭州出差，要带伞和感冒药', [{ text: '周三要去杭州出差，要带伞和感冒药。' }]), true);
});
