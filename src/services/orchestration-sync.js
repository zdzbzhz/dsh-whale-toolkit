/**
 * 编排增强（0.2）：子代理结束回填 + DSH Team 任务板同步（镜像）。
 *
 * 两条线，都是 fail-open（宿主没有对应服务/没开 Team 模式就返回原因，不抛错、不崩）：
 *
 * 1) 子代理回填（半自动）：订阅 DSH 的 `subagent/start` / `subagent/end` 事件（payload:
 *    SubagentRunInfo / SubagentRunEndInfo：{ runId, provider, parentSessionId, id, local, stopReason,
 *    lastAssistantMessage? }），按 childId（startActivation 回执的 childId = 事件里的 id）→ runId →
 *    agent 名（coder-t1 / reviewer-t1 / task.agent）找到对应编排任务，写回：
 *      - stopReason=completed 但任务还在 todo/doing/review → 不替它提交，写一条「回填提醒」（半自动）；
 *      - stopReason=其它（error/aborted/…）且任务 todo/doing → 自动标 failed(`subagent_<reason>`)；
 *      - 任务已经 done/failed 或协作任务已收口 → 只记 lastRun；
 *      - 任何情况都记 `task.lastRun` / `task.subagentRuns`、清掉这次 run 的 dispatch 记录（可重派）。
 *    完全自动的只有「失败自动标 failed」；「成功之后要不要 submit/审」留给 Lead 看提醒后决定，
 *    因为子代理结束不代表它真的提交了、更不代表审查过了。
 *
 * 2) Team 任务板镜像（单向 + 反向提醒）：gui 调用（create/plan/advance/review/finish/status）时，
 *    若宿主有 `agentTeams` 服务且本会话 Team 模式已开启，且调用方是根会话（不是子代理）：
 *      - 按拓扑序把编排任务 createTask 成 team_task（subject `[orch-1/t1] 标题`，description 含目标/验收/
 *        写作用域，blockedBy = 依赖的 team 任务，writeScopes 过滤成 workspace 相对路径）；
 *      - 状态映射 todo→pending、doing/review→in_progress（claim）、done→completed（complete）、
 *        failed→pending（release/reopen，并在 description 里标失败原因）；
 *      - team 任务被外部 complete 而编排任务还没 done → 只写 `task.teamSyncNotice` 提醒，不改编排状态
 *        （编排以互审通过为准，避免双写冲突）；每次 updateTask 都带上当前 revision 做 CAS。
 *    Team 模式未开启 / 没有 agentTeams 服务：跳过并写清现状（不影响编排自己的任务板）。
 */
import { topoOrder } from './orchestration.js';

const MAX_TEAM_SUBJECT = 200;
const MAX_TEAM_DESCRIPTION = 16000;

/** 子代理名取最后一段（模型面名字是 root/.../child 的斜杠路径）。 */
export function normalizeAgentName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return '';
  const parts = raw.split('/').map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** 从 lastAssistantMessage / output 里抽文本（ContentBlock[] 或字符串都吃）。 */
export function extractSubagentOutput(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => extractSubagentOutput(item)).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.output === 'string') return value.output;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return extractSubagentOutput(value.content);
  }
  return '';
}

/** 编排任务状态 → Team 任务状态。failed 映射回 pending（Team 没有 failed；失败原因写 description）。 */
export function teamDesiredStatus(taskStatus) {
  if (taskStatus === 'done') return 'completed';
  if (taskStatus === 'doing' || taskStatus === 'review') return 'in_progress';
  return 'pending';
}

/**
 * 从当前 Team 任务状态走到目标状态需要依次调用的 updateTask action（按 DSH 的 CAS 状态机：
 * complete 只能从 in_progress，claim 只能从 pending 且依赖已完成，reopen 只能从 completed）。
 */
export function planTeamActions(currentStatus, desiredStatus) {
  const cur = !currentStatus || currentStatus === 'deleted' ? 'pending' : currentStatus;
  const des = desiredStatus === 'pending' || desiredStatus === 'in_progress' || desiredStatus === 'completed' ? desiredStatus : 'pending';
  if (cur === des) return [];
  if (cur === 'pending' && des === 'in_progress') return ['claim'];
  if (cur === 'pending' && des === 'completed') return ['claim', 'complete'];
  if (cur === 'in_progress' && des === 'pending') return ['release'];
  if (cur === 'in_progress' && des === 'completed') return ['complete'];
  if (cur === 'completed' && des === 'pending') return ['reopen'];
  if (cur === 'completed' && des === 'in_progress') return ['reopen', 'claim'];
  return [];
}

/** Team 任务的 subject（≤200 字）。 */
export function teamSubject(orch, task) {
  const raw = `[${orch?.id ?? 'orch'}/${task?.id ?? 't'}] ${task?.title ?? ''}`.trim();
  return raw.length > MAX_TEAM_SUBJECT ? raw.slice(0, MAX_TEAM_SUBJECT) : raw;
}

/** 编排写作用域 → Team 可接受的 workspace 相对路径（绝对路径 / 盘符 / 含 .. 的丢掉）。 */
export function teamWriteScopes(scopes) {
  const out = [];
  for (const raw of Array.isArray(scopes) ? scopes : []) {
    const s = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!s) continue;
    if (s.startsWith('/') || /^[a-z]:/i.test(s)) continue;
    if (s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** Team 任务的 description：目标 + 角色 + 验收 + 依赖 + 写作用域 + 失败原因。 */
export function composeTeamDescription(orch, task) {
  const lines = [];
  lines.push(`来自鲸鱼工具箱编排 ${orch?.id ?? ''}《${orch?.title ?? ''}》的任务 ${task?.id ?? ''}`);
  lines.push(`总目标：${orch?.goal ?? ''}`);
  lines.push(`角色：${task?.role ?? ''}`);
  if (task?.detail) lines.push(`任务详情：${task.detail}`);
  lines.push(`验收：${task?.acceptance || '—'}`);
  if (task?.dependsOn?.length) lines.push(`依赖：${task.dependsOn.join(', ')}`);
  lines.push(`写作用域：${task?.writeScopes?.length ? task.writeScopes.join('、') : '（不改文件）'}`);
  if (task?.status === 'failed' && task?.failedReason) lines.push(`失败原因（编排）：${task.failedReason}`);
  lines.push('（镜像自 guizhou_orch_* 任务板；状态以编排任务板为准，Team 侧完成只作提醒）');
  const text = lines.join('\n');
  return text.length > MAX_TEAM_DESCRIPTION ? text.slice(0, MAX_TEAM_DESCRIPTION) : text;
}

/** 调用方是不是子代理（子代理不镜像 Team 任务：Team 任务归 Lead 所有，避免抢 owner）。 */
export function callerIsSubagent(agent) {
  try {
    const header = agent?.session?.header ?? {};
    if (header.origin === 'subagent') return true;
    const depth = Number(header.delegationDepth);
    return Number.isFinite(depth) && depth > 0;
  } catch {
    return false;
  }
}

function errorText(error) {
  return error?.message ?? String(error);
}

export class OrchestrationSync {
  constructor({ service, getService = null, logger = null, now = () => Date.now() } = {}) {
    this.service = service;
    this.getService = typeof getService === 'function' ? getService : () => null;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : () => Date.now();
  }

  /** 从宿主拿到子代理的模型面名字（agents.get(info.id) → subagents.namesOf(agent)）。 */
  resolveAgentName(info = {}) {
    if (info.name) return normalizeAgentName(info.name);
    try {
      const agents = this.getService('agents');
      const agent = agents && typeof agents.get === 'function' && info.id ? agents.get(info.id) : null;
      if (!agent) return '';
      const subagents = this.getService('subagents');
      if (subagents && typeof subagents.namesOf === 'function') {
        const names = subagents.namesOf(agent);
        if (names?.name) return normalizeAgentName(names.name);
      }
      if (typeof agent.name === 'string') return normalizeAgentName(agent.name);
    } catch {
      /* 拿不到名字就退回 childId / runId 匹配 */
    }
    return '';
  }

  /** subagent/start 事件：记下 childId/runId ↔ 任务，结束时才能精确回填。 */
  onSubagentStart(info = {}, { name = '' } = {}) {
    try {
      const agentName = normalizeAgentName(name) || this.resolveAgentName(info);
      const res = this.service.noteSubagentStart(info, { name: agentName });
      return { ...(res ?? { matched: false }), agentName };
    } catch (error) {
      this.logger?.warn?.(`[orchestration] 子代理 start 回填失败：${errorText(error)}`);
      return { matched: false, error: errorText(error) };
    }
  }

  /** subagent/end 事件：把结束结果/提醒写回任务板。 */
  onSubagentEnd(info = {}, { name = '' } = {}) {
    try {
      const agentName = normalizeAgentName(name) || this.resolveAgentName(info);
      const res = this.service.backfillSubagentEnd(info, { name: agentName });
      return { ...(res ?? { matched: false }), agentName };
    } catch (error) {
      this.logger?.warn?.(`[orchestration] 子代理结束回填失败：${errorText(error)}`);
      return { matched: false, error: errorText(error) };
    }
  }

  /**
   * 把编排任务板镜像到 DSH Team 任务板（单向；Team 侧完成只写提醒）。
   * 返回 { ok, skipped?, reason?, text, created, updated, unchanged, links, notices, errors }。
   * 永远不抛错：没有 agentTeams / Team 未开启 / 调用方是子代理 → skipped 带原因。
   */
  async syncToTeam(agent, ownerId, orchId, teamService = null) {
    const base = { ok: false, skipped: true, orchId, created: 0, updated: 0, unchanged: 0, total: 0, links: [], notices: [], errors: [], text: '' };
    let orch;
    try {
      orch = this.service.get(ownerId, orchId);
    } catch (error) {
      return { ...base, reason: errorText(error), text: `找不到协作任务 ${orchId}` };
    }
    let team = teamService;
    if (!team) {
      try {
        team = this.getService('agentTeams');
      } catch {
        team = null;
      }
    }
    if (!team || typeof team.createTask !== 'function' || typeof team.updateTask !== 'function' || typeof team.listTasks !== 'function') {
      const reason = '宿主没有 agentTeams 服务（team_task_* 不可用）';
      return { ...base, reason, text: skipText(reason) };
    }
    let enabled = false;
    try {
      enabled = typeof team.isEnabled === 'function' ? !!team.isEnabled(agent) : false;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      const reason = 'Team 模式未开启（team_task_* 不可用）';
      return { ...base, reason, text: skipText(reason) };
    }
    if (!agent || !agent.session || !agent.session.id) {
      const reason = '拿不到当前会话的 live agent';
      return { ...base, reason, text: skipText(reason) };
    }
    if (callerIsSubagent(agent)) {
      const reason = '当前是子代理会话，Team 镜像由 Lead 负责';
      return { ...base, reason, text: skipText(reason) };
    }

    let views = [];
    try {
      views = await team.listTasks(agent);
    } catch (error) {
      return { ...base, skipped: false, reason: `读取 Team 任务失败：${errorText(error)}`, text: `读取 Team 任务失败：${errorText(error)}` };
    }
    const byId = new Map((Array.isArray(views) ? views : []).filter(Boolean).map((v) => [String(v.id), v]));
    const tasks = Array.isArray(orch.tasks) ? orch.tasks : [];
    let order;
    try {
      order = topoOrder(tasks);
    } catch {
      order = tasks.map((t) => t.id);
    }
    const byTask = new Map(tasks.map((t) => [t.id, t]));
    // 本轮新建的 team 任务 id（依赖 blockedBy 要用同一轮里刚建好的 id，不能只看落盘的 teamLink）
    const teamIdByTask = new Map(tasks.filter((t) => t.teamLink?.teamTaskId).map((t) => [t.id, String(t.teamLink.teamTaskId)]));
    const teamIdOf = (taskId) => teamIdByTask.get(taskId) ?? null;
    const links = [];
    const notices = [];
    const errors = [];
    let created = 0;
    let updated = 0;
    let unchanged = 0;

    for (const id of order) {
      const task = byTask.get(id);
      if (!task) continue;
      try {
        let view = task.teamLink?.teamTaskId ? byId.get(String(task.teamLink.teamTaskId)) ?? null : null;
        if (!view) {
          // 还没镜像，或 Team 侧被删了 → 新建（blockedBy 用已镜像的依赖）
          const blockedBy = (task.dependsOn ?? []).map(teamIdOf).filter(Boolean);
          view = await team.createTask(agent, {
            subject: teamSubject(orch, task),
            description: composeTeamDescription(orch, task),
            blockedBy,
            writeScopes: teamWriteScopes(task.writeScopes),
          });
          if (!view || !view.id) throw new Error('agentTeams.createTask 没返回任务');
          created += 1;
        }
        // 反向提醒：Team 侧先被标 completed，但编排任务还没 done → 提示一下（仍按编排状态对齐，不反向改状态）
        const teamCompletedEarly = view.status === 'completed' && task.status !== 'done';
        // 对齐状态（新建后 / 已有但状态落后都要走一遍）
        const desired = teamDesiredStatus(task.status);
        const actions = planTeamActions(view.status, desired);
        if (actions.length) {
          for (const action of actions) {
            view = await team.updateTask(agent, { taskId: view.id, expectedRevision: view.revision, action });
            updated += 1;
            if (!view || !view.id) throw new Error(`agentTeams.updateTask(${action}) 没返回任务`);
          }
        } else {
          unchanged += 1;
        }
        // failed 的原因 / 其它字段变化写进 description（只在需要时 edit）
        const wanted = composeTeamDescription(orch, task);
        if (typeof view.description === 'string' && view.description !== wanted) {
          view = await team.updateTask(agent, { taskId: view.id, expectedRevision: view.revision, action: 'edit', description: wanted });
          updated += 1;
        }
        if (teamCompletedEarly) {
          notices.push({
            taskId: task.id,
            teamTaskId: String(view.id),
            kind: 'team_completed',
            text: `Team 任务 ${view.id} 曾被标 completed，但编排任务 ${task.id} 仍是 ${task.status}（编排以互审通过为准、不反向改状态；已按编排状态对齐回 ${view.status}）`,
          });
        }
        byId.set(String(view.id), view);
        teamIdByTask.set(task.id, String(view.id));
        links.push({
          taskId: task.id,
          teamTaskId: String(view.id),
          teamRevision: Number.isFinite(Number(view.revision)) ? Number(view.revision) : null,
          teamStatus: view.status ?? null,
        });
      } catch (error) {
        errors.push(`${task.id}: ${errorText(error)}`);
      }
    }

    const text = `已镜像 ${links.length}/${tasks.length} 个任务（新建 ${created} · 更新 ${updated} · 无变化 ${unchanged}）${errors.length ? `；失败 ${errors.length} 个：${errors.slice(0, 3).join('；')}` : ''}`;
    if (links.length || notices.length) {
      try {
        this.service.recordTeamSync(ownerId, orchId, {
          links,
          notices,
          summary: { created, updated, unchanged, errors: errors.slice(0, 5), text },
        });
      } catch (error) {
        this.logger?.warn?.(`[orchestration] 记录 Team 同步结果失败：${errorText(error)}`);
      }
    }
    return { ok: errors.length === 0, skipped: false, orchId, created, updated, unchanged, total: tasks.length, links, notices, errors, text };
  }
}

function skipText(reason) {
  return `跳过（${reason}；编排任务板照常可用）`;
}

export function createOrchestrationSync(opts = {}) {
  return new OrchestrationSync(opts);
}
