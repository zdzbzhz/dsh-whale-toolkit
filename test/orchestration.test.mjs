import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import { createApp } from '../src/app.js';
import { makeApp } from './_helper.mjs';
import {
  createOrchestrationService,
  defaultPlan,
  topoOrder,
  depsSatisfied,
  scopeConflict,
  overlappingScopes,
  activeScopeConflicts,
  planScopeConflicts,
  normalizeTeam,
} from '../src/services/orchestration.js';
import { pickNextTask, suggestedAgentName, teamStatusOf } from '../src/services/orchestration-dispatch.js';
import { createToolDefinitions } from '../src/tools/definitions.js';

let clock = 1_800_000_000_000;
const tick = () => {
  clock += 1000;
  return clock;
};
const svcNew = (config = {}) => createOrchestrationService({ config, now: tick });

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

function fakeSubagents({ rootSelf = true, providers = ['spawn'], failFirstDup = false, depthCap = null } = {}) {
  const calls = [];
  let dupCount = 0;
  return {
    calls,
    providers: new Map(providers.map((p) => [p, {}])),
    ...(depthCap === null ? {} : { resolveMaxDepth: () => depthCap }),
    rootOf(agent) {
      return rootSelf ? agent : { session: { id: 'root-other' } };
    },
    async startActivation(spec) {
      calls.push(spec);
      if (failFirstDup && dupCount === 0) {
        dupCount += 1;
        const error = new Error('DUPLICATE_AGENT_NAME: name already taken');
        error.code = 'DUPLICATE_AGENT_NAME';
        throw error;
      }
      return { name: spec.name };
    },
  };
}

/* ------------------------------ 任务图 ------------------------------ */

test('编排：任务图拆分与拓扑排序（默认计划 / 乱序依赖 / 非法图）', () => {
  const svc = svcNew();
  const plan = defaultPlan('做一个小工具', ['src/**']);
  assert.deepEqual(plan.map((p) => p.id), ['t1', 't2', 't3', 't4']);
  assert.deepEqual(plan.map((p) => p.role), ['planner', 'coder', 'tester', 'integrator']);
  assert.deepEqual(plan[1].dependsOn, ['t1']);
  assert.deepEqual(plan[2].dependsOn, ['t2']);
  assert.deepEqual(plan[3].dependsOn, ['t2', 't3']);
  assert.deepEqual(plan[1].writeScopes, ['src/**']);

  // 乱序 + 多依赖 → 依赖在前
  const order = topoOrder([
    { id: 'c', dependsOn: ['a', 'b'] },
    { id: 'b', dependsOn: ['a'] },
    { id: 'a', dependsOn: [] },
  ]);
  assert.deepEqual(order, ['a', 'b', 'c']);

  // 不传 tasks → 默认 4 步计划
  const orch = svc.create({ goal: '加一个搜索框', writeScopes: ['src/components/'] });
  assert.equal(orch.tasks.length, 4);
  assert.equal(orch.status, 'active');
  assert.equal(orch.limits.maxRounds, 2);
  assert.equal(orch.limits.maxParallel, 3);
  assert.equal(orch.tasks[1].writeScopes[0], 'src/components');

  // 自定义乱序任务 + 自动 id 避开手动 id
  const o2 = svc.create({
    goal: 'x',
    tasks: [
      { id: 'ui', title: 'UI', role: 'coder' },
      { id: 'api', title: 'API', role: 'coder' },
      { title: '联调', role: 'integrator', dependsOn: ['ui', 'api'] },
    ],
  });
  assert.deepEqual(topoOrder(o2.tasks), ['ui', 'api', 't1']);
  assert.equal(o2.tasks[2].id, 't1');

  // reviewer 任务的依赖允许处于 review 或 done（审查对象已提交待审）
  const reviewerTasks = [
    { id: 'r', title: '审', role: 'reviewer', dependsOn: ['c'] },
    { id: 'c', title: '码', role: 'coder', status: 'review' },
  ];
  assert.equal(depsSatisfied(reviewerTasks, reviewerTasks[0]), true);
  assert.equal(depsSatisfied(reviewerTasks, { ...reviewerTasks[0], role: 'coder' }), false);

  // 非法：未知依赖 / 自依赖 / 成环 / 重复 id / 空目标 / 未知角色
  assert.throws(() => svc.create({ goal: 'x', tasks: [{ id: 'a', title: 'A', dependsOn: ['zz'] }] }), /不存在的任务 zz/);
  assert.throws(() => svc.create({ goal: 'x', tasks: [{ id: 'a', title: 'A', dependsOn: ['a'] }] }), /不能依赖自己/);
  assert.throws(
    () => svc.create({ goal: 'x', tasks: [{ id: 'a', title: 'A', dependsOn: ['b'] }, { id: 'b', title: 'B', dependsOn: ['a'] }] }),
    /成环/,
  );
  assert.throws(() => svc.create({ goal: 'x', tasks: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] }), /重复/);
  assert.throws(() => svc.create({ goal: '   ' }), /goal/);
  assert.throws(() => svc.create({ goal: 'x', tasks: [{ id: 'a', title: 'A', role: 'hacker' }] }), /角色/);
});

test('编排：plan 追加/替换/改任务与任务数上限', () => {
  const svc = svcNew();
  const orch = svc.create({ goal: 'g', maxTasks: 3, tasks: [{ id: 'a', title: 'A' }] });
  const id = orch.id;

  assert.equal(svc.plan('local', id, { tasks: [{ id: 'b', title: 'B', dependsOn: ['a'] }] }).tasks.length, 2);
  // 依赖未知 → 拒绝，且内存不被改坏
  assert.throws(() => svc.plan('local', id, { tasks: [{ id: 'c', title: 'C', dependsOn: ['nope'] }] }), /不存在的任务 nope/);
  assert.equal(svc.get('local', id).tasks.length, 2);
  // 超过 maxTasks
  assert.throws(() => svc.plan('local', id, { tasks: [{ id: 'c', title: 'C' }, { id: 'd', title: 'D' }] }), /超过上限 3/);
  // 追加 1 个 OK
  svc.plan('local', id, { tasks: [{ id: 'c', title: 'C', role: 'tester', dependsOn: ['b'] }] });
  assert.equal(svc.get('local', id).tasks.length, 3);

  // replace 在所有任务 todo 时允许
  const replaced = svc.plan('local', id, {
    replace: true,
    tasks: [
      { id: 'x', title: 'X', writeScopes: ['src/x.js'] },
      { id: 'y', title: 'Y', dependsOn: ['x'] },
    ],
  });
  assert.deepEqual(replaced.tasks.map((t) => t.id), ['x', 'y']);

  // 改任务
  const updated = svc.updateTask('local', id, 'x', { writeScopes: ['src/x/**'], acceptance: '测试过' });
  assert.deepEqual(updated.tasks[0].writeScopes, ['src/x/**']);
  assert.equal(updated.tasks[0].acceptance, '测试过');

  // 开始后：不能改 role / dependsOn / writeScopes，可以改 acceptance
  svc.advance('local', id, { action: 'start', taskId: 'x', by: 'coder-a' });
  assert.throws(() => svc.updateTask('local', id, 'x', { role: 'tester' }), /已是 doing/);
  assert.equal(svc.updateTask('local', id, 'x', { acceptance: '改验收' }).tasks[0].acceptance, '改验收');
  // 有任务开始后不能整体替换
  assert.throws(() => svc.plan('local', id, { replace: true, tasks: [{ id: 'z', title: 'Z' }] }), /离开 todo/);
  // 非法字段
  assert.throws(() => svc.updateTask('local', id, 'y', { status: 'done' }), /不能改字段 status/);
  assert.throws(() => svc.updateTask('local', id, 'y', {}), /没有可改的字段/);
  // 追加空列表被拒
  assert.throws(() => svc.plan('local', id, { tasks: [] }), /非空的 tasks/);
});

/* ------------------------------ 状态机 ------------------------------ */

test('编排：状态机正流转 + findings 解决 + 收口门槛', () => {
  const svc = svcNew();
  const orch = svc.create({
    goal: '修 bug',
    maxRounds: 3,
    tasks: [
      { id: 'a', title: '改 A', role: 'coder', writeScopes: ['src/a.js'] },
      { id: 'b', title: '改 B', role: 'coder', writeScopes: ['src/b.js'], dependsOn: ['a'] },
    ],
  });
  const id = orch.id;

  let r = svc.advance('local', id, { action: 'start', taskId: 'a', by: 'coder-1' });
  assert.equal(r.from, 'todo');
  assert.equal(r.to, 'doing');
  assert.equal(r.task.assignee, 'coder-1');
  r = svc.advance('local', id, { action: 'submit', taskId: 'a', summary: '改好了，测试通过' });
  assert.equal(r.to, 'review');
  assert.equal(r.task.submitSummary, '改好了，测试通过');

  // 第一轮 fail → 记 finding，退回 doing，轮次 1
  r = svc.review('local', id, {
    taskId: 'a',
    verdict: 'fail',
    reviewer: 'rev-1',
    summary: '边界没处理',
    findings: [{ severity: 'major', file: 'src/a.js', line: 12, message: '边界没处理' }],
  });
  assert.equal(r.from, 'review');
  assert.equal(r.to, 'doing');
  assert.equal(r.task.round, 1);
  assert.equal(r.created[0].id, 'f1');
  assert.equal(r.created[0].status, 'open');
  assert.equal(r.openFindings, 1);
  assert.equal(r.task.lastReviewer, 'rev-1');

  // 不解决就 submit：允许，但会提示；pass 被拒
  r = svc.advance('local', id, { action: 'submit', taskId: 'a', summary: '还没改' });
  assert.equal(r.to, 'review');
  assert.match(r.notices.join(' '), /未解决 findings/);
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'pass' }), /未解决 findings/);

  // 第二轮 fail（未到上限）→ 再退回 doing，轮次 2
  r = svc.review('local', id, { taskId: 'a', verdict: 'fail', findings: [{ message: '还有一处' }] });
  assert.equal(r.to, 'doing');
  assert.equal(r.task.round, 2);
  assert.equal(r.roundLimitHit, false);
  assert.equal(r.created[0].id, 'f2');

  // 逐条 resolve（不会改任务状态）
  r = svc.advance('local', id, { action: 'resolve', taskId: 'a', findingIds: ['f1', 'f2'], note: '两处都改了' });
  assert.equal(r.to, 'doing');
  const resolved = svc.get('local', id).findings;
  assert.equal(resolved.length, 2);
  assert.ok(resolved.every((f) => f.status === 'resolved'));
  assert.equal(resolved[0].resolution, '两处都改了');
  // 再 resolve 一次已解决的 → 拒绝
  assert.throws(() => svc.advance('local', id, { action: 'resolve', taskId: 'a', findingIds: ['f1'] }), /已经解决过了/);

  // 第三轮：submit 时顺带 resolve（这里没有新 finding，直接 submit）→ pass → done
  r = svc.advance('local', id, { action: 'submit', taskId: 'a', summary: '修完了' });
  assert.equal(r.to, 'review');
  r = svc.review('local', id, { taskId: 'a', verdict: 'pass', reviewer: 'rev-1' });
  assert.equal(r.to, 'done');
  assert.equal(r.task.status, 'done');

  // b 依赖 a 完成，现在可以 start
  r = svc.advance('local', id, { action: 'start', taskId: 'b' });
  assert.equal(r.to, 'doing');

  // finish done 被拒：b 没完成
  assert.throws(() => svc.finish('local', id, { status: 'done' }), /没完成/);

  // 完成 b
  svc.advance('local', id, { action: 'submit', taskId: 'b' });
  svc.review('local', id, { taskId: 'b', verdict: 'pass' });
  const done = svc.finish('local', id, { status: 'done', note: '搞定' });
  assert.equal(done.status, 'done');
  assert.equal(done.finishNote, '搞定');
  assert.equal(done.finishedAt > 0, true);
  // 收口后不能再改
  assert.throws(() => svc.finish('local', id, { status: 'done' }), /已经 done/);
  assert.throws(() => svc.advance('local', id, { action: 'start', taskId: 'b' }), /已 done/);
});

test('编排：非法状态流转被拒绝', () => {
  const svc = svcNew();
  const orch = svc.create({ goal: 'g', tasks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', dependsOn: ['a'] }] });
  const id = orch.id;

  assert.throws(() => svc.advance('local', id, { action: 'submit', taskId: 'a' }), /只有 doing 才能 submit/);
  assert.throws(() => svc.advance('local', id, { action: 'start', taskId: 'b' }), /依赖未完成/);
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'pass' }), /只有 review 状态能审查/);
  svc.advance('local', id, { action: 'start', taskId: 'a' });
  assert.throws(() => svc.advance('local', id, { action: 'start', taskId: 'a' }), /只有 todo 才能 start/);
  assert.throws(() => svc.advance('local', id, { action: 'reopen', taskId: 'a' }), /只有 done\/failed 才能 reopen/);
  svc.advance('local', id, { action: 'submit', taskId: 'a' });
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'pass', findings: [{ message: 'x' }] }), /pass 不能带 findings/);
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'fail' }), /至少要带一条 finding/);
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'fail', findings: [{ severity: 'nope', message: 'x' }] }), /severity/);
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'maybe' }), /pass 或 fail/);

  // fail 后：resolve 的边界
  const failed = svc.review('local', id, { taskId: 'a', verdict: 'fail', findings: [{ message: 'bug' }] });
  assert.equal(failed.created[0].id, 'f1');
  assert.throws(() => svc.advance('local', id, { action: 'resolve', taskId: 'a', findingIds: ['fzz'] }), /找不到 finding fzz/);
  assert.throws(() => svc.advance('local', id, { action: 'resolve', taskId: 'b', findingIds: ['f1'] }), /属于任务 a/);
  assert.throws(() => svc.advance('local', id, { action: 'resolve', taskId: 'a' }), /需要 findingIds/);

  assert.throws(() => svc.advance('local', id, { action: 'bogus', taskId: 'a' }), /未知 action/);
  assert.throws(() => svc.advance('local', id, { action: 'start', taskId: 'nope' }), /没有任务 nope/);
  assert.throws(() => svc.get('local', 'orch-999'), /找不到协作任务/);
  assert.throws(() => svc.get('other-owner', id), /找不到协作任务/);

  // fail / reopen
  let r = svc.advance('local', id, { action: 'fail', taskId: 'b', reason: '等不到依赖' });
  assert.equal(r.to, 'failed');
  assert.equal(r.task.failedReason, '等不到依赖');
  r = svc.advance('local', id, { action: 'reopen', taskId: 'b' });
  assert.equal(r.to, 'todo');

  // finish force done 允许带未完成任务，但记录 forced
  const forced = svc.finish('local', id, { status: 'done', force: true, note: '先收口，剩余另开' });
  assert.equal(forced.status, 'done');
  assert.equal(forced.finishForced, true);
  assert.equal(forced.finishNote, '先收口，剩余另开');
});

test('编排：互审轮次上限 → failed(review_round_limit)，reopen 清零轮次', () => {
  const svc = svcNew();
  const orch = svc.create({ goal: 'g', maxRounds: 2, tasks: [{ id: 'a', title: 'A' }] });
  const id = orch.id;

  svc.advance('local', id, { action: 'start', taskId: 'a' });
  svc.advance('local', id, { action: 'submit', taskId: 'a' });
  let r = svc.review('local', id, { taskId: 'a', verdict: 'fail', findings: [{ message: '第一轮问题' }] });
  assert.equal(r.to, 'doing');
  assert.equal(r.roundLimitHit, false);
  assert.equal(r.task.round, 1);

  svc.advance('local', id, { action: 'resolve', taskId: 'a', findingIds: ['f1'] });
  svc.advance('local', id, { action: 'submit', taskId: 'a' });
  r = svc.review('local', id, { taskId: 'a', verdict: 'fail', findings: [{ message: '第二轮还有问题' }] });
  assert.equal(r.to, 'failed');
  assert.equal(r.roundLimitHit, true);
  assert.equal(r.task.round, 2);
  assert.equal(r.task.failedReason, 'review_round_limit');
  assert.equal(r.created[0].id, 'f2');
  assert.equal(r.openFindings, 1);
  const all = svc.get('local', id).findings;
  assert.equal(all.find((f) => f.id === 'f1').status, 'resolved');
  assert.equal(all.find((f) => f.id === 'f2').status, 'open');

  // 到上限后：failed 状态不能再 submit / review
  assert.throws(() => svc.advance('local', id, { action: 'submit', taskId: 'a' }), /只有 doing 才能 submit/);
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'fail', findings: [{ message: 'x' }] }), /只有 review 状态能审查/);

  // reopen：清零轮次、回到 todo；未解决 finding 还在（pass 前要先解决）
  r = svc.advance('local', id, { action: 'reopen', taskId: 'a', by: 'lead' });
  assert.equal(r.to, 'todo');
  assert.equal(r.task.round, 0);
  assert.equal(r.task.failedReason, null);
  svc.advance('local', id, { action: 'start', taskId: 'a' });
  svc.advance('local', id, { action: 'submit', taskId: 'a' });
  assert.throws(() => svc.review('local', id, { taskId: 'a', verdict: 'pass' }), /未解决 findings/);
  svc.advance('local', id, { action: 'resolve', taskId: 'a', findingIds: ['f2'] });
  r = svc.review('local', id, { taskId: 'a', verdict: 'pass' });
  assert.equal(r.to, 'done');
});

test('编排：并发上限与依赖门槛', () => {
  const svc = svcNew();
  const orch = svc.create({
    goal: 'g',
    maxParallel: 1,
    tasks: [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
      { id: 'c', title: 'C', dependsOn: ['a'] },
    ],
  });
  const id = orch.id;

  svc.advance('local', id, { action: 'start', taskId: 'a' });
  assert.throws(() => svc.advance('local', id, { action: 'start', taskId: 'b' }), /并发上限 1 已满/);
  // review 也算占并发
  svc.advance('local', id, { action: 'submit', taskId: 'a' });
  assert.throws(() => svc.advance('local', id, { action: 'start', taskId: 'b' }), /并发上限/);
  svc.review('local', id, { taskId: 'a', verdict: 'pass' });

  // a done → c 依赖满足；并发空出 → start c
  svc.advance('local', id, { action: 'start', taskId: 'c' });
  assert.throws(() => svc.advance('local', id, { action: 'start', taskId: 'b' }), /并发上限/);
  // 派发下一步尊重并发：b 就绪但并发满 → wait
  const wait = pickNextTask(svc.get('local', id));
  assert.equal(wait.kind, 'wait');
  // c 走完 → 下一步派 b
  svc.advance('local', id, { action: 'submit', taskId: 'c' });
  svc.review('local', id, { taskId: 'c', verdict: 'pass' });
  assert.equal(pickNextTask(svc.get('local', id)).task.id, 'b');

  // 依赖门槛：view.ready 只列依赖满足的任务
  const o2 = svc.create({
    goal: 'g',
    tasks: [
      { id: 'x', title: 'X', dependsOn: ['y'] },
      { id: 'y', title: 'Y' },
    ],
  });
  assert.deepEqual(svc.view(o2).ready, ['y']);
});

/* ------------------------------ 写作用域 ------------------------------ */

test('编排：写作用域归一化与冲突提示（只提示不阻止）', () => {
  assert.equal(scopeConflict('src/**', 'src/a.js'), true);
  assert.equal(scopeConflict('src\\a\\', 'SRC/a/b.js'), true);
  assert.equal(scopeConflict('src/a.js', 'src/a.js'), true);
  assert.equal(scopeConflict('src/', 'src/a/b.js'), true);
  assert.equal(scopeConflict('src/a.js', 'src/b.js'), false);
  assert.equal(scopeConflict('docs/x.md', 'src/**'), false);
  assert.equal(scopeConflict('src/models/', 'src/models/x.js'), true);
  assert.equal(scopeConflict('', 'src/a.js'), false);
  assert.equal(scopeConflict('src/*.js', 'src/models/x.js'), true); // 通配段按前面固定目录粗略判
  assert.equal(scopeConflict('**', 'src/a.js'), true); // 从根开始的通配
  assert.equal(scopeConflict('README.md', 'docs/README.md'), false);
  assert.deepEqual(overlappingScopes(['src/**'], ['src/a.js', 'docs/']), ['src/** × src/a.js']);

  const svc = svcNew();
  const orch = svc.create({
    goal: 'g',
    tasks: [
      { id: 'a', title: 'A', writeScopes: ['src/**'] },
      { id: 'b', title: 'B', writeScopes: ['src/a.js'] },
      { id: 'c', title: 'C', writeScopes: ['docs/'] },
    ],
  });
  const planConf = planScopeConflicts(orch.tasks);
  assert.equal(planConf.length, 1);
  assert.deepEqual([planConf[0].a, planConf[0].b], ['a', 'b']);
  assert.equal(planConf[0].shared[0], 'src/** × src/a.js');
  // todo 阶段不算“进行中冲突”（只看 doing/review vs 未结束）
  assert.equal(activeScopeConflicts(orch).length, 0);

  // start a → 进行中的 a 与 todo 的 b 重叠 → 提示；但不阻止 start b
  svc.advance('local', orch.id, { action: 'start', taskId: 'a' });
  const conflicts = activeScopeConflicts(svc.get('local', orch.id));
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].shared[0], 'src/** × src/a.js');
  const r = svc.advance('local', orch.id, { action: 'start', taskId: 'b' });
  assert.equal(r.to, 'doing');
  assert.match(r.notices.join(' '), /写作用域提示/);
  assert.match(r.notices.join(' '), /src\/\*\* × src\/a\.js/);
});

/* ------------------------------ 分工 / 角色 ------------------------------ */

test('编排：分工名单允许兼多角色但必须写理由', () => {
  assert.throws(() => normalizeTeam([{ name: '小王', roles: ['coder', 'tester'] }]), /必须在 note 里说明/);
  const team = normalizeTeam([
    { name: '小王', roles: ['coder', 'tester'], note: '同一个人写并测，项目小' },
    { name: '老李', roles: ['reviewer'] },
  ]);
  assert.deepEqual(team[0].roles, ['coder', 'tester']);
  assert.equal(team[0].note, '同一个人写并测，项目小');
  assert.equal(team[1].note, '');
  assert.throws(() => normalizeTeam([{ name: 'x', roles: ['boss'] }]), /角色/);
  assert.throws(() => normalizeTeam([{ name: 'x', roles: ['coder'] }, { name: 'x', roles: ['reviewer'] }]), /重名/);
  assert.throws(() => normalizeTeam([{ name: 'x', roles: [] }]), /没有 roles/);
  const svc = svcNew();
  assert.equal(svc.create({ goal: 'g', team }).team.length, 2);
  // 工具侧：没写 note 的多角色会返回「没做成」
  assert.equal(typeof suggestedAgentName({ id: 't1', role: 'coder' }, 'coder'), 'string');
});

/* ------------------------------ 模块 / 工具 / 落盘 ------------------------------ */

test('编排：模块启动、7 个 guizhou_orch_* 工具、停用降级、落盘重启不丢', async () => {
  const { app, dir, cleanup } = makeApp();
  let second = null;
  try {
    const mod = app.registry.list().find((m) => m.id === 'orchestration');
    assert.ok(mod, 'orchestration 模块已安装');
    assert.equal(mod.state, 'started');
    assert.ok(mod.provides.includes('orchestration'));
    // 默认配置在模块 config 里（来自 manifest configSchema）
    assert.equal(mod.config.maxRounds, 2);
    assert.equal(mod.config.maxParallel, 3);
    assert.ok(app.get('orchestration'));

    const tools = buildTools(app, {});
    const defs = Object.values(tools);
    assert.equal(defs.length, 40); // 24 个原有 + 7 个编排 + 9 个写作
    for (const name of [
      'guizhou_orch_create',
      'guizhou_orch_plan',
      'guizhou_orch_status',
      'guizhou_orch_advance',
      'guizhou_orch_review',
      'guizhou_orch_dispatch',
      'guizhou_orch_finish',
    ]) {
      assert.ok(tools[name], name);
    }
    for (const name of ['guizhou_memory_search', 'guizhou_mood', 'guizhou_status', 'guizhou_soul_update']) {
      assert.ok(tools[name], name);
    }

    // 空列表
    assert.match(await callTool(tools, 'guizhou_orch_status', {}), /还没有协作任务/);

    // 创建（工具）→ 落盘
    const created = await callTool(tools, 'guizhou_orch_create', {
      goal: '给台账加一列汇总',
      tasks: [{ id: 'a', title: '写代码', writeScopes: ['src/a.js'] }],
      team: [{ name: '小王', roles: ['coder', 'reviewer'], note: '人少，一个人干两样' }],
    });
    assert.match(created, /协作任务 orch-1《给台账加一列汇总》· 进行中/);
    assert.match(created, /分工：小王（coder\+reviewer，人少，一个人干两样）/);
    assert.match(created, /给 Lead 的操作指令/);
    assert.match(created, /Team 模式：宿主没有 agentTeams 服务/);
    assert.match(created, /派发模式：指令 \+ 状态跟踪（宿主没有 subagents 服务/);
    assert.ok(fs.existsSync(path.join(dir, 'modules', 'orchestration', 'orchestrations.json')));

    // 多角色没写理由 → 工具返回「没做成」
    const bad = await callTool(tools, 'guizhou_orch_create', {
      goal: 'x',
      tasks: [{ id: 'a', title: 'A' }],
      team: [{ name: '小王', roles: ['coder', 'tester'] }],
    });
    assert.match(bad, /没做成：.*note/);

    // 状态列表
    const list = await callTool(tools, 'guizhou_orch_status', {});
    assert.match(list, /orch-1《给台账加一列汇总》· 进行中/);

    // 停用模块 → 服务为 null、工具给出清晰提示（不崩）
    app.setModuleEnabled('orchestration', false);
    assert.equal(app.get('orchestration'), null);
    assert.match(await callTool(tools, 'guizhou_orch_status', {}), /编排模块未启用/);
    app.setModuleEnabled('orchestration', true);
    assert.ok(app.get('orchestration'));

    // 重启（同 dataDir 新建 App）→ 数据还在
    app.dispose();
    second = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
    second.init();
    const orch = second.get('orchestration').get('local', 'orch-1');
    assert.equal(orch.goal, '给台账加一列汇总');
    assert.equal(orch.tasks[0].id, 'a');
    assert.deepEqual(orch.team[0].roles, ['coder', 'reviewer']);
  } finally {
    try {
      second?.dispose();
    } catch {
      /* ignore */
    }
    cleanup();
  }
});

/* ------------------------------ 派发：指令 / 降级 ------------------------------ */

test('编排：dispatch 指令模式（没有 subagents 服务也不崩，auto 自动降级）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const tools = buildTools(app, {});
    const created = await callTool(tools, 'guizhou_orch_create', {
      goal: '实现功能 X',
      tasks: [{ id: 't1', title: '写代码', role: 'coder', acceptance: '测试通过' }],
    });
    assert.match(created, /下一步：/);
    assert.match(created, /派 coder 做 t1《写代码》/);
    assert.match(created, /派谁：一个 coder 子代理/);

    // 指令模式
    const instr = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1', taskId: 't1' });
    assert.match(instr, /给 Lead 的操作指令/);
    assert.match(instr, /派谁：/);
    assert.match(instr, /怎么验收：测试通过/);
    assert.match(instr, /任务指令开始/);
    assert.match(instr, /guizhou_orch_advance\(orchId="orch-1", taskId="t1", action="start"/);
    assert.match(instr, /不要再调用 subagent \/ subagent_fork \/ workflow/);
    assert.match(instr, /不执行 git commit \/ git push/);
    assert.match(instr, /Team 模式：宿主没有 agentTeams 服务/);

    // auto 请求 → 自动降级为指令，不抛错、不改任务状态
    const auto = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1', taskId: 't1', mode: 'auto' });
    assert.match(auto, /没自动派成：宿主没有 subagents 服务/);
    assert.match(auto, /给 Lead 的操作指令/);
    let orch = app.get('orchestration').get('local', 'orch-1');
    assert.equal(orch.tasks[0].status, 'todo');
    assert.equal(orch.tasks[0].dispatch, null);
    assert.equal(orch.tasks[0].agent, null);

    // 不传 taskId → 自动挑下一步（就绪的 todo）
    const autoPick = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1' });
    assert.match(autoPick, /【给 Lead 的操作指令】orch-1/);
    assert.match(autoPick, /t1《写代码》/);

    // start → submit 后，下一步自动挑 review，派 reviewer（不是 coder）
    await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 't1', action: 'start', by: 'coder-1' });
    await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 't1', action: 'submit', summary: '改完了，测试过' });
    const reviewPick = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1' });
    assert.match(reviewPick, /角色 reviewer/);
    assert.match(reviewPick, /guizhou_orch_review\(orchId="orch-1", taskId="t1"/);
    assert.match(reviewPick, /提交人（coder-1）的交付说明：改完了，测试过/);
    assert.match(reviewPick, /verdict="pass" 或 "fail"/);

    // 非法参数返回「没做成」，不崩
    assert.match(await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1', taskId: 'nope' }), /没有任务 nope/);
    assert.match(await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 't1', action: 'start' }), /没做成：非法状态流转/);

    // 全部 done 后 finish 再 dispatch 的提示
    await callTool(tools, 'guizhou_orch_review', { orchId: 'orch-1', taskId: 't1', verdict: 'pass' });
    orch = app.get('orchestration').get('local', 'orch-1');
    assert.equal(orch.tasks[0].status, 'done');
    assert.match(await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1' }), /全部任务已 done，用 guizhou_orch_finish/);
    const fin = await callTool(tools, 'guizhou_orch_finish', { orchId: 'orch-1', status: 'done', note: '完成' });
    assert.match(fin, /已收口：done/);
    assert.match(fin, /收口备注：完成/);
    assert.match(await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1' }), /已 done，不再派发/);
  } finally {
    cleanup();
  }
});

test('编排：dispatch 自动派发（假 subagents 服务）· 不重复派 · 子代理不嵌套 · Team 状态提示', async () => {
  const { app, cleanup } = makeApp();
  try {
    const subagents = fakeSubagents();
    const tools = buildTools(app, { subagents, agentTeams: { isEnabled: () => false } });
    await callTool(tools, 'guizhou_orch_create', { goal: '实现功能 Y', tasks: [{ id: 't1', title: '写代码', role: 'coder' }] });

    const out = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1', taskId: 't1', mode: 'auto' });
    assert.match(out, /已自动派发 subagent coder-t1（provider=spawn）/);
    assert.match(out, /Team 模式：未开启/);
    assert.equal(subagents.calls.length, 1);
    const spec = subagents.calls[0];
    assert.equal(spec.provider, 'spawn');
    assert.equal(spec.name, 'coder-t1');
    assert.equal(spec.delivery, 'parent');
    assert.equal(spec.maxDepth, 1); // 子代理不能再派孙代理
    assert.equal(spec.parent.session.id, 'sess-1');
    assert.equal(spec.prompt[0].type, 'text');
    assert.match(spec.prompt[0].text, /你的任务：t1《写代码》/);
    assert.match(spec.prompt[0].text, /不执行 git commit/);

    // 记录派发，任务状态本身不变（等子代理自己 start / submit）
    const orch = app.get('orchestration').get('local', 'orch-1');
    assert.equal(orch.tasks[0].status, 'todo');
    assert.equal(orch.tasks[0].agent, 'coder-t1');
    assert.equal(orch.tasks[0].dispatch.mode, 'auto');
    assert.equal(orch.tasks[0].dispatch.kind, 'start');

    // 同一状态再 auto → 不重复派
    const again = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1', taskId: 't1', mode: 'auto' });
    assert.match(again, /已经自动派给 coder-t1/);
    assert.equal(subagents.calls.length, 1);
    // 不传 taskId → pickNext 跳过已自动派发的 t1
    const none = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1', mode: 'auto' });
    assert.match(none, /没有新的可派任务/);

    // 子代理（深度 1）也能自动派发：不再要求是树根；maxDepth = 当前深度 + 1 = 2
    // （真实 DSH 的 startActivation 只校验 parent 是 exact live agent，宿主自带 subagent 工具也是这么传的）
    const nestedSvc = fakeSubagents({ rootSelf: false });
    const nestedTools = buildTools(app, { subagents: nestedSvc, agentTeams: { isEnabled: () => true } });
    await callTool(nestedTools, 'guizhou_orch_create', { goal: '另一个活', tasks: [{ id: 't1', title: '写代码', role: 'coder' }] });
    const childAgent = { session: { id: 'sess-child', header: { delegationDepth: 1 } } };
    const nested = await callTool(nestedTools, 'guizhou_orch_dispatch', { orchId: 'orch-2', taskId: 't1', mode: 'auto' }, childAgent);
    assert.match(nested, /已自动派发 subagent coder-t1/);
    assert.match(nested, /Team 模式：已开启/);
    assert.equal(nestedSvc.calls.length, 1);
    assert.equal(nestedSvc.calls[0].parent.session.id, 'sess-child');
    assert.equal(nestedSvc.calls[0].maxDepth, 2);

    // 深度到宿主上限（resolveMaxDepth 给 1，当前就是深度 1）→ 不再硬派，降级并写明原因
    const cappedSvc = fakeSubagents({ depthCap: 1 });
    const cappedTools = buildTools(app, { subagents: cappedSvc });
    await callTool(cappedTools, 'guizhou_orch_create', { goal: '深度上限', tasks: [{ id: 't1', title: '写', role: 'coder' }] });
    const capped = await callTool(cappedTools, 'guizhou_orch_dispatch', { orchId: 'orch-3', taskId: 't1', mode: 'auto' }, childAgent);
    assert.match(capped, /宿主的子代理深度上限 1 已到（当前深度 1）/);
    assert.match(capped, /给 Lead 的操作指令/);
    assert.equal(cappedSvc.calls.length, 0);

    // 名字冲突（DUPLICATE_AGENT_NAME）→ 自动换 -2 再试
    const dupSvc = fakeSubagents({ failFirstDup: true });
    const dupTools = buildTools(app, { subagents: dupSvc });
    const dup = await callTool(dupTools, 'guizhou_orch_dispatch', { orchId: 'orch-1', taskId: 't1', mode: 'auto' });
    // orch-1 的 t1 之前已 auto 派过（真实服务里会拦截重复），这里换个新任务验证重试逻辑
    assert.match(dup, /已经自动派给 coder-t1/);
    await callTool(dupTools, 'guizhou_orch_create', { goal: '重试测试', tasks: [{ id: 't1', title: '写代码', role: 'coder' }] });
    const dup2 = await callTool(dupTools, 'guizhou_orch_dispatch', { orchId: 'orch-3', taskId: 't1', mode: 'auto' });
    assert.match(dup2, /已自动派发 subagent coder-t1-2/);
    assert.deepEqual(dupSvc.calls.map((c) => c.name), ['coder-t1', 'coder-t1-2']);

    // 自动派发后子代理 submit → 状态变化清掉旧 dispatch 记录 → 下一步派 reviewer，名字 reviewer-t1
    await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 't1', action: 'start', by: 'coder-t1' });
    await callTool(tools, 'guizhou_orch_advance', { orchId: 'orch-1', taskId: 't1', action: 'submit', summary: '做完了' });
    const reviewOut = await callTool(tools, 'guizhou_orch_dispatch', { orchId: 'orch-1', taskId: 't1', mode: 'auto' });
    assert.match(reviewOut, /已自动派发 subagent reviewer-t1（provider=spawn）/);
    assert.equal(subagents.calls.length, 2);
    assert.match(subagents.calls[1].prompt[0].text, /负责审查 t1《写代码》/);
    assert.match(subagents.calls[1].prompt[0].text, /verdict="pass" 或 "fail"/);
    assert.equal(subagents.calls[1].maxDepth, 1);
  } finally {
    cleanup();
  }
});

test('编排：经 apply() 注册的工具能拿到宿主 subagents 服务并自动派发（真实适配层）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-orch-'));
  const tools = new Map();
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
    on() {
      return () => {};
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
    const agent = { session: { id: 'sess-real', header: {} } };
    const created = (await tools.get('guizhou_orch_create').execute({ goal: 'g', tasks: [{ id: 'a', title: 'A', role: 'coder' }] }, { agent })).result;
    assert.match(created, /派发模式：指令 \+ 状态跟踪，可自动派发/);
    assert.match(created, /Team 模式：宿主没有 agentTeams 服务/);
    const out = (await tools.get('guizhou_orch_dispatch').execute({ orchId: 'orch-1', taskId: 'a', mode: 'auto' }, { agent })).result;
    assert.match(out, /已自动派发 subagent coder-a（provider=spawn）/);
    assert.equal(subagents.calls.length, 1);
    assert.equal(subagents.calls[0].parent, agent); // exec.agent 原样作为 parent
    assert.equal(subagents.calls[0].maxDepth, 1);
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

test('编排：Team 模式探测（无服务 / 关 / 开 / 抛错都不崩）', () => {
  const agent = { session: { id: 's1' } };
  assert.equal(teamStatusOf(null, agent).available, false);
  assert.match(teamStatusOf(null, agent).text, /宿主没有 agentTeams 服务/);
  assert.match(teamStatusOf({ isEnabled: () => false }, agent).text, /未开启/);
  assert.match(teamStatusOf({ isEnabled: () => true }, agent).text, /已开启/);
  assert.match(
    teamStatusOf(
      {
        isEnabled: () => {
          throw new Error('boom');
        },
      },
      agent,
    ).text,
    /查不到当前会话的选择/,
  );
});

/* ------------------------------ 端到端 ------------------------------ */

test('编排：默认 4 步计划端到端（create → 拆任务 → 写码 → 互审 fail/pass → 测试 → 收口）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const tools = buildTools(app, {});
    const created = await callTool(tools, 'guizhou_orch_create', { goal: '给工具加导出功能', writeScopes: ['src/export.js'] });
    assert.match(created, /t1《拆解任务与验收标准》/);
    assert.match(created, /t2《实现目标改动》/);
    assert.match(created, /t3《测试与验收》/);
    assert.match(created, /t4《收口与总结》/);
    assert.match(created, /写作用域 src\/export\.js/);
    assert.doesNotMatch(created, /\[review\]/);
    const id = 'orch-1';

    // t1 planner
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't1', action: 'start', by: 'planner-1' });
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't1', action: 'submit', summary: '拆完了，4 个任务' });
    let r = await callTool(tools, 'guizhou_orch_review', { orchId: id, taskId: 't1', verdict: 'pass', reviewer: 'lead' });
    assert.match(r, /t1 审查 pass：review → done/);

    // t2 coder：submit → reviewer fail（finding）→ 修 → resolve → submit → pass
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't2', action: 'start', by: 'coder-1' });
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't2', action: 'submit', summary: '导出写完了，npm test 全过' });
    r = await callTool(tools, 'guizhou_orch_review', {
      orchId: id,
      taskId: 't2',
      verdict: 'fail',
      reviewer: 'rev-1',
      summary: '空列表没处理',
      findings: [{ severity: 'major', file: 'src/export.js', line: 8, message: '没处理空列表' }],
    });
    assert.match(r, /t2 审查 fail：review → doing · 第 1\/2 轮，退回返工/);
    assert.match(r, /新增 findings：f1 \[major\] 没处理空列表/);
    r = await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't2', action: 'resolve', findingIds: ['f1'], note: '加了空列表判断' });
    assert.match(r, /已解决 findings：f1/);
    const st = await callTool(tools, 'guizhou_orch_status', { orchId: id, verbose: true });
    assert.match(st, /Findings：未解决 0 · 已解决 1/);
    assert.match(st, /f1 \[major\] 已解决 · t2 · src\/export\.js:8：没处理空列表/);
    assert.match(st, /已用轮次 1\/2/);
    assert.match(st, /最近日志：/);
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't2', action: 'submit', summary: '修了空列表，测试全过' });
    r = await callTool(tools, 'guizhou_orch_review', { orchId: id, taskId: 't2', verdict: 'pass', reviewer: 'rev-1' });
    assert.match(r, /t2 审查 pass：review → done/);

    // t3 tester
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't3', action: 'start', by: 'tester-1' });
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't3', action: 'submit', summary: 'npm test 42/42 通过' });
    r = await callTool(tools, 'guizhou_orch_review', { orchId: id, taskId: 't3', verdict: 'pass' });
    assert.match(r, /t3 审查 pass/);

    // t4 integrator：先 finish 被拒（t4 还没完成）
    const bad = await callTool(tools, 'guizhou_orch_finish', { orchId: id, status: 'done' });
    assert.match(bad, /没做成：还有 1 个任务没完成（t4:todo）/);
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't4', action: 'start', by: 'integrator-1' });
    await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't4', action: 'submit', summary: '最终结果：导出功能完成，改动 src/export.js' });
    r = await callTool(tools, 'guizhou_orch_review', { orchId: id, taskId: 't4', verdict: 'pass' });
    assert.match(r, /t4 审查 pass/);
    // 全部 done → 下一步提示 finish
    const st2 = await callTool(tools, 'guizhou_orch_status', { orchId: id });
    assert.match(st2, /全部任务完成 → guizhou_orch_finish\(orchId="orch-1", status="done"\)/);

    const fin = await callTool(tools, 'guizhou_orch_finish', { orchId: id, status: 'done', note: '导出功能完成' });
    assert.match(fin, /已收口：done/);
    assert.match(fin, /收口备注：导出功能完成/);
    const after = await callTool(tools, 'guizhou_orch_status', {});
    assert.match(after, /orch-1《给工具加导出功能》· 完成 · done 4\/4/);
    // 收口后改任务被拒
    assert.match(await callTool(tools, 'guizhou_orch_advance', { orchId: id, taskId: 't4', action: 'reopen' }), /没做成：协作任务 orch-1 已 done/);
  } finally {
    cleanup();
  }
});
