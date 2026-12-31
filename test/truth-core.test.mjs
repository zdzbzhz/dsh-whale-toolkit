import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, makeSession } from './_helper.mjs';
import {
  TRUTH_STRONG_COVERAGE,
  TRUTH_WEAK_COVERAGE,
  TRUTH_RULES_LINE,
  detectLookback,
  isFactQuestion,
  detectLookbackAssertion,
  claimAfterAssertion,
  truthQuery,
  contentUnits,
  gradeMatch,
  targetDayOf,
  sliceOffsetsOf,
  claimMatchesItems,
  RecallTruth,
  createRecallTruth,
  queryAsk,
  extractAssertions,
  assertionCoversAsk,
  evaluateAnswerSentences,
  splitAnswerSentences,
  retryQueries,
} from '../src/services/recall-truth.js';
import * as truthModule from '../src/services/recall-truth.js';
import { detectLookback as reDetect, truthQuery as reQuery, TRUTH_RULES_LINE as reRules } from '../src/services/recall.js';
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

test('truth-core：现有导出保持兼容', () => {
  const nums = ['TRUTH_STRONG_COVERAGE', 'TRUTH_WEAK_COVERAGE'];
  const fns = [
    'detectLookback',
    'isFactQuestion',
    'detectLookbackAssertion',
    'claimAfterAssertion',
    'truthQuery',
    'contentUnits',
    'gradeMatch',
    'targetDayOf',
    'sliceOffsetsOf',
    'claimMatchesItems',
    'RecallTruth',
    'createRecallTruth',
  ];
  for (const name of nums) assert.equal(typeof truthModule[name], 'number', name);
  for (const name of fns) assert.equal(typeof truthModule[name], 'function', name);
  assert.equal(typeof TRUTH_RULES_LINE, 'string');
  assert.equal(reDetect('上次说过'), '上次');
  assert.match(reQuery('之前说的杭州出差'), /杭州/);
  assert.equal(reRules, TRUTH_RULES_LINE);
  assert.equal(TRUTH_STRONG_COVERAGE, 0.6);
  assert.equal(TRUTH_WEAK_COVERAGE, 0.3);
  // 原有纯函数行为不变
  assert.equal(claimAfterAssertion('你上次说过要去南极潜水，还要带厚羽绒服。'), '要去南极潜水，还要带厚羽绒服');
  assert.equal(claimMatchesItems('要去南极潜水', [{ text: '周三要去杭州出差' }]), false);
  assert.ok(isFactQuestion('窗框是什么材质'));
  assert.ok(createRecallTruth({ config: {} }) instanceof RecallTruth);
});

test('truth-core：断言抽取（谁/何时/属性/值 + 来源日期）与所问属性比较', () => {
  const a = extractAssertions('备份脚本叫 backup.ps1，一天一份 zip。', { source: '记忆', date: '2026-12-31', id: 'mem_1' });
  const nameAssert = a.find((x) => x.attrKey === 'name');
  assert.ok(nameAssert);
  assert.equal(nameAssert.value, 'backup.ps1');
  assert.equal(nameAssert.who, '备份脚本');
  assert.equal(nameAssert.source, '记忆');
  assert.equal(nameAssert.date, '2026-12-31');
  assert.equal(nameAssert.when, '2026-12-31');

  const b = extractAssertions('上次买的窗框材质是铝合金的，颜色偏蓝。', { source: '当天原文', date: '2026-12-31' });
  const material = b.find((x) => x.attrKey === 'material');
  assert.ok(material);
  assert.equal(material.value, '铝合金');
  assert.equal(material.attr, '材质');
  assert.ok(b.some((x) => x.attrKey === 'color' && x.value.includes('蓝')));

  const time = extractAssertions('每周五晚上要整理项目周报，条目顺序固定。', { source: '记忆', date: '2026-12-31' });
  assert.ok(time.some((x) => x.attrKey === 'time' && x.value));

  // 所问属性：取问句里最靠后的属性词
  assert.equal(queryAsk('之前说的窗框材质是从哪个厂家进的货').key, 'maker');
  assert.equal(queryAsk('明天说的窗框材质是从哪个厂家进的货').key, 'maker');
  assert.equal(queryAsk('窗框是什么材质').key, 'material');
  assert.equal(queryAsk('昨天说的封面用啥纸').term, '纸');
  assert.equal(queryAsk('之前提过的暗号是什么').mode, 'value');
  assert.equal(queryAsk('backup.ps1 是做什么用的').mode, 'value');
  assert.equal(queryAsk('之前说的杭州出差要带伞的事，还记得吗'), null);

  // 对上了才算：材质问了有材质；问厂家但记录里没有 → 缺
  const askMaterial = queryAsk('窗框是什么材质');
  const askMaker = queryAsk('之前说的窗框材质是从哪个厂家进的货');
  assert.equal(assertionCoversAsk(askMaterial, '上次买的窗框材质是铝合金的。', b), true);
  assert.equal(assertionCoversAsk(askMaker, '上次买的窗框材质是铝合金的。', b), false);
  assert.equal(assertionCoversAsk(queryAsk('昨天说的封面用啥纸'), '昨天定的封面用米白色纸。', extractAssertions('昨天定的封面用米白色纸。')), true);
  assert.equal(assertionCoversAsk(queryAsk('昨天说的封面用啥纸'), '封面是蓝色的。', extractAssertions('封面是蓝色的。')), false);
  // 名称：记录里「叫」就认
  assert.equal(assertionCoversAsk(queryAsk('之前说的备份脚本叫什么'), '备份脚本叫 backup.ps1。', a), true);
  // 框架：记录里「用 X 做」能认
  const y = extractAssertions('那天说的窗口用 Electron 2 做的。', { date: '2026-12-31' });
  assert.equal(assertionCoversAsk(queryAsk('那天说的窗口用什么框架做的'), '那天说的窗口用 Electron 2 做的。', y), true);
});

test('truth-core：语义匹配 —— local-hash 把字面弱的补成命中；只沾边仍只沾边', () => {
  // 不开向量：字面弱 → partial
  const off = makeApp(quiet());
  try {
    const memory = off.app.get('memory');
    const injector = off.app.get('recall');
    memory.remember({ ownerId: 'local', topic: '周报', text: '每周五晚上要整理项目周报，条目顺序固定。' });
    const res = injector.truth.run({ ownerId: 'local', query: '还记得大家一起整理项目周报的事' });
    assert.ok(res);
    assert.equal(res.record.status, 'partial');
  } finally {
    off.cleanup();
  }

  // 开 local-hash（免费、同步）：同一句话因向量相似度升为命中
  const on = makeApp(quiet({ embeddings: { enabled: true, provider: 'local-hash', dim: 256 } }));
  try {
    const memory = on.app.get('memory');
    const injector = on.app.get('recall');
    memory.remember({ ownerId: 'local', topic: '周报', text: '每周五晚上要整理项目周报，条目顺序固定。' });
    const res = injector.truth.run({ ownerId: 'local', query: '还记得大家一起整理项目周报的事' });
    assert.ok(res);
    assert.equal(res.record.status, 'hit');
    assert.ok(typeof res.record.items[0].semantic === 'number' && res.record.items[0].semantic > 0.3);
    assert.equal(res.record.items[0].source, '记忆');

    // 硬负例：字面弱 + 语义相似，但所问属性（酒店）没对上 → 不许升级
    memory.remember({ ownerId: 'local', topic: '出行', text: '周三要去杭州出差，要带伞和感冒药。' });
    const neg = injector.truth.run({ ownerId: 'local', query: '上次说的杭州出差住哪个酒店' });
    assert.equal(neg.record.status, 'partial');
    assert.equal(neg.record.items[0].strong, false);
  } finally {
    on.cleanup();
  }
});

test('truth-core：兼容 ollama 向量 —— 异步预热后按相似度补同义改写，属性不对上仍拦', async () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const truth = injector.truth;
    // 假的 ollama 向量：含「木」→ 同一方向；含「酒店」→ 另一方向；其它 → 第三方向
    const fakeVec = (t) => {
      const s = String(t);
      if (s.includes('木')) return [1, 0, 0];
      if (s.includes('酒店')) return [0, 1, 0];
      return [0, 0, 1];
    };
    let calls = 0;
    memory.embedder = {
      enabled: true,
      provider: 'ollama',
      dim: 3,
      options: { dim: 3 },
      async embed(texts) {
        calls += 1;
        return { ok: true, vectors: texts.map(fakeVec) };
      },
    };

    memory.remember({ ownerId: 'local', topic: '家具', text: '书柜是用橡木做的。' });
    // 字面：家/具/木/头 只对上「木」→ 1/4 = 0.25，不到 weak；靠 ollama 向量 + 断言比较认出来
    const res = await truth.runAsync({ ownerId: 'local', query: '上次说的家具是什么木头' });
    assert.ok(res);
    assert.equal(res.record.status, 'hit');
    assert.ok(res.record.items[0].semantic > 0.9);
    assert.ok(calls >= 1);

    // 属性对不上：即使向量相似，也不能当直接命中
    memory.remember({ ownerId: 'local', topic: '出行', text: '周三要去杭州出差，要带伞和感冒药。' });
    const neg = await truth.runAsync({ ownerId: 'local', query: '上次说的杭州出差住哪个酒店' });
    assert.equal(neg.record.status, 'partial');
    assert.equal(neg.record.items[0].strong, false);
  } finally {
    cleanup();
  }
});

test('truth-core：答案逐句后验 —— 每句标 支持/无出处，只有断言句无出处才翻 unverified', async () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');
    memory.remember({ ownerId: 'local', topic: '出行', text: '周三要去杭州出差，要带伞和感冒药。' });

    // 1) 有断言句无出处 → 整条 unverified，但逐句报告两句话分别标真/假
    const sid = 'session-truth-core-sent';
    const s = claim(injector, sid, '上次说的杭州出差要带伞的事');
    injector.render(agentOf(s));
    const r = injector.checkAnswer({
      sessionId: sid,
      ownerId: 'local',
      text: '你上次说过要去杭州出差，要带伞和感冒药。另外你那天还提到过酒店很贵，要提前订。',
    });
    assert.equal(r.status, 'unverified');
    const row = traces.latest({ sessionId: sid, kind: 'truth' });
    assert.equal(row.status, 'unverified');
    assert.equal(row.sentences.length, 2);
    assert.equal(row.sentences[0].supported, true);
    assert.equal(row.sentences[0].kind, 'assertion');
    assert.equal(row.sentences[1].supported, false);
    assert.equal(row.sentences[1].kind, 'assertion');

    // 2) 断言句有出处、另一句普通说法没出处 → 状态仍是 hit，但那一句在 trace 里标 无出处
    const sid2 = 'session-truth-core-sent2';
    const s2 = claim(injector, sid2, '上次说的杭州出差要带伞的事');
    injector.render(agentOf(s2));
    const r2 = injector.checkAnswer({
      sessionId: sid2,
      ownerId: 'local',
      text: '你上次说过要去杭州出差，要带伞。杭州昨天下雪了。',
    });
    assert.equal(r2.status, 'hit');
    const row2 = traces.latest({ sessionId: sid2, kind: 'truth' });
    assert.equal(row2.status, 'hit');
    assert.equal(row2.sentences.length, 2);
    assert.equal(row2.sentences[0].supported, true);
    assert.equal(row2.sentences[1].supported, false);
    assert.equal(row2.sentences[1].kind, 'claim');

    // 3) 寒暄句不算无出处；纯函数也按句拆分
    assert.deepEqual(splitAnswerSentences('好的。你上次说过要去杭州出差！'), ['好的', '你上次说过要去杭州出差']);
    const report = evaluateAnswerSentences('好的，记下了。', [{ text: '周三要去杭州出差。', strong: true }]);
    assert.equal(report.unsupported, 0);
    assert.equal(report.sentences[0].kind, 'filler');

    // 4) guizhou_traces(this_turn) 能看到逐句结论
    const defs = Object.fromEntries(
      createToolDefinitions({
        ownerConfig: { ownerId: 'local', ownerMap: {} },
        appConfig: app.config,
        getService: (name) => app.get(name),
      }).map((d) => [d.name, d]),
    );
    const tool = await defs.guizhou_traces.execute({ this_turn: true }, { agent: agentOf(s2) });
    assert.match(tool.result, /逐句后验：支持 1 句，无出处 1 句/);
    assert.match(tool.result, /无出处：「杭州昨天下雪了」/);
  } finally {
    cleanup();
  }
});

test('truth-core：第一轮 miss 自动二次检索（换词/换来源，最多两轮），仍无照旧明说没查到', () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    memory.remember({ ownerId: 'local', topic: '系统', text: '备份脚本叫 backup.ps1，一天一份 zip。' });

    // 第一轮：「复制程序」对不上「备份脚本」→ miss；第二轮同义替换 复制→备份、程序→脚本 → 命中
    const res = injector.truth.run({ ownerId: 'local', query: '之前说的那个复制程序叫什么' });
    assert.ok(res);
    assert.equal(res.record.status, 'hit');
    assert.equal(res.record.retried, true);
    assert.ok(res.record.rounds.length >= 2 && res.record.rounds.length <= 3);
    assert.equal(res.record.rounds[0].kind, 'primary');
    assert.ok(res.record.rounds.slice(1).some((x) => x.kind === 'synonym' && x.accepted === true));
    // 重试轮换了来源顺序：跨会话 → 当天切片 → 记忆
    assert.deepEqual(res.record.rounds[res.record.rounds.length - 1].order, ['slice', 'cross', 'memory']);
    assert.match(res.text, /backup\.ps1/);

    // 换词也找不到 → 照旧 miss，且有「没有找到相关记录」
    const miss = injector.truth.run({ ownerId: 'local', query: '还记得去南极潜水的事吗' });
    assert.ok(miss);
    assert.equal(miss.record.status, 'miss');
    assert.equal(miss.record.retried, true);
    assert.ok(miss.record.rounds.length >= 2 && miss.record.rounds.length <= 3);
    assert.match(miss.text, /没有找到相关记录/);

    // 重试只认 strong：短/弱候选不会把 miss 变成 partial
    for (const q of ['还记得我上周说要去冰岛看极光吗', '之前提过在火星买房的事', '上次说的橘色小猫叫什么名字']) {
      const r = injector.truth.run({ ownerId: 'local', query: q });
      assert.equal(r.record.status, 'miss', q);
    }

    // 纯函数：没有可换的词就不硬造；同义词替换得到第二检索词
    assert.deepEqual(retryQueries('还记得去南极潜水的事吗', '去南极潜水').map((x) => x.kind), ['raw']);
    const syn = retryQueries('说的复制程序叫什么', '复制程序叫');
    assert.ok(syn.some((x) => x.kind === 'synonym' && x.q.includes('备份') && x.q.includes('脚本')));
  } finally {
    cleanup();
  }
});
