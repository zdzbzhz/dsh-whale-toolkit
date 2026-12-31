import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApp } from './_helper.mjs';
import { registerDshRoutes } from '../src/ui/dsh-routes.js';
import { openPetDesktop, closePetDesktop, petDesktopStatus, normalizeDesktopServer } from '../src/services/pet-desktop.js';

function makeRes() {
  const chunks = [];
  return {
    status: 0,
    headers: null,
    chunks,
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk) chunks.push(String(chunk)); },
    on() {},
    once() {},
  };
}
function makeReq(url = '/', method = 'GET', headers = {}) {
  return { url, method, headers, on() {}, once() {} };
}

test('桌面桌宠：路由给 Tauri 来源放行 CORS（OPTIONS 预检 + SSE / status 响应头）', async () => {
  const { app, cleanup } = makeApp();
  let handler = null;
  const fakeCtx = {
    inject(names, cb) {
      cb({ effect(fn) { fn(); }, webServer: { register(route) { handler = route.handler; return () => {}; } } });
    },
  };
  try {
    const stop = registerDshRoutes(fakeCtx, app, null);
    const origin = 'http://tauri.localhost';
    const pre = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/stream', 'OPTIONS', { origin }), pre);
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], origin);
    assert.match(pre.headers['access-control-allow-headers'], /x-guizhou-request/);

    const sse = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/stream?follow=cur', 'GET', { origin }), sse);
    assert.equal(sse.status, 200);
    assert.equal(sse.headers['access-control-allow-origin'], origin);
    assert.match(sse.headers['content-type'], /text\/event-stream/);

    const st = makeRes();
    await handler(makeReq('/dsh-whale-toolkit/pet/status', 'GET', { origin }), st);
    assert.equal(st.headers['access-control-allow-origin'], origin);
    assert.equal(JSON.parse(st.chunks.join('')).ok, true);
    stop();
  } finally {
    cleanup();
  }
});

test('桌面桌宠：只认本机地址、开窗口带 --server/--follow、同一时间只留一个、关闭清状态', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-desktop-'));
  try {
    const app = { dataDir: dir, config: { pet: {} } };
    assert.equal(normalizeDesktopServer('http://127.0.0.1:57746/x'), 'http://127.0.0.1:57746');
    assert.equal(normalizeDesktopServer('http://example.com:1'), '');
    assert.equal(normalizeDesktopServer('file:///c:/x'), '');

    const calls = [];
    const spawnFn = (exe, args) => {
      calls.push({ exe, args });
      return { pid: 987654, on() {}, unref() {} };
    };
    const env = { WHALE_PET_WINDOW_EXE: process.execPath };
    const r = openPetDesktop({ app, sessionId: 'sess-abc', server: 'http://127.0.0.1:57746', env, spawnFn });
    assert.equal(r.server, 'http://127.0.0.1:57746');
    assert.deepEqual(calls[0].args, ['--server', 'http://127.0.0.1:57746', '--follow', 'sess-abc']);
    assert.equal(calls[0].exe, process.execPath);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'pet-desktop.json'), 'utf8'));
    assert.equal(st.pid, 987654);
    assert.equal(st.sessionId, 'sess-abc');

    // 再开一次：先试着关旧窗口（假 pid 不活 → 直接重开），参数换成新的
    openPetDesktop({ app, sessionId: 'sess-xyz', server: 'http://localhost:6000', env, spawnFn });
    assert.deepEqual(calls[1].args, ['--server', 'http://localhost:6000', '--follow', 'sess-xyz']);
    assert.equal(calls.length, 2);

    // 非法参数
    assert.throws(() => openPetDesktop({ app, sessionId: 'sess', server: 'http://evil.com', env, spawnFn }), /DSH 地址/);
    assert.throws(() => openPetDesktop({ app, sessionId: 'bad id!', server: 'http://127.0.0.1:57746', env, spawnFn }), /会话 id/);
    // 没配窗口程序路径时给清楚提示（工具箱不带私用路径）
    assert.throws(() => openPetDesktop({ app, sessionId: 'sess', server: 'http://127.0.0.1:57746', env: {}, spawnFn }), /WHALE_PET_WINDOW_EXE|不存在/);

    const c = closePetDesktop({ app });
    assert.equal(c.running, false);
    assert.equal(fs.existsSync(path.join(dir, 'pet-desktop.json')), false);
    assert.equal(petDesktopStatus({ app }).running, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
