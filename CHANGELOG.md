# 更新记录

## 0.2.0 桌宠点击交互与形象包页签 — 2026-12-31

- **桌宠点击交互**：`pet.json` 新增可选 `reactions`（`expr` 字段名→表情名、`lines` 类别→台词数组），页内浮层戳/连击/双击/拖动按它换表情、冒台词；连击 2.5 秒窗口 + 0.5 秒冷却，1–2 下普通戳、3–4 下害羞、5–6 下炸毛、≥7 下装死（10 秒内点一下叫醒）；带部位/精力/情绪门槛（`GET /api/mood`）。`POST /api/pet/interact` 把互动记进情绪（`source:'pet'`，同 owner 同动作 30 秒防刷）；双击额外弹输入框，`POST /api/pet/say` 发一句话给当前跟随会话（1–2000 字）。新增 `src/services/pet-interact.js`，服务端浅校验 `validateReactions`（expr 键 `^[a-zA-Z][a-zA-Z0-9_-]{0,31}$`、lines 类别 `^[a-z0-9_]{1,32}$`、每类 ≤30 句、每句 ≤200 字）。
- **形象包页签与 DIY 入口**：设置页「桌宠 → 形象」列出内置/用户包与诊断；`POST /api/pet/packs/template` 生成模板包，`POST /api/pet/packs/open-dir` 打开用户形象包目录（只用 registry 自己的 `userDir`）；新增 `src/services/pet-packs.js`。
- **CORS 白名单**：`/dsh-whale-toolkit` 路由只给 `http://tauri.localhost` / `https://tauri.localhost` / `tauri://localhost`（桌面窗口）放行跨域头，其它网页来源一律不给。
- **测试**：全量 300 条、0 skip（桌宠测试改用内置 `example` 包与内存里的静态包，不再依赖私用形象包）。

## 0.2.0 桌宠真开关 — 2026-12-31

- **桌宠改成真开关**：`src/features.js` 去掉 pet 的 `soon` 占位（不再有恒为 `enabled:false` 的展示），`modules.pet` 与其他 7 个开关同源——开 → pet 模块/SSE/浮层在；关 → 模块停用、`/pet/stream` 503「桌宠模块未启用」、`/pet/agents` 为空、`POST /api/pet/desktop/open` 拒绝、`/api/features` 的 pet `enabled:false`，`config.json` 写 `modules.pet.enabled`，重启保持。两套设置页（`client.js` / `src/ui/settings.js`）去掉「敬请期待 / 0.3 以后」分支，直接显示真开关；客户端按 `/api/status` 里 pet 模块状态、并查 `/pet/status` 决定浮层是否显示，模块停用时不连 SSE。
- **测试**：`test/features.test.mjs` 改掉 soon 断言并新增桌宠真开关用例（关→503/拒绝/features/config/重启保持→开恢复）；`scripts/validate-tools.mjs` 40 tools / 0 invalid。

## 0.2.0 记忆真实化评测与打磨 — 2026-12-31

- **评测**：`scripts/eval-memory-truth.mjs` 扩成 55 项（原 20 题原样保留 + 明显该想起 10 + 只沾边 10 + 扩展不存在 10 + 答后后验 2 + 普通任务 3），零模型调用，带 `--json` 输出逐题结果与耗时/字数。改前/改后对比见 `REPORT-truth-20261231.md`（原 20 题命中 10/10、误报 0/10 不变；明显该想起 3/10 → 10/10；只沾边被当直接命中 8/10 → 0/10；扩展假题误命中 2/10 → 0/10；命中后答非所问漏放 → 拦住）。
- **抽词与分级**：`truthQuery` 去掉「说/提/讲/过的/问句词/代词虚字」，不再让「我/要/去」这类单字当检索词；新增 `contentUnits / gradeMatch`，按「查询实字在记录里的重合度」分级 —— ≥60% 且缺字 ≤2 = 直接命中（hit），≥30% = 只沾边（partial），其余没命中（miss）。
- **隐式回溯**：没有回溯词时，只有事实问句且强命中才查一次；普通任务句不触发（不注不记）。
- **只沾边不再装命中**：partial 单独成块「只查到相关记录，没有查到所问的那一项」，相关记录标 `[相关记录 · 未提到所问细节]`，不许补细节。
- **时间范围切片**：昨晚/昨天、前天、前几天、上周分别翻 1/2/3/7 天切片；极短追问（「还记得吗」「那个呢」）借上一条用户消息补检索词。
- **后验加强**：命中了但回答里的断言和本轮查到的原话字面对不上（答非所问）也标 unverified；`traces.record` 快照保留 `strong/coverage`。
- **测试**：`test/truth.test.mjs` 新增 5 条（隐式回溯/partial 分级/切片范围与上下文/答非所问后验/抽词分级纯函数），全量 199 → 204 条，0 失败（7 条原有 skip 不变）。
- **默认值结论**：`memory.truth` 保持默认开、`memory.truthMaxChars` 保持 800（依据见报告）。

## 0.2.0 — 2026-12-31

### 新增

- **功能开关（设置「功能」页签）**：`src/features.js` 为单一来源（`GET /api/features` 与 UI 同源），8 个开关（人格核心 / 分层记忆 / 跨会话回忆 / 情绪 / 编排增强 / 并行会话窗口 / 写作 / 桌宠）；每个功能映射到一个内置模块 `modules.<id>.enabled`，开关走 `POST /api/modules/toggle`、写 `config.json`、重启保持。工具按功能归属动态注册/撤下；依赖停用时打开会给出中文提示；关模块时对应提示段/上下文一起撤掉。
- **记忆真实化（`memory.truth`）**：新增 `src/services/recall-truth.js`。每轮抽回溯词自动查记忆 / 当天切片 / 跨会话原文，注入带日期 + 原话 + `[来源]`；没查到显式说明；每轮最多一次自动回溯、`truthMaxChars` 控字数；`guizhou_traces(this_turn=true)` 可看「这一轮想起了什么」；新增 `scripts/eval-memory-truth.mjs` 20 题评测。
- **写作能力块（`whale_write_*`，9 个工具）**：体检 → 诊断 → 改 → 再审的教练循环（不内置样文、不调模型）：`critique`（机械层 15 维：长句/节奏/重复词/重复字/套话口水词/修饰词密度/对白占比/段落/同主语/同义重复/被动/叹号连用/视角/环境描写/AI 味·金句腔 + 可选语义回写 + 篇幅检查）、`rewrite_hint`（改法规则库 + 原句改法建议）、`progress`（多轮迭代记录）、`style_learn / style_show`（可选文风档案）、`outline / bible / check / polish`；新增 `docs/WRITING.md`、`docs/WRITING_PRINCIPLES.md`、`docs/whale-write-workflow.md`。
- **桌宠（`pet` 模块）**：`src/services/pet.js / pet-hub.js / pet-bridge.js / pet-desktop.js`；`client.js` 的 `PetOverlay` 页内浮层（右侧固定、可拖动、点击穿透、思考/说话气泡，只显示当前会话 + 子代理）；SSE `/dsh-whale-toolkit/pet/stream?follow=<会话>`，`/pet/agents`、`/pet/status`、`/pet/static/*`；独立桌面窗口 API `GET /api/pet/desktop`、`POST /api/pet/desktop/open|close`（`whale-pet-window.exe` 可选，不在仓库）；`web/pet/packs/` 形象包格式（`pet.schema.json`，公开版内置 `example` 示例包）；设置「桌宠」页签；新增 `docs/PET.md`。
- **内置模块 11 → 14**：新增 `writing`、`parallel`、`pet`。
- **工具 31 → 40**：新增 9 个 `whale_write_*`；`scripts/validate-tools.mjs` 校验 40 工具 0 invalid。
- 测试 139 → 199 条（`node --test`），新增 `features.test.mjs`、`truth.test.mjs`、`writing.test.mjs`、`pet.test.mjs`、`pet-desktop.test.mjs` 等。

### 改进

- **写作体检去噪**：`repeat_word` 改为局部扎堆口径（同段/连续 5 句 ≥3 次才报，人名/称谓自动跳过，口头禅单走通道）；`environment` 维度排除带对白/人物锚点的句子（修 R2 假阳性）；`cliche` 防子串误伤（四十分钟/由于是/认真的/一瞬间等不报）；`pov_mixed` 放宽第一人称叙事提他/她；`resolvedFromPrevious` 三态（已改写/已减轻/仍存在，带依据）；`path` 与 `filePath` 都接受；`semantic` 回写四项补评；`length` 篇幅检查（`minChars/maxChars/targetChars`）；新增第 15 维 `ai_flavor`（AI 味/金句腔，全部 info）与改法类别。
- `memory.truth` / `memory.truthMaxChars` 配置项；`guizhou_traces` 新增 `this_turn`。
- README 更新到 0.2.0（功能开关/记忆真实化/桌宠/写作/模块与工具数）；`docs/DETAIL.md` 更新到 0.2.0。

### 说明

- 桌宠形象包：公开版只内置 `example`（示例 · 小团子，CC0）；其余自用形象包不随公开版发布，可自行按 PET.md 的格式做包。
- 独立桌面窗口程序 `whale-pet-window.exe` 的源码/二进制不在本仓库。
- 数据格式、配置键、工具名（`guizhou_*`）、API 路径、`mood/behavior.json` 协议与 0.1.x / 0.5.1 兼容。

## 0.1.1 — 2026-12-29

- 新增 `modules/drawing.md` 示例模块与 README 用法说明。

## 0.1.0 — 2026-12-28

- 首个公开版：人格核心 + 分层记忆 + 跨会话回忆注入 + 情绪（后台尺子）+ 编排增强 + 并行会话窗口；40 个工具。
