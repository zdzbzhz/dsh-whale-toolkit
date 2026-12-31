import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, makeSession, addTurn } from './_helper.mjs';

function agentOf(session) {
  return { session };
}
function userMsg(text) {
  return { content: [{ type: 'text', text }], source: { kind: 'user' } };
}

test('recall: 第一轮带读回 + 跨会话片段；第二轮不再重复读回', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const memory = app.get('memory');
    const injector = app.get('recall');

    const sA = makeSession('session-a', { title: '出差计划' });
    addTurn(session, sA, 1, 1, '我下周三要去贵阳出差，记得提醒我带伞和感冒药。', '好的，下周三贵阳会下雨，记得带伞。');
    memory.setNow('local', '正在准备贵阳出差。');

    const sB = makeSession('session-b', { title: '新会话' });
    injector.onInboxClaimed({ agent: agentOf(sB), message: userMsg('之前说的贵阳出差那件事，带伞了吗'), turn: 1 });
    const text = injector.render(agentOf(sB));
    assert.match(text, /## 此刻（now\.md/);
    assert.match(text, /正在准备贵阳出差/);
    assert.match(text, /\[跨会话回忆 · 来自别的会话\]/);
    assert.match(text, /贵阳/);
    assert.match(text, /很长的|过去会话里说过的话/);
    assert.match(text, /会话 session-a/);

    // 同一轮重复求值命中短缓存（内容相同）
    assert.equal(injector.render(agentOf(sB)), text);

    // 第二轮：不再带读回
    memory.setNow('local', '第二轮的新 now 内容。');
    injector.onInboxClaimed({ agent: agentOf(sB), message: userMsg('第二轮：继续聊贵阳出差下雨带伞'), turn: 2 });
    const text2 = injector.render(agentOf(sB));
    assert.doesNotMatch(text2, /## 此刻（now\.md/);
    assert.doesNotMatch(text2, /第二轮的新 now 内容/);
    assert.match(text2, /\[跨会话回忆 · 来自别的会话\]/);
  } finally {
    cleanup();
  }
});

test('recall: 群聊默认并入主 owner 参与注入（不必手动配）；子会话不注入；无结果就空着', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const injector = app.get('recall');
    const sA = makeSession('session-a');
    addTurn(session, sA, 1, 1, '关于贵阳出差的具体安排', '好的，记下了。');

    app.get('memory').setNow('local', '主 owner 在聊贵阳出差');
    const group = makeSession('onebot-group-30001-abc');
    injector.onInboxClaimed({ agent: agentOf(group), message: userMsg('还记得贵阳出差吗'), turn: 1 });
    const gtext = injector.render(agentOf(group));
    assert.match(gtext, /主 owner 在聊贵阳出差/, '群聊默认不跳过，并共享主 owner 的注入');

    const sub = makeSession('session-sub', { origin: 'subagent' });
    injector.onInboxClaimed({ agent: agentOf(sub), message: userMsg('还记得贵阳出差吗'), turn: 1 });
    assert.equal(injector.render(agentOf(sub)), '');

    // 无相关内容的查询 → 没有回忆块（读回也空）
    const sC = makeSession('session-c');
    const seen = injector.seen;
    seen.add('session-c'); // 模拟非第一轮
    injector.onInboxClaimed({ agent: agentOf(sC), message: userMsg('一个完全不搭边的主题 zzzq'), turn: 1 });
    assert.equal(injector.render(agentOf(sC)), '');
  } finally {
    cleanup();
  }
});

test('recall: 预算限制（总字数 / 条数 / 单段字数）', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const injector = app.get('recall');
    const sA = makeSession('session-a');
    addTurn(session, sA, 1, 1, '我记得你以前说过关于苹果派做法的一整套流程细节', '确实，苹果派要先烤派皮，再煮苹果馅，最后低温烘烤。');
    addTurn(session, sA, 5, 2, '苹果派的馅料还有什么特别注意的地方吗', '苹果馅要加一点柠檬汁和肉桂粉。');
    injector.config.maxSnippets = 2;
    injector.config.maxSnippetChars = 60;
    injector.config.maxTotalChars = 400;
    injector.config.firstTurnReadback = false;
    const sB = makeSession('session-b');
    injector.seen.add('session-b');
    injector.onInboxClaimed({ agent: agentOf(sB), message: userMsg('苹果派 做法 馅料 特别注意'), turn: 1 });
    const text = injector.render(agentOf(sB));
    assert.match(text, /\[跨会话回忆/);
    const lines = text.split('\n');
    const entries = lines.filter((l) => /^\[\d+\]/.test(l));
    assert.ok(entries.length >= 1 && entries.length <= 2, `entries=${entries.length}`);
    for (const e of entries) assert.ok(e.length <= 60 + 60, `entry too long: ${e.length}`);
    assert.ok(text.length <= 400 + 5);
  } finally {
    cleanup();
  }
});

test('recall.search: 返回结构化 {id,date,sessionId,speaker,snippet,score}', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const injector = app.get('recall');
    const s = makeSession('session-q', { title: '记录' });
    addTurn(session, s, 1, 1, '记住：每周五晚上要整理台账。', '好的，每周五整理台账。');
    const rows = injector.search('local', '周五 台账', { limit: 3 });
    assert.ok(rows.length >= 1);
    const r = rows[0];
    for (const key of ['id', 'date', 'sessionId', 'speaker', 'snippet', 'score']) assert.ok(key in r, key);
    assert.match(r.snippet, /台账/);
  } finally {
    cleanup();
  }
});
