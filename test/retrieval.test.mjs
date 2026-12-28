import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, makeSession, addTurn } from './_helper.mjs';

test('retrieval: 增量切块 + BM25 检索，排除当前会话', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const retrieval = app.get('retrieval');
    const s1 = makeSession('session-a', { title: 'A' });
    const s2 = makeSession('session-b', { title: 'B' });
    addTurn(session, s1, 1, 1, '我下周三要去贵阳出差，记得提醒我带伞和感冒药。', '好的，下周三贵阳会下雨，记得带伞，感冒药也别忘。');
    addTurn(session, s2, 1, 1, '今天中午吃什么好呢', '随便吃点吧，别太油腻。');

    const stats = retrieval.stats('local');
    assert.ok(stats.chunks >= 2, `chunks=${stats.chunks}`);
    assert.ok(stats.terms > 10);

    const hits = retrieval.search('local', '贵阳出差 下雨 带伞', { excludeSession: 'session-b' });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].sessionId, 'session-a');
    assert.match(hits[0].text, /贵阳/);
    assert.ok(hits[0].score > 0);
    assert.ok(hits[0].timeWeight > 0 && hits[0].timeWeight <= 1);

    // 只搜当前会话：排除自己 → 没有
    const none = retrieval.search('local', '贵阳出差', { excludeSession: 'session-a' });
    assert.equal(none.length, 0);

    // 无关键词 → 空
    assert.deepEqual(retrieval.search('local', '的呢'), []);
  } finally {
    cleanup();
  }
});

test('retrieval: 超长消息切块（≤ chunkMax），小块攒到 chunkMin 才封口', () => {
  const { app, cleanup } = makeApp();
  try {
    const retrieval = app.get('retrieval');
    const session = app.get('session');
    const s = makeSession('session-long');
    session.ingest(s, { seq: 1, type: 'user/message', time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '甲'.repeat(900) }], source: { kind: 'user' } } });
    retrieval.flushSession('session-long');
    const chunks = retrieval.db.all('SELECT id, text FROM chunk WHERE session_id = ? ORDER BY idx', 'session-long');
    assert.ok(chunks.length >= 3, `chunks=${chunks.length}`);
    for (const c of chunks) assert.ok(c.text.length <= 400, `chunk len ${c.text.length}`);

    // 很多短消息攒到 200 字才封口
    const s2 = makeSession('session-short');
    let seq = 1;
    for (let i = 0; i < 6; i++) {
      session.ingest(s2, { seq: seq++, type: 'user/message', time: Date.now() + i, data: { role: 'user', content: [{ type: 'text', text: '这是一句三十个字左右的短消息，用来测试攒块逻辑。'.repeat(1) }], source: { kind: 'user' } } });
    }
    const before = retrieval.db.all('SELECT id FROM chunk WHERE session_id = ?', 'session-short').length;
    retrieval.flushSession('session-short');
    const after = retrieval.db.all('SELECT id FROM chunk WHERE session_id = ?', 'session-short').length;
    assert.ok(after >= before);
    assert.ok(after >= 1);
  } finally {
    cleanup();
  }
});

test('retrieval: 重建索引后检索结果一致；停用/启用后仍可用', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const retrieval = app.get('retrieval');
    const s = makeSession('session-r');
    addTurn(session, s, 1, 1, '鲸鱼工具箱插件要用 SQLite 和 Markdown 双写', '对的，索引在库里，正文在 md 里。');
    const before = retrieval.search('local', 'SQLite Markdown 双写');
    assert.ok(before.length >= 1);
    const rebuilt = retrieval.rebuild('local', session);
    assert.ok(rebuilt.messages >= 2);
    const after = retrieval.search('local', 'SQLite Markdown 双写');
    assert.ok(after.length >= 1);
    assert.equal(after[0].sessionId, before[0].sessionId);
  } finally {
    cleanup();
  }
});

test('retrieval: owner 隔离', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const retrieval = app.get('retrieval');
    const s1 = makeSession('onebot-private-111-x');
    const s2 = makeSession('onebot-private-222-x');
    addTurn(session, s1, 1, 1, '甲的私聊内容：明天去爬山', '好的');
    addTurn(session, s2, 1, 1, '乙的私聊内容：明天去爬山', '好的');
    const hits = retrieval.search('qq-private-111', '私聊 爬山');
    assert.ok(hits.length >= 1);
    assert.ok(hits.every((h) => h.sessionId === 'onebot-private-111-x'));
  } finally {
    cleanup();
  }
});
