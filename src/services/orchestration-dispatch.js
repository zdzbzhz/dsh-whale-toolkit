/**
 * 编排增强（0.2）：派发与指令生成。
 *
 * 两种模式：
 *  - instruct（默认）：生成「给 Lead 的操作指令」+ 角色 prompt，由 Lead 用 subagent 工具手动派；
 *  - auto：宿主有 ctx.subagents 服务、当前调用方是 live agent、提供方可用且没到宿主深度上限时，直接
 *    startActivation 派一个子代理（delivery=parent，maxDepth=当前深度+1）；任何一步不可用
 *    都返回原因并降级为指令模式，不抛错、不崩。
 * Team 模式开不开都不影响本模块：任务板是鲸鱼工具箱自己的（guizhou_orch_* 工具），不依赖 team_task_*。
 *
 * 派发角色怎么定：
 *  - 任务在 review 状态 → 派 reviewer（reviewer 只审不改，用 guizhou_orch_review 审这个任务）；
 *  - 其它状态 → 用任务自己的 role（planner / coder / tester / integrator / reviewer）。
 */
import { ROLE_TEMPLATES, depsSatisfied } from './orchestration.js';

/** 任务已自动派发且状态没变时跳过（防同一个任务被重复派发给多个子代理）。 */
function alreadyAutoDispatched(task) {
  return !!(task?.dispatch && task.dispatch.mode === 'auto' && task.dispatch.agent && task.dispatch.round === task.round);
}

/**
 * 自动挑下一步：先 review（收回合）→ 再就绪的 todo（受并发上限约束）→ 再返工中的 doing。
 * 返回 { kind, task } | { kind: 'wait', task: null } | null。
 */
export function pickNextTask(orch) {
  if (!orch || orch.status !== 'active') return null;
  const tasks = orch.tasks ?? [];
  const activeCount = tasks.filter((t) => t.status === 'doing' || t.status === 'review').length;
  const maxParallel = orch.limits?.maxParallel ?? 3;

  const review = tasks.find((t) => t.status === 'review' && !alreadyAutoDispatched(t));
  if (review) return { kind: 'review', task: review };

  const ready = tasks.find((t) => t.status === 'todo' && depsSatisfied(tasks, t));
  if (ready) {
    if (activeCount >= maxParallel) return { kind: 'wait', task: null, reason: `并发上限 ${maxParallel} 已满` };
    if (!alreadyAutoDispatched(ready)) return { kind: 'start', task: ready };
  }

  const doing = tasks.find((t) => t.status === 'doing' && !alreadyAutoDispatched(t));
  if (doing) return { kind: 'rework', task: doing };
  return null;
}

/** 建议的子代理名字：1–32 个小写字母/数字/横线，字母开头，不能是 lead。 */
export function suggestedAgentName(task, role) {
  const roleKey = role || task?.role || 'worker';
  const fallback = `${roleKey}-${task?.id || 'task'}`;
  // 只有“同一角色”的负责人名字（且本身像合法 agent 名）才拿来当子代理名；
  // 比如 review 阶段派的是 reviewer，不能沿用任务的 coder 负责人名。
  const assignee = task?.assignee && role === task?.role ? String(task.assignee) : '';
  let raw = /^[A-Za-z][A-Za-z0-9-]{1,31}$/.test(assignee) ? assignee : fallback;
  let s = String(raw)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  if (!s) s = 'worker';
  if (!/^[a-z]/.test(s)) s = `a-${s}`;
  if (s === 'lead') s = 'x-lead';
  return s.slice(0, 32);
}

/** 这次派发给谁做：review 状态派 reviewer；否则用任务自己的 role。 */
export function dispatchRoleOf(task, kind) {
  if (kind === 'review' || task.status === 'review') return 'reviewer';
  return ROLE_TEMPLATES[task.role] ? task.role : 'coder';
}

function taskHeaderLines(orch, task) {
  const byId = new Map((orch.tasks ?? []).map((t) => [t.id, t]));
  const lines = [];
  if (task.detail) lines.push(`任务详情：${task.detail}`);
  lines.push(`验收标准：${task.acceptance || '按总目标完成，并说明改动与验证结果'}`);
  lines.push(`写作用域（只改这些文件/目录，别动别人的）：${task.writeScopes?.length ? task.writeScopes.join('、') : '（本任务不改文件）'}`);
  if (task.dependsOn?.length) {
    lines.push(`依赖：${task.dependsOn.map((d) => `${d}《${byId.get(d)?.title ?? ''}》[${byId.get(d)?.status ?? '?'}]`).join('、')}`);
  }
  return lines;
}

const COMMON_FOOTER = [
  '边界（必须遵守）：',
  '- 不执行 git commit / git push；不改写作用域之外的文件（写作用域只做冲突提示，覆盖了别人可能白干）。',
  '- 不要再调用 subagent / subagent_fork / workflow 派子代理（不嵌套）。',
  '- 收尾用一段话汇报：做了什么、改了哪些文件、测试/验收结果、遗留问题。',
];

/** 给子代理的任务 prompt（含角色职责、写作用域、验收、findings 与工具流程）。 */
export function buildTaskPrompt(orch, task, { kind = 'start' } = {}) {
  const openFindings = (orch.findings ?? []).filter((f) => f.taskId === task.id && f.status === 'open');
  if (kind === 'review' || task.status === 'review') {
    const role = ROLE_TEMPLATES.reviewer;
    const lines = [];
    lines.push(`你在协作任务 ${orch.id}《${orch.title}》里担任 reviewer（审查），负责审查 ${task.id}《${task.title}》（由 ${task.role} 提交）。`);
    lines.push(`总目标：${orch.goal}`);
    lines.push('');
    lines.push(`审查对象：${task.id}《${task.title}》（当前 review）`);
    lines.push(...taskHeaderLines(orch, task));
    if (task.submitSummary) lines.push(`提交人（${task.assignee || task.role}）的交付说明：${task.submitSummary}`);
    if (openFindings.length) {
      lines.push('');
      lines.push('上一轮遗留的未解决 findings（通过前必须已解决）：');
      for (const f of openFindings) lines.push(`- ${f.id} [${f.severity}]${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''}：${f.message}`);
    }
    lines.push('');
    lines.push(`角色职责：${role.duty}`);
    lines.push('');
    lines.push('在鲸鱼工具箱编排里按下面流程走（必须用这些工具，状态才跟得上）：');
    lines.push(`1. 先看全貌：guizhou_orch_status(orchId="${orch.id}")`);
    lines.push('2. 审查改动：读写作用域里的文件 / git diff / 测试输出，对照验收标准找问题（只审不改，不要动别人的文件）。');
    lines.push(`3. 给出结论：guizhou_orch_review(orchId="${orch.id}", taskId="${task.id}", reviewer="<你的名字>", verdict="pass" 或 "fail", summary="...", findings=[{severity:"blocker|major|minor|note", file:"...", line:12, message:"..."}])`);
    lines.push('   - pass：不能带 findings，且这个任务不能还有未解决 findings；通过后任务 done。');
    lines.push(`   - fail：至少带一条 finding，任务退回 doing 返工并累计轮次；到轮次上限（${orch.limits.maxRounds} 轮）自动标 failed(review_round_limit)。`);
    lines.push('4. 审完不要自己改代码；审完就结束，用一段话汇报结论（通过 / 打回 + 关键 findings）。');
    lines.push('');
    lines.push(...COMMON_FOOTER);
    return lines.join('\n');
  }

  const roleKey = ROLE_TEMPLATES[task.role] ? task.role : 'coder';
  const role = ROLE_TEMPLATES[roleKey];
  const lines = [];
  lines.push(`你在协作任务 ${orch.id}《${orch.title}》里担任 ${roleKey}（${role.title}）。`);
  lines.push(`总目标：${orch.goal}`);
  lines.push('');
  lines.push(`你的任务：${task.id}《${task.title}》`);
  lines.push(...taskHeaderLines(orch, task));
  if (openFindings.length) {
    lines.push('');
    lines.push('待解决的 findings（修完用 advance action="resolve" 逐条解决）：');
    for (const f of openFindings) lines.push(`- ${f.id} [${f.severity}]${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''}：${f.message}`);
  }
  lines.push('');
  lines.push(`角色职责：${role.duty}`);
  lines.push('');
  lines.push('在鲸鱼工具箱编排里按下面流程走（必须用这些工具，状态才跟得上）：');
  let step = 1;
  lines.push(`${step++}. 先看全貌：guizhou_orch_status(orchId="${orch.id}")`);
  if (task.status === 'todo') {
    lines.push(`${step++}. 开工：guizhou_orch_advance(orchId="${orch.id}", taskId="${task.id}", action="start", by="<你的名字>")`);
  }
  if (roleKey === 'planner') {
    lines.push(`${step++}. 拆任务：guizhou_orch_plan(orchId="${orch.id}", tasks=[{id, title, role, dependsOn, writeScopes, acceptance}]) 追加；要整体重排就加 replace=true（仅当所有任务还是 todo）；不需要改就跳过。`);
    lines.push(`${step++}. 交回：guizhou_orch_advance(orchId="${orch.id}", taskId="${task.id}", action="submit", summary="拆了哪些任务")`);
  } else if (roleKey === 'reviewer') {
    // 显式建的「审查任务」：审查它依赖的任务，然后 submit 自己（自己再被别人审）
    lines.push(`${step++}. 审查依赖的任务：对每个处于 review 的依赖任务调用 guizhou_orch_review(orchId="${orch.id}", taskId="<依赖任务id>", reviewer="<你的名字>", verdict="pass"|"fail", findings=[...], summary="...")；只审不改。`);
    lines.push(`${step++}. 交回：guizhou_orch_advance(orchId="${orch.id}", taskId="${task.id}", action="submit", summary="审了哪些任务、结论如何")`);
  } else if (roleKey === 'integrator') {
    lines.push(`${step++}. 核对：guizhou_orch_status(orchId="${orch.id}")，确认所有任务 done、没有未解决 findings；整理最终结果、改动清单和遗留问题。`);
    lines.push(`${step++}. 交回：guizhou_orch_advance(orchId="${orch.id}", taskId="${task.id}", action="submit", summary="最终结果 + 改动清单 + 遗留问题")；全部任务 done 后由 Lead 调用 guizhou_orch_finish(orchId="${orch.id}", status="done") 收口，你不要自己 finish。`);
  } else {
    if (openFindings.length) {
      lines.push(`${step++}. 修 findings：逐条改完后 guizhou_orch_advance(orchId="${orch.id}", taskId="${task.id}", action="resolve", findingIds=[${openFindings.map((f) => `"${f.id}"`).join(', ')}], note="怎么改的")`);
    }
    lines.push(`${step++}. 交审查：guizhou_orch_advance(orchId="${orch.id}", taskId="${task.id}", action="submit", summary="做了什么、改了哪些文件、测试/验收结果")`);
    if (roleKey === 'tester') lines.push('   - 测试/验收不通过：guizhou_orch_advance(orchId="' + orch.id + '", taskId="' + task.id + '", action="fail", reason="失败命令 + 关键输出 + 卡在哪")');
  }
  lines.push(`${step++}. 卡住了：guizhou_orch_advance(orchId="${orch.id}", taskId="${task.id}", action="fail", reason="...")，别假报完成。`);
  lines.push('');
  lines.push(...COMMON_FOOTER);
  return lines.join('\n');
}

/** 给 Lead 的操作指令：派谁、任务是什么、怎么验收。 */
export function buildLeadInstruction(orch, task, { prompt, kind = 'start' } = {}) {
  const roleKey = dispatchRoleOf(task, kind);
  const role = ROLE_TEMPLATES[roleKey] ?? ROLE_TEMPLATES.coder;
  const name = suggestedAgentName(task, roleKey);
  const whom = task.assignee && roleKey !== 'reviewer' ? task.assignee : `一个 ${roleKey} 子代理（建议 name=${name}）`;
  const kindText = kind === 'review' ? '；要 review（审查）' : kind === 'rework' ? '；返工中' : '';
  const lines = [];
  lines.push(`【给 Lead 的操作指令】${orch.id}《${orch.title}》`);
  lines.push(`派谁：${whom} · 角色 ${roleKey}（${role.title}）`);
  lines.push(`任务：${task.id}《${task.title}》（当前 ${task.status}${kindText}）`);
  lines.push(`怎么验收：${task.acceptance || '按总目标完成并说明改动与验证'}`);
  lines.push(`派法 A（手动）：用 subagent 工具派一个子代理（建议 name=${name}），把下面「任务指令」整段当 prompt；`);
  lines.push(`派法 B（自动）：guizhou_orch_dispatch(orchId="${orch.id}", taskId="${task.id}", mode="auto")，宿主有 subagents 服务时直接派。`);
  lines.push('--- 任务指令开始 ---');
  lines.push(prompt);
  lines.push('--- 任务指令结束 ---');
  return lines.join('\n');
}

/** Team 模式探测（只读；失败按未开启处理）。text 不带「Team 模式：」前缀。 */
export function teamStatusOf(agentTeams, agent) {
  if (!agentTeams || typeof agentTeams.isEnabled !== 'function') {
    return { available: false, enabled: false, text: '宿主没有 agentTeams 服务（team_task_* 不可用；不影响本编排，任务板用自己的 guizhou_orch_*）' };
  }
  try {
    const enabled = !!agentTeams.isEnabled(agent);
    return {
      available: true,
      enabled,
      text: enabled
        ? '已开启（team_task_* 可用；编排任务板会镜像到 Team 任务：guizhou_orch_* 调用时自动同步，Team 侧完成只作提醒、不改编排状态）'
        : '未开启（team_task_* 不可用；本编排用自己的任务板，照常可用；Team 镜像跳过，自动派发走 subagents 服务，不依赖 Team 模式）',
    };
  } catch {
    return { available: true, enabled: false, text: '查不到当前会话的选择（按未开启处理；不影响本编排）' };
  }
}

/**
 * 当前 agent 的子代理深度（根 = 0）。读宿主 session header 的 delegationDepth，再看运行时
 * options.subagentDepth，取大者（与宿主 depth.js 的 delegationDepthOf 同口径）。
 */
export function agentDepthOf(agent) {
  let depth = 0;
  try {
    const h = Number(agent?.session?.header?.delegationDepth);
    if (Number.isSafeInteger(h) && h > depth) depth = h;
  } catch { /* ignore */ }
  try {
    const o = Number(agent?.options?.subagentDepth);
    if (Number.isSafeInteger(o) && o > depth) depth = o;
  } catch { /* ignore */ }
  return depth;
}

/**
 * 尝试自动派发一个子代理。绝不抛错：不可用时返回 { ok:false, mode:'instruct', reason }，调用方降级为指令。
 * 需要：subagents 服务（startActivation）、当前会话的 live agent、spawn（或 fork）提供方。
 * 不要求当前 agent 是树根：DSH 的 startActivation 只校验 parent 是 exact live agent（宿主自带的
 * subagent 工具也是把同一个 exec.agent 原样当 parent），深度交给宿主：maxDepth = 当前深度 + 1，
 * 每层最多再派一层（根 agent 派出的子代理 maxDepth=1，和以前一样；子代理派出的孙代理 maxDepth=2）。
 */
export async function tryAutoDispatch({ subagents, agentTeams, agent, orch, task, prompt, signal, kind = 'start' } = {}) {
  const team = teamStatusOf(agentTeams, agent);
  const base = { ok: false, mode: 'instruct', team };
  if (!subagents || typeof subagents.startActivation !== 'function') {
    return { ...base, reason: '宿主没有 subagents 服务（降级为指令模式）' };
  }
  if (!agent || !agent.session || typeof agent.session.id !== 'string' || !agent.session.id) {
    return { ...base, reason: '拿不到当前会话的 live agent（降级为指令模式）' };
  }
  const depth = agentDepthOf(agent);
  let depthCap = null;
  if (typeof subagents.resolveMaxDepth === 'function') {
    try {
      const cap = subagents.resolveMaxDepth(undefined);
      if (Number.isSafeInteger(cap)) depthCap = cap;
    } catch {
      depthCap = null;
    }
  }
  if (depthCap !== null && depth >= depthCap) {
    return { ...base, reason: `宿主的子代理深度上限 ${depthCap} 已到（当前深度 ${depth}），不能再派（降级为指令模式；让上层代理派）` };
  }
  const maxDepth = depthCap !== null ? Math.min(depth + 1, depthCap) : depth + 1;
  let provider = null;
  try {
    const providers = subagents.providers;
    if (providers && typeof providers.has === 'function') provider = providers.has('spawn') ? 'spawn' : providers.has('fork') ? 'fork' : null;
    else provider = 'spawn';
  } catch {
    provider = 'spawn';
  }
  if (!provider) return { ...base, reason: '宿主没有可用的 spawn / fork 子代理提供方（降级为指令模式）' };

  const baseName = suggestedAgentName(task, dispatchRoleOf(task, kind));
  const names = [baseName, `${baseName}-2`, `${baseName}-3`];
  let lastError = null;
  for (const name of names) {
    try {
      const res = await subagents.startActivation({
        provider,
        label: String(task.title || task.id || 'subagent').slice(0, 120),
        name,
        prompt: [{ type: 'text', text: prompt }],
        parent: agent,
        ...(signal ? { signal } : {}),
        delivery: 'parent',
        maxDepth, // 绝对深度上限 = 当前深度 + 1：这一层派生出来的子代理不能再往下派
      });
      // 真实宿主里 startActivation 可能拒收（parent 校验不过等）或返回空值/明确失败；
      // 这种情况不能当成功，降级为指令模式并把原因带回去
      if (!res || res.ok === false || res.error) {
        const why = res?.error?.message ?? res?.error?.code ?? res?.error ?? res?.message ?? '宿主没返回激活结果';
        return { ...base, reason: `自动派发未生效：${why}（已降级为指令模式）` };
      }
      // childId 是子会话 id（宿主 startActivation 成功回执里的 childId），回填 subagent/end 的 info.id 靠它
      return { ok: true, mode: 'auto', provider, agentName: res?.name ?? name, childId: res?.childId ?? null, team };
    } catch (error) {
      lastError = error;
      const code = error?.code || '';
      if (code !== 'DUPLICATE_AGENT_NAME' && !/duplicate/i.test(String(error?.message ?? ''))) break;
    }
  }
  return {
    ...base,
    reason: `自动派发失败：${lastError?.code ? `${lastError.code} ` : ''}${lastError?.message ?? lastError}（已降级为指令模式）`,
  };
}

/* 回填 / Team 同步（定义在 orchestration-sync.js；这里再导出，保持派发模块的对外面） */
export {
  normalizeAgentName,
  extractSubagentOutput,
  teamDesiredStatus,
  planTeamActions,
  teamSubject,
  teamWriteScopes,
  composeTeamDescription,
  callerIsSubagent,
  OrchestrationSync,
  createOrchestrationSync,
} from './orchestration-sync.js';
