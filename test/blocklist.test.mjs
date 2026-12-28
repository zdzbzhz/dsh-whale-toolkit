import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Blocklist, bjDay } from '../src/services/blocklist.js';
import { makeApp, makeSession, addTurn } from './_helper.mjs';

test('blocklist: 日期/会话匹配与文件热更新', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-block-'));
  try {
    const file = path.join(dir, 'blocklist.json');
    fs.writeFileSync(file, JSON.stringify({ dates: ['2026-11-23'], sessions: ['Session-Fa31'] }));
    const bl = new Blocklist({ file });
    assert.equal(bl.sessionBlocked('session-fa31b80a-66a6'), true);
    assert.equal(bl.sessionBlocked('session-other'), false);
    const day = Date.parse('2026-11-23T12:00:00+08:00');
    assert.equal(bjDay(day), '2026-11-23');
    assert.equal(bl.dayBlocked(day), true);
    assert.equal(bl.dayBlocked(day + 86400000), false);

    // 改文件（等过 10 秒节流，用 now 参数推进）
    fs.writeFileSync(file, JSON.stringify({ dates: [], sessions: [] }));
    assert.equal(bl.sessionBlocked('session-fa31b80a-66a6', Date.now() + 20000), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('blocklist: 命中的会话不入库、不检索、不进读回', () => {
  const { app, cleanup } = makeApp({ privacy: { blocklistSessions: ['session-blocked'] } });
  try {
    const session = app.get('session');
    const retrieval = app.get('retrieval');
    const s1 = makeSession('session-blocked', { title: '小鱼' });
    const s2 = makeSession('session-normal', { title: '正常' });
    addTurn(session, s1, 1, 1, '不许读的会话内容：秘密约定', '好的');
    addTurn(session, s2, 1, 1, '可以读的会话内容：苹果派做法', '好的，苹果派。');
    assert.equal(session.stats().messages, 2);
    assert.equal(session.sessionInfo('session-blocked'), null);

    const blockedHits = retrieval.search('local', '秘密约定 会话内容');
    assert.ok(blockedHits.every((c) => c.sessionId !== 'session-blocked'));
    const normalHits = retrieval.search('local', '苹果派 做法');
    assert.ok(normalHits.length >= 1);

    const rb = session.readback('local', null, { maxChars: 8000 });
    assert.doesNotMatch(rb, /不许读的会话内容/);
    assert.match(rb, /可以读的会话内容|苹果派/);
  } finally {
    cleanup();
  }
});
