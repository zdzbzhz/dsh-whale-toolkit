import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApp, makeSession, addTurn } from './_helper.mjs';
import { handleApi } from '../src/ui/settings-server.js';
import { sessionSwitchState, setSessionSwitch } from '../src/services/memory-switch.js';
import { createEmbedder, hashEmbed, cosine } from '../src/services/embeddings.js';
import { AutoMemoryService } from '../src/services/auto-memory.js';

test('逐会话总开关：默认值/单会话覆盖/关掉后工具拒绝、召回为空', async () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    const session = app.get('session');
    const s1 = makeSession('session-switch');
    addTurn(session, s1, 1, 1, '请记住一个记忆开关测试的句子：喜欢安静。', '好的。');
    memory.remember({ ownerId: 'local', topic: '偏好', text: '记忆开关测试条目' });

    // API：读列表 + 切会话
    const list = await handleApi({ app, method: 'GET', url: new URL('http://x/api/memory/sessions?ownerId=local'), body: {} });
    assert.ok(list.sessions.some((s) => s.id === 'session-switch' && s.memoryOn === true));
    const toggled = await handleApi({ app, method: 'POST', url: new URL('http://x/api/memory/session-switch'), body: { sessionId: 'session-switch', enabled: false } });
    assert.equal(toggled.memoryOn, false);
    assert.equal(sessionSwitchState(app.config, 'session-switch'), false);
    assert.equal(sessionSwitchState(app.config, 'other-session'), true);
    assert.equal(sessionSwitchState(app.config, 'session-switch'), false);
    // 关掉后：召回 render 为空；记忆工具拒绝
    const injector = app.get('recall');
    injector.onInboxClaimed({ agent: { session: s1 }, message: { content: [{ type: 'text', text: '记忆开关测试条目 偏好 安静' }], source: { kind: 'user' } }, turn: 2 });
    assert.equal(injector.render({ session: s1 }), '');
    const moduleCtx = {
      ownerConfig: { ownerId: 'local', ownerMap: {} },
      appConfig: { persona: {}, llm: {} },
      getService: (name) => (name === 'memory' ? memory : name === 'session' ? session : app.get(name)),
    };
    const { createToolDefinitions } = await import('../src/tools/definitions.js');
    const defs = Object.fromEntries(createToolDefinitions(moduleCtx).map((d) => [d.name, d]));
    await assert.rejects(() => defs.guizhou_memory_read.execute({ topic: '偏好' }, { agent: { session: s1 } }), /总开关/);

    // 再打开 → 工具可用
    await handleApi({ app, method: 'POST', url: new URL('http://x/api/memory/session-switch'), body: { sessionId: 'session-switch', enabled: true } });
    const read = await defs.guizhou_memory_read.execute({ topic: '偏好' }, { agent: { session: s1 } });
    assert.match(read.result, /记忆开关测试条目/);

    // defaultOn=false：未单独设置的会话默认关；显式 true 才开
    app.updateSettings({ 'memory.sessionSwitch': { defaultOn: false, sessions: { 'session-explicit-on': true } } });
    assert.equal(sessionSwitchState(app.config, 'unknown'), false);
    assert.equal(sessionSwitchState(app.config, 'session-explicit-on'), true);
    assert.equal(sessionSwitchState(app.config, 'session-switch'), false, '没单独设置的会话跟随 defaultOn=false');
    // 静态函数
    const sw = setSessionSwitch({ defaultOn: true, sessions: {} }, 's9', false);
    assert.equal(sw.sessions.s9, false);
  } finally {
    cleanup();
  }
});

test('indexMode=recall：隐藏完整索引，改为按关键词召回主题摘要（动态块）', async () => {
  const { app, cleanup } = makeApp({ memory: { indexMode: 'recall', topicRecallMax: 3, topicRecallChars: 800 } });
  try {
    const memory = app.get('memory');
    const session = app.get('session');
    const injector = app.get('recall');
    memory.remember({ ownerId: 'local', topic: '咖啡', text: '喜欢手冲咖啡，尤其是埃塞俄比亚的豆子。' });
    memory.remember({ ownerId: 'local', topic: '旅行', text: '计划去北海道看雪。' });
    const hidden = memory.renderIndex('local', 1200);
    assert.match(hidden, /按需召回/);
    assert.doesNotMatch(hidden, /- 咖啡/);

    const s = makeSession('session-recallmode');
    session.ingest(s, { seq: 1, type: 'user/message', time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '手冲咖啡 埃塞俄比亚 豆子 喜欢什么' }], source: { kind: 'user' } } });
    injector.onInboxClaimed({ agent: { session: s }, message: { content: [{ type: 'text', text: '手冲咖啡 埃塞俄比亚 豆子 喜欢什么' }], source: { kind: 'user' } }, turn: 1 });
    const text = injector.render({ session: s });
    assert.match(text, /可能相关的记忆/);
    assert.match(text, /咖啡/);
    const u = memory.usageOf('local').topics.find((t) => t.topic === '咖啡');
    assert.ok(u && u.injects >= 1, '按需召回注入会计入热度 injects');
  } finally {
    cleanup();
  }
});

test('旧档案：扫描候选（不写库）→ 只勾选部分 → direct 入库；llm 模式走提炼', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-archive-'));
  try {
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.md'), '# 档案A\n\n## 供应商\n\n张三的牛肉每周二送货，联系电话 12345678。\n\n## 价格\n\n牛肉 38 元一斤，周三报价。\n');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), '第一段：周五要整理台账，交给会计。\n\n第二段：仓库钥匙在门卫处。\n');
    const { app, cleanup } = makeApp({ memory: { maxItemChars: 2000 } });
    try {
      const archive = app.get('archive');
      assert.ok(archive);
      const scan = archive.scan({ dir });
      assert.equal(scan.files, 2);
      assert.ok(scan.candidates.length >= 3, `cands=${scan.candidates.length}`);
      assert.equal(app.get('memory').stats().active, 0, 'scan 不写库');
      const c0 = scan.candidates[0];
      const direct = await archive.apply({ owner: 'local', dir, selected: [c0.cid], topic: '档案', mode: 'direct' });
      assert.equal(direct.selected, 1);
      assert.equal(direct.applied, 1);
      assert.equal(app.get('memory').stats().active, 1);
      // 再扫一次 cid 稳定
      const scan2 = archive.scan({ dir });
      assert.equal(scan2.candidates[0].cid, c0.cid);

      // LLM 模式：用假模型返回一条候选
      const memory = app.get('memory');
      memory.setLlm(async () => ({ ok: true, text: '[{"text":"从档案里提炼：牛肉周二送货","topic":"档案","key":"牛肉送货","importance":2}]' }));
      const other = scan2.candidates.find((c) => c.cid !== c0.cid);
      const llmRes = await archive.apply({ owner: 'local', dir, selected: [other.cid], topic: '档案', mode: 'llm' });
      assert.equal(llmRes.selected, 1);
      assert.equal(llmRes.results[0].mode, 'llm');
      assert.ok(memory.list('local', { limit: 50 }).some((x) => x.text.includes('牛肉周二送货')));
    } finally {
      cleanup();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workspaceRegistry 自动列表（宿主注册表 + 退回会话表）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-ws-'));
  try {
    // 动态 import，避免 helper 只导出 makeApp
    return import('../src/app.js').then(({ createApp }) => {
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {} },
        get(name) {
          if (name === 'workspaceRegistry') return { list: () => [{ path: 'C:/w1', title: '工作区一' }, { path: 'C:/w2', title: '' }] };
          return undefined;
        },
        on() {
          return () => {};
        },
      };
      const app1 = createApp({ ctx: fakeCtx, config: { dataDir: dir + '/a', settingsUi: { enabled: false } } });
      app1.init();
      const ws = app1.workspaces();
      assert.deepEqual(ws.map((w) => [w.path, w.title, w.source]), [
        ['C:/w1', '工作区一', 'registry'],
        ['C:/w2', '', 'registry'],
      ]);
      app1.dispose();

      const app2 = createApp({ ctx: null, config: { dataDir: dir + '/b', settingsUi: { enabled: false } } });
      app2.init();
      const session = app2.get('session');
      session.ingest(makeSession('session-ws', { cwd: 'C:/workA' }), { seq: 1, type: 'session/title', time: Date.now(), data: { title: 'x' } });
      const ws2 = app2.workspaces();
      assert.ok(ws2.some((w) => w.path === 'C:/workA' && w.source === 'sessions'));
      app2.dispose();
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模型判断是否该记（可关）：judgeTurn / AutoMemoryService', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-judge-'));
  try {
    const { createApp } = await import('../src/app.js');
    const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false }, autoMemory: { enabled: false } } });
    app.init();
    try {
      const memory = app.get('memory');
      const session = app.get('session');
      const s = makeSession('session-judge');
      addTurn(session, s, 1, 1, '今天吃了牛肉面，味道还行。', '听起来不错。');
      let mode = 'yes';
      const llm = async () => ({
        ok: true,
        text:
          mode === 'yes'
            ? '{"shouldRemember": true, "items": [{"text": "老板周三要去贵阳出差，需要带伞", "topic": "出差", "key": "出差", "importance": 2}]}'
            : '{"shouldRemember": false, "items": []}',
      });
      const yes = await memory.judgeTurn({ owner: 'local', userText: '我要去贵阳出差', assistantText: '好的', llm });
      assert.equal(yes.ok, true);
      assert.equal(yes.shouldRemember, true);
      assert.equal(yes.candidates.length, 1);
      mode = 'no';
      const no = await memory.judgeTurn({ owner: 'local', userText: '在吗', assistantText: '在', llm });
      assert.equal(no.shouldRemember, false);
      assert.equal(no.candidates.length, 0);

      // 自动记忆：规则候选 + 模型判断（useLlm 可关）
      const auto = new AutoMemoryService({ session, memory, config: { enabled: true, dailyQuota: 5, useLlm: true, maxPerTurn: 3, minChars: 4 }, llm: async () => ({ ok: true, text: '{"shouldRemember": true, "items": [{"text": "模型判断记下：周五交台账", "topic": "约定", "key": "周五台账"}]}' }) });
      const out = await auto.onTurnEnd({ sessionId: 'session-judge', ownerId: 'local', turn: 1 });
      assert.ok(out.added >= 1);
      assert.ok(memory.list('local', { limit: 50 }).some((x) => x.text.includes('周五交台账')));

      // useLlm=false：模型不参与，只剩规则（这句话没有规则命中 → 不记）
      const autoOff = new AutoMemoryService({ session, memory, config: { enabled: true, dailyQuota: 5, useLlm: false, maxPerTurn: 3, minChars: 4 }, llm: null });
      const s2 = makeSession('session-judge2');
      addTurn(session, s2, 1, 1, '今天吃了牛肉面，味道还行。', '听起来不错。');
      const out2 = await autoOff.onTurnEnd({ sessionId: 'session-judge2', ownerId: 'local', turn: 1 });
      assert.equal(out2.added, 0);
    } finally {
      app.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('向量 provider：hash/ollama/openai 可插拔；embedItems → searchAsync 向量融合', async () => {
  // hash：确定性、自身余弦为 1
  const v1 = hashEmbed('喜欢喝乌龙茶', 128);
  const v2 = hashEmbed('喜欢喝乌龙茶', 128);
  assert.equal(v1.length, 128);
  assert.ok(Math.abs(cosine(v1, v2) - 1) < 1e-6);
  assert.ok(cosine(v1, hashEmbed('明天去爬山', 128)) < 0.9);

  // 远程 provider 用注入 fetch
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (String(url).endsWith('/api/embed')) return { ok: true, status: 200, json: async () => ({ embeddings: [[0.1, 0.2, 0.3], [0.3, 0.2, 0.1]] }) };
    if (String(url).endsWith('/embeddings')) return { ok: true, status: 200, json: async () => ({ data: [{ index: 1, embedding: [0, 1, 0] }, { index: 0, embedding: [1, 0, 0] }] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const ollama = createEmbedder({ enabled: true, provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'nomic-embed-text' }, { fetchImpl: fakeFetch });
  const o = await ollama.embed(['甲', '乙']);
  assert.equal(o.ok, true);
  assert.equal(o.vectors.length, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/embed');
  const openai = createEmbedder({ enabled: true, provider: 'openai', endpoint: 'http://127.0.0.1:8080/v1', model: 'm', apiKey: 'k' }, { fetchImpl: fakeFetch });
  const p = await openai.embed(['甲', '乙']);
  assert.equal(p.ok, true);
  assert.deepEqual(p.vectors[0], [1, 0, 0], '按 index 排序');
  const bad = createEmbedder({ enabled: true, provider: 'ollama', endpoint: 'http://x' }, { fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
  const fail = await bad.embed(['甲']);
  assert.equal(fail.ok, false);

  // 接入记忆：自定义 embedder（query 与 alpha 相近、与 beta 远）
  const { app, cleanup } = makeApp({ embeddings: { enabled: false } });
  try {
    const memory = app.get('memory');
    memory.setEmbedder({
      enabled: true,
      provider: 'fake',
      options: { vectorWeight: 1, minScore: 0.5, batchSize: 16 },
      embed: async (texts) => ({
        ok: true,
        vectors: texts.map((t) => (t.includes('语义查询') ? [1, 0] : t.includes('alpha') ? [0.95, 0.05] : [0, 1])),
      }),
    });
    memory.remember({ ownerId: 'local', topic: '甲', text: 'alpha 条目' });
    memory.remember({ ownerId: 'local', topic: '乙', text: 'beta 条目' });
    const emb = await memory.embedItems({ owner: 'local', limit: 10 });
    assert.equal(emb.ok, true);
    assert.equal(emb.embedded, 2);
    const hits = await memory.searchAsync('local', '语义查询', { limit: 5 });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].text, 'alpha 条目', '纯向量命中 alpha');
    assert.equal(hits[0].via, 'vector');
    assert.ok(hits[0].cosine > 0.9);
    // 未启用 vector 时 searchAsync 退回关键词
    memory.setEmbedder(createEmbedder({ enabled: false }));
    const s2 = await memory.searchAsync('local', 'alpha');
    assert.ok(s2.length >= 1);
  } finally {
    cleanup();
  }
});
