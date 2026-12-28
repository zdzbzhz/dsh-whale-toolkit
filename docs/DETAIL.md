# 鲸鱼工具箱（Guizhou）0.5.1 · 插件详情

本地优先的 DSH 插件：**人格核心 + 分层记忆 + 跨会话回忆注入 + 情绪（后台尺子）**。数据全在本地（SQLite + Markdown），管理面板嵌进 DSH 设置；不含 QQ 通道；向量检索可选（默认关）；情绪数值不进提示词。本目录为 0.5.1 的重写版，数据格式与接口兼容（公开命名沿用现有接口）。

## 能力

- **人格核心**：`personas/*.md`（frontmatter：persona_id / name / version / updated_at）；按会话 > 工作区 > 默认解析（值 `none` = 明确不用卡）；内容变化版本 +1、旧版进历史；系统提示规则层注入（order -500）；AI 可改卡（`guizhou_soul_update`，可关）；`persona.memoryDisabledCards` 按卡关记忆；标题栏切卡器。
- **核心记忆**：`memory/<owner>/core.md` 每轮常驻注入（≤ `memory.coreMaxChars`）；`guizhou_core_read / append / rewrite`；`guizhou_memory_read(topic="core")`。
- **事实记忆**：`memory_item` + `topics/*.md`（生效 / 已取代 / 已删除三段）；同文本去重、同 key 或相似度 ≥0.88 取代留痕、删除墓碑、`archiveAfterDays` 归档（只挪不删）；`now.md`；自动记忆（规则 + 可选模型判断 + 日配额）；人称/称呼替换（名字→代词，按会话覆盖，批量 recode）；**热度**（`memory_usage` + `usage.json`：reads/searches/injects、last_used_at、半衰期衰减；检索/索引/压缩恢复按热度加权）。
- **逐会话记忆总开关**：`memory.sessionSwitch`（defaultOn + sessions）；关掉后该会话不注入 core/index、不读回/不召回、记忆工具拒绝、不自动抽记忆；数据不删。
- **索引模式**：`memory.indexMode: all | recall`；`recall` 时隐藏完整主题索引，每轮按关键词召回相关主题摘要（≤5 个 / ≤1600 字），计入热度。`indexPlacement: context | section` 决定主题索引在动态上下文还是系统提示段。
- **跨会话注入**：第一轮读回（现在/此刻/今天流水/热度/主要工作/硬规矩/待办/日记/最近摘要/记忆主题/最近的事）；每轮用「本轮消息 + 最近 3 轮」检索别的会话并注入（top 3–5、每段 ≤200、总 ≤1200、带日期/会话/说话人、Jaccard 去重）；压缩恢复；【别的会话】实时在场；今日切片（默认关）；禁读清单；熔断 + logs；短时缓存。
- **检索**：200–400 字切块 + 中文 bigram 倒排 + BM25 + 时间衰减 + df/覆盖率过滤 + 说话尺稀有度 + 缓存 + 增量索引 + 重建/回填。
- **LLM（宿主现有模型）**：扩词（related）、从文本/会话提炼候选并写入、每轮判断「该不该记」（可关）。
- **可观测与恢复**：召回轨迹（assembled/consumed）、`memory_trace`、`logs/status.json`、`logs/recall.log`、`VACUUM INTO` 快照、打开时 `quick_check` 坏档隔离并从备份恢复、Markdown 改写前备份。
- **自更新**：检查版本（checkUrl / GitHub releases）+ 用户点按钮执行（`mode: none | git | command`）。
- **情绪（mood）**：15 个情绪（四组）+ 精力档；事件驱动（模型只写事/情绪/来由/场景/动作，看不到数值）；小事/大事基础增量、边际递减、10 封顶、同事件去重；时间慢退、睡一觉掉三成、被哄/被解释负向多掉；耦合/放大/消耗；记忆上色（topic「情绪事」，`meta.emotion`）+ 检索一致性加权；可选读回钩子（只写事不带分）；发送层行为参数 + `mood/behavior.json`；面板「情绪」页签；存储 `mood_state / mood_event / mood_history`。详见 `docs/EMOTION.md`。
- **内部模块化**：storage / persona / session / retrieval / memory / recall / tools / mood / auto-memory / selfupdate / orchestration（0.2 编排增强）；manifest（依赖、服务、监听、权限、配置默认值）。
- **界面**：DSH 内嵌（`settings.section` / `plugins.bundle.config` / `conversation.session.header.actions`，走 `/dsh-whale-toolkit` 前缀 API）；独立本机页（默认 `127.0.0.1:4390`，可关）。
- **工具**：31 个 `guizhou_*`（原有 24 个含 `guizhou_mood`、`guizhou_time`、`guizhou_memory_append / rewrite`；0.2 新增 7 个编排工具 `guizhou_orch_create / plan / status / advance / review / dispatch / finish`）。
- **时间与缓存**：动态上下文首行时间行（可关）；时间只在动态上下文/工具，不进静态前缀。
- **旧档案导入**：`ArchiveService` + 面板：扫描目录 `.md/.txt` → 候选 → 勾选 → `auto|llm|direct` 写入（`/api/archive/scan|apply`）。

## 数据位置

`<dataDir>/guizhou.sqlite`、`config.json`、`personas/`、`memory/<owner>/{core.md,now.md,topics/,archive/,.backup/,usage.json}`、`backups/`、`logs/`、`mood/behavior.json`、`modules/<id>/`；默认 `dataDir = $DSH_HOME/guizhou`。

## 已知限制

- 未在运行中的 DSH 内启用验证（Host 注入、客户端 slot、webServer 路由都只用测试替身验证）。
- 情绪只做后台尺子 + 行为参数 + 记忆一致性加权 + 可选读回；`guizhou_mood` 需要模型主动记；发送层对接需发送层读取 `mood/behavior.json` 并重载。
- 向量融合只在 `searchAsync` 生效，每轮自动注入仍走同步关键词路径；`local-hash` 只是词面向量。
- 自动记忆的模型判断、扩词/提炼在真实模型下的效果未测；自更新 git/command 的后果需自行评估。
- 隐私清理另行处理。
