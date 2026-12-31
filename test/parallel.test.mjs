import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { handleApi } from '../src/ui/settings-server.js';
import { makeApp } from './_helper.mjs';

/** 假 React：足够跑工厂 + 把组件函数跑一遍（不挂 DOM）。useState 可按调用序号覆盖初值；useRef 在多次调用间保留。 */
function makeReact(overrides = {}, runEffects = []) {
  let stateCall = 0;
  let refCall = 0;
  let effectCall = 0;
  const refs = new Map();
  const errors = [];
  return {
    Fragment: 'Fragment',
    errors,
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(initial) {
      const index = stateCall++;
      const value = Object.prototype.hasOwnProperty.call(overrides, index)
        ? overrides[index]
        : (typeof initial === 'function' ? initial() : initial);
      return [value, () => {}];
    },
    useEffect(fn) {
      const index = effectCall++;
      if (runEffects.indexOf(index) >= 0) {
        try { fn(); } catch (error) { errors.push(error); }
      }
    },
    useCallback(fn) { return fn; },
    useRef(initial) {
      const index = refCall++;
      if (!refs.has(index)) refs.set(index, { current: initial });
      return refs.get(index);
    },
    useMemo(fn) { return fn(); },
    resetCounters() { stateCall = 0; refCall = 0; effectCall = 0; },
  };
}

async function loadBundle(reactImpl) {
  let loaded = null;
  const prev = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(spec) { loaded = spec; },
    },
  };
  try {
    await import(pathToFileURL(path.resolve('client.js')).href + '?parallel=' + Date.now() + '-' + Math.random());
  } finally {
    if (prev === undefined) delete globalThis.window;
    else globalThis.window = prev;
  }
  assert.ok(loaded, 'client.js 应该调用 window.__ModuleLoader__.load');
  const react = reactImpl || makeReact();
  const required = [];
  const exportsObj = loaded.factory((name) => {
    required.push(name);
    if (name !== 'react') throw new Error('factory 只允许 require("react")，实际：' + name);
    return react;
  });
  return { loaded, exportsObj, react, required };
}

const SAMPLE_LIST = {
  byId: {
    root: {
      id: 'root',
      title: '主会话',
      running: false,
      projectionValues: { tokenUsage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 0 } },
    },
    c1: {
      id: 'c1',
      origin: 'subagent',
      parentId: 'root',
      running: true,
      projectionValues: {
        tokenUsage: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 },
        subagentTiming: { settledMs: 1000, active: { since: 1000, through: 1000 } },
      },
    },
    c2: {
      id: 'c2',
      origin: 'subagent',
      parentId: 'c1',
      running: false,
      projectionValues: { subagentTiming: { settledMs: 500, lastTurnCompleted: true } },
    },
  },
  projectionsBySession: {
    root: {
      values: {
        subagentCatalog: [
          { id: 'c1', mode: 'continuable', label: '写代码', name: 'coder-1', createdAt: 1 },
          { id: 'ext', mode: 'external', label: '外部执行', createdAt: 2 },
        ],
      },
    },
    c1: {
      values: {
        subagentCatalog: [{ id: 'c2', mode: 'one-shot', label: '查资料', createdAt: 3 }],
        turnOutline: [{ turn: 1, prompt: '把测试补上', response: '补好了，全绿' }],
        todos: [
          { content: '写测试', status: 'completed' },
          { content: '补文档', status: 'in_progress' },
        ],
      },
    },
  },
};

/** 造一条客户端日志事件条目（SessionEventLikeEntry）。 */
function ev(seq, type, time, data) {
  return { type: 'event', event: { seq, type, time, data } };
}
function transient(seq, time, chunk) {
  return { type: 'transient', event: { type: 'assistant/live-chunk', seq, time, data: { attemptId: 'a1', turn: 1, step: 1, chunk } } };
}

const ROOT_EVENTS = [
  ev(1, 'user/message', 1000, { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我做并行会话' }] }),
  ev(2, 'assistant/message', 2000, { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '想一想' }, { type: 'text', text: '好，我来派子代理' }] } }),
  ev(3, 'user/message', 5000, { role: 'user', source: { kind: 'subagent-settled', summary: 'Background subagent coder-1 finished.', senderSessionId: 'c1' }, content: [{ type: 'text', text: 'Background subagent coder-1 finished.\nIts closing message:\n卡片写好了' }] }),
  ev(4, 'user/message', 5100, { role: 'user', source: { kind: 'agent-message', senderSessionId: 'c1' }, content: [{ type: 'text', text: 'Agent coder-1 sent a message: 我卡在测试上了' }] }),
];
const C1_EVENTS = [
  ev(1, 'user/message', 3000, { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '写卡片组件' }] }),
  ev(2, 'tool/call', 3500, { turn: 1, step: 1, callId: 'call-1', name: 'write_file', arguments: '{"path":"a.js"}' }),
  ev(3, 'assistant/message', 4000, { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '卡片写好了' }] } }),
  ev(4, 'tool/call', 4100, { turn: 1, step: 2, callId: 'call-2', name: 'run_tests', arguments: '{}' }),
  ev(5, 'tool/result', 4200, { turn: 1, step: 2, message: { role: 'tool', isError: true, content: [] }, error: { name: 'ToolError', code: 'TEST_FAIL', reason: '有 2 条没通过' } }),
  ev(6, 'turn/end', 4300, { turn: 1, reason: { kind: 'error', error: { message: '模型超时' } } }),
  transient(7, 4400, { type: 'text-delta', index: 0, text: '正在补测试' }),
  transient(7, 4500, { type: 'text-delta', index: 0, text: '…' }),
];

test('并行会话：bundle 仍只声明 inject=[\'slots\']，注册仍是既有 3 个 slot，入口按钮能渲染', async () => {
  const { exportsObj, required } = await loadBundle();
  assert.deepEqual(exportsObj.inject, ['slots']);
  assert.equal(typeof exportsObj.apply, 'function');
  assert.ok(exportsObj.__parallel && typeof exportsObj.__parallel.buildStream === 'function');
  assert.deepEqual(required, ['react']);

  const calls = [];
  let headerComp = null;
  const slots = {
    inject(name, cb) { calls.push({ kind: 'inject', name }); return cb(); },
    register(options, component) {
      calls.push({ kind: 'register', name: options.name, id: options.id, key: options.key });
      if (options.name === 'conversation.session.header.actions') headerComp = component;
      return () => {};
    },
  };
  exportsObj.apply({ get: (name) => (name === 'slots' ? slots : undefined) });
  const names = calls.filter((c) => c.kind === 'register').map((c) => c.name);
  assert.deepEqual(names.sort(), ['conversation.session.header.actions', 'plugins.bundle.config', 'settings.section', 'shell.overlay']);
  assert.equal(typeof headerComp, 'function');

  // 标题栏组件 = 人格核心切换器 + 并行会话入口（同一个 slot 注册）
  const headerEl = headerComp({ sessionId: 'sess-1' });
  const tree = headerEl.type(headerEl.props);
  assert.equal(tree.type, 'Fragment');
  assert.equal(tree.children.length, 2);
  const parallelEl = tree.children[1];
  assert.equal(typeof parallelEl.type, 'function');
  assert.equal(parallelEl.props.sessionId, 'sess-1');

  // 没打开时渲染出的就是入口按钮
  const rendered = parallelEl.type(parallelEl.props);
  assert.equal(rendered.type, 'button');
  assert.equal(rendered.props.className, 'gz-parallel-trigger');
  assert.equal(rendered.children[1].children[0], '并行会话');
});

test('并行会话：buildView 汇总根会话 + 后代子代理（状态/名字/描述/token/耗时/最近一轮/待办）', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;
  const statuses = new Map([['c1', { running: true }], ['root', { running: false }]]);
  // 从子会话 c1 打开，也能爬回根 root
  const view = P.buildView({ rootId: 'c1', list: SAMPLE_LIST, statuses, now: 61000 });

  assert.equal(view.rootId, 'root');
  assert.equal(view.lead.id, 'root');
  assert.equal(view.lead.title, '主会话');
  assert.equal(view.lead.running, false);
  assert.equal(view.lead.tokens, 160);

  assert.equal(view.rows.length, 3);
  const [c1, c2, ext] = view.rows;

  assert.equal(c1.id, 'c1');
  assert.equal(c1.parentId, 'root');
  assert.equal(c1.depth, 0);
  assert.equal(c1.name, 'coder-1');
  assert.equal(c1.label, '写代码');
  assert.equal(c1.title, '写代码');
  assert.equal(c1.mode, 'continuable');
  assert.equal(c1.running, true);
  assert.equal(c1.state, 'running');
  assert.equal(c1.tokens, 35);
  assert.equal(c1.durationMs, 61000);
  assert.deepEqual(c1.lastTurn, { turn: 1, prompt: '把测试补上', response: '补好了，全绿' });
  assert.deepEqual(c1.todos, { total: 2, done: 1, current: '补文档' });
  assert.equal(c1.sendable, true);
  assert.deepEqual(c1.address, { parentSessionId: 'root', childSessionId: 'c1', mode: 'continuable' });

  assert.equal(c2.id, 'c2');
  assert.equal(c2.parentId, 'c1');
  assert.equal(c2.depth, 1);
  assert.equal(c2.name, 'c2');
  assert.equal(c2.mode, 'one-shot');
  assert.equal(c2.running, false);
  assert.equal(c2.state, 'completed');
  assert.equal(c2.durationMs, 500);
  assert.equal(c2.sendable, false);
  assert.deepEqual(c2.address, { parentSessionId: 'c1', childSessionId: 'c2', mode: 'one-shot' });

  assert.equal(ext.id, 'ext');
  assert.equal(ext.mode, 'external');
  assert.equal(ext.state, 'external');
  assert.equal(ext.address, null);
  assert.equal(ext.sendable, false);
  assert.equal(ext.name, 'ext');

  assert.deepEqual(view.counts, { total: 3, running: 1, completed: 1, idle: 0, external: 1 });

  // 发送目标
  assert.deepEqual(P.targets(view, 'all').map((t) => t.id), ['c1']);
  assert.deepEqual(P.targets(view, 'lead').map((t) => t.id), ['root']);
  assert.equal(P.targets(view, 'lead')[0].kind, 'lead');
  assert.equal(P.targets(view, 'lead')[0].address, null);
  assert.deepEqual(P.targets(view, 'c1').map((t) => t.id), ['c1']);
  assert.deepEqual(P.targets(view, 'c2'), []);
  assert.deepEqual(P.targets(view, 'ext'), []);
  assert.deepEqual(P.targets(view, 'nope'), []);

  // 侧栏资源地址与 DSH subagent 侧栏协议一致
  assert.equal(P.chatAddress(c1.address), 'dsh-resource://subagentchat/session/c1?parent=root&mode=continuable');

  // 空列表不炸：根还在，只是没数据
  const empty = P.buildView({ rootId: 'root', list: null, statuses: null, now: 1 });
  assert.equal(empty.rootId, 'root');
  assert.equal(empty.lead.id, 'root');
  assert.equal(empty.lead.title, 'root');
  assert.equal(empty.lead.tokens, null);
  assert.equal(empty.lead.lastTurn, null);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.counts.total, 0);
  assert.equal(P.buildView({ rootId: '', list: null }).lead, null);
});

test('并行会话：token / 耗时格式化与 token 求和', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;
  assert.equal(P.formatTokens(0), '0');
  assert.equal(P.formatTokens(950), '950');
  assert.equal(P.formatTokens(1234), '1.2k');
  assert.equal(P.formatTokens(123456), '123k');
  assert.equal(P.formatTokens(1500000), '1.5M');
  assert.equal(P.tokenTotal(null), null);
  assert.equal(P.tokenTotal({ outputTokens: 7 }), 7);
  assert.equal(P.tokenTotal({ uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }), 10);
  assert.equal(P.formatDuration(42000), '42s');
  assert.equal(P.formatDuration(185000), '3m 05s');
  assert.equal(P.formatDuration(3725000), '1h 02m');
  assert.equal(P.formatDuration(null), '');
  assert.equal(P.durationMs(null, true, 100), null);
  assert.equal(P.durationMs({ settledMs: 1000, active: { since: 2000, through: 2500 } }, true, 5000), 4000);
  assert.equal(P.durationMs({ settledMs: 1000, active: { since: 2000, through: 2500 } }, false, 5000), 1500);
  assert.equal(P.formatClock(0), '');
  assert.match(P.formatClock(1700000000000), /^\d\d:\d\d:\d\d$/);
  assert.deepEqual(P.mentionTokens('@coder-1 看下，@lead 汇总'), ['coder-1', 'lead']);
});

test('并行会话：发送走 sessions.retain(address).binding.session.prompt，失败也释放；停下走 cancel', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;

  function makeSessions(promptResult, cancelResult) {
    const calls = [];
    return {
      calls,
      retain(target, options) {
        calls.push({ kind: 'retain', target, options });
        return {
          ready: Promise.resolve(),
          binding: {
            session: {
              async prompt(content, mode) {
                calls.push({ kind: 'prompt', content, mode });
                return promptResult;
              },
              async cancel() {
                calls.push({ kind: 'cancel' });
                return cancelResult;
              },
            },
          },
          release() { calls.push({ kind: 'release' }); },
        };
      },
    };
  }

  const address = { parentSessionId: 'root', childSessionId: 'c1', mode: 'continuable' };
  const ok = makeSessions({ ok: true, value: { accepted: true } }, { ok: true, value: { accepted: true } });
  assert.equal(await P.sendPrompt(ok, { kind: 'subagent', id: 'c1', name: 'coder-1', address }, '先写测试', 'steer'), true);
  assert.deepEqual(ok.calls[0].target, address);
  assert.equal(ok.calls[0].options.source, 'guizhouParallel');
  assert.deepEqual(ok.calls[1].content, [{ type: 'text', text: '先写测试' }]);
  assert.equal(ok.calls[1].mode, 'steer');
  assert.equal(ok.calls[2].kind, 'release');

  // 给 Lead：用 session id，不是地址；mode 默认 queue
  const lead = makeSessions({ ok: true, value: { accepted: true } }, { ok: true, value: { accepted: true } });
  await P.sendPrompt(lead, { kind: 'lead', id: 'root', address: null }, '你看一下', 'queue');
  assert.equal(lead.calls[0].target, 'root');
  assert.equal(lead.calls[1].mode, 'queue');

  // 主机拒绝 → 抛错带 code + message，且仍然 release
  const denied = makeSessions({ ok: false, error: { code: 'subagent/delivery-unavailable', message: '没有活的子代理树根' } }, null);
  await assert.rejects(
    P.sendPrompt(denied, { kind: 'subagent', id: 'c1', address }, 'hi', 'queue'),
    /subagent\/delivery-unavailable.*没有活的子代理树根/,
  );
  assert.equal(denied.calls[denied.calls.length - 1].kind, 'release');

  // 停下
  const stop = makeSessions(null, { ok: true, value: { accepted: true } });
  await P.cancelSession(stop, { address, id: 'c1' });
  assert.deepEqual(stop.calls.map((c) => c.kind), ['retain', 'cancel', 'release']);
  assert.deepEqual(stop.calls[0].target, address);

  await assert.rejects(P.sendPrompt(null, { id: 'x' }, 'hi', 'queue'), /sessions/);
  assert.equal(P.errorText({ code: 'a/b', message: '坏了' }), 'a/b: 坏了');
  assert.equal(P.errorText('x'), 'x');
});

test('并行会话：日志事件窗口 → 群聊条目（用户 / Lead / 子代理 / 进度 / 系统 / 流式）', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;
  const members = [
    { id: 'root', kind: 'lead', name: 'Lead', entries: ROOT_EVENTS },
    { id: 'c1', kind: 'subagent', name: 'coder-1', entries: C1_EVENTS },
  ];
  const items = P.buildStream({ members });

  assert.deepEqual(items.map((i) => i.kind), [
    'user', 'assistant', 'user', 'progress', 'assistant', 'progress', 'progress', 'system', 'streaming', 'system', 'agent',
  ]);

  const byKind = (kind) => items.filter((i) => i.kind === kind);
  assert.equal(items[0].text, '帮我做并行会话');
  assert.equal(items[0].speaker, '用户');
  assert.equal(items[0].time, 1000);

  // Lead 的 assistant 文本只取 text 块（reasoning 块不进）
  const leadAssistant = items[1];
  assert.equal(leadAssistant.kind, 'assistant');
  assert.equal(leadAssistant.speaker, 'Lead');
  assert.equal(leadAssistant.text, '好，我来派子代理');

  // 子代理的 user/message（source.kind=user）＝ 发给它的话
  const c1User = items[2];
  assert.equal(c1User.kind, 'user');
  assert.equal(c1User.text, '写卡片组件');
  assert.equal(c1User.memberId, 'c1');
  assert.equal(c1User.meta, '→ coder-1');

  // 子代理调用工具（进度）与出错结果
  const progress = byKind('progress');
  assert.equal(progress[0].speaker, 'coder-1');
  assert.match(progress[0].text, /调用工具 write_file：\{"path":"a\.js"\}/);
  assert.equal(progress[1].text, '调用工具 run_tests：{}');
  assert.equal(progress[2].text, '工具出错：有 2 条没通过');
  assert.equal(progress[2].tone, 'error');

  // 子代理 assistant 回复
  const c1Reply = byKind('assistant').find((i) => i.memberId === 'c1');
  assert.equal(c1Reply.speaker, 'coder-1');
  assert.equal(c1Reply.text, '卡片写好了');

  // 异常结束的 turn → 系统行
  const sys = byKind('system');
  assert.ok(sys.some((i) => /coder-1：这一轮出错：模型超时/.test(i.text)));
  assert.equal(sys.find((i) => /模型超时/.test(i.text)).tone, 'error');

  // subagent-settled 通知只取一段摘要（不把整段英文通知倒进流里）
  const settled = sys.find((i) => /结束了/.test(i.text));
  assert.ok(settled);
  assert.match(settled.text, /子代理 coder-1 结束了：Background subagent coder-1 finished\./);
  assert.ok(settled.text.indexOf('Its closing message') < 0);

  // agent-message：说话人解析成发送方名字，去掉 Agent X sent a message: 前缀
  const agentMsg = byKind('agent')[0];
  assert.equal(agentMsg.speaker, 'coder-1');
  assert.equal(agentMsg.text, '我卡在测试上了');

  // 流式文本（transient text-delta）合成一条「正在输出」
  const streaming = byKind('streaming')[0];
  assert.equal(streaming.speaker, 'coder-1');
  assert.equal(streaming.text, '正在输出：正在补测试…');

  // 插件注入类的 user/message 不进流
  const injected = [ev(1, 'user/message', 1, { role: 'user', source: { kind: 'plugin' }, content: [{ type: 'text', text: '注入的上下文' }] })];
  assert.deepEqual(P.extractItems({ id: 'root', kind: 'lead', entries: injected }, { names: { root: 'Lead' }, leadId: 'root' }), []);
  assert.deepEqual(P.buildStream({ members: [] }), []);
});

test('并行会话：本地发言回显与真实 user/message 去重；失败显示成 error 行；任务板事件按时间并入', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;
  const members = [{ id: 'root', kind: 'lead', name: 'Lead', entries: ROOT_EVENTS }];

  // 回显「帮我做并行会话」发给 lead：日志里 1000ms 处已有同样的 user/message → 收掉回显，只留日志那条
  const deduped = P.buildStream({
    members,
    localItems: [{
      key: 'echo:1', kind: 'user', text: '帮我做并行会话', time: 900, targets: ['root'], label: 'Lead',
    }],
  });
  assert.equal(deduped.filter((i) => i.kind === 'user' && i.text === '帮我做并行会话').length, 1);
  assert.equal(deduped.find((i) => i.kind === 'user' && i.text === '帮我做并行会话').local, undefined);

  // 没有对应的日志事件（比如刚发出去还没落盘）：回显进流，标「我」+ → 目标
  const echoed = P.buildStream({
    members,
    localItems: [{
      key: 'echo:2', kind: 'user', text: '刚发的一句话', time: 6000, targets: ['root'], label: 'Lead',
    }],
  });
  const local = echoed.find((i) => i.text === '刚发的一句话');
  assert.equal(local.kind, 'user');
  assert.equal(local.speaker, '我');
  assert.equal(local.local, true);
  assert.equal(local.meta, '→ Lead');

  // 失败的发送 → error 行，带时间
  const failed = P.buildStream({
    members: [{ id: 'root', kind: 'lead', name: 'Lead', entries: [] }],
    localItems: [{ key: 'err:1', kind: 'error', text: '发给 coder-1 失败：subagent/delivery-unavailable: 没有活的子代理树根', time: 7000, targets: [] }],
  });
  assert.equal(failed.length, 1);
  assert.equal(failed[0].kind, 'error');
  assert.equal(failed[0].tone, 'error');
  assert.match(failed[0].text, /delivery-unavailable/);

  // 任务板事件并进同一条时间线
  const mixed = P.buildStream({
    members: [{ id: 'root', kind: 'lead', name: 'Lead', entries: ROOT_EVENTS }],
    boardEvents: [{ key: 'b:1', time: 2500, text: '任务 t1「写卡片」：doing → review' }],
  });
  const sys = mixed.filter((i) => i.kind === 'system');
  assert.ok(sys.some((i) => i.text.indexOf('doing → review') >= 0));
  assert.ok(mixed[2].time === 2500 || mixed.some((i, idx) => i.time === 2500 && idx > 0));
  const times = mixed.map((i) => i.time);
  assert.deepEqual(times, times.slice().sort((a, b) => a - b));
});

test('并行会话：@名字 指定发送目标（@all / @lead / @子代理 / 不能续聊的拦住），否则按下拉框', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;
  const view = P.buildView({ rootId: 'root', list: SAMPLE_LIST, statuses: new Map(), now: 1000 });

  // 没 @：按下拉框目标
  assert.deepEqual(P.resolveTargets(view, 'lead', '普通发言').targets.map((t) => t.id), ['root']);
  assert.deepEqual(P.resolveTargets(view, 'all', '普通发言').targets.map((t) => t.id), ['c1']);
  assert.deepEqual(P.resolveTargets(view, 'c1', '普通发言').targets.map((t) => t.id), ['c1']);

  // @名字 / @描述 指定子代理（覆盖下拉框）
  assert.deepEqual(P.resolveTargets(view, 'lead', '@coder-1 帮我看下').targets.map((t) => t.id), ['c1']);
  assert.equal(P.resolveTargets(view, 'lead', '@coder-1 帮我看下').source, 'mention');
  assert.deepEqual(P.resolveTargets(view, 'lead', '@写代码 帮我看下').targets.map((t) => t.id), ['c1']);

  // @lead / @all
  assert.deepEqual(P.resolveTargets(view, 'c1', '@lead 汇总一下').targets.map((t) => t.id), ['root']);
  assert.deepEqual(P.resolveTargets(view, 'lead', '@all 报一下进度').targets.map((t) => t.id), ['c1']);
  assert.deepEqual(P.resolveTargets(view, 'lead', '@ALL 报一下进度').targets.map((t) => t.id), ['c1']);
  assert.deepEqual(P.resolveTargets(view, 'lead', '@全部 报一下进度').targets.map((t) => t.id), ['c1']);

  // 多个 @：去重
  assert.deepEqual(P.resolveTargets(view, 'lead', '@coder-1 和 @lead 看下').targets.map((t) => t.id).sort(), ['c1', 'root']);

  // @ 一个不能续聊的（一次性 c2）→ 拦住，不回退到下拉框目标
  const blocked = P.resolveTargets(view, 'lead', '@c2 帮我查一下');
  assert.deepEqual(blocked.targets, []);
  assert.deepEqual(blocked.blocked, ['c2']);

  // 不认识的 @（邮箱 / 代码）→ 当普通文字，按原目标发
  assert.deepEqual(P.resolveTargets(view, 'lead', '发到 a@b.com 吧').targets.map((t) => t.id), ['root']);
});

test('并行会话：任务板快照对比 → 系统消息（新任务 / 状态变化 / 改派 / 新 finding）', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;
  const base = {
    available: true,
    orchestrations: [{
      id: 'orch-1', title: '并行面板', status: 'active',
      tasks: [{ id: 't1', title: '写卡片', role: 'coder', status: 'doing', agent: 'coder-1', assignee: '' }],
      findings: [],
    }],
  };
  // 第一次（prev=null）只当基线，不产生消息
  assert.deepEqual(P.diffBoards(null, base, 100), []);

  const next = {
    available: true,
    orchestrations: [{
      id: 'orch-1', title: '并行面板', status: 'active',
      tasks: [
        { id: 't1', title: '写卡片', role: 'coder', status: 'review', agent: 'coder-1', assignee: '' },
        { id: 't2', title: '审查', role: 'reviewer', status: 'todo', agent: '', assignee: '' },
      ],
      findings: [{ id: 'f1', taskId: 't1', severity: 'major', message: '边界没处理' }],
    }],
  };
  const changes = P.diffBoards(base, next, 200);
  const texts = changes.map((c) => c.text);
  assert.ok(texts.some((t) => /任务 t1「写卡片」：doing → review/.test(t)));
  assert.ok(texts.some((t) => /新任务 t2「审查」/.test(t)));
  assert.ok(texts.some((t) => /审查问题（major）· t1：边界没处理/.test(t)));
  assert.ok(changes.every((c) => c.time === 200 && c.kind === 'system'));
  const findingLine = changes.find((c) => /边界没处理/.test(c.text));
  assert.equal(findingLine.tone, 'error');

  // 没变化 → 不产生消息
  assert.deepEqual(P.diffBoards(base, base, 300), []);
  // 编排模块被关掉（available:false）→ 不把它当成「任务都没了」
  assert.deepEqual(P.diffBoards(base, { available: false, orchestrations: [] }, 350), []);

  // 协作任务收口 + 任务改派
  const done = {
    available: true,
    orchestrations: [{
      id: 'orch-1', title: '并行面板', status: 'done',
      tasks: [{ id: 't1', title: '写卡片', role: 'coder', status: 'done', agent: 'coder-2', assignee: '' }],
      findings: [],
    }],
  };
  const doneTexts = P.diffBoards(base, done, 400).map((c) => c.text);
  assert.ok(doneTexts.some((t) => /协作任务「并行面板」：active → done/.test(t)));
  assert.ok(doneTexts.some((t) => /任务 t1「写卡片」：doing → done/.test(t)));
  assert.ok(doneTexts.some((t) => /任务 t1 派给 coder-2/.test(t)));
});

test('并行会话：编排任务板扁平化 + 按子代理名匹配任务', async () => {
  const { exportsObj } = await loadBundle();
  const P = exportsObj.__parallel;
  const board = {
    available: true,
    orchestrations: [
      {
        id: 'orch-1',
        title: '并行面板',
        status: 'active',
        tasks: [
          { id: 't1', title: '写卡片', role: 'coder', status: 'doing', agent: 'coder-1', assignee: '' },
          { id: 't2', title: '审查', role: 'reviewer', status: 'review', agent: '', assignee: 'reviewer-1' },
        ],
      },
    ],
  };
  const tasks = P.flattenTasks(board);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].orchId, 'orch-1');
  assert.equal(tasks[0].status, 'doing');
  assert.equal(P.taskForAgent(tasks, { name: 'coder-1', id: 'c1' }).id, 't1');
  assert.equal(P.taskForAgent(tasks, { name: 'reviewer-1', id: 'c2' }).id, 't2');
  assert.equal(P.taskForAgent(tasks, { name: 'other', id: 'c3' }), null);
  assert.deepEqual(P.flattenTasks(null), []);
});

test('并行会话：host 路由 GET /api/parallel/tasks 读当前会话的编排任务（含 open findings）；模块关掉返回 available:false', async () => {
  const { app, cleanup } = makeApp();
  try {
    const engine = app.get('orchestration');
    assert.ok(engine, 'orchestration 模块默认开着');
    const made = engine.create({ ownerId: 'local', sessionId: 'sess-1', title: '并行面板', goal: '把并行会话做出来' });
    assert.ok(made.id);
    // 记一条 open finding 和一条 resolved finding（后者不该出现在路由结果里）
    const store = engine.data.orchestrations[made.id];
    store.findings = [
      { id: 'f1', taskId: 't1', round: 1, severity: 'major', message: '边界没处理', status: 'open', createdAt: 1, createdBy: 'reviewer-1' },
      { id: 'f2', taskId: 't1', round: 1, severity: 'minor', message: '已经改好', status: 'resolved', createdAt: 1, createdBy: 'reviewer-1' },
    ];

    const res = await handleApi({
      app,
      method: 'GET',
      url: new URL('http://x/api/parallel/tasks?sessionId=sess-1'),
      body: {},
    });
    assert.equal(res.available, true);
    assert.equal(res.ownerId, 'local');
    assert.equal(res.sessionId, 'sess-1');
    assert.equal(res.orchestrations.length, 1);
    assert.equal(res.orchestrations[0].id, made.id);
    assert.equal(res.orchestrations[0].title, '并行面板');
    assert.ok(Array.isArray(res.orchestrations[0].tasks) && res.orchestrations[0].tasks.length >= 1);
    const task = res.orchestrations[0].tasks[0];
    assert.ok(task.id && task.title && task.status && task.role);
    assert.equal(res.orchestrations[0].findings.length, 1);
    assert.equal(res.orchestrations[0].findings[0].id, 'f1');
    assert.equal(res.orchestrations[0].findings[0].severity, 'major');
    assert.equal(res.orchestrations[0].findings[0].message, '边界没处理');

    const other = await handleApi({
      app,
      method: 'GET',
      url: new URL('http://x/api/parallel/tasks?sessionId=other'),
      body: {},
    });
    assert.equal(other.available, true);
    assert.equal(other.orchestrations.length, 0);

    app.setModuleEnabled('orchestration', false);
    const off = await handleApi({
      app,
      method: 'GET',
      url: new URL('http://x/api/parallel/tasks?sessionId=sess-1'),
      body: {},
    });
    assert.equal(off.available, false);
    assert.deepEqual(off.orchestrations, []);
  } finally {
    cleanup();
  }
});

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (node.props) visit(node);
  if (node.children) walk(node.children, visit);
}
function textOf(node) {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
}

test('并行会话：打开后渲染出群聊窗口（成员条 + 消息流 + 输入区），消息来自真实事件窗口', async () => {
  const listSnapshot = { ...SAMPLE_LIST, ids: ['root', 'c1', 'c2'], phase: 'ready' };
  const statuses = new Map([['c1', { running: true }]]);
  const eventsById = { root: ROOT_EVENTS, c1: C1_EVENTS, c2: [] };

  const listStore = { getSnapshot: () => listSnapshot, subscribe: () => () => {} };
  const statusStore = { getSnapshot: () => statuses, subscribe: () => () => {} };
  const sessions = {
    list: listStore,
    refresh: () => Promise.resolve(),
    refreshProjections: () => Promise.resolve(),
    retain(target) {
      const id = typeof target === 'string' ? target : target.childSessionId;
      const entries = eventsById[id] || [];
      const source = {
        getSnapshot: () => ({ entries, hasMore: false, revision: 1 }),
        subscribe: () => () => {},
      };
      return {
        ready: Promise.resolve(),
        binding: {
          session: { prompt: async () => ({ ok: true }), cancel: async () => ({ ok: true }), loadOlder: async () => {} },
          eventSource: source,
        },
        release() {},
      };
    },
  };
  const slots = {
    inject: (n, cb) => cb(),
    register: (options, comp) => {
      if (options.name === 'conversation.session.header.actions') component = comp;
      return () => {};
    },
  };
  let component = null;

  // 假 React 的 useState 按调用序号覆盖初值：0 = open（打开），13 = list 快照，14 = statuses 快照。
  // 假 React 没有 useSyncExternalStore，两个 pUseStore 走 useState+useEffect 兜底，各占一个 effect 槽，
  // 所以 retain 那段 effect 的序号是 6（0 切会话、1/2 store 兜底、3 读表、4 Esc、5 投影、6 retain、7 订阅 eventSource、8 释放、9 任务板、10 贴底）。
  // 第一次渲染跑 retain effect 把 retainedRef 填上；第二次渲染读事件窗口渲染消息流。
  const react = makeReact({ 0: true, 13: listSnapshot, 14: statuses }, [6]);
  const { exportsObj } = await loadBundle(react);
  exportsObj.apply({
    get: (name) => {
      if (name === 'slots') return slots;
      if (name === 'sessions') return sessions;
      if (name === 'uiSession') return { sessionStatus: statusStore };
      return undefined;
    },
  });
  assert.equal(typeof component, 'function');

  const renderOnce = () => {
    react.resetCounters();
    const headerEl = component({ sessionId: 'root' });
    const headerTree = headerEl.type(headerEl.props);
    const ps = headerTree.children[1];
    return ps.type(ps.props);
  };

  const out1 = renderOnce();           // 跑 retain effect（sessions.retain 填 retainedRef）
  assert.deepEqual(react.errors, []);
  assert.equal(out1.type, 'Fragment');
  const overlay = out1.children[1];
  assert.equal(overlay.props.className, 'gz-parallel-overlay');
  const win = overlay.children[0];
  assert.equal(win.props.className, 'gz-parallel-window');
  assert.equal(win.props.role, 'dialog');

  // 第二次渲染：retainedRef 已有 eventSource → members 读到事件 → 消息流有内容
  // （retain effect 再跑一次也无害：wanted 和 held 一样时它什么都不改）
  const out2 = renderOnce();
  const overlay2 = out2.children[1];
  const win2 = overlay2.children[0];
  const [head, members, stream, compose] = win2.children;
  assert.equal(head.props.className, 'gz-parallel-head');
  assert.equal(members.props.className, 'gz-parallel-members');
  assert.equal(stream.props.className, 'gz-parallel-stream');
  assert.equal(compose.props.className, 'gz-parallel-compose');

  // 成员条：Lead + 3 个子代理（c1 / c2 / ext），c1 在跑
  const chipEls = [];
  walk(members, (el) => {
    const cls = typeof el.props.className === 'string' ? el.props.className : '';
    if ((' ' + cls + ' ').indexOf(' gz-parallel-chip ') >= 0) chipEls.push(el);
  });
  assert.equal(chipEls.length, 4);
  assert.match(textOf(members), /Lead/);
  assert.match(textOf(members), /coder-1/);
  assert.match(textOf(members), /运行中/);

  // 消息流：5 条气泡（Lead 的 user/assistant/agent-message、c1 的 user/assistant）+ 进度 / 系统 / 流式行
  const bubbleEls = [];
  const lineEls = [];
  walk(stream, (el) => {
    const cls = typeof el.props.className === 'string' ? el.props.className : '';
    if (cls.indexOf('gz-pc-msg') === 0) bubbleEls.push(el);
    if (cls.indexOf('gz-pc-line') === 0) lineEls.push(el);
  });
  assert.equal(bubbleEls.length, 5);
  const streamText = textOf(stream);
  assert.match(streamText, /帮我做并行会话/);
  assert.match(streamText, /好，我来派子代理/);
  assert.match(streamText, /写卡片组件/);
  assert.match(streamText, /卡片写好了/);
  assert.match(streamText, /我卡在测试上了/);
  assert.match(streamText, /调用工具 write_file/);
  assert.match(streamText, /子代理 coder-1 结束了/);
  assert.match(streamText, /正在输出：正在补测试/);
  assert.ok(lineEls.length >= 5, '进度 / 系统 / 流式行都应渲染');
  // 每条的发言人 / 时间（HH:MM:SS）
  assert.match(streamText, /Lead/);
  assert.match(streamText, /coder-1/);
  assert.match(streamText, /\d\d:\d\d:\d\d/);

  // 输入区：对象下拉（Lead + 全部 + 3 个子代理 = 5 项）、方式下拉、textarea、发送按钮
  const selects = [];
  walk(compose, (el) => { if (el.type === 'select') selects.push(el); });
  assert.equal(selects.length, 2);
  assert.equal(selects[0].children[0].length, 5);
  const textareas = [];
  walk(compose, (el) => { if (el.type === 'textarea') textareas.push(el); });
  assert.equal(textareas.length, 1);
  assert.match(textOf(compose), /可 @/);
});
