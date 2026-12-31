import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { SelfUpdateService } from '../src/services/self-update.js';
import { handleApi } from '../src/ui/settings-server.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { settingsFields } from '../src/config-manifest.js';
import { tryAutoDispatch } from '../src/services/orchestration-dispatch.js';
import { makeApp, makeSession, addTurn } from './_helper.mjs';

/** 最小假宿主：只提供 systemPrompt（section / context）与 tools，足够验热切换。 */
function fakeHost() {
  const sections = new Map();
  const contexts = new Map();
  const tools = new Map();
  const disposers = [];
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
          register(def) {
            tools.set(def.name, def);
            return () => tools.delete(def.name);
          },
        };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
  };
  return {
    ctx,
    sections,
    contexts,
    tools,
    dispose() {
      for (const d of disposers.splice(0).reverse()) d();
    },
  };
}

function boot(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-defaults-'));
  const host = fakeHost();
  const app = createApp({ ctx: host.ctx, config: { dataDir: dir, settingsUi: { enabled: false }, ...extra } });
  app.init();
  return {
    app,
    host,
    dir,
    cleanup() {
      try {
        app.dispose();
      } catch {
        /* ignore */
      }
      try {
        host.dispose();
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

test('自更新默认安全：none 不动插件目录；command 不带 confirm 不执行、带 confirm 才跑', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-su-safe-'));
  try {
    const su = new SelfUpdateService({ root, config: { mode: 'none' } });
    const none = await su.run();
    assert.equal(none.ok, false);
    assert.equal(none.mode, 'none');
    assert.equal(none.needsConfirm, undefined);

    const cmd = new SelfUpdateService({ root, config: { mode: 'command', command: 'echo GZ-CONFIRM-OK' } });
    const notYet = await cmd.run();
    assert.equal(notYet.ok, false);
    assert.equal(notYet.needsConfirm, true);
    assert.equal(notYet.output, undefined, '未确认时不能真的执行命令');
    assert.match(notYet.risk, /插件目录/);
    assert.match(notYet.instructions, /none/);

    const ran = await cmd.run({ confirm: true });
    assert.equal(ran.ok, true, ran.message);
    assert.equal(ran.mode, 'command');
    assert.match(ran.output, /GZ-CONFIRM-OK/);

    // git 模式同样先要确认（不确认不会真的 git pull）
    const git = new SelfUpdateService({ root, config: { mode: 'git' } });
    const gitNotYet = await git.run();
    assert.equal(gitNotYet.ok, false);
    assert.equal(gitNotYet.needsConfirm, true);
    assert.equal(gitNotYet.mode, 'git');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('自更新 API：POST /api/self-update/run 必须显式 confirm:true 才执行 command', async () => {
  const b = boot({ selfUpdate: { mode: 'command', command: 'echo GZ-API-OK' } });
  try {
    const notYet = await handleApi({ app: b.app, method: 'POST', url: new URL('http://x/api/self-update/run'), body: {} });
    assert.equal(notYet.ok, false);
    assert.equal(notYet.needsConfirm, true);
    const ran = await handleApi({ app: b.app, method: 'POST', url: new URL('http://x/api/self-update/run'), body: { confirm: true } });
    assert.equal(ran.ok, true, ran.message);
    assert.match(ran.output, /GZ-API-OK/);
  } finally {
    b.cleanup();
  }
});

test('群聊默认参与：skipGroupSessions 默认 false 且默认并入主 owner，不改配置就能注入；仍可手动关', () => {
  assert.equal(DEFAULT_CONFIG.recall.skipGroupSessions, false);
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const injector = app.get('recall');
    const memory = app.get('memory');
    memory.setNow('local', '主 owner 在聊：周末做苹果派');
    const g = makeSession('onebot-group-30001-xyz');
    addTurn(session, g, 1, 1, '群里在说苹果派做法', '我也听到了。');
    assert.equal(session.sessionInfo('onebot-group-30001-xyz').ownerId, 'local', '默认群聊并入主 owner，不用 ownerMap');
    injector.onInboxClaimed({ agent: { session: g }, message: { content: [{ type: 'text', text: '苹果派 怎么做' }], source: { kind: 'user' } }, turn: 2 });
    const text = injector.render({ session: g });
    assert.match(text, /主 owner 在聊：周末做苹果派/);
    // 显式关掉仍然生效（热更新）
    app.updateSettings({ 'recall.skipGroupSessions': true });
    injector.onTurnEnd({ sessionId: g.id });
    assert.equal(injector.render({ session: g }), '');
  } finally {
    cleanup();
  }
});

test('memory.indexPlacement 保存即热生效：context ↔ section 不用重启', () => {
  const b = boot();
  try {
    const { app, host } = b;
    assert.ok(host.contexts.has('guizhou:memory-index'), '默认在动态上下文');
    assert.equal(host.contexts.get('guizhou:memory-index').order, 850);
    assert.equal(host.sections.has('guizhou:memory-index'), false);

    app.updateSettings({ 'memory.indexPlacement': 'section' });
    assert.equal(host.sections.has('guizhou:memory-index'), true, '切到 section 后应注册为系统提示段');
    assert.equal(host.sections.get('guizhou:memory-index').order, 10);
    assert.equal(host.contexts.has('guizhou:memory-index'), false, '旧的 context 注册应撤掉');
    assert.equal(app.config.memory.indexPlacement, 'section');

    app.updateSettings({ 'memory.indexPlacement': 'context' });
    assert.equal(host.contexts.has('guizhou:memory-index'), true);
    assert.equal(host.sections.has('guizhou:memory-index'), false);
  } finally {
    b.cleanup();
  }
});

test('tools.enabled 保存即热生效：关掉撤下全部工具，打开恢复；重启后按 config 生效', () => {
  const b = boot();
  try {
    assert.equal(b.host.tools.size, 40);
    b.app.updateSettings({ 'tools.enabled': false });
    assert.equal(b.host.tools.size, 0, '关掉模型工具后应全部撤下');
    b.app.updateSettings({ 'tools.enabled': true });
    assert.equal(b.host.tools.size, 40, '再打开应恢复全部工具');
  } finally {
    b.cleanup();
  }

  // 关掉后重启：config.json 里 tools.enabled=false 仍生效（0 个工具），模块照常起，再打开能热恢复
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-defaults-restart-'));
  const host1 = fakeHost();
  const app1 = createApp({ ctx: host1.ctx, config: { dataDir: dir, settingsUi: { enabled: false } } });
  app1.init();
  const host2 = fakeHost();
  let app2 = null;
  try {
    app1.updateSettings({ 'tools.enabled': false });
    app1.dispose();
    host1.dispose();
    app2 = createApp({ ctx: host2.ctx, config: { dataDir: dir, settingsUi: { enabled: false } } });
    app2.init();
    assert.equal(host2.tools.size, 0, '重启后按 config.json 里的 tools.enabled=false 生效');
    assert.equal(app2.registry.list().find((m) => m.id === 'tools')?.state, 'started', 'tools 模块本身仍启动，才能热开');
    app2.updateSettings({ 'tools.enabled': true });
    assert.equal(host2.tools.size, 40, '重启后再打开也能热恢复');
  } finally {
    try {
      app1.dispose();
    } catch {
      /* ignore */
    }
    try {
      app2?.dispose();
    } catch {
      /* ignore */
    }
    try {
      host1.dispose();
    } catch {
      /* ignore */
    }
    try {
      host2.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pet.enabled 保存即热生效；设置页不再把 indexPlacement / tools.enabled / pet.enabled 标成需重启', () => {
  const b = boot();
  try {
    assert.equal(b.app.get('pet').status().enabled, true);
    b.app.updateSettings({ 'pet.enabled': false });
    assert.equal(b.app.get('pet').status().enabled, false, '桌宠事件服务关掉即生效');
    b.app.updateSettings({ 'pet.enabled': true });
    assert.equal(b.app.get('pet').status().enabled, true);
  } finally {
    b.cleanup();
  }
  const panel = settingsFields('panel');
  const page = settingsFields('page');
  for (const key of ['memory.indexPlacement', 'tools.enabled']) {
    assert.equal(panel.find((f) => f.key === key).restart, false, `${key} 面板不标需重启`);
    assert.equal(page.find((f) => f.key === key).restart, false, `${key} 独立页不标需重启`);
  }
  assert.equal(panel.find((f) => f.key === 'pet.enabled').restart, false);
  assert.match(panel.find((f) => f.key === 'tools.enabled').label, /模型工具/);
});

test('自动派发防护：startActivation 返回空 / 明确失败时不算成功，降级为指令模式', async () => {
  const agent = { session: { id: 'sess-1' } };
  const orch = { id: 'o1' };
  const task = { id: 't1', title: 't' };
  const mk = (result) => ({
    providers: new Map([['spawn', {}]]),
    rootOf: (a) => a,
    async startActivation() {
      return result;
    },
  });
  const empty = await tryAutoDispatch({ subagents: mk(undefined), agent, orch, task, prompt: 'p' });
  assert.equal(empty.ok, false);
  assert.equal(empty.mode, 'instruct');
  assert.match(empty.reason, /自动派发未生效/);
  const refused = await tryAutoDispatch({ subagents: mk({ ok: false, error: 'parent check failed' }), agent, orch, task, prompt: 'p' });
  assert.equal(refused.ok, false);
  assert.equal(refused.mode, 'instruct');
  assert.match(refused.reason, /parent check failed/);
  const ok = await tryAutoDispatch({ subagents: mk({ name: 'n1' }), agent, orch, task, prompt: 'p' });
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, 'auto');
  assert.equal(ok.agentName, 'n1');
});
