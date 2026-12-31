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

/** 和 test/pet.test.mjs 同一套沙盒：把 client.js 当 DSH 客户端插件加载，拿 __pet 的纯函数。 */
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

test('命中区域：不透明蒙版 → 矩形并集（行合并 + 纵向合并），透明格不在矩形里', () => {
  const pet = loadClientPet();
  // 4×4：上半 2 行中间两格亮，第 3 行全透明，底行全亮
  const cells = [0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  const rects = pet.hitRectsFromMask(cells, 4, 4, { x: 0, y: 0, w: 400, h: 400 });
  assert.deepEqual(plain(rects), [
    { x: 100, y: 0, w: 200, h: 200 },
    { x: 0, y: 300, w: 400, h: 100 },
  ]);
  // 每个格子的中心：亮的必须在命中区，透明的必须点不中（透明处点击穿透）
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const hit = pet.hitTest(rects, col * 100 + 50, row * 100 + 50);
      assert.equal(hit, !!cells[row * 4 + col], `格 ${row},${col}`);
    }
  }
  // 只有正中间一格亮 → 只有一个格子大小的命中矩形
  const one = [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  assert.deepEqual(plain(pet.hitRectsFromMask(one, 4, 4, { x: 10, y: 20, w: 40, h: 80 })), [
    { x: 30, y: 40, w: 10, h: 20 },
  ]);
  // 行跨度变了就不硬合并（上两行 span 0..2，底行 span 1..3）
  const shift = [1, 1, 0, 1, 1, 0, 0, 1, 1];
  assert.deepEqual(plain(pet.hitRectsFromMask(shift, 3, 3, { x: 0, y: 0, w: 30, h: 30 })), [
    { x: 0, y: 0, w: 20, h: 20 },
    { x: 10, y: 20, w: 20, h: 10 },
  ]);
  // 异常输入返回空
  assert.equal(pet.hitRectsFromMask([], 4, 4, { x: 0, y: 0, w: 10, h: 10 }).length, 0);
  assert.equal(pet.hitRectsFromMask(cells, 4, 4, { x: 0, y: 0, w: 0, h: 10 }).length, 0);
  assert.equal(pet.hitRectsFromMask(new Array(16).fill(0), 4, 4, { x: 0, y: 0, w: 10, h: 10 }).length, 0);
});

test('命中区域：矩形并集 → CSS clip-path path("...")（按 box 原点与 scale 换算）', () => {
  const pet = loadClientPet();
  const rects = [{ x: 100, y: 0, w: 200, h: 200 }, { x: 0, y: 300, w: 400, h: 100 }];
  assert.equal(pet.hitPath(rects, { x: 0, y: 0, w: 400, h: 400 }, 0.5), 'path("M50 0H150V100H50Z M0 150H200V200H0Z")');
  // box 有偏移：坐标相对 box 左上角
  assert.equal(pet.hitPath([{ x: 110, y: 60, w: 20, h: 10 }], { x: 100, y: 50, w: 40, h: 20 }, 1), 'path("M10 10H30V20H10Z")');
  // 非法矩形被丢掉；全非法返回空串（调用方就不设 clip-path）
  assert.equal(pet.hitPath([{ x: 0, y: 0, w: 0, h: 10 }], { x: 0, y: 0, w: 10, h: 10 }, 1), '');
  assert.equal(pet.hitPath(null, null, 1), '');
});

test('命中区域：pack.hit 手写（单框 / 多框 / 非法）→ 归一化与初始命中形状', () => {
  const pet = loadClientPet();
  assert.equal(pet.hitDeclared({ x: 10, y: 20, w: 100, h: 50 }).length, 1);
  assert.deepEqual(plain(pet.hitDeclared({ x: 10, y: 20, w: 100, h: 50 })[0]), { x: 10, y: 20, w: 100, h: 50 });
  assert.equal(pet.hitDeclared({ rects: [{ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 20, h: 20 }] }).length, 2);
  assert.equal(pet.hitDeclared({ x: 0, y: 0, w: -1, h: 10 }), null);
  assert.equal(pet.hitDeclared({ rects: [] }), null);
  assert.equal(pet.hitDeclared('nope'), null);
  assert.equal(pet.hitDeclared(null), null);

  // 归一化：没写 hit → null（交给自动 alpha）；写了 → 矩形数组
  const ex = pet.normalizePack(EXAMPLE);
  assert.equal(ex.hit, null);
  const declared = pet.normalizePack({ ...EXAMPLE, hit: { rects: [{ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 20, w: 5, h: 5 }] } });
  assert.equal(declared.hit.length, 2);
  const single = pet.normalizePack({ ...EXAMPLE, hit: { x: 10, y: 20, w: 100, h: 50 } });
  assert.equal(single.hit.length, 1);
  // 手写 hit：命中框 = 矩形并集外接框，clip=true（多框会按并集裁）
  const shape = pet.hitInit(single);
  assert.equal(shape.auto, false);
  assert.equal(shape.clip, true);
  assert.deepEqual(plain(shape.box), { x: 10, y: 20, w: 100, h: 50 });
  const multi = pet.hitInit(declared);
  assert.deepEqual(plain(multi.box), { x: 0, y: 0, w: 25, h: 25 });
  assert.equal(pet.hitTest(multi.rects, 3, 3), true);
  assert.equal(pet.hitTest(multi.rects, 15, 15), false, '两框之间的空白不命中');

  // 没写 hit：先用 body 框兜底，auto=true（浏览器里读完 base 图 alpha 会再换成贴轮廓的矩形）
  const init = pet.hitInit(ex);
  assert.equal(init.auto, true);
  assert.equal(init.clip, false);
  assert.deepEqual(plain(init.box), { x: 393, y: 415, w: 823, h: 708 });
  assert.deepEqual(plain(init.rects), [{ x: 393, y: 415, w: 823, h: 708 }]);
  // body 也没有 → base 层框 → canvas
  const noBody = pet.hitInit({ canvas: { w: 100, h: 100 }, layers: { base: { x: 5, y: 6, w: 50, h: 60 } }, body: null });
  assert.deepEqual(plain(noBody.box), { x: 5, y: 6, w: 50, h: 60 });
  const bare = pet.hitInit({ canvas: { w: 100, h: 80 }, layers: {}, body: null });
  assert.deepEqual(plain(bare.box), { x: 0, y: 0, w: 100, h: 80 });
  // 声明了 hit 且合法时，init 优先用 hit，不再用 body
  assert.equal(pet.hitInit(declared).auto, false);
});

test('命中区域：PetOverlay 用透明像素裁命中框（clip-path），旧的固定大框已去掉', () => {
  const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.ok(src.includes('petLoadHitCells'));
  assert.ok(src.includes('petHitRectsFromMask'));
  assert.ok(src.includes('hitStyle.clipPath = hitClip') || src.includes('hitStyle.clipPath = hitClip;'));
  assert.ok(src.includes("const hit = hitShape && hitShape.pack === pack ? hitShape : petHitInit(pack)"));
  assert.ok(!src.includes('base.x + base.w * 0.27'), '旧的 46%×74% 固定大命中框应已移除');
  // 命中 div 仍带原有指针事件（点击/拖拽/悬停不受影响）
  for (const h of ['onPointerDown: onHitPointerDown', 'onPointerMove: onHitPointerMove', 'onPointerUp: onHitPointerUp', 'onPointerEnter', 'onPointerLeave', 'onContextMenu: onHitContextMenu']) {
    assert.ok(src.includes(h), h);
  }
});
