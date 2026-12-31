import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeApp } from './_helper.mjs';
import { cosine } from '../src/services/embeddings.js';
import { localSemanticEmbed } from '../src/services/recall-truth.js';

function quiet(extra = {}) {
  return {
    ...extra,
    recall: { firstTurnReadback: false, timeLine: false, readbackToday: false, readbackDiary: false, readbackHotTopics: false, ...(extra.recall || {}) },
  };
}

test('truth-polish：localSemanticEmbed —— 同义归一后相似度高，无关句子近 0，结果确定', () => {
  const sim = (a, b) => Number(cosine(localSemanticEmbed(a, 256), localSemanticEmbed(b, 256)).toFixed(4));
  assert.ok(sim('复制程序', '备份脚本') > 0.3, `复制程序/备份脚本 应相似：${sim('复制程序', '备份脚本')}`);
  assert.ok(sim('暗号', '口令') > 0.3, `暗号/口令 应相似：${sim('暗号', '口令')}`);
  assert.ok(sim('酒店', '宾馆') > 0.3, `酒店/宾馆 应相似：${sim('酒店', '宾馆')}`);
  assert.ok(sim('照片', '相片') > 0.3, `照片/相片 应相似：${sim('照片', '相片')}`);
  assert.ok(sim('木头', '木材') > 0.3, `木头/木材 应相似：${sim('木头', '木材')}`);
  assert.ok(sim('杭州出差带伞', '南极潜水看极光') < 0.15, `无关句应近 0：${sim('杭州出差带伞', '南极潜水看极光')}`);
  assert.deepEqual(localSemanticEmbed('每周五晚上要整理项目周报', 64), localSemanticEmbed('每周五晚上要整理项目周报', 64));
  assert.deepEqual(localSemanticEmbed('', 64), new Array(64).fill(0));
});

test('truth-polish：local-hash 同义改写召回 —— 零字面重合的同义词组也能补成命中，属性不对仍拦', () => {
  // 不开向量：暗号 / 口令 没有共享字 → 只沾边（partial）
  const off = makeApp(quiet());
  try {
    const memory = off.app.get('memory');
    const truth = off.app.get('recall').truth;
    memory.remember({ ownerId: 'local', topic: '暗号', text: '那句口令是青色七号。' });
    const res = truth.run({ ownerId: 'local', query: '还记得那个暗号吗' });
    assert.equal(res.record.status, 'partial');
  } finally {
    off.cleanup();
  }

  // 开 local-hash（免费、同步）：同义词归一 + 二元组哈希 → 零字面重合也能命中
  const on = makeApp(quiet({ embeddings: { enabled: true, provider: 'local-hash', dim: 256 } }));
  try {
    const memory = on.app.get('memory');
    const truth = on.app.get('recall').truth;
    memory.remember({ ownerId: 'local', topic: '暗号', text: '那句口令是青色七号。' });
    const res = truth.run({ ownerId: 'local', query: '还记得那个暗号吗' });
    assert.equal(res.record.status, 'hit');
    assert.equal(res.record.items[0].strong, true);
    assert.ok(res.record.items[0].semantic > 0.3, `semantic=${res.record.items[0].semantic}`);

    // 酒店 / 宾馆 同样是零字面重合的同义词组
    memory.remember({ ownerId: 'local', topic: '酒店', text: '住在西湖宾馆。' });
    const hotel = truth.run({ ownerId: 'local', query: '还记得上次住的酒店吗' });
    assert.equal(hotel.record.status, 'hit');

    // 只沾边保护：问的是属性（名字），记录里没有 → 不许靠语义升格
    const attr = truth.run({ ownerId: 'local', query: '还记得上次住的酒店叫什么名字吗' });
    assert.notEqual(attr.record.status, 'hit');

    // 值型提问（多少钱）同理：记录只写了「耶加雪菲是浅烘的」，没写价格 → 不许靠语义当命中
    memory.remember({ ownerId: 'local', topic: '咖啡', text: '上周买的耶加雪菲是浅烘的。' });
    const price = truth.run({ ownerId: 'local', query: '上次说的耶加雪菲一包卖多少钱' });
    assert.notEqual(price.record.status, 'hit');

    // 假题：语义向量认不出的旧事仍 miss，不编
    const fake = truth.run({ ownerId: 'local', query: '还记得那个登月计划吗' });
    assert.equal(fake.record.status, 'miss');
  } finally {
    on.cleanup();
  }
});

test('truth-polish：远程向量预热 —— 队列不被批量上限丢掉、同一文本不重复 embed、落盘且“重启”后同步可用', async () => {
  const { app, dir, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const truth = app.get('recall').truth;
    const embedded = [];
    memory.embedder = {
      enabled: true,
      provider: 'ollama',
      dim: 3,
      options: { dim: 3 },
      async embed(texts) {
        for (const t of texts) embedded.push(String(t));
        return { ok: true, vectors: texts.map((t) => (String(t).includes('木') ? [1, 0, 0] : [0, 0, 2])) };
      },
    };

    // 30 条 > TRUTH_WARM_BATCH(24)：应分两批全 warm，不是只 embed 前 24 条
    const texts = Array.from({ length: 30 }, (_, i) => `第${i}条预热文本`);
    assert.equal(truth.warmTexts(texts), true);
    await truth._warming;
    assert.equal(truth.vecCache.size, 30);
    assert.equal(embedded.length, 30);
    assert.ok(new Set(embedded).size === 30, '同一文本不应重复 embed');
    const calls = embedded.length;

    // 再 warm 同样一批：全在缓存里，不再调用 embed
    truth.warmTexts(texts);
    await truth._warming;
    assert.equal(embedded.length, calls);

    // 落盘：<dataDir>/truth-vec-cache.json
    const cacheFile = path.join(dir, 'truth-vec-cache.json');
    assert.ok(fs.existsSync(cacheFile), '向量缓存应落盘');
    const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(Object.keys(saved.entries || {}).length, 30);

    // 模拟重启：清空内存缓存、重新标记「还没读盘」→ 同步 semanticScore 仍拿得到向量，不再打 embed
    truth.vecCache = new Map();
    truth._vecDiskLoaded = false;
    truth._localVec = null;
    const s = truth.semanticScore('第3条预热文本', '第5条预热文本');
    assert.ok(s && Number.isFinite(s.score), '读回盘后应能同步算相似度');
    assert.equal(embedded.length, calls, '读盘后不应再调用 embed');

    // 本地 provider 没启用向量时 warmTexts 是空操作
    const off = makeApp(quiet());
    try {
      assert.equal(off.app.get('recall').truth.warmTexts(['x']), false);
    } finally {
      off.cleanup();
    }
  } finally {
    cleanup();
  }
});
