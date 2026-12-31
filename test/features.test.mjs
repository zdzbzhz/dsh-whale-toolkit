import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { handleApi } from '../src/ui/settings-server.js';
import { registerDshRoutes } from '../src/ui/dsh-routes.js';

function makeRes() {
  const chunks = [];
  return {
    status: 0,
    headers: null,
    chunks,
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk) chunks.push(String(chunk)); },
    on() {},
    once() {},
  };
}
function makeReq(url = '/', method = 'GET', headers = {}) {
  return { url, method, headers, on() {}, once() {} };
}

/** 最小假 DSH ctx（同 host.test）：systemPrompt 的 section/context + tools.register。 */
function fakeCtx() {
  const listeners = new Map();
  const sections = new Map();
  const contexts = new Map();
  const tools = new Map();
  const disposers = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'systemPrompt') {
        return {
          section(d) {
            sections.set(d.name, d);
            return () => sections.delete(d.name);
          },
          context(d) {
            contexts.set(d.name, d);
            return () => contexts.delete(d.name);
          },
        };
      }
      if (name === 'tools') {
        return {
          register(def) {
            tools.set(def.name, def);
            return () => tools.delete(def.name);
          },
        };
      }
      return undefined;
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {
        const arr = listeners.get(name) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      };
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
  };
  return {
    ctx,
    sections,
    contexts,
    tools,
    dispose() {
      for (const d of disposers.splice(0).reverse()) d();
    },
  };
}

function makeCtxApp(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-features-'));
  const fake = fakeCtx();
  const app = createApp({
    ctx: fake.ctx,
    config: {
      dataDir: dir,
      settingsUi: { enabled: false },
      recall: { readbackToday: false, readbackDiary: false, readbackHotTopics: false, timeLine: false },
      ...extra,
    },
  });
  app.init();
  return {
    app,
    fake,
    dir,
    cleanup() {
      try {
        fake.dispose();
      } catch {
        /* ignore */
      }
      try {
        app.dispose();
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

const namesOf = (fake, prefix) => [...fake.tools.keys()].filter((n) => n.startsWith(prefix));

async function featuresOf(app) {
  const data = await handleApi({ app, method: 'GET', url: new URL('http://x/api/features'), body: {} });
  return Object.fromEntries(data.features.map((f) => [f.id, f]));
}

test('功能开关：默认 40 工具 + 注入齐全；/api/features 返回中文功能清单（含依赖提示）', async () => {
  const { app, fake, cleanup } = makeCtxApp();
  try {
    assert.equal(fake.tools.size, 40);
    assert.ok(fake.sections.has('guizhou:persona'));
    assert.ok(fake.sections.has('guizhou:memory-core'));
    assert.ok(fake.contexts.has('guizhou:memory-index'));
    assert.ok(fake.contexts.has('guizhou:recall'));

    const byId = await featuresOf(app);
    for (const id of ['persona', 'memory', 'recall', 'mood', 'orchestration', 'parallel', 'writing', 'pet']) {
      assert.ok(byId[id], `feature ${id} listed`);
      assert.equal(byId[id].enabled, true, `feature ${id} enabled by default`);
      assert.ok(byId[id].name && byId[id].desc.length > 8, `${id} has Chinese name + description`);
    }
    assert.equal(byId.persona.name, '人格核心');
    assert.equal(byId.pet.name, '桌宠');
    assert.equal(byId.pet.installed, true);
    assert.equal(byId.pet.state, 'started');
    assert.equal('soon' in byId.pet, false, '桌宠不再是 soon 占位，走真实功能开关');
    assert.equal(byId.pet.enabled, true, '功能页签有桌宠真开关，默认开');
  } finally {
    cleanup();
  }
});

test('功能开关：关掉写作 → 9 个 whale_write_* 消失、其他工具还在；打开恢复 40', async () => {
  const { app, fake, cleanup } = makeCtxApp();
  try {
    assert.equal(namesOf(fake, 'whale_write_').length, 9);
    app.setModuleEnabled('writing', false);
    assert.equal(namesOf(fake, 'whale_write_').length, 0);
    assert.equal(fake.tools.size, 31);
    assert.ok(fake.tools.has('guizhou_memory_write'));
    assert.ok(fake.tools.has('guizhou_orch_create'));
    assert.equal(app.get('writing'), null);
    const byId = await featuresOf(app);
    assert.equal(byId.writing.enabled, false);

    app.setModuleEnabled('writing', true);
    assert.equal(namesOf(fake, 'whale_write_').length, 9);
    assert.equal(fake.tools.size, 40);
    assert.ok(app.get('writing'));
  } finally {
    cleanup();
  }
});

test('功能开关：关掉分层记忆 → 记忆工具/记忆注入消失；情绪级联停用；回忆给提示；重开自动恢复', async () => {
  const { app, fake, cleanup } = makeCtxApp();
  try {
    app.setModuleEnabled('memory', false);
    assert.equal(app.get('memory'), null);
    assert.equal(fake.sections.has('guizhou:memory-core'), false);
    assert.equal(fake.contexts.has('guizhou:memory-index'), false);
    assert.equal(namesOf(fake, 'guizhou_memory_').length, 0);
    assert.equal(namesOf(fake, 'guizhou_core_').length, 0);
    assert.equal(fake.tools.has('guizhou_now_set'), false);

    // 情绪依赖分层记忆 → 级联停用，工具一起消失
    assert.equal(app.get('mood'), null);
    assert.equal(fake.tools.has('guizhou_mood'), false);
    // 跨会话回忆（不硬依赖 memory）仍可用，且给出提示；记忆引用被摘掉，读回不出记忆块
    assert.ok(fake.contexts.has('guizhou:recall'));
    assert.equal(app.get('recall').memory, null);

    const byId = await featuresOf(app);
    assert.equal(byId.memory.enabled, false);
    assert.equal(byId.mood.enabled, false);
    assert.equal(byId.mood.blockedBy[0].id, 'memory');
    assert.match(byId.mood.hints.join(''), /分层记忆/);
    assert.equal(byId.recall.enabled, true);
    assert.match(byId.recall.hints.join(''), /依赖分层记忆/);

    // 依赖关着时不能直接打开情绪，中文报错说清缺哪个依赖
    assert.throws(() => app.setModuleEnabled('mood', true), /分层记忆/);

    app.setModuleEnabled('memory', true);
    assert.ok(app.get('memory'));
    assert.ok(app.get('mood'), '依赖回来后情绪自动恢复');
    assert.equal(fake.tools.has('guizhou_mood'), true);
    assert.ok(fake.sections.has('guizhou:memory-core'));
    assert.ok(fake.contexts.has('guizhou:memory-index'));
    assert.equal(namesOf(fake, 'guizhou_memory_').length > 0, true);
    assert.equal(app.get('recall').memory, app.get('memory'), '记忆回来后回忆重新拿到记忆服务');
  } finally {
    cleanup();
  }
});

test('功能开关：关掉跨会话回忆 → 跨会话工具与回忆注入消失', async () => {
  const { app, fake, cleanup } = makeCtxApp();
  try {
    app.setModuleEnabled('recall', false);
    assert.equal(fake.tools.has('guizhou_cross_session_search'), false);
    assert.equal(fake.tools.has('guizhou_traces'), false);
    assert.equal(fake.contexts.has('guizhou:recall'), false);
    assert.equal(fake.tools.size, 38);
    assert.ok(fake.tools.has('guizhou_memory_search'), '记忆工具不受影响');
    assert.ok(fake.tools.has('guizhou_time'), '基础工具不受影响');

    app.setModuleEnabled('recall', true);
    assert.equal(fake.tools.has('guizhou_cross_session_search'), true);
    assert.equal(fake.contexts.has('guizhou:recall'), true);
  } finally {
    cleanup();
  }
});

test('功能开关：关掉人格核心 / 情绪 / 编排增强 → 各自的注入与工具消失', async () => {
  const { app, fake, cleanup } = makeCtxApp();
  try {
    app.setModuleEnabled('persona', false);
    assert.equal(fake.sections.has('guizhou:persona'), false);
    assert.equal(fake.tools.has('guizhou_persona_read'), false);
    assert.equal(fake.tools.has('guizhou_persona_list'), false);
    assert.equal(fake.tools.has('guizhou_persona_select'), false);
    assert.equal(fake.tools.has('guizhou_soul_update'), false);
    app.setModuleEnabled('persona', true);
    assert.ok(fake.sections.has('guizhou:persona'));
    assert.ok(fake.tools.has('guizhou_persona_read'));

    app.setModuleEnabled('mood', false);
    assert.equal(app.get('mood'), null);
    assert.equal(fake.tools.has('guizhou_mood'), false);
    app.setModuleEnabled('mood', true);
    assert.ok(app.get('mood'));
    assert.ok(fake.tools.has('guizhou_mood'));

    app.setModuleEnabled('orchestration', false);
    assert.equal(namesOf(fake, 'guizhou_orch_').length, 0);
    assert.equal(fake.tools.size, 33);
    app.setModuleEnabled('orchestration', true);
    assert.equal(namesOf(fake, 'guizhou_orch_').length, 7);
    assert.equal(fake.tools.size, 40);
  } finally {
    cleanup();
  }
});

test('功能开关：关掉并行会话窗口 → /api/parallel/tasks 不可用并说明原因；打开恢复可用', async () => {
  const { app, cleanup } = makeCtxApp();
  try {
    app.setModuleEnabled('parallel', false);
    const off = await handleApi({ app, method: 'GET', url: new URL('http://x/api/parallel/tasks'), body: {} });
    assert.equal(off.available, false);
    assert.match(off.reason, /并行会话/);
    const byId = await featuresOf(app);
    assert.equal(byId.parallel.enabled, false);

    app.setModuleEnabled('parallel', true);
    const on = await handleApi({ app, method: 'GET', url: new URL('http://x/api/parallel/tasks'), body: {} });
    assert.equal(on.available, true);
  } finally {
    cleanup();
  }
});

test('功能开关：/api/modules/toggle 写进 config.json，重启后仍然生效（工具也不注册）', async () => {
  let second = null;
  const { app, fake, dir, cleanup } = makeCtxApp();
  try {
    const res = await handleApi({
      app,
      method: 'POST',
      url: new URL('http://x/api/modules/toggle'),
      body: { id: 'writing', enabled: false },
    });
    assert.equal(res.enabled, false);
    assert.equal(namesOf(fake, 'whale_write_').length, 0);

    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.modules.writing.enabled, false);

    // 依赖关着时通过 API 打开依赖模块：返回中文错误
    app.setModuleEnabled('memory', false);
    await assert.rejects(
      () =>
        handleApi({
          app,
          method: 'POST',
          url: new URL('http://x/api/modules/toggle'),
          body: { id: 'mood', enabled: true },
        }),
      /分层记忆/,
    );

    app.dispose();
    const fake2 = fakeCtx();
    second = createApp({ ctx: fake2.ctx, config: { dataDir: dir, settingsUi: { enabled: false } } });
    second.init();
    assert.equal(second.get('writing'), null);
    assert.equal(namesOf(fake2, 'whale_write_').length, 0);
    assert.equal(namesOf(fake2, 'guizhou_memory_').length, 0);
    assert.equal(fake2.tools.has('guizhou_mood'), false);
    assert.equal(second.get('memory'), null);
    const byId = await featuresOf(second);
    assert.equal(byId.writing.enabled, false);
    assert.equal(byId.memory.enabled, false);
  } finally {
    try {
      second?.dispose();
    } catch {
      /* ignore */
    }
    cleanup();
  }
});

test('功能开关：桌宠是真开关——关掉后 pet 模块/SSE/桌面窗口入口撤下、features 同步、写 config.json、重启保持；打开恢复', async () => {
  let second = null;
  let stop = null;
  const { app, dir, cleanup } = makeCtxApp();
  try {
    assert.ok(app.get('pet'), '默认桌宠模块已启动');
    let byId = await featuresOf(app);
    assert.equal(byId.pet.enabled, true);
    assert.equal(byId.pet.state, 'started');
    assert.equal('soon' in byId.pet, false, '不再有 soon 占位字段');

    const res = await handleApi({
      app,
      method: 'POST',
      url: new URL('http://x/api/modules/toggle'),
      body: { id: 'pet', enabled: false },
    });
    assert.equal(res.enabled, false);
    assert.equal(res.state, 'disabled');
    assert.equal(app.get('pet'), null);
    byId = await featuresOf(app);
    assert.equal(byId.pet.enabled, false);
    assert.equal(byId.pet.installed, true);
    assert.equal(byId.pet.state, 'disabled');

    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.modules.pet.enabled, false);

    // 宿主路由：SSE 直接 503、agents 空
    let handler = null;
    const routeCtx = {
      inject(names, cb) {
        cb({ effect(fn) { fn(); }, webServer: { register(route) { handler = route.handler; return () => {}; } } });
      },
    };
    stop = registerDshRoutes(routeCtx, app, null);
    const r = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/stream?follow=s1'), r);
    assert.equal(r.status, 503);
    assert.match(r.chunks.join(''), /桌宠模块未启用/);
    const a = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/agents'), a);
    assert.deepEqual(JSON.parse(a.chunks.join('')).agents, []);
    stop();
    stop = null;

    // 独立桌面窗口入口也拒绝打开
    await assert.rejects(
      () => handleApi({ app, method: 'POST', url: new URL('http://x/api/pet/desktop/open'), body: {} }),
      /桌宠模块未启用/,
    );

    // 重启：保持关闭，工具仍然 40（桌宠本来没有模型工具）
    app.dispose();
    const fake2 = fakeCtx();
    second = createApp({ ctx: fake2.ctx, config: { dataDir: dir, settingsUi: { enabled: false } } });
    second.init();
    assert.equal(second.get('pet'), null);
    assert.equal(fake2.tools.size, 40);
    const byId2 = await featuresOf(second);
    assert.equal(byId2.pet.enabled, false);
    assert.equal(byId2.pet.state, 'installed');

    // 重开：模块回来、features 同步
    const on = await handleApi({
      app: second,
      method: 'POST',
      url: new URL('http://x/api/modules/toggle'),
      body: { id: 'pet', enabled: true },
    });
    assert.equal(on.enabled, true);
    assert.equal(on.state, 'started');
    assert.ok(second.get('pet'));
    const byId3 = await featuresOf(second);
    assert.equal(byId3.pet.enabled, true);
  } finally {
    try {
      stop?.();
    } catch {
      /* ignore */
    }
    try {
      second?.dispose();
    } catch {
      /* ignore */
    }
    cleanup();
  }
});
