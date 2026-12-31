import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import { makeSession, addTurn } from './_helper.mjs';

/** 一个最小的假 DSH ctx：只提供 systemPrompt / tools / on / effect / logger。 */
function fakeCtx() {
  const listeners = new Map();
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
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {
        const arr = listeners.get(name) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      };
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
    listeners,
    fire(name, ...args) {
      for (const fn of [...(listeners.get(name) || [])]) fn(...args);
    },
    dispose() {
      for (const d of disposers.splice(0).reverse()) d();
    },
  };
}

test('host: apply 注册提示段/上下文/工具；事件驱动可召回；卸载清理干净', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-host-'));
  const fake = fakeCtx();
  try {
    apply(fake.ctx, { dataDir: dir, settingsUi: { enabled: false } });
    assert.equal(fake.tools.size, 40); // 24 个原有工具（含 guizhou_mood）+ 7 个编排增强工具（0.2 guizhou_orch_*）+ 9 个写作工具（whale_write_*）
    assert.ok(fake.sections.has('guizhou:persona'));
    assert.ok(fake.contexts.has('guizhou:memory-index'), '主题索引默认放动态上下文（不动系统提示前缀）');
    assert.equal(fake.contexts.get('guizhou:memory-index').order, 850);
    assert.ok(fake.contexts.has('guizhou:recall'));
    const personaSection = fake.sections.get('guizhou:persona');
    assert.equal(personaSection.interpolate, false);
    assert.equal(fake.contexts.get('guizhou:recall').interpolate, false);

    // 会话 A：一轮对话（通过 session/event 全局监听进入）
    const sA = makeSession('session-a', { title: '出差' });
    let seq = 1;
    for (const e of [
      { seq: seq++, type: 'turn/start', data: { turn: 1 }, time: Date.now() - 5000 },
      { seq: seq++, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '我下周三要去贵阳出差，记得提醒我带伞。' }], source: { kind: 'user' } }, time: Date.now() - 4000 },
      { seq: seq++, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的，下周三贵阳出差，记得带伞。' }] } }, time: Date.now() - 3000 },
      { seq: seq++, type: 'turn/end', data: { turn: 1 }, time: Date.now() - 2000 },
    ]) {
      fake.fire('session/event', sA, e);
    }

    // 会话 B：第一轮
    const sB = makeSession('session-b');
    fake.fire('agent/inbox/claimed', {
      agent: { session: sB },
      message: { content: [{ type: 'text', text: '之前说的贵阳出差那件事' }], source: { kind: 'user' } },
      turn: 1,
    });
    const recall = fake.contexts.get('guizhou:recall').text({ agent: { session: sB } });
    assert.match(recall, /## 现在/);
    assert.match(recall, /\[跨会话回忆 · 来自别的会话\]/);
    assert.match(recall, /session-a/);
    assert.match(recall, /贵阳/);

    const personaText = personaSection.text({ agent: { session: sB } });
    assert.match(personaText, /【人格核心 · 鲸鱼工具箱/);
    // 时间行只在动态上下文里；system prompt 段（persona/core）不含时间
    assert.doesNotMatch(personaText, /现在：\d{4}-\d{2}-\d{2}/);
    assert.doesNotMatch(fake.sections.get('guizhou:memory-core').text({ agent: { session: sB } }), /现在：\d{4}-\d{2}-\d{2}/);
    assert.match(recall, /^现在：\d{4}-\d{2}-\d{2} \d{2}:\d{2} 星期/);

    // 工具：写记忆 → 记忆索引段出现 → 检索能查到 → 状态正常
    const writeTool = fake.tools.get('guizhou_memory_write');
    const exec = { agent: { session: sB } };
    const wrote = await writeTool.execute({ text: '以后叫我老板', topic: '称呼', key: 'name' }, exec);
    assert.match(wrote.result, /已写入 mem_/);
    const same = await writeTool.execute({ text: '以后叫我老板', topic: '称呼', key: 'name' }, exec);
    assert.match(same.result, /没有重复写/);
    const memoryIndex = fake.contexts.get('guizhou:memory-index').text({ agent: { session: sB } });
    assert.match(memoryIndex, /称呼/);
    const search = await fake.tools.get('guizhou_memory_search').execute({ query: '老板 称呼' }, exec);
    assert.match(search.result, /以后叫我老板/);
    const cross = await fake.tools.get('guizhou_cross_session_search').execute({ query: '贵阳 出差 带伞' }, exec);
    assert.match(cross.result, /session-a/);
    const status = await fake.tools.get('guizhou_status').execute({}, exec);
    assert.match(status.result, /owner: local/);
    const read = await fake.tools.get('guizhou_memory_read').execute({ topic: '称呼' }, exec);
    assert.match(read.result, /以后叫我老板/);

    // 卸载：提示段/上下文/工具全部撤掉，不抛异常
    fake.dispose();
    assert.equal(fake.tools.size, 0);
    assert.equal(fake.sections.size, 0);
    assert.equal(fake.contexts.size, 0);
  } finally {
    try {
      fake.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('host: 按卡关记忆时注入段为空、记忆工具拒绝；soul_update 能改卡；core 工具可用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-host3-'));
  const fake = fakeCtx();
  const agent = { session: { id: 's1', header: {} } };
  try {
    apply(fake.ctx, { dataDir: dir, settingsUi: { enabled: false }, persona: { memoryDisabledCards: ['default'] } });
    assert.equal(fake.contexts.get('guizhou:memory-index').text({ agent }), '');
    assert.equal(fake.sections.get('guizhou:memory-core').text({ agent }), '');
    await assert.rejects(() => fake.tools.get('guizhou_memory_write').execute({ text: '这条应该被拒绝' }, { agent }), /关闭记忆/);
    const updated = await fake.tools.get('guizhou_soul_update').execute({ content: '# 新卡\n\n## 我是谁\n\n新内容', note: 'host-test' }, { agent });
    assert.match(updated.result, /v2/);
  } finally {
    try {
      fake.dispose();
    } catch {
      /* ignore */
    }
  }
  const fake2 = fakeCtx();
  try {
    apply(fake2.ctx, { dataDir: dir, settingsUi: { enabled: false } });
    const a2 = { session: { id: 's2', header: {} } };
    // 这张卡没有被关记忆（默认卡已改成 v2 的 default）——但配置里 memoryDisabledCards 只在第一个 app 里；这里用默认配置
    const append = await fake2.tools.get('guizhou_core_append').execute({ section: '硬规矩', content: '- 先查再答。' }, { agent: a2 });
    assert.match(append.result, /core\.md 已追加/);
    const read = await fake2.tools.get('guizhou_core_read').execute({}, { agent: a2 });
    assert.match(read.result, /先查再答/);
    const rewrite = await fake2.tools.get('guizhou_core_rewrite').execute({ text: '# 核心\n\n- 改写了。' }, { agent: a2 });
    assert.match(rewrite.result, /已重写/);
    const ok = await fake2.tools.get('guizhou_persona_select').execute({ persona_id: 'default' }, { agent: a2 });
    assert.match(ok.result, /当前会话已切到/);
  } finally {
    try {
      fake2.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('host: memory.indexPlacement=section 时主题索引回到 system prompt（旧行为，可选）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-host4-'));
  const fake = fakeCtx();
  try {
    apply(fake.ctx, { dataDir: dir, settingsUi: { enabled: false }, memory: { indexPlacement: 'section' } });
    assert.ok(fake.sections.has('guizhou:memory-index'));
    assert.equal(fake.sections.get('guizhou:memory-index').order, 10);
    assert.equal(fake.contexts.has('guizhou:memory-index'), false);
  } finally {
    try {
      fake.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('host: 宿主没有 tools/systemPrompt 时也能启动（不抛异常）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-host2-'));
  const disposers = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get() {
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
  try {
    assert.doesNotThrow(() => apply(ctx, { dataDir: dir, settingsUi: { enabled: false } }));
  } finally {
    for (const d of disposers.reverse()) {
      try {
        d();
      } catch {
        /* ignore */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
