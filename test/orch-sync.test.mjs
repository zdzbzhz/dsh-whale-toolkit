import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import { makeApp } from './_helper.mjs';
import { createOrchestrationService } from '../src/services/orchestration.js';
import {
  OrchestrationSync,
  callerIsSubagent,
  planTeamActions,
  teamDesiredStatus,
  teamWriteScopes,
  teamSubject,
  normalizeAgentName,
  extractSubagentOutput,
} from '../src/services/orchestration-sync.js';
import { createToolDefinitions } from '../src/tools/definitions.js';

let clock = 1_800_000_000_000;
const tick = () => {
  clock += 1000;
  return clock;
};
const svcNew = () => createOrchestrationService({ now: tick });

function buildTools(app, hostServices = {}) {
  const defs = createToolDefinitions({
    ownerConfig: app.ownerConfig(),
    appConfig: app.config,
    getService: (n) => app.get(n),
    host: { service: (n) => (Object.prototype.hasOwnProperty.call(hostServices, n) ? hostServices[n] : null) },
  });
  return Object.fromEntries(defs.map((d) => [d.name, d]));
}

async function callTool(tools, name, args = {}, agent = { session: { id: 'sess-1' } }) {
  assert.ok(tools[name], `缺少工具 ${name}`);
  const res = await tools[name].execute(args, { agent });
  return res?.result;
}

/** 假 agentTeams：实现 DSH TeamService 的 createTask / updateTask(CAS) / listTasks / isEnabled。 */
function fakeAgentTeams({ enabled = true } = {}) {
  let next = 1;
  const tasks = new Map();
  const calls = [];
  const view = (t) => ({ ...t, blockedBy: [...t.blockedBy], writeScopes: [...t.writeScopes], ready: t.status === 'pending', writeScopeWarnings: [] });
  return {
    tasks,
    calls,
    isEnabled: () => enabled,
    async createTask(caller, req) {
      const id = `team-${next++}`;
      const t = { id, revision: 1, subject: req.subject, description: req.description, status: 'pending', blockedBy: [...(req.blockedBy ?? [])], writeScopes: [...(req.writeScopes ?? [])], ownerName: null };
      tasks.set(id, t);
      calls.push({ op: 'create', id, subject: req.subject, blockedBy: [...(req.blockedBy ?? [])], writeScopes: [...(req.writeScopes ?? [])] });
      return view(t);
    },
    async updateTask(caller, req) {
      const t = tasks.get(req.taskId);
      if (!t) throw new Error(`team task "${req.taskId}" not found`);
      if (req.expectedRevision !== t.revision) throw new Error('team task revision mismatch');
      calls.push({ op: 'update', id: t.id, action: req.action });
      if (req.action === 'claim') {
        if (t.status !== 'pending') throw new Error('only pending can claim');
        t.status = 'in_progress';
      } else if (req.action === 'release') {
        if (t.status !== 'in_progress') throw new Error('only in_progress can release');
        t.status = 'pending';
      } else if (req.action === 'complete') {
        if (t.status !== 'in_progress') throw new Error('only in_progress can complete');
        t.status = 'completed';
      } else if (req.action === 'reopen') {
        if (t.status !== 'completed') throw new Error('only completed can reopen');
        t.status = 'pending';
      } else if (req.action === 'edit') {
        if (req.description !== undefined) t.description = req.description;
        if (req.subject !== undefined) t.subject = req.subject;
      } else {
        throw new Error(`unsupported action ${req.action}`);
      }
      t.revision += 1;
      return view(t);
    },
    async listTasks() {
      return [...tasks.values()].map(view);
    },
  };
}

function fakeSubagents() {
  const calls = [];
  return {
    calls,
    providers: new Map([['spawn', {}]]),
    rootOf(agent) {
      return agent;
    },
    async startActivation(spec) {
      calls.push(spec);
      return { name: spec.name, childId: `child-${calls.length}` };
    },
  };
}

/* ------------------------------ 子代理回填（纯服务） ------------------------------ */

test('编排回填：子代理 completed 未提交写提醒；异常停止自动 failed；已推进只记 lastRun', () => {
  const svc = svcNew();
  svc.create({ goal: 'g', sessionId: 'sess-1', tasks: [{ id: 't1', title: '写代码', role: 'coder' }, { id: 't2', title: '再写一个', role: 'coder' }] });
  const id = 'orch-1';
  svc.recordDispatch('local', id, 't1', { mode: 'auto', agent: 'coder-t1', provider: 'spawn', kind: 'start', childId: 'child-1' });

  // subagent/start：把 runId 记到派发记录上
  const started = svc.noteSubagentStart({ id: 'child-1', runId: 'run-1', parentSessionId: 'sess-1' });
  assert.equal(started.matched, true);
  let orch = svc.get('local', id);
  assert.equal(orch.tasks[0].dispatch.runId, 'run-1');
  assert.equal(orch.tasks[0].dispatch.childId, 'child-1');

  // 子代理结束（completed）但任务还在 todo（没 submit）→ 状态不变 + 回填提醒 + 清 dispatch（可重派）
  const r1 = svc.backfillSubagentEnd({
    id: 'child-1',
    runId: 'run-1',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: '写完了，测试通过' }],
  });
  assert.equal(r1.matched, true);
  assert.equal(r1.action, 'reminder');
  assert.equal(r1.from, 'todo');
  assert.equal(r1.to, 'todo');
  orch = svc.get('local', id);
  assert.equal(orch.tasks[0].status, 'todo');
  assert.match(orch.tasks[0].backfill.text, /已结束（completed）/);
  assert.match(orch.tasks[0].backfill.text, /没 start\/submit/);
  assert.equal(orch.tasks[0].lastRun.output, '写完了，测试通过');
  assert.equal(orch.tasks[0].lastRun.stopReason, 'completed');
  assert.equal(orch.tasks[0].dispatch, null);
  assert.equal(orch.tasks[0].subagentRuns.length, 1);
  assert.ok(svc.view(orch).backfill.some((b) => b.taskId === 't1'));
  assert.match(svc.view(orch).next.map((a) => a.text).join(' '), /已结束（completed）/);
  assert.ok(orch.logs.some((l) => l.type === 'subagent.end'));

  // 推进（start）→ 回填提醒清掉
  svc.advance('local', id, { action: 'start', taskId: 't1', by: 'coder-t1' });
  orch = svc.get('local', id);
  assert.equal(orch.tasks[0].backfill, null);

  // submit → review；派 reviewer；reviewer 结束但没 review → review 不变 + 提醒
  svc.advance('local', id, { action: 'submit', taskId: 't1', summary: '做完了' });
  svc.recordDispatch('local', id, 't1', { mode: 'auto', agent: 'reviewer-t1', provider: 'spawn', kind: 'review', childId: 'child-2' });
  const r2 = svc.backfillSubagentEnd({ id: 'child-2', stopReason: 'completed' });
  assert.equal(r2.action, 'reminder');
  assert.equal(r2.to, 'review');
  orch = svc.get('local', id);
  assert.match(orch.tasks[0].backfill.text, /审查子代理/);
  assert.equal(orch.tasks[0].dispatch, null);

  // 审查通过 → done；之后 coder 子代理再结束（completed）只记 lastRun，不改状态
  svc.review('local', id, { taskId: 't1', verdict: 'pass', reviewer: 'rev-1' });
  assert.equal(svc.get('local', id).tasks[0].backfill, null);
  svc.recordDispatch('local', id, 't2', { mode: 'auto', agent: 'coder-t2', provider: 'spawn', kind: 'start', childId: 'child-3' });
  svc.advance('local', id, { action: 'start', taskId: 't2', by: 'coder-t2' });
  const r3 = svc.backfillSubagentEnd({ id: 'child-3', stopReason: 'error' });
  assert.equal(r3.action, 'failed');
  assert.equal(r3.to, 'failed');
  orch = svc.get('local', id);
  assert.equal(orch.tasks[1].status, 'failed');
  assert.equal(orch.tasks[1].failedReason, 'subagent_error');
  assert.equal(orch.tasks[1].dispatch, null);
  assert.match(orch.tasks[1].backfill.text, /自动标 failed\(subagent_error\)/);
  assert.ok(orch.tasks[1].history.some((h) => h.action === 'subagent.fail'));

  // done 任务的子代理再结束：只记录
  const doneBackfill = svc.backfillSubagentEnd({ id: 'child-2', stopReason: 'completed' });
  orch = svc.get('local', id);
  assert.equal(orch.tasks[0].status, 'done');
  assert.equal(orch.tasks[0].backfill, null);
  assert.equal(doneBackfill.action, 'recorded');

  // 未知 run / 未派过子代理的 orch：不抛错，matched=false
  assert.equal(svc.backfillSubagentEnd({ id: 'nope', runId: 'nope' }, { name: 'nobody' }).matched, false);
  assert.equal(svc.noteSubagentStart({ id: 'nope' }, { name: 'nobody' }).matched, false);
});

test('编排回填：按名字匹配（instruct 手动派也能对上）、parent 会话隔离、子代理名取最后一段', () => {
  const svc = svcNew();
  svc.create({ goal: 'g', sessionId: 'sess-A', tasks: [{ id: 't1', title: '写代码', role: 'coder' }] });
  // instruct 模式没走 recordDispatch：靠建议名 coder-t1 对上（模型面名字是 lead/coder-t1）
  const s = svc.noteSubagentStart({ id: 'c9', runId: 'r9', parentSessionId: 'sess-A' }, { name: 'lead/coder-t1' });
  assert.equal(s.matched, true);
  let orch = svc.get('local', 'orch-1');
  assert.equal(orch.tasks[0].agent, 'coder-t1');
  assert.equal(orch.tasks[0].dispatch.mode, 'instruct');
  assert.equal(orch.tasks[0].dispatch.linkedBy, 'subagent/start');
  const r = svc.backfillSubagentEnd({ id: 'c9', stopReason: 'completed' });
  assert.equal(r.matched, true);
  assert.equal(r.taskId, 't1');

  // 另一个会话（parentSessionId 对不上）的同名子代理 → 不认
  const svc2 = svcNew();
  svc2.create({ goal: 'g', sessionId: 'sess-A', tasks: [{ id: 't1', title: '写代码', role: 'coder' }] });
  assert.equal(svc2.noteSubagentStart({ id: 'x', parentSessionId: 'sess-B' }, { name: 'coder-t1' }).matched, false);
  assert.equal(svc2.noteSubagentStart({ id: 'y', parentSessionId: 'sess-A' }, { name: 'other-agent' }).matched, false);

  assert.equal(normalizeAgentName('lead/coder-t1'), 'coder-t1');
  assert.equal(normalizeAgentName('coder-t1'), 'coder-t1');
  assert.equal(normalizeAgentName(''), '');
  assert.equal(extractSubagentOutput([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(extractSubagentOutput('plain'), 'plain');
});

test('编排回填：OrchestrationSync 包装 onSubagentStart/onSubagentEnd（拿不到名字也能按 childId 对上）', () => {
  const svc = svcNew();
  svc.create({ goal: 'g', sessionId: 'sess-1', tasks: [{ id: 't1', title: '写代码', role: 'coder' }] });
  svc.recordDispatch('local', 'orch-1', 't1', { mode: 'auto', agent: 'coder-t1', provider: 'spawn', kind: 'start', childId: 'kid-1' });
  const sync = new OrchestrationSync({ service: svc, now: tick });
  const s = sync.onSubagentStart({ id: 'kid-1', runId: 'run-7', parentSessionId: 'sess-1' });
  assert.equal(s.matched, true);
  const e = sync.onSubagentEnd({ id: 'kid-1', runId: 'run-7', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'ok' }] });
  assert.equal(e.matched, true);
  assert.equal(e.action, 'reminder');
  assert.match(svc.get('local', 'orch-1').tasks[0].backfill.text, /completed/);
});

/* ------------------------------ Team 映射工具函数 ------------------------------ */

test('编排 Team 映射：状态映射、CAS 动作序列、写作用域过滤、subject 截断', () => {
  assert.equal(teamDesiredStatus('todo'), 'pending');
  assert.equal(teamDesiredStatus('doing'), 'in_progress');
  assert.equal(teamDesiredStatus('review'), 'in_progress');
  assert.equal(teamDesiredStatus('done'), 'completed');
  assert.equal(teamDesiredStatus('failed'), 'pending');

  assert.deepEqual(planTeamActions('pending', 'in_progress'), ['claim']);
  assert.deepEqual(planTeamActions('pending', 'completed'), ['claim', 'complete']);
  assert.deepEqual(planTeamActions('pending', 'pending'), []);
  assert.deepEqual(planTeamActions('in_progress', 'pending'), ['release']);
  assert.deepEqual(planTeamActions('in_progress', 'completed'), ['complete']);
  assert.deepEqual(planTeamActions('in_progress', 'in_progress'), []);
  assert.deepEqual(planTeamActions('completed', 'pending'), ['reopen']);
  assert.deepEqual(planTeamActions('completed', 'in_progress'), ['reopen', 'claim']);
  assert.deepEqual(planTeamActions('completed', 'completed'), []);
  assert.deepEqual(planTeamActions('deleted', 'in_progress'), ['claim']);

  assert.deepEqual(teamWriteScopes(['src/**', 'E:/abs/path', '/root/x', 'a/../b', './docs/', 'src\\win\\']), ['src/**', 'docs', 'src/win']);
  assert.equal(teamSubject({ id: 'orch-1' }, { id: 't1', title: 'x'.repeat(300) }).length, 200);
  assert.equal(teamSubject({ id: 'orch-1' }, { id: 't1', title: '写码' }), '[orch-1/t1] 写码');

  assert.equal(callerIsSubagent({ session: { header: { origin: 'subagent' } } }), true);
  assert.equal(callerIsSubagent({ session: { header: { delegationDepth: 1 } } }), true);
  assert.equal(callerIsSubagent({ session: { header: {} } }), false);
});

/* ------------------------------ Team 镜像（工具 + 假 agentTeams） ------------------------------ */

test('编排 Team 同步：create/advance/review/finish 镜像到 team_task_*（claim/complete/reopen/edit）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const team = fakeAgentTeams();
    const tools = buildTools(app, { agentTeams: team });
    const created = await callTool(tools, 'guizhou_orch_create', {
      goal: '给台账加导出',
      tasks: [
        { id: 'a', title: '写导出', role: 'coder', writeScopes: ['src/export.js'] },
        { id: 'b', title: '补测试', role: 'tester', dependsOn: ['a'], writeScopes: ['test/'] },
      ],
    });
    assert.match(created, /Team 模式：已开启/);
    assert.match(created, /Team 同步：已镜像 2\/2 个任务（新建 2 · 更新 0 · 无变化 2）/);
    assert.equal(team.tasks.size, 2);
    const [t1, t2] = [...team.tasks.values()];
    assert.equal(t1.subject, '[orch-1/a] 写导出');
    assert.match(t1.description, /总目标：给台账加导出/);
    assert.match(t1.description, /验收：/);
    assert.deepEqual(t1.writeScopes, ['src/export.js']);
    assert.deepEqual(t2.blockedBy, [t1.id]);
    assert.equal(t1.status, 'pending');
    let orch = app.get('orchestration').get('local', 'orch-1');
    assert.equal(orch.tasks[0].teamLink.teamTaskId, t1.id);
    assert.equal(orch.tasks[1].teamLink.teamTaskId, t2.id);
    assert.match(orch.teamSync.text, /已镜像 2\/2/);

    // start a → claim（in_progress）
    const started = await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 'a', action: 'start', by: 'coder-a' });
    assert.match(started, /Team 同步：/);
    assert.equal(team.tasks.get(t1.id).status, 'in_progress');
    // submit a（review 也是 in_progress）→ 不变
    await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 'a', action: 'submit', summary: '写完了' });
    assert.equal(team.tasks.get(t1.id).status, 'in_progress');
    // 审查通过 → completed
    const reviewed = await callTool(tools, 'guizhou_orch_review', { orchId: 'orch-1', taskId: 'a', verdict: 'pass', reviewer: 'rev' });
    assert.match(reviewed, /Team 同步：/);
    assert.equal(team.tasks.get(t1.id).status, 'completed');
    // reopen → pending（completed→pending）；再 start → claim
    await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 'a', action: 'reopen' });
    assert.equal(team.tasks.get(t1.id).status, 'pending');

    // fail b → 仍是 pending，但 description 标失败原因（edit）
    const failed = await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 'b', action: 'fail', reason: '没写测试' });
    assert.equal(team.tasks.get(t2.id).status, 'pending');
    assert.match(team.tasks.get(t2.id).description, /失败原因（编排）：没写测试/);
    assert.match(failed, /Team 同步：/);

    // status → 任务行带 Team 任务 id + Team 同步摘要
    const st = await callTool(tools, 'guizhou_orch_status', { orchId: 'orch-1' });
    assert.match(st, new RegExp(`Team 任务 ${t1.id}`));
    assert.match(st, /Team 同步：已镜像 2\/2/);

    // 反向提醒：Team 侧把 a 完成了，编排侧 a 还在 pending（reopen 后）→ 只写提醒，不改编排状态；
    // 镜像仍按编排状态把 Team 任务对齐回 pending（单向镜像，不反向改状态）
    team.tasks.get(t1.id).status = 'completed';
    team.tasks.get(t1.id).revision += 1;
    const st2 = await callTool(tools, 'guizhou_orch_status', { orchId: 'orch-1' });
    assert.match(st2, /Team 提醒：Team 任务 .* 曾被标 completed，但编排任务 a 仍是 todo/);
    orch = app.get('orchestration').get('local', 'orch-1');
    assert.equal(orch.tasks[0].status, 'todo');
    assert.equal(team.tasks.get(t1.id).status, 'pending');

    // reopen a 再 start（清提醒并 claim）
    await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 'a', action: 'start' });
    orch = app.get('orchestration').get('local', 'orch-1');
    assert.equal(orch.tasks[0].teamSyncNotice, null);
    assert.equal(team.tasks.get(t1.id).status, 'in_progress');

    // 收口（force）→ Team 侧 a done（complete）；b 还 failed→pending
    const fin = await callTool(tools, 'guizhou_orch_finish', { orchId: 'orch-1', status: 'stopped', note: '先停' });
    assert.match(fin, /已收口：stopped/);
  } finally {
    cleanup();
  }
});

test('编排 Team 同步：Team 未开启 / 没服务 / 子代理调用 → 跳过写清现状，不崩', async () => {
  const { app, cleanup } = makeApp();
  try {
    const off = fakeAgentTeams({ enabled: false });
    const toolsOff = buildTools(app, { agentTeams: off });
    const created = await callTool(toolsOff, 'guizhou_orch_create', { goal: 'g', tasks: [{ id: 'a', title: 'A' }] });
    assert.match(created, /Team 模式：未开启/);
    assert.doesNotMatch(created, /Team 同步：/);
    assert.equal(off.tasks.size, 0);
    assert.equal(app.get('orchestration').get('local', 'orch-1').tasks[0].teamLink, null);
    const st = await callTool(toolsOff, 'guizhou_orch_status', { orchId: 'orch-1' });
    assert.match(st, /Team 模式：未开启/);
    assert.doesNotMatch(st, /Team 同步：/);

    // 子代理会话（origin=subagent）调用 → 不镜像
    const on = fakeAgentTeams();
    const toolsOn = buildTools(app, { agentTeams: on });
    const subAgent = { session: { id: 'sess-sub', header: { origin: 'subagent' } } };
    const c2 = await callTool(toolsOn, 'guizhou_orch_create', { goal: 'g2', tasks: [{ id: 'x', title: 'X' }] }, subAgent);
    assert.doesNotMatch(c2, /Team 同步：/);
    assert.equal(on.tasks.size, 0);

    // Team 服务抛错 → 不崩（工具照常返回任务板）
    const broken = {
      isEnabled: () => true,
      createTask: async () => {
        throw new Error('boom');
      },
      updateTask: async () => {
        throw new Error('boom');
      },
      listTasks: async () => {
        throw new Error('list boom');
      },
    };
    const toolsBroken = buildTools(app, { agentTeams: broken });
    const c3 = await callTool(toolsBroken, 'guizhou_orch_create', { goal: 'g3', tasks: [{ id: 'y', title: 'Y' }] });
    assert.match(c3, /Team 同步：宿主没有|Team 同步：读取 Team 任务失败|Team 同步：已镜像/);
    const stBroken = await callTool(toolsBroken, 'guizhou_orch_status', { orchId: 'orch-3' });
    assert.match(stBroken, /读取 Team 任务失败|Team 同步/);

    // OrchestrationSync 直接调用：无服务/未开启/子代理 → skipped + reason
    const service = app.get('orchestration');
    const sync = new OrchestrationSync({ service, now: tick });
    const noSvc = await sync.syncToTeam({ session: { id: 's' } }, 'local', 'orch-1', null);
    assert.equal(noSvc.skipped, true);
    assert.match(noSvc.reason, /没有 agentTeams/);
    const disabled = await sync.syncToTeam({ session: { id: 's' } }, 'local', 'orch-1', fakeAgentTeams({ enabled: false }));
    assert.equal(disabled.skipped, true);
    assert.match(disabled.reason, /Team 模式未开启/);
    const sub = await sync.syncToTeam({ session: { id: 's', header: { origin: 'subagent' } } }, 'local', 'orch-1', fakeAgentTeams());
    assert.equal(sub.skipped, true);
    assert.match(sub.reason, /子代理/);
  } finally {
    cleanup();
  }
});

/* ------------------------------ apply() + 事件驱动回填 ------------------------------ */

test('编排回填：经 apply() 订阅 subagent/start / subagent/end，自动派发后事件回填任务板', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-orch-sync-'));
  const tools = new Map();
  const handlers = new Map();
  const disposers = [];
  const subagents = fakeSubagents();
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {}, context: () => () => {} };
      if (name === 'tools') {
        return {
          register(def) {
            tools.set(def.name, def);
            return () => tools.delete(def.name);
          },
        };
      }
      if (name === 'subagents') return subagents;
      return undefined;
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
      return () => {};
    },
  };
  apply(ctx, { dataDir: dir, settingsUi: { enabled: false } });
  try {
    assert.equal(tools.size, 40);
    assert.ok(handlers.has('subagent/start'), '应订阅 subagent/start');
    assert.ok(handlers.has('subagent/end'), '应订阅 subagent/end');
    const agent = { session: { id: 'sess-real', header: {} } };
    const created = (await tools.get('guizhou_orch_create').execute({ goal: 'g', tasks: [{ id: 'a', title: '写代码', role: 'coder' }] }, { agent })).result;
    assert.match(created, /协作任务 orch-1/);
    const out = (await tools.get('guizhou_orch_dispatch').execute({ orchId: 'orch-1', taskId: 'a', mode: 'auto' }, { agent })).result;
    assert.match(out, /已自动派发 subagent coder-a/);
    assert.equal(subagents.calls.length, 1);
    assert.equal(subagents.calls[0].name, 'coder-a');

    // 派发记录带上 childId（事件 info.id 靠它精确匹配）
    const board0 = (await tools.get('guizhou_orch_status').execute({ orchId: 'orch-1' }, { agent })).result;
    assert.match(board0, /\[todo\] a《写代码》/);

    // subagent/start：名字拿不到也能按 childId 记上 runId
    handlers.get('subagent/start')({ id: 'child-1', runId: 'run-e', provider: 'spawn', parentSessionId: 'sess-real', local: true });
    // subagent/end（completed，但任务没 submit）→ 回填提醒写回任务板
    handlers.get('subagent/end')({
      id: 'child-1',
      runId: 'run-e',
      provider: 'spawn',
      parentSessionId: 'sess-real',
      local: true,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '写完了，测试通过' }],
    });
    const board1 = (await tools.get('guizhou_orch_status').execute({ orchId: 'orch-1' }, { agent })).result;
    assert.match(board1, /\[todo\] a《写代码》/);
    assert.match(board1, /回填：子代理 coder-a 已结束（completed），但任务 a 还是 todo/);
    assert.match(board1, /上次子代理 coder-a 结束（completed）：写完了，测试通过/);

    // 回填后 dispatch 已清 → 可再次 auto 派发（child-2）；再以 error 结束 → 自动标 failed
    const out2 = (await tools.get('guizhou_orch_dispatch').execute({ orchId: 'orch-1', taskId: 'a', mode: 'auto' }, { agent })).result;
    assert.match(out2, /已自动派发 subagent coder-a/);
    assert.equal(subagents.calls.length, 2);
    handlers.get('subagent/end')({ id: 'child-2', provider: 'spawn', parentSessionId: 'sess-real', local: true, stopReason: 'error' });
    const board2 = (await tools.get('guizhou_orch_status').execute({ orchId: 'orch-1' }, { agent })).result;
    assert.match(board2, /\[failed\] a《写代码》/);
    assert.match(board2, /失败原因 subagent_error/);
    assert.match(board2, /回填：子代理 coder-a 以 error 结束 → 自动标 failed\(subagent_error\)/);
  } finally {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});
