import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './_helper.mjs';
import { createEmbedder } from '../src/services/embeddings.js';
import { settingsFields } from '../src/config-manifest.js';
import { handleApi } from '../src/ui/settings-server.js';

function quiet(extra = {}) {
  return {
    ...extra,
    recall: { firstTurnReadback: false, timeLine: false, readbackToday: false, readbackDiary: false, readbackHotTopics: false, ...(extra.recall || {}) },
  };
}

/** 假 ollama：按文本关键词给向量（含「木」→ [1,0,0]，含「酒店」→ [0,1,0]，其它 → [0,0,1]）。 */
function fakeOllamaFetch(calls) {
  return async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : {};
    const texts = Array.isArray(body.input) ? body.input : [body.input ?? ''];
    calls.push({ url: String(url), texts });
    const vec = (t) => (String(t).includes('木') ? [1, 0, 0] : String(t).includes('酒店') ? [0, 1, 0] : [0, 0, 1]);
    return { ok: true, status: 200, json: async () => ({ embeddings: texts.map(vec) }) };
  };
}

test('embeddings 总开关：关掉后不调用 embedding 服务、语义分不启用、检索和真实化照常走字面；保存即生效', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = fakeOllamaFetch(calls);
  const { app, cleanup } = makeApp(quiet({ embeddings: { provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'bge-small-zh-v1.5', dim: 3 } }));
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const truth = injector.truth;
    assert.equal(memory.embedder.enabled, false, '默认关（embeddings.enabled=false）');
    // 打开总开关：走保存路径，同一个 app 即时生效
    app.updateSettings({ 'embeddings.enabled': true });
    assert.equal(memory.embedder.enabled, true);
    assert.equal(memory.embedder.provider, 'ollama');
    assert.equal(truth.realEmbeddingActive(), true, '总开关开着 + ollama = 真语义启用');

    memory.remember({ ownerId: 'local', topic: '家具', text: '书柜是用橡木做的。' });
    memory.remember({ ownerId: 'local', topic: '周报', text: '每周五晚上要整理项目周报，条目顺序固定。' });
    calls.length = 0; // 写入预热用的调用不算

    // 关总开关：保存即生效（同一个 app，不重启）
    app.updateSettings({ 'embeddings.enabled': false });
    assert.equal(memory.embedder.enabled, false);
    assert.equal(memory.embedder.provider, 'none');
    assert.equal(truth.realEmbeddingActive(), false, '关掉后语义分不启用');
    assert.equal(truth.embedder(), null);
    assert.equal(truth.warmTexts(['随便一段话']), false, '关掉后预热是空操作');
    const off = await truth.runAsync({ ownerId: 'local', query: '还记得大家一起整理项目周报的事' });
    assert.ok(off);
    assert.notEqual(off.record.status, 'hit', '关掉后不靠语义升格（字面弱 → 非 hit）');
    const hits = await memory.searchAsync('local', '项目周报');
    assert.ok(hits.length >= 1, '关掉后记忆检索照常走关键词');
    assert.equal(calls.length, 0, '总开关关着时一个 embedding 请求都不发');

    // 再打开：恢复真语义（不重启）
    globalThis.fetch = fakeOllamaFetch(calls);
    app.updateSettings({ 'embeddings.enabled': true });
    assert.equal(memory.embedder.enabled, true);
    assert.equal(memory.embedder.provider, 'ollama');
    assert.equal(truth.realEmbeddingActive(), true);
    const on = await truth.runAsync({ ownerId: 'local', query: '上次说的家具是什么木头' });
    assert.ok(on.record.status === 'hit', '重新打开后真向量照常把同义改写补成命中');
  } finally {
    globalThis.fetch = origFetch;
    cleanup();
  }
});

test('embeddings 兜底：总开关开着但没选来源 = local-hash（不联网）；总开关关着 = none', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const fallback = createEmbedder({ enabled: true, provider: 'none', dim: 64 }, { fetchImpl: fakeFetch });
  assert.equal(fallback.enabled, true);
  assert.equal(fallback.provider, 'local-hash');
  const res = await fallback.embed(['本地词面哈希']);
  assert.equal(res.ok, true);
  assert.equal(res.vectors[0].length, 64);
  assert.equal(calls.length, 0, 'local-hash 兜底不联网');

  const off = createEmbedder({ enabled: false, provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }, { fetchImpl: fakeFetch });
  assert.equal(off.enabled, false);
  assert.equal(off.provider, 'none');
  const denied = await off.embed(['x']);
  assert.equal(denied.ok, false);
  assert.equal(calls.length, 0, '总开关关着连本地哈希都不调，更不联网');
});

test('设置清单 + 检测接口：两套设置页都看得见向量开关/来源（中文选项）/地址/模型名，并带说明', async () => {
  const panel = settingsFields('panel');
  const page = settingsFields('page');
  for (const [fields, kind] of [[panel, 'panel'], [page, 'page']]) {
    const byKey = new Map(fields.map((f) => [f.key, f]));
    const sw = byKey.get('embeddings.enabled');
    const provider = byKey.get('embeddings.provider');
    assert.ok(sw && provider && byKey.get('embeddings.endpoint') && byKey.get('embeddings.model'), `${kind} 应带向量开关/来源/地址/模型名`);
    assert.match(sw.label, /真语义/);
    assert.match(sw.hint, /关闭|不调用/);
    assert.doesNotMatch(sw.label + sw.hint, /游戏|玩的时候/, '文案保持中性，不提游戏');
    const labels = provider.choices.map((c) => `${c.value}:${c.label}`).join('|');
    assert.match(labels, /local-hash/);
    assert.match(labels, /ollama/);
    assert.match(labels, /openai/);
    assert.match(provider.hint, /local-hash/);
    assert.ok(page.some((f) => f.key === 'embeddings.dim'), '维度在独立页可见');
  }

  const { app, cleanup } = makeApp(quiet());
  try {
    // 总开关关着：检测接口直接报错，不发请求
    await assert.rejects(
      handleApi({ app, method: 'POST', url: new URL('http://x/api/embeddings/test'), body: {} }),
      /向量检索没开/,
    );
    const memory = app.get('memory');
    const calls = [];
    memory.setEmbedder({
      enabled: true,
      provider: 'ollama',
      model: 'bge-small-zh-v1.5',
      dim: 4,
      options: { dim: 4 },
      async embed(texts) {
        calls.push(texts);
        return { ok: true, vectors: texts.map(() => [0, 0, 0, 1]) };
      },
    });
    const r = await handleApi({ app, method: 'POST', url: new URL('http://x/api/embeddings/test'), body: {} });
    assert.equal(r.provider, 'ollama');
    assert.equal(r.model, 'bge-small-zh-v1.5');
    assert.equal(r.dim, 4);
    assert.ok(Number.isFinite(r.ms) && r.ms >= 0);
    assert.equal(calls.length, 1);
  } finally {
    cleanup();
  }
});
