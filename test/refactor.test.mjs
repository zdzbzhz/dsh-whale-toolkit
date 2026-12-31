import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { makeApp } from './_helper.mjs';
import { DEFAULT_CONFIG, EDITABLE_KEYS, normalizeConfig, cloneDefaults } from '../src/config.js';
import { CONFIG_MANIFEST, schemaForModule, settingsFields } from '../src/config-manifest.js';
import { handleApi } from '../src/ui/settings-server.js';

test('配置单一来源：manifest 派生默认值/白名单/schema/两套设置页字段，API 可查到', async () => {
  // 默认值
  assert.equal(DEFAULT_CONFIG.recall.readbackMaxChars, 4600);
  assert.equal(DEFAULT_CONFIG.memory.sessionSwitch.defaultOn, true);
  assert.equal(DEFAULT_CONFIG.memory.sessionSwitch.sessions && Object.keys(DEFAULT_CONFIG.memory.sessionSwitch.sessions).length, 0);
  // 白名单派生
  for (const key of ['memory.sessionSwitch', 'memory.sessionSwitch.defaultOn', 'recall.todayDir', 'memory.indexPlacement', 'tools.enabled', 'mood.enabled']) {
    assert.ok(EDITABLE_KEYS.includes(key), `EDITABLE_KEYS 缺 ${key}`);
  }
  assert.equal(new Set(EDITABLE_KEYS).size, EDITABLE_KEYS.length, 'EDITABLE_KEYS 不应重复');
  // 模块 configSchema 派生
  assert.deepEqual(schemaForModule('recall').maxSnippets, { type: 'number', default: 4 });
  assert.deepEqual(schemaForModule('session').readbackTurns, { type: 'number', default: 6 });
  assert.deepEqual(schemaForModule('retrieval').halfLifeDays, { type: 'number', default: 45 });
  assert.deepEqual(schemaForModule('tools'), { enabled: { type: 'boolean', default: true } });
  // 两套设置页字段同源
  const panel = settingsFields('panel');
  const page = settingsFields('page');
  for (const fields of [panel, page]) {
    const today = fields.find((f) => f.key === 'recall.todayDir');
    assert.ok(today, 'todayDir 应出现在设置页');
    assert.equal(fields.find((f) => f.key === 'memory.indexPlacement').restart, false, '主题索引位置保存即热生效');
    assert.equal(fields.find((f) => f.key === 'tools.enabled').restart, false, '模型工具开关保存即热生效');
    assert.equal(fields.find((f) => f.key === 'recall.todayDir').type, 'str');
  }
  assert.equal(panel.find((f) => f.key === 'memory.sessionSwitch.defaultOn').type, 'bool');
  // 默认值从 manifest 来的：改 manifest 就是改全部（跑一遍再还原）
  const entry = CONFIG_MANIFEST.find((e) => e.key === 'recall.maxSnippets');
  const old = entry.def;
  entry.def = 7;
  try {
    const fresh = normalizeConfig(cloneDefaults());
    delete fresh.recall.maxSnippets;
    normalizeConfig(fresh);
    assert.equal(fresh.recall.maxSnippets, 7, 'normalizeConfig 缺值时必须用 manifest 的默认值');
  } finally {
    entry.def = old;
  }
  // API
  const { app, cleanup } = makeApp();
  try {
    const res = await handleApi({ app, method: 'GET', url: new URL('http://x/api/settings-schema'), body: {} });
    assert.ok(Array.isArray(res.panel) && Array.isArray(res.page));
    assert.ok(res.panel.some((f) => f.key === 'recall.todayDir'));
  } finally {
    cleanup();
  }
  // 两个 UI 不再各自抄一份字段表，而是从接口取
  const client = fs.readFileSync('client.js', 'utf8');
  const html = ['settings.html', 'settings.js', 'settings.css'].map((f) => fs.readFileSync(path.join('src/ui', f), 'utf8')).join('\n');
  assert.ok(!client.includes('SETTINGS_ENTRIES'), 'client 不应再有手抄字段表');
  assert.match(client, /\/api\/settings-schema/);
  assert.ok(!html.includes('const FIELDS ='), '独立页不应再有手抄字段表');
  assert.match(html, /\/api\/settings-schema/);
});

test('字符串布尔配置归一化：injectCore / mood.enabled = "false" → false', () => {
  const cfg = cloneDefaults();
  cfg.memory.injectCore = 'false';
  cfg.memory.injectIndex = '0';
  cfg.mood.enabled = 'off';
  cfg.recall.enabled = 'false';
  normalizeConfig(cfg);
  assert.equal(cfg.memory.injectCore, false);
  assert.equal(cfg.memory.injectIndex, false);
  assert.equal(cfg.mood.enabled, false);
  assert.equal(cfg.recall.enabled, false);
});

test('P1-6 停用依赖再启用：被连带停掉的 mood / auto-memory 跟着回来', () => {
  const { app, cleanup } = makeApp();
  try {
    assert.ok(app.get('mood'));
    assert.ok(app.get('autoMemory'));
    app.setModuleEnabled('memory', false);
    assert.equal(app.get('memory'), null);
    assert.equal(app.get('mood'), null, 'mood 依赖 memory，应被连带停用');
    assert.equal(app.get('autoMemory'), null, 'auto-memory 依赖 memory，应被连带停用');

    app.setModuleEnabled('memory', true);
    assert.ok(app.get('memory'));
    assert.ok(app.get('mood'), 'memory 回来之后 mood 应自动恢复');
    assert.ok(app.get('autoMemory'), 'memory 回来之后 auto-memory 应自动恢复');
    const list = app.registry.list();
    for (const id of ['memory', 'mood', 'auto-memory']) {
      assert.equal(list.find((m) => m.id === id).state, 'started', `${id} 应 started`);
    }
    // 恢复后的服务真的能用（不是空壳）
    const r = app.get('mood').record({ ownerId: 'local', emotion: '开心', intensity: 'small', event: '自动恢复后的一件小事', reason: '' });
    assert.equal(r.applied, true);
  } finally {
    cleanup();
  }
});

test('readOnly 守卫：memory 写方法抛只读、mood 不写记录/behavior 文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-ro-write-'));
  const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } }, readOnly: true });
  try {
    app.init();
    assert.throws(() => app.get('memory').remember({ ownerId: 'local', text: 'x' }), /只读模式/);
    assert.throws(() => app.get('memory').setNow('local', 'x'), /只读模式/);
    assert.equal(app.get('mood').record({ emotion: '开心', event: 'x' }).reason, 'readonly');
    assert.throws(() => app.get('mood').setValue('local', '开心', 5), /只读模式/);
    assert.equal(app.get('mood').writeBehaviorFile(), null);
    assert.deepEqual(fs.readdirSync(dir), [], '只读模式不应产生任何文件');
  } finally {
    app.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persona.syncFromDisk：只改 frontmatter description 也会同步并升版本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-persona-desc-'));
  const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
  app.init();
  try {
    const persona = app.get('persona');
    persona.save({ id: 'd1', name: '描述卡', body: '# 描述卡', description: '旧描述' });
    const file = path.join(dir, 'personas', 'd1.md');
    const raw = fs.readFileSync(file, 'utf8');
    assert.match(raw, /description: 旧描述/);
    fs.writeFileSync(file, raw.replace('description: 旧描述', 'description: 新描述'), 'utf8');
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(file, later, later);
    const card = persona.get('d1');
    assert.equal(card.description, '新描述');
    assert.equal(card.version, 2);
  } finally {
    app.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recall.noteOk 节流：同一结果连续 render 不重复写 status.json', () => {
  const { app, cleanup } = makeApp();
  try {
    const injector = app.get('recall');
    const s = { id: 's-throttle', header: {} };
    injector.onInboxClaimed({ agent: { session: s }, message: { content: [{ type: 'text', text: '读回' }], source: { kind: 'user' } }, turn: 1 });
    injector.render({ session: s });
    const first = injector._statusWrittenAt;
    assert.ok(first > 0);
    injector.render({ session: s });
    assert.equal(injector._statusWrittenAt, first, '相同结果 5 秒内不应再同步写 status.json');
  } finally {
    cleanup();
  }
});

test('token 头与面板作用域：client / 独立页都带 x-guizhou-token，保存只采自己面板的字段', () => {
  const client = fs.readFileSync('client.js', 'utf8');
  const html = ['settings.html', 'settings.js', 'settings.css'].map((f) => fs.readFileSync(path.join('src/ui', f), 'utf8')).join('\n');
  for (const src of [client, html]) {
    assert.match(src, /x-guizhou-token/);
    assert.match(src, /function currentToken\(/);
  }
  assert.match(client, /data-gz-form/);
  assert.match(client, /\[data-gz-form="\$\{formId\}"\] \[data-gz-key\]/);
  assert.match(html, /新建人格核心需要先填 id/);
  assert.match(client, /新建人格核心需要先填 id/);
});
