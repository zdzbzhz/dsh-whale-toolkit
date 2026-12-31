import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'pet', 'packs', 'example', 'pet.json'), 'utf8'));
/** vm 沙盒里造出来的对象/数组原型和这边不同，先过一遍 JSON 再比。 */
const plain = (v) => JSON.parse(JSON.stringify(v));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 和 test/pet-hitbox.test.mjs 同一套沙盒：把 client.js 当 DSH 客户端插件加载，拿 __pet 的纯函数。 */
function loadClientPet() {
  const code = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  let definition = null;
  const doc = {
    querySelector() { return null; },
    createElement(tag) { return { tagName: tag, dataset: {}, style: {}, textContent: '' }; },
    head: { appendChild() {} },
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
  assert.ok(mod.__pet, 'client.js 少了 __pet 测试接口');
  return mod.__pet;
}

test('reactions 归一化：expr / lines 宽松解析，非法项忽略，未知键不认', () => {
  const pet = loadClientPet();
  const r = pet.normReactions({
    expr: { poke: 'happy', shy: '  shy  ', angry: 123, dead: '', nope: 'happy', drag: 'x'.repeat(41) },
    lines: {
      poke: [' 你好 ', '你好', '', 42, 'x'.repeat(201), '再见'],
      pokeHead: '不是数组',
      shy: [],
      nope: ['未知类别'],
      angry: Array.from({ length: 40 }, (_, i) => `第${i}句`),
    },
  });
  assert.deepEqual(plain(r.expr), { poke: 'happy', shy: 'shy' });
  assert.deepEqual(plain(r.lines.poke), ['你好', '再见'], 'trim、去空、去重、超长丢弃');
  assert.equal(r.lines.pokeHead, undefined);
  assert.equal(r.lines.shy, undefined, '空数组不落，回落到内置池');
  assert.equal(r.lines.nope, undefined, '未知类别忽略');
  assert.equal(r.lines.angry.length, 30, '每类最多 30 句');
  assert.equal(r.lines.angry[29], '第29句');
  for (const bad of [null, undefined, 'x', [], 42]) {
    assert.deepEqual(plain(pet.normReactions(bad)), { expr: {}, lines: {} });
  }
  const pack = pet.normalizePack({ ...EXAMPLE, reactions: { expr: { poke: 'angry' }, lines: { poke: ['自定义'] } } });
  assert.equal(pack.reactions.expr.poke, 'angry');
  assert.deepEqual(plain(pack.reactions.lines.poke), ['自定义']);
  const bare = pet.normalizePack(EXAMPLE);
  assert.deepEqual(plain(bare.reactions), { expr: {}, lines: {} });
});

test('内置默认台词池：每类都有台词、长度合规、不出现「我们 / 分身」', () => {
  const pet = loadClientPet();
  const d = pet.reactDefaults;
  assert.deepEqual(plain(d.poke), plain(pet.reactLines));
  assert.ok(pet.reactLines.length >= 4 && pet.reactLines.length <= 6);
  const keys = ['poke', 'pokeHead', 'pokeFace', 'pokeBody', 'pokeTail', 'tired', 'shy', 'angry', 'dead', 'wake', 'double', 'drag', 'sayWait', 'sayDone'];
  for (const k of keys) {
    assert.ok(Array.isArray(d[k]) && d[k].length >= 3, k + ' 缺台词');
    for (const line of d[k]) {
      assert.equal(typeof line, 'string', k);
      assert.ok(line.length > 0 && line.length <= 200, k + ' 台词长度');
      assert.ok(!/我们|分身/.test(line), k + ' 不应出现「我们/分身」：' + line);
    }
  }
  for (const k of ['poke', 'pokeHead', 'pokeFace', 'pokeBody', 'pokeTail', 'tired', 'shy', 'angry', 'drag']) {
    assert.ok(d[k].length >= 4 && d[k].length <= 8, k + ' 应该 4–8 句');
  }
  const def = plain(pet.reactDefaultExpr);
  for (const k of ['poke', 'shy', 'angry', 'dead', 'double', 'drag', 'wake']) assert.equal(typeof def[k], 'string', '默认表情缺 ' + k);
  assert.equal(def.dead, 'sleepy');
});

test('台词池回落：包里写了用包里的，没写用内置默认，未知类别回 poke', () => {
  const pet = loadClientPet();
  const pack = pet.normalizePack({ ...EXAMPLE, reactions: { lines: { poke: ['自定义一', '自定义二'], pokeHead: ['摸头'] } } });
  const custom = pet.reactPool(pack, 'poke');
  assert.equal(custom.builtin, false);
  assert.deepEqual(plain(custom.lines), ['自定义一', '自定义二']);
  const head = pet.reactPool(pack, 'pokeHead');
  assert.equal(head.builtin, false);
  assert.deepEqual(plain(head.lines), ['摸头']);
  const shy = pet.reactPool(pack, 'shy');
  assert.equal(shy.builtin, true);
  assert.deepEqual(plain(shy.lines), plain(pet.reactDefaults.shy));
  const tail = pet.reactPool(pack, 'pokeTail');
  assert.equal(tail.builtin, true);
  assert.deepEqual(plain(tail.lines), plain(pet.reactDefaults.pokeTail));
  const unknown = pet.reactPool(pack, 'nope');
  assert.equal(unknown.key, 'poke');
  assert.equal(unknown.builtin, true);
  assert.equal(pet.reactPool(pack, '').key, 'poke');
  const bare = pet.normalizePack(EXAMPLE);
  assert.equal(pet.reactPool(bare, 'poke').builtin, true);
});

test('表情选择：reactions.expr 优先 → 情绪（开心高偏 happy） → 内置默认 → default', () => {
  const pet = loadClientPet();
  const base = pet.normalizePack(EXAMPLE);
  assert.equal(pet.reactExpr(base, 'shy', null), 'shy');
  assert.equal(pet.reactExpr(base, 'angry', null), 'angry');
  assert.equal(pet.reactExpr(base, 'dead', null), 'sleepy');
  assert.equal(pet.reactExpr(base, 'double', null), 'surprised');
  assert.equal(pet.reactExpr(base, 'drag', null), 'surprised');
  assert.equal(pet.reactExpr(base, 'wake', null), 'surprised');
  assert.equal(pet.reactExpr(base, 'poke', { values: { 开心: 3 } }), 'surprised');
  assert.equal(pet.reactExpr(base, 'poke', { state: { values: { 开心: 6 }, energy: '一般' } }), 'happy');
  const pack = pet.normalizePack({ ...EXAMPLE, reactions: { expr: { poke: 'angry', shy: 'happy', dead: 'nope' } } });
  assert.equal(pet.reactExpr(pack, 'poke', { values: { 开心: 8 } }), 'angry', '包里写了的优先');
  assert.equal(pet.reactExpr(pack, 'shy', null), 'happy');
  assert.equal(pet.reactExpr(pack, 'dead', null), 'sleepy', '表情名不存在 → 回落默认');
  assert.equal(pet.reactExpr({ expressions: { default: {} }, reactions: { expr: {} } }, 'angry', null), 'default');
});

test('部位判定：body 框纵向三段 + 右侧 25% 尾巴 + 框外 other', () => {
  const pet = loadClientPet();
  const pack = { body: { x: 0, y: 0, w: 100, h: 90 }, canvas: { w: 100, h: 90 } };
  assert.equal(pet.regionOf(pack, 50, 10), 'head');
  assert.equal(pet.regionOf(pack, 50, 29.9), 'head');
  assert.equal(pet.regionOf(pack, 50, 30), 'face');
  assert.equal(pet.regionOf(pack, 50, 60), 'body');
  assert.equal(pet.regionOf(pack, 50, 90), 'body', '下边界含在框内');
  assert.equal(pet.regionOf(pack, 90, 70), 'tail');
  assert.equal(pet.regionOf(pack, 75, 70), 'tail', '正好 75%');
  assert.equal(pet.regionOf(pack, 74.9, 70), 'body', '没到 75% 不算尾巴');
  assert.equal(pet.regionOf(pack, 90, 10), 'head', '最上头右侧不算尾巴');
  assert.equal(pet.regionOf(pack, 90, 26), 'head');
  assert.equal(pet.regionOf(pack, 90, 27), 'tail');
  assert.equal(pet.regionOf(pack, -1, 10), 'other');
  assert.equal(pet.regionOf(pack, 101, 10), 'other');
  assert.equal(pet.regionOf(pack, 50, 91), 'other');
  assert.equal(pet.regionOf({ body: null }, 1, 1), 'other');
  assert.equal(pet.regionOf(pack, NaN, 1), 'other');
  assert.equal(pet.regionOf(pack, 1, 'x'), 'other');
  assert.equal(pet.regionWire('face'), 'head');
  assert.equal(pet.regionWire('head'), 'head');
  assert.equal(pet.regionWire('tail'), 'tail');
  assert.equal(pet.regionWire('nope'), 'other');
  assert.equal(pet.regionPoolKey('head'), 'pokeHead');
  assert.equal(pet.regionPoolKey('face'), 'pokeFace');
  assert.equal(pet.regionPoolKey('body'), 'pokeBody');
  assert.equal(pet.regionPoolKey('tail'), 'pokeTail');
  assert.equal(pet.regionPoolKey('other'), 'poke');
});

test('情绪阈值：炸毛 / 害羞 / 黏人 / 困 / 开心 对连击门槛的影响', () => {
  const pet = loadClientPet();
  const T = (mood) => plain(pet.reactThresholds(mood));
  assert.deepEqual(T(null), {
    shy: 3, angry: 5, dead: 7, tired: false, warm: false,
    mood: { values: { 开心: 0, 炸毛: 0, 害羞: 0, 黏人: 0 }, energy: '一般' },
  });
  assert.equal(T({ values: { 炸毛: 6 } }).angry, 4);
  assert.equal(T({ values: { 炸毛: 5.9 } }).angry, 5);
  assert.equal(T({ values: { 害羞: 6 } }).shy, 2);
  assert.equal(T({ values: { 黏人: 6 } }).shy, 2);
  assert.equal(T({ values: { 害羞: 5 } }).shy, 3);
  assert.equal(T({ values: { 黏人: 5 } }).shy, 3);
  assert.equal(T({ energy: '困' }).dead, 5);
  assert.equal(T({ energy: '困' }).tired, true);
  assert.equal(T({ energy: '精神' }).tired, false);
  assert.equal(T({ values: { 开心: 6 } }).warm, true);
  assert.equal(T({ values: { 开心: 5.9 } }).warm, false);
  const both = T({ values: { 害羞: 7, 炸毛: 7 }, energy: '困' });
  assert.ok(both.shy < both.angry && both.angry < both.dead, '门槛保持递进');
  const mv = plain(pet.moodView({ state: { values: { 开心: 7, 炸毛: 8, 害羞: 20, 黏人: -3 }, energy: '困' } }));
  assert.deepEqual(mv, { values: { 开心: 7, 炸毛: 8, 害羞: 10, 黏人: 0 }, energy: '困' });
  assert.equal(pet.moodView({ energy: '怪档' }).energy, '一般');
  assert.equal(pet.moodView(null).energy, '一般');
  assert.deepEqual(
    plain(pet.moodFromPayload({ state: { values: { 开心: 6, 炸毛: 2 }, energy: '精神' } })),
    { values: { 开心: 6, 炸毛: 2 }, energy: '精神' },
  );
  assert.equal(pet.moodFromPayload({ state: { energy: '一般' } }), null);
  assert.equal(pet.moodFromPayload(null), null);
});

test('连击状态机：1–2 正常 / 3–4 害羞 / 5–6 炸毛 / ≥7 装死 / 10 秒内点醒 / 冷却与窗口', () => {
  const pet = loadClientPet();
  const R = pet.reactRules;
  assert.equal(R.windowMs, 2500);
  assert.ok(R.cooldownMs >= 400 && R.cooldownMs <= 600);
  assert.equal(R.calmMs, 5000);
  assert.equal(R.faintMs, 10000);
  assert.deepEqual([R.shyFrom, R.angryFrom, R.deadFrom], [3, 5, 7]);

  let st = { streak: 0, lastAt: -1e9, lastReactAt: -1e9, faintUntil: 0 };
  let t = 100000;
  const seq = [];
  let dead = null;
  for (let i = 0; i < 7; i++) {
    t += 600;
    const r = pet.reactStep(st, t, null);
    st = r.next;
    seq.push([r.action, r.reaction, r.count]);
    if (i === 6) dead = r;
  }
  assert.deepEqual(seq, [
    ['react', 'poke', 1], ['react', 'poke', 2],
    ['react', 'shy', 3], ['react', 'shy', 4],
    ['react', 'angry', 5], ['react', 'angry', 6],
    ['react', 'dead', 7],
  ]);
  assert.equal(dead.faint, true);
  assert.equal(st.streak, 0, '装死后连击归零');
  assert.equal(st.faintUntil, t + 10000);

  // 装死中（10 秒内）点一下 → 叫醒，连击重新开始
  const wake = pet.reactStep(st, t + 5000, null);
  assert.equal(wake.action, 'react');
  assert.equal(wake.reaction, 'wake');
  assert.equal(wake.awake, true);
  assert.equal(wake.next.faintUntil, 0);
  assert.equal(wake.next.streak, 0);
  // 装死 10 秒后（没点）→ 正常从第 1 下开始
  const after = pet.reactStep(st, t + 10000, null);
  assert.equal(after.reaction, 'poke');
  assert.equal(after.count, 1);

  // 冷却：反应后 300ms 再戳 → ignore，但连击计数照加，不出声
  const a = pet.reactStep({ streak: 0, lastAt: -1e9, lastReactAt: -1e9, faintUntil: 0 }, 1000, null);
  assert.equal(a.reaction, 'poke');
  const b = pet.reactStep(a.next, 1300, null);
  assert.equal(b.action, 'ignore');
  assert.equal(b.reaction, null);
  assert.equal(b.cooled, false);
  assert.equal(b.streak, 2);
  assert.equal(b.next.streak, 2);
  const c = pet.reactStep(b.next, 1900, null);
  assert.equal(c.action, 'react');
  assert.equal(c.reaction, 'shy', '冷却里那下也算连击：第 3 下已经害羞了');
  assert.equal(c.count, 3);

  // 2.5 秒窗口：间隔 2600ms 清零重数（还在 5 秒内，不算冷却清空）
  const gap1 = pet.reactStep({ streak: 4, lastAt: 1000, lastReactAt: 1000, faintUntil: 0 }, 3600, null);
  assert.equal(gap1.action, 'react');
  assert.equal(gap1.reaction, 'poke');
  assert.equal(gap1.count, 1);
  assert.equal(gap1.next.streak, 1);

  // 5 秒没戳：连击 + 冷却全清（就算 lastReactAt 很近也放行）
  const gap2 = pet.reactStep({ streak: 5, lastAt: 1000, lastReactAt: 5000, faintUntil: 0 }, 6100, null);
  assert.equal(gap2.action, 'react');
  assert.equal(gap2.reaction, 'poke');
  assert.equal(gap2.count, 1);

  // 输入 state 不被改
  const orig = { streak: 2, lastAt: 1000, lastReactAt: 1000, faintUntil: 0 };
  const snap = JSON.stringify(orig);
  pet.reactStep(orig, 1200, null);
  assert.equal(JSON.stringify(orig), snap);
  // 异常输入不炸
  const junk = pet.reactStep(null, NaN, 'x');
  assert.equal(junk.action, 'react');
  assert.equal(junk.reaction, 'poke');
});

test('连击门槛吃情绪：炸毛高更早炸毛，害羞/黏人高更早害羞，困更早装死，开心高普通戳偏开心', () => {
  const pet = loadClientPet();
  function run(streakUpTo, mood) {
    let st = { streak: 0, lastAt: -1e9, lastReactAt: -1e9, faintUntil: 0 };
    let t = 50000;
    let out = null;
    for (let i = 1; i <= streakUpTo; i++) {
      t += 600;
      const r = pet.reactStep(st, t, mood);
      st = r.next;
      out = r;
    }
    return out;
  }
  assert.equal(run(4, { values: { 炸毛: 7 } }).reaction, 'angry');
  assert.equal(run(4, { values: { 炸毛: 3 } }).reaction, 'shy');
  assert.equal(run(2, { values: { 害羞: 7 } }).reaction, 'shy');
  assert.equal(run(2, { values: { 黏人: 7 } }).reaction, 'shy');
  assert.equal(run(2, { values: {} }).reaction, 'poke');
  const tired5 = run(5, { energy: '困' });
  assert.equal(tired5.reaction, 'dead');
  assert.equal(tired5.faint, true);
  assert.equal(run(5, { energy: '一般' }).reaction, 'angry');
  const example = pet.normalizePack(EXAMPLE);
  assert.equal(pet.reactExpr(example, 'poke', { values: { 开心: 6 } }), 'happy');
  assert.equal(pet.reactExpr(example, 'poke', { values: { 开心: 1 } }), 'surprised');
});

test('引擎接上反应池：部位台词 / 冷却只弹动作 / 自定义 reactions / sayPool / drag', async () => {
  const pet = loadClientPet();
  const example = pet.normalizePack(EXAMPLE);

  let latest = null;
  const eng = pet.createEngine((ui) => { latest = ui; });
  try {
    eng.setPack(example);
    assert.equal(eng.poke(), true);
    await wait(70);
    assert.equal(latest.speechText, pet.reactLines[0], '第一下用通用池第一句');
    assert.equal(latest.expr, 'surprised');
    assert.equal(latest.action, 'poke');
    assert.deepEqual(plain(eng.reactInfo()), { streak: 1, reaction: 'poke', region: 'other' });
    // 冷却内第二下：返回 false、不出声、连击照加
    assert.equal(eng.poke(), false);
    assert.equal(eng.reactInfo().streak, 2);
    await wait(70);
    assert.equal(latest.speechText, pet.reactLines[0]);
    assert.equal(latest.actionSeq, 2);
  } finally {
    eng.dispose();
  }

  // 部位池：戳尾巴 → pokeTail 第一句；戳头 → pokeHead 第一句
  let ui2 = null;
  const eng2 = pet.createEngine((ui) => { ui2 = ui; });
  try {
    eng2.setPack(example);
    assert.equal(eng2.poke({ region: 'tail', mood: null }), true);
    await wait(70);
    assert.equal(ui2.speechText, pet.reactDefaults.pokeTail[0]);
  } finally {
    eng2.dispose();
  }
  let ui3 = null;
  const eng3 = pet.createEngine((ui) => { ui3 = ui; });
  try {
    eng3.setPack(example);
    assert.equal(eng3.poke({ region: 'head', mood: { energy: '一般', values: {} } }), true);
    await wait(70);
    assert.equal(ui3.speechText, pet.reactDefaults.pokeHead[0]);
  } finally {
    eng3.dispose();
  }
  // 困 → 普通戳走 tired 池
  let ui4 = null;
  const eng4 = pet.createEngine((ui) => { ui4 = ui; });
  try {
    eng4.setPack(example);
    assert.equal(eng4.poke({ region: 'head', mood: { energy: '困', values: {} } }), true);
    await wait(70);
    assert.equal(ui4.speechText, pet.reactDefaults.tired[0]);
  } finally {
    eng4.dispose();
  }

  // 自定义 reactions：台词和表情都按包里的来；sayPool 用 sayWait；jump / drag 表情
  const custom = pet.normalizePack({ ...EXAMPLE, reactions: { expr: { poke: 'angry', drag: 'happy' }, lines: { poke: ['自定义戳'], sayWait: ['自定义等'] } } });
  let ui5 = null;
  const eng5 = pet.createEngine((ui) => { ui5 = ui; });
  try {
    eng5.setPack(custom);
    assert.equal(eng5.poke(), true);
    await wait(70);
    assert.equal(ui5.speechText, '自定义戳');
    assert.equal(ui5.expr, 'angry');
    const said = eng5.sayPool('sayWait', 1000);
    assert.equal(said, '自定义等');
    await wait(70);
    assert.equal(ui5.speechText, '自定义等');
    assert.equal(eng5.sayPool('sayWait', 1000), '自定义等', '包里只有一句时循环它');
    eng5.jump();
    await wait(70);
    assert.equal(ui5.action, 'jump');
    assert.equal(ui5.expr, 'surprised');
    eng5.drag();
    await wait(70);
    assert.equal(ui5.expr, 'happy', 'drag 走包里指定的 happy');
    // 重置后连击/游标重来
    eng5.reset();
    await wait(70);
    assert.deepEqual(plain(eng5.reactInfo()), { streak: 0, reaction: null, region: 'other' });
    eng5.poke();
    await wait(70);
    assert.equal(ui5.speechText, '自定义戳');
  } finally {
    eng5.dispose();
  }
});

test('请求体与常量：interact / say 的 body 形状、前缀、缓存时长', () => {
  const pet = loadClientPet();
  assert.deepEqual(plain(pet.interactBody('poke', 3, 'face', 'sess-1')), { action: 'poke', streak: 3, region: 'head', sessionId: 'sess-1' });
  assert.deepEqual(plain(pet.interactBody('double', 0, 'tail', '')), { action: 'double', streak: 1, region: 'tail', sessionId: '' });
  assert.deepEqual(plain(pet.interactBody('drag', 2.9, 'nope', null)), { action: 'drag', streak: 2, region: 'other', sessionId: '' });
  assert.deepEqual(plain(pet.interactBody('hover', 1, 'body', 'x')), { action: 'poke', streak: 1, region: 'body', sessionId: 'x' });
  assert.deepEqual(plain(pet.sayBody('  你好呀  ', 'sess-2')), { text: '你好呀', sessionId: 'sess-2' });
  assert.deepEqual(plain(pet.sayBody(null, undefined)), { text: '', sessionId: '' });
  assert.equal(pet.apiBase, '/dsh-whale-toolkit');
  assert.ok(pet.moodTtl >= 20000 && pet.moodTtl <= 30000);
});

test('客户端接线：互动 / 发话接口、输入框可点可输入、schema 里有 reactions', () => {
  const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.ok(src.includes("petApiFetch('/api/pet/interact'"));
  assert.ok(src.includes("petApiFetch('/api/pet/say'"));
  assert.ok(src.includes("petApiFetch('/api/mood'"));
  assert.ok(src.includes("'x-guizhou-request': '1'"));
  assert.ok(src.includes('petLoadMood('));
  assert.ok(src.includes('x-guizhou-token'));
  assert.ok(src.includes('.dsh-gz-pet-say{'), '输入框样式');
  assert.ok(src.includes('pointer-events:auto'), '输入框要单独 pointer-events:auto');
  assert.ok(src.includes("reportInteract('double'"));
  assert.ok(src.includes("reportInteract('drag'"));
  assert.ok(src.includes("reportInteract('poke'"));
  assert.ok(src.includes('openSay()'));
  assert.ok(src.includes("sayBox.busy ? '发送中…' : '发送'"), '发送中禁用文案');
  assert.ok(src.includes('ev.key === \'Escape\''), 'Esc 取消');
  assert.ok(src.includes('petNormReactions(r.reactions)'), 'petNormPack 读 raw.reactions');
  assert.ok(!src.includes("const pick = pickExpr(['shy', 'happy', 'surprised', 'angry']);"), '旧的 5 句随机戳应已移除');
  // 输入框挂在 wrap 里、hit div 之外（不受 clip-path 裁切）
  const sayAt = src.indexOf('const sayEl = sayBox');
  const hitAt = src.indexOf("className: 'dsh-gz-pet-hit'");
  assert.ok(sayAt > 0 && hitAt > sayAt, 'sayEl 定义在 render 前半段');
  assert.ok(src.includes('        sayEl,\n      );'), 'sayEl 作为 wrap 的子节点渲染在命中 div 后面');
  // 双击打开输入框（不再只是 jump）
  assert.ok(src.includes('openSay();'));
  assert.ok(src.includes('onSubmit: (ev) => { ev.preventDefault(); submitSay(); }'));

  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'pet', 'packs', 'pet.schema.json'), 'utf8').replace(/^\uFEFF/, ''));
  const rx = schema.properties.reactions;
  assert.ok(rx && rx.type === 'object', 'schema 缺 reactions');
  // expr 键只限格式（与服务端 validateReactions 一致），常用键写在说明里
  assert.equal(rx.properties.expr.propertyNames.pattern, '^[a-zA-Z][a-zA-Z0-9_-]{0,31}$');
  assert.equal(rx.properties.expr.additionalProperties.type, 'string');
  for (const k of ['poke', 'shy', 'angry', 'dead', 'double', 'drag', 'wake']) {
    assert.ok(rx.properties.expr.description.includes(k), 'schema 说明缺 expr.' + k);
  }
  // lines 类别只限格式，常用类别写在说明里
  assert.equal(rx.properties.lines.propertyNames.pattern, '^[a-z0-9_]{1,32}$');
  assert.equal(rx.properties.lines.additionalProperties.$ref, '#/definitions/reactionLines');
  for (const k of ['poke', 'pokeHead', 'pokeFace', 'pokeBody', 'pokeTail', 'tired', 'shy', 'angry', 'dead', 'wake', 'double', 'drag', 'sayWait', 'sayDone']) {
    assert.ok(rx.properties.lines.description.includes(k), 'schema 说明缺 lines.' + k);
  }
  assert.ok(schema.definitions.reactionLines && schema.definitions.reactionLines.maxItems === 30);
});
