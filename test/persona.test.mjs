import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeApp } from './_helper.mjs';

test('persona: 保存 → version+1，旧版本进历史，按会话选卡', () => {
  const { app, cleanup } = makeApp();
  try {
    const persona = app.get('persona');
    const saved = persona.save({ id: 'a', name: '甲', body: '# 甲\n\n## 我是谁\n\n我是甲。', note: 'first' });
    assert.equal(saved.version, 1);
    const v1 = fs.readFileSync(path.join(app.dataDir, 'personas', 'a.md'), 'utf8');
    assert.match(v1, /persona_id: a/);
    assert.match(v1, /version: 1/);

    const saved2 = persona.save({ id: 'a', name: '甲', body: '# 甲\n\n## 我是谁\n\n我是甲，改过了。', note: 'second' });
    assert.equal(saved2.version, 2);
    assert.equal(persona.history('a').length, 1);
    assert.equal(persona.history('a')[0].version, 1);

    persona.select('default', 'default');
    persona.select('session:s1', 'a');
    const agentS1 = { session: { id: 's1', header: { cwd: 'C:/w' } } };
    const agentS2 = { session: { id: 's2', header: { cwd: 'C:/w' } } };
    assert.equal(persona.resolve(agentS1).id, 'a');
    assert.equal(persona.resolve(agentS1).source, 'session');
    assert.equal(persona.resolve(agentS2).id, 'default');
    assert.match(persona.render(agentS1), /我是甲，改过了/);
    assert.match(persona.render(agentS1), /guizhou_soul_update/);

    persona.select('workspace:C:/w', 'a');
    assert.equal(persona.resolve(agentS2).source, 'workspace');
    assert.equal(persona.resolve(agentS2).id, 'a');
    persona.select('session:s1', '');
    assert.equal(persona.resolve(agentS1).source, 'workspace');
  } finally {
    cleanup();
  }
});

test('persona: 手工改卡文件 → 下次读取版本 +1 并保留旧版本', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const persona = app.get('persona');
    const file = path.join(dir, 'personas', 'default.md');
    const old = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, old.replace('鲸鱼工具箱', '小助手') + '\n\n## 新的一节\n\n手改的内容。\n');
    // 让 mtime 明确变化
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(file, later, later);
    const card = persona.get('default');
    assert.equal(card.version, 2);
    assert.equal(card.name, '小助手');
    assert.match(card.body, /手改的内容/);
    assert.equal(persona.history('default').length, 1);
    assert.equal(persona.history('default')[0].version, 1);
    // 再同步一次不应再涨版本
    persona.syncFromDisk(true);
    assert.equal(persona.get('default').version, 2);
  } finally {
    cleanup();
  }
});

test('persona: 超过 maxChars 截断并留提示', () => {
  const { app, cleanup } = makeApp({ persona: { maxChars: 300 } });
  try {
    const persona = app.get('persona');
    persona.save({ id: 'big', name: '大卡', body: '内容'.repeat(500) });
    persona.select('default', 'big');
    const text = persona.render({ session: { id: 'x', header: {} } });
    assert.ok(text.length <= 300 + 80);
    assert.match(text, /截断/);
  } finally {
    cleanup();
  }
});

test('persona: importFromCards 导入 soul-md 的 cards 配置', () => {
  const { app, cleanup } = makeApp();
  try {
    const persona = app.get('persona');
    const imported = persona.importFromCards({ 小助手: '# 小助手\n\n我是小助手。' }, { active: '小助手' });
    assert.deepEqual(imported.map((x) => x.length > 0), [true]);
    const card = persona.get(imported[0]);
    assert.equal(card.name, '小助手');
    assert.equal(persona.choiceOf('default'), imported[0]);
  } finally {
    cleanup();
  }
});
