import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/app.js';
import { SelfUpdateService, compareVersions } from '../src/services/self-update.js';
import { registerDshRoutes } from '../src/ui/dsh-routes.js';

test('数据库坏档恢复：隔离坏文件并从最近备份恢复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-recover-'));
  let app1 = null;
  let app2 = null;
  try {
    app1 = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
    app1.init();
    app1.get('memory').remember({ ownerId: 'local', topic: '偏好', text: '恢复测试：喜欢喝乌龙茶' });
    const b = app1.backupNow();
    assert.equal(b.ok, true);
    assert.ok(fs.existsSync(b.file));
    app1.dispose();
    app1 = null;

    // 破坏数据库文件（模拟坏档）
    fs.writeFileSync(path.join(dir, 'guizhou.sqlite'), 'this is not a sqlite database');
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.rmSync(path.join(dir, 'guizhou.sqlite') + suffix, { force: true });
      } catch {
        /* ignore */
      }
    }

    app2 = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
    app2.init();
    assert.ok(app2.recovered, '应该从备份恢复');
    assert.equal(app2.quarantined, true);
    const items = app2.get('memory').list('local', { limit: 20 });
    assert.ok(items.some((x) => x.text.includes('恢复测试')));
    const corrupt = fs.readdirSync(dir).filter((n) => n.includes('.corrupt-'));
    assert.ok(corrupt.length >= 1);
  } finally {
    try {
      app1?.dispose();
    } catch {
      /* ignore */
    }
    try {
      app2?.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自更新：版本比较；check 用注入 fetch；run 默认只给指引；command 模式可执行', async () => {
  assert.equal(compareVersions('1.0.1', '1.0.0'), 1);
  assert.equal(compareVersions('v0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.1.9', '0.2.0'), -1);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-su-'));
  try {
    const su = new SelfUpdateService({
      root,
      config: { checkUrl: 'https://example.test/latest', mode: 'none' },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ version: '9.9.9', body: 'notes', html_url: 'https://example.test/rel' }) }),
    });
    const cur = su.current();
    assert.equal(cur.name, 'dsh-whale-toolkit');
    const checked = await su.check();
    assert.equal(checked.ok, true);
    assert.equal(checked.latest, '9.9.9');
    assert.equal(checked.hasUpdate, true);
    const run = await su.run();
    assert.equal(run.ok, false);
    assert.match(run.message, /mode=none/);

    const cmd = new SelfUpdateService({
      root,
      config: { mode: 'command', command: 'echo guizhou-test-ok', timeoutMs: 20000 },
    });
    // git / command 会真的改插件目录：不带 confirm 只返回提示（默认安全），带 confirm 才执行
    const notYet = await cmd.run();
    assert.equal(notYet.ok, false);
    assert.equal(notYet.needsConfirm, true);
    assert.equal(notYet.mode, 'command');
    assert.match(notYet.risk, /插件目录/);
    const ran = await cmd.run({ confirm: true });
    assert.equal(ran.ok, true, ran.message);
    assert.match(ran.output, /guizhou-test-ok/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 内嵌路由：/dsh-whale-toolkit/api/* 可直接调用；写操作要请求头；HTML 可访问', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-routes-'));
  const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
  app.init();
  try {
    let route = null;
    const fakeCtx = {
      inject: (_deps, cb) => cb({
        effect: (fn) => fn(),
        webServer: {
          register: (r) => {
            route = r;
            return () => {};
          },
        },
      }),
    };
    const stop = registerDshRoutes(fakeCtx, app, null);
    assert.ok(route, 'route should be registered');
    assert.equal(route.kind, 'prefix');
    assert.equal(route.path, '/dsh-whale-toolkit');

    async function call(method, urlPath, body, headers = {}) {
      const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : []);
      req.method = method;
      req.url = urlPath;
      req.headers = headers;
      const res = {
        status: 0,
        headers: null,
        body: '',
        writeHead(status, h) {
          this.status = status;
          this.headers = h;
        },
        end(chunk) {
          this.body = chunk ? String(chunk) : '';
        },
      };
      await route.handler(req, res);
      return res;
    }

    const html = await call('GET', '/dsh-whale-toolkit/page');
    assert.equal(html.status, 200);
    assert.match(html.body, /鲸鱼工具箱 · 设置/);

    const status = await call('GET', '/dsh-whale-toolkit/api/status');
    assert.equal(status.status, 200);
    const json = JSON.parse(status.body);
    assert.equal(json.ok, true);
    assert.ok(Array.isArray(json.data.modules));
    assert.equal(json.data.paths.dataDir, dir);

    const denied = await call('POST', '/dsh-whale-toolkit/api/backup', {});
    assert.equal(denied.status, 403);

    const ok = await call('POST', '/dsh-whale-toolkit/api/backup', {}, { 'x-guizhou-request': '1' });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).data.ok, true);

    const unknown = await call('GET', '/dsh-whale-toolkit/nope');
    assert.equal(unknown.status, 404);

    stop();
  } finally {
    app.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 客户端 bundle：factory 可执行，注册设置段/插件配置/会话切卡三个 slot', async () => {
  const clientFile = path.resolve('client.js');
  const calls = [];
  let loaded = null;
  globalThis.window = {
    __ModuleLoader__: {
      load: (spec) => {
        loaded = spec;
      },
    },
  };
  try {
    await import(pathToFileURL(clientFile).href + `?t=${Date.now()}`);
    assert.ok(loaded, 'client should call __ModuleLoader__.load');
    assert.equal(loaded.id, 'dsh-whale-toolkit');
    const fakeReact = { createElement: (type, props, ...children) => ({ type, props, children }), useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f };
    const exportsObj = loaded.factory((name) => {
      assert.equal(name, 'react');
      return fakeReact;
    });
    assert.deepEqual(exportsObj.inject, ['slots']);
    assert.equal(typeof exportsObj.apply, 'function');
    const slots = {
      inject(name, cb) {
        const off = cb();
        calls.push({ kind: 'inject', name });
        return off;
      },
      register(opts, comp) {
        calls.push({ kind: 'register', name: opts.name, id: opts.id, key: opts.key, hasComp: typeof comp === 'function' });
        return () => {};
      },
    };
    const ctx = {
      get(name) {
        return name === 'slots' ? slots : undefined;
      },
    };
    exportsObj.apply(ctx);
    const names = calls.filter((c) => c.kind === 'register').map((c) => c.name);
    assert.deepEqual(names.sort(), ['conversation.session.header.actions', 'plugins.bundle.config', 'settings.section', 'shell.overlay']);
    assert.ok(calls.every((c) => c.kind !== 'register' || c.hasComp));
  } finally {
    delete globalThis.window;
  }
});

test('按卡关记忆：persona.memoryDisabledCards 命中时 persona.isMemoryDisabled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-disabled-'));
  const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false }, persona: { memoryDisabledCards: ['default'] } } });
  app.init();
  try {
    const persona = app.get('persona');
    assert.equal(persona.isMemoryDisabled({ session: { id: 'x', header: {} } }), true);
    assert.equal(persona.resolve({ session: { id: 'x', header: {} } }).id, 'default');
  } finally {
    app.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
