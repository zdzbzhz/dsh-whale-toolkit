import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

function makeUiApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-ui-'));
  const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: true, host: '127.0.0.1', port: 0 } } });
  app.init();
  return { app, dir };
}

async function waitUrl(app) {
  const server = app.server?.server;
  if (!server) throw new Error('设置服务没起来');
  if (server.listening) return app.server.url;
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return app.server.url;
}

test('ui: 设置页 HTML 与状态接口可访问；写接口要自定义请求头', async () => {
  const { app, dir } = makeUiApp();
  try {
    const url = await waitUrl(app);
    const base = url.replace(/\/$/, '');
    const html = await fetch(base + '/');
    assert.equal(html.status, 200);
    assert.match(await html.text(), /鲸鱼工具箱 · 设置/);

    const status = await fetch(base + '/api/status').then((r) => r.json());
    assert.equal(status.ok, true);
    assert.ok(Array.isArray(status.data.modules));
    assert.equal(status.data.paths.dataDir, dir);

    // 没有 x-guizhou-request 头的写请求被拒
    const denied = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patch: { 'recall.maxSnippets': 2 } }) });
    assert.equal(denied.status, 403);

    // 带请求头 → 成功，且配置热更新
    const ok = await fetch(base + '/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-guizhou-request': '1' },
      body: JSON.stringify({ patch: { 'recall.maxSnippets': 3 } }),
    }).then((r) => r.json());
    assert.equal(ok.ok, true);
    assert.equal(app.config.recall.maxSnippets, 3);

    // 写记忆 + 列出 + 召回接口
    const wrote = await fetch(base + '/api/memory', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-guizhou-request': '1' },
      body: JSON.stringify({ topic: '称呼', key: 'name', text: '以后叫我老板' }),
    }).then((r) => r.json());
    assert.equal(wrote.ok, true);
    assert.equal(wrote.data.action, 'inserted');

    const list = await fetch(base + '/api/memory?ownerId=local').then((r) => r.json());
    assert.equal(list.ok, true);
    assert.equal(list.data.items.length, 1);

    // 人格核心保存 + 选卡
    const saved = await fetch(base + '/api/personas', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-guizhou-request': '1' },
      body: JSON.stringify({ id: 't2', name: '测试卡', body: '# 测试卡\n\n## 我是谁\n\n测试。' }),
    }).then((r) => r.json());
    assert.equal(saved.ok, true);
    assert.equal(saved.data.version, 1);
    const picked = await fetch(base + '/api/persona/select', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-guizhou-request': '1' },
      body: JSON.stringify({ scope: 'default', personaId: 't2' }),
    }).then((r) => r.json());
    assert.equal(picked.ok, true);
    assert.equal(app.get('persona').resolve({ session: { id: 'x', header: {} } }).id, 't2');

    // 模块停用
    const toggled = await fetch(base + '/api/modules/toggle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-guizhou-request': '1' },
      body: JSON.stringify({ id: 'memory', enabled: false }),
    }).then((r) => r.json());
    assert.equal(toggled.ok, true);
    assert.equal(app.get('memory'), null);
    // 停用后写记忆接口给明确错误
    const mem = await fetch(base + '/api/memory?ownerId=local').then((r) => r.json());
    assert.equal(mem.ok, false);
    assert.match(mem.error, /记忆模块未启用/);
  } finally {
    app.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
