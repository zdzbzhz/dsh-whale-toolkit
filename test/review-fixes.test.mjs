import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { makeApp } from './_helper.mjs';
import { normalizeConfig, cloneDefaults } from '../src/config.js';
import { sessionSwitchState } from '../src/services/memory-switch.js';
import { listDbBackups } from '../src/storage/recovery.js';

function fakeCtx() {
  const sections = new Map();
  const contexts = new Map();
  const tools = new Map();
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
          register(d) {
            tools.set(d.name, d);
            return () => tools.delete(d.name);
          },
        };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
  };
  return { ctx, sections, contexts, tools };
}

test('updateSettings: applied 只算白名单写进去的 key；sessionSwitch.defaultOn 可保存并生效', () => {
  const { app, cleanup } = makeApp();
  try {
    const res = app.updateSettings({ 'recall.maxSnippets': 6, 'evil.key': 1 });
    assert.deepEqual(res.applied, ['recall.maxSnippets']);
    assert.deepEqual(res.fileKeys, ['recall.maxSnippets']);
    assert.equal(app.config.recall.maxSnippets, 6);

    const res2 = app.updateSettings({ 'memory.sessionSwitch.defaultOn': false });
    assert.deepEqual(res2.applied, ['memory.sessionSwitch.defaultOn']);
    assert.ok(res2.fileKeys.some((k) => k.startsWith('memory.sessionSwitch')));
    assert.equal(app.config.memory.sessionSwitch.defaultOn, false);
    assert.equal(sessionSwitchState(app.config, '未单独设置的会话'), false);
    // 没被白名单接受的键不报告、不落地
    const res3 = app.updateSettings({ 'memory.sessionSwitch.defaultOn': true, 'dataDir': 'C:/elsewhere', nope: 1 });
    assert.deepEqual(res3.applied, ['memory.sessionSwitch.defaultOn']);
    assert.equal(app.config.dataDir, app.dataDir);
  } finally {
    cleanup();
  }
});

test('热更新：memory.injectCore / memory.injectIndex / persona.inject 改完即时生效', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-hot-'));
  const fake = fakeCtx();
  const app = createApp({ ctx: fake.ctx, config: { dataDir: dir, settingsUi: { enabled: false } } });
  app.init();
  const agent = { session: { id: 's-hot', header: {} } };
  try {
    app.get('memory').remember({ ownerId: 'local', topic: '称呼', text: '以后叫我老板' });
    app.get('memory').setCore('local', '# 核心\n\n- 规矩一');

    assert.match(fake.contexts.get('guizhou:memory-index').text({ agent }), /称呼/);
    assert.match(fake.sections.get('guizhou:memory-core').text({ agent }), /规矩一/);
    assert.match(fake.sections.get('guizhou:persona').text({ agent }), /人格核心/);

    app.updateSettings({ 'memory.injectIndex': false });
    assert.equal(fake.contexts.get('guizhou:memory-index').text({ agent }), '');
    app.updateSettings({ 'memory.injectIndex': true });
    assert.match(fake.contexts.get('guizhou:memory-index').text({ agent }), /称呼/);

    app.updateSettings({ 'memory.injectCore': false });
    assert.equal(fake.sections.get('guizhou:memory-core').text({ agent }), '');
    app.updateSettings({ 'memory.injectCore': true });
    assert.match(fake.sections.get('guizhou:memory-core').text({ agent }), /规矩一/);

    app.updateSettings({ 'persona.inject': false });
    assert.equal(fake.sections.get('guizhou:persona').text({ agent }), '');
    app.updateSettings({ 'persona.inject': true });
    assert.match(fake.sections.get('guizhou:persona').text({ agent }), /人格核心/);
  } finally {
    app.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('热更新：privacy.blocklist* 立即生效（同一个清单实例原地重配）', () => {
  const { app, cleanup } = makeApp();
  try {
    const bl = app.blocklist;
    assert.equal(bl.sessionBlocked('session-secret-x'), false);
    app.updateSettings({ 'privacy.blocklistSessions': ['session-secret'], 'privacy.blocklistDates': ['2026-11-23'] });
    assert.equal(bl.sessionBlocked('session-secret-x'), true);
    assert.equal(bl.dayBlocked(Date.parse('2026-11-23T12:00:00+08:00')), true);
    app.updateSettings({ 'privacy.blocklistSessions': [], 'privacy.blocklistDates': [] });
    assert.equal(bl.sessionBlocked('session-secret-x'), false);
  } finally {
    cleanup();
  }
});

test('readOnly 应用：不建目录/不建库/不写行为文件，服务仍可读', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-ro-'));
  const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } }, readOnly: true });
  try {
    app.init();
    assert.deepEqual(fs.readdirSync(dir), [], 'readOnly 初始化不应在 dataDir 写任何东西');
    assert.equal(fs.existsSync(path.join(dir, 'guizhou.sqlite')), false);
    assert.ok(app.get('memory'));
    assert.equal(app.get('memory').stats().active, 0);
  } finally {
    app.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persona.save 不传 description 时保留旧描述；normalizeConfig 把非对象段重置为 {}', () => {
  const { app, cleanup } = makeApp();
  try {
    const persona = app.get('persona');
    persona.save({ id: 'c1', name: '甲', body: '# 甲', description: '说明A' });
    persona.save({ id: 'c1', name: '甲', body: '# 甲改', note: 'update' });
    assert.equal(persona.get('c1').description, '说明A');
    persona.save({ id: 'c1', name: '甲', body: '# 甲再改', description: '说明B' });
    assert.equal(persona.get('c1').description, '说明B');
  } finally {
    cleanup();
  }
  const cfg = cloneDefaults();
  cfg.recall = '坏的';
  cfg.memory = 3;
  cfg.persona = [];
  cfg.llm = null;
  cfg.settingsUi = 'bad';
  cfg.mood = 7;
  normalizeConfig(cfg);
  for (const key of ['recall', 'memory', 'persona', 'llm', 'settingsUi', 'mood']) {
    assert.equal(typeof cfg[key], 'object', key);
    assert.ok(cfg[key] && !Array.isArray(cfg[key]), key);
  }
  // 坏段回落到默认值，关键开关不能变 undefined
  assert.equal(cfg.recall.enabled, true);
  assert.equal(cfg.recall.readbackMaxChars, 4600);
  assert.equal(cfg.recall.maxSnippets, 4);
  assert.equal(cfg.memory.injectCore, true);
  assert.equal(cfg.memory.injectIndex, true);
  assert.equal(cfg.memory.sessionSwitch.defaultOn, true);
  assert.equal(cfg.persona.inject, true);
  assert.equal(cfg.llm.autoExpand, true);
  assert.equal(cfg.settingsUi.enabled, true);
  assert.equal(cfg.settingsUi.port, 4390);
  assert.equal(cfg.mood.enabled, true);
  assert.equal(cfg.tools.enabled, true);
});

test('备份列表正则认冲突后缀；面板 /api/mood/event 调用形状正确', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-bak-'));
  try {
    fs.writeFileSync(path.join(dir, 'guizhou-20261227-120000.sqlite'), '');
    fs.writeFileSync(path.join(dir, 'guizhou-20261227-120000-1.sqlite'), '');
    fs.writeFileSync(path.join(dir, 'guizhou-bad.sqlite'), '');
    const list = listDbBackups(dir).map((p) => path.basename(p)).sort();
    assert.deepEqual(list, ['guizhou-20261227-120000-1.sqlite', 'guizhou-20261227-120000.sqlite']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const client = fs.readFileSync(path.resolve('client.js'), 'utf8');
  assert.match(client, /request\('\/api\/mood\/event', \{ body: \{ \.\.\.body, ownerId: owner \} \}\)/);
});
