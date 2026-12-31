import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeApp } from './_helper.mjs';

test('memory: 写入、去重、同 key 取代旧条目并留痕', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    const a = memory.remember({ ownerId: 'local', topic: '称呼', key: 'name', text: '以后叫我老板' });
    assert.equal(a.action, 'inserted');
    const again = memory.remember({ ownerId: 'local', topic: '称呼', key: 'name', text: '以后叫我老板' });
    assert.equal(again.action, 'unchanged');
    assert.equal(again.id, a.id);

    const b = memory.remember({ ownerId: 'local', topic: '称呼', key: 'name', text: '以后叫我船长' });
    assert.equal(b.action, 'superseded');
    assert.equal(b.supersedes, a.id);
    const old = memory.get(a.id);
    assert.equal(old.supersededBy, b.id);
    const read = memory.read('local', '称呼');
    assert.equal(read.items.length, 1);
    assert.equal(read.items[0].id, b.id);
    assert.equal(read.superseded.length, 1);
    assert.equal(read.superseded[0].id, a.id);

    // Markdown 正文双侧都在
    const md = fs.readFileSync(path.join(dir, 'memory', 'local', 'topics', '称呼.md'), 'utf8');
    assert.match(md, /以后叫我船长/);
    assert.match(md, /以后叫我老板/);
    assert.match(md, /## 已取代/);
    assert.match(md, new RegExp(a.id));

    // 检索只返回生效条目（除非显式 includeSuperseded）
    const found = memory.search('local', '称呼 老板');
    assert.equal(found.length, 1);

    // 显式取代
    const c = memory.supersede(b.id, { text: '以后叫我先生' });
    assert.equal(c.action, 'superseded');
    assert.equal(memory.get(b.id).supersededBy, c.id);
    assert.equal(memory.read('local', '称呼').items.length, 1);
  } finally {
    cleanup();
  }
});

test('memory: 相似文本自动取代，owner 隔离，now.md 读写', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    const m1 = memory.remember({ ownerId: 'local', topic: '偏好', text: '我喜欢在深夜写代码' });
    const m2 = memory.remember({ ownerId: 'local', topic: '偏好', text: '我喜欢在深夜写代码呀' });
    assert.equal(m2.action, 'superseded');
    assert.equal(m2.supersedes, m1.id);

    memory.remember({ ownerId: 'other', topic: '偏好', text: '别人喜欢在清晨跑步' });
    const mine = memory.search('local', '深夜 写代码');
    assert.equal(mine.length, 1);
    assert.equal(mine[0].ownerId, 'local');
    assert.equal(memory.search('local', '清晨 跑步').length, 0);
    assert.equal(memory.search('other', '清晨 跑步').length, 1);

    const set = memory.setNow('local', '正在写着代码呢。');
    assert.equal(set.chars, 8);
    assert.equal(memory.getNow('local').text, '正在写着代码呢。');
    assert.match(fs.readFileSync(path.join(dir, 'memory', 'local', 'now.md'), 'utf8'), /正在写着代码呢/);
  } finally {
    cleanup();
  }
});

test('memory: 超时 topic 归档（只挪不删）', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.config.archiveAfterDays = 7;
    const m = memory.remember({ ownerId: 'local', topic: '旧事', text: '很久以前的一件事' });
    const moved = memory.archiveStale(Date.now() + 8 * 86400000);
    assert.equal(moved, 1);
    assert.equal(memory.get(m.id).archived, true);
    assert.equal(memory.search('local', '很久以前').length, 0);
    assert.equal(memory.list('local', { includeArchived: true }).length, 1);
    assert.ok(fs.existsSync(path.join(dir, 'memory', 'local', 'archive', '旧事.md')));
    assert.ok(!fs.existsSync(path.join(dir, 'memory', 'local', 'topics', '旧事.md')));
    assert.match(fs.readFileSync(path.join(dir, 'memory', 'local', 'archive', '旧事.md'), 'utf8'), /很久以前的一件事/);
  } finally {
    cleanup();
  }
});

test('memory: 索引只列主题与摘要，不塞全文', () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '称呼', text: '以后叫我老板。'.repeat(40) });
    memory.remember({ ownerId: 'local', topic: '偏好', text: '喜欢安静。' });
    const index = memory.renderIndex('local', 1200);
    assert.match(index, /长期记忆索引/);
    assert.match(index, /称呼/);
    assert.match(index, /偏好/);
    assert.ok(index.length < 800);
    assert.equal(memory.renderIndex('nobody', 1200), '');
  } finally {
    cleanup();
  }
});

test('memory: 文本超上限报错，空文本报错', () => {
  const { app, cleanup } = makeApp({ memory: { maxItemChars: 100 } });
  try {
    const memory = app.get('memory');
    assert.throws(() => memory.remember({ ownerId: 'local', text: '' }), /不能为空/);
    assert.throws(() => memory.remember({ ownerId: 'local', text: '字'.repeat(200) }), /超过上限/);
  } finally {
    cleanup();
  }
});
