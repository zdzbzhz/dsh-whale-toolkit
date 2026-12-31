/**
 * 工具组：编排增强（0.2）——协作任务状态机 + 互审 + 写作用域提示 + 角色指令/自动派发。
 * 7 个工具：guizhou_orch_create / plan / status / advance / review / dispatch / finish。
 */
import {
  ORCH_ROLES,
  FINDING_SEVERITIES,
  topoOrder,
  planScopeConflicts,
} from '../../services/orchestration.js';
import {
  pickNextTask,
  buildTaskPrompt,
  buildLeadInstruction,
  tryAutoDispatch,
  teamStatusOf,
  agentDepthOf,
} from '../../services/orchestration-dispatch.js';
import { truncate } from '../../util/text.js';

const NO_ENGINE = '编排模块未启用（modules.orchestration.enabled=false）；到设置页或 config.json 打开 orchestration 模块后再用。';

const STATUS_LABEL = { active: '进行中', done: '完成', failed: '失败', stopped: '已停止' };

function statusLabel(status) {
  return STATUS_LABEL[status] ?? status;
}

function orderedTasks(orch) {
  try {
    const byId = new Map((orch.tasks ?? []).map((t) => [t.id, t]));
    return topoOrder(orch.tasks ?? []).map((id) => byId.get(id)).filter(Boolean);
  } catch {
    return orch.tasks ?? [];
  }
}

/** 任务板文本（状态 / 依赖 / 写作用域 / 负责人 / 轮次 / findings / 冲突提示 / 下一步）。 */
function formatBoard(orch, view) {
  const lines = [];
  lines.push(`协作任务 ${orch.id}《${orch.title}》· ${statusLabel(orch.status)}（${orch.status}）`);
  lines.push(`目标：${truncate(orch.goal, 300)}`);
  lines.push(`进度：done ${view.counts.done}/${orch.tasks.length} · doing ${view.counts.doing} · review ${view.counts.review} · todo ${view.counts.todo} · failed ${view.counts.failed} ｜ 并发 ${view.capacity.used}/${orch.limits.maxParallel} ｜ 轮次上限 ${orch.limits.maxRounds}`);
  if (orch.team?.length) {
    lines.push(`分工：${orch.team.map((m) => `${m.name}（${m.roles.join('+')}${m.note ? `，${m.note}` : ''}）`).join('；')}`);
  }
  lines.push('任务（按依赖拓扑序）：');
  for (const t of orderedTasks(orch)) {
    const parts = [`- [${t.status}] ${t.id}《${t.title}》 角色 ${t.role}`];
    if (t.dependsOn?.length) parts.push(`依赖 ${t.dependsOn.join(',')}`);
    if (t.writeScopes?.length) parts.push(`写作用域 ${t.writeScopes.join(',')}`);
    if (t.assignee || t.agent) parts.push(`负责 ${[t.assignee, t.agent && !String(t.assignee || '').includes(t.agent) ? `已派 ${t.agent}` : ''].filter(Boolean).join(' / ')}`);
    if (t.round) parts.push(`已用轮次 ${t.round}/${orch.limits.maxRounds}`);
    if (t.failedReason) parts.push(`失败原因 ${t.failedReason}`);
    if (t.teamLink?.teamTaskId) parts.push(`Team 任务 ${t.teamLink.teamTaskId}${t.teamLink.teamStatus ? `(${t.teamLink.teamStatus})` : ''}`);
    lines.push(parts.join(' · '));
    if (t.lastRun?.agent || t.lastRun?.stopReason) {
      const o = t.lastRun.output ? `：${truncate(t.lastRun.output.replace(/\s+/g, ' '), 120)}` : '';
      lines.push(`  ↳ 上次子代理 ${t.lastRun.agent || '?'} 结束（${t.lastRun.stopReason}）${o}`);
    }
    if (t.backfill?.text) lines.push(`  ↳ 回填：${t.backfill.text}`);
    if (t.teamSyncNotice?.text) lines.push(`  ↳ Team 提醒：${t.teamSyncNotice.text}`);
  }
  const open = (orch.findings ?? []).filter((f) => f.status === 'open');
  if (orch.findings?.length) {
    lines.push(`Findings：未解决 ${open.length} · 已解决 ${orch.findings.length - open.length}`);
    for (const f of orch.findings.slice(-12)) {
      const at = f.file ? ` · ${f.file}${f.line ? `:${f.line}` : ''}` : '';
      lines.push(`  - ${f.id} [${f.severity}] ${f.status === 'open' ? '未解决' : '已解决'} · ${f.taskId}${at}：${truncate(f.message, 160)}`);
    }
  }
  if (view.conflicts?.length) {
    lines.push('写作用域提示（只是提示，不锁文件、不阻止；同一片文件同时有人改容易互相覆盖）：');
    for (const c of view.conflicts) lines.push(`  ! ${c.a} 与 ${c.b} 重叠：${c.shared.join('；')}`);
  }
  if (orch.finishNote) lines.push(`收口备注：${orch.finishNote}`);
  if (orch.teamSync?.text) lines.push(`Team 同步：${orch.teamSync.text}`);
  if (view.next?.length) {
    lines.push('下一步：');
    for (const a of view.next) lines.push(`  → ${a.text}`);
  }
  return lines.join('\n');
}

function formatPlanConflicts(list) {
  if (!list?.length) return '';
  return `规划期写作用域提示（只是提示，不阻止）：\n${list.map((c) => `  ! ${c.a} 与 ${c.b} 重叠：${c.shared.join('；')}`).join('\n')}`;
}

function formatProgress(orch, view) {
  const next = (view.next ?? []).map((a) => a.text).join(' ｜ ') || '（无）';
  return `进度：done ${view.counts.done}/${orch.tasks.length} · doing ${view.counts.doing} · review ${view.counts.review} · todo ${view.counts.todo} · failed ${view.counts.failed} ｜ 未解决 findings ${view.openFindings} ｜ 下一步：${next}`;
}

/** 现在的派发能力（给模型看的模式说明）。 */
function dispatchCapability(hostService, exec) {
  const agent = exec?.agent;
  const subagents = hostService('subagents');
  if (!subagents || typeof subagents.startActivation !== 'function') {
    return '派发模式：指令 + 状态跟踪（宿主没有 subagents 服务，不能自动派发；指令模式照常可用）';
  }
  if (!agent || !agent.session?.id) return '派发模式：指令 + 状态跟踪（拿不到当前会话的 live agent）';
  const depth = agentDepthOf(agent);
  let cap = null;
  if (typeof subagents.resolveMaxDepth === 'function') {
    try {
      const c = subagents.resolveMaxDepth(undefined);
      if (Number.isSafeInteger(c)) cap = c;
    } catch {
      cap = null;
    }
  }
  if (cap !== null && depth >= cap) {
    return `派发模式：指令 + 状态跟踪（宿主子代理深度上限 ${cap} 已到，当前深度 ${depth}，不能再自动派；可把指令带回上层）`;
  }
  return `派发模式：指令 + 状态跟踪，可自动派发（guizhou_orch_dispatch mode="auto"：宿主 subagents 服务可用，当前深度 ${depth}）`;
}

const TASK_SPEC_ITEM = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '任务 id（字母/数字开头，字母数字 _ -，≤24；不填自动 t1、t2…）' },
    title: { type: 'string', description: '任务标题' },
    role: { type: 'string', enum: [...ORCH_ROLES], description: '角色：planner 拆任务 / coder 写码 / reviewer 审查 / tester 跑测试 / integrator 收口（默认 coder）' },
    detail: { type: 'string', description: '任务详情' },
    dependsOn: { type: 'array', items: { type: 'string' }, description: '依赖的任务 id（全部 done 后才能 start）' },
    writeScopes: { type: 'array', items: { type: 'string' }, description: '写作用域：本任务会改的文件/目录（只做冲突提示，不锁文件）' },
    acceptance: { type: 'string', description: '验收标准' },
    assignee: { type: 'string', description: '负责人名字（可选）' },
  },
};

const FINDING_ITEM = {
  type: 'object',
  properties: {
    severity: { type: 'string', enum: [...FINDING_SEVERITIES], description: '严重度 blocker / major / minor / note（默认 major）' },
    file: { type: 'string', description: '文件路径（可选）' },
    line: { type: 'integer', description: '行号（可选）' },
    message: { type: 'string', description: '问题描述（必填）' },
  },
  required: ['message'],
};

export function buildOrchestrationTools(h) {
  const { defineTool, svc, ownerOf, sidOf, hostService } = h;
  const engineOf = () => {
    try {
      return svc('orchestration');
    } catch {
      return null;
    }
  };
  const run = (fn) => {
    try {
      return fn();
    } catch (error) {
      if (error?.name === 'OrchestrationError') return `没做成：${error.message}`;
      throw error;
    }
  };
  // Team 任务板镜像：只有宿主有 agentTeams 且 Team 模式开启、调用方是 Lead 时才真的同步；
  // 跳过（没服务/没开/子代理）返回空串（Team 模式那行已经写清现状），出错也只回一行不崩。
  const syncTeam = async (engine, exec, owner, orchId) => {
    try {
      if (!engine.sync || typeof engine.sync.syncToTeam !== 'function') return '';
      const res = await engine.sync.syncToTeam(exec?.agent, owner, orchId, hostService('agentTeams'));
      if (!res || res.skipped) return '';
      return `Team 同步：${res.text}`;
    } catch (error) {
      return `Team 同步失败：${error?.message ?? error}`;
    }
  };

  return [
    defineTool(
      'guizhou_orch_create',
      '创建协作任务（编排增强）：给目标，默认拆成 4 步任务图（planner 拆任务 → coder 写码 → tester 跑测试 → integrator 收口；审查不是任务，任务 submit 进入 review 后派 reviewer 审），也可直接给带依赖的 tasks 列表。返回任务板、写作用域冲突提示、给 Lead 的下一步操作指令。不自动 git commit/push，不改写文件。',
      {
        title: { type: 'string', description: '协作任务标题（不填取目标前 40 字）' },
        goal: { type: 'string', description: '总目标（必填）' },
        tasks: { type: 'array', items: TASK_SPEC_ITEM, description: '自定义任务列表（带 dependsOn / writeScopes / acceptance）；不传用默认 4 步计划' },
        team: {
          type: 'array',
          description: '分工名单：[{ name, roles, note? }]；一个人兼多个角色时必须在 note 里说明理由',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              roles: { type: 'array', items: { type: 'string', enum: [...ORCH_ROLES] } },
              note: { type: 'string' },
            },
            required: ['name', 'roles'],
          },
        },
        maxRounds: { type: 'integer', description: '互审轮次上限（1–10，默认 2）：连续几轮 fail 后任务标 failed(review_round_limit)' },
        maxParallel: { type: 'integer', description: '同时 doing/review 的任务并发上限（1–8，默认 3）' },
        writeScopes: { type: 'array', items: { type: 'string' }, description: '默认计划里 coder 任务的写作用域（不填则不限）' },
      },
      ['goal'],
      async (args, exec) => {
        const engine = engineOf();
        if (!engine) return NO_ENGINE;
        return run(() => {
          const owner = ownerOf(exec);
          const orch = engine.create({
            ownerId: owner,
            sessionId: sidOf(exec),
            title: args.title,
            goal: args.goal,
            tasks: args.tasks,
            team: args.team,
            maxRounds: args.maxRounds,
            maxParallel: args.maxParallel,
            writeScopes: args.writeScopes,
          });
          const view = engine.view(orch);
          const parts = [formatBoard(orch, view)];
          const conflicts = formatPlanConflicts(planScopeConflicts(orch.tasks));
          if (conflicts) parts.push(conflicts);
          parts.push(`Team 模式：${teamStatusOf(hostService('agentTeams'), exec?.agent).text}`);
          parts.push(dispatchCapability(hostService, exec));
          const picked = pickNextTask(orch);
          if (picked?.task) {
            const prompt = buildTaskPrompt(orch, picked.task, { kind: picked.kind });
            parts.push(buildLeadInstruction(orch, picked.task, { kind: picked.kind, prompt }));
          }
          return syncTeam(engine, exec, owner, orch.id).then((line) => {
            if (line) parts.push(line);
            return parts.join('\n');
          });
        });
      },
    ),

    defineTool(
      'guizhou_orch_plan',
      '拆任务 / 改任务：给协作任务追加带依赖的任务（校验依赖、成环、任务数上限），replace=true 整体替换（仅当所有任务还是 todo），或传 taskId + patch 改单个任务（title/detail/role/dependsOn/writeScopes/acceptance/assignee/agent；已开始的任务只能改 title/detail/acceptance/assignee/agent）。',
      {
        orchId: { type: 'string', description: '协作任务 id' },
        tasks: { type: 'array', items: TASK_SPEC_ITEM, description: '要追加（或替换）的任务列表' },
        replace: { type: 'boolean', description: 'true = 整体替换任务列表（仅当所有任务都还是 todo、且没有 findings）' },
        taskId: { type: 'string', description: '改单个任务时给任务 id（配合 patch）' },
        patch: {
          type: 'object',
          description: '要改的字段：title / detail / role / dependsOn / writeScopes / acceptance / assignee / agent',
          properties: {
            title: { type: 'string' },
            detail: { type: 'string' },
            role: { type: 'string', enum: [...ORCH_ROLES] },
            dependsOn: { type: 'array', items: { type: 'string' } },
            writeScopes: { type: 'array', items: { type: 'string' } },
            acceptance: { type: 'string' },
            assignee: { type: 'string' },
            agent: { type: 'string' },
          },
        },
      },
      ['orchId'],
      async (args, exec) => {
        const engine = engineOf();
        if (!engine) return NO_ENGINE;
        return run(() => {
          const owner = ownerOf(exec);
          const syncAfter = (text, orchId) =>
            syncTeam(engine, exec, owner, orchId).then((line) => (line ? `${text}\n${line}` : text));
          if (args.taskId && args.patch && typeof args.patch === 'object') {
            const orch = engine.updateTask(owner, args.orchId, args.taskId, args.patch);
            return syncAfter(`任务 ${args.taskId} 已更新。\n${formatBoard(orch, engine.view(orch))}`, orch.id);
          }
          if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
            return '没做成：guizhou_orch_plan 需要 tasks 数组，或 taskId + patch。';
          }
          const orch = engine.plan(owner, args.orchId, { tasks: args.tasks, replace: !!args.replace });
          const parts = [`${args.replace ? '已整体替换' : '已追加'}任务列表（共 ${orch.tasks.length} 个）。`, formatBoard(orch, engine.view(orch))];
          const conflicts = formatPlanConflicts(planScopeConflicts(orch.tasks));
          if (conflicts) parts.push(conflicts);
          return syncAfter(parts.join('\n'), orch.id);
        });
      },
    ),

    defineTool(
      'guizhou_orch_status',
      '查看协作任务进度：任务板（状态 / 依赖 / 写作用域 / 负责人 / 轮次）、未解决 findings、写作用域冲突提示、下一步操作，以及派发模式 / Team 模式提示。不给 orchId 就列出本 owner 的全部协作任务。',
      {
        orchId: { type: 'string', description: '协作任务 id（不传列出全部）' },
        verbose: { type: 'boolean', description: 'true = 附最近 10 条日志' },
      },
      [],
      async (args, exec) => {
        const engine = engineOf();
        if (!engine) return NO_ENGINE;
        return run(() => {
          const owner = ownerOf(exec);
          if (!args.orchId) {
            const rows = engine.list(owner);
            if (!rows.length) return '还没有协作任务。用 guizhou_orch_create(goal="...") 建一个。';
            return [
              `协作任务（${rows.length} 个）：`,
              ...rows.map((r) => `- ${r.id}《${r.title}》· ${statusLabel(r.status)} · done ${r.counts.done}/${r.tasks} · 未解决 findings ${r.openFindings} · 上限 轮次${r.limits.maxRounds}/并发${r.limits.maxParallel}`),
            ].join('\n');
          }
          // 先做一次 Team 镜像（Team 开启时才真的调宿主；跳过返回空串），再读最新的板子
          return syncTeam(engine, exec, owner, args.orchId).then((teamLine) => {
            const orch = engine.get(owner, args.orchId);
            const lines = [formatBoard(orch, engine.view(orch))];
            lines.push(`Team 模式：${teamStatusOf(hostService('agentTeams'), exec?.agent).text}`);
            lines.push(dispatchCapability(hostService, exec));
            if (teamLine && !orch.teamSync) lines.push(teamLine);
            if (args.verbose) {
              const logs = (orch.logs ?? []).slice(-10);
              if (logs.length) lines.push(`最近日志：\n${logs.map((l) => `  · ${l.type}：${l.message}`).join('\n')}`);
            }
            return lines.join('\n');
          });
        });
      },
    ),

    defineTool(
      'guizhou_orch_advance',
      '推进任务状态机：start（todo→doing；要求依赖全部 done、未超并发上限）/ submit（doing→review，可同时 resolve findings）/ resolve（解决该任务的 findings：findingIds + note）/ fail（→failed，reason 必填更清楚）/ reopen（done|failed→todo，轮次清零）/ assign（指派负责人 by）。非法流转会拒绝并说明原因。',
      {
        orchId: { type: 'string', description: '协作任务 id' },
        taskId: { type: 'string', description: '任务 id' },
        action: { type: 'string', enum: ['start', 'submit', 'resolve', 'fail', 'reopen', 'assign'], description: '动作' },
        by: { type: 'string', description: '谁在做（负责人 / 子代理名字）' },
        note: { type: 'string', description: '备注（resolve 时写怎么改的）' },
        summary: { type: 'string', description: 'submit 时的交付说明（做了什么、改了哪些文件、测试结果）' },
        findingIds: { type: 'array', items: { type: 'string' }, description: 'resolve 要解决的 finding id；submit 时也可顺带传' },
        reason: { type: 'string', description: 'fail 的原因' },
      },
      ['orchId', 'action', 'taskId'],
      async (args, exec) => {
        const engine = engineOf();
        if (!engine) return NO_ENGINE;
        return run(() => {
          const owner = ownerOf(exec);
          const res = engine.advance(owner, args.orchId, {
            action: args.action,
            taskId: args.taskId,
            by: args.by,
            note: args.note,
            summary: args.summary,
            findingIds: args.findingIds,
            reason: args.reason,
          });
          const lines = [`${res.task.id}《${res.task.title}》：${res.from} → ${res.to} · ${res.headline}`];
          for (const n of res.notices ?? []) lines.push(`提示：${n}`);
          lines.push(formatProgress(res.orch, engine.view(res.orch)));
          return syncTeam(engine, exec, owner, res.orch.id).then((line) => {
            if (line) lines.push(line);
            return lines.join('\n');
          });
        });
      },
    ),

    defineTool(
      'guizhou_orch_review',
      '记录互审结果（任务必须在 review 状态）：verdict=pass 要求不带 findings 且该任务没有未解决 findings → done；verdict=fail 至少带一条 finding → 退回 doing 并累计轮次，到轮次上限（maxRounds）→ failed(review_round_limit)。findings 每项：message 必填，可带 severity（blocker/major/minor/note）、file、line。',
      {
        orchId: { type: 'string', description: '协作任务 id' },
        taskId: { type: 'string', description: '任务 id（必须在 review 状态）' },
        verdict: { type: 'string', enum: ['pass', 'fail'], description: 'pass 通过 / fail 打回' },
        reviewer: { type: 'string', description: '审查者名字' },
        summary: { type: 'string', description: '审查结论摘要' },
        findings: { type: 'array', items: FINDING_ITEM, description: 'fail 时必填的 findings 列表；pass 时不能带' },
      },
      ['orchId', 'taskId', 'verdict'],
      async (args, exec) => {
        const engine = engineOf();
        if (!engine) return NO_ENGINE;
        return run(() => {
          const owner = ownerOf(exec);
          const res = engine.review(owner, args.orchId, {
            taskId: args.taskId,
            verdict: args.verdict,
            reviewer: args.reviewer,
            summary: args.summary,
            findings: args.findings,
          });
          const lines = [`${res.task.id} 审查 ${args.verdict}：${res.from} → ${res.to}${res.roundLimitHit ? ` · 到轮次上限（${res.task.round}/${res.orch.limits.maxRounds}）` : res.to === 'doing' ? ` · 第 ${res.task.round}/${res.orch.limits.maxRounds} 轮，退回返工` : ''}`];
          if (res.created?.length) lines.push(`新增 findings：${res.created.map((f) => `${f.id} [${f.severity}] ${truncate(f.message, 120)}`).join('；')}`);
          lines.push(`未解决 findings（本任务）：${res.openFindings}`);
          lines.push(formatProgress(res.orch, engine.view(res.orch)));
          return syncTeam(engine, exec, owner, res.orch.id).then((line) => {
            if (line) lines.push(line);
            return lines.join('\n');
          });
        });
      },
    ),

    defineTool(
      'guizhou_orch_dispatch',
      '为下一步生成「给 Lead 的操作指令」（派谁、任务是什么、怎么验收），或 mode="auto" 直接通过宿主 subagents 服务派子代理（不可用时自动降级为指令，不报错）。不给 taskId 时自动挑下一步：先 review，再就绪 todo（受并发上限约束），再返工中的 doing；同一任务已自动派发且状态没变时不重复派。Team 模式未开启也能用。',
      {
        orchId: { type: 'string', description: '协作任务 id' },
        taskId: { type: 'string', description: '指定任务 id（不传自动挑下一步）' },
        mode: { type: 'string', enum: ['instruct', 'auto'], description: 'instruct（默认）= 只给指令；auto = 尝试直接派子代理，失败自动降级' },
        note: { type: 'string', description: '可选备注（给 Lead 看）' },
      },
      ['orchId'],
      async (args, exec) => {
        const engine = engineOf();
        if (!engine) return NO_ENGINE;
        try {
          const owner = ownerOf(exec);
          const orch = engine.get(owner, args.orchId);
          const team = teamStatusOf(hostService('agentTeams'), exec?.agent);
          if (orch.status !== 'active') {
            return `协作任务 ${orch.id} 已 ${orch.status}，不再派发。\n${formatBoard(orch, engine.view(orch))}`;
          }
          let picked = null;
          if (args.taskId) {
            const task = orch.tasks.find((t) => t.id === String(args.taskId).trim());
            if (!task) return `没做成：协作任务 ${orch.id} 里没有任务 ${args.taskId}`;
            if (task.status === 'done' || task.status === 'failed') {
              return `任务 ${task.id} 是 ${task.status}，不再派发（done 的不用派；failed 的先 guizhou_orch_advance(action="reopen")）。`;
            }
            const kind = task.status === 'review' ? 'review' : task.status === 'doing' ? 'rework' : 'start';
            picked = { kind, task };
          } else {
            picked = pickNextTask(orch);
            if (!picked) {
              const view = engine.view(orch);
              if (orch.tasks.length && orch.tasks.every((t) => t.status === 'done')) {
                return `全部任务已 done，用 guizhou_orch_finish(orchId="${orch.id}", status="done") 收口。\n${formatBoard(orch, view)}`;
              }
              const dispatched = orch.tasks.filter((t) => t.status === 'doing' || t.status === 'review').map((t) => `${t.id}${t.dispatch?.agent ? `(已派 ${t.dispatch.agent})` : ''}`);
              return `没有新的可派任务${dispatched.length ? `：${dispatched.join('、')} 进行中/审查中` : ''}；用 guizhou_orch_status 看板，或处理 failed 任务（reopen / finish）。`;
            }
            if (picked.kind === 'wait') {
              return `并发上限已满（${picked.reason}），先等 doing/review 的任务收尾或提交；用 guizhou_orch_status 看板。`;
            }
          }
          const { task, kind } = picked;
          const prompt = buildTaskPrompt(orch, task, { kind });
          const instruction = buildLeadInstruction(orch, task, { kind, prompt });

          if (args.mode !== 'auto') {
            return [instruction, '', `Team 模式：${team.text}`, '想让我直接派：同一个工具加 mode="auto"（宿主没有 subagents 服务时会自动退回这份指令）。'].join('\n');
          }

          if (task.dispatch && task.dispatch.mode === 'auto' && task.dispatch.agent && task.dispatch.round === task.round) {
            return `任务 ${task.id} 已经自动派给 ${task.dispatch.agent} 了（同一状态不重复派；它 start / submit / 审查后状态变了再派）。\nTeam 模式：${team.text}`;
          }
          const subagents = hostService('subagents');
          const result = await tryAutoDispatch({ subagents, agentTeams: hostService('agentTeams'), agent: exec?.agent, orch, task, prompt, signal: exec?.signal, kind });
          if (result.ok) {
            engine.recordDispatch(owner, orch.id, task.id, {
              mode: 'auto',
              agent: result.agentName,
              provider: result.provider,
              kind,
              childId: result.childId ?? null,
            });
            const teamLine = await syncTeam(engine, exec, owner, orch.id);
            return [
              `已自动派发 subagent ${result.agentName}（provider=${result.provider}）→ ${task.id}《${task.title}》（${task.role} / kind=${kind}）。它独立运行，结束后会自动回填任务板（成功没提交写提醒、异常停止自动标 failed）；它提交/审查后用 guizhou_orch_status 看板。`,
              `Team 模式：${team.text}`,
              ...(teamLine ? [teamLine] : []),
              '',
              '派给它的指令：',
              prompt,
            ].join('\n');
          }
          return [`没自动派成：${result.reason}`, `Team 模式：${team.text}`, '', instruction].join('\n');
        } catch (error) {
          if (error?.name === 'OrchestrationError') return `没做成：${error.message}`;
          throw error;
        }
      },
    ),

    defineTool(
      'guizhou_orch_finish',
      '收口协作任务：status=done（要求所有任务 done 且无未解决 findings；force=true 可强行收口并请在 note 写明）/ failed / stopped。收口后不能再改任务。',
      {
        orchId: { type: 'string', description: '协作任务 id' },
        status: { type: 'string', enum: ['done', 'failed', 'stopped'], description: '收口状态（默认 done）' },
        note: { type: 'string', description: '收口备注（结论 / 遗留问题）' },
        force: { type: 'boolean', description: 'true = 即使还有未完成任务 / findings 也按 done 收口（必须写 note）' },
      },
      ['orchId'],
      async (args, exec) => {
        const engine = engineOf();
        if (!engine) return NO_ENGINE;
        return run(() => {
          const owner = ownerOf(exec);
          const status = args.status || 'done';
          const orch = engine.finish(owner, args.orchId, { status, note: args.note, force: !!args.force });
          const text = `协作任务 ${orch.id}《${orch.title}》已收口：${orch.status}${orch.finishForced ? '（force）' : ''}\n${formatBoard(orch, engine.view(orch))}`;
          return syncTeam(engine, exec, owner, orch.id).then((line) => (line ? `${text}\n${line}` : text));
        });
      },
    ),
  ];
}
