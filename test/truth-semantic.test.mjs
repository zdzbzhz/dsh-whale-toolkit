import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, makeSession } from './_helper.mjs';
import { isRealEmbeddingProvider, useRealEmbedding } from '../src/services/embeddings.js';
import { createHostAdapter } from '../src/adapters/dsh.js';

function quiet(extra = {}) {
  return {
    ...extra,
    recall: { firstTurnReadback: false, timeLine: false, readbackToday: false, readbackDiary: false, readbackHotTopics: false, ...(extra.recall || {}) },
  };
}

const userMsg = (text) => ({ content: [{ type: 'text', text }], source: { kind: 'user' } });

/** 假的 ollama 向量：含「木/家具」→ [1,0,0]；含「酒店」→ [0,1,0]；其它 → [0,0,1]。 */
function fakeOllama(embedded, extra = {}) {
  return {
    enabled: true,
    provider: 'ollama',
    dim: 3,
    options: { dim: 3 },
    async embed(texts) {
      for (const t of texts) embedded.push(String(t));
      return {
        ok: true,
        vectors: texts.map((t) => {
          const s = String(t);
          if (s.includes('木') || s.includes('家具')) return [1, 0, 0];
          if (s.includes('酒店')) return [0, 1, 0];
          return [0, 0, 1];
        }),
      };
    },
    ...extra,
  };
}

test('truth-semantic：真 embedding 判定 —— ollama/openai 才算真模型，local-hash 是兜底', () => {
  assert.equal(isRealEmbeddingProvider('ollama'), true);
  assert.equal(isRealEmbeddingProvider('openai'), true);
  assert.equal(isRealEmbeddingProvider('local-hash'), false);
  assert.equal(isRealEmbeddingProvider('none'), false);
  assert.equal(useRealEmbedding({ enabled: true, provider: 'ollama' }), true);
  assert.equal(useRealEmbedding({ enabled: false, provider: 'ollama' }), false);
  assert.equal(useRealEmbedding({ enabled: true, provider: 'local-hash' }), false);
  assert.equal(useRealEmbedding(null), false);

  const { app, cleanup } = makeApp(quiet());
  try {
    const truth = app.get('recall').truth;
    assert.equal(truth.realEmbeddingActive(), false);
    const embedded = [];
    app.get('memory').embedder = fakeOllama(embedded);
    assert.equal(truth.realEmbeddingActive(), true);
    // 真模型缺向量时返回 null（绝不拿 local-hash 冒充语义）
    truth.vecCache.clear();
    assert.equal(truth.semanticScore('完全没预热过的句子甲', '完全没预热过的句子乙'), null);
    // local-hash（没配真模型）同步兜底给分
    app.get('memory').embedder = { enabled: true, provider: 'local-hash', dim: 256, options: { dim: 256 } };
    const s = truth.semanticScore('暗号', '口令');
    assert.ok(s && s.provider === 'local-hash' && s.score > 0.3);
  } finally {
    cleanup();
  }
});

test('truth-semantic：runAsync 把本轮候选的真向量全部 await 完（超过 24 条分批也不回退字面）', async () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const truth = app.get('recall').truth;
    const embedded = [];
    memory.embedder = fakeOllama(embedded);

    // 30 条候选（超过 TRUTH_WARM_BATCH=24）：第 0 条是目标，其余是无关条目
    const rows = [{ id: 'mem_target', text: '书柜是用橡木做的。', updatedAt: Date.now() }];
    for (let i = 0; i < 29; i += 1) rows.push({ id: `mem_${i}`, text: `完全无关的条目第${i}号`, updatedAt: Date.now() });
    memory.search = () => rows;

    const res = await truth.runAsync({ ownerId: 'local', query: '上次说的家具是什么木头' });
    assert.ok(res);
    assert.equal(res.record.status, 'hit');
    assert.ok(res.record.items[0].semantic > 0.9, `semantic=${res.record.items[0].semantic}`);
    // 目标条目与全部候选的向量都被算过（不是只算了前 24 条）
    assert.equal(embedded.filter((t) => t.startsWith('完全无关的条目')).length, 29);
    assert.ok(embedded.includes('书柜是用橡木做的。'));
    assert.equal(truth.vecQueue.size, 0);
    assert.equal(truth._warmBlocked, null);
  } finally {
    cleanup();
  }
});

test('truth-semantic：新记忆写入 / 改写时提前预热 embedding，不等查询才现算', async () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const truth = app.get('recall').truth;
    const embedded = [];
    memory.embedder = fakeOllama(embedded);

    memory.remember({ ownerId: 'local', topic: '家具', text: '书柜是用橡木做的。' });
    await truth.awaitWarming();
    assert.ok(embedded.includes('书柜是用橡木做的。'), 'remember 后应立刻预热向量');
    assert.ok(truth.vecCache.size >= 1);

    const before = embedded.length;
    memory.rewriteTopic({ owner: 'local', topic: '家具', content: '床头柜是用胡桃木做的。' });
    await truth.awaitWarming();
    assert.ok(embedded.slice(before).includes('床头柜是用胡桃木做的。'), '改写后的文本也要预热');
    assert.ok(embedded.length > before);

    // supersede 走 remember → 同样预热
    const old = memory.list('local', { topic: '家具' })[0];
    memory.supersede(old.id, { text: '衣柜是用樱桃木做的。' });
    await truth.awaitWarming();
    assert.ok(embedded.includes('衣柜是用樱桃木做的。'));
  } finally {
    cleanup();
  }
});

test('truth-semantic：查询一到就预热并走 runAsync；render 直接用 await 完的真向量结果', async () => {
  const { app, cleanup } = makeApp(quiet());
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const truth = injector.truth;
    const embedded = [];
    memory.embedder = fakeOllama(embedded);
    memory.remember({ ownerId: 'local', topic: '家具', text: '书柜是用橡木做的。' });
    await truth.awaitWarming();

    const sid = 'session-truth-semantic-async';
    const s = makeSession(sid);
    injector.seen.add(sid);
    injector.onInboxClaimed({ agent: { session: s }, message: userMsg('上次说的家具是什么木头'), turn: 1 });
    // 真 embedding 配置时：消息刚到就起 runAsync（不是等 render 同步回退）
    const pending = injector.truthPending.get(sid);
    assert.ok(pending && pending.promise, 'onInboxClaimed 应启动异步 runAsync');
    await pending.promise;
    assert.ok(embedded.some((t) => String(t).includes('家具')), '查询文本应被预热');

    const cached = injector.truthBySid.get(sid);
    assert.ok(cached && cached.prepared === true);
    assert.equal(cached.record.status, 'hit');
    const text = injector.render({ session: s });
    assert.match(text, /书柜|橡木|记忆/);
    assert.doesNotMatch(text, /没有找到相关记录/);
  } finally {
    cleanup();
  }
});

test('truth-semantic：宿主 system-prompt/assemble 瀑布钩子（adapter.onPromptAssemble）', async () => {
  let reg = null;
  const fakeCtx = {
    get: () => undefined,
    on: (evt, fn, opts) => {
      reg = { evt, fn, opts };
      return () => {};
    },
  };
  const host = createHostAdapter(fakeCtx);
  assert.equal(typeof host.onPromptAssemble, 'function');
  const off = host.onPromptAssemble(async (assembly, context, next) => next());
  assert.equal(typeof off, 'function');
  assert.equal(reg.evt, 'system-prompt/assemble');
  assert.deepEqual(reg.opts, { prepend: true });
  // 宿主没有 ctx.on 时返回 noop，不抛
  const bare = createHostAdapter({ get: () => undefined });
  assert.equal(typeof bare.onPromptAssemble(() => {}), 'function');
});
