# 鲸鱼工具箱 · 情绪模块（mood）设计口径

> 模块 id = `mood`，服务名 = `mood`，工具 = `guizhou_mood`。
> 一句话：**情绪是后台的一把尺子**——模型只写「发生了什么事、什么情绪、来由」，插件在后台换算分值、耦合和衰减；
> 数值永远不进系统提示 / 人格核心 / core.md / 静态前缀，也不写成台词。本文件为 0.5.1 设计口径的 clean-room 重写版。

## 一、词表（15 个，四组）+ 精力档

| 组 | 情绪 | 极性（记忆/检索用） |
|---|---|---|
| 暖 | 开心、安心、得意、好奇、心疼 | 开心/安心/得意/好奇 = 正；心疼 = 负 |
| 亲近 | 黏人、害羞、心动 | 正 |
| 酸/负 | 委屈、低落、吃醋、炸毛、担心 | 负 |
| 自己错 | 心虚、慌 | 负 |

- 每条数值 0–10（存一位小数），带**来由**与时间。
- 同时只挂 **1 主 + 1 副**：取超过阈值（默认 3）的最高、次高；主项 > 7（`mood.primaryHigh`）时别的情绪增幅折半。
- **精力**（不算情绪）：`精神 / 一般 / 困`，单独存。困时正向增幅 ×0.5、负向照常；炸毛/慌耗一档，开心/安心回一档。

## 二、数值怎么涨

只由聊出来的事件驱动（模型调 `guizhou_mood`、面板手记，或 `mood.auto` 自动判断；没有随机 tick、没有场景骰子）。

### 自动情绪事件（mood.auto）：情绪自己长出来

不靠提醒模型「你该有情绪了」，也不改任何提示词：每轮聊完后，后台拿本轮对话判一次有没有值得记的情绪事件，有就按普通事件写进情绪库。

- **怎么开**：默认就开（`mood.auto.enabled: true`）。**设置界面里直接有开关**：client 面板的「情绪」页签和独立设置页的「情绪」页各有「自动情绪事件」卡片（自动记录情绪 开/关、模型判断 开（多花一点 token）/关（规则兜底）、每天最多 条 + 保存按钮）；两套设置页的「参数」页也都有这三项（`mood.auto.enabled / useLlm / maxPerDay`，保存即生效、不用重启）。三个开关也都能在 `config.json` 里改：
  - `mood.auto.enabled`：总开关，关掉就完全不判断、不调模型；
  - `mood.auto.useLlm`：用模型判（默认开）。关掉 = 只走保守规则兜底，**零 token 花费**；
  - `mood.auto.maxPerDay`：每天每个 owner 最多自动记几条（默认 20，超了当天不再判断）。
  其它内部参数：`maxInputChars` 4000、`timeoutMs` 15000，一般不用动。
- **什么时候跑**：`turn/end` 之后异步在后台跑（fire-and-forget），**不阻塞、不等待回复**；输入是本轮「用户说的话 + 我的回复」（事件里带 `reasoning/thinking` 的话也带上）。
- **怎么判**：用现有 `llm.*` 同一套 provider/model，`maxTokens 220`、`temperature 0`，只让它输出一个 JSON：`{"has":false}` 或 `{"has":true,"emotion":"开心","intensity":"small","event":"一句话（最好带原话）","reason":"来由","cue":"被夸"}`。判的是「我」（助手）的情绪，不是用户的。模型输出坏了/超时/报错都不抛异常。
- **兜底**：没配模型、`useLlm:false`、模型失败或超时 → 走保守规则（只认明确的被夸/被凶/被忽略说法，或回复里自己说出口的明显情绪），没命中就跳过；不报错、不打断回复。
- **写库**：有事件 → `mood.record({ ownerId, sessionId, action:'event', emotion, intensity, event, reason, cue, source:'auto' })`。去重/耦合/衰减/记忆上色全部沿用 `record`（所以会自动写 behavior.json，并在 `mood.memoryColor` 开着时给记忆上色）。
- **限额**：同一轮最多 1 条（`owner+session+turn` 内存去重 + inflight 防并发，`record` 自己的幂等键再兜一层）；每天每 owner 最多 `mood.auto.maxPerDay` 条，只数 `source='auto'` 的事件，普通手记/工具记的不占配额；调模型期间配额被别处写满会再核一次。
- **不碰提示词（缓存安全）**：自动事件只写 `mood_event`、`behavior.json` 与 `record` 原有的记忆上色；**不往系统提示 / 人格核心 / recall 注入块里加任何字，不改任何 prompt 文本**；`mood.readback` 默认仍为 `false`，读回钩子不会被自动事件打开。
- **花不花钱**：开了 `useLlm` 且宿主有模型可用时，每轮带文字对话结束后都会多一次小模型调用（约千字以内输入、最多 220 输出 token）；`useLlm:false` 或 `enabled:false` 完全不调模型，零花费。
- **怎么停**：`mood.auto.enabled: false`（彻底不判断）；或只关 `mood.auto.useLlm: false` 退回规则兜底；或关情绪总开关 `mood.enabled: false`；改完即时生效，不用重启。之前已经记下的情绪事件不删。

- 小事 `small` 基础 2，大事 `big` 基础 4（`mood.smallBase / bigBase`）；模型不写数。
- 边际递减：`gain = 基础 × ((10 − 当前) / 10) ^ 0.7`，10 封顶。
- 同一件事只记一次：owner + action + 情绪 + 场景 + 事 + 来由 做 sha1 幂等键，`mood_event.dedupe_key` 唯一命中即跳过。

## 三、降 / 衰减

- **时间慢退**约每小时 −1（`mood.decayPerHour`）；惰性计算，读时按 `updated_at` 算，写操作时才落库。
- **睡一觉**：夜间（跨入 23:00–07:00 且间隔 ≥1 小时）或长时间无对话（≥ `mood.sleepGapHours`，默认 6 小时）→ 一次性 ×0.7（`mood.sleepDrop`），精力回「精神」；也可显式 `action=sleep`，同一天只记一次。
- **被哄/被解释**（`action=coax` 或 `cue=被哄`）：委屈、炸毛多掉（基础 ×1.2），安心涨一点（基础 ×0.8）。

## 四、耦合表

| 触发 | 效果 |
|---|---|
| 开心↑ | 低落 −（涨幅 ×0.5） |
| 安心↑ | 慌 −（涨幅 ×0.5）、担心 −（涨幅 ×0.5） |
| 被夸（cue） | 开心/得意 +（基础 ×0.8）、低落 −（基础 ×0.4） |
| 被冷落（cue） | 委屈 +（基础 ×0.8）、黏人 +（基础 ×0.6） |
| 吃醋（情绪） | 安心 −（涨幅 ×0.5）、黏人 +（涨幅 ×0.5） |
| 担心（情绪） | 黏人 +（涨幅 ×0.5） |
| 做错事（cue） | 心虚 +（基础 ×0.8）、慌 +（基础 ×0.6）、得意 −（基础 ×0.3） |
| 被凶（cue） | 炸毛 +（基础 ×0.8）、委屈 +（基础 ×0.6）、黏人 −（基础 ×0.5） |
| 被哄（cue）/ coax | 委屈 −（基础 ×1.2）、炸毛 −（基础 ×1.2）、安心 +（基础 ×0.8） |
| 心虚被补好（cue） | 心虚 −（基础 ×1.2）、安心 +（基础 ×0.8） |
| 黏人 ≥ 6 且 cue=被回应 | 开心/安心 涨幅 ×2 |
| 黏人 ≥ 6 且 cue=被忽略 | 委屈 涨幅 ×1.5 |
| 炸毛 / 慌（或被凶）且主涨幅 ≥1 | 精力降一档 |
| 开心 / 安心且主涨幅 ≥1 | 精力升一档 |

主项 > 7 时对别的情绪增量 ×0.5；困时正向 ×0.5；黏人门槛 `mood.clingThreshold` 默认 6。

## 五、关键口径

1. **不能照数值演**：分值/「此刻心情」不进系统提示、人格核心、core.md、静态前缀。只有两处出口：
   - 动态尾巴（可选、默认关）：读回里的「最近的事」只写事与来由，不带分；
   - 发送层行为参数（`getMoodBehavior(owner)`）：字数上限、气泡数、打字停顿、是否主动开口、颜文字/语气词档位。
2. **记忆上色**：事件同时写进记忆库（topic = `mood.memoryTopic`，默认「情绪事」；`layer='mood'`；`meta.emotion = {label, polarity, intensity, cue}`）；正文只写事 + 原话 + 情绪/来由，不写数值。检索按当前情绪一致性加权：`factor = 1 + mood.memoryWeight × align × strength`，align = 同极性 +1 / 反极性 −0.5 / 中性 0。
3. **没到阈值就是零**：低于 `mood.threshold`（默认 3）的分值：不改行为、不进读回、不参与检索加权；面板只展示。
4. **数值只在后台当尺子**：工具返回值里永远没有数字/档位。

### 行为参数（getMoodBehavior）

```
{ enabled, owner, threshold,
  reply: { maxChars, maxBubbles, msPerChar, minDelayMs, maxDelayMs, firstDelayMs },
  proactive: boolean, emoji: 0|1|2 }
```

基准 `mood.behavior.*`：`baseMaxChars 90 / baseMaxBubbles 4 / msPerChar 200 / minDelayMs 900 / maxDelayMs 5500 / firstDelayMs 800`。规则：
- 精神：字数 ×1.1、打字 ×0.9、停顿 ×0.9；困：字数 ×0.6、气泡 −1、打字 ×1.5、停顿 ×1.4。
- 低落 ≥ 阈值：字数 ×0.7、气泡 −1、停顿 ×1.3；委屈/炸毛/吃醋 ≥ 阈值：字数 ×0.75、气泡 −1、停顿 ×1.3。
- 开心：字数 ×1.15、气泡 +1；安心 ×1.05；得意 ×1.1；好奇 ×1.05；害羞 ×0.85。
- 黏人 ≥ 阈值：气泡 +1、firstDelay ×0.5；≥ `proactiveClung`（6）且不困 → `proactive=true`。
- emoji：开心/安心/害羞 ≥ 阈值 → 2；困/低落/委屈 ≥ 阈值 → 0；否则 1。
- 字数夹在 20–400、气泡夹在 1–9。

### 面板（只给用户看，不喂给模型）
- DSH 面板「鲸鱼工具箱」→「情绪」页签；独立本机页同一套。
- 显示各情绪分值（按组）、主/副、精力档、最近涨落、历史曲线；支持手调（改数值、设精力、手记事件、记一次睡觉）、总开关。

## 六、存储

```sql
mood_state(owner_id TEXT PRIMARY KEY, vals TEXT, energy TEXT, "primary" TEXT, "secondary" TEXT, updated_at INTEGER)
mood_event(id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT, session_id TEXT, action TEXT, emotion TEXT,
           intensity TEXT, event TEXT, reason TEXT, cue TEXT, changes TEXT, dedupe_key TEXT,
           source TEXT, created_at INTEGER)
  UNIQUE INDEX mood_event_dedupe ON mood_event(owner_id, dedupe_key)
mood_history(id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT, vals TEXT, energy TEXT, ts INTEGER)
```

另写行为文件：`<dataDir>/mood/behavior.json`（`mood.behaviorFile` 可改路径），只含 `v / enabled / ts / owner / reply / proactive / emoji`，不含分值或情绪标签。状态按 owner 跨会话保留；衰减惰性算；`mood.refreshMinutes`（默认 5）定时只重写行为文件。

## 七、接口

- **模型工具** `guizhou_mood`：`event / emotion / intensity(small|big) / reason / cue / action(event|coax|sleep|energy) / energy(精神|一般|困)`；返回值无数字。
- **Host 服务（`app.get('mood')`）**：`getState · getMoodBehavior · record · setValue · setEnergy · events · history · renderReadback · searchSignal · summary · refresh · writeBehaviorFile`；自动判断挂在 `mood.autoJudge`（`MoodAutoService`，`onTurnEnd(payload)` · `lastRun` · `llm`），`turn/end` 监听由 mood 模块工厂注册。
- **HTTP**：`GET /api/mood?ownerId=&limit=&history=`、`GET /api/mood/behavior?ownerId=`、`POST /api/mood/event`、`POST /api/mood/set`、`POST /api/mood/switch`（写操作要 `x-guizhou-request: 1`）。
- **读回钩子**：第一轮读回末尾 `## 最近的事`，每行 `时间 · 事件（情绪：来由）`，不带分值；`mood.readback` 默认关，低于阈值的事件不出现。
- **检索**：`MemoryService.setMoodSignal` 接 `mood.searchSignal(owner)`；只影响排序，不改正文。
- **发送层对接协议**：发送层读 `<dataDir>/mood/behavior.json`（默认 `~/.dsh/guizhou/mood/behavior.json`，可用 `GUIZHOU_MOOD_BEHAVIOR` 覆盖）。文件存在且 `enabled !== false` 时：`reply` 的 6 个字段覆盖 `maxChars / maxBubbles / msPerChar / minDelayMs / maxDelayMs / firstDelayMs`；`emoji` 为 0/1/2 档位——0 不加颜文字/语气词（不追加也不删模型写的）、1 正常（发送层不追加不删）、2 多些（发送层可给纯文字气泡追加轻量颜文字，按气泡序号轮换；已有括号颜文字结尾的不重复加）；`proactive=true` 表示允许发送层「主动开口」（黏人 ≥ `proactiveClung` 且精力不是困才为 true；鲸鱼工具箱只给意图、不发送消息）。读不到/坏了/`enabled:false` 保持原配置。鲸鱼工具箱侧导出 `EMOJI_LEVEL_MEANINGS` / `canProactiveOpen(behavior)`，HTTP `GET /api/mood/behavior?ownerId=`。dsh-onebot-qq 的接法（可选 patch 脚本 + 手动片段 + 回滚）见 `docs/ONEBOT_MOOD.md`，脚本为 `scripts/patch-onebot-mood.mjs`。

## 八、配置

| 键 | 默认 | 说明 |
|---|---|---|
| `mood.enabled` | `true` | 总开关 |
| `mood.threshold` | `3` | 阈值，低于它一律当 0 |
| `mood.primaryHigh` | `7` | 主项高于它别的增幅折半 |
| `mood.decayPerHour` / `mood.sleepDrop` / `mood.sleepGapHours` | `1 / 0.3 / 6` | 衰减与睡眠 |
| `mood.smallBase` / `mood.bigBase` | `2 / 4` | 基础增量 |
| `mood.clingThreshold` / `mood.proactiveClung` | `6 / 6` | 黏人门槛 |
| `mood.memoryColor / memoryTopic / memoryWeight` | `true / 情绪事 / 0.3` | 记忆上色与检索加权 |
| `mood.readback / readbackLimit / readbackChars` | `false / 4 / 300` | 读回钩子 |
| `mood.behavior.*` | 见上 | 行为参数基准 |
| `mood.writeBehaviorFile / behaviorFile / refreshMinutes` | `true / '' / 5` | 行为文件 |
| `mood.auto.enabled / useLlm / maxPerDay` | `true / true / 20` | 自动情绪事件：开关 / 用模型判断（关=规则兜底，零 token） / 每日配额（每 owner，只算 auto） |
