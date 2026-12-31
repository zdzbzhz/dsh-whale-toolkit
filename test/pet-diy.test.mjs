import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from './_helper.mjs';
import {
  validatePetPack,
  sniffImage,
  normalizePackRel,
  createPetPackRegistry,
  resolveUserPacksDir,
  BUILTIN_PACKS_DIR,
  PET_PACK_SCHEMA,
} from '../src/services/pet-packs.js';
import { petStaticFile, registerDshRoutes } from '../src/ui/dsh-routes.js';
import { handleApi } from '../src/ui/settings-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN = path.join(ROOT, 'web', 'pet', 'packs');
const EXAMPLE_RAW = JSON.parse(fs.readFileSync(path.join(BUILTIN, 'example', 'pet.json'), 'utf8'));

/* ---------- 小工具 ---------- */

/** 只要文件头能被 sniffImage 认出来的“PNG”（校验只读文件头 + IHDR 宽高）。 */
function pngBytes(w, h) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  return buf;
}

function tmpDir(prefix = 'pet-diy-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

function writeFiles(dir, files) {
  for (const [rel, data] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    if (data === null) {
      try { fs.rmSync(abs, { force: true }); } catch { /* ignore */ }
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
}

/** 在 root/<id>/ 写一个最小可用的角色包。 */
function writePack(root, id, patch = {}, files = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  writeFiles(dir, {
    'assets/base.png': pngBytes(200, 200),
    'assets/face.png': pngBytes(200, 200),
    ...files,
  });
  const raw = {
    schema: PET_PACK_SCHEMA,
    id,
    name: `我的角色 ${id}`,
    canvas: { w: 200, h: 200 },
    layers: { base: 'assets/base.png' },
    expressions: { default: 'assets/face.png' },
    body: { x: 20, y: 20, w: 160, h: 160 },
    hit: { x: 20, y: 20, w: 160, h: 160 },
    ...patch,
  };
  fs.writeFileSync(path.join(dir, 'pet.json'), JSON.stringify(raw, null, 2));
  return { dir, raw };
}

/* ---------- 图片嗅探 / 路径 ---------- */

test('pet diy：图片嗅探认 PNG / GIF / JPEG / WebP，坏文件返回 null', () => {
  const png = sniffImage(pngBytes(1392, 1200));
  assert.deepEqual(png, { type: 'png', width: 1392, height: 1200 });

  const gif = Buffer.alloc(16);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(64, 6);
  gif.writeUInt16LE(48, 8);
  assert.deepEqual(sniffImage(gif), { type: 'gif', width: 64, height: 48 });

  // JPEG：SOI + APP0 段 + SOF0（高 20、宽 30）
  const jpg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x14, 0x00, 0x1e, 0x01, 0x01, 0x11, 0x00,
  ]);
  assert.deepEqual(sniffImage(jpg), { type: 'jpeg', width: 30, height: 20 });

  // WebP VP8X：宽高各 3 字节小端（存 宽-1、高-1）
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'ascii');
  webp.write('WEBP', 8, 'ascii');
  webp.write('VP8X', 12, 'ascii');
  webp.writeUIntLE(99, 24, 3); // 宽 100
  webp.writeUIntLE(49, 27, 3); // 高 50
  assert.deepEqual(sniffImage(webp), { type: 'webp', width: 100, height: 50 });

  assert.equal(sniffImage(Buffer.from('not an image')), null);
  assert.equal(sniffImage(Buffer.alloc(4)), null);
  assert.equal(sniffImage(null), null);
});

test('pet diy：相对路径归一化——绝对路径 / URL / .. / NUL 一律拒绝', () => {
  assert.equal(normalizePackRel('assets/base.png'), 'assets/base.png');
  assert.equal(normalizePackRel('.\\assets\\base.png'), 'assets/base.png');
  assert.equal(normalizePackRel('./assets/脸.png'), 'assets/脸.png');
  assert.equal(normalizePackRel('../escape.png'), null);
  assert.equal(normalizePackRel('assets/../../x.png'), null);
  assert.equal(normalizePackRel('/etc/passwd'), null);
  assert.equal(normalizePackRel('http://evil/x.png'), null);
  assert.equal(normalizePackRel('a\0b.png'), null);
  assert.equal(normalizePackRel(''), null);
});

/* ---------- 包校验 ---------- */

test('pet diy：example 示例包校验通过；缺字段 / id 对不上时给出中文报错', () => {
  const ok = validatePetPack(EXAMPLE_RAW, { dir: path.join(BUILTIN, 'example'), dirName: 'example' });
  assert.equal(ok.ok, true, ok.errors.join('\n'));
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.id, 'example');
  assert.equal(ok.name, EXAMPLE_RAW.name);

  const dir = tmpDir();
  try {
    const { dir: packDir, raw } = writePack(dir, 'min');
    assert.equal(validatePetPack(raw, { dir: packDir, dirName: 'min' }).ok, true);

    // 缺 name / canvas / layers.base / expressions.default
    const missing = validatePetPack({ schema: PET_PACK_SCHEMA, id: 'min' }, { dir: packDir, dirName: 'min' });
    assert.equal(missing.ok, false);
    const all = missing.errors.join('\n');
    assert.match(all, /缺 name/);
    assert.match(all, /缺 canvas/);
    assert.match(all, /缺 layers（图层对象/);
    assert.match(all, /缺 expressions（表情表/);

    // layers/expressions 给了对象但缺必填项
    const emptyObjs = validatePetPack({ ...raw, layers: {}, expressions: {} }, { dir: packDir, dirName: 'min' });
    assert.equal(emptyObjs.ok, false);
    assert.match(emptyObjs.errors.join('\n'), /缺 layers\.base/);
    assert.match(emptyObjs.errors.join('\n'), /缺 expressions\.default/);

    // id 与目录名不一致
    const mismatch = validatePetPack(raw, { dir: packDir, dirName: 'other' });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.errors.join('\n'), /id 必须和目录名一致.*other.*min/);

    // id 非法
    const badId = validatePetPack({ ...raw, id: 'Bad ID' }, { dir: packDir, dirName: null });
    assert.match(badId.errors.join('\n'), /id 格式不对/);

    // canvas 越界
    const badCanvas = validatePetPack({ ...raw, canvas: { w: 10, h: 99999 } }, { dir: packDir, dirName: 'min' });
    assert.match(badCanvas.errors.join('\n'), /canvas\.w 必须是 64–4096/);
    assert.match(badCanvas.errors.join('\n'), /canvas\.h 必须是 64–4096/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pet diy：坏图 / 缺图 / 越界路径 / 不支持的格式都给明确中文报错', () => {
  const dir = tmpDir();
  try {
    const { dir: packDir, raw } = writePack(dir, 'img', {}, {
      'assets/corrupt.png': Buffer.from('this is not a png at all'),
      'assets/vector.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    });
    const run = (patch) => validatePetPack({ ...raw, ...patch }, { dir: packDir, dirName: 'img' });

    const missing = run({ expressions: { default: 'assets/nope.png' } });
    assert.equal(missing.ok, false);
    assert.match(missing.errors.join('\n'), /缺少图片文件 —— assets\/nope\.png/);

    const corrupt = run({ layers: { base: 'assets/corrupt.png' } });
    assert.match(corrupt.errors.join('\n'), /图片打不开或格式不支持 —— assets\/corrupt\.png/);

    const svg = run({ layers: { base: 'assets/vector.svg' } });
    assert.equal(svg.ok, false);
    assert.match(svg.errors.join('\n'), /扩展名不支持|图片打不开或格式不支持/);

    const escape = run({ layers: { base: '../secret.png' } });
    assert.match(escape.errors.join('\n'), /图片路径不合法/);

    const absolute = run({ layers: { base: '/etc/passwd' } });
    assert.match(absolute.errors.join('\n'), /图片路径不合法/);

    const url = run({ layers: { base: 'https://evil.example/x.png' } });
    assert.match(url.errors.join('\n'), /图片路径不合法/);

    // layers.base 是对象但缺 src
    const noSrc = run({ layers: { base: { x: 0, y: 0 } } });
    assert.match(noSrc.errors.join('\n'), /layers\.base\.src 缺图片路径/);

    // 宽高比不一致：错误不拦，只给提示
    const stretched = run({ layers: { base: { src: 'assets/base.png', x: 0, y: 0, w: 400, h: 100 } } });
    assert.equal(stretched.ok, true, stretched.errors.join('\n'));
    assert.match(stretched.warnings.join('\n'), /宽高比不一致.*被拉伸/);

    // 按下态图片不存在
    const badPressed = run({ layers: { base: 'assets/base.png', handLeft: { src: 'assets/base.png', pressedSrc: 'assets/press.png' } } });
    assert.equal(badPressed.ok, false);
    assert.match(badPressed.errors.join('\n'), /handLeft\.pressedSrc.*缺少图片文件 —— assets\/press\.png/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pet diy：hit 命中区字段——单框/多框合法，非法与越界被拒；不写 hit 合法（自动轮廓兜底）', () => {
  const dir = tmpDir();
  try {
    const { dir: packDir, raw } = writePack(dir, 'hit');
    const run = (patch) => validatePetPack({ ...raw, ...patch }, { dir: packDir, dirName: 'hit' });

    assert.equal(run({ hit: undefined }).ok, true, '不写 hit = 自动轮廓');
    assert.equal(run({ hit: { rects: [{ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 20, w: 5, h: 5 }] } }).ok, true);
    assert.equal(run({ hit: { x: 0, y: 0, w: 200, h: 200 } }).ok, true);

    const zero = run({ hit: { x: 0, y: 0, w: 0, h: 10 } });
    assert.equal(zero.ok, false);
    assert.match(zero.errors.join('\n'), /hit 的 w\/h 必须大于 0/);

    const empty = run({ hit: { rects: [] } });
    assert.equal(empty.ok, false);
    assert.match(empty.errors.join('\n'), /hit\.rects 至少要有一个矩形/);

    const beyond = run({ hit: { x: 150, y: 0, w: 100, h: 10 } });
    assert.equal(beyond.ok, false);
    assert.match(beyond.errors.join('\n'), /hit 超出了画布 200×200/);

    const missing = run({ hit: { x: 0, y: 0, w: 10 } });
    assert.equal(missing.ok, false);
    assert.match(missing.errors.join('\n'), /hit 缺 h/);

    const badType = run({ hit: 'auto' });
    assert.equal(badType.ok, false);
    assert.match(badType.errors.join('\n'), /hit 必须是/);

    const badRect = run({ hit: { rects: [{ x: 0, y: 0, w: 10, h: 10 }, { x: 'a', y: 0, w: 5, h: 5 }] } });
    assert.equal(badRect.ok, false);
    assert.match(badRect.errors.join('\n'), /hit\.rects\[1\]\.x 缺少数值/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pet diy：motion 动效 / displayScale / body / sprites / bubble / behavior 的校验', () => {
  const dir = tmpDir();
  try {
    const { dir: packDir, raw } = writePack(dir, 'extra', {}, {
      'sprites/base.png': pngBytes(100, 100),
    });
    const run = (patch) => validatePetPack({ ...raw, ...patch }, { dir: packDir, dirName: 'extra' });

    // motion：合法写法
    const motionOk = run({ motion: { enabled: true, breathe: true, sway: false, speed: 1.5, amplitude: 0.8 } });
    assert.equal(motionOk.ok, true, motionOk.errors.join('\n'));
    const motionBad = run({ motion: { enabled: 'yes', breathe: 1, speed: 99, amplitude: -1, wobble: true } });
    assert.equal(motionBad.ok, false);
    const mAll = motionBad.errors.join('\n');
    assert.match(mAll, /motion\.enabled 必须是 true 或 false/);
    assert.match(mAll, /motion\.breathe 必须是 true 或 false/);
    assert.match(mAll, /motion\.speed 必须是 0\.25–4/);
    assert.match(mAll, /motion\.amplitude 必须是 0–2/);
    assert.match(motionBad.warnings.join('\n'), /motion 里有不认识的字段「wobble」/);
    assert.match(run({ motion: 'fast' }).errors.join('\n'), /motion 必须是对象/);

    // displayScale
    assert.equal(run({ displayScale: 1.2 }).ok, true);
    assert.match(run({ displayScale: 0.2 }).errors.join('\n'), /displayScale 必须是 0\.4–2\.5/);
    assert.match(run({ displayScale: 'big' }).errors.join('\n'), /displayScale 必须是 0\.4–2\.5/);

    // body 越界
    assert.match(run({ body: { x: 190, y: 0, w: 50, h: 50 } }).errors.join('\n'), /body 超出了画布/);
    assert.match(run({ body: { x: 0, y: 0, w: 10 } }).errors.join('\n'), /body\.h 缺少数值|body\.h 必须是数字/);

    // sprites：映射到存在的小图 OK；不存在报错
    assert.equal(run({ sprites: { 'assets/base.png': 'sprites/base.png' } }).ok, true);
    const spMissing = run({ sprites: { 'assets/base.png': 'sprites/nope.png' } });
    assert.equal(spMissing.ok, false);
    assert.match(spMissing.errors.join('\n'), /sprites\["assets\/base\.png"\] 的缩略图.*缺少图片文件 —— sprites\/nope\.png/);

    // bubble / speech：颜色、宽度、CSS 注入
    const bubbleBad = run({
      bubble: { x: 0, y: 0, w: 0, h: 100, background: 'not a color!!', padding: '1px; background:url(x)' },
      speech: { w: -5, maxH: 0, shadow: '<script>' },
    });
    assert.equal(bubbleBad.ok, false);
    const bAll = bubbleBad.errors.join('\n');
    assert.match(bAll, /bubble\.w 必须大于 0/);
    assert.match(bAll, /bubble\.background 颜色格式不对/);
    assert.match(bAll, /bubble\.padding 里不能出现/);
    assert.match(bAll, /speech\.w 必须大于 0/);
    assert.match(bAll, /speech\.maxH 必须大于 0/);
    assert.match(bAll, /speech\.shadow 里不能出现/);

    // behavior 指向不存在的表情：只提示，不拦
    const beh = run({ behavior: { idleSleepMs: 1000, expressions: { tool: 'nope', idle: 'default' } } });
    assert.equal(beh.ok, true, beh.errors.join('\n'));
    assert.match(beh.warnings.join('\n'), /behavior\.expressions\.tool 指向的表情「nope」不存在/);

    // 很老/很死的字段：只提示
    const legacy = run({ layers: { base: 'assets/base.png', tail: 'assets/base.png' } });
    assert.equal(legacy.ok, true);
    assert.match(legacy.warnings.join('\n'), /不认识的图层「tail」/);

    // 顶层必须是对象
    assert.equal(validatePetPack([], { dir: packDir, dirName: 'extra' }).ok, false);
    assert.equal(validatePetPack(null, { dir: packDir, dirName: 'extra' }).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 发现 / 优先级 / 刷新 ---------- */

test('pet diy：内置 example 始终在；用户包自动发现，index.json 动态合并', () => {
  const userDir = tmpDir();
  try {
    const reg0 = createPetPackRegistry({ userDir });
    let idx = reg0.index();
    assert.equal(idx.schema, 'whale-pet-packs/1');
    assert.equal(idx.default, 'example');
    assert.deepEqual(idx.packs.map((p) => p.id), ['example']);
    assert.equal(idx.packs[0].source, 'builtin');

    writePack(userDir, 'myfish', { name: '我的鱼' });
    const idx2 = reg0.index(); // 不手动 refresh：指纹变了自动重扫
    assert.deepEqual(idx2.packs.map((p) => p.id), ['example', 'myfish']);
    const fish = idx2.packs.find((p) => p.id === 'myfish');
    assert.equal(fish.name, '我的鱼');
    assert.equal(fish.source, 'user');
    assert.equal(idx2.default, 'example');

    // 文件读：用户包的文件能解析出来，越界被拒
    const file = reg0.packFile('myfish/assets/base.png');
    assert.ok(file && file.type === 'image/png' && file.body.length === 33);
    assert.equal(reg0.has('myfish'), true);
    assert.equal(reg0.packFile('myfish/../example/pet.json'), null);
    assert.equal(reg0.packFile('myfish/nope.png'), null);
    assert.equal(reg0.packFile('nope/pet.json'), null);

    // 改 name：不用重启/刷新，下一次 index() 就变
    writePack(userDir, 'myfish', { name: '改了名字的鱼' });
    assert.equal(reg0.index().packs.find((p) => p.id === 'myfish').name, '改了名字的鱼');

    // 显式 refresh 返回诊断
    const diag = reg0.refresh();
    assert.equal(diag.counts.user, 1);
    assert.equal(diag.counts.total, 2);
    assert.deepEqual(diag.errors, []);
  } finally {
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});

test('pet diy：用户同 id 覆盖内置（example 可被覆盖）；坏的覆盖包不顶掉内置 example', () => {
  const userDir = tmpDir();
  try {
    // 好包覆盖 example
    writePack(userDir, 'example', { name: '我的示例覆盖版' }, { 'assets/face.png': pngBytes(180, 180) });
    const reg = createPetPackRegistry({ userDir });
    const idx = reg.index();
    const ex = idx.packs.find((p) => p.id === 'example');
    assert.equal(ex.source, 'user');
    assert.equal(ex.name, '我的示例覆盖版');
    assert.equal(ex.overrides, true);
    assert.deepEqual(idx.packs.map((p) => p.id), ['example']);
    assert.equal(reg.packFile('example/pet.json').body.toString('utf8').includes('我的示例覆盖版'), true);
    // 用户覆盖后，文件从用户目录读（不是内置那几张）
    assert.deepEqual(reg.packFile('example/assets/face.png').body, pngBytes(180, 180));
    // 用户包缺的图不会回落到内置
    assert.equal(reg.packFile('example/assets/hand_left.png'), null);

    // 坏的覆盖包：example 还是内置的，且诊断里报出原因
    writePack(userDir, 'example', { name: '' });
    const cur = createPetPackRegistry({ userDir });
    const merged = cur.index();
    const ex2 = merged.packs.find((p) => p.id === 'example');
    assert.equal(ex2.source, 'builtin');
    assert.equal(ex2.name, EXAMPLE_RAW.name);
    const diag = cur.diagnostics();
    assert.equal(diag.counts.invalid, 1);
    assert.equal(diag.errors[0].source, 'user');
    assert.equal(diag.errors[0].id, 'example');
    assert.match(diag.errors[0].errors.join('\n'), /缺 name/);
    // 内置 example 的图还能读
    assert.ok(cur.packFile('example/assets/base.png'));
    // 原始内置文件没被改
    assert.ok(fs.existsSync(path.join(BUILTIN, 'example', 'pet.json')));
  } finally {
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});

test('pet diy：用户目录里没有 pet.json 的目录、坏 JSON、坏图都会进诊断（中文）', () => {
  const userDir = tmpDir();
  try {
    fs.mkdirSync(path.join(userDir, 'empty-dir'), { recursive: true });
    fs.mkdirSync(path.join(userDir, 'bad-json'), { recursive: true });
    fs.writeFileSync(path.join(userDir, 'bad-json', 'pet.json'), '{ not json', 'utf8');
    writePack(userDir, 'bad-img', { expressions: { default: 'assets/missing.png' } });
    writePack(userDir, 'ok-pack');

    const reg = createPetPackRegistry({ userDir });
    const idx = reg.index();
    assert.deepEqual(idx.packs.map((p) => p.id), ['example', 'ok-pack']);
    assert.equal(Array.isArray(idx.errors), true);
    const diag = reg.diagnostics();
    assert.equal(diag.counts.user, 1);
    assert.equal(diag.counts.invalid, 3);
    const byId = Object.fromEntries(diag.errors.map((e) => [e.id, e.errors.join('\n')]));
    assert.match(byId['empty-dir'], /没有 pet\.json/);
    assert.match(byId['bad-json'], /不是合法的 JSON/);
    assert.match(byId['bad-img'], /缺少图片文件 —— assets\/missing\.png/);
  } finally {
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});

test('pet diy：resolveUserPacksDir——默认 <dataDir>/pet-packs，配置可覆盖（相对按 dataDir 解析）', () => {
  const base = path.resolve('E:/some-data');
  assert.equal(resolveUserPacksDir({ dataDir: base, config: {} }), path.join(base, 'pet-packs'));
  assert.equal(resolveUserPacksDir({ dataDir: base, config: { pet: { userPacksDir: '' } } }), path.join(base, 'pet-packs'));
  assert.equal(resolveUserPacksDir({ dataDir: base, config: { pet: { userPacksDir: 'my-packs' } } }), path.join(base, 'my-packs'));
  const abs = path.resolve('E:/elsewhere/packs');
  assert.equal(resolveUserPacksDir({ dataDir: base, config: { pet: { userPacksDir: abs } } }), abs);
  assert.equal(resolveUserPacksDir({}), null);
});

/* ---------- 静态资源 + 路由 ---------- */

test('pet diy：petStaticFile 带 registry 时 index.json 动态生成、用户包优先、schema 仍走内置', () => {
  const userDir = tmpDir();
  try {
    writePack(userDir, 'myfish', { name: '我的鱼' });
    const registry = createPetPackRegistry({ userDir });

    const idx = petStaticFile('packs/index.json', { registry });
    assert.match(idx.type, /application\/json/);
    const parsed = JSON.parse(idx.body.toString('utf8'));
    assert.ok(parsed.packs.some((p) => p.id === 'myfish' && p.source === 'user'));
    assert.ok(parsed.packs.some((p) => p.id === 'example' && p.source === 'builtin'));
    assert.equal(parsed.default, 'example');

    assert.ok(petStaticFile('packs/myfish/assets/base.png', { registry }));
    assert.ok(petStaticFile('packs/example/assets/base.png', { registry }));
    assert.ok(petStaticFile('packs/pet.schema.json', { registry }));
    assert.equal(petStaticFile('packs/myfish/assets/base.png', { registry }).body.length, 33);
    assert.equal(petStaticFile('packs/myfish/../example/pet.json', { registry }), null);
    assert.equal(petStaticFile('packs/../../package.json', { registry }), null);
    assert.equal(petStaticFile('nope.txt', { registry }), null);

    // 不带 registry 时保持原样（内置 index.json）
    const plain = JSON.parse(petStaticFile('packs/index.json').body.toString('utf8'));
    assert.deepEqual(plain.packs.map((p) => p.id), ['example']);
  } finally {
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});

test('pet diy：路由——/pet/static/packs、/pet/packs、/api/pet/packs 与 refresh', async () => {
  const { app, dir, cleanup } = makeApp();
  try {
    writePack(path.join(dir, 'pet-packs'), 'diy', { name: 'DIY 小鱼' });
    let handler = null;
    const fakeCtx = {
      inject(names, cb) {
        cb({ effect(fn) { fn(); }, webServer: { register(route) { handler = route.handler; return () => {}; } } });
      },
    };
    const stop = registerDshRoutes(fakeCtx, app, null);
    assert.equal(typeof handler, 'function');

    // 动态 index.json：带用户包
    const r1 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/static/packs/index.json'), r1);
    assert.equal(r1.status, 200);
    const idx = JSON.parse(r1.chunks.join(''));
    assert.ok(idx.packs.some((p) => p.id === 'diy'));
    assert.ok(idx.packs.some((p) => p.id === 'example'));

    // 用户包的图能读
    const r2 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/static/packs/diy/assets/base.png'), r2);
    assert.equal(r2.status, 200);
    assert.match(r2.headers['content-type'], /image\/png/);

    // 诊断接口
    const r3 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/packs'), r3);
    assert.equal(r3.status, 200);
    const d3 = JSON.parse(r3.chunks.join(''));
    assert.equal(d3.ok, true);
    assert.equal(d3.data.counts.user, 1);
    assert.equal(d3.data.dirs.user, path.join(path.resolve(dir), 'pet-packs'));

    // 写操作要 x-guizhou-request: 1
    const r4 = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/api/pet/packs/refresh', 'POST'), r4);
    assert.equal(r4.status, 403);

    // 加一个新包后 POST refresh（走 handleApi，和路由 /api/* 同一入口）
    writePack(path.join(dir, 'pet-packs'), 'late');
    const d5 = await handleApi({ app, method: 'POST', url: new URL('http://x/api/pet/packs/refresh'), body: {} });
    assert.equal(d5.counts.user, 2);

    // GET /api/pet/packs
    const d6 = await handleApi({ app, method: 'GET', url: new URL('http://x/api/pet/packs') });
    assert.equal(d6.counts.total, 3);
    assert.ok(d6.packs.some((p) => p.id === 'late' && p.source === 'user'));

    stop();
  } finally {
    cleanup();
  }
});

/* ---------- schema 文件 ---------- */

test('pet diy：pet.schema.json 包含 DIY 字段（hit/motion/displayScale/body/sprites/desk），example 包满足必填', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(BUILTIN, 'pet.schema.json'), 'utf8'));
  for (const key of ['id', 'name', 'canvas', 'layers', 'expressions', 'bubble', 'speech', 'behavior', 'body', 'hit', 'motion', 'displayScale', 'sprites']) {
    assert.ok(schema.properties[key], `schema 缺 ${key}`);
  }
  assert.ok(schema.properties.layers.properties.desk, 'layers 应支持 desk');
  assert.ok(schema.definitions.rect, 'schema 应有 rect 定义');
  for (const key of schema.required) assert.ok(key in EXAMPLE_RAW, `example 缺必填字段 ${key}`);
  assert.equal(EXAMPLE_RAW.schema, PET_PACK_SCHEMA);
  assert.equal(BUILTIN_PACKS_DIR, BUILTIN);
});
