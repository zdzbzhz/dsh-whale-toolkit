# 鲸鱼工具箱（dsh-whale-toolkit）0.2.0 · 插件详情

本地优先的 DSH 插件：**人格核心 + 分层记忆 + 跨会话回忆注入 + 情绪（后台尺子）+ 写作能力块 + 编排增强 + 并行会话窗口 + 桌宠**。数据全在本地（SQLite + Markdown），管理面板嵌进 DSH 设置；不含 QQ 通道；向量检索可选（默认关）；情绪数值不进提示词。数据格式与 0.5.1 / 0.1.x 兼容（公开命名沿用现有接口）。

## 能力

- **人格核心**：`personas/*.md`（frontmatter：persona_id / name / version / updated_at）；按会话 > 工作区 > 默认解析（值 `none` = 明确不用卡）；内容变化版本 +1、旧版进历史；系统提示规则层注入（order -500）；AI 可改卡（`guizhou_soul_update`，可关）；`persona.memoryDisabledCards` 按卡关记忆；标题栏切卡器。
- **核心记忆**：`memory/<owner>/core.md` 每轮常驻注入（≤ `memory.coreMaxChars`）；`guizhou_core_read / append / rewrite`；`guizhou_memory_read(topic="core")`。
- **事实记忆**：`memory_item` + `topics/*.md`（生效 / 已取代 / 已删除三段）；同文本去重、同 key 或相似度 ≥0.88 取代留痕、删除墓碑、`archiveAfterDays` 归档（只挪不删）；`now.md`；自动记忆（规则 + 可选模型判断 + 日配额）；人称/称呼替换（名字→代词，按会话覆盖，批量 recode）；**热度**（`memory_usage` + `usage.json`：reads/searches/injects、last_used_at、半衰期衰减；检索/索引/压缩恢复按热度加权）。
- **逐会话记忆总开关**：`memory.sessionSwitch`（defaultOn + sessions）；关掉后该会话不注入 core/index、不读回/不召回、记忆工具拒绝、不自动抽记忆；数据不删。
- **索引模式**：`memory.indexMode: all | recall`；`recall` 时隐藏完整主题索引，每轮按关键词召回相关主题摘要（≤5 个 / ≤1600 字），计入热度。`indexPlacement: context | section` 决定主题索引在动态上下文还是系统提示段；保存设置后热切换（重新挂载那段注入），不用重启。
- **跨会话注入**：第一轮读回（现在/此刻/今天流水/热度/主要工作/硬规矩/待办/日记/最近摘要/记忆主题/最近的事）；每轮用「本轮消息 + 最近 3 轮」检索别的会话并注入（top 3–5、每段 ≤200、总 ≤1200、带日期/会话/说话人、Jaccard 去重）；压缩恢复；【别的会话】实时在场；今日切片（默认关）；禁读清单；熔断 + logs；短时缓存。群聊默认并入主 owner（`ownerId`，默认 `local`）参与注入/读回，不必手动配 `ownerMap` / `skipGroupSessions`；想把某个群隔离开（独立 owner），在 `ownerMap["qq-group:<群号>"]` 里显式映射到另一个 owner；`recall.skipGroupSessions=true` 可把群聊关回不注入。
- **检索**：200–400 字切块 + 中文 bigram 倒排 + BM25 + 时间衰减 + df/覆盖率过滤 + 说话尺稀有度 + 缓存 + 增量索引 + 重建/回填。
- **LLM（宿主现有模型）**：扩词（related）、从文本/会话提炼候选并写入、每轮判断「该不该记」（可关）。
- **可观测与恢复**：召回轨迹（assembled/consumed）、`memory_trace`、`logs/status.json`、`logs/recall.log`、`VACUUM INTO` 快照、打开时 `quick_check` 坏档隔离并从备份恢复、Markdown 改写前备份。
- **自更新**：检查版本（checkUrl / GitHub releases）+ 用户点按钮执行（`mode: none | git | command`）。默认 `mode=none`，不动插件目录；`git` / `command` 会真的改插件目录，按钮/接口都要再确认一次（接口带 `confirm:true`，界面再点一次）才执行。
- **情绪（mood）**：15 个情绪（四组）+ 精力档；事件驱动（模型只写事/情绪/来由/场景/动作，看不到数值）；小事/大事基础增量、边际递减、10 封顶、同事件去重；时间慢退、睡一觉掉三成、被哄/被解释负向多掉；耦合/放大/消耗；记忆上色（topic「情绪事」，`meta.emotion`）+ 检索一致性加权；可选读回钩子（只写事不带分）；发送层行为参数 + `mood/behavior.json`；面板「情绪」页签；存储 `mood_state / mood_event / mood_history`。详见 `docs/EMOTION.md`。
- **功能开关**：`src/features.js` 单一来源（`GET /api/features`），设置「功能」页签 8 个开关（人格核心 / 分层记忆 / 跨会话回忆 / 情绪 / 编排增强 / 并行会话窗口 / 写作 / 桌宠），走 `POST /api/modules/toggle`、写 `config.json`、重启保持；工具按功能动态注册/撤下，依赖停用时提示并级联撤掉对应注入段。
- **记忆真实化（`memory.truth`）**：`src/services/recall-truth.js`——回溯词自动查记忆 / 当天切片 / 跨会话原文，注入带日期 + 原话 + `[来源]`；没查到明说；`guizhou_traces(this_turn=true)` 看这一轮想起了什么。
- **写作能力块（9 个 `whale_write_*`）**：体检 → 诊断 → 改 → 再审的教练循环（不内置样文、不调模型）：`critique`（机械层 15 维 + 可选语义回写 + 篇幅检查）、`rewrite_hint`、`progress`、`style_learn / style_show`、`outline`、`bible`、`check`、`polish`。详见 `docs/WRITING.md`、`docs/WRITING_PRINCIPLES.md`、`docs/whale-write-workflow.md`。
- **桌宠（`pet`）**：`src/services/pet.js / pet-hub.js / pet-bridge.js / pet-desktop.js`；`client.js` 页内浮层 `PetOverlay`；SSE `/dsh-whale-toolkit/pet/stream?follow=<会话>`、`/pet/agents`、`/pet/status`、`/pet/static/*`；独立窗口 API `GET /api/pet/desktop`、`POST /api/pet/desktop/open|close`；形象包 `web/pet/packs/<id>/pet.json`（公开版内置 `example` 示例包）。详见 `docs/PET.md`。
- **内部模块化**：storage / persona / session / retrieval / memory / recall / tools / mood / auto-memory / selfupdate / orchestration / writing / parallel / pet（共 14 个）；manifest（依赖、服务、监听、权限、配置默认值）。
- **界面**：DSH 内嵌（`settings.section` / `plugins.bundle.config` / `conversation.session.header.actions`，走 `/dsh-whale-toolkit` 前缀 API）；独立本机页（默认 `127.0.0.1:4390`，可关）。
- **工具（40 个）**：31 个 `guizhou_*`（原有 24 个含 `guizhou_mood`、`guizhou_time`、`guizhou_memory_append / rewrite`；7 个编排工具 `guizhou_orch_create / plan / status / advance / review / dispatch / finish`）+ 9 个 `whale_write_*`（critique / rewrite_hint / progress / style_learn / style_show / outline / bible / check / polish）。
- **时间与缓存**：动态上下文首行时间行（可关）；时间只在动态上下文/工具，不进静态前缀。
- **旧档案导入**：`ArchiveService` + 面板：扫描目录 `.md/.txt` → 候选 → 勾选 → `auto|llm|direct` 写入（`/api/archive/scan|apply`）。

## 数据位置

`<dataDir>/guizhou.sqlite`、`config.json`、`personas/`、`memory/<owner>/{core.md,now.md,topics/,archive/,.backup/,usage.json}`、`backups/`、`logs/`、`mood/behavior.json`、`modules/<id>/`；默认 `dataDir = $DSH_HOME/guizhou`。

## 已知限制

- 0.2 起以本机 DSH 做日常运行验证；Host 注入、客户端 slot、webServer 路由以测试替身 + 本机运行验证为主，未在其他 DSH 安装上逐一实测。
- 桌宠：页内浮层与独立窗口共用 SSE hub，但窗口自带渲染；独立窗口 exe 不在仓库（可选）。形象包是静态图 + CSS 动画，非实时 3D。
- 写作模块纯规则、不调模型；语义判断项标【待评】交主会话回写。
- 情绪只做后台尺子 + 行为参数 + 记忆一致性加权 + 可选读回；`guizhou_mood` 需要模型主动记；发送层对接需发送层读取 `mood/behavior.json` 并重载。
- 向量融合只在 `searchAsync` 生效，每轮自动注入仍走同步关键词路径；`local-hash` 只是词面向量。
- 自动记忆的模型判断、扩词/提炼在真实模型下的效果未测；自更新 `git` / `command` 已加二次确认，但仍会真的改插件目录，执行前请自行备份。
- 绝大多数设置保存即热生效（含 `memory.indexPlacement`、`tools.enabled`、`pet.enabled`）；只有 `dataDir` / 端口等需要重启。
- 隐私清理另行处理。
