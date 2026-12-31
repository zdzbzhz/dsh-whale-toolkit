# 鲸鱼工具箱 0.2 · 写作流程（体检 → 诊断 → 改 → 再审）

> 给 DSH 主会话看的用法：写作提升是一个**教练循环**，不是「喂样文仿写」。
> 9 个 `whale_write_*` 工具只做规则、结构、存储；**不写正文、不调用模型、不内置样文**。
> 语义层与改法示范由主会话按返回的 `modelRequests` 做；原则指南见 [`WRITING_PRINCIPLES.md`](WRITING_PRINCIPLES.md)，模块说明见 [`WRITING.md`](WRITING.md)。

## 0. 路径与数据

- 所有工具都带 `project`（项目名，会安全化后作为目录名）。
- 带文本输入的工具：`text` 或 `path` 二选一；`filePath` 与 `path` 同义，两边都接受。
- 存储固定在 `<dataDir>/writing/<项目名>/`：
  - `critiques/round-<n>.md`（每轮体检报告，自动递增，不覆盖）
  - `critiques/ledger.json`（每轮 counts / top / 上一轮 Top 复核）
  - `critiques/progress.md`（多轮对比 / 进步曲线）
  - `style.json`（**可选**文风档案）、`outline.md`、`bible.md`、`check.log`
- 工具返回统一信封：`{ ok: true, ... }` 或 `{ ok: false, code, message, hint? }`。

## 1. 流程图

```
稿子（text 或 path）
   │
   ▼
① whale_write_critique ──▶ critiques/round-1.md + ledger.json
   │   机械层 15 维（引原句 + 位置），含「环境描写」维度（环境句占比/背景板/纯景堆叠/空泛）
   │   含「AI 味 / 金句腔」维度（对白口号 / 格言句式 / 排比短句 / 升华词扎堆 / 段尾点题）
   │   语义层 人物动机/场景/结构/逻辑硬伤 = 【待评】（modelRequests: critique_semantic）
   │   可选：minChars/maxChars/targetChars 篇幅检查 → length.status（ok/under/over）
   ▼
② 主会话诊断：补评语义层（用 semantic 入参回写）+ 按环境维度查一遍 + 按 ai_flavor 查一遍 + 从 top 里挑 1–3 条
   │
   ▼
③ whale_write_rewrite_hint({ category, quote })
   │   规则库：原则 + 改法清单（删/换/拆/并/改视角/加动作/留潜台词…）
   │   modelRequests: rewrite_suggestion（2–3 种改法 + 为什么更强）
   ▼
④ 主会话按改法示范改写 → 新稿
   │
   ▼
⑤ 再体检 whale_write_critique（自动第 2 轮：复核上一轮 Top + 新问题）
   │
   ▼
⑥ whale_write_progress ──▶ 首现轮 / 复发 / 上一轮 Top 修了没 / 进步曲线
   │
   └── 未过 → 回到 ②（只看 Top 1–3 条，一轮别改太多）；语义层四项都「通过」且机械层 Top 清零 → 收工
```

配套（按需、不分先后）：`outline` 列章纲、`bible` 建设定集、`check` 查连续性、`polish` 按档案（或无档案通用规则）给润色清单、`style_learn` **可选**学样文档案。

## 2. 分步示例

### ① 写作体检（第一轮）

```text
whale_write_critique({
  project: "长夜",
  path: "E:/novels/长夜/第01章.txt",
  top: 5,
  label: "初稿"
})
```

返回（节选）：

```json
{
  "ok": true,
  "project": "长夜",
  "round": 1,
  "path": "…/writing/长夜/critiques/round-1.md",
  "ledgerPath": "…/writing/长夜/critiques/ledger.json",
  "chars": 3120,
  "counts": { "total": 9, "byCategory": { "long_sentence": 2, "cliche": 3, "pov_mixed": 1 }, "bySeverity": { "warn": 4, "info": 5, "error": 0 } },
  "dimensions": [
    { "key": "long_sentence", "label": "长句", "status": "已检", "count": 2,
      "metrics": { "threshold": 45, "count": 2, "longest": 63 },
      "findings": [{ "severity": "warn", "position": { "sentence": 3, "paragraph": 1, "char": 48 },
        "quote": "她站在码头边……", "message": "句长 61 字（阈值 45）", "advice": "拆成 2–3 句……" }] }
  ],
  "pending": [
    { "key": "motivation", "label": "人物动机", "status": "【待评】", "owner": "主会话", "checklist": "每个人物这一步为什么这么做？……" },
    { "key": "scene", "label": "场景", "status": "【待评】", "owner": "主会话" },
    { "key": "structure", "label": "结构", "status": "【待评】", "owner": "主会话" },
    { "key": "logic", "label": "逻辑硬伤", "status": "【待评】", "owner": "主会话" }
  ],
  "top": [{ "id": "c01", "category": "long_sentence", "label": "长句", "severity": "warn", "quote": "她站在码头边……", "message": "句长 61 字（阈值 45）" }],
  "modelRequests": [{ "kind": "critique_semantic", "purpose": "机械层规则查不到的语义问题……由主会话补评【待评】" }]
}
```

会查什么（机械层，全部可复现）：

| 类别（key） | 中文 | 怎么查 |
|---|---|---|
| `long_sentence` | 长句 | 句长 > 45 字 |
| `sentence_rhythm` | 句长节奏 | 连续 ≥4 句 >38 字 / ≤8 字；句长变异系数 <0.22 |
| `repeat_word` | 重复词 | 局部扎堆口径：同一段/连续 5 句内 ≥3 次才报（3–4 info、≥5 warn），全文频次只做 metric；去功能词边界与「被更长计数覆盖」的短切片；人名/称谓自动跳过，`ignoreWords` 补白名单；口头禅/连接词单独走 `fillerClusters` |
| `repeat_char` | 重复字 | 的的、了了、是是…… |
| `cliche` | 套话/口水词 | 口水词（忽然、非常、缓缓…）与套话/现成句式（不由自主、嘴角微微上扬…）；四十分钟/由于是/认真的/一瞬间 这类子串不误报 |
| `modifier_density` | 形容词/副词密度 | （副词 + 「地」）/ 千字 ≥ 15 |
| `dialogue_ratio` | 对白占比 | <3%（≥200 字时）或 >72% |
| `long_paragraph` | 段落长度 | 单段 > 160 字 |
| `same_subject_run` | 连续同主语 | 连续 ≥3 句主语相同 |
| `synonym_repeat` | 同义重复 | 同一段里 ≥2 个近义词（突然/忽然/猛地…） |
| `passive` | 被动句 | 「被」字句 ≥2 处 |
| `exclamation_run` | 感叹号连用 | ！！/!! |
| `pov_mixed` | 视角标记 | 对白外第一/第三人称都 ≥3 次且比例接近时，只在「两边次数持平 / 第一人称里写他她内心 ≥2 处 / 第三人称里两种内心各 ≥2 处」warn；第一人称叙事提到他/她不算混用 |
| `environment` | 环境描写 | 环境句（时间/天气/场所/物象词）占比 <5%（全文 ≥200 字）；有引号对白、称谓/人名、身体动作、说话动词的句子不算纯环境；整段只有纯环境句无人物承接（≥20 字）「背景板」；连续 ≥3 句纯环境；只有「天很黑/风很大/很安静」这类空泛词 → info |
| `ai_flavor` | AI 味 / 金句腔 | 启发式、全部 info，宁少勿滥：① 引号对白里 ≥3 个短分句（每句 2–8 字）且末句带「就/才/还/便」收尾，或 2 个短分句（各 ≤6 字）呈「不/没/别…，就/才/还/不/没…」格言形；② 格言/文案句式（不是…而是…、真正的…是…、与其…不如…、…才是…、…不过是…、…就是…+道理词）；③ 叙述里三连以上结构相近短分句（同尾字/同尾二字/同头，或等长同头同尾），或连续 ≥3 句 ≤10 字尾字相同；④ 非对白叙述同一句 ≥2 个升华词（命运/岁月/时光/人生/世界/温柔/治愈/答案/归来/守候…）；⑤ 段尾 ≤20 字总结句（才是/就是/不过是/终究/原来/其实… + 抽象对象）。**普通叙事三连不命中** |

### ② 主会话诊断（补评【待评】）

机械层报告不理解的语义问题，由主会话按 `pending` 四项检查，并写进你的回复/记录：

- **人物动机**：这一步为什么这么做？铺垫够不够？
- **场景**：目标—障碍—转折成立吗？删掉这场戏少什么？
- **结构**：开头有钩子吗？冲突在推进吗？
- **逻辑硬伤**：时间、地点、人物位置、已知信息有无矛盾？

补评完，用 `critique` 的 `semantic` 入参把评语回写（落 `ledger.json` 与 `round-<n>.md` 的「已评」；不传的仍保持【待评】）：

```text
whale_write_critique({
  semantic: {
    motivation: "通过",
    scene: { status: "问题", issue: "车厢里的“我”是纯观察者，没有目标", suggestion: "给“我”一个想道谢又不敢说的内在目标" },
    structure: "通过",
    logic: { status: "通过" }
  }
})
```

**按环境维度查一遍**（`environment`，机械层已给线索，主会话判断）：环境句是不是只当背景板？有没有连续堆纯景？细节是不是只有「天很黑、风很大」？把关键动作配上一两句能摸到的环境，用环境反衬/呼应人物此刻的动作和情绪（改法见 `rewrite_hint({ category: "environment" })`）。

**按 `ai_flavor` 查一遍**（AI 味 / 金句腔，机械层已给线索，主会话判断）：对白里有没有三连短句口号、格言式收尾（如「说好的日子，人家来取，我就在。」）？段尾有没有点题总结句？叙述里有没有排比短句、升华词扎堆？逐条问：遮住名字，这句像人物会说的话，还是像海报文案？改法见 `rewrite_hint({ category: "ai_flavor" })`：拆排比 / 删总结句 / 换口语 / 加具体动作·物件 / 改细节不喊道理 / 留废话口癖 / 改问句或半截话。普通叙述三连不算，别为清零把正常节奏也拆了。

每轮只挑 `top` 里的 **1–3 条**（通常 warn 优先），别把全部一起改。

### ③ 取改法示范

```text
whale_write_rewrite_hint({ category: "long_sentence", quote: "她站在码头边望着……" })
```

返回（节选）：

```json
{
  "ok": true,
  "category": "long_sentence",
  "label": "长句",
  "principle": "一句话里塞了太多动作/观察/心理，读者会失去重心。",
  "moves": [
    { "name": "拆", "how": "按“动作 / 观察 / 心理”切成 2–3 句……", "example": "……", "caution": "……" },
    { "name": "删", "how": "……", "example": "……", "caution": "……" },
    { "name": "换主轴", "how": "……", "example": "……", "caution": "……" }
  ],
  "checklist": ["读一遍，能不能一口气读完？", "……"],
  "modelRequests": [{
    "kind": "rewrite_suggestion",
    "input": { "category": "long_sentence", "quote": "她站在码头边望着……", "moves": ["拆", "删", "换主轴"] },
    "expected": { "suggestions": [{ "text": "改写后的句子", "move": "用了哪一招", "whyStronger": "为什么更强（对照原句的毛病说）" }], "note": "给 2–3 种，不改变原意和视角……" }
  }]
}
```

- 不给 `category` 时只列全部类别（key / 中文名 / 原则）；
- 不给 `quote` 时只返回规则库，不生成改写请求；
- 主会话据此给 **2–3 种改法 + 为什么更强**，选一种落进新稿；工具不改原文。

### ④ 再体检（第二轮）

```text
whale_write_critique({ project: "长夜", path: "E:/novels/长夜/第01章-改.txt", top: 5, label: "改后" })
```

- 自动进入 `round: 2`，`path` 为 `critiques/round-2.md`；
- 返回 `resolvedFromPrevious`：上一轮 Top 每条按「类别计数变化 + 引文是否还在」综合判成 `已改写`（原句不在本轮文本里）/ `已减轻`（原句还在，但同类计数比上一轮少）/ `仍存在`（原句还在且计数未降），每条带 `basis` 写清依据（如「原句仍在；「重复词」计数 2→1」）；
- `ledger.json` 累积每轮的 `counts` / `length` / `top` / `pending` / `resolvedFromPrevious`。

### ⑤ 迭代记录

```text
whale_write_progress({ project: "长夜" })
```

返回（节选）：

```json
{
  "ok": true,
  "roundCount": 3,
  "categories": [
    { "key": "cliche", "label": "套话/口水词", "firstRound": 1, "lastRound": 3,
      "appearanceRounds": [1, 3], "countsByRound": { "1": 3, "2": 0, "3": 2 },
      "total": 5, "recurrences": 1, "recurring": true }
  ],
  "recurrences": [{ "key": "cliche", "label": "套话/口水词", "appearances": [1, 3] }],
  "previousTop": [{ "category": "long_sentence", "label": "长句", "quote": "……", "status": "已改写", "basis": "原句不在本轮文本里；「长句」计数 2→1", "previousCount": 2, "currentCount": 1 }],
  "curve": [{ "round": 1, "chars": 3120, "total": 9, "per1000": 2.9, "resolvedFromPrevious": 0, "reducedFromPrevious": 0, "stillPresent": 0 }, { "round": 2, "chars": 3050, "total": 4, "per1000": 1.3, "resolvedFromPrevious": 3, "reducedFromPrevious": 0, "stillPresent": 1 }],
  "trend": { "direction": "improving", "label": "进步", "note": "问题密度从 2.9/千字 降到 1.3/千字（55%）" },
  "path": "…/writing/长夜/critiques/progress.md"
}
```

- **复发** = 出现过 → 某一轮消失 → 后面又出现；`recurrences > 0` 说明改法没稳定，回到对应 `rewrite_hint` 清单重练。
- 趋势看 `per1000`（问题/千字），篇幅变了总数不可比。
- 还没有体检记录时返回 `E_NOT_FOUND`。

### ⑥ 配套工具（按需）

#### 文风档案（可选，不是必需）

```text
whale_write_style_learn({ project: "长夜", text: "（用户自己提供的样文/旧作）" })
# 或 path 给文件；样文 ≤4MB、UTF-8
```

- **不内置样文**，样文由用户自己提供；没有 `style.json` 也能做体检、改法示范、迭代记录和润色。
- 样文一旦提供，`polish` 会对照档案比较；`style_show` 可随时查，没学过返回 `E_NOT_FOUND`。
- 换样文重跑一次即可覆盖 `style.json`（原子写）。

#### 大纲

```text
whale_write_outline({ project: "长夜", genre: "悬疑", wordCount: 120000, chapterWords: 3000, title: "长夜" })
```

- 只有结构：一句话梗概、题材要点、三幕、每章占位（本章目标/核心冲突/情节推进/人物变化/结尾钩子/伏笔回收），**不写正文**。
- 题材：通用 / 悬疑 / 言情 / 科幻 / 奇幻 / 武侠 / 现实 / 恐怖 / 历史；不认识按通用。

#### 设定集

```text
whale_write_bible({ project: "长夜", action: "add", section: "characters", name: "沈青", fields: { 别名: "阿青", 身份: "记者" } })
whale_write_bible({ project: "长夜", action: "add", section: "locations", name: "码头", content: "老城边的货运码头" })
whale_write_bible({ project: "长夜", action: "add", section: "timeline", name: "t1", fields: { 时间: "第1天 黄昏", 关键词: "抵达码头", 事件: "抵达码头" } })
whale_write_bible({ project: "长夜", action: "add", section: "relations", name: "沈青→阿禾", fields: { 类型: "搭档" } })
whale_write_bible({ project: "长夜", action: "add", section: "clues", name: "密信", fields: { 关键词: "密信", 状态: "埋设", 埋设章: 1, 回收章: 2 } })
```

- `show` 读全部；`set` 新增或合并字段；`remove` 删除（不存在 `E_NOT_FOUND`）；`add` 重名 `E_EXISTS`。
- section 支持中文/英文：角色、地点、时间线、关系、线索。`fields` 是对象，`content` 写进「说明」。

#### 连续性检查

```text
whale_write_check({ project: "长夜", path: "E:/novels/长夜/第01章.txt", names: ["沈青", "阿禾", "路人甲"] })
```

- 查：角色正名/别名、名单未登记/未出现、时间线顺序与第 N 天倒退、线索回收章早于埋设章（error）、已回收但关键词出现 <2 次（warn）、关系类型冲突。
- 每次追加 `check.log`；`modelRequests`（`continuity_review`）是语义复查请求，不是已确认结论。

#### 润色清单

```text
whale_write_polish({ project: "长夜", path: "E:/novels/长夜/第01章.txt", limit: 20 })
```

- 有 `style.json` 按档案比较（长句阈值 P90×1.25、叹号/高频词/对白/人称/句长均值偏差）。
- **没有 `style.json` 也能用**：退化成通用规则（长句 >45 字，与 critique 统一；连续短句、重复字、叹号 >5 个/千字、重复词与 repeat_word 同一套过滤：局部扎堆 + 人名/称谓自动跳过），返回 `style.used=false`、`path=null`。
- 每条引原句 + 理由，不改写；有清单时返回 `polish_rewrite` 请求。`path` 与 `filePath` 都接受。

## 3. 主会话一轮的固定话术/动作模板

1. 跑 `whale_write_critique`（第一轮）→ 读 `top`、`counts`、`length`（传了篇幅参数才有检查结果）。
2. 按 `docs/WRITING_PRINCIPLES.md` 补评四项语义层，标【待评】的逐条写成「通过 / 问题 + 建议」；评完用 `critique({ semantic })` 回写（落 ledger 与 round-n.md）。再按 `environment` 维度查一遍：有没有背景板、纯景堆叠、空泛细节；再按 `ai_flavor` 维度查一遍：有没有对白口号、格言句式、排比短句、升华词扎堆、段尾点题。
3. 从 `top` 挑 1–3 条 → 每条跑 `whale_write_rewrite_hint({ category, quote })` 并给出 **2–3 种改写 + 为什么更强**。
4. 落笔改稿（只改这几处，保留原意/视角）→ 再跑 `whale_write_critique`（下一轮）。
5. 跑 `whale_write_progress` 汇报：上一轮 Top 修没修（已改写/已减轻/仍存在）、哪类复发、问题密度趋势。
6. 停手：机械层 Top 清空或都为 info、语义层四项「通过」。

## 4. 出错怎么办

| 返回 | 含义 | 怎么办 |
|---|---|---|
| `E_INVALID_ARG` | 参数不合法（缺 `project`、缺 `text`/`path`/`filePath`、`top` 不在 1–10、`limit` 越界、不认识的 `category`/`section`/语义维度、`fields` 不是对象、`semantic` 不是对象、`ignoreWords` 不是字符串数组、`minChars`/`maxChars`/`targetChars` 越界或 min>max；校验失败不落盘） | 按 `message` 改参数；`category` 传中文/英文 key 均可，先不传 category 看全部类别 |
| `E_NOT_FOUND` | `whale_write_progress` 还没有体检记录 / `style_show` 没学过档案 / 正文或样文文件不存在 / `bible` 没有要删的条目 | 先 `whale_write_critique` / 确认路径 / `bible action=show` 看条目名；`style.json` 是可选的 |
| `E_EXISTS` | `bible add` 重名 | 用 `action=set` 合并字段，或换条目名 |
| `E_NO_DATA_DIR` | 工具没拿到 `dataDir` | 插件数据目录未初始化，检查插件配置后重启 |
| `E_ERROR` | 其它异常（如写盘失败） | 把 `message` 原样回报；不要原地反复重试 |

其他注意：

- 同一个工具调用失败最多改一次参数再试；第二次还失败就停手，把错误原文报上来。
- `check.log` 只追加不清理；`critiques/round-*.md` 每轮新建，不覆盖。
- 所有工具都是同步读写小文件，不需要等；不产生子进程、不发网络请求、不调用任何模型。
- 机械层只查表面；语义判断（动机/场景/结构/逻辑）和真正的改法示范必须由主会话完成，并回到 `whale_write_critique` 复核。
