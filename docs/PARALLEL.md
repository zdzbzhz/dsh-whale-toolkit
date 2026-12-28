# 并行会话（群聊式会话窗口）

> 对应 `client.js` 里的 `ParallelSessions`（挂在 `conversation.session.header.actions` 的 `guizhou-persona` 注册里，
> 和人格核心切换器并排显示「并行会话」按钮）、`src/ui/settings-server.js` 的 `GET /api/parallel/tasks`，
> 以及 `test/parallel.test.mjs`。

## 1. 长什么样

- 会话标题栏（人格核心选择器旁边）多一个「并行会话」按钮；有子代理时按钮上带数量 / 运行中数量。
- 点开是一个大窗口（居中覆盖层，`width: min(1040px, 96vw)`、`height: min(88vh, 920px)`，`createPortal` 挂到 `document.body`）：
  - **顶栏**：标题「并行会话」、Lead 标题、子代理计数（运行中 / 已完成 / 空闲 / 外部）、
    「加载更早」（有成员的窗口 `hasMore` 时才出现）、「刷新」、「收起」。
  - **成员条**：Lead + 每个子代理一个胶囊——状态点、名字「描述」、运行中 / 已完成 / 空闲、耗时、tokens，
    「停」（运行中才有）、「看对话」（子代理才有）。点成员主体 = 把 `@名字` 写进输入框并选中它。
  - **消息流（主体）**：按时间顺序排的群聊，一条一条出现：
    - 用户发言（气泡，标「我」/「用户」+ 目标「→ coder-1」+ 时间）；
    - Lead 的回复（气泡，发言人 Lead）；
    - 各子代理的回复（气泡，发言人子代理名 + 色点）与进度（淡色行：「调用工具 write_file：{…}」「工具出错：…」）；
    - 子代理正在输出的文本（淡色行：「正在输出：…」，来自流式 chunk）；
    - 系统行：子代理结束摘要、异常结束的一轮（出错 / 被中止 / 被打断 / 达到输出上限）、任务板状态变化
      （「任务 t1「写卡片」：doing → review」「审查问题（major）· t1：…」）。
    - 每条带发言人名字、色点和 `HH:MM:SS`；最多画最近 240 条（更早的点「加载更早」或「看对话」在侧栏里翻）。
  - **底部输入区**：「发给」下拉（Lead / 全部可续聊子代理 / 指定子代理）、「方式」下拉（排队 `queue` / 插入 `steer`）、
    输入框（Ctrl+Enter 发送）、「发送」按钮、发送结果提示。
    - 支持 **@名字** 指定：`@lead`、`@all` / `@全部`、`@子代理名` / 描述 / session id（大小写不敏感）；
      有 @ 就按 @ 走（覆盖下拉框），没对上任何成员的 @ 当普通文字；@ 了不能续聊的子代理（一次性 / 外部 / 未知）会直接报「不能续聊」。
    - 发送后「我 → 目标」立刻出现在流里；同一句话落进目标会话日志（同样文本、同目标会话、10 分钟内）后，本地回显自动收掉、只留日志那条；
      失败的发送显示成红色「发送失败」行 + 输入区旁的错误提示（草稿保留）。
- 保留的按钮：「停下」（成员条上，运行中显示：子代理走 `subagents.interruptByUser`，Lead 走 `session.cancel`）、
  「看对话」（成员条上：`sidebarRight.openResource('dsh-resource://subagentchat/session/…', { kind: 'subagentchat', preferNewPane: true })`，
  没有 `sidebarRight` 时退回 `uiWorkspace.openSession(address)`）。

## 2. 消息数据从哪来（精确 API 名字）

都是 DSH 客户端现成的对象层，不经过插件 host、不造数据：

| 内容 | DSH 客户端 API（精确名字） |
| --- | --- |
| 成员列表 / 状态 / 用量 / 投影 | `ctx.get('sessions').list.getSnapshot()`（`SessionListState`：`byId`、`projectionsBySession`）；`byId[childId].projectionValues.tokenUsage` / `subagentTiming`；`projectionsBySession[parent].values.subagentCatalog`；`ctx.get('uiSession').sessionStatus.getSnapshot()` |
| 成员的日志事件窗口（**消息流来源**） | `sessions.retain(target, { source: 'guizhouParallel' })` → `ref.binding`（`SessionBinding`）→ `ref.binding.eventSource.getSnapshot()`（`SessionEventWindow`：`entries`、`hasMore`、`revision`、`change`）；`ref.binding.eventSource.subscribe(fn)` 订阅更新；`ref.release()` 释放 |
| 加载更早历史 | `ref.binding.session.loadOlder()`（`SessionFace.loadOlder`，往窗口前面 prepend 一页，`hasMore` 会更新） |
| 读投影 / 刷新列表 | `sessions.refreshProjections(id)`、`sessions.refresh()` |
| 发言 | `sessions.retain(target, { source: 'guizhouParallel' })` → `await ref.ready` → `ref.binding.session.prompt([{ type: 'text', text }], 'queue' \| 'steer')` → `ref.release()`。子代理目标传 `SubagentAddress { parentSessionId, childSessionId, mode }`，DSH 的 `Session.prompt` 会路由到 `remote.subagents.prompt({ requestId, childSessionId, delivery, content, clientTimeZone })`（即 `subagents.prompt`）；Lead 传根会话 id 走 `remote.session.prompt` |
| 停下 | `ref.binding.session.cancel()`（子代理地址→`subagents.interruptByUser(childSessionId)`；根→`session.cancel`） |
| 侧栏打开 | `ctx.get('sidebarRight').openResource(address, { kind: 'subagentchat', preferNewPane: true })` |

### 事件窗口条目怎么变成群聊消息（`pExtractItems` / `pBuildStream`）

`eventSource` 的 `entries` 是 `SessionEventLikeEntry[]`：
`{ type: 'event', event: SessionEvent }`（`SessionEvent = { type, seq, time, data }`，`time` 是 Unix 毫秒）
或 `{ type: 'transient', event: AssistantLiveChunkEvent }`。映射规则：

| 事件 | 流里的样子 |
| --- | --- |
| `user/message`，`source.kind === 'user'` | 用户气泡（`text` 块拼起来，最多 2000 字）。子代理会话里的这类消息是发给它的任务/发言，标「→ 子代理名」 |
| `user/message`，`source.kind === 'agent-message'` | 代理之间互发的消息（`source.senderSessionId` 解析成 Lead 或子代理名），去掉 `Agent X sent a message: ` 前缀 |
| `user/message`，`source.kind === 'subagent-settled'` | 一行系统消息：「子代理 X 结束了：<`source.summary`>」（不把整段英文通知倒进流里） |
| `user/message`，其它 `source.kind`（插件注入、上下文等） | **不进流** |
| `assistant/message` | 子代理 / Lead 的回复气泡，只取 `message.content` 的 `text` 块（`reasoning`、`tool-call` 块不当正文），`interrupted` 标记出来 |
| `tool/call` | 淡色进度行：「调用工具 <name>：<arguments 前 140 字，空白压成一行>」 |
| `tool/result`（`error` 存在或 `message.isError`） | 淡色/红色行：「工具出错：<reason / code / name>」；没出错的工具结果不进流 |
| `turn/end`，`reason.kind` 是 `error` / `aborted` / `interrupted` / `max-tokens` / `blocked` | 系统行（如「coder-1：这一轮出错：模型超时」） |
| 瞬态 `assistant/live-chunk` 的 `text-delta` | 汇总成一条「正在输出：…」；只有 `tool-call-delta` 没有文字时显示「正在调用工具 X…」 |
| 其它事件（step、request/header、system/message 等） | 忽略 |

排序：所有成员的条目按 `time`（事件时间）升序、`seq` 次之；本地回显用发送时的客户端时间，任务板事件用轮询观测时间。

默认打开时不 retain 外部子代理（`mode: 'external'` 没有本地 session，`address` 为 null），所以它们只出现在成员条里、没有消息流；
一次性（`one-shot`）与未知（`unknown`）会 retain 读日志（能看），但不能发言。

### 编排任务板事件（系统消息）

- host 路由：`GET /dsh-whale-toolkit/api/parallel/tasks?sessionId=<id>`（`settings-server.js` 的 `handleApi`）：
  `app.get('orchestration').list(ownerId, { sessionId })` → 对前 8 条 `get(ownerId, id)` 取完整任务，裁成
  `{ id, title, goal, status, updatedAt, tasks:[{ id, title, role, status, assignee, agent, round, failedReason }], findings:[open 的 id/taskId/severity/message/file/line] }`。
  `ownerId` 默认 `app.config.ownerId || 'local'`（和 `guizhou_orch_*` 工具里的 owner 口径一致）。
- 面板每 4 秒拉一次，和上一次快照做 `pDiffBoards`：新协作任务、协作任务状态变化、新任务、任务状态变化、任务改派、新审查问题
  （`findings` 新增的 open 条目，标红）→ 系统行。第一次拉取只当基线，不产生消息。模块没启用 / 路由不存在时任务板一栏不显示，面板照常工作。

## 3. 缺口（照实说）

- **不是全量历史**：`eventSource` 是客户端为已 retain 的会话打开的那段「连续事件窗口」（`Session.open()` 拉的尾部页面，`hasMore` 表示还有更早的）。
  流里显示的是这份窗口（+ 点「加载更早」一页页 prepend 进来的 + 实时 append 的）。更早的内容要去侧栏对话里翻。
  所以窗口很大时流里也只是「最近这批」，不是整本会话日志。
- **流式输出是瞬态的**：`assistant/live-chunk` 只在被 retain 且正在流式输出时存在，断开后只有落盘的 `assistant/message`。
- **进度粒度**：只做 `tool/call` + 出错的 `tool/result` + 流式文字；工具结果正文（成功）和 reasoning 块不显示。
- **只有面板开着才 retain / 订阅**：关掉窗口后事件流停更（成员状态与用量仍来自列表摘要，但流里的消息停在关闭那一刻）；切会话会清空窗口里的本地回显和任务板事件。
- **任务板事件是轮询观测时间**：4 秒一次的快照对比，不是状态机记录的真实转移时间；`orchestrations.json` 的 `logs`/`history` 没有经路由下发（只对比 `tasks` / `findings` 状态）。
- **一次性 / 外部 / 未知成员不能发言**（DSH 的 `SubagentReadOnlyComposer` 同样只允许 `continuable`）；外部成员没有任何日志可看。
- **网关行为没在线实测**：`subagents.prompt` 的授权、子代理树根不在线时的拒绝（如 `subagent/delivery-unavailable`）会把 `code: message` 显示成错误行 / 提示，但没在真实浏览器里点过。
- 未做真实浏览器冒烟（当前环境跑着的 GUI 仍是旧插件路径，见 §5）；只有假 React 渲染冒烟 + `node --check`。

## 4. 测试

`test/parallel.test.mjs`（11 条）：
1. bundle 仍 `inject: ['slots']`、仍注册原有 3 个 slot、入口按钮能渲染；
2. `buildView` 递归汇总成员（状态 / 名字 / 描述 / tokens / 耗时 / 最近一轮 / 待办 / 根会话爬升 / 计数 / 发送目标 / 侧栏地址）；
3. token、耗时、时间格式化与 token 求和、@ 词法；
4. `sendPrompt` / `cancelSession`（retain 地址 → prompt → release，被拒也 release）；
5. 日志事件窗口 → 群聊条目（user / agent-message / assistant / tool call / tool error / turn error / subagent-settled / live-chunk，注入类 source 不进流）；
6. 本地回显与真实 `user/message` 去重、失败 error 行、任务板事件并入排序；
7. `@名字` 指定发送目标（@all / @lead / @子代理 / 描述 / 不能续聊拦住 / 未知 @ 回落）；
8. 任务板快照对比 → 系统消息；
9. 任务板扁平化与按子代理名匹配；
10. host 路由 `GET /api/parallel/tasks`（含 open findings、按会话过滤、模块关闭 → `available:false`）；
11. 假 React 冒烟：打开后窗口 = 成员条（4 个）+ 消息流（5 条气泡 + 进度/系统/流式行）+ 输入区（下拉 5 项、textarea、@ 提示），消息来自事件窗口。

`node --check client.js` 通过；`node --test` 共 **139** 条全过（原有 128 + 并行会话 11）。

## 5. 运行时生效

- 0.1.0 发布版：在 DSH 的插件管理里安装/启用后，重启 DSH 让 host 侧路由与新工具生效；客户端（`client.js`）一般刷新页面即可。
- 并行会话窗口依赖 DSH 客户端会话数据（`sessions.list` / `eventSource` 等）；拿不到就不显示窗口内容。
