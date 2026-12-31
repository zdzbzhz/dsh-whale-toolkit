import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from './_helper.mjs';
import { handleApi } from '../src/ui/settings-server.js';
import { validatePetPack } from '../src/services/pet-packs.js';
import {
  mapPetInteraction,
  recordPetInteraction,
  validatePetSay,
  clearPetInteractState,
  PET_INTERACT_WINDOW_MS,
} from '../src/services/pet-interact.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN = path.join(ROOT, 'web', 'pet', 'packs');
const EXAMPLE_RAW = JSON.parse(fs.readFileSync(path.join(BUILTIN, 'example', 'pet.json'), 'utf8'));
const MASTER = 'onebot-private-3284423778-my39x6s7';
const CHILD = 'session-3c17ca6b-bfb4-4b10-9f9b-bdb7ffdaa78b';

/* ---------- 纯逻辑：互动 → 情绪映射 ---------- */

test('pet interact：poke 按连击数 + 部位映射；double / drag / hover 映射', () => {
  const m = (patch) => mapPetInteraction({ action: 'poke', streak: 1, region: 'other', ...patch });

  // 1–2 下：头/脸 → 害羞，身体 → 开心，尾巴 → 炸毛，其它 → 好奇（都是小事）
  assert.deepEqual([m({ region: 'head' }).emotion, m({ region: 'head' }).intensity], ['害羞', 'small']);
  assert.deepEqual([m({ region: 'body' }).emotion, m({ region: 'body' }).intensity], ['开心', 'small']);
  assert.deepEqual([m({ region: 'tail' }).emotion, m({ region: 'tail' }).intensity], ['炸毛', 'small']);
  assert.deepEqual([m({ region: 'other' }).emotion, m({ region: 'other' }).intensity], ['好奇', 'small']);
  assert.equal(m({ region: 'weird' }).emotion, '好奇', '不认识的部位按 other');
  assert.equal(m({ streak: undefined }).emotion, '好奇', '没给 streak 按 1 下');
  assert.equal(m({ streak: 2, region: 'head' }).emotion, '害羞');
  assert.equal(m({ streak: 2, region: 'head' }).intensity, 'small');

  // 3–4 下：害羞（大事）；≥5 下：炸毛（大事）
  assert.equal(m({ streak: 3, region: 'body' }).emotion, '害羞');
  assert.equal(m({ streak: 3, region: 'body' }).intensity, 'big');
  assert.equal(m({ streak: 4, region: 'tail' }).emotion, '害羞');
  assert.equal(m({ streak: 5, region: 'head' }).emotion, '炸毛');
  assert.equal(m({ streak: 9, region: 'head' }).intensity, 'big');

  // 事件文案
  const p3 = m({ streak: 3, region: 'head' });
  assert.equal(p3.event, '被戳了（连击 3 下，戳在脸上）');
  assert.equal(p3.reason, '被连续戳了好几下');
  assert.match(m({ streak: 1, region: 'head' }).event, /戳在脸上/);
  assert.match(m({ streak: 5, region: 'tail' }).event, /连击 5 下，戳在尾巴上/);

  // double → 开心（小事）；drag → 委屈（小事）；hover / 不认识 → 不记
  assert.deepEqual([mapPetInteraction({ action: 'double' }).emotion, mapPetInteraction({ action: 'double' }).intensity], ['开心', 'small']);
  assert.deepEqual([mapPetInteraction({ action: 'drag' }).emotion, mapPetInteraction({ action: 'drag' }).intensity], ['委屈', 'small']);
  assert.equal(mapPetInteraction({ action: 'hover', region: 'head' }), null);
  assert.equal(mapPetInteraction({ action: 'wave' }), null);
});

/* ---------- 记录 + 30 秒防刷（内存表，用假时钟） ---------- */

test('pet interact：recordPetInteraction 写 source=pet 的事件；同 owner 同 action 30 秒内只记 1 条', () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    clearPetInteractState(mood);
    const t0 = 1_800_000_000_000;

    const a = recordPetInteraction({ mood, input: { action: 'poke', streak: 1, region: 'head' }, ownerId: 'local', sessionId: 'sess-1', now: t0 });
    assert.equal(a.recorded, true);
    assert.equal(a.emotion, '害羞');
    assert.equal(a.intensity, 'small');
    assert.ok(a.state && typeof a.state === 'object', '回 state 给前端做反应');
    assert.equal(a.state.energy, '一般');

    let evs = mood.events('local', 10);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].source, 'pet');
    assert.equal(evs[0].action, 'event');
    assert.equal(evs[0].emotion, '害羞');
    assert.equal(evs[0].intensity, 'small');
    assert.equal(evs[0].event, '被戳了（戳在脸上）');
    assert.equal(evs[0].reason, '被戳了戳脸');
    assert.equal(evs[0].sessionId, 'sess-1');

    // 10 秒后又戳（同 action）：不记，但照样回 state
    const b = recordPetInteraction({ mood, input: { action: 'poke', streak: 1, region: 'head' }, ownerId: 'local', now: t0 + 10_000 });
    assert.equal(b.recorded, false);
    assert.match(b.reason, /30 秒/);
    assert.ok(b.state && typeof b.state === 'object');
    assert.equal(mood.events('local', 10).length, 1, '防刷期间不新增事件');

    // 同一个 30 秒窗口里换个 action（double）→ 照记
    const c = recordPetInteraction({ mood, input: { action: 'double' }, ownerId: 'local', now: t0 + 11_000 });
    assert.equal(c.recorded, true);
    assert.equal(c.emotion, '开心');
    assert.equal(mood.events('local', 10).length, 2);

    // 另一个 owner 不受影响
    const other = recordPetInteraction({ mood, input: { action: 'poke', streak: 1, region: 'head' }, ownerId: 'other-owner', now: t0 + 12_000 });
    assert.equal(other.recorded, true);

    // 满 30 秒后可再记；换 streak 避免 mood 自己的同句去重
    const d = recordPetInteraction({ mood, input: { action: 'poke', streak: 3, region: 'head' }, ownerId: 'local', now: t0 + PET_INTERACT_WINDOW_MS });
    assert.equal(d.recorded, true);
    assert.equal(d.emotion, '害羞');
    assert.equal(d.intensity, 'big');

    // 同一句事件（同 streak/region）mood 自己会去重 → recorded:false（即使过了 30 秒）
    const e = recordPetInteraction({ mood, input: { action: 'poke', streak: 3, region: 'head' }, ownerId: 'local', now: t0 + 5 * PET_INTERACT_WINDOW_MS });
    assert.equal(e.recorded, false);
    assert.match(e.reason, /去重/);

    // hover 不记
    const h = recordPetInteraction({ mood, input: { action: 'hover', region: 'head' }, ownerId: 'local', now: t0 + 99_000 });
    assert.equal(h.recorded, false);
    assert.ok(h.state);

    // 情绪模块关着：不记、不抛错
    mood.config.enabled = false;
    clearPetInteractState(mood);
    const off = recordPetInteraction({ mood, input: { action: 'double' }, ownerId: 'local', now: t0 + 100_000 });
    assert.equal(off.recorded, false);
    assert.match(off.reason, /情绪模块关着/);
  } finally {
    cleanup();
  }
});

test('pet interact：POST /api/pet/interact 走 handleApi；没情绪模块不抛错，未知动作 400', async () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    clearPetInteractState(mood);
    const url = new URL('http://127.0.0.1:4390/api/pet/interact');
    const post = (body, a = app) => handleApi({ app: a, method: 'POST', url, body });

    const r1 = await post({ action: 'poke', streak: 1, region: 'tail' });
    assert.equal(r1.recorded, true);
    assert.equal(r1.emotion, '炸毛');
    assert.ok(r1.state);

    const r2 = await post({ action: 'poke', streak: 1, region: 'tail' });
    assert.equal(r2.recorded, false);
    assert.ok(r2.state, '没记也回 state');

    const r3 = await post({ action: 'hover', region: 'head' });
    assert.equal(r3.recorded, false);

    const r4 = await post({ action: 'double' });
    assert.equal(r4.recorded, true);
    assert.equal(r4.emotion, '开心');

    await assert.rejects(() => post({ action: 'wave' }), /不认识的动作/);

    // 情绪模块没启用（app.get('mood') = null）：200 + recorded:false，不抛错
    const stub = { get: () => null, config: { ownerId: 'local' } };
    const noMood = await handleApi({ app: stub, method: 'POST', url, body: { action: 'poke' } });
    assert.deepEqual(noMood, { recorded: false, reason: '情绪模块未启用' });
  } finally {
    cleanup();
  }
});

/* ---------- 输入框发话 ---------- */

test('pet say：validatePetSay 校验 1..2000 字；POST /api/pet/say 发给 sessionId / 空则取当前会话', async () => {
  assert.throws(() => validatePetSay('   '), /空的/);
  assert.throws(() => validatePetSay(null), /空的/);
  assert.throws(() => validatePetSay('x'.repeat(2001)), /太长/);
  assert.equal([...validatePetSay('x'.repeat(2000))].length, 2000);
  assert.equal(validatePetSay('  你好呀  '), '你好呀');

  const { app, cleanup } = makeApp();
  try {
    const calls = [];
    app.host = {
      service: (name) =>
        name === 'sessionController'
          ? {
              async list() {
                return {
                  items: [
                    { sessionId: 'sub-1', running: true, blank: false, origin: 'subagent', parentSessionId: 's1', updatedAt: 500 },
                    { sessionId: 's1', running: true, blank: false, updatedAt: 400 },
                    { sessionId: 's2', running: false, blank: false, updatedAt: 900 },
                    { sessionId: 's3', running: false, blank: true, updatedAt: 999 },
                  ],
                };
              },
              async prompt(request, signal) {
                calls.push({ request, hasSignal: !!signal });
                return { accepted: true };
              },
            }
          : null,
    };
    const url = new URL('http://127.0.0.1:4390/api/pet/say');
    const post = (body) => handleApi({ app, method: 'POST', url, body });

    // 空 / 超长 → 抛错（HTTP 400）
    await assert.rejects(() => post({ text: '  ' }), /空的/);
    await assert.rejects(() => post({ text: 'a'.repeat(2001) }), /太长/);
    assert.equal(calls.length, 0);

    // 指定 sessionId → 直接发（queue）
    const r1 = await post({ text: '  在吗  ', sessionId: 'sess-abc' });
    assert.equal(r1.ok, true);
    assert.equal(r1.sessionId, 'sess-abc');
    assert.equal(r1.mode, 'queue');
    assert.equal(r1.accepted, true);
    assert.match(r1.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.sessionId, 'sess-abc');
    assert.equal(calls[0].request.mode, 'queue');
    assert.deepEqual(calls[0].request.content, [{ type: 'text', text: '在吗' }]);
    assert.equal(calls[0].request.requestId, r1.requestId);
    assert.equal(calls[0].request.clientTimeZone, 'Asia/Shanghai');
    assert.equal(calls[0].hasSignal, true);

    // 不给 sessionId → 从 controller.list 取当前会话（优先 running、非子代理、非空白）
    const r2 = await post({ text: '先停一下', mode: 'steer' });
    assert.equal(r2.ok, true);
    assert.equal(r2.sessionId, 's1');
    assert.equal(r2.mode, 'steer');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].request.sessionId, 's1');
    assert.equal(calls[1].request.mode, 'steer');
    assert.equal(calls[1].request.content[0].text, '先停一下');

    // 宿主没有 sessionController.prompt → 明确报错（不抛 500）
    app.host = { service: () => null };
    const r4 = await post({ text: '喂', sessionId: 'sess-x' });
    assert.equal(r4.ok, false);
    assert.match(r4.error, /宿主不支持往会话发消息/);
    assert.equal(calls.length, 2);

    // sessionId 空、list 也拿不到当前会话 → 明确报错
    app.host = { service: () => ({ list: async () => ({ items: [] }), prompt: async () => ({ accepted: true }) }) };
    const r5 = await post({ text: '喂' });
    assert.equal(r5.ok, false);
    assert.match(r5.error, /没有指定会话（缺少 sessionId）/);

    // prompt 抛错 → { ok:false, error }，不抛 500
    app.host = { service: () => ({ prompt: async () => { throw new Error('box full'); } }) };
    const r6 = await post({ text: '喂', sessionId: 'sess-x' });
    assert.equal(r6.ok, false);
    assert.match(r6.error, /发送失败：box full/);

    // 没装 host（app.host = null）→ 明确报错
    app.host = null;
    const r7 = await post({ text: '喂', sessionId: 'sess-x' });
    assert.equal(r7.ok, false);
    assert.match(r7.error, /宿主不支持往会话发消息/);
  } finally {
    cleanup();
  }
});

/* ---------- 形象包 reactions 浅校验 ---------- */

test('pet pack：reactions 可选；expr / lines 合法通过，不合法给中文报错，表情不存在只提示', () => {
  const run = (patch) => validatePetPack({ ...EXAMPLE_RAW, ...patch }, { dir: path.join(BUILTIN, 'example'), dirName: 'example' });

  // 不写 reactions：照旧通过；写了合法的也通过
  assert.equal(run({ reactions: undefined }).ok, true);
  const good = run({
    reactions: {
      expr: { poke: 'shy', double: 'happy', drag: 'angry' },
      lines: { poke: ['别戳啦', '好痒'], poke3: ['再戳我要生气了'], double: ['诶嘿'] },
    },
  });
  assert.equal(good.ok, true, good.errors.join('\n'));
  assert.deepEqual(good.errors, []);
  assert.deepEqual(good.warnings, []);

  // 不是对象
  assert.match(run({ reactions: 'x' }).errors.join('\n'), /reactions 必须是对象/);
  assert.match(run({ reactions: [] }).errors.join('\n'), /reactions 必须是对象/);

  // 不认识的字段只提示
  const unknown = run({ reactions: { expr: { poke: 'shy' }, extra: 1 } });
  assert.equal(unknown.ok, true);
  assert.match(unknown.warnings.join('\n'), /reactions 里有不认识的字段「extra」/);

  // expr：必须对象；值为字符串；指向不存在的表情只 warning（和行为映射同风格）
  assert.match(run({ reactions: { expr: 'shy' } }).errors.join('\n'), /reactions\.expr 必须是对象/);
  assert.match(run({ reactions: { expr: { poke: 123 } } }).errors.join('\n'), /reactions\.expr\.poke 必须是表情名/);
  assert.match(run({ reactions: { expr: { '1bad': 'shy' } } }).errors.join('\n'), /reactions\.expr 的字段名「1bad」不合法/);
  const missingExpr = run({ reactions: { expr: { poke: 'nope' } } });
  assert.equal(missingExpr.ok, true, '表情不存在只提示不拦');
  assert.match(missingExpr.warnings.join('\n'), /reactions\.expr\.poke 指向的表情「nope」不存在，会回落到 default/);

  // lines：必须对象；类别名只许小写字母/数字/下划线；值为字符串数组；每句 ≤200 字；每类 ≤30 句
  assert.match(run({ reactions: { lines: 'hi' } }).errors.join('\n'), /reactions\.lines 必须是对象/);
  assert.match(run({ reactions: { lines: { poke: 'hi' } } }).errors.join('\n'), /reactions\.lines\.poke 必须是字符串数组/);
  assert.match(run({ reactions: { lines: { Poke: ['a'] } } }).errors.join('\n'), /reactions\.lines 的类别名「Poke」不合法/);
  assert.match(run({ reactions: { lines: { 'poke-1': ['a'] } } }).errors.join('\n'), /reactions\.lines 的类别名「poke-1」不合法/);
  assert.match(run({ reactions: { lines: { poke: ['ok', 2] } } }).errors.join('\n'), /reactions\.lines\.poke\[1\] 必须是字符串/);
  assert.match(run({ reactions: { lines: { poke: ['x'.repeat(201)] } } }).errors.join('\n'), /reactions\.lines\.poke\[0\] 太长了（现在 201 字，最多 200 字）/);
  assert.match(run({ reactions: { lines: { poke: new Array(31).fill('哈') } } }).errors.join('\n'), /reactions\.lines\.poke 最多 30 句（现在 31 句）/);
  // 边界：200 字 / 30 句可以
  assert.equal(run({ reactions: { lines: { poke: ['x'.repeat(200)] } } }).ok, true);
  assert.equal(run({ reactions: { lines: { poke: new Array(30).fill('哈') } } }).ok, true);
});

test('pet pack：reactions 随原文件发给前端（/pet/static 的 pet.json 是原样读盘，不做归一化）', async () => {
  const { app, cleanup } = makeApp();
  try {
    // 直接用注册表读内置 example 的 pet.json：字节与磁盘一致（reactions 写没写都原样）
    const { petStaticFile } = await import('../src/ui/dsh-routes.js');
    const { createPetPackRegistry } = await import('../src/services/pet-packs.js');
    const registry = createPetPackRegistry({ userDir: null });
    const file = petStaticFile('packs/example/pet.json', { registry });
    assert.ok(file, 'example/pet.json 能读到');
    const parsed = JSON.parse(file.body.toString('utf8'));
    assert.equal(parsed.schema, EXAMPLE_RAW.schema);
    assert.deepEqual(parsed.expressions, EXAMPLE_RAW.expressions);
    // 校验只读 raw、不改 raw：validatePetPack 前后对象不变
    const before = JSON.stringify(EXAMPLE_RAW);
    validatePetPack(EXAMPLE_RAW, { dir: path.join(BUILTIN, 'example'), dirName: 'example' });
    assert.equal(JSON.stringify(EXAMPLE_RAW), before);
  } finally {
    cleanup();
  }
});
