# 0.2 编排增强 · 设计与用法

> 对应模块 `orchestration`、服务 `orchestration`、工具 `guizhou_orch_*`（7 个）。
> 新增文件：`src/services/orchestration.js`（状态机）、`src/services/orchestration-dispatch.js`（派发/指令）、`src/tools/groups/orchestration.js`（工具）、`test/orchestration.test.mjs`（14 条测试）。

## 1. 要解决什么

在一个 DSH 会话里让多个子代理并行写码、共享任务板、互相纠错，推进到一个可验收的结果。**不重造多代理**：

- 子代理仍用 DSH 自带：`subagent` / `subagent_fork` / `send_message` / `list_agents` / `wait_agent`（以及可选的 `workflow`）。
- 共享任务板用鲸鱼工具箱自己的 `guizhou_orch_*`（落在插件数据目录的 JSON 文件里），**不依赖** `team_task_*`、不依赖 Team 模式。
- 可选增强：宿主有 `ctx.subagents` 服务、调用方是 live agent、没到宿主深度上限且提供方可用时，`guizhou_orch_dispatch mode="auto"` 直接调用 `startActivation()` 派子代理；任何条件不满足就自动退回「指令 + 状态跟踪」。

所以这个模块**永远有一种模式可用**（指令模式），不会因为没开 Team 模式、没有 subagents 服务或子代理身份而崩。

## 2. 两种模式

| | 指令 + 状态跟踪（instruct，默认） | 自动派发（auto，`mode="auto"`） |
|---|---|---|
| 怎么派 | 生成「给 Lead 的操作指令」：派谁、任务是什么、怎么验收、整段子代理 prompt；Lead 用 `subagent` 工具自己发 | 插件调 `ctx.subagents.startActivation({ provider, label, name, prompt:[{type:'text',text}], parent, delivery:'parent', maxDepth:当前深度+1 })` |
| 需要什么 | 只要插件、会话 | `ctx.subagents` 服务 + 当前会话的 live agent（`exec.agent`，不要求是树根）+ `spawn`（或 `fork`）提供方 + 当前深度未到宿主上限 |
| 失败时 | — | 返回 `没自动派成：<原因>` + 同一份指令（不抛错） |
| 任务状态 | 派发本身**不改**任务状态；等子代理调 `guizhou_orch_advance(action="start")` 等 | 同左；成功后记 `task.dispatch` / `task.agent`，同一状态不重复派 |

Team 模式（根会话「模型与推理等级」菜单里的「使用智能体团队」）：

- 开不开都不影响 `guizhou_orch_*`。`guizhou_orch_status` / `guizhou_orch_dispatch` 会输出一行 `Team 模式：已开启/未开启/宿主没有 agentTeams 服务/查不到...`。
- 开了 Team 时 `team_task_*` 仍可用，且**任务板会镜像到 Team 任务**（`guizhou_orch_create/plan/status/advance/review/finish/dispatch` 时自动同步，见 §12）；Team 侧被标完成只写提醒、不反改编排状态（编排以互审通过为准）。Team 模式的探测与镜像自测都在假服务上验过。

### 自动派发的守卫（按顺序检查）

1. `subagents.startActivation` 不是函数 → 降级，原因：宿主没有 subagents 服务。
2. 没有 live agent（`exec.agent.session.id` 缺失）→ 降级。
3. 深度：`agentDepthOf(agent)` 读 `agent.session.header.delegationDepth`（再看 `agent.options.subagentDepth`），取大者；宿主有 `resolveMaxDepth(undefined)` 且 `当前深度 >= 上限` → 降级（「宿主的子代理深度上限已到」）。
4. 提供方：`providers.has('spawn')` 优先，否则 `providers.has('fork')`；都没有 → 降级。
5. 调用 `startActivation`，名字用 `suggestedAgentName(task, role)`；遇 `DUPLICATE_AGENT_NAME` 依次试 `-2`、`-3`；其它错误直接降级。
6. `maxDepth = 当前深度 + 1`（有宿主上限时再取 `min(..., 上限)`）：根 agent 派出的子代理仍是 `maxDepth=1`；子代理（深度 1）派出的孙代理是 `maxDepth=2`。**不要求调用方是树根**——真实 DSH 的 `startActivation` 只校验 `parent` 是 exact live agent（宿主自带 `subagent` 工具也是把同一个 `exec.agent` 原样当 parent），深度由宿主 session header 管。子代理 prompt 里仍明确写「不要再调用 subagent / subagent_fork / workflow」。

## 3. 数据模型

落盘：`<dataDir>/modules/orchestration/orchestrations.json`（`atomicWrite`；`readOnly` 模式不写；内存 store 可在测试注入）。

```
{
  version: 1, nextId: N,
  orchestrations: {
    "orch-1": {
      id, ownerId, sessionId, title, goal,
      status: "active" | "done" | "failed" | "stopped",
      limits: { maxRounds, maxParallel, maxTasks },
      team: [{ name, roles: [...], note }],           // 分工；一人兼多角色必须 note
      tasks: [{
        id, title, detail, role,                       // role ∈ planner|coder|reviewer|tester|integrator
        dependsOn: [taskId...], writeScopes: [path/glob...], acceptance,
        assignee, agent,                               // 负责人名 / 已自动派出的子代理名
        dispatch: { at, mode, agent, provider, kind, round } | null,
        status: "todo" | "doing" | "review" | "done" | "failed",
        round, reviews, failedReason,                  // round = 已用掉的返工轮数
        submitSummary,
        createdAt, updatedAt, startedAt, submittedAt, doneAt,
        history: [{ at, action, from, to, by, ... }]   // 最近 30 条
      }],
      findings: [{ id:"f1", taskId, round, severity, file, line, message,
                   status:"open"|"resolved", createdAt, createdBy, resolvedAt, resolution, resolvedBy }],
      nextFindingId, logs: [{ at, type, message, ... }],   // 最近 200 条
      createdAt, updatedAt, finishedAt, finishNote, finishForced
    }
  }
}
```

- owner 隔离：`get/list/advance/...` 都按 `ownerId` 校验，别人的协作任务一律「找不到」。
- 模块停用不删数据（`modules/orchestration/` 保留）；重新启用/重启后读回。

## 4. 状态机

协作任务：`active → done | failed | stopped`（终态后不能再改任务；`finish` 只能调一次）。

任务：`todo | doing | review | done | failed`，动作与合法条件：

| 动作 | 合法来源状态 | 结果 | 条件 / 备注 |
|---|---|---|---|
| `start` | todo | doing | 依赖全部满足（普通任务依赖都要 `done`；`role=reviewer` 的任务允许依赖处于 `review` 或 `done`）；当前 doing+review 数 < `maxParallel`；写作用域冲突会作为「提示」返回，不阻止 |
| `submit` | doing | review | 可同时带 `findingIds` 做 resolve；结束后若还有未解决 findings 会提示（pass 前必须解决） |
| `resolve` | 任意未删除该任务的 finding 处于 open | 状态不变 | 只能解决属于该任务的 finding；已解决/未知/属于别的任务都会拒绝 |
| `fail` | todo / doing / review | failed | `failedReason = reason || note || 'failed'` |
| `reopen` | done / failed | todo | `round = 0`、清 `failedReason`/`submitSummary`；open findings 保留（pass 前仍要 resolve） |
| `assign` | 非 done/failed | 状态不变 | 更新 `assignee = by` |
| `review pass` | review | done | 不能带 findings，且该任务没有 open findings |
| `review fail` | review | doing 或 failed | 至少一条 finding；`round += 1`；`round < maxRounds` → doing（返工）；`round >= maxRounds` → failed(`review_round_limit`) |

非法流转、未知任务、未知 action、终态后的变更都会抛 `OrchestrationError`；工具层接住后返回 `没做成：<原因>`。

互审循环：coder `submit` →（review）派 reviewer → `fail` 带 findings → coder `resolve` 修完的 findings + 改码 → 再 `submit` → 再审 → `pass` → done；或到 `maxRounds` 上限 → failed。`reopen` 只能由 Lead 主动做（轮次清零）。

## 5. 角色模板

| 角色 | 职责（prompt 里的原文） |
|---|---|
| planner | 拆任务：写清依赖、写作用域、验收标准；能用 `guizhou_orch_plan` 追加/替换任务列表，然后 submit 交回 Lead |
| coder | 只改写作用域内文件；跑相关测试；submit 交给审查；被退回就逐条修、resolve 后再 submit |
| reviewer | 对照验收标准读改动，`guizhou_orch_review` 给 pass/fail + findings；只审不改 |
| tester | 跑测试和验收命令，结果写进 summary；不通过就 `fail` |
| integrator | 核对全部任务与 findings，整理最终结果后 submit；由 Lead 在所有任务 done 后 `finish` |

- `team` 名单里一个人可以兼多个角色，但**必须写 `note`** 说明理由，否则 `create` 报错。
- reviewer 通常是「review 状态的任务被派发时的角色」：`guizhou_orch_dispatch` 给 review 状态的任务派 `reviewer-<taskId>`，prompt 是审查指令。默认 4 步计划里**不建 reviewer 任务**（避免「审查任务又要被审」的套娃）。
- 如果用户自己建 `role=reviewer` 的任务（作为审查任务），它的依赖允许是 review/done；prompt 让它审依赖任务再 submit 自己。注意普通任务若依赖一个尚未 done 的 coder 任务会被依赖门槛挡住——所以一般不需要建 reviewer 任务。

## 6. 写作用域（只提示，不锁）

- 归一化：`\` → `/`、去 `./` 与多余 `/`、去尾 `/`；比较时小写（Windows 习惯）。
- 判定（启发式）：取每个 scope 到第一个通配段（`*` `?` `[` `]` `{` `}` 或 `**`）之前的固定段作为前缀；`目录` = 带尾 `/` 或带通配段或最后一段没有 `.`（比如 `src`、`src/a` 算目录，`src/a.js` 算文件）。两个 scope 重叠 ⇔ 公共段相同且（段数相同，或较短一侧是目录/通配）。
  - `src/**` × `src/a.js` → 重叠；`src/` × `src/a/b.js` → 重叠；`src/a.js` × `src/b.js` → 不重叠；`src/*.js` × `src/models/x.js` → 重叠（按通配段前固定目录粗略判，宁可多提示）。
- 提示位置：`guizhou_orch_create` / `guizhou_orch_plan` 输出「规划期写作用域提示」（所有未结束任务两两比较）；`guizhou_orch_status` 与 `start` 返回「写作用域提示」（进行中 doing/review 的任务 vs 其它未结束任务）。
- **不阻止、不锁文件、只提示**：两个任务写同一片文件时 `start` 照样成功，Lead 自己协调 owner；`bash`/格式化器/脚本也能绕过作用域提示。

## 7. 工具参考（7 个）

### `guizhou_orch_create`
参数：`goal`（必填）、`title?`、`tasks?`（`[{id?, title, role?, detail?, dependsOn?, writeScopes?, acceptance?, assignee?}]`）、`team?`（`[{name, roles, note?}]`）、`maxRounds?`（1–10，默认 2）、`maxParallel?`（1–8，默认 3）、`writeScopes?`（默认计划里 coder 任务的写作用域）。
行为：`goal` 为空 / 角色未知 / 依赖未知 / 成环 / 重复 id / 任务数 > maxTasks / 兼多角色没 note → 报错；否则建 `orch-N`，返回任务板 + 规划期冲突提示 + Team 状态 + 派发模式 + 给 Lead 的第一步操作指令。

### `guizhou_orch_plan`
参数：`orchId`（必填）+ 二选一：`tasks[]`（+ `replace?`）或 `taskId + patch`。
- 追加：校验依赖（可依赖已有或本次新任务）、成环、重复 id、总数 ≤ maxTasks；失败不改内存/不落盘。
- `replace:true`：仅当所有任务都还是 `todo` 且没有 findings。
- `patch` 可改：`title / detail / role / dependsOn / writeScopes / acceptance / assignee / agent`；任务一旦离开 `todo`，只能改 `title/detail/acceptance/assignee/agent`。

### `guizhou_orch_status`
参数：`orchId?`、`verbose?`。
- 不传 `orchId`：列本 owner 的全部协作任务（状态、done 数、未解决 findings、上限）。
- 传：任务板（按依赖拓扑序，含状态/依赖/写作用域/负责人/已用轮次/失败原因）、findings、写作用域提示、收口备注、下一步、Team 模式、派发模式；`verbose` 附最近 10 条日志。

### `guizhou_orch_advance`
参数：`orchId`、`action`（`start|submit|resolve|fail|reopen|assign`）、`taskId`、`by?`、`note?`、`summary?`、`findingIds?`、`reason?`。
返回：`from → to`、`headline`、提示（冲突/未解决 findings）、进度 + 下一步。

### `guizhou_orch_review`
参数：`orchId`、`taskId`、`verdict`（`pass|fail`）、`reviewer?`、`summary?`、`findings?`（每项 `message` 必填，`severity` ∈ `blocker|major|minor|note` 默认 major，`file?`、`line?` 正整数）。
返回：`from → to`、新增 finding id、未解决数、进度 + 下一步。

### `guizhou_orch_dispatch`
参数：`orchId`、`taskId?`、`mode?`（`instruct` 默认 / `auto`）、`note?`。
- 自动挑下一步 `pickNextTask`（不考虑显式 taskId 时）：① review 状态且未自动派发的任务（派 reviewer）；② 就绪 todo（依链满足）且未自动派发——并发已满则返回「并发上限已满」；③ doing 且未自动派发的任务（返工）；④ 没有可派 → 提示「全部任务已 done，用 finish 收口」或「没有新的可派任务」。
- 指令模式：输出「给 Lead 的操作指令」（派谁、任务、验收、派法 A/B、整段任务指令）。
- auto：已被自动派发且状态/轮次没变的 → 直接返回「已经自动派给 xxx」（不重复 spawn）；调用 `tryAutoDispatch`；成功则 `recordDispatch`（`task.dispatch`、`task.agent`、日志「已派发」）并返回确认 + 派发 prompt；失败则返回原因 + 同一份指令。
- 任务状态变化（start/submit/review/reopen/fail）会清掉旧 `dispatch` 记录，所以下一阶段（比如 review）可以再派。
- 处于 done/failed 的任务不再派发（failed 先 `reopen`）；已收口的协作任务只回看板。

### `guizhou_orch_finish`
参数：`orchId`、`status?`（`done` 默认 / `failed` / `stopped`）、`note?`、`force?`。
`done` 且 `force!==true`：要求所有任务 `done` 且没有未解决 findings；`force:true` 强行收口并在数据里记 `finishForced`（请写 `note`）。

## 8. 安全边界 / 上限

- 上限：`maxParallel`（默认 3，硬顶 8）、`maxRounds`（默认 2，硬顶 10）、`maxTasks`（默认 20，硬顶 50）、`maxOpen`（默认 20，同一 owner 同时 active 的协作任务数）。模块级配置来自 manifest `configSchema`：`modules.orchestration.config.{maxParallel,maxRounds,maxTasks,maxOpen}`，默认值在 `MODULE_SCHEMA_EXTRA.orchestration`。
- 不自动 `git commit` / `git push`，不改写任何文件——整个模块只读/写自己的 JSON 状态。
- 写作用域只提示；不锁文件。
- 不无界嵌套：`maxDepth = 当前深度 + 1`（根 → 子代理 `maxDepth=1`；子代理 → 孙代理 `maxDepth=2`），且受宿主 `resolveMaxDepth` 配置上限约束；prompt 禁止子代理再派。
- 失败/不可用一律降级：subagents/agentTeams 服务缺失、没有 live agent、深度到宿主上限、提供方缺失、名字冲突重试耗尽、startActivation 抛错 → 要么降级为指令，要么返回提示；不让工具崩。
- 日志上限 200 条、任务 history 上限 30 条、`submitSummary` 截 1000 字，避免长会话把 JSON 撑爆。

## 9. 完整工作流示例（一句话需求 → 2–3 个子代理并行写码 + 互审）

```
1) guizhou_orch_create(goal="给导入器加 CSV 预览（解析 + UI 两块）", maxParallel=2, tasks=[
     {id:"api", title:"CSV 解析器", role:"coder", writeScopes:["src/csv/"], acceptance:"解析单测全过"},
     {id:"ui",  title:"预览组件", role:"coder", writeScopes:["src/ui/preview/"], acceptance:"组件测试全过"},
     {id:"test",title:"联调测试", role:"tester", dependsOn:["api","ui"]},
     {id:"wrap",title:"收口", role:"integrator", dependsOn:["test"]}
   ])
   → orch-1；下一步：api / ui 两个就绪 todo（带指令）。

2) guizhou_orch_dispatch(orchId="orch-1", taskId="api", mode="auto")
   guizhou_orch_dispatch(orchId="orch-1", taskId="ui",  mode="auto")
   → 有 subagents 服务：各派一个 coder 子代理（coder-api / coder-ui）；没有：把返回的指令分别交给 subagent 工具。
   子代理：guizhou_orch_advance(start) → 写码/跑测试 → guizhou_orch_advance(submit, summary=...)。

3) api submit → guizhou_orch_dispatch(orchId="orch-1") 挑中 review 的 api → 派 reviewer-api
   → guizhou_orch_review(taskId="api", verdict="fail", findings=[{severity:"major", file:"src/csv/parse.js", line:12, message:"缺引号处理"}])
   → api 回到 doing，round=1；coder 改完 guizhou_orch_advance(resolve, findingIds=["f1"], note="加了引号处理") → submit
   → 再审 guizhou_orch_review(taskId="api", verdict="pass") → done。
   ui 同理；两个 reviewer 可并行。
   轮次到 maxRounds 仍有 open findings → failed(review_round_limit)：Lead 决定 reopen 或 finish(failed)。

4) api、ui 都 done → test 就绪 → tester 跑测试 → submit → 审 pass → wrap 就绪 → integrator 整理结果 submit → 审 pass
   → guizhou_orch_finish(orchId="orch-1", status="done", note="CSV 预览完成；改动清单见 wrap 的 summary")。

5) 随时 guizhou_orch_status(orchId="orch-1") 看板；写作用域冲突（比如两个 coder 都改 src/shared/）
   在 create/plan 的「规划期提示」与 start / status 的「写作用域提示」里出现，只是提示。
```

## 10. 测试与验证

```powershell
& $node --test                                  # 128 条全过（114 原有 + 14 条 orchestration.test.mjs）
& $node scripts/validate-tools.mjs <DSH_ROOT>   # 31 tools, 0 invalid（24 原有 + 7 编排）
& $node --check src/services/orchestration.js   # 等等，逐文件语法检查
```

`test/orchestration.test.mjs` 覆盖：

1. 任务图拆分与拓扑排序（默认 4 步 / 乱序多依赖 / 未知依赖 / 自依赖 / 成环 / 重复 id / 自动 id 避让 / reviewer 依赖放宽 / 空目标 / 未知角色）。
2. `plan` 追加/替换/改任务，依赖与上限校验、失败不改内存、已开始任务改字段限制。
3. 状态机正流转（start→submit→fail→resolve→submit→pass→done）、收口门槛（未完成拒绝、force 记录、收口后拒绝）。
4. 非法状态流转（submit 来源、依赖未完成、非 review 审、pass 带 findings、fail 无 findings、坏 severity、未知 action、resolve 越界、owner 隔离、重复 finish……）。
5. 互审轮次上限 → `failed(review_round_limit)`、round 计数、reopen 清零、open findings 保留导致 pass 被拒。
6. 并发上限（review 也算占并发）、依赖门槛、`pickNextTask` 的 wait。
7. 写作用域：归一化、Windows 路径、大小写、目录/通配启发式、规划期/进行中提示、冲突不阻止 start。
8. 分工名单兼多角色必须有 note；重名/未知角色拒绝。
9. 模块启动、31 个工具、停用模块后清晰提示、落盘文件、重启（同 dataDir 新建 App）不丢。
10. dispatch 指令模式、auto 在没有 subagents 服务时自动降级且不改状态、review 自动挑 reviewer（不是 coder）、全部 done 的提示。
11. 假 subagents 服务：自动派发 spec（provider/name/prompt/parent/delivery/maxDepth）、记录 dispatch、重复 auto 不重复 spawn、子代理（深度 1）也能派且 maxDepth=2、深度到宿主上限（resolveMaxDepth）时降级、Team 开/关提示、DUPLICATE_AGENT_NAME 重试、review 阶段派 reviewer-t1。
12. 经 `apply()` 注册的工具走真实适配层（`ctx.get('subagents')`）自动派发，`exec.agent` 原样作 `parent`；Team 模式探测（无服务 / 关 / 开 / 抛错）。
13. 默认 4 步计划端到端（create → planner → coder fail/pass → tester → integrator → finish）。

## 11. 限制与下一步

- 自动派发已在真实 DSH 会话实测（2026-12-31）：根会话（Lead）调 `guizhou_orch_dispatch(orchId="orch-2", taskId="probe", mode="auto")` → `已自动派发 subagent coder-probe（provider=spawn）`；派出的子代理自己调 `guizhou_orch_status` / `advance(start)` / `advance(submit)`，任务从 todo → doing → review，回填 summary 正常。真实 DSH 的 `startActivation` 只校验 `parent` 是 exact live agent（失败会抛 `UNAUTHORIZED: subagent creation requires the exact live parent agent`）——实测子代理（深度 1）用 `subagent` 工具派生深度 2 的子代理成功，说明 `exec.agent` 作 parent 校验能过。修复：不再要求调用方是子代理树根，改按深度设 `maxDepth = 当前深度 + 1` 并受宿主 `resolveMaxDepth` 上限约束（旧代码写死 `maxDepth: 1`，子代理调 auto 会被树根守卫拦下）。笔记：改的是 `src/services/orchestration-dispatch.js`（`agentDepthOf` + `tryAutoDispatch`）与 `dispatchCapability` 文案；已装插件要重启/重载后新代码才生效。
- 任务板与 `team_task_*` 的同步、子代理结束自动回填由 orch-sync 补齐（2026-12-31，见 §12）：`subagent/start` / `subagent/end` 事件驱动回填（提醒 / 异常自动 failed）+ Team 任务板单向镜像（反向完成只提醒）；只在测试替身上验过，真实宿主的事件投递与 Team 模式下的 `agentTeams` 调用未实测（失败自动降级，不影响编排自己的任务板）。
- 回填是**半自动**：子代理 `completed` 但没调 `start/submit` 时只写看板提醒，不会替它 submit；`review` 阶段 reviewer 结束但没调 `guizhou_orch_review` 同样只写提醒。自动改状态的只有「异常停止（stopReason≠completed）且任务 todo/doing → failed(`subagent_<stopReason>`)」。
- 没有自动 merge / 冲突解决；写作用域只是启发式提示（`bash`/脚本能绕过）。
- 没有 GUI 面板（只有工具）；下一步可加设置页里的编排看板。
- 角色 prompt 是固定模板（中文），下一步允许 `create` 时传自定义 `rolePrompts`。
- 没有自动 merge / 冲突解决；写作用域只是启发式提示（`bash`/脚本能绕过）。
- 没有 GUI 面板（只有工具）；下一步可加设置页里的编排看板。
- 角色 prompt 是固定模板（中文），下一步允许 `create` 时传自定义 `rolePrompts`。

## 12. 子代理回填与 Team 任务板同步（2026-12-31，orch-sync）

对应新文件 `src/services/orchestration-sync.js`（事件包装 + Team 镜像；`orchestration-dispatch.js` 尾部再导出）；服务方法在 `src/services/orchestration.js`；事件订阅在 `src/modules/factories.js` 的 `orchestrationFactory`；工具接线在 `src/tools/groups/orchestration.js`；测试 `test/orch-sync.test.mjs`（7 条，全用测试替身）。

### 12.1 子代理结束自动回填（半自动）

- 订阅宿主的 `subagent/start` / `subagent/end` 事件（`ctx.host.listen(..., { global: true })`）。payload：`{ runId, provider, parentSessionId, id（子会话 id）, local, stopReason, lastAssistantMessage? }`。
- 匹配任务的顺序：`activeRun.childId` / `dispatch.childId` / `lastRun.childId`（`startActivation` 回执的 `childId`，`recordDispatch` 记下）→ `runId` → agent 名（`coder-t1` / `reviewer-t1` / `task.agent`，只在未收口且 `parentSessionId === orch.sessionId` 的协作任务里找；`subagent/start` 时经 `agents.get(id)` + `subagents.namesOf(agent)` 解析出名字）。
- 回填规则（协作任务 active 时）：
  - `stopReason === 'completed'`，任务还在 `todo` / `doing` → 不改状态，写 `task.backfill`（看板「↳ 回填：…」+ 下一步提示）：子代理结束了但没 `start/submit`，看 `task.lastRun.output` 后手动 `advance(submit|fail)` 或重新派；
  - `completed`，任务在 `review` → 写提醒：审查子代理结束了但没调 `guizhou_orch_review`；`reopen` 后清掉；
  - `stopReason !== 'completed'`（error/aborted/…），任务 `todo` / `doing` → 自动 `failed`，`failedReason = subagent_<stopReason>`（记 history `subagent.fail`）；
  - 其它（任务已 done/failed，或协作任务已收口）→ 只记 `task.lastRun` / `task.subagentRuns`（最近 10 条）。
  - 任何情况都清掉**这次 run** 的 `dispatch` 与 `activeRun`（同一任务之后可能有新的 reviewer run，不能误清），所以任务可被重新 `dispatch mode="auto"`。
- `task.backfill` 在任务推进（advance 状态变化 / resolve / review）时清掉。
- 局限：不替子代理 submit、不替 reviewer 给 verdict（那会绕过互审）；手动派的子代理只有用建议名（`coder-<taskId>` / `reviewer-<taskId>`）或名字能解析出来时才对得上。

### 12.2 Team 任务板镜像（单向 + 反向提醒）

- 触发：`guizhou_orch_create / plan / status / advance / review / finish / dispatch(auto 成功后)`；只有宿主有 `agentTeams` 服务、本会话 Team 模式已开启（`isEnabled(agent)`）、且调用方不是子代理（`header.origin !== 'subagent'` 且 `delegationDepth === 0`）时才真的同步；否则跳过、不输出「Team 同步」行（`Team 模式：…` 那行照旧写清现状）。
- 新建：按拓扑序 `createTask(agent, { subject: '[orch-1/t1] 标题'（≤200）, description（目标/角色/详情/验收/依赖/写作用域/失败原因）, blockedBy: 依赖的 team 任务 id, writeScopes: 过滤成 workspace 相对路径 })`；`task.teamLink = { teamTaskId, teamRevision, teamStatus, syncedAt }`。
- 状态映射：`todo → pending`、`doing / review → in_progress`、`done → completed`、`failed → pending`（description 里标失败原因）。动作序列（`planTeamActions`）：`pending→in_progress: claim`；`pending→completed: claim, complete`；`in_progress→pending: release`；`in_progress→completed: complete`；`completed→pending: reopen`；`completed→in_progress: reopen, claim`。每次 `updateTask` 带当前 `revision` 做 CAS（假服务里也校验 revision）。
- 反向：Team 任务先被标 `completed` 而编排任务还没 done → 写 `task.teamSyncNotice`（看板「↳ Team 提醒：…」），**不改编排状态**（编排以 review 通过为准），镜像仍按编排状态把它对齐回去；任务推进时清掉。Team 任务被删 → 下次同步重建。
- 摘要写进 `orch.teamSync`（`text` 形如「已镜像 2/2 个任务（新建 2 · 更新 0 · 无变化 2）」），看板显示 `Team 同步：…`；单个任务失败只记进 errors，不影响其它任务。
- 局限：Team 模式真实开启时的 `agentTeams.*` 调用未实测；Team 任务 completed 不自动 `review pass`；Team 侧手动编辑的 subject/description 会在下次同步被编排覆盖。

### 12.3 新增状态字段

`task.activeRun`（{ at, childId, runId, agent, kind, round }，start/submit 清 dispatch 后仍保留）、`task.backfill`（{ at, kind, text, stopReason, agent, childId }）、`task.lastRun`（{ at, runId, childId, agent, stopReason, ok, from, to, action, output≤600 }）、`task.subagentRuns`（最近 10 条）、`task.teamLink`、`task.teamSyncNotice`；协作任务级 `teamSync`。
