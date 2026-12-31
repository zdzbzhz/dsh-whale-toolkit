# 鲸鱼工具箱（dsh-whale-toolkit）v0.2.0


「鲸鱼工具箱」是一个本地优先的 DSH 插件：**人格核心 + 分层记忆 + 跨会话回忆注入 + 情绪（后台尺子）+ 写作能力块 + 编排增强 + 并行会话窗口 + 桌宠**，并带一个管理面板（DSH 设置页签 + 独立本机页）。

> 变更记录见 [`CHANGELOG.md`](CHANGELOG.md)。0.2.0 新增：功能开关、记忆真实化、写作能力块（9 个工具）、桌宠（DSH 内浮层 + 独立窗口）、编排增强（7 个工具）、并行会话窗口；工具 40 个，测试 300 条。

## 目录

```
package.json / LICENSE / cordis.patch.yml / index.js / client.js
src/
  app.js                  应用装配、配置、存储、模块注册表、DSH 适配、设置服务
  config.js               默认值、合并、归一化、白名单、config.json 持久化
  adapters/dsh.js         DSH ctx 适配（section / context / tool / session event / ctx.llm）
  core/                   事件总线、内部模块注册表
  modules/builtins.js     14 个内置模块
  services/
    persona.js            人格核心（md + frontmatter、版本、选卡、渲染、AI 改卡、按卡关记忆）
    memory.js             分层记忆（SQLite + Markdown、core.md、去重/取代/墓碑/归档、热度、检索、扩词/提炼、向量、备份）
    session.js            会话/消息/turn/待办/读回原料/别的会话在场
    retrieval.js          切块 + bigram 倒排 + BM25 + 时间衰减 + df/覆盖率过滤 + 缓存 + 重建
    recall.js             RecallInjector：第一轮读回、跨会话回忆、压缩恢复、别的会话、今日流水、熔断、日志
    ruler.js              说话尺 / 风格尺（稀有度、半个词、问句门槛）
    person.js             人称 / 称呼替换
    traces.js             召回轨迹（assembled / consumed）
    auto-memory.js        自动记忆抽取（规则 + 可选模型）+ 日配额
    archive.js            旧档案导入（扫描 → 勾选 → 改写/原样入库）
    embeddings.js         可插拔向量 provider（none / local-hash / ollama / openai）
    mood.js               情绪（15 情绪 + 精力档、耦合、衰减、行为参数、记忆上色、读回钩子）
    self-update.js        自更新（检查 + 可选 git/command）
    blocklist.js          禁读清单（dates / sessions，10 秒重读）
    owner.js              通道 id → owner
    memory-switch.js      逐会话记忆开关
    orchestration.js       0.2 编排增强：协作任务状态机（任务图/依赖/角色/写作用域/findings/轮次/日志）
    orchestration-dispatch.js  0.2 编排增强：下一步挑选、角色指令 prompt、自动派发（subagents）与降级
    writing.js            0.2 写作能力块：写作体检/改法示范/迭代记录/文风档案（可选）/大纲模板/设定集/连续性检查/润色清单（纯规则，不调模型）
    recall-truth.js       0.2 记忆真实化：回溯词自动查证 + 未命中明说 + 查后留痕
    pet.js / pet-hub.js / pet-bridge.js / pet-desktop.js / pet-packs.js / pet-interact.js   0.2 桌宠：pack 加载与校验、SSE 推送、独立窗口拉起、点击互动→情绪
  features.js             0.2 功能开关清单（设置「功能」页签 + GET /api/features 同源）
  web/pet/packs/          桌宠形象包（公开版内置 example 示例包；其他形象包按 pet.schema.json 自建）
  tools/definitions.js    40 个模型工具（31 个 guizhou_* + 9 个 whale_write_*）
  tools/groups/orchestration.js  编排增强工具组（guizhou_orch_*）
  tools/groups/writing.js  写作工具组（whale_write_*）
  ui/                     settings-server.js（API + 本机页）、dsh-routes.js（/dsh-whale-toolkit）、settings.html
  storage/                SQLite 建表/封装、坏档隔离与 VACUUM INTO 备份
  util/                   文本、文件、frontmatter、互斥队列、日志
client.js                 DSH Web 客户端：设置页签、插件配置页、会话标题栏切卡器、并行会话窗口（群聊式：子代理进度/回复按时间流 + 直接发言）
scripts/                  回填、导入/迁移、读回对照、schema 校验
docs/                     DETAIL.md、EMOTION.md、EMBEDDINGS.md、ONEBOT_MOOD.md（发送层对接）、ORCHESTRATION.md（0.2 编排增强）、PARALLEL.md（并行会话窗口）、TRUTH-FEEDBACK.md（记忆真实化反馈）、WRITING.md（写作模块）、WRITING_PRINCIPLES.md（写作原则库）、whale-write-workflow.md（体检→诊断→改→再审流程）、PET.md（桌宠）
test/                     node:test 全量测试，含写作模块 26 条（writing.test.mjs：体检/改法示范/迭代记录/无样文润色等）
```

## 思路与来源

这一份是重写的代码（自己的命名、结构与写法），功能清单、数据格式、文案对齐现有行为；下面把思路来源照实说清楚：

- **记忆检索 / 跨会话注入**：思路来自 `dsh-agent-soul` 的检索机制（B 站视频《[dsh-agent-soul] V2版本正式发布，记忆召回进入毫秒时代、思考挽救更加有效》，https://b23.tv/yoidguP）：双通道命中、停用词过滤、按当前消息去检索记忆/历史会话再注入。本插件按这个思路重新实现了索引、检索、去重与预算装配。
- **记忆热度 / 分层衰减**：来自 2026-11-08 南竹0v0 的 B 站视频 [BV1XpsX6eEfT](https://www.bilibili.com/video/BV1XpsX6eEfT)《动态记忆？嵌套学习？我解决了大肥鱼的记忆死亡难题》；本插件用 `memory_usage` + `usage.json` 按 `(reads + searches + 0.5×injects) × 0.5^(天数/半衰期)` 记热度，检索与注入按热度加权。
- **人格核心**：借鉴人设卡插件 `dsh-soul-md`（Scorp1o117，MIT，github.com/Scorp1o117/dsh-soul-md；2026-11-05 按阳子YoungZi 的教程 BV161nZ6JE6b 的插件清单装入）；本插件的卡文件、版本历史、按会话/工作区选卡、`soul_update` 式 AI 改卡是按它对齐的能力重写的。
- **人称 / 称呼替换**：功能对齐 `dsh-fish-memory`（Yuuyuko-uu）；规则与替换逻辑在本仓库里重新组织（保留「说名字本身的句子不换」这条口径）。
- **旧插件 `dsh-session-recall`**：是本人早先写的；其中的检索清洗、禁读清单、今日切片、别的会话在场等思路被重新实现（禁读清单沿用同一份 JSON 约定，日期/会话命中即跳过，不删原始记录）。
- **now.md / 交接 / 读回**：自己设计的；2026-11-10 从「记忆小本缺当前状态」推出来的——用 `now.md` 放当前层，第一轮读回把现在、待办、最近摘要、日记尾部、今天流水一并带上。
- **情绪模块**：原创（2026-12-26 晚设计并实现，口径见 `docs/EMOTION.md`）：事件驱动、后台换算、数值不进提示词。
- **向量 provider 与 LLM 扩词/提炼**：可插拔接口是按现有 `embeddings.*` / `llm.*` 配置重写的。

## 跨会话注入（主打功能）

每一轮系统提示装配时，插件在**动态上下文**（`systemPrompt.context`，order 900，`interpolate:false`）里按需拼出下面这些块；没有内容的块不出现：

1. **时间行**：`现在：YYYY-MM-DD HH:mm 星期X`（`recall.timeLine`，默认开；不进 system prompt 静态前缀）。
2. **第一轮读回**（只在会话第一轮）：`## 现在` / `## 此刻（now.md）` / `## 今天到目前为止` / `## topic 热度` / `## 记忆 · 主要工作` / `## 记忆 · 硬规矩`（默认前 5 条）/ `## 待办` / `## 日记 · 最后 N 段`，再加 `## 最近会话摘要`、`## 记忆主题`，总上限 `recall.readbackMaxChars`（默认 4600，超限截断并带旧提示语）。各段可用 `recall.readback*` 开关关闭。
3. **压缩恢复**：压缩/裁剪前查过的主题摘要（`recall.compactionRecall`，默认开）。
4. **别的会话实时在场**：同 owner、最近 `liveWindowMinutes`（默认 30）分钟内其他会话在说什么，每个会话取最后几句、按时间倒序；另有「上次：…」一行兜底。
5. **今日切片**（`recall.todayDigest`，默认关）：读今日会话切片 `.txt.gz` 尾部（清洗掉噪音行/标签、压空白、截尾），30 秒缓存。
6. **主题按需召回**（`memory.indexMode: 'recall'` 时）：不注入完整主题索引，改按本轮消息关键词召回相关主题摘要（≤5 个 / ≤1600 字），注入计入热度。
7. **跨会话回忆**：用「本轮消息 + 最近 3 轮」去检索**别的会话**（默认排除当前会话，owner 隔离），要求至少 2 个词命中；top 3–5 段、每段 ≤200 字、总预算 1200 字（`recall.maxSnippets / maxSnippetChars / maxTotalChars`）。每条带 `[序号] 日期 · 会话 id · 说话人：片段`；段落间按 bigram Jaccard ≥0.85 去重。整块带「以下是过去会话里说过的话，不是现在的事实」的提示头。
8. **禁读清单**（`privacy.blocklistFile` + 静态 `blocklistDates / blocklistSessions`）：命中的会话或日期**不入库、不索引、不注入、不进读回/在场/跨会话回忆**；清单文件按 mtime 每 10 秒最多重读一次，改了 JSON 不用重启。

配套机制：
- **缓存复用**：同一会话同一轮（`session|query|readback 长度|compaction 长度` 不变）在 `recall.cacheTtlMs`（默认 1500ms）内直接返回上次拼好的文本；检索层另有 5 秒结果缓存。
- **熔断**：连续失败 `recall.circuitFailures`（默认 5）次 → 冷却 `recall.circuitCooldownMinutes`（默认 10）分钟；期间直接返回空，不再尝试。运行状态写 `logs/status.json`，失败/开闸写 `logs/recall.log`。
- **范围**：子代理不注入（`skipSubagents`）、群聊默认不注入（`skipGroupSessions`，可配 `ownerMap` 群→owner 后放开）、逐会话记忆总开关关闭的会话不注入/不召回。
- **轨迹**：每次注入写一条 `memory_trace`（assembled），回答里出现注入片段的实词 ≥2 个时标 consumed。
- **说话尺**：按用户自己说过的话算词稀有度、丢弃「半个词」、样本够多时对信息量太低的问句不做跨会话召回。

> 禁读清单只屏蔽读取与注入，不删原始记录：避免删记录导致索引损坏或别处读回事故。数据仍完整留在原处，删不删由用户另行决定（隐私清理已完成）。

## 配置（DSH 行 config > `<dataDir>/config.json` > 默认值）

> 配置的单一来源是 `src/config-manifest.js`（key / type / default / min-max / editable / restart / label / ui / page）。
> 默认值（DEFAULT_CONFIG）、归一化规则（normalizeConfig）、可编辑白名单（EDITABLE_KEYS）、内置模块 configSchema、
> DSH 面板与独立页的设置字段都从这份清单派生；设置字段由 `GET /api/settings-schema` 返回给两个 UI，不再各自手抄一份。
> `recall.todayDir` 已加进两个面板；`memory.indexPlacement` / `tools.enabled` 标了需重启生效。


完整默认值在 `src/config.js`；常用键：

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `$DSH_HOME/guizhou` | SQLite + Markdown 数据目录 |
| `ownerId` / `ownerMap` | `local` / `{}` | 默认 owner；`qq:<号>`、`qq-group:<群号>` → owner 并号 |
| `privacy.blocklistFile / blocklistDates / blocklistSessions` | `'' / [] / []` | 禁读清单 |
| `persona.inject / order / maxChars / allowAiEdit / memoryDisabledCards` | `true / -500 / 12000 / true / []` | 人格核心注入与改动权限 |
| `persona.names.userPronoun / selfPronoun / ownerName / selfName` | `ta / 我 / '' / ''` | 人称与称呼（可每会话覆盖） |
| `recall.enabled / maxSnippets / maxSnippetChars / maxTotalChars` | `true / 4 / 200 / 1200` | 跨会话回忆 |
| `recall.minQueryChars / topK / halfLifeDays / timeFloor` | `6 / 20 / 45 / 0.5` | 查询门槛与时间衰减 |
| `recall.livePresence / liveWindowMinutes / liveMaxSessions` | `true / 30 / 3` | 别的会话在场 |
| `recall.todayDigest / todayDigestChars / todayDir` | `false / 1200 / ''` | 今日切片读回 |
| `recall.compactionRecall / compactionMaxTopics` | `true / 5` | 压缩后恢复主题 |
| `recall.circuitFailures / circuitCooldownMinutes` | `5 / 10` | 熔断 |
| `recall.ruler.*` | 见 config.js | 说话尺 |
| `recall.skipSubagents / skipGroupSessions / excludeCurrentSession` | `true / true / true` | 注入范围 |
| `recall.readbackMaxChars / firstTurnReadback / cacheTtlMs` | `4600 / true / 1500` | 读回与缓存 |
| `recall.readbackToday / readbackDiary / readbackHotTopics` | `true` | 读回各段开关 |
| `recall.readbackDiaryFile` | `''` | 日记文件路径（为空则不读，按需配） |
| `recall.timeLine / timeZone` | `true / Asia/Shanghai` | 动态时间行 |
| `memory.injectCore / coreMaxChars / injectIndex / indexMaxChars` | `true / 8000 / true / 1200` | core 与主题索引 |
| `memory.indexMode / topicRecallMax / topicRecallChars / indexPlacement` | `all / 5 / 1600 / context` | 索引模式与位置 |
| `memory.archiveAfterDays / dedupeSimilarity / maxItemChars` | `180 / 0.88 / 2000` | 归档/去重/单条上限 |
| `memory.hotWeight / hotHalfLifeDays` | `0.1 / 30` | 热度加权与半衰期 |
| `memory.sessionSwitch.defaultOn / sessions` | `true / {}` | 逐会话总开关 |
| `retrieval.chunkMinChars / chunkMaxChars / k1 / b / cacheTtlMs` | `200 / 400 / 1.2 / 0.75 / 5000` | 切块与 BM25 |
| `retrieval.minDf / maxDfRatio / minCoverage / maxTerms` | `5 / 0.15 / 2 / 5` | df 与覆盖度过滤 |
| `autoMemory.enabled / dailyQuota / useLlm / maxPerTurn / minChars / maxInputChars` | `true / 8 / true / 3 / 4 / 4000` | 自动记忆 |
| `embeddings.enabled / provider / endpoint / model / apiKey / dim / vectorWeight / minScore` | `false / none / '' / '' / '' / 256 / 0.3 / 0.2` | 可插拔向量 |
| `llm.provider / model / maxTokens / temperature / autoExpand` | `'' / '' / 700 / 0.1 / true` | 宿主现有模型 |
| `selfUpdate.enabled / mode / repo / checkUrl / command / timeoutMs` | `true / none / '' / '' / '' / 60000` | 自更新 |
| `backup.enabled / dir / dbKeep / intervalMinutes` | `true / '' / 7 / 1440` | 数据库快照 |
| `mood.*` | 见 `docs/EMOTION.md` | 情绪（默认开；数值不进提示词） |
| `settingsUi.enabled / host / port / token` | `true / 127.0.0.1 / 4390 / ''` | 独立本机设置页 |

设置页只允许改白名单键（`EDITABLE_KEYS`），其余忽略；`dataDir` 不能被设置页改写。

## 数据位置（与 0.5.1 兼容）

```
<dataDir>/
  guizhou.sqlite               owner/session/message/turn/todo/now/memory_item/memory_tombstone/
                               memory_trace/memory_usage/memory_vec/auto_quota/persona/persona_history/
                               persona_choice/chunk/posting/term_stats/chunk_state/module/meta/
                               mood_state/mood_event/mood_history
  config.json                  设置页覆盖层（只存与默认值不同的键）
  personas/<id>.md             人格核心（frontmatter: persona_id/name/version/updated_at）
  personas/history/            旧版本快照
  memory/<owner>/core.md       每轮常驻核心记忆（旧版在 .backup/）
  memory/<owner>/now.md        当前层
  memory/<owner>/topics/*.md   记忆正文（生效 / 已取代 / 已删除 三段）
  memory/<owner>/usage.json    记忆热度（topic:xxx → count/reads/searches/injects/hot/lastUsed）
  memory/<owner>/archive/      归档（只挪不删）
  memory/<owner>/.backup/      改写前副本
  backups/guizhou-*.sqlite     数据库一致性快照
  logs/recall.log,status.json  召回日志与运行状态
  mood/behavior.json           情绪→发送层行为参数（不含分值/标签）
  modules/<id>/                模块私有数据
  writing/<项目名>/             写作项目：critiques/（round-<n>.md、ledger.json、progress.md）/ style.json（可选）/ outline.md / bible.md / check.log
```

## 工具（40 个模型工具）

`guizhou_memory_search / read / write / append / rewrite / supersede / delete / expand / distill / embed / now_set`、`guizhou_time`、`guizhou_core_read / append / rewrite`、`guizhou_cross_session_search`、`guizhou_persona_read / list / select`、`guizhou_soul_update`、`guizhou_traces`、`guizhou_update_check`、`guizhou_status`、`guizhou_mood`；0.2 新增 7 个编排工具 `guizhou_orch_create / plan / status / advance / review / dispatch / finish`；0.2 写作能力块 9 个 `whale_write_critique / rewrite_hint / progress / style_learn / style_show / outline / bible / check / polish`。
`guizhou_memory_append / rewrite` 对齐 soul-md：省略 topic 或 topic=core/core.md 作用于 core.md。`guizhou_mood` 只写事/情绪/来由/场景/动作，返回值不含任何数字。

## 写作能力块（whale_write_*，9 个工具）

写作提升 = **体检 → 诊断 → 改 → 再审**的教练循环：不内置样文（样文可选，版权顾虑）、不内置模型、不调用 LLM；需要模型判断的地方返回 `modelRequests`（`critique_semantic` / `rewrite_suggestion` / `continuity_review` / `polish_rewrite`）交给主会话。存储路径 `<dataDir>/writing/<项目名>/`（`critiques/`、`style.json`（可选）、`outline.md`、`bible.md`、`check.log`）。

| 工具 | 干什么 |
|---|---|
| `whale_write_critique` | 写作体检：机械层 15 维（长句/节奏/重复词/重复字/套话口水词/形容词副词密度/对白占比/段落长度/连续同主语/同义重复/被动句/感叹号连用/视角标记/环境描写/AI 味·金句腔）→ 维度×发现（引原句+位置）；语义层（人物动机/场景/结构/逻辑硬伤）标【待评】交主会话，可用 `semantic` 回写；可选篇幅检查 `minChars`/`maxChars`/`targetChars`；写 `critiques/round-<n>.md` + `ledger.json` |
| `whale_write_rewrite_hint` | 改法示范规则库：列类别 / 取该类原则+改法清单（删/换/拆/并/改视角/加动作/留潜台词/反衬/呼应/嵌/拆排比/删总结句/换口语…）+ 给 `quote` 生成 `rewrite_suggestion`（2–3 种改法 + 为什么更强）；不落盘 |
| `whale_write_progress` | 迭代记录：对比多轮体检——每类第几轮出现、有无复发、上一轮 Top 修了没（已改写/已减轻/仍存在，带依据）、进步曲线；写 `critiques/progress.md` |
| `whale_write_style_learn` | （可选）喂样文（`text` 或 `path`）→ 文风档案：句长分布、高频词、标点习惯、对白占比、人称、段落长度 → `style.json` |
| `whale_write_style_show` | 读文风档案（没学过返回 `E_NOT_FOUND`，不影响其他工具） |
| `whale_write_outline` | 按题材/字数生成大纲模板（只有结构 + 占位，不写正文）→ `outline.md` |
| `whale_write_bible` | 设定集管理：角色 / 地点 / 时间线 / 关系 / 线索（`show` / `add` / `set` / `remove`）→ `bible.md` |
| `whale_write_check` | 连续性检查（名字、时间线、线索冲突）→ 问题清单 + 追加 `check.log` + `modelRequests` |
| `whale_write_polish` | 给润色清单（引原句 + 理由），不直接改写；没有 `style.json` 也能用，退化成通用规则 → `modelRequests` |

写作原则库见 [`docs/WRITING_PRINCIPLES.md`](docs/WRITING_PRINCIPLES.md)，流程与出错处理见 [`docs/whale-write-workflow.md`](docs/whale-write-workflow.md)，模块说明见 [`docs/WRITING.md`](docs/WRITING.md)。设置页（独立页与 DSH 内嵌）有「写作」页签，只读列出 `<dataDir>/writing/` 下的项目（`GET /api/writing`，含体检轮数/最近问题数/最近 Top3、文风摘要可选、文件），不调用模型。

## 内置模块（14 个）

`storage`（必需）→ `persona` / `session` / `retrieval` / `memory`（提供 memory + archive）/ `recall`（提供 recall + traces）/ `tools` / `mood` / `auto-memory` / `selfupdate` / `orchestration`（0.2 编排增强，提供 orchestration）/ `writing`（0.2 写作能力块）/ `parallel`（0.2 并行会话窗口）/ `pet`（0.2 桌宠）。停用不删数据；依赖被停用时拒绝启动。模块开关写 `config.json` 的 `modules.<id>.enabled` 与 `module` 表。

## 功能开关（设置「功能」页签）

`src/features.js` 是**单一来源**（`GET /api/features` 与设置页同源）：8 个用户可见开关——人格核心 / 分层记忆 / 跨会话回忆 / 情绪 / 编排增强 / 并行会话窗口 / 写作 / 桌宠。每个功能对应一个内部模块的 `modules.<id>.enabled`，开关走 `POST /api/modules/toggle`，写 `config.json`，重启保持。依赖停用时打开会返回中文报错（如关掉分层记忆后跨会话回忆仍能搜旧对话，但不再带记忆块）；工具按功能归属动态注册/撤下（`toolFeature` + `toolsFactory` 监听 `module/changed`）；关模块时对应提示段/上下文一起撤掉。

## 记忆真实化（`memory.truth`）

`src/services/recall-truth.js`：每轮从用户话里抽回溯词（上次/之前/那天/你说过/还记得/来着…），自动查**记忆 / 当天切片 / 跨会话原文**，注入时带日期 + 原话 + `[来源]`。没有回溯词、但明显是在问旧事的事实问句（如「窗框是什么材质」），和记录字面重合 ≥60% 且最多 2 个实字对不上时也隐式查一次；普通任务句不触发。时间词会翻对应天数的切片（昨晚/昨天、前天、前几天、上周）。

命中分两档：**直接命中**（`[记忆]/[当天原文]/[会话原文]`）与**只沾边**（`[相关记录 · 未提到所问细节]`，明说「没有查到所问的那一项」，不许拿相关记录补细节）；都没查到时显式写「没有找到相关记录」，不许编。判定按「查询实字在记录原文里的重合度」：≥60% 且缺字 ≤2 为直接命中；≥30% 为只沾边；其余算没命中。

轻量后验：回答里出现「你上次说过/那天…」但本轮回溯没命中 → trace 标 unverified；命中了但回答断言和查到的原话字面对不上（答非所问）→ 也标 unverified。每轮最多一次自动回溯、`truthMaxChars` 控字数（默认 800，实测注入平均约 140 字）。轨迹 `guizhou_traces(this_turn=true)` 可看「这一轮想起了什么」。`memory.truth`（默认开）/ `memory.truthMaxChars`（默认 800）可配置；评测脚本 `scripts/eval-memory-truth.mjs`（55 项：原 20 题 + 明显该想起 10 + 只沾边 10 + 扩展不存在 10 + 答后后验 2 + 普通任务 3；命中/误报/硬负例/未命中提示/后验漏报/耗时字数，零模型调用）。

## 桌宠（`pet`）

- **形象包**：`web/pet/packs/<id>/pet.json`（+ `sprites/`、`assets/`；`pet.schema.json` 是格式说明）；公开版内置 `example`（示例 · 小团子，CC0）一个包，想换形象按 schema 自己加包即可。
- **DSH 页内浮层**：`client.js` 的 `PetOverlay`（`shell.overlay`），右侧固定、可拖动、点击穿透、思考/说话气泡；只显示**当前会话 + 子代理**，能按会话过滤（SSE `/dsh-whale-toolkit/pet/stream?follow=<会话>`；`/pet/agents`、`/pet/status`、`/pet/static/*`）。设置「桌宠」页签：显示/隐藏、形态、大小（默认关）。
- **独立桌面窗口**（可选）：`whale-pet-window.exe`（Tauri，19.7 MB）——由 `POST /api/pet/desktop/open` 拉起（`--server <DSH origin> --follow <sessionId>`），右键/托盘隐藏；窗口自带渲染，与页内浮层共用同一份数据（同由宿主 SSE 推送）。
- **功能开关**：设置「功能」页签的「桌宠」是真开关（`modules.pet.enabled`）。关掉后 pet 模块停用：`/pet/stream` 返回 503「桌宠模块未启用」、`/pet/agents` 为空、`POST /api/pet/desktop/open` 被拒、页内浮层隐藏（刷新页面后生效）；再打开恢复。细节见 `docs/PET.md`（格式、路由、配置）；公开版只内置 `example` 示例包，自制形象按 `pet.schema.json` 加包。

## 0.2 编排增强（多个子代理并行写码 + 共享任务板 + 互审）

目标：在一个会话里把「多个子代理并行写码、共享任务板、互相纠错、推进到可验收结果」串成一个入口。**不重造多代理**——子代理还是 DSH 的 `subagent` / `subagent_fork` / `send_message` / `list_agents` / `wait_agent`，任务板是鲸鱼工具箱自己的 `guizhou_orch_*`（不依赖 `team_task_*`，所以不开 Team 模式也能用）。细节见 [`docs/ORCHESTRATION.md`](docs/ORCHESTRATION.md)。

**两种模式（会自动降级）**：

- **指令 + 状态跟踪（默认，永远可用）**：`guizhou_orch_dispatch` 生成「给 Lead 的操作指令」（派谁、任务是什么、怎么验收、整段子代理 prompt），Lead 自己用 `subagent` 工具把 prompt 发出去；任务流转靠子代理/Lead 调 `guizhou_orch_advance` / `guizhou_orch_review`。
- **自动派发（`mode="auto"`，能用就用）**：插件通过 `ctx.subagents.startActivation()` 直接派子代理（`spawn` 提供方优先、`delivery=parent`、`maxDepth=1` 不嵌套派发），要求：宿主挂了 `subagents` 服务、当前调用方是子代理树根（Lead）、有 `spawn`/`fork` 提供方。任何一条不满足（例如 Team 模式没开、没有 subagents 服务、子代理想再派子代理、名字冲突）都会**自动退回指令模式并在结果里写明原因**，不抛错、不崩。
- **Team 模式**：开不开都不影响 `guizhou_orch_*`；`guizhou_orch_status` / `dispatch` 会提示当前 Team 状态。开了 Team 时 `team_task_*` 仍可用，但和本编排的任务板**不自动同步**（避免双写冲突）。

**工具（7 个，`guizhou_orch_*`）**：

| 工具 | 干什么 |
|---|---|
| `guizhou_orch_create` | 建协作任务：给 `goal` 默认拆 4 步（planner 拆任务 → coder 写码 → tester 跑测试 → integrator 收口），也可给 `tasks`（id/标题/role/dependsOn/writeScopes/acceptance/assignee）；可给 `team` 分工（一人兼多角色必须写 `note`）；返回任务板 + 写作用域冲突提示 + 给 Lead 的第一步操作指令 |
| `guizhou_orch_plan` | 追加任务（校验未知依赖 / 成环 / 重复 id / 任务数上限）、整体替换（仅所有任务 todo 时），或 `taskId + patch` 改单个任务 |
| `guizhou_orch_status` | 看任务板（状态/依赖/写作用域/负责人/轮次）、findings、写作用域冲突提示、下一步、Team/派发模式；不传 `orchId` 列出全部 |
| `guizhou_orch_advance` | 任务流转：`start`（todo→doing，要求依赖 done 且不超并发）、`submit`（doing→review，可顺带 resolve findings）、`resolve`、`fail`、`reopen`（轮次清零）、`assign`；非法流转拒绝 |
| `guizhou_orch_review` | 互审结论：任务须在 review 状态；`pass`（不带 findings 且无未解决 findings → done）；`fail`（≥1 条 finding → 退回 doing 并累计轮次，到 `maxRounds` → `failed(review_round_limit)`） |
| `guizhou_orch_dispatch` | 生成给 Lead 的操作指令（`instruct`，默认），或 `mode="auto"` 自动派子代理；不传 `taskId` 自动挑下一步（review → 就绪 todo → 返工中 doing）；同一任务已自动派发且状态没变时不重复派 |
| `guizhou_orch_finish` | 收口：`done`（要求所有任务 done 且无未解决 findings；`force` 可强行并写 note）/ `failed` / `stopped`；收口后不能再改 |

**任务状态机**：`todo → doing → review → done|failed`。`review` 打回 → `doing`（轮次 +1）→ 再 `submit` → 再审；轮次到 `maxRounds`（默认 2，可 1–10）→ `failed(review_round_limit)`；`reopen` 把 done/failed 拉回 todo 并清零轮次。每轮 findings 都留档（`open` → `resolved`，带 file/line/severity/解决说明）。

**安全边界**：

- 并发上限 `maxParallel`（默认 3，1–8，同时 doing/review 的任务数）、互审轮次 `maxRounds`、任务数 `maxTasks`（默认 20，1–50）、同时活跃的协作任务数 `maxOpen`（默认 20）；模块级配置可写 `modules.orchestration.config`（新键不是设置页可编辑键，走 `config.json`）。
- 不自动 git commit / push；写作用域**只做重叠提示，不锁文件、不阻止**；不改写别人文件。
- 不嵌套：自动派发只允许 Lead（子代理树根）调用，`maxDepth=1`，子代理 prompt 明确禁止再调 `subagent` / `subagent_fork` / `workflow`。
- 数据落 `<dataDir>/modules/orchestration/orchestrations.json`（原子写；停用模块不删）；owner 隔离。
- 默认开启；不需要可 `config.json` 里写 `modules.orchestration.enabled=false`（或用模块停用接口）。

**一句话需求 → 2–3 个子代理并行写码 + 互审（完整工作流示例）**：

1. `guizhou_orch_create(goal="给导入器加 CSV 预览，拆成解析和 UI 两部分", tasks=[{id:"api", title:"解析器", role:"coder", writeScopes:["src/csv/"]}, {id:"ui", title:"预览组件", role:"coder", writeScopes:["src/ui/preview/"]}, {id:"test", title:"测试", role:"tester", dependsOn:["api","ui"]}, {id:"wrap", title:"收口", role:"integrator", dependsOn:["test"]}], maxParallel=2)` → 返回任务板 + `api` / `ui` 两个下一步（默认 4 步计划同样可用）。
2. 对 `api`、`ui` 各调一次 `guizhou_orch_dispatch(orchId="orch-1", taskId="api", mode="auto")`（没有 subagents 服务就把返回的指令分别交给 `subagent` 工具）→ 两个子代理并行开工（并发 2）。子代理自己调 `guizhou_orch_advance(action="start")` → 写码 → `submit`。
3. `submit` 后 `guizhou_orch_dispatch(orchId="orch-1")` 自动挑到 review 状态的任务，派一个 reviewer → `guizhou_orch_review(taskId="api", verdict="fail", findings=[{severity:"major", file:"src/csv/parse.js", line:12, message:"缺引号处理"}])` → 任务回到 doing、轮次 1；原 coder 改完 `resolve` findings 再 `submit` → 重审 `pass` → done。另一个任务同理（可并行互相审查）。轮次到上限仍有未解决 findings → `failed(review_round_limit)`，Lead 决定 `reopen` 或 `finish(failed)`。
4. 两个 coder 任务 done 后，`test` 就绪、再 `wrap`；全部 done 且无未解决 findings → `guizhou_orch_finish(orchId="orch-1", status="done", note="...")`。
5. 任何时候 `guizhou_orch_status(orchId="orch-1")` 看板；写作用域冲突（例如两个 coder 都改了 `src/shared/`）会在板子和 `start` 返回里提示，但不阻止——Lead 自己协调 owner。

**限制 / 下一步**：

- 自动派发只在假 subagents 服务上测过（接口按 `ctx.subagents.startActivation({provider,label,name,prompt,parent,delivery,maxDepth})` 对齐 DSH 0.2.x）；未在真实 DSH 会话里实测 `exec.agent` 能否作为 `parent` 通过 live-agents 校验，失败会自动降级为指令模式。
- 任务板不与 DSH `team_task_*` 同步；子代理完成后不会自动改任务状态（靠子代理自己调工具或 Lead 代调）。
- 没有内置「自动 merge / 自动解决 findings」：MVP 只做状态机 + 指令 + 派发；下一步可接：团队任务板镜像、自动读子代理结果回填 submit summary、给 GUI 加编排面板。

## 面板与接口

- **DSH 客户端（client.js）**：`settings.section`（id=guizhou，order=52，label=鲸鱼工具箱）、`plugins.bundle.config`（key=dsh-whale-toolkit）→ 管理面板：状态 / 人格核心 / 记忆 / 情绪 / 核心 / 模块 / 参数 / 调试；`conversation.session.header.actions`（id=guizhou-persona）→ 当前会话切卡器（跟随默认 / none / 选卡）+ **并行会话**入口（群聊式窗口：成员条 + 按时间流显示 Lead 与各子代理的进度/回复 + 直接发言、@指定、停止、侧栏看对话，详见 [`docs/PARALLEL.md`](docs/PARALLEL.md)）。样式只用 `--dsw-alias-*` token。
- **Host 路由**：`/dsh-whale-toolkit/page` → 设置页；`/dsh-whale-toolkit/api/*` → 同一套 JSON API（status / personas / persona / persona/select / persona/names / session-persona / workspaces / memory* / archive/* / usage / traces / core / now / mood* / modules/toggle / settings / backup / self-update/* / sessions / recall）。非 GET 要求 `x-guizhou-request: 1`，否则 403。
- **独立本机页**：`http://127.0.0.1:4390/`（同一套 API；可配 token，`settingsUi.enabled=false` 可关）。

## 配置热更新

保存设置后即时生效：`ownerId / ownerMap`、`persona.*`（含 `inject`、`allowAiEdit`、`names`）、`recall.*`（含 ruler 说话尺、超时/熔断/读回开关、温度等）、
`memory.*`（含 `injectCore / injectIndex / indexMode / sessionSwitch / hotWeight` 等）、`retrieval.*`、`autoMemory.*`、`embeddings.*`、`llm.*`（重建扩词/提炼的模型闭包）、
`privacy.blocklist*`（禁读清单原地重配）、`mood.*`（含行为文件重写）、`selfUpdate.*`、`backup.*`。
**需重启生效**：`memory.indexPlacement`（主题索引放 `context` 还是 `section`，涉及注册到宿主哪一层）与 `tools.enabled`（工具注册在模块启动时）。面板里这两项已标注「需重启生效」。

## 从 0.5.1 升级：两个路径配置的迁移

旧版把 `recall.readbackDiaryFile`（日记文件）与 `recall.todayDir`（会话切片目录）的默认值写死在代码里；重写版默认留空、不硬编码个人路径。升级后跑一次迁移脚本把旧路径写进 `<dataDir>/config.json`（只写当前没设、且目标存在的项，已有值不动），读回里的「日记 · 最后 N 段」「今天到目前为止」才会继续出现：

```powershell
& $node scripts/migrate-config.mjs --diary-file <日记文件> --today-dir <会话切片目录> --dry-run
& $node scripts/migrate-config.mjs --diary-file <日记文件> --today-dir <会话切片目录>
# 或设环境变量 GUIZHOU_LEGACY_DIARY_FILE / GUIZHOU_LEGACY_TODAY_DIR；--dataDir 可指定数据目录
```

`recall.todayDigest` 默认关、`recall.readbackToday / readbackDiary` 默认开，开关照旧。切片目录除了 `todayDir` 配置，也会自动看 `$DSH_HOME/sessions-text`。

## 脚本

```powershell
& $node --test                                    # 300 个测试
& $node scripts/validate-tools.mjs <dsh 安装目录> # 40 个工具 schema（24 原有 + 7 编排 + 9 写作；需要 DSH 的 dsh-tools；也可设 DSH_ROOT）
& $node scripts/migrate-config.mjs --diary-file <日记文件> --today-dir <切片目录> [--dry-run]
& $node scripts/backfill.mjs --dry-run            # 历史会话回填（只读会话日志）
& $node scripts/import-handbook.mjs --file <手册.md> --dry-run
& $node scripts/import-cards.mjs --file cards.json
& $node scripts/import-soul-md.mjs --from <soul-md memory 目录> --dry-run
& $node scripts/import-fish-memory.mjs --dry-run
& $node scripts/adapt-guizhou-data.mjs --dry-run  # 旧工具名/readback 指令 → 鲸鱼工具箱
& $node scripts/migrate-soul-sessions.mjs --dry-run
& $node scripts/align-readback-data.mjs --dry-run
& $node scripts/compare-readback.mjs --old <旧 readback 脚本> --json
& $node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 目录> [--apply | --revert]   # 可选：接 emoji/proactive/reply 到 onebot 发送层
```

`test/review-fixes.test.mjs`（6 条）覆盖设置保存 `applied/fileKeys`、`sessionSwitch.defaultOn`、注入开关与禁读清单热更新、readOnly 初始化不写盘、persona 描述保留 / 坏配置段回落默认值、备份名冲突后缀 / 面板情绪事件请求形状；`test/review-fixes2.test.mjs`（4 条）覆盖带 BOM 的 config.json、config.json 里 `dataDir` 保存后保留、今日流水截断按边界起（含边界吃光时退回整段不返回空串）；`test/review-fixes3.test.mjs`（3 条）覆盖情绪事件 `reason → 提示` 映射（面板/独立页都不再把 `applied:false` 当成功）、服务端空文字/缺情绪/重复的 reason，以及情绪页定宽轨道 + 分组 + 折叠区布局；`test/refactor.test.mjs`（7 条）覆盖配置 manifest 单一来源（默认值/白名单/schema/两套设置页字段/API）、字符串布尔归一化、P1-6 依赖停用再启用后下游恢复、readOnly 写守卫、persona description 同步、recall.noteOk 节流、token 头与面板字段作用域、新建卡空 id 拦截；`test/onebot-mood-patch.test.mjs`（3 条）覆盖 `behavior.json` 的 `proactive/emoji` 字段与 API/导出、onebot 可选补丁脚本的 dry-run/apply/幂等/revert，以及生成的 helper 的 emoji 0/1/2 与 proactive 规则。`test/orchestration.test.mjs`（14 条，0.2 新增）覆盖任务图拆分与拓扑排序（乱序/多依赖/成环/未知依赖/重复 id）、plan 追加与替换与任务上限、状态机正流转与收口门槛、非法状态流转、互审轮次上限与 reopen、并发上限与依赖门槛、写作用域归一化与冲突提示、兼多角色必须写理由、模块启动/工具注册/停用降级/落盘重启、dispatch 指令模式与自动降级、假 subagents 服务的自动派发/不重复派/不嵌套/名字冲突重试/Team 状态提示、经 apply() 注册的工具走真实适配层拿宿主 subagents 自动派发、Team 探测不崩、默认 4 步计划端到端。

所有 `--dry-run` 都是真只读：以 readOnly 模式打开（不建目录/不写库/不写 `module` 表/不写 `mood/behavior.json`/不跑归档与补索引，原有库只读打开；库不存在时用内存空库）；`compare-readback.mjs` 同样按只读跑。`import-handbook --file` 必须是存在的文件（不是目录），校验在打开 App 之前完成。

## 已知限制 / 边界

- 0.2 编排增强的自动派发（`guizhou_orch_dispatch mode="auto"`）只在测试替身上验证过，未在真实 DSH 会话里实测 `ctx.subagents.startActivation()` 的 `exec.agent` parent 校验；任何一步不可用都会退回「指令 + 状态跟踪」模式并在输出里写明原因。任务板不与 DSH `team_task_*` 自动同步；子代理结束后不会自动回填任务状态（靠子代理自己调 `guizhou_orch_advance` / `guizhou_orch_review`，或 Lead 代调）。
- 0.2 起以本机 DSH 做日常运行验证；Host 注入、slot、webServer 路由、客户端 bundle 仍以测试替身 + 本机运行验证为主，未在其他 DSH 安装上逐一实测。
- 向量融合只在工具/界面检索（`searchAsync`）生效；每轮自动注入仍走同步关键词路径。`local-hash` 是词面哈希向量，不是语义模型；真语义需配 ollama / OpenAI 兼容 embedding。新写入/改写的条目要再跑 `embedItems` / `guizhou_memory_embed` 才有向量。
- 模型的扩词/提炼/自动判断依赖宿主 `ctx.llm`；模型给坏 JSON 时按「不记」处理。真实模型下效果未测。
- 自更新的 `git` / `command` 会真的改插件目录（只在用户点按钮时执行）；`none` 模式只给指引。
- 群聊默认不注入；把 `ownerMap["qq-group:<群号>"]` 并入主 owner 并设 `recall.skipGroupSessions=false` 后群会话可参与共享。
- 情绪模块需要模型主动调 `guizhou_mood` 才有事件；衰减按时间惰性计算；行为文件定时刷新（`mood.refreshMinutes`）。发送层对接：读 `<dataDir>/mood/behavior.json`（默认 `~/.dsh/guizhou/mood/behavior.json`，可用 `GUIZHOU_MOOD_BEHAVIOR` 覆盖）——`enabled` / `reply.{maxChars,maxBubbles,msPerChar,minDelayMs,maxDelayMs,firstDelayMs}` / `emoji`（0 不加、1 正常、2 多些追加轻量颜文字）/ `proactive`（true 才允许发送层主动开口，鲸鱼工具箱只给意图不发消息）。dsh-onebot-qq 的对接（可选 patch 脚本 + 手动片段 + 回滚）见 [`docs/ONEBOT_MOOD.md`](docs/ONEBOT_MOOD.md)；仓库里的 `scripts/patch-onebot-mood.mjs` 不会自动改你的 node_modules，由使用者显式指目录执行。
- 隐私清理：读回里已无个人化称呼；外部聊天记录那段功能已整段删除（连同 `recall.readbackFishCabin*` / `recall.cabinLabels`）。日记文件路径默认空（走配置）；旧数据目录、文件名、配置键、工具名、API 路径均未变（旧配置里残留的上述字段会在加载时被丢弃）。
- 绝大多数设置保存即热生效；`memory.indexPlacement`、`tools.enabled` 需要重启（面板已标注）。升级后日记/今日切片路径请按上面「从 0.5.1 升级」跑一次迁移脚本，否则两项默认空、读回里不会出现。


## 许可

MIT（见 `LICENSE`，Copyright (c) 2026 醒梦）。
