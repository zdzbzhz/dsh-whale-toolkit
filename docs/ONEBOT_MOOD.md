# 鲸鱼工具箱情绪 → 发送层：与 dsh-onebot-qq 的对接

鲸鱼工具箱的情绪（mood）后台模块把「事件」换算成分值后，只通过一个文件影响发送层：

```
<dataDir>/mood/behavior.json        （dataDir 默认 $DSH_HOME/guizhou；mood.behaviorFile 可改路径）
```

**文件里没有任何情绪数值或情绪名字**，只有行为参数（发送层读它；鲸鱼工具箱的提示词/人格核心/core.md 里也没有这些数值）。
关系一句话：**鲸鱼工具箱决定「怎么发」（字数/气泡/停顿/是否允许主动开口/颜文字档位），发送层决定「发不发、怎么发出去」。**

## 一、behavior.json 协议（v1）

路径解析（两边一致）：`GUIZHOU_MOOD_BEHAVIOR` 环境变量 → 否则 `$DSH_HOME/guizhou/mood/behavior.json`（`DSH_HOME` 未设用 `~/.dsh`）。

```json
{
  "v": 1,
  "enabled": true,
  "ts": 1790000000000,
  "owner": "local",
  "reply": {
    "maxChars": 104,
    "maxBubbles": 5,
    "msPerChar": 180,
    "minDelayMs": 810,
    "maxDelayMs": 4950,
    "firstDelayMs": 800
  },
  "proactive": false,
  "emoji": 2
}
```

| 字段 | 取值 | 发送层怎么用 |
|---|---|---|
| `enabled` | boolean | `false`（情绪总开关关了）→ 发送层忽略整个文件，保持原配置 |
| `reply.maxChars` | 20–400 | 单个气泡字数上限（覆盖 replySplit.maxChars） |
| `reply.maxBubbles` | 1–9 | 一次回复最多拆几个气泡 |
| `reply.msPerChar` | ≥0（毫秒/字） | 打字节奏 |
| `reply.minDelayMs` / `reply.maxDelayMs` | ≥0 | 气泡间停顿范围 |
| `reply.firstDelayMs` | ≥0 | 首个气泡前停顿（"先想一下"） |
| `emoji` | 0 / 1 / 2 | **颜文字/语气词档位**：0 不加（不追加也不删模型写的）；1 正常（发送层不追加不删）；2 多些（发送层可给纯文字气泡追加轻量颜文字，按气泡序号确定性轮换；已有括号颜文字结尾的不重复加） |
| `proactive` | boolean | **是否允许「主动开口」**：只有 `true` 时发送层的主动发消息入口才可以发起一条没有用户输入的消息；`false` 时禁止。鲸鱼工具箱只给意图，不负责发消息 |

- 文件缺失 / 读坏 / `enabled === false` → 发送层保持原 `replySplit` 等原配置，不做任何事（fail-open）。
- 鲸鱼工具箱在每次情绪事件、手调、面板开关和定时刷新（`mood.refreshMinutes`，默认 5 分钟）时重写该文件；发送层每次发送前读一次（或按 mtime 缓存）即可。
- 规则来源：`src/services/mood.js` `getMoodBehavior()`；阈值（默认 3）以下一律当 0——低分不会改变行为参数。导出：`EMOJI_LEVEL_MEANINGS`、`canProactiveOpen(behavior)`；HTTP：`GET /api/mood/behavior?ownerId=`；面板「情绪」页显示行为参数摘要。

## 二、给 dsh-onebot-qq 接上（可选，不直接改 node_modules）

仓库里带一个**可选的补丁脚本**，由使用者显式指向自己机器上的 onebot 安装目录执行；脚本默认只打印计划（dry-run），加 `--apply` 才写，并且先把原文件备份成 `lib/outbound.js.bak-guizhou-mood`。**不要把它当成对 node_modules 的自动修改**。

```powershell
# 0) 不知道 onebot 装在哪 / 想先看现状：自动探测（只读，不写任何文件）
node scripts/patch-onebot-mood.mjs --detect
# 1) 先看计划（不写任何文件；不给 --onebot 时也会先列出本机探测到的候选目录）
node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 插件目录>
# 2) 确认后写入（写入 lib/guizhou-mood.js + 给 lib/outbound.js 加带标记的两处）
node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 插件目录> --apply
# 3) 要撤回
node scripts/patch-onebot-mood.mjs --onebot <dsh-onebot-qq 插件目录> --revert
# 4) 结构不同、想手动接：直接打印现成片段（不写任何文件）
node scripts/patch-onebot-mood.mjs --print helper      # 整个 lib/guizhou-mood.js 原文
node scripts/patch-onebot-mood.mjs --print snippet     # outbound.js 要加/要改的三处（带原样缩进）
```

**省事的三种用法**：
- `--detect`：扫 `$DSH_HOME/profiles/*/node_modules/dsh-onebot-qq`（含 `@scope/`）、`$DSH_HOME/node_modules/`、当前目录 `node_modules/`，输出每个候选的 `dir / version / patched / helper / backup`。找不到 `--onebot` 时脚本也会先打印这份探测结果再退出（退出码 2），照着提示把目录传给 `--onebot` 即可。
- `--print snippet` / `--print helper`：脚本里已经生成好的**现成片段**（import 行、split 覆盖块、emoji 那一行、helper 全文），复制粘贴即可，不用读脚本源码；和 `--apply` 完全等价，只是手动贴。
- `--apply` 幂等且能补半截：已经打过一半（例如只加了 split 块、缺 emoji 标记或 `lib/guizhou-mood.js` 被删了）会只补缺的那部分，不重复插入；已完整打过则 `changed:false`、不写 `outbound.js`。

脚本做三件事（可重复跑，带 `guizhou-mood-patch:*` 标记识别，幂等）：

1. 写入 `<onebot>/lib/guizhou-mood.js`：
   - `readGuizhouMoodBehavior(file?)` → `{ reply, emoji, proactive, owner, ts }` 或 `null`
   - `applyGuizhouEmoji(text, emoji, index)` → 按上表规则处理文字气泡
   - `allowGuizhouProactive(behavior)` → `proactive === true`
2. 在 `<onebot>/lib/outbound.js` 的 `const split = normalizeReplySplit(this.ctx.config.replySplit);` 之后插入一段带标记的代码：读 behavior.json，把 `reply` 的 6 个字段按上表范围覆盖到 `split`。（如果本机 onebot 已有等价的本地补丁，两段同时存在只是重复赋同样的值，无害。）
3. 在发送每个文字气泡的那一行（`const text = bubble.replace(...).trim();`）改成 `applyGuizhouEmoji(原标题文本, __gzMoodEmoji, textCount)`，实现 `emoji` 档位 0/1/2 的发送行为。它只处理文本气泡，不碰 `[[sticker:…]]` 表情逻辑。

### outbound.js 结构不同 / 想手动接

如果脚本报「未找到 normalizeReplySplit 行」「未找到文字气泡行」等，说明你的 onebot 版本 `lib/outbound.js` 写法不一样，按下面手动加（**先跑 `--print snippet` / `--print helper` 拿现成片段**，直接照搬，不用翻脚本源码）：

```js
// outbound.js 顶部（已有 import 之后）
import { readGuizhouMoodBehavior, applyGuizhouEmoji } from './guizhou-mood.js';
```

```js
// 发送纯文本之前，拿到 split 之后
const __gzMood = readGuizhouMoodBehavior();
const __gzMoodEmoji = __gzMood ? __gzMood.emoji : 1;
if (__gzMood && __gzMood.reply) {
  const r = __gzMood.reply;
  if (Number.isFinite(Number(r.maxChars))) split.maxChars = Math.min(400, Math.max(20, Number(r.maxChars)));
  if (Number.isFinite(Number(r.maxBubbles))) split.maxBubbles = Math.min(9, Math.max(1, Number(r.maxBubbles)));
  if (Number.isFinite(Number(r.msPerChar))) split.msPerChar = Math.max(0, Number(r.msPerChar));
  if (Number.isFinite(Number(r.minDelayMs))) split.minDelayMs = Math.max(0, Number(r.minDelayMs));
  if (Number.isFinite(Number(r.maxDelayMs))) split.maxDelayMs = Math.max(0, Number(r.maxDelayMs));
  if (Number.isFinite(Number(r.firstDelayMs))) split.firstDelayMs = Math.max(0, Number(r.firstDelayMs));
}
```

```js
// 每个文字气泡要发时
const text = applyGuizhouEmoji(bubble.replace(/\[\[\s*sticker\s*[:：]\s*[^\]]*\]\]/gi, '').trim(), __gzMoodEmoji, textCount);
```

### proactive（主动开口）

dsh-onebot-qq 0.9.15 里没有「主动发没头没尾的一条消息」的发送入口，所以脚本只把规则放进 `lib/guizhou-mood.js` 的 `allowGuizhouProactive(behavior)`，**需要主动开口的那段调度（你那边或宿主的主动搭话逻辑）在开口前自己判断**：

```js
import { readGuizhouMoodBehavior, allowGuizhouProactive } from './guizhou-mood.js';
const behavior = readGuizhouMoodBehavior();
if (!allowGuizhouProactive(behavior)) return; // 黏人没到门槛 / 精力是困 / 情绪关了 / 文件读不到 → 不主动开口
// 否则按原来的主动开口流程发
```

鲸鱼工具箱侧这个字段的规则：`黏人 ≥ mood.proactiveClung`（默认 6）且精力不是「困」时为 `true`，其余情况 `false`；情绪总开关关掉或行为文件 `enabled:false` 时发送层也不用主动开口。

## 三、生效条件与回滚

- 改 onebot 文件后需要重载 onebot 插件（或重启 DSH）才生效；鲸鱼工具箱侧改情绪配置/事件会立刻重写 `behavior.json`，发送层下次发送即可读到（除非它缓存了文件）。
- 回滚：`node scripts/patch-onebot-mood.mjs --onebot <dir> --revert` 会从备份还原 `outbound.js` 并删掉生成的 `lib/guizhou-mood.js`；或手动把 `outbound.js.bak-guizhou-mood` 覆盖回去。
- 本项目没有在 live 环境运行该补丁；请先对着自己的目录看 dry-run 输出再 `--apply`。
- 如果你的 onebot 已经被手动打过同等补丁（`outbound.js` 里已有读 behavior.json 的代码、`lib/guizhou-mood.js` 已存在），不必强行 `--apply`：先 `--detect` 看 `patched/helper`，或 `--print snippet` 与现有代码对照合并即可（脚本的补丁带 `guizhou-mood-patch:*` 标记，只认自己的标记，不会覆盖你手写的版本）。
- `--detect` / `--print` / dry-run 都是只读；只有显式 `--onebot <目录> --apply` 或 `--revert` 才会写文件。
