import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeApp, makeSession } from './_helper.mjs';
import {
  classifyTruthDenial,
  detectTruthDenial,
  listTruthFeedback,
  recordTruthDenial,
  recordTruthFeedback,
  toEvalCase,
  toEvalCases,
  truthFeedbackPath,
} from '../src/services/truth-feedback.js';
import { handleApi } from '../src/ui/settings-server.js';

const agentOf = (session) => ({ session });
const userMsg = (text) => ({ content: [{ type: 'text', text }], source: { kind: 'user' } });

function quiet(extra = {}) {
  return { recall: { firstTurnReadback: false, timeLine: false, readbackToday: false, readbackDiary: false, readbackHotTopics: false, ...(extra.recall || {}) } };
}

/** 造一条真的 truth 轨迹：写记忆 → 回溯问句 → 渲染（traces.record(kind='truth')）。 */
function seedTruth(app, sid, query, memoryText = '我下周三去杭州出差，要带伞和感冒药。') {
  const memory = app.get('memory');
  memory.remember({ ownerId: 'local', topic: '出行', text: memoryText });
  const injector = app.get('recall');
  const s = makeSession(sid);
  injector.seen.add(sid);
  injector.onInboxClaimed({ agent: agentOf(s), message: userMsg(query), turn: 1 });
  injector.render(agentOf(s));
  return app.get('traces').latest({ sessionId: sid, kind: 'truth' });
}

test('truth-feedback：否定词识别（正例命中 + 不误伤）', () => {
  for (const s of ['不对', '不对，不是这个', '不是这个', '记错了', '你记错了', '没这回事', '没有这回事', '我没说过', '你搞错了', '是我记混了', '瞎说', '不对啊']) {
    assert.ok(detectTruthDenial(s), `应该命中：${s}`);
  }
  for (const s of ['对不起我先走了', '这段写得不错', '帮我把周报整理成三列', '好的', '那天的会议地点在哪', '不用了谢谢', '']) {
    assert.equal(detectTruthDenial(s), '', `不该命中：${s}`);
  }
  const c = classifyTruthDenial('你记错了，不是这个');
  assert.equal(c.denied, true);
  assert.equal(c.type, 'misremembered');
  assert.match(c.phrase, /记错/);
});

test('truth-feedback：否定上一轮 truth → 记坏样本落 jsonl（查询/条目/来源/原话都在）', () => {
  const { app, dir, cleanup } = makeApp(quiet());
  try {
    const prev = seedTruth(app, 'session-fb-a', '上次说的杭州出差带伞那件事，还记得吗');
    assert.ok(prev, 'truth 轨迹应已生成');
    assert.equal(prev.kind, 'truth');

    const when = Date.parse('2026-12-31T12:00:00+08:00');
    const out = recordTruthFeedback({
      dataDir: app.dataDir,
      trace: prev,
      ownerId: 'local',
      sessionId: 'session-fb-a',
      text: '不对，不是这个',
      now: when,
    });
    assert.equal(out.ok, true);
    assert.equal(out.duplicate, false);
    assert.equal(out.path, truthFeedbackPath(dir));
    assert.ok(fs.existsSync(path.join(dir, 'truth-feedback.jsonl')), '文件应落在 dataDir 下');

    const lines = fs.readFileSync(out.path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, '一行一条');
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.kind, 'truth-feedback');
    assert.equal(rec.verdict, 'wrong');
    assert.equal(rec.date, '2026-12-31');
    assert.equal(rec.denial, '不对');
    assert.equal(rec.denialType, 'not_this');
    assert.equal(rec.question, '上次说的杭州出差带伞那件事，还记得吗');
    assert.equal(rec.traceId, prev.id);
    assert.equal(rec.traceStatus, prev.status);
    assert.ok(Array.isArray(rec.items) && rec.items.length >= 1);
    assert.equal(rec.items[0].source, '记忆');
    assert.match(rec.items[0].text, /杭州出差/);
    assert.ok(rec.items[0].date, '条目带日期');
    assert.ok(rec.sources.includes('记忆'));
    assert.ok(rec.quotes.some((q) => q.includes('杭州')));

    // 列表 + 过滤
    const all = listTruthFeedback({ dataDir: dir });
    assert.equal(all.length, 1);
    assert.equal(all[0].id, rec.id);
    assert.equal(listTruthFeedback({ dataDir: dir, ownerId: 'local' }).length, 1);
    assert.equal(listTruthFeedback({ dataDir: dir, ownerId: 'someone-else' }).length, 0);
    assert.equal(listTruthFeedback({ dataDir: dir, sessionId: 'session-fb-a' }).length, 1);
    assert.equal(listTruthFeedback({ dataDir: dir, sessionId: 'other' }).length, 0);
    assert.equal(listTruthFeedback({ dataDir: dir, date: '2026-12-31' }).length, 1);
    assert.equal(listTruthFeedback({ dataDir: dir, date: '2026-12-30' }).length, 0);
    assert.ok(rec.id.startsWith('tf_'));

    // 同一 trace + 同一句否定：去重，不重复落行
    const again = recordTruthFeedback({
      dataDir: dir,
      trace: prev,
      sessionId: 'session-fb-a',
      text: '不对，不是这个',
      now: when + 5000,
    });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(fs.readFileSync(out.path, 'utf8').trim().split('\n').length, 1);
  } finally {
    cleanup();
  }
});

test('truth-feedback：recordTruthDenial 自己找上轮 truth；带 BOM 的旧文件能读、追加不坏行', () => {
  const { app, dir, cleanup } = makeApp(quiet());
  try {
    const injector = app.get('recall');
    const traces = app.get('traces');
    const s = makeSession('session-fb-b');
    injector.seen.add(s.id);
    injector.onInboxClaimed({ agent: agentOf(s), message: userMsg('上次说的杭州出差带伞的事，还记得吗'), turn: 1 });
    injector.render(agentOf(s));

    // 模拟被记事本保存成带 BOM 的文件
    const file = truthFeedbackPath(dir);
    fs.writeFileSync(file, '\uFEFF', 'utf8');

    // 不否定 → 不记
    const none = recordTruthDenial({ dataDir: dir, traces, sessionId: s.id, text: '好的，谢谢', now: 1 });
    assert.equal(none.ok, false);
    assert.equal(none.reason, 'no-denial');
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 0);

    // 否定 → 自己从 traces 找上轮 truth
    const out = recordTruthDenial({ dataDir: dir, traces, sessionId: s.id, text: '你记错了', now: 2 });
    assert.equal(out.ok, true);
    assert.equal(out.record.question, '上次说的杭州出差带伞的事，还记得吗');
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.startsWith('\uFEFF'), '追加后不应再带 BOM');
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 1);

    // 人为把 BOM 塞回文件，再追加一条：仍能读回两条、每行都是合法 JSON
    fs.writeFileSync(file, '\uFEFF' + raw, 'utf8');
    const out2 = recordTruthFeedback({
      dataDir: dir,
      trace: traces.latest({ sessionId: s.id, kind: 'truth' }),
      sessionId: s.id,
      text: '没这回事',
      now: 3,
    });
    assert.equal(out2.ok, true);
    const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]).denial, '没这回事');
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 2);
  } finally {
    cleanup();
  }
});

test('truth-feedback：上一轮 truth 的时间窗（默认 10 分钟）与 same-turn 守卫', () => {
  const { app, dir, cleanup } = makeApp(quiet());
  try {
    const sid = 'session-fb-window';
    const prev = seedTruth(app, sid, '上次说的杭州出差带伞那件事，还记得吗');
    const traces = app.get('traces');
    // traces.latest 支持 maxAgeMs/now
    assert.ok(traces.latest({ sessionId: sid, kind: 'truth', maxAgeMs: 600000, now: prev.createdAt + 1000 }));
    assert.equal(traces.latest({ sessionId: sid, kind: 'truth', maxAgeMs: 600000, now: prev.createdAt + 600000 + 1 }), null);

    // 窗口外：recordTruthDenial 报 stale-trace，不落文件
    const stale = recordTruthDenial({ dataDir: dir, traces, sessionId: sid, text: '你记错了', now: prev.createdAt + 600000 + 1 });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'stale-trace');
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 0);

    // 显式 trace 太旧同样挡掉；maxAgeMs:0 可关窗口（手工补记）
    const stale2 = recordTruthFeedback({ dataDir: dir, trace: prev, sessionId: sid, text: '你记错了', now: prev.createdAt + 11 * 60 * 1000 });
    assert.equal(stale2.ok, false);
    assert.equal(stale2.reason, 'stale-trace');
    const off = recordTruthFeedback({ dataDir: dir, trace: prev, sessionId: sid, text: '你记错了', now: prev.createdAt + 11 * 60 * 1000, maxAgeMs: 0 });
    assert.equal(off.ok, true);
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 1);

    // 窗口内正常记
    const fresh = recordTruthDenial({ dataDir: dir, traces, sessionId: sid, text: '没这回事', now: prev.createdAt + 5000 });
    assert.equal(fresh.ok, true);
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 2);

    // 该轮否定句和 trace.query 一字不差（拿到本轮自己）→ same-turn
    const sid2 = 'session-fb-same';
    const self = seedTruth(app, sid2, '之前那个你记错了');
    assert.equal(self.query, '之前那个你记错了');
    const same = recordTruthFeedback({ dataDir: dir, trace: self, sessionId: sid2, text: '之前那个你记错了', now: self.createdAt + 5000 });
    assert.equal(same.ok, false);
    assert.equal(same.reason, 'same-turn');
    assert.equal(listTruthFeedback({ dataDir: dir, sessionId: sid2 }).length, 0);
  } finally {
    cleanup();
  }
});

test('truth-feedback：没有上轮 truth 不记；坏行跳过；显式 reason 也能记', () => {
  const { app, dir, cleanup } = makeApp(quiet());
  try {
    const injector = app.get('recall');
    const traces = app.get('traces');
    const out = recordTruthDenial({ dataDir: dir, traces, sessionId: 'no-truth-session', text: '不对' });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'no-trace');
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 0);

    // 往文件里塞一行坏 JSON + 一行合法记录
    const file = truthFeedbackPath(dir);
    const good = {
      v: 1,
      id: 'tf_1',
      createdAt: 10,
      date: '2026-12-31',
      kind: 'truth-feedback',
      ownerId: 'local',
      sessionId: 's1',
      text: '不对',
      question: '上次那件事',
      items: [],
    };
    fs.writeFileSync(file, `{not json}\n${JSON.stringify(good)}\n坏行\n`, 'utf8');
    const rows = listTruthFeedback({ dataDir: dir });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'tf_1');

    // 没有否定词但显式给 reason：允许记（手写坏样本）
    seedTruth(app, 'session-fb-reason', '上次说的杭州出差带伞的事，还记得吗');
    const why = recordTruthFeedback({
      dataDir: dir,
      trace: traces.latest({ sessionId: 'session-fb-reason', kind: 'truth' }),
      sessionId: 'session-fb-reason',
      text: '',
      reason: '手工标注：把旧事说岔了',
      now: 20,
    });
    assert.equal(why.ok, true);
    assert.equal(why.record.reason, '手工标注：把旧事说岔了');
    assert.equal(listTruthFeedback({ dataDir: dir, sessionId: 'session-fb-reason' }).length, 1);
  } finally {
    cleanup();
  }
});

test('truth-feedback：转评测题（question / expect）+ API 记录/列表/转题', async () => {
  const { app, dir, cleanup } = makeApp(quiet());
  try {
    const sid = 'session-fb-c';
    seedTruth(app, sid, '上次说的杭州出差带伞那件事，还记得吗');

    // POST 记录：不用传 trace，按 sessionId 找上轮 truth
    const post = await handleApi({
      app,
      method: 'POST',
      url: new URL('http://x/api/truth/feedback'),
      body: { sessionId: sid, text: '不是这个' },
    });
    assert.equal(post.ok, true);
    assert.equal(post.duplicate, false);
    assert.equal(post.record.question, '上次说的杭州出差带伞那件事，还记得吗');
    assert.equal(post.path, truthFeedbackPath(dir));

    // GET 列表
    const got = await handleApi({
      app,
      method: 'GET',
      url: new URL(`http://x/api/truth/feedback?ownerId=local&sessionId=${sid}`),
      body: {},
    });
    assert.equal(got.ownerId, 'local');
    assert.equal(got.file, truthFeedbackPath(dir));
    assert.equal(got.items.length, 1);

    // GET format=eval：直接转题
    const ev = await handleApi({
      app,
      method: 'GET',
      url: new URL(`http://x/api/truth/feedback?format=eval&sessionId=${sid}`),
      body: {},
    });
    assert.equal(ev.cases.length, 1);
    const c = ev.cases[0];
    assert.equal(c.question, '上次说的杭州出差带伞那件事，还记得吗');
    assert.deepEqual(c.expect.status, ['miss', 'partial']);
    assert.ok(c.expect.rejectTexts.some((t) => t.includes('杭州')));
    assert.ok(c.expect.rejectSources.includes('记忆'));
    assert.equal(c.expect.deny, '不是这个');
    assert.equal(c.source.feedbackId, got.items[0].id);

    // POST eval 按 id 挑
    const picked = await handleApi({
      app,
      method: 'POST',
      url: new URL('http://x/api/truth/feedback/eval'),
      body: { ids: [got.items[0].id] },
    });
    assert.equal(picked.cases.length, 1);
    const none = await handleApi({
      app,
      method: 'POST',
      url: new URL('http://x/api/truth/feedback/eval'),
      body: { ids: ['tf_not_exist'] },
    });
    assert.equal(none.cases.length, 0);

    // 纯函数：toEvalCase 缺 question 时退回 text；toEvalCases 批量
    const one = toEvalCase(got.items[0]);
    assert.equal(one.question, c.question);
    assert.equal(toEvalCases(got.items).length, 1);
    const fallback = toEvalCase({ id: 'tf_x', text: '不对', items: [] });
    assert.equal(fallback.question, '不对');

    // 没有上轮 truth → handleApi 抛错（变成 400）
    await assert.rejects(
      handleApi({
        app,
        method: 'POST',
        url: new URL('http://x/api/truth/feedback'),
        body: { sessionId: 'no-such-session', text: '不对' },
      }),
      /没有找到上一轮 truth/,
    );
    // 没有否定词 → 抛错
    await assert.rejects(
      handleApi({
        app,
        method: 'POST',
        url: new URL('http://x/api/truth/feedback'),
        body: { sessionId: sid, text: '好的' },
      }),
      /没有识别到否定词/,
    );
    assert.equal(listTruthFeedback({ dataDir: dir }).length, 1, '失败的请求不应落行');
  } finally {
    cleanup();
  }
});
