import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { makeApp } from './_helper.mjs';

test('app: 内置模块全部启动，默认人格核心已生成', () => {
  const { app, cleanup } = makeApp();
  try {
    const modules = app.registry.list();
    for (const id of ['storage', 'persona', 'session', 'retrieval', 'memory', 'recall', 'tools']) {
      const m = modules.find((x) => x.id === id);
      assert.ok(m, `module ${id} installed`);
      assert.equal(m.state, 'started', `module ${id} started`);
    }
    const cards = app.get('persona').list();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].name, '鲸鱼工具箱');
    assert.match(app.get('persona').render({ session: { id: 's1', header: {} } }), /【人格核心 · 鲸鱼工具箱/);
    assert.ok(fs.existsSync(path.join(app.dataDir, 'guizhou.sqlite')));
    assert.ok(fs.existsSync(path.join(app.dataDir, 'personas', 'default.md')));
  } finally {
    cleanup();
  }
});

test('app: 停用记忆模块后数据还在，重新启用可用', () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '称呼', key: 'name', text: '以后叫我老板' });
    const before = app.get('memory').stats().active;
    assert.equal(before, 1);

    app.setModuleEnabled('memory', false);
    assert.equal(app.get('memory'), null);
    assert.ok(app.registry.isStarted('session'));
    assert.ok(app.registry.isStarted('persona'));
    // 记忆停用时 recall 仍可用
    assert.ok(app.get('recall'));

    app.setModuleEnabled('memory', true);
    assert.ok(app.get('memory'));
    assert.equal(app.get('memory').stats().active, 1);
    assert.equal(app.get('memory').read('local', '称呼').items[0].text, '以后叫我老板');
  } finally {
    cleanup();
  }
});

test('app: 模块启停状态写进 config.json，重建后保持（数据不丢）', () => {
  const { app, dir, cleanup } = makeApp();
  let second = null;
  try {
    app.get('memory').remember({ ownerId: 'local', topic: '偏好', text: '喜欢安静' });
    app.setModuleEnabled('memory', false);
    app.dispose();
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.modules.memory.enabled, false);

    second = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
    second.init();
    assert.equal(second.get('memory'), null);
    const m = second.registry.list().find((x) => x.id === 'memory');
    assert.notEqual(m.state, 'started');

    second.setModuleEnabled('memory', true);
    assert.equal(second.get('memory').stats().active, 1);
  } finally {
    try {
      second?.dispose();
    } catch {
      /* ignore */
    }
    cleanup();
  }
});

test('app: 设置页白名单外键被忽略，白名单键热更新', () => {
  const { app, cleanup } = makeApp();
  try {
    app.updateSettings({ 'recall.maxSnippets': 6, 'memory.maxItemChars': 300, 'ownerId': 'hacker', 'dataDir': 'C:/elsewhere', 'evil': 1 });
    assert.equal(app.get('recall').config.maxSnippets, 6);
    assert.equal(app.get('memory').config.maxItemChars, 300);
    assert.equal(app.config.ownerId, 'hacker');
    assert.equal(app.config.dataDir, app.dataDir, 'dataDir 不被设置页改写');
    assert.equal(app.config.evil, undefined);
  } finally {
    cleanup();
  }
});
