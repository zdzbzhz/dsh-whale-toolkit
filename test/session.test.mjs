import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeApp, makeSession, addTurn, ev, tick } from './_helper.mjs';
import { resolveOwner } from '../src/services/owner.js';

test('owner: 通道 + 外部 ID → owner，ownerMap 可并号', () => {
  const cfg = { ownerId: 'local', ownerMap: { 'qq:10001': 'local' } };
  assert.equal(resolveOwner({ id: 'session-abc', header: {} }, cfg).ownerId, 'local');
  assert.equal(resolveOwner({ id: 'onebot-private-10001-mw9ws23s', header: {} }, cfg).ownerId, 'local');
  const other = resolveOwner({ id: 'onebot-private-20002-x', header: {} }, cfg);
  assert.equal(other.ownerId, 'qq-private-20002');
  assert.equal(other.kind, 'qq');
  // 群聊默认并入主 owner（ownerId）；ownerMap 可把某个群映射到独立 owner 隔离
  const group = resolveOwner({ id: 'onebot-group-30001-mw4', header: {} }, cfg);
  assert.equal(group.ownerId, 'local');
  assert.equal(group.kind, 'qq-group');
  const isolated = resolveOwner(
    { id: 'onebot-group-30001-mw4', header: {} },
    { ownerId: 'local', ownerMap: { 'qq-group:30001': 'qq-group-30001' } },
  );
  assert.equal(isolated.ownerId, 'qq-group-30001');
});

test('session: 事件接入、幂等、turn 摘要、待办、读回', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const memory = app.get('memory');
    const s = makeSession('session-s1', { title: '工作台' });
    let seq = 1;
    session.ingest(s, ev(seq++, 'user/message', { role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }));
    // 重复同一条：不应重复入库
    session.ingest(s, ev(1, 'user/message', { role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }));
    // 非用户来源不记
    session.ingest(s, ev(seq++, 'user/message', { role: 'user', content: [{ type: 'text', text: '系统注入' }], source: { kind: 'system' } }));
    assert.equal(session.stats().messages, 1);
    assert.equal(session.stats().owners, 1);
    assert.equal(session.stats().sessions, 1);

    seq = addTurn(session, s, seq + 1, 1, '我下周三要去贵阳出差', '好的，记下了：下周三贵阳出差。');
    session.ingest(s, ev(seq++, 'todo/write', { todos: [{ content: '订贵阳的车票', status: 'pending' }, { content: '已经办完的事', status: 'completed' }] }));
    session.ingest(s, ev(seq++, 'session/title', { title: '贵阳出差' }));

    const info = session.sessionInfo('session-s1');
    assert.equal(info.title, '贵阳出差');
    assert.match(session.listSessions('local').map((x) => x.id).join(','), /session-s1/);

    memory.setNow('local', '正在准备贵阳出差。');
    memory.remember({ ownerId: 'local', topic: '出差', text: '下周三去贵阳' });
    const rb = session.readback('local', 'session-s2', { maxChars: 8000, topicsText: memory.renderIndex('local', 600) });
    assert.match(rb, /新会话读回/);
    assert.match(rb, /正在准备贵阳出差/);
    assert.match(rb, /订贵阳的车票/);
    assert.doesNotMatch(rb, /已经办完的事/);
    assert.match(rb, /用户：我下周三要去贵阳出差/);
    assert.match(rb, /最近会话摘要/);
    assert.match(rb, /出差/);
  } finally {
    cleanup();
  }
});

test('session: 摘要写进 turn 与 session，读回会截断', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const s = makeSession('session-s2', { title: '长会话' });
    const longUser = '很长的一句话。'.repeat(80);
    const longAssistant = '很长的回答。'.repeat(80);
    addTurn(session, s, 1, 1, longUser, longAssistant);
    const row = app.db.get('SELECT summary FROM turn WHERE session_id = ? AND seq = 1', 'session-s2');
    assert.ok(row.summary.length <= 340);
    assert.equal(session.sessionInfo('session-s2').summary, row.summary);
    const rb = session.readback('local', null, { maxChars: 500, turns: 1 });
    assert.ok(rb.length <= 500 + 40);
  } finally {
    cleanup();
  }
});

test('session: 消息落库（可直接给重建索引用）', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const s = makeSession('session-s3');
    addTurn(session, s, 1, 1, '第一句', '第一答');
    const msgs = session.messagesOf('session-s3');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[0].content, '第一句');
    assert.equal(msgs[1].role, 'assistant');
    assert.equal(session.lastUserMessage('session-s3').text, '第一句');
  } finally {
    cleanup();
  }
});
