# 写作模块（鲸鱼工具箱 0.2 · 真正的写作提升）

> 发布版 0.2 底座接线：`createToolDefinitions` 把写作工具组接在 31 个原有工具之后（总 40 个）；设置页「写作」页签读 `GET /api/writing`。
> 对应工具 `whale_write_*`（9 个）、服务 `src/services/writing.js`、工具组 `src/tools/groups/writing.js`、原则库 [`WRITING_PRINCIPLES.md`](WRITING_PRINCIPLES.md)。
> 主会话的完整流程（体检 → 诊断 → 改 → 再审）见 [`whale-write-workflow.md`](whale-write-workflow.md)。

## 1. 定位

写作模块从「参照样文仿写」改成「**写作提升的教练循环**」：

- **不内置任何样文**（版权顾虑）：`whale_write_style_learn` 从「必需」降为**可选**，样文由用户自己提供；不提供样文也能完整使用体检、改法示范、迭代记录。
- **不内置模型、不调用 LLM**（没有网络请求、没有子进程）：机械层规则、改法规则库、迭代对比都可复现。
- 需要模型判断的地方返回结构化 `modelRequests` 交主会话：
  - `whale_write_critique` → 机械层报告 + `kind: "critique_semantic"`（语义层【待评】）
  - `whale_write_rewrite_hint` → 规则库 +（给了 `quote` 时）`kind: "rewrite_suggestion"`（2–3 种改法 + 为什么更强）
  - `whale_write_check` → `kind: "continuity_review"`
  - `whale_write_polish` → `kind: "polish_rewrite"`
- 不写正文：`outline` 只给带占位的章纲；`critique` 只给问题清单与改法方向；`rewrite_hint` 只给改法规则库，不改原文；`progress` 只做多轮对比。
- 原则库 `docs/WRITING_PRINCIPLES.md` 是我们自己写的话，不引用任何作品原文，供主会话当指南读。

## 2. 工具表（9 个）

| 工具 | 干什么 | 主要参数 | 落盘 |
|---|---|---|---|
| `whale_write_critique` | 写作体检（教练循环第一步）：机械层 15 维（长句 / 句长节奏 / 重复词 / 重复字 / 套话口水词 / 形容词副词密度 / 对白占比 / 段落长度 / 连续同主语 / 同义重复 / 被动句 / 感叹号连用 / 视角标记 / 环境描写 / AI 味·金句腔）→ 维度×发现（引原句+位置）；语义层四项标【待评】，可用 `semantic` 回写 | `project`；`text` 或 `path` 二选一（`filePath` 同义）；可选 `top`（1–10，默认 3）、`label`、`ignoreWords`、`minChars`/`maxChars`/`targetChars`、`semantic` | `critiques/round-<n>.md`、`critiques/ledger.json` |
| `whale_write_rewrite_hint` | 改法示范规则库：不给 `category` 列出全部类别；给类别返回原则 + 改法清单（删/换/拆/并/改视角/加动作/留潜台词/反衬/呼应…）+ 自查清单；给 `quote` 再生成 `rewrite_suggestion` 请求 | `category`（key 或中文名，可省，含 `environment` / 环境、`ai_flavor` / 金句 / AI 味）；`quote`（可省） | 不落盘 |
| `whale_write_progress` | 对比多轮体检：每类问题第几轮出现、有无复发、上一轮 Top 修了没、问题密度进步曲线 | `project` | `critiques/progress.md`（读 `ledger.json`） |
| `whale_write_style_learn` | （可选）喂样文 → 文风档案：句长分布 / 高频词 / 标点 / 对白占比 / 人称 / 段落长度 | `project`；`text` 或 `path` | `style.json` |
| `whale_write_style_show` | 读文风档案；没有返回 `E_NOT_FOUND`（不影响其他写作工具） | `project` | 读 `style.json` |
| `whale_write_outline` | 按题材/字数生成大纲模板（只有结构 + 占位，不写正文） | `project`；`genre`、`wordCount`、`chapterWords`、`title` | `outline.md` |
| `whale_write_bible` | 设定集管理：角色 / 地点 / 时间线 / 关系 / 线索 | `project`、`action`、`section`、`name`、`fields` / `content` | `bible.md` |
| `whale_write_check` | 连续性检查（名字 / 时间线 / 线索 / 关系冲突） | `project`；`text` 或 `path`；可选 `names` | `check.log`（追加） |
| `whale_write_polish` | 润色清单：有 `style.json` 按档案比较；**没有也能用**，退化成通用规则 | `project`；`text` 或 `path`；可选 `limit` | 读 `style.json`（可无），不落新文件 |

统一返回信封：`{ ok: true, ... }` 或 `{ ok: false, code, message, hint? }`；稳定错误码：`E_INVALID_ARG` / `E_NOT_FOUND` / `E_EXISTS` / `E_NO_DATA_DIR` / `E_ERROR`。

- 所有带文本输入的工具（style_learn / check / polish / critique）：`text`（正文）或 `path`（文件路径）二选一；`filePath` 与 `path` 同义，两边都接受，报错文案统一写「需要提供 text（正文）或 path（文件路径）之一（filePath 与 path 同义）」。
- 服务层（`createWritingService`）同样接受 `path` 与 `filePath`：`svc.critique({ project, path })`、`svc.polish({ project, path })` 可直接读文件。

## 3. 存储路径

```
<dataDir>/writing/<项目名>/
  critiques/
    round-1.md        第 1 轮体检报告（维度总览 / 机械层发现引原句+位置 / 语义层【待评】/ 上一轮 Top 复核 / Top N / ledger 表）
    round-2.md        第 2 轮，依次递增
    ledger.json       体检台账：每轮 counts / top / resolvedFromPrevious / pending
    progress.md       whale_write_progress 生成的多轮对比与进步曲线
  style.json          （可选）文风档案
  outline.md          大纲模板（仅结构 + 占位）
  bible.md            设定集
  check.log           连续性检查日志（追加）
```

- `<dataDir>` 取 `appConfig.dataDir`（取不到时用模块上下文的 `dataRoot`）；项目名经 `safeName` 清洗，防目录穿越；写入一律 `atomicWrite`。
- 每调用一次 `critique` 自动进入下一轮（`round = 已有轮数 + 1`），不覆盖旧报告。

## 4. 算法要点

### 4.1 写作体检（`critiqueText` / `whale_write_critique`）

纯规则、不调模型。句子用 `splitSentences`（按 `。！？!?…` 断句），段落按换行切；每个发现都有 `category` / `severity` / `message` / `advice` / `quote`（原句，截 160 字）/ `position`（第几句、第几段、字符偏移）。

| 维度（key） | 规则 |
|---|---|
| `long_sentence` 长句 | 句长（去空白字符数）> 45 字 → warn |
| `sentence_rhythm` 句长节奏 | 连续 ≥4 句 > 38 字 → warn；连续 ≥4 句 ≤ 8 字 → info；≥8 句且句长变异系数 < 0.22 → info |
| `repeat_word` 重复词 | **局部扎堆口径**：2–4 字切片，去掉首/尾是功能词（的/了/一/个/那/我…）的切片，再让「被更长且计数不少于它的切片包住」的短切片不再单报；只有**同一段内或连续 5 句滑窗内 ≥3 次**才报（局部 3–4 次 info，≥5 次 warn），**全文频次只做 metric**（`globalTop`）。人名/称谓自动识别跳过（说话动词/引号相邻的名字 + 亲属称谓；通用角色词如 司机/姑娘 不算专名），`ignoreWords` 白名单照旧；口头禅/连接词（然后/接着/也没/都没/一个…）单独走「局部扎堆」通道（`fillerClusters`），不进内容词 `items` |
| `repeat_char` 重复字 | 虚词/常用字叠写（的的、了了、是是…）→ warn |
| `cliche` 套话/口水词 | 内置词表：口水词（忽然、非常、缓缓、然后…）info；套话/现成句式（不由自主、嘴角微微上扬…）warn。**防子串误伤**：`十分` 后接 钟/之/里/左右 或前面是数词（四十分钟/二十分钟/十分之一）不报；`于是` 在「由于是/因于是」里、`真的` 在「认真的/天真的」里、`瞬间` 在「一瞬间」里、`轻声道` 在「轻声道歉」里都不算命中 |
| `modifier_density` 形容词/副词密度 | （副词命中数 + 「地」字数）/ 千字 ≥ 15 → warn；metrics 另给「的」计数与副词榜 |
| `dialogue_ratio` 对白占比 | 引号内字数 / 总字数；≥200 字且 <3% → info；>72% → info |
| `long_paragraph` 段落长度 | 单段 > 160 字 → warn（带段号/字符位置） |
| `same_subject_run` 连续同主语 | 句首主语（代词或前 2 字，排除连词/时间开头）连续 ≥3 句相同 → warn |
| `synonym_repeat` 同义重复 | 同一段内出现同义词组中 ≥2 个不同词（突然/忽然/猛地、高兴/开心/快乐…）→ info |
| `passive` 被动句 | 「被」字句 ≥2 处（排除被子/被告/被动）→ info（最多列 3 句） |
| `exclamation_run` 感叹号连用 | `！！`/`!!` 连续 ≥2 个 → warn |
| `pov_mixed` 视角标记 | 去掉引号内对白后，第一/第三人称都 ≥3 次且少数/多数 ≥0.2 时，只在三种情况 warn：① 两边次数相等（视角不稳）；② 第一人称叙述里 ≥2 处写「他/她觉得/知道…」的他人内心；③ 第三人称叙述里「我」和「他/她」的内心各 ≥2 处。第一人称叙事里正常提到他/她不算混用 |
| `environment` 环境描写 | 词表 + 启发式（时间/天气/场所/物象 + 人物动作/心理/感官锚点）。**句子里有引号对白 → 整句不算纯环境**（也不计入占比）；**人物锚点**除代词/动作/心理/感官/身体外，还认称谓（爷爷/老人/姑娘…）、自动识别人名、身体动作（下巴/点了点/指了指/抬眼…）与说话动词（说/问/道/喊/嘟囔…）。纯环境句 = 有景物词且无对白、无人锚点；① 环境句字数占比 <5%（全文 ≥200 字）→ info；② 整段只有纯环境句（段 ≥20 字，段里有对白/动作/心理/人名就不算）→ info「背景板」；③ 连续 ≥3 句纯环境 → info；④ 只有「天很黑/风很大/很安静」这类空泛词、无具体物象/五感 → info |
| `ai_flavor` AI 味 / 金句腔 | 启发式，全部 info，宁少勿滥：① 引号对白里 3 个以上短分句（每句 2–8 字）且末句带「就/才/还/便」等口号收尾，或 2 个短分句（各 ≤6 字）呈「不/没/别…，就/才/还/不/没…」格言形；② 格言/文案句式：不是…而是…、真正的…是…、与其…不如…、…才是…、…不过是…、…就是…+道理词；③ 叙述里三连以上结构相近的短分句（同尾字 ≥3、同尾二字、同头，或等长又同头同尾）或连续 ≥3 句 ≤10 字且尾字相同；④ 非对白叙述里同一句扎堆 ≥2 个升华词（命运/岁月/时光/人生/世界/温柔/治愈/答案/归来/守候…）；⑤ 段尾短（≤20 字）总结句：含「才是/就是/不过是/终究/到底/原来/其实…」+ 抽象对象（人生/日子/世界/人心/意义…）。普通叙述三连（每句各说一件事、结构不同）不命中 |

- 每维最多列 8 条 `findings`（`count` 仍为真实总数），`top` 按严重度（warn → info）与句序取前 N 条；`issues` 为全量扁平列表（带 `id`、`label`）。
- **语义层**：`pending` 固定 4 项（人物动机 / 场景 / 结构 / 逻辑硬伤），未补评时 `status: "【待评】"`、`owner: "主会话"`，`modelRequests[0].kind = "critique_semantic"`（只列还没评的）。主会话补评后把结果传 `semantic`（对象或数组）：`{ motivation: "通过", scene: { status: "问题", issue: "…", suggestion: "…" }, structure: "通过", logic: "通过" }`，对应项变成 `status: "已评"` + `verdict`（通过/问题）+ `note`/`issue`/`suggestion`，写进 `ledger.json` 的 `pending` 和 `round-<n>.md`（`- [x]`）；四项都评完就不再产生 `critique_semantic` 请求。语义维度别名：动机 / 场景 / 结构 / 逻辑 / 逻辑硬伤。
- **篇幅检查**（可选）：`minChars` / `maxChars` 为硬边界，`targetChars` 按 ±10% 区间（有 min/max 时以 min/max 为准）。返回 `length: { chars, target?, min?, max?, lower, upper, ok, status }`，`status` 为 `ok` / `under` / `over`；都不传时 `status: "unchecked"`，不做检查。报告头部会写一行「篇幅检查」。
- 每轮的 `ledger.json` 记录 `counts`（total / byCategory / bySeverity）、`length`、`top`、`pending`（结构化，含已评的 verdict/issue/suggestion）、`resolvedFromPrevious`。上一轮 Top 的复核按「类别计数变化 + 引文是否还在」综合判定三种状态：`已改写`（原句不在本轮文本里）、`已减轻`（原句还在，但同类计数比上一轮少）、`仍存在`（原句还在且同类计数未降）；每条带 `basis` 写清依据（`previousCount` → `currentCount`）。`progress` 曲线同时统计三种状态。

### 4.2 改法示范（`REWRITE_LIBRARY` / `whale_write_rewrite_hint`）

- 15 个类别与体检 key 一一对应（别名支持中文：长句 / 套话 / 视角 / 对白 / 副词 / 环境 / 环境描写 / 景物 / AI 味 / 金句 / 格言 / 口号 / 金句腔…；英文大小写不敏感）。
- 每类包含：`principle`（一句原则）、`moves[]`（3–5 招，每招 `name` / `how` / `example` / `caution`）、`checklist[]`（2–4 条改稿自查）。
- 覆盖的改法：拆 / 删 / 换主轴 / 长短交替 / 合并 / 换具体名词或动作 / 换细节 / 留潜台词 / 改主动 / 改短句 / 换主语或视角 / 删到只剩一个 / 定视角 / 反衬 / 呼应 / 五感细节 / 嵌（人物动作嵌进景里）…
- 给 `quote` 时返回 `modelRequests[0]`（`kind: "rewrite_suggestion"`），要求主会话给 **2–3 种改法 + 用了哪一招 + 为什么更强**，不改变原意和视角。工具不调用模型、不改原文。

### 4.3 迭代记录（`progress` / `whale_write_progress`）

读 `critiques/ledger.json`，生成并落盘 `critiques/progress.md`：

- `categories[]`：每类问题的 `firstRound`、`lastRound`、`appearanceRounds`、`countsByRound`、`total`、`recurrences`、`recurring`。
  - **复发** = 出现过（第 a 轮有）→ 某一轮没有 → 后面又出现（第 c 轮有），每出现一次缺口计 1 次。
- `curve[]`：每轮 `chars` / `total` / `per1000`（问题密度）/ `bySeverity` / `resolvedFromPrevious`（已改写数）/ `reducedFromPrevious`（已减轻数）/ `stillPresent`（仍存在数）。
- `previousTop[]`：最近一轮对上一轮 Top 的逐条复核（类别 / 原句 / 状态 / `basis` 依据 / previousCount / currentCount）。
- `trend`：比较首轮与最新轮的问题密度：≤80% → 进步；<100% → 略有好转；=100% → 持平；>100% → 密度上升。
- 还没有体检记录 → `E_NOT_FOUND`。

### 4.4 文风档案（可选，`analyzeStyle`）

- 句长（均值/中位/P90/最长/分布）、高频词（2–4 字切片）、标点密度、对白占比、人称、段落长度。
- 样文不是必需的；`style_learn` 只在用户愿意提供样文时使用。样文文件 ≤4MB、UTF-8。

### 4.5 润色清单（`polish`）

- 有 `style.json`：长句阈值 `max(P90×1.25, 25)`、连续短句、重复字、叹号密度对档案、高频词密度、对白占比偏差、人称偏差、句长均值偏差。
- **没有 `style.json`**：退化成通用规则——长句 > 45 字（与 critique 共用 `LONG_SENTENCE_THRESHOLD = 45`）、连续 ≥3 句 ≤6 字、重复字、叹号密度 > 5 个/千字、重复词（与 repeat_word 同一套过滤：边界功能词 + 长切片覆盖 + `ignoreWords` + 人名/称谓自动跳过 + 局部扎堆）；返回 `style.used = false`、`path = null`。
- 返回里带 `thresholds: { long_sentence, long_sentence_default }`，一眼能看出本次用的长句阈值。
- 每条 `{ rule, severity, sentenceIndex?, quote, reason }`，不改写；有清单时返回 `polish_rewrite` 请求。

### 4.6 大纲 / 设定集 / 连续性检查

- `outline`：章节数 = `ceil(wordCount / chapterWords)`（夹 1–200），8+ 套题材节拍，只有占位不写正文。
- `bible`：`## 分区` / `### 条目` / `- 字段：值`；`add` 重名 `E_EXISTS`，`set` 合并字段，`remove` 不存在 `E_NOT_FOUND`。
- `check`：名字（正名/别名/未登记/未出现）、时间线顺序与第 N 天倒退、线索回收章早于埋设章（error）与已回收但出现 <2 次（warn）、关系类型冲突；每次追加 `check.log`，语义层返回 `continuity_review`。

## 5. 设置页

- 独立设置页与 DSH 内嵌设置页都有「写作」页签：`GET /api/writing` 只读列出 `<dataDir>/writing/` 下项目（名称、体检轮数/最近问题数/最近 Top3、文风摘要（可选）、文件是否存在、最近更新时间），不调用模型、不写盘。
- 没有样文只做过体检的项目同样能显示；文风摘要缺省显示「未学（可选）」。

## 6. 测试

- `test/writing.test.mjs`（26 条）：注册 9 个 `whale_write_*` / schema / 接进 `definitions.js`（总数 40）、参数校验、style 档案与落盘、文件样文、大纲、bible 增删改查、check 规则/日志/请求、polish（有档案 + 无档案退化通用规则）、critique 15 维命中 + 报告/ledger +【待评】+ 第二轮 + 校验、rewrite_hint 类别/改法/改写请求/不落盘、progress 首现轮/复发/上一轮 Top 复核/进步曲线、`GET /api/writing`（含 critique 摘要与文件）、纯函数单测；新增 repeat_word 噪声过滤/ignoreWords/≥5 warn、**repeat_word 局部扎堆口径 + 人名/称谓自动跳过 + 口头禅通道**、**cliche 子串防误伤（四十分钟/由于是/认真的/一瞬间）**、**environment 带对白/称谓/身体动作不判纯环境**、pov_mixed 放宽、resolvedFromPrevious 三种状态、path/filePath、semantic 回写、篇幅检查、环境描写维度（命中/不命中）、environment 改法类别、ai_flavor 维度（命中「说好的日子，人家来取，我就在。」/两连格言/格言句式/排比短句，不误伤普通叙事三连）、ai_flavor 改法类别。
- 全量：`node --test`（181 条全部通过）。

## 7. 环境描写维度（机械层，以景衬人）

- 识别：**句子里有引号对白就不算环境句**（整句按对白处理）；把景物词（时间/天气/场所/物象，如 夜色、雨、风、码头、路灯、玻璃、台阶…）遮掉后，句子里找不到人物锚点（我/他/她、**称谓**如爷爷/老人/姑娘、**自动识别人名**、动作、心理、感官、身体、**说话动词**如说/问/道/喊/嘟囔、**身体动作**如下巴/点了点/指了指/抬眼）就是「纯环境句」；整段都是纯环境句（段 ≥20 字，**段里有引号对白/人物锚点就不算**）就是「背景板段」；连续 ≥3 句纯环境是「堆叠」；含空泛词组（天很黑/风很大/很安静/很冷…）且无具体物象/五感是「空泛」；环境句字数占全文 <5%（全文 ≥200 字）提示加环境。词表与阈值都在 `src/services/writing.js`（`ENV_MARKERS` / `HUMAN_ANCHORS` / `ENV_CONCRETE` / `ENV_SENSE` / `ENV_VAGUE_PHRASES` / `detectPersonTerms`）。
- 阈值：占比 5%（全文 ≥200 字才判）；背景板段 ≥20 字；纯景堆叠 ≥3 句；空泛最多列 5 条。全部是 info，不硬编语义结论——「加得对不对」仍由主会话按原则库判断。
- 改法类别 `environment`（label「环境描写」）：反衬 / 呼应 / 五感细节 / 删 / 嵌（把人物动作嵌进景里），原则是「用环境侧面衬托角色行为」。
- 主会话的四项语义补评不变（人物动机/场景/结构/逻辑硬伤）；环境维度只挂机械层 + 流程里「按环境维度查一遍」这一步。
- 工具计数断言同步：`test/features.test.mjs`（默认 40 / 关写作剩 31 / 关回忆 38 / 关编排 33）、`test/host.test.mjs`、`test/orchestration.test.mjs`。

## 8. AI 味 / 金句腔维度（机械层，启发式）

- 识别五类句式痕迹（全部 info，宁少勿滥——只认句式，不下语义结论）：
  1. **对白口号**（`quoted_slogan`）：引号里 3 个以上短分句（每句 2–8 字）且末句带「就/才/还/便」等口号收尾（如「说好的日子，人家来取，我就在。」）；或 2 个短分句（各 ≤6 字）呈「不/没/别…，就/才/还/不/没…」的格言形（如「它不走，就还在。」）。
  2. **格言/文案句式**（`aphorism`）：不是…而是… / 真正的…是… / 与其…不如… / …才是… / …不过是… / …就是…+道理词。若是在交代事实（不是A，而是B 两个选项）可略过。
  3. **排比短句**（`parallel`）：叙述里三连以上结构相近的短分句（每句 2–10 字；同尾字 ≥3、同尾二字 ≥2（4 句以上要 ≥3）、同头 ≥3，或等长又同头同尾）；或连续 ≥3 句 ≤10 字且尾字相同。**普通叙述三连不命中**（「他走了进来。他看了看四周。他摇了摇头。」0 条）。
  4. **升华词扎堆**（`sublimation`）：非对白叙述同一句出现 ≥2 个升华词（命运/岁月/时光/人生/世界/温柔/治愈/答案/归来/守候/远方/孤独/灵魂/宿命/救赎/烟火/人间/归途…）。
  5. **段尾点题**（`closing`）：叙事段最后一句 ≤20 字，且含「才是/就是/不过是/无非/终究/到底/原来/总归/其实」+ 抽象对象（人生/日子/世界/人心/意义/答案/归处…）。
- 阈值/词表在 `src/services/writing.js` 的 `AI_APHORISM_PATTERNS` / `AI_ABSTRACT_WORDS` / `AI_SUBLIMATION_WORDS` / `AI_CLOSING_MARKERS` / `AI_CLOSING_OBJECTS` / `aiClauses` / `aiParallelShape` / `aiShortParallelRuns` / `aiQuotedSlogan`。
- 改法类别 `ai_flavor`（label「AI 味 / 金句腔」；别名 AI味 / AI 味 / 金句 / 格言 / 口号 / 金句腔 / 文案腔）：拆排比 / 删总结句 / 换口语（像老人的话）/ 加具体动作·物件 / 改细节不喊道理 / 留废话口癖 / 改问句或半截话。
- 原则见 `WRITING_PRINCIPLES.md` 第 14 节「别写成金句（AI 味）」；流程见 `whale-write-workflow.md` 第 ② 步「按 ai_flavor 查一遍」。
- 已知限制：只认句式痕迹，真正「像不像人话」仍由主会话按原则判断；启发式宁可漏报，不追全。工具计数不变（仍 9 个 `whale_write_*`，全量 40）。
