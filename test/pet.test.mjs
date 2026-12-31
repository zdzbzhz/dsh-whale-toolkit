import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { makeApp } from './_helper.mjs';
import { PetEventHub, isFollowing, PET_EVENT_TYPES } from '../src/services/pet-hub.js';
import { createPetBridge } from '../src/services/pet-bridge.js';
import { createPetService } from '../src/services/pet.js';
import { petStaticFile, registerDshRoutes } from '../src/ui/dsh-routes.js';
import { schemaForModule, getManifestEntry } from '../src/config-manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKS_DIR = path.join(ROOT, 'web', 'pet', 'packs');

function makeRes() {
  const chunks = [];
  return {
    status: 0,
    headers: null,
    ended: false,
    chunks,
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk) chunks.push(String(chunk)); this.ended = true; },
    on() {},
    once() {},
  };
}
function makeReq(url = '/', method = 'GET', headers = {}) {
  return { url, method, headers, on() {}, once() {} };
}

/* ---------- hub / follow ---------- */

test('pet hub: isFollowing 只认自己 + 后代，不认兄弟/无关会话', () => {
  const parent = { main: null, child: 'main', grand: 'child', other: null };
  const parentOf = (id) => parent[id] ?? null;
  assert.equal(isFollowing('main', 'main', parentOf), true);
  assert.equal(isFollowing('child', 'main', parentOf), true);
  assert.equal(isFollowing('grand', 'main', parentOf), true);
  assert.equal(isFollowing('other', 'main', parentOf), false);
  assert.equal(isFollowing('x', 'main', parentOf), false);
  // 没给 follow = 全量（调试）
  assert.equal(isFollowing('other', null, parentOf), true);
  // 环也能停
  const cyc = { a: 'b', b: 'a' };
  assert.equal(isFollowing('a', 'z', (id) => cyc[id] ?? null), false);
});

test('pet hub: 历史条数有上限、非法 type 丢弃、parentOf 记父子', () => {
  const hub = new PetEventHub({ historySize: 3, now: () => 100 });
  assert.equal(hub.publish({ type: 'nope', agent: 'a' }), false);
  assert.equal(hub.publish({ type: 'reasoning', agent: 'a', text: '1' }), true);
  assert.equal(hub.publish({ type: 'reasoning', agent: 'a', text: '2' }), true);
  assert.equal(hub.publish({ type: 'reasoning', agent: 'child', parent: 'a', text: '3' }), true);
  assert.equal(hub.publish({ type: 'reasoning', agent: 'a', text: '4' }), true);
  assert.equal(hub.recent().length, 3);
  assert.equal(hub.recent()[0].text, '2');
  assert.equal(hub.parentOf('child'), 'a');
  assert.deepEqual([...PET_EVENT_TYPES], ['reasoning', 'text', 'tool', 'turn', 'user']);
});

/* ---------- bridge ---------- */

function streamFrame(agentId, chunk, meta = {}) {
  return {
    agent: { session: { id: agentId, header: { ...meta } } },
    frame: { type: 'chunk', chunk },
  };
}

test('pet bridge: reasoning/text 原样转发，带 parent/origin；工具 start/end 补名；合成消息不转发', () => {
  const hub = new PetEventHub({ historySize: 50 });
  const bridge = createPetBridge({ hub, now: () => 1000 });
  const got = [];
  hub.subscribe((e) => got.push(e));

  bridge.handleAssistantStream(streamFrame('main', { type: 'reasoning-delta', text: '想' }));
  bridge.handleAssistantStream(streamFrame('main', { type: 'text-delta', text: '说' }));
  bridge.handleAssistantStream({ agent: { session: { id: 'main', header: {} } }, frame: { type: 'start' } });
  bridge.handleAssistantStream(streamFrame('child', { type: 'reasoning-delta', text: '子也想' }, { parentSession: 'main', origin: 'subagent' }));

  const session = { id: 'main', header: {} };
  bridge.handleSessionEvent(session, { type: 'turn/start' });
  bridge.handleSessionEvent(session, { type: 'user/message', data: { content: [{ type: 'text', text: '用户问' }], source: { kind: 'user' } } });
  bridge.handleSessionEvent(session, { type: 'user/message', data: { content: [{ type: 'text', text: '插件注入' }], source: { kind: 'plugin' } } });
  bridge.handleSessionEvent(session, { type: 'tool/call', data: { callId: 'c1', name: 'pwsh', arguments: '{}' } });
  bridge.handleSessionEvent(session, { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } });
  bridge.handleSessionEvent(session, { type: 'turn/end' });

  assert.deepEqual(got.map((e) => e.type), ['reasoning', 'text', 'reasoning', 'turn', 'user', 'tool', 'tool', 'turn']);
  assert.equal(got[2].parent, 'main');
  assert.equal(got[2].origin, 'subagent');
  assert.equal(got[4].text, '用户问');
  const toolStart = got.find((e) => e.type === 'tool' && e.phase === 'start');
  const toolEnd = got.find((e) => e.type === 'tool' && e.phase === 'end');
  assert.equal(toolStart.name, 'pwsh');
  assert.equal(toolStart.text, '{}');
  assert.equal(toolEnd.name, 'pwsh');
  assert.equal(toolEnd.id, 'c1');
  assert.equal(toolEnd.error, undefined);
  assert.equal(got.some((e) => e.text === '插件注入'), false);
  const agents = bridge.listAgents();
  assert.ok(agents.some((a) => a.id === 'main'));
  assert.ok(agents.some((a) => a.id === 'child' && a.subagent === true && a.parent === 'main'));
});

/* ---------- 服务：SSE + follow 过滤 ---------- */

test('pet service: /stream?follow= 只推该会话和它的子代理，兄弟会话不显示', () => {
  const svc = createPetService({ config: { keepAliveMs: 0 } });
  try {
    const mainRes = makeRes();
    const otherRes = makeRes();
    svc.attachStream(makeReq(), mainRes, 'sess-main');
    svc.attachStream(makeReq(), otherRes, 'sess-other');
    assert.equal(mainRes.status, 200);
    assert.match(mainRes.headers['content-type'], /text\/event-stream/);
    assert.equal(mainRes.headers['content-encoding'], 'identity');

    svc.bridge.handleAssistantStream(streamFrame('sess-main', { type: 'reasoning-delta', text: '主会话的思考' }));
    svc.bridge.handleAssistantStream(streamFrame('sub-1', { type: 'reasoning-delta', text: '子代理的思考' }, { parentSession: 'sess-main', origin: 'subagent' }));
    svc.bridge.handleAssistantStream(streamFrame('sess-other', { type: 'reasoning-delta', text: '别的会话的思考' }));

    const mainText = mainRes.chunks.join('');
    const otherText = otherRes.chunks.join('');
    assert.match(mainText, /主会话的思考/);
    assert.match(mainText, /子代理的思考/);
    assert.doesNotMatch(mainText, /别的会话的思考/);
    assert.match(otherText, /别的会话的思考/);
    assert.doesNotMatch(otherText, /主会话的思考/);
    assert.doesNotMatch(otherText, /子代理的思考/);
    assert.equal(svc.status().clients, 2);
  } finally {
    svc.close();
  }
});

test('pet service: 关闭后 / 禁用时拒绝新连接；无 follow 是全量（调试）', () => {
  const disabled = createPetService({ config: { enabled: false } });
  const res1 = makeRes();
  disabled.attachStream(makeReq(), res1, 'x');
  assert.equal(res1.status, 503);
  disabled.close();

  const svc = createPetService({ config: { keepAliveMs: 0 } });
  const allRes = makeRes();
  svc.attachStream(makeReq(), allRes, null);
  svc.bridge.handleAssistantStream(streamFrame('a', { type: 'reasoning-delta', text: 'AAA' }));
  svc.bridge.handleAssistantStream(streamFrame('b', { type: 'reasoning-delta', text: 'BBB' }));
  assert.match(allRes.chunks.join(''), /AAA/);
  assert.match(allRes.chunks.join(''), /BBB/);
  svc.close();
  assert.equal(svc.status().enabled, false);
  const res2 = makeRes();
  svc.attachStream(makeReq(), res2, 'a');
  assert.equal(res2.status, 503);
});

/* ---------- 插件 app 里的模块 + 配置 ---------- */

test('pet 模块装进插件：app.get(pet) 可用，stats 带 pet，开关在配置清单里', () => {
  const { app, cleanup } = makeApp();
  try {
    const pet = app.get('pet');
    assert.ok(pet);
    assert.equal(typeof pet.attachStream, 'function');
    assert.equal(typeof pet.bridge.handleAssistantStream, 'function');
    const list = app.registry.list().find((m) => m.id === 'pet');
    assert.ok(list);
    assert.equal(list.state, 'started');
    assert.equal(app.stats().pet.enabled, true);
    assert.equal(app.config.pet.enabled, true);
    assert.equal(getManifestEntry('pet.enabled').editable, true);
    const schema = schemaForModule('pet');
    assert.equal(schema.enabled.type, 'boolean');
    assert.equal(schema.keepAliveMs.type, 'number');
    assert.equal(schema.historySize.type, 'number');
    // 停用模块 → 服务下掉，路由 503
    app.setModuleEnabled('pet', false);
    assert.equal(app.get('pet'), null);
    app.setModuleEnabled('pet', true);
    assert.ok(app.get('pet'));
  } finally {
    cleanup();
  }
});

/* ---------- 静态资源 / 路由 ---------- */

test('pet 静态资源：角色包可读、越界被拒', () => {
  const index = petStaticFile('packs/index.json');
  assert.ok(index);
  assert.match(index.type, /application\/json/);
  const parsed = JSON.parse(index.body.toString('utf8'));
  assert.ok(parsed.packs.some((p) => p.id === parsed.default), 'default 应指向一个存在的包');
  const ids = parsed.packs.map((p) => p.id);
  assert.ok(ids.includes('example'), 'example');
  for (const id of ids) {
    const raw = JSON.parse(petStaticFile(`packs/${id}/pet.json`).body.toString('utf8'));
    assert.equal(raw.id, id);
    assert.ok(raw.canvas && raw.canvas.w > 0 && raw.canvas.h > 0);
    assert.ok(raw.layers && raw.layers.base);
    assert.ok(raw.expressions && raw.expressions.default);
    const baseRel = typeof raw.layers.base === 'string' ? raw.layers.base : raw.layers.base.src;
    assert.ok(petStaticFile(`packs/${id}/${baseRel}`), `${id} 缺 base 图`);
    const exprRel = typeof raw.expressions.default === 'string' ? raw.expressions.default : raw.expressions.default.src;
    assert.ok(petStaticFile(`packs/${id}/${exprRel}`), `${id} 缺 default 表情图`);
  }
  // example：左右手图层可读
  const ex = JSON.parse(petStaticFile('packs/example/pet.json').body.toString('utf8'));
  assert.ok(petStaticFile(`packs/example/${ex.layers.handLeft.src}`));
  assert.ok(petStaticFile(`packs/example/${ex.layers.handRight.src}`));
  // 越界 / 其它后缀
  assert.equal(petStaticFile('../package.json'), null);
  assert.equal(petStaticFile('..\\package.json'), null);
  assert.equal(petStaticFile('packs/../../index.js'), null);
  assert.equal(petStaticFile('packs/index.json/../../x'), null);
  assert.equal(petStaticFile('nope.txt'), null);
});

test('pet 路由：/dsh-whale-toolkit/pet/static、/pet/status、/pet/stream 走同一 handler', async () => {
  const { app, cleanup } = makeApp();
  let handler = null;
  const fakeCtx = {
    inject(names, cb) {
      cb({ effect(fn) { fn(); }, webServer: { register(route) { handler = route.handler; return () => {}; } } });
    },
  };
  try {
    const stop = registerDshRoutes(fakeCtx, app, null);
    assert.equal(typeof handler, 'function');

    const r1 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/static/packs/index.json'), r1);
    assert.equal(r1.status, 200);
    assert.match(r1.headers['content-type'], /application\/json/);
    assert.match(r1.chunks.join(''), /example/);

    const r2 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/status'), r2);
    assert.equal(r2.status, 200);
    const status = JSON.parse(r2.chunks.join(''));
    assert.equal(status.ok, true);
    assert.equal(status.data.enabled, true);

    const r3 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/agents'), r3);
    assert.equal(JSON.parse(r3.chunks.join('')).ok, true);

    const r4 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/stream?follow=cur'), r4);
    assert.equal(r4.status, 200);
    app.get('pet').bridge.handleAssistantStream(streamFrame('cur', { type: 'reasoning-delta', text: '当前会话' }));
    app.get('pet').bridge.handleAssistantStream(streamFrame('else', { type: 'reasoning-delta', text: '别的会话' }));
    const sse = r4.chunks.join('');
    assert.match(sse, /当前会话/);
    assert.doesNotMatch(sse, /别的会话/);
    stop();
  } finally {
    cleanup();
  }
});

/* ---------- 客户端 client.js：能加载、能注册、形态/事件纯函数 ---------- */

function loadClientModule() {
  const code = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  let definition = null;
  const appended = [];
  const doc = {
    querySelector() { return null; },
    createElement(tag) { return { tagName: tag, dataset: {}, style: {}, textContent: '' }; },
    head: { appendChild(tag) { appended.push(tag); } },
    documentElement: { appendChild() {} },
    body: {},
    addEventListener() {},
    removeEventListener() {},
  };
  const store = new Map();
  const sandbox = {
    window: {
      __ModuleLoader__: { load(def) { definition = def; } },
      addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
      innerWidth: 1280, innerHeight: 800,
    },
    document: doc,
    localStorage: {
      getItem(k) { return store.has(k) ? store.get(k) : null; },
      setItem(k, v) { store.set(k, String(v)); },
      removeItem(k) { store.delete(k); },
    },
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    fetch() { return Promise.reject(new Error('offline')); },
    EventSource: function EventSource() {},
    Event: function Event() {},
    navigator: {},
    location: { search: '', href: 'http://127.0.0.1:52573/' },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  assert.ok(definition, 'client.js 没调用 __ModuleLoader__.load');
  assert.equal(definition.id, 'dsh-whale-toolkit');
  const React = {
    createElement() { return {}; },
    Fragment: 'Fragment',
    useState(v) { return [typeof v === 'function' ? v() : v, () => {}]; },
    useEffect() {}, useCallback(fn) { return fn; }, useRef(v) { return { current: v }; }, useMemo(fn) { return fn(); },
  };
  const mod = definition.factory((name) => {
    if (name === 'react') return React;
    if (name === 'react-dom') return { createPortal(x) { return x; } };
    throw new Error('unexpected require ' + name);
  });
  return { mod, appended, store };
}

test('client.js：加载成 DSH 客户端插件，apply 注册 shell.overlay(桌宠)/settings.section/会话标题栏', () => {
  const { mod, appended } = loadClientModule();
  assert.equal(JSON.stringify(mod.inject), '["slots"]');
  assert.equal(typeof mod.apply, 'function');
  const registered = [];
  const injected = [];
  const slots = {
    inject(name, fn) { injected.push(name); fn(); },
    register(options, component) { registered.push({ name: options.name, id: options.id, component }); return () => {}; },
  };
  mod.apply({ get(name) { return name === 'slots' ? slots : null; } });
  const names = registered.map((r) => r.name + ':' + (r.id || ''));
  assert.ok(names.includes('settings.section:guizhou'));
  assert.ok(names.includes('conversation.session.header.actions:guizhou-persona'));
  assert.ok(names.includes('shell.overlay:whale-toolkit-pet'));
  assert.ok(appended.some((t) => t.dataset && t.dataset.gzCss === 'whale-toolkit/pet.css'));
  // 组件能挂（返回元素不抛）
  for (const r of registered) {
    try { r.component({ sessionId: 's1' }); } catch (error) { assert.fail(`component ${r.name} threw: ${error.message}`); }
  }
});

test('client.js 桌宠纯函数：形态归一化 / 表情回落 / 静态皮肤固定 default / 事件状态机', async () => {
  const { mod } = loadClientModule();
  const pet = mod.__pet;
  assert.ok(pet);
  const example = pet.normalizePack(JSON.parse(fs.readFileSync(path.join(PACKS_DIR, 'example', 'pet.json'), 'utf8')));
  assert.equal(example.canvas.w, 1392);
  assert.equal(example.layers.base.src, 'assets/base.png');
  assert.equal(example.layers.desk, null);
  assert.equal(example.expressions.default.src, 'assets/expr_default.png');
  assert.equal(example.expressions.happy.src, 'assets/expr_happy.png');
  assert.equal(pet.eventExpr(example, 'thinking'), 'thinking');
  assert.equal(pet.eventExpr(example, 'tool'), 'thinking');
  assert.equal(pet.eventExpr(example, 'sleepy'), 'sleepy');
  assert.equal(pet.exprLayer(example, 'nope').src, example.expressions.default.src);
  // example 的手层没有 pressedSrc：按下时还是原图
  assert.equal(pet.layerView(example, 'handLeft', true).src, 'assets/hand_left.png');
  assert.equal(pet.layerView(example, 'handLeft', false).src, 'assets/hand_left.png');

  // 内存里造一个只有 default 的静态包（不依赖仓库里有没有静态皮肤包）
  const staticPack = pet.normalizePack({ id: 'static', canvas: { w: 1392, h: 1200 }, layers: { base: 'assets/base.png' }, expressions: { default: 'assets/expr_default.png' } });
  assert.equal(staticPack.layers.base.src, 'assets/base.png');
  for (const key of ['idle', 'thinking', 'happy', 'surprised', 'sleepy', 'tool']) assert.equal(pet.eventExpr(staticPack, key), 'default');
  assert.equal(pet.layerView(staticPack, 'handLeft', true), null);
  // 不安全的路径被丢弃
  const bad = pet.normalizePack({ id: 'x', canvas: { w: 100, h: 100 }, layers: { base: '../escape.png' }, expressions: { default: 'assets/a.png' } });
  assert.equal(bad.layers.base, null);

  // 状态机：思考 → 气泡；说话 → 说话泡 + 开心；工具 → 工具泡；键鼠 → 左右手按下
  let latest = null;
  const engine = pet.createEngine((ui) => { latest = ui; });
  try {
    engine.setPack(example);
    assert.equal(latest.expr, 'default');
    engine.handle({ type: 'turn', phase: 'start' });
    engine.handle({ type: 'reasoning', text: '想想想' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.expr, 'thinking');
    assert.equal(latest.bubbleOn, true);
    assert.equal(latest.bubbleTitle, '思考中');
    assert.match(latest.bubbleText, /想想想/);

    engine.handle({ type: 'tool', phase: 'start', name: 'pwsh' });
    engine.handle({ type: 'reasoning', text: '接上' });
    await new Promise((r) => setTimeout(r, 70));
    engine.handle({ type: 'text', text: '你好呀' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.speechOn, true);
    assert.equal(latest.speechText, '你好呀');
    assert.equal(latest.expr, 'happy');

    engine.setHands(true, false);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.leftDown, true);
    assert.equal(latest.rightDown, false);
    engine.setHands(false, false);

    // 静态皮肤：事件不换表情（固定 default），但气泡/说话泡照常
    engine.setPack(staticPack);
    engine.handle({ type: 'reasoning', text: '静态皮肤也想' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.expr, 'default');
    assert.match(latest.bubbleText, /静态皮肤也想/);
    assert.equal(latest.bubbleOn, true);
  } finally {
    engine.dispose();
  }
});

/* ---------- 动效 / 互动 / 比例（纯函数） ---------- */

test('pet pack 比例：每层宽高比 = 图片原始宽高比（不拉伸）；字符串表情跟 base 同矩形', () => {
  const { mod } = loadClientModule();
  const pet = mod.__pet;
  function pngSize(file) {
    const b = fs.readFileSync(file);
    assert.equal(b.subarray(1, 4).toString(), 'PNG');
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  }
  for (const id of ['example']) {
    const raw = JSON.parse(fs.readFileSync(path.join(PACKS_DIR, id, 'pet.json'), 'utf8'));
    const pack = pet.normalizePack(raw);
    for (const layer of [pack.layers.base, pet.exprLayer(pack, 'default')]) {
      const size = pngSize(path.join(PACKS_DIR, id, layer.src));
      const boxAspect = layer.w / layer.h;
      const imgAspect = size.w / size.h;
      assert.ok(Math.abs(boxAspect - imgAspect) < 0.02, `${id} ${layer.src} 被拉伸：box ${layer.w}x${layer.h} vs png ${size.w}x${size.h}`);
    }
  }
  // 旧写法（字符串表情 + 显式矩形 base）也不会铺满 canvas 拉长
  const legacy = pet.normalizePack({ id: 'x', canvas: { w: 1024, h: 1300 }, layers: { base: { src: 'assets/base.png', x: 0, y: 276, w: 1024, h: 1024 } }, expressions: { default: 'assets/base.png' } });
  assert.equal(legacy.expressions.default.x, 0);
  assert.equal(legacy.expressions.default.y, 276);
  assert.equal(legacy.expressions.default.w, 1024);
  assert.equal(legacy.expressions.default.h, 1024);
});

test('pet 尺寸：stageMetrics 等比缩放，displayScale 非法回 1', () => {
  const { mod } = loadClientModule();
  const pet = mod.__pet;
  const ex = pet.normalizePack(JSON.parse(fs.readFileSync(path.join(PACKS_DIR, 'example', 'pet.json'), 'utf8')));
  const m = pet.stageMetrics(ex, 'medium');
  assert.equal(m.width, 400);
  assert.equal(m.scale, 400 / 1392);
  assert.equal(m.height, Math.round(1200 * (400 / 1392)));
  assert.equal(pet.stageMetrics({ ...ex, displayScale: 99 }, 'small').width, 300);
  assert.equal(pet.stageMetrics({ ...ex, displayScale: 0.5 }, 'large').width, 260);
});

test('pet 互动：单击冷却内不重复冒字、双击 action=jump、待机 fidget 只对多表情包生效', async () => {
  const { mod } = loadClientModule();
  const pet = mod.__pet;
  assert.ok(pet.reactLines.length >= 4 && pet.reactLines.length <= 6);
  const example = pet.normalizePack(JSON.parse(fs.readFileSync(path.join(PACKS_DIR, 'example', 'pet.json'), 'utf8')));
  const staticPack = pet.normalizePack({ id: 'static', canvas: { w: 1392, h: 1200 }, layers: { base: 'assets/base.png' }, expressions: { default: 'assets/expr_default.png' } });
  let latest = null;
  const engine = pet.createEngine((ui) => { latest = ui; });
  try {
    engine.setPack(example);
    assert.equal(engine.poke(), true);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.speechOn, true);
    assert.equal(latest.speechText, pet.reactLines[0]);
    assert.equal(latest.action, 'poke');
    assert.equal(latest.actionSeq, 1);
    assert.equal(engine.poke(), false);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.actionSeq, 2);
    assert.equal(latest.speechText, pet.reactLines[0]);
    engine.jump();
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.action, 'jump');
    assert.equal(latest.actionSeq, 3);
  } finally {
    engine.dispose();
  }
  let ui2 = null;
  const e2 = pet.createEngine((ui) => { ui2 = ui; });
  try {
    e2.setPack(example);
    assert.equal(e2.fidget(), true);
    await new Promise((r) => setTimeout(r, 70));
    assert.notEqual(ui2.expr, 'default');
    e2.setPack(staticPack);
    assert.equal(e2.fidget(), false);
  } finally {
    e2.dispose();
  }
});

test('pet 清晰度：每张图都有更小的 2x sprite，文字层按真实 CSS 像素排（字号≥13/12.5、宽度在舞台内）', () => {
  const { mod } = loadClientModule();
  const pet = mod.__pet;
  assert.equal(typeof pet.textMetrics, 'function');
  function pngSize(file) {
    const b = fs.readFileSync(file);
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  }
  for (const id of ['example']) {
    const raw = JSON.parse(fs.readFileSync(path.join(PACKS_DIR, id, 'pet.json'), 'utf8'));
    const pack = pet.normalizePack(raw);
    const rels = [];
    for (const k of Object.keys(pack.layers)) {
      const l = pack.layers[k];
      if (!l) continue;
      if (l.src) rels.push(l.src);
      if (l.pressedSrc) rels.push(l.pressedSrc);
    }
    for (const k of Object.keys(pack.expressions)) rels.push(pack.expressions[k].src);
    for (const rel of rels) {
      const sp = pack.sprites[rel];
      assert.ok(sp, `${id} 缺 sprite 映射: ${rel}`);
      const spPath = path.join(PACKS_DIR, id, sp);
      assert.ok(fs.existsSync(spPath), `${id} sprite 文件不存在: ${sp}`);
      const a = pngSize(path.join(PACKS_DIR, id, rel));
      const b = pngSize(spPath);
      assert.ok(b.w < a.w && b.h < a.h, `${id} ${sp} 应该比原图小: ${b.w}x${b.h} vs ${a.w}x${a.h}`);
      // 2× large 显示宽度（误差 ±2px）
      const target = Math.round(520 * (raw.displayScale || 1) * 2);
      assert.ok(Math.abs(b.w - target) <= 2, `${id} ${sp} 宽度 ${b.w} 应约 ${target}`);
    }
  }
  const sx = pet.normalizePack(JSON.parse(fs.readFileSync(path.join(PACKS_DIR, 'example', 'pet.json'), 'utf8')));
  const optsLong = { screenW: 1280, screenH: 800, bubbleText: '想'.repeat(240), speechText: '说'.repeat(80) };
  for (const key of ['small', 'medium', 'large']) {
    const m = pet.stageMetrics(sx, key);
    const t = pet.textMetrics(sx, m.scale, optsLong);
    const stageH = Math.round(sx.canvas.h * m.scale);
    const headTop = Math.round(sx.body.y * m.scale);
    assert.ok(t.bubble.fontSize >= 13, key + ' 思考气泡字号');
    assert.ok(t.speech.fontSize >= 12.5, key + ' 说话气泡字号');
    // 思考泡/说话泡横向拉长：可以超出舞台宽度，但不超出视口（screenW-16，上限 900/380）
    assert.ok(t.bubble.width > t.stageW, key + ' 思考泡要比舞台宽');
    assert.ok(t.bubble.width <= Math.min(1280 - 16, 900), key + ' 思考泡不超出屏幕');
    assert.ok(t.speech.width > t.stageW || t.speech.width >= 200, key + ' 说话泡够宽');
    assert.ok(t.bubble.maxH >= 96 && t.bubble.maxH <= 260, key + ' 思考泡限高 96–260px');
    assert.ok(t.speech.maxH >= 90 && t.speech.maxH <= 220, key + ' 说话泡限高 90–220px');
    // 锚在本体头顶正上方 gap px（底部贴头顶），不是 canvas 顶边；高度是上限不是固定高度
    assert.ok(Math.abs(t.bubble.bottom - (stageH - headTop + t.gap)) <= 1, key + ' 思考泡贴头顶');
    assert.ok(Math.abs(t.speech.bottom - (stageH - headTop + t.gap)) <= 1, key + ' 说话泡贴头顶');
    assert.equal(t.bubble.height, undefined, key + ' 思考泡高度自适应（无固定 height）');
  }
  // 字越多，同一块屏幕上思考泡越宽（横向长，不是纵向长）
  const ms = pet.stageMetrics(sx, 'medium');
  const tShort = pet.textMetrics(sx, ms.scale, { screenW: 1280, screenH: 800, bubbleText: '短' });
  const tMid = pet.textMetrics(sx, ms.scale, { screenW: 1280, screenH: 800, bubbleText: '想'.repeat(90) });
  assert.ok(tMid.bubble.width > tShort.bubble.width, '文字多时思考泡更宽');
  // 窄屏时不超出屏幕
  const tNarrow = pet.textMetrics(sx, ms.scale, { screenW: 520, screenH: 700, bubbleText: '想'.repeat(240) });
  assert.ok(tNarrow.bubble.width <= 520 - 16);
  // 所有形态 × 大小档位：body 框存在，两个气泡都贴头顶
  for (const id of ['example']) {
    const pk = pet.normalizePack(JSON.parse(fs.readFileSync(path.join(PACKS_DIR, id, 'pet.json'), 'utf8')));
    assert.ok(pk.body && pk.body.w > 0 && pk.body.h > 0, id + ' 缺 body 框');
    for (const key of ['small', 'medium', 'large']) {
      const m = pet.stageMetrics(pk, key);
      const t = pet.textMetrics(pk, m.scale, optsLong);
      const stageH = Math.round(pk.canvas.h * m.scale);
      const expectBottom = Math.max(0, stageH - Math.round(pk.body.y * m.scale) + t.gap);
      assert.ok(Math.abs(t.bubble.bottom - expectBottom) <= 1, `${id} ${key} 思考泡锚点`);
      assert.ok(Math.abs(t.speech.bottom - expectBottom) <= 1, `${id} ${key} 说话泡锚点`);
    }
  }
  // 角色按真实像素摆，不再 transform: scale；影子固定不动（无动画）；桌面层单独固定渲染
  const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.ok(src.includes('.dsh-gz-pet-sway{'));
  assert.ok(src.includes('image-rendering:auto'));
  assert.ok(!src.includes("transform: 'scale(' + scale"));
  assert.ok(!/dsh-gz-pet-shadow[^']*animation/.test(src));
  assert.ok(src.includes('const showBubble = !showSpeech && !!ui.bubbleOn'));
  assert.ok(src.includes('dsh-gz-pet-layer dsh-gz-pet-desk'));
  // 右键菜单限高 + 可滚动（最后几项能滚到）
  assert.ok(src.includes('max-height:calc(100vh - 16px);overflow-y:auto'));
  // example 表情齐全，每个表情都有 sprite 映射
  assert.equal(Object.keys(sx.expressions).length, 8);
  for (const k of Object.keys(sx.expressions)) {
    assert.ok(sx.sprites[sx.expressions[k].src], k + ' 表情应有 sprite 映射');
  }
});

test('pet 说话泡：只留开头，超 maxChars 截断加「…」，后续增量不再追加（不 slice 尾巴）', async () => {
  const { mod } = loadClientModule();
  const pet = mod.__pet;
  const ex = pet.normalizePack(JSON.parse(fs.readFileSync(path.join(PACKS_DIR, 'example', 'pet.json'), 'utf8')));
  assert.ok(ex.speech.maxChars >= 80 && ex.speech.maxChars <= 120, 'speech.maxChars 应在 80–120');
  assert.equal(ex.bubble.maxChars, 3000, '思考泡 maxChars 不动');
  let latest = null;
  const engine = pet.createEngine((ui) => { latest = ui; });
  try {
    engine.setPack(ex);
    engine.handle({ type: 'text', text: 'A'.repeat(60) });
    engine.handle({ type: 'text', text: 'B'.repeat(150) });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.speechOn, true);
    assert.ok(latest.speechText.startsWith('A'.repeat(60)));
    assert.ok(latest.speechText.endsWith('…'));
    assert.ok(latest.speechText.length <= ex.speech.maxChars);
    assert.ok(!latest.speechText.includes('B'.repeat(40)));
    const snap = latest.speechText;
    engine.handle({ type: 'text', text: 'C'.repeat(50) });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(latest.speechText, snap);
  } finally {
    engine.dispose();
  }
  const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.ok(!src.includes('slice(-pack.speech.maxChars)'));
});

test('pet 显示会话：设置项持久化 / SSE follow 取值 / 切换清状态', async () => {
  const { mod, store } = loadClientModule();
  const pet = mod.__pet;
  // 持久化：写 localStorage → 读回来；空串 = 跟随当前会话
  assert.equal(pet.readFollow(), '');
  pet.writeFollow('sess-abc');
  assert.equal(store.get(pet.keys.follow), 'sess-abc');
  assert.match(pet.keys.follow, /pet\.follow$/);
  assert.equal(pet.readFollow(), 'sess-abc');
  pet.writeFollow('   ');
  assert.equal(pet.readFollow(), '');
  // 取值：选中的会话优先于当前页面会话
  assert.equal(pet.followTarget('sess-abc', 'sess-cur'), 'sess-abc');
  assert.equal(pet.followTarget('', 'sess-cur'), 'sess-cur');
  assert.equal(pet.followTarget('', ''), '');
  assert.ok(pet.streamUrl('sess-abc').endsWith('/pet/stream?follow=sess-abc'));
  assert.ok(pet.streamUrl('a b').endsWith('/pet/stream?follow=a%20b'));
  // 会话名回退：title || channel || id；标签带时间
  assert.ok(pet.sessionTitle({ id: 'x', title: '测试会话', channel: 'qq' }).includes('测试会话'));
  assert.equal(pet.sessionTitle({ id: 'sess-1', channel: 'qq' }), 'qq');
  assert.ok(pet.sessionTitle({ id: 'abcdefghijklmnopqrstuvwx' }).endsWith('…'));
  const lbl = pet.sessionLabel({ id: 'x', title: 'T', lastAt: 1767000000000 });
  assert.ok(lbl.startsWith('T · '));
  assert.equal(pet.sessionLabel({ id: 'x', title: '' }), 'x');
  // 切换会话：engine.reset 清空气泡/说话状态，表情回到 idle
  const example = pet.normalizePack(JSON.parse(fs.readFileSync(path.join(PACKS_DIR, 'example', 'pet.json'), 'utf8')));
  let latest = null;
  const eng = pet.createEngine((ui) => { latest = ui; });
  try {
    eng.setPack(example);
    eng.handle({ type: 'turn', phase: 'start' });
    eng.handle({ type: 'reasoning', text: '想一想' });
    eng.handle({ type: 'text', text: '说一句' });
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(latest.bubbleOn || latest.speechOn);
    eng.reset();
    assert.equal(latest.bubbleOn, false);
    assert.equal(latest.speechOn, false);
    assert.equal(latest.bubbleText, '');
    assert.equal(latest.speechText, '');
    assert.equal(latest.expr, 'default');
  } finally {
    eng.dispose();
  }
  // 源码：SSE 用 petStreamUrl(follow)（依赖含 follow），设置页/右键菜单都能写 follow，列表走 /api/sessions?limit=50
  const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.ok(src.includes('petStreamUrl(follow)'));
  assert.ok(src.includes('[active, pack, follow]'));
  assert.ok(src.includes('petWriteFollow('));
  assert.ok(src.includes('/api/sessions?limit=50'));
  assert.ok(src.includes('桌宠显示哪个会话'));
  assert.ok(src.includes("'显示会话'"));
});
