import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, makeSession } from './_helper.mjs';
import { formatNowLine } from '../src/services/recall.js';
import { createToolDefinitions } from '../src/tools/definitions.js';

function toolCtx(app) {
  const svc = (name) => app.get(name);
  return {
    ownerConfig: { ownerId: 'local', ownerMap: {} },
    appConfig: { persona: {}, llm: {} },
    getService: (name) => svc(name),
  };
}

test('看时间：formatNowLine 时区/星期格式；动态上下文每轮带一行；可关', () => {
  // 2026-12-25 16:57 UTC = 2026-12-26 00:57 北京时间（星期六）
  assert.equal(formatNowLine('Asia/Shanghai', Date.UTC(2026, 11, 25, 16, 57, 0)), '现在：2026-12-26 00:57 星期六');
  assert.equal(formatNowLine('UTC', Date.UTC(2026, 11, 25, 16, 57, 0)), '现在：2026-12-25 16:57 星期五');

  const { app, cleanup } = makeApp({ recall: { timeLine: true, timeZone: 'Asia/Shanghai' } });
  try {
    const injector = app.get('recall');
    const s = makeSession('session-time');
    injector.seen.add('session-time'); // 非第一轮：没有读回，只看时间行
    injector.onInboxClaimed({ agent: { session: s }, message: { content: [{ type: 'text', text: '在吗' }], source: { kind: 'user' } }, turn: 2 });
    const text = injector.render({ session: s });
    assert.match(text, /^现在：\d{4}-\d{2}-\d{2} \d{2}:\d{2} 星期[一二三四五六日天]/);
  } finally {
    cleanup();
  }
  const off = makeApp({ recall: { timeLine: false } });
  try {
    const injector = off.app.get('recall');
    const s = makeSession('session-time-off');
    injector.seen.add('session-time-off');
    injector.onInboxClaimed({ agent: { session: s }, message: { content: [{ type: 'text', text: '在吗' }], source: { kind: 'user' } }, turn: 2 });
    assert.equal(injector.render({ session: s }), '');
  } finally {
    off.cleanup();
  }
});

test('看时间：按需工具 guizhou_time（且时间是动态上下文，不在 system prompt 段）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const defs = Object.fromEntries(createToolDefinitions(toolCtx(app)).map((d) => [d.name, d]));
    assert.ok(defs.guizhou_time);
    const res = await defs.guizhou_time.execute({}, {});
    assert.match(res.result, /现在：\d{4}-\d{2}-\d{2} \d{2}:\d{2} 星期/);
    assert.match(res.result, /ISO：/);
    assert.match(res.result, /Unix\(ms\)：\d+/);
  } finally {
    cleanup();
  }
});
