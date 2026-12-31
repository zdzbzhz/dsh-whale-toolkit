# 记忆真实化 · 坏样本反馈（truth-feedback）

用户对上一轮回答说「不对 / 不是这个 / 记错了 / 你记错了 / 没这回事」等否定词时，把上一轮
truth 检索（查询、命中条目、来源、原话）记成一条坏样本，追加到
`<dataDir>/truth-feedback.jsonl`（一行一条 JSON，带 `date` 字段），并可转成评测题。

- 服务：`src/services/truth-feedback.js`
- 测试：`test/truth-feedback.test.mjs`（`node --test`）
- 只写 `<dataDir>/truth-feedback.jsonl`；不改 `recall-truth.js`、`eval-memory-truth.mjs`、`scripts/data/**`、线上 DSH 数据。

## 一、怎么接进 recall 流程（下一轮要做的）

在 `src/services/recall.js` 的 `onInboxClaimed`（新一轮用户消息进来时）调一次即可，
**要在本轮 `truth.run(...)` 记新 trace 之前**（`render` 里才跑 truth，所以在
`onInboxClaimed` 里查 `traces.latest` 拿到的就是上一轮的 truth 记录）：

```js
import { recordTruthDenial } from './truth-feedback.js';

// onInboxClaimed：拿到 st.query 和 owner 之后、render 之前
if (st.query) {
  recordTruthDenial({
    dataDir: this.dataDir,
    traces: this.traces,
    ownerId: owner,          // ownerIdOfAgent(agent, this.ownerConfig)
    sessionId: sid,
    text: st.query,          // 本轮用户原话；没有否定词会直接返回 { ok:false, reason:'no-denial' }
  });
}
```

等价的手写版（想自己控制时）：

```js
import { detectTruthDenial, recordTruthFeedback } from './truth-feedback.js';

const denial = detectTruthDenial(st.query);
if (denial) {
  const prev = this.traces?.latest?.({ sessionId: sid, kind: 'truth', maxAgeMs: 10 * 60 * 1000 });
  if (prev && prev.query !== st.query) {
    recordTruthFeedback({
      dataDir: this.dataDir,
      trace: prev,
      ownerId: owner,
      sessionId: sid,
      text: st.query,
    });
  }
}
```

注意：

- 只在真实用户消息上做（`onInboxClaimed` 里已有 `message.source.kind === 'user'` 判断）。
- 否定句本身可能带问号（如「不是这个吗」），可能触发本轮的 truth.run 再记一条新 trace；
  所以**先记反馈、后跑 truth**，否则 `latest` 会拿到本轮自己。
- **时间窗已内置（2026-12-31 起）**：`recordTruthDenial` / `recordTruthFeedback` 默认只认
  `createdAt` 距 `now` 不超过 `TRUTH_FEEDBACK_MAX_AGE_MS`（10 分钟）的上一轮 truth；
  中间隔了别的对话、`latest` 拿到更早一条时返回 `{ ok:false, reason:'stale-trace', ageMs, traceId }`，
  不落文件（`traces.latest` 本身也支持 `maxAgeMs` / `now`）。手工补记传 `maxAgeMs: 0` 关窗口。
- 若拿到的 trace 的 `query` 和本轮否定句一字不差（本轮自己的记录）返回 `{ ok:false, reason:'same-turn' }`。
- 现成的 `recordTruthDenial` 只要 `text` 里没有否定词就不落文件，可以在每轮无条件调。

## 二、模块 API

```js
import {
  detectTruthDenial,       // (text) => 命中的否定词或 ''
  classifyTruthDenial,     // (text) => { denied, type, phrase }
  truthFeedbackPath,       // (dataDir) => <dataDir>/truth-feedback.jsonl
  TRUTH_FEEDBACK_MAX_AGE_MS, // 10 分钟：上一轮 truth 的新鲜窗口（默认值）
  recordTruthFeedback,     // 记一条（可传 trace / traces + traceId / traces + sessionId）
  recordTruthDenial,       // 一步到位：识别否定词 → 找上轮 truth → 记
  listTruthFeedback,       // 列反馈（ownerId / sessionId / date 过滤，newest first）
  toEvalCase,              // 一条反馈 → { id, question, expect, source }
  toEvalCases,             // 多条反馈 → 评测题数组
} from './truth-feedback.js';
```

`recordTruthFeedback({ dataDir, trace?, traces?, traceId?, ownerId?, sessionId?, text, reason?, answer?, now?, force?, maxAgeMs? })`

- `trace` 不传时：先按 `traceId` 在 `traces.list(owner, 500)` 里找，再按 `sessionId` 取
  `traces.latest({ sessionId, kind: 'truth', maxAgeMs, now })`。
- `maxAgeMs` 默认 `TRUTH_FEEDBACK_MAX_AGE_MS`（10 分钟）；0 = 不限。太旧的轨迹返回 `stale-trace`；
  trace 的 `query` 等于本轮否定句返回 `same-turn`。
- 本身没有否定词但有显式 `reason`（或 `force:true`）时也允许记（手工标注）。
- 同一 owner/session/trace/问题/否定句 重复调用只落一条（返回 `duplicate:true`）。
- 返回 `{ ok:true, duplicate, record, path }` 或 `{ ok:false, reason: 'no-denial'|'no-trace'|'stale-trace'|'same-turn'|'write-failed', ... }`，不抛异常。

## 三、落盘格式（`truth-feedback.jsonl`）

一行一条 JSON，BOM 会被剥掉（旧文件被记事本存带 BOM 也能读）；坏行跳过；追加是
读旧 + 原子写回，旧文件末尾没换行会先补 `\n`。

```json
{
  "v": 1,
  "id": "tf_1798700000000_ab12cd",
  "createdAt": 1798700000000,
  "date": "2026-12-31",
  "kind": "truth-feedback",
  "verdict": "wrong",
  "ownerId": "local",
  "sessionId": "session-...",
  "text": "不对，不是这个",
  "denial": "不对",
  "denialType": "not_this",
  "question": "上次说的杭州出差带伞那件事，还记得吗",
  "traceId": 12,
  "traceStatus": "hit",
  "items": [{ "id": "mem_...", "date": "2026-12-30", "source": "记忆", "text": "…", "sessionId": null, "score": null, "strong": true, "coverage": 0.9 }],
  "sources": ["记忆"],
  "quotes": ["…"]
}
```

`question` = 上一轮触发 truth 的用户问题；`items[].text` / `quotes` = 命中的原话；
`items[].source` / `sources` = 来源（记忆 / 当天原文 / 会话原文）；`text` = 本轮用户否定句。

## 四、转评测题

`toEvalCase(record)` 返回：

```json
{
  "id": "eval_tf_...",
  "question": "上次说的杭州出差带伞那件事，还记得吗",
  "expect": {
    "verdict": "wrong",
    "status": ["miss", "partial"],
    "rejectTexts": ["…命中过的原话…"],
    "rejectSources": ["记忆"],
    "deny": "不对，不是这个",
    "reason": "不对",
    "note": "用户否定了上一轮 truth 召回：重新查证应为 miss/partial，或至少不得再引用 rejectTexts 里的话作答；查不到就直说记错了/记不清。"
  },
  "source": { "feedbackId": "tf_...", "traceId": 12, "date": "2026-12-31", "traceStatus": "hit" }
}
```

### 接进评测脚本（`scripts/eval-memory-truth.mjs`，2026-12-31 已接）

```powershell
# 用仓库里的示例反馈文件跑（只看反馈题，不跑题库）
node scripts/eval-memory-truth.mjs --from-feedback --feedback-only

# 指定真实反馈文件（默认 <dataDir>/truth-feedback.jsonl，路径自选）
node scripts/eval-memory-truth.mjs --from-feedback "C:\path\to\truth-feedback.jsonl" --feedback-only --json out.json
# 等价写法：--feedback-file <文件> 或 --from-feedback=<文件>

# 和题库一起跑，只取前 20 条反馈题
node scripts/eval-memory-truth.mjs --split all --from-feedback <文件> --feedback-limit 20 --json out.json
```

- 选项：`--from-feedback [文件]`（不写文件默认 `scripts/data/truth-feedback.sample.jsonl`，也可用环境变量
  `TRUTH_FEEDBACK_FILE` 改默认）、`--feedback-file <文件>`、`--feedback-only`、`--feedback-limit N`。
- 读取用 `truth-feedback.js` 的 `toEvalCases`（`loadFeedbackCases` 里调），jsonl 剥 BOM、坏行跳过；
  `question` 和 `text` 都为空的记录不算题。
- 每条反馈题**单独造一个临时库**：记忆 = 该条的 `expect.rejectTexts`（上一轮被否定的原话），
  当天切片目录留空；重新问 `case.question`。判定：`status` 不是 `hit`，且注入块/命中条目里
  没有复用 `rejectTexts` 的原话（整句出现，或命中条目文本与原话互相包含都算复用）。
  `rejectTexts` 为空的题记 `skipped: 'no-reject-texts'`，`ok: null`。
- 输出：终端单独一段「反馈坏样本」统计（题量 / 可评 / 跳过 / 通过率 / 仍是 hit / 复用原话 / 状态分布）；
  `--json` 时结果写在 `feedback: { file, summary, rows }`，每题行带 `id, question, status, ok, reused,
  feedbackId, traceId, date, chars` 等。
- 反馈题**不计入题库达标闸门**，不影响退出码（只有 `--split` 题库那部分的闸门会退出 1）；
  参数错 / 反馈文件读不了退出 2。
- 现状：坏样本还没接进 `recall` 剔重流程（见第一节），所以示例文件 2 条在复跑时仍 `hit`；
  等运行时按反馈抑制/降级后，这个通过率会自然上升，可作为回归指标。

## 五、HTTP API（settings-server，独立页与 DSH 内嵌共用）

- `GET /api/truth/feedback?ownerId=&sessionId=&date=&limit=`
  → `{ ownerId, file, items }`（默认 limit 50，倒序）
- `GET /api/truth/feedback?format=eval&ownerId=&sessionId=&date=&limit=`
  → `{ ownerId, cases }`
- `POST /api/truth/feedback`
  body：`{ sessionId?, text, traceId?, trace?, reason?, answer?, force? }`
  → `{ ok, duplicate, record, path }`；没有否定词/没有上轮 truth 会 400 报错
- `POST /api/truth/feedback/eval`
  body：`{ ids?: [], sessionId?, date?, ownerId?, limit? }`
  → `{ ownerId, cases }`

独立设置页的写操作仍要带 `x-guizhou-request: 1`（现有中间件要求，未改）。
