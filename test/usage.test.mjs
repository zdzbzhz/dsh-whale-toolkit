import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeApp } from './_helper.mjs';
import { createToolDefinitions } from '../src/tools/definitions.js';

test('记忆热度：读取/搜索命中/注入计数 + usage.json + 半衰期衰减', () => {
  const { app, dir, cleanup } = makeApp({ memory: { hotWeight: 0.2, hotHalfLifeDays: 30, dedupeSimilarity: 0.99 } });
  try {
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '热主题', text: '这是一个会被反复读取的热主题内容' });
    memory.remember({ ownerId: 'local', topic: '冷主题', text: '这是一个没人理会的冷主题内容' });
    memory.bumpUsage('local', '热主题', 'read', 2);
    memory.bumpUsage('local', '热主题', 'search', 1);
    memory.bumpUsage('local', '热主题', 'inject', 2);
    const u = memory.usageOf('local');
    const hot = u.topics.find((t) => t.topic === '热主题');
    assert.equal(hot.reads, 2);
    assert.equal(hot.searches, 1);
    assert.equal(hot.injects, 2);
    assert.equal(hot.count, 4); // 2 + 1 + 0.5*2
    assert.ok(hot.hotness > 3.9 && hot.hotness <= 4);
    assert.equal(u.topics[0].topic, '热主题');
    // usage.json（保留 soul-md 的 topic:xxx → {count,lastUsed} 形状，并带 reads/searches/injects/hot）
    const file = fs.readFileSync(`${dir}/memory/local/usage.json`, 'utf8');
    const json = JSON.parse(file);
    assert.equal(json['topic:热主题'].count, 4);
    assert.equal(json['topic:热主题'].reads, 2);
    assert.match(json['topic:热主题'].lastUsed, /^\d{4}-\d{2}-\d{2}$/);

    // 30 天前记的一次：热度衰减一半
    const old = Date.now() - 30 * 86400000;
    memory.bumpUsage('local', '旧主题', 'read', 1, old);
    const hotOld = memory.usageOf('local').topics.find((t) => t.topic === '旧主题');
    assert.ok(hotOld.hotness > 0.49 && hotOld.hotness < 0.51, `old hotness=${hotOld.hotness}`);
  } finally {
    cleanup();
  }
});

test('记忆热度：搜索得分加权、主题索引按热度排序', () => {
  const { app, cleanup } = makeApp({ memory: { hotWeight: 0.5, hotHalfLifeDays: 30, dedupeSimilarity: 0.99 } });
  try {
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '热主题A', text: '周末去河边看夕阳' });
    memory.remember({ ownerId: 'local', topic: '冷主题B', text: '周末去河边看夕阳' });
    for (let i = 0; i < 10; i++) memory.bumpUsage('local', '热主题A', 'read', 1);
    const hits = memory.search('local', '周末 河边 夕阳', { limit: 5 });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].topic, '热主题A');
    assert.ok(hits[0].score > hits[1].score, `hot=${hits[0].score} cold=${hits[1].score}`);
    assert.ok(hits[0].hotness > 5);

    const idx = memory.renderIndex('local', 1200);
    assert.ok(idx.indexOf('热主题A') >= 0 && idx.indexOf('冷主题B') >= 0);
    assert.ok(idx.indexOf('热主题A') < idx.indexOf('冷主题B'), '热的 topic 应排前面');
    assert.match(idx, /热 \d/);
  } finally {
    cleanup();
  }
});

test('记忆热度：工具读取/搜索命中会记账（guizhou_memory_read / search）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '台账', text: '每周五晚上整理一次台账' });
    const moduleCtx = {
      ownerConfig: { ownerId: 'local', ownerMap: {} },
      appConfig: { persona: {}, llm: {} },
      getService(name) {
        if (name === 'memory') return memory;
        if (name === 'session') return app.get('session');
        if (name === 'persona') return app.get('persona');
        if (name === 'recall') return app.get('recall');
        if (name === 'retrieval') return app.get('retrieval');
        if (name === 'traces') return app.get('traces');
        if (name === 'selfUpdate') return app.get('selfUpdate');
        return null;
      },
    };
    const defs = Object.fromEntries(createToolDefinitions(moduleCtx).map((d) => [d.name, d]));
    const exec = { agent: { session: { id: 's-usage', header: {} } } };
    const read = await defs.guizhou_memory_read.execute({ topic: '台账' }, exec);
    assert.match(read.result, /每周五晚上整理一次台账/);
    const search = await defs.guizhou_memory_search.execute({ query: '周五 台账' }, exec);
    assert.match(search.result, /台账/);
    const u = memory.usageOf('local').topics.find((t) => t.topic === '台账');
    assert.ok(u, 'usage row exists');
    assert.ok(u.reads >= 1);
    assert.ok(u.searches >= 1);
  } finally {
    cleanup();
  }
});

test('记忆热度：压缩恢复取主题时按热度排序并记注入', () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '甲', text: '甲主题的内容' });
    memory.remember({ ownerId: 'local', topic: '乙', text: '乙主题的内容' });
    memory.markConsulted('s1', '甲');
    memory.markConsulted('s1', '乙');
    memory.bumpUsage('local', '乙', 'read', 8);
    memory.markCompaction('s1');
    const list = memory.takeCompactionTopics('s1', 'local', 5);
    assert.equal(list[0].topic, '乙');
    const u = memory.usageOf('local');
    assert.equal(u.topics.find((t) => t.topic === '乙').injects, 1);
    assert.equal(u.topics.find((t) => t.topic === '甲').injects, 1);
  } finally {
    cleanup();
  }
});
