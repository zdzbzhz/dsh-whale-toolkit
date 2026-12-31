# 桌宠（pet）· 0.2

桌宠把「AI 正在做什么」变成一只会看、会动的 Q 版小人：思考中、说话、用工具、等等。数据全本地，不额外开端口——SSE 挂在 DSH 自己的 webServer 上（`/dsh-whale-toolkit/pet/stream?follow=<会话>`，同源）；CORS 走白名单，只放行 `http://tauri.localhost` / `https://tauri.localhost` / `tauri://localhost`（桌面窗口用），其它网页来源不给跨域头。窗口程序默认不发布。

形象是**框架**：基础功能（事件流、气泡、状态机、命中、动效）都在，角色长什么样由**形象包**决定——不用改代码，放一个包就能换成自己的鱼/角色。

## 两种显示方式

1. **DSH 页内浮层**（`client.js` 的 `PetOverlay`，`shell.overlay` 槽）：右侧固定，可拖动；点击穿透可关；带思考泡/说话泡。只显示 `follow` 指定的会话（默认当前会话）及其子代理的事件。设置页「桌宠」页签：显示/隐藏、形态、大小（默认关）。
2. **独立桌面窗口**（可选，`whale-pet-window.exe`，Tauri）：由 `POST /api/pet/desktop/open` 拉起（参数 `--server <DSH origin> --follow <会话 id>`），`POST /api/pet/desktop/close` 关闭；`GET /api/pet/desktop` 查状态。窗口程序路径读环境变量 `WHALE_PET_WINDOW_EXE` 或 `config.pet.windowExe`；同一时间只留一个窗口，进程记在 `<dataDir>/pet-desktop.json`。**外壳源码与 exe 不在本仓库**，没有就只用页内浮层。

## 数据流

`ctx.on('agent/assistant-stream')` + `ctx.on('session/event')` → `src/services/pet-bridge.js` → 事件 `{t,type:'reasoning'|'text'|'tool'|'turn'|'user', agent, text?, name?, phase?, id?, parent?}` → `src/services/pet-hub.js`（内存扇出，保留最近 historySize 条，不落盘、不轮询）→ SSE。

路由（`src/ui/dsh-routes.js`，前缀 `/dsh-whale-toolkit`）：

| 路径 | 作用 |
|---|---|
| `GET /pet/stream?follow=<会话 id>` | SSE 长连接（保活看 `pet.keepAliveMs`） |
| `GET /pet/agents` | 当前可见的 agent 列表（调试） |
| `GET /pet/status` | `{enabled, clients, agents, history}` |
| `GET /pet/static/*` | 只读静态资源（内置 `web/pet/` + 用户形象包；`packs/index.json` 动态合并） |
| `GET /pet/packs` | 形象包诊断：哪些包能用、哪些校验没过（中文原因） |
| `GET /api/pet/packs` | 同上（设置接口，独立设置页也走这条） |
| `POST /api/pet/packs/refresh` | 强制重扫形象包目录（要 `x-guizhou-request: 1` 请求头） |
| `POST /api/pet/packs/template` | 在用户形象包目录里生成一份模板包（`createTemplatePack`，生成后自动重扫；要 `x-guizhou-request: 1`） |
| `POST /api/pet/packs/open-dir` | 打开用户形象包目录（只打开 registry 自己的 `userDir`，不接受请求里的路径） |
| `GET /api/pet/desktop` · `POST /api/pet/desktop/open` · `POST /api/pet/desktop/close` | 独立窗口状态/打开/关闭 |
| `POST /api/pet/interact` | 桌宠互动（戳 poke / 双击 double / 拖 drag）→ 记进情绪（`source: 'pet'`，同 owner 同动作 30 秒只记 1 条；要 `x-guizhou-request: 1`） |
| `POST /api/pet/say` | 桌宠输入框发一句话给指定会话（`{ text, sessionId?, mode? }`；`sessionId` 空则尽力取当前会话；要 `x-guizhou-request: 1`） |

---

# 手把手 DIY：做自己的桌宠形象

不用写代码。准备几张透明底 PNG，写一个 `pet.json`，放进目录，刷新页面就能在「设置 → 桌宠 → 形态」里选到它。校验规则以 `src/services/pet-packs.js` 的 `validatePetPack` 为准，`web/pet/packs/pet.schema.json` 供编辑器提示。

## 1. 包放哪儿

| 位置 | 说明 |
|---|---|
| `<dataDir>/pet-packs/<id>/pet.json` | **推荐，你自己放这里**。`<dataDir>` 默认是 `~/.dsh/guizhou`（Windows：`C:\Users\<你>\.dsh\guizhou`），也可以用环境变量 `GUIZHOU_DATA_DIR` 或配置 `dataDir` 改；想单独指明放包目录就设 `pet.userPacksDir`（相对路径按 dataDir 解析） |
| `web/pet/packs/<id>/pet.json` | 插件自带的内置包（`example` 示例）。**只读**，升级插件会被覆盖，别把自己的包放这里 |

优先级（从高到低）：**用户包（`<dataDir>/pet-packs/`） > 内置包（`web/pet/packs/`）**。

- 用户包和内置包 **同 `id`**：校验通过就**完全顶替**内置那份（`pet.json` 和图片都从用户目录读，缺的图不会回落到内置）。
- 用户包校验没过：**不进列表、也不顶替**同名内置包，内置 `example` 永远兜底可用；原因在诊断里（见第 10 节）。
- 用户目录里不是角色包的目录（没有 `pet.json`）会在诊断里报出来；不想被扫到就把目录名改成 `.` 开头。

## 2. 最小可用例子

目录：

```
<dataDir>/pet-packs/myfish/
├─ pet.json
└─ assets/
   └─ base.png      ← 512×512 透明底 PNG，整只角色
```

`pet.json`（一张图就能跑：`default` 表情直接指向底图）：

```json
{
  "schema": "whale-pet-pack/1",
  "id": "myfish",
  "name": "我的鱼",
  "canvas": { "w": 512, "h": 512 },
  "layers": { "base": "assets/base.png" },
  "expressions": { "default": "assets/base.png" },
  "body": { "x": 96, "y": 80, "w": 320, "h": 400 }
}
```

- `id` 必须和目录名一致（小写字母/数字/`_`/`-`，字母或数字开头，最长 32 个字符）。
- `canvas` 是逻辑画布尺寸，建议正方形像素（64–4096）；窗口按这个比例缩放。
- 所有图片路径都**相对 `pet.json` 所在目录**；不允许绝对路径、网址、`..`。只收 png / jpg / jpeg / webp / gif。
- 想要编辑器提示：`"$schema"` 填 `pet.schema.json` 的本地路径/URL（只是提示用，不写也行）。
- 图片建议透明底、角色居中、四周留一点空；同一角色的所有图层用**同一个画布大小**，叠起来才不歪。

## 3. 表情 / 状态

`expressions` 是「表情名 → 图片」；`default` 必填。推荐多准备这些名字：`happy` / `angry` / `surprised` / `thinking` / `shy` / `sleepy` / `speechless`（名字规则：小写字母开头，小写字母/数字/下划线，最长 24 个字符；想要别的名字也行）。

`behavior.expressions` 把「行为状态」映射到表情名：

```json
"expressions": {
  "default": "assets/face_default.png",
  "happy": "assets/face_happy.png",
  "thinking": "assets/face_thinking.png",
  "sleepy": "assets/face_sleepy.png"
},
"behavior": {
  "idleSleepMs": 180000,
  "expressions": {
    "idle": "default",
    "thinking": "thinking",
    "happy": "happy",
    "surprised": "default",
    "sleepy": "sleepy",
    "tool": "thinking"
  }
}
```

行为状态和事件的关系：思考（reasoning）→ `thinking`；说话（text）→ `happy` + 说话泡；调用工具 → `tool`；一段时间没事件（`idleSleepMs`）→ `sleepy`；空闲 → `idle`。映射里指向的表情不存在时会自动回落到 `default`（校验只给提示，不拦）。

- 表情图是叠在 `base` 上的**整张画布**（或对象写法自己给 `x/y/w/h`）；如果表情图只画了五官，`base` 就别画五官。
- 不想换表情（静态皮肤）：`expressions` 只留 `default`，`behavior` 可以整段不写。

## 4. 图层、左右手、桌面层

`layers` 可用字段（叠放顺序固定 `base → 表情层 → handLeft → handRight`；`desk` 单独固定渲染、不跟角色晃）：

| 字段 | 说明 |
|---|---|
| `base` | **必填**，底图/身体 |
| `handLeft` / `handRight` | 左手/右鳍。可写字符串路径，或 `{ "src": "...", "x":0, "y":0, "w":1392, "h":1200, "pressedSrc": "按下时的图", "pressedOffset": { "x":0, "y":12 } }` |
| `desk` | 桌面/键盘等固定摆件，只晃角色本体 |

图层写对象时 `x/y/w/h` 是它在画布里的矩形；**`w/h` 尽量等于图片原始像素（或同比例）**，比例差超过 2% 会提示「显示时会被拉伸」（只是提示，不拦）。

## 5. 气泡锚点（body / bubble / speech）

- `body: {x,y,w,h}`：角色本体框（画布坐标）。思考泡/说话泡默认**锚在它头顶正上方**，不随画布大小漂。不写就用 `base` 图层的矩形。
- `bubble`（思考泡，reasoning/tool 事件）/ `speech`（说话泡，text 事件）：可整体不写，用内置默认样式。写了可覆盖：

```json
"bubble": {
  "x": 436, "y": 30, "w": 520, "h": 300,
  "background": "#ffffff", "borderColor": "#7aa8e8", "borderWidth": 4, "radius": 28,
  "titleColor": "#2b3a55", "textColor": "#3a4a60",
  "titleSize": 40, "fontSize": 32, "lineHeight": 1.4,
  "padding": "20px 30px 16px", "maxChars": 3000, "holdMs": 2600,
  "shadow": "0 6px 18px rgba(90, 140, 200, 0.18)",
  "tail": { "x": 230, "w": 56, "h": 44, "fill": "#ffffff", "stroke": "#7aa8e8", "strokeWidth": 4 }
},
"speech": {
  "x": 1040, "y": 50, "w": 300, "maxH": 300,
  "background": "#ffffff", "borderColor": "#a9d5c4", "borderWidth": 3, "radius": 24,
  "textColor": "#33474a", "fontSize": 30, "lineHeight": 1.4,
  "padding": "14px 20px", "maxChars": 90, "holdMs": 4200,
  "shadow": "0 4px 14px rgba(90, 150, 140, 0.16)"
}
```

颜色只收 `#rgb/#rrggbb(#rrggbbaa)`、`rgb(...)`/`rgba(...)` 或颜色名；`padding` / `shadow` 里不能出现 `; { } < > url(`。不改样式也可以，`bubble`/`speech` 整段删掉即可。

## 6. 命中区（点哪儿算点到它）

不写 `hit`：客户端按 `base` 图的**不透明像素**自动生成轮廓命中（透明处点穿），所以透明底最重要。

想手动指定就写 `hit`（画布坐标，`x/y ≥ 0`、`w/h > 0`，不能超出画布）：

```json
"hit": { "x": 120, "y": 90, "w": 270, "h": 400 }
```

多个矩形（比如带尾巴、带帽子）：

```json
"hit": { "rects": [ { "x": 120, "y": 90, "w": 270, "h": 300 }, { "x": 60, "y": 300, "w": 120, "h": 110 } ] }
```

写了 `hit` 就只用这几个矩形（不再读像素）；写错了会报错并说明哪一项不对。`hit` 是给手写/轮廓命中留的正式字段。

## 7. 可选动效（motion）

```json
"motion": {
  "enabled": true,
  "breathe": true, "sway": true, "talk": true, "think": true,
  "tool": true, "sleep": true, "poke": true, "jump": true,
  "speed": 1, "amplitude": 1
}
```

| 字段 | 说明 |
|---|---|
| `enabled` | 总开关，`false` = 全不动 |
| `breathe` / `sway` / `talk` / `think` / `tool` / `sleep` / `poke` / `jump` | 布尔，要不要播对应动效（待机呼吸/轻摆、说话/思考/工具时晃动、困了起伏、单击/双击弹跳） |
| `speed` | 速度倍率 0.25–4（1 = 原速） |
| `amplitude` | 幅度倍率 0–2（1 = 原幅度，0 = 不动） |

说明：页内浮层目前的动效是内置 CSS（呼吸/摆动/说话/思考/工具/困/弹跳）；`motion` 字段已进格式与校验、原样随包保留，供渲染端按需读取（不写就是全部按默认开）。写了不会报错，旧渲染器会忽略。

## 8. 可选：清晰度小图与缩放

- `sprites`: `{ "assets/base.png": "sprites/base.png", ... }`——原图 → 预先缩小的小图（2× 显示宽度，LANCZOS 缩小更清晰）。不写、或不列某张图就用原图；写了映射但文件不存在会报错。
- `displayScale`: 0.4–2.5，相对设置里的「小/中/大」再整体缩放（不写 = 1）。
- `copyright` / `license` / `credits`：版权/许可/致谢（字符串，可随意写）。

## 9. 字段总表

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | 否 | 只支持 `"whale-pet-pack/1"`（不写按它处理） |
| `id` | **是** | 角色包 id，小写字母/数字/`_`/`-`，必须等于目录名 |
| `name` | **是** | 显示名（设置页/右键菜单里显示） |
| `author` / `version` / `description` | 否 | 作者 / 版本 / 说明（字符串） |
| `canvas` | **是** | `{ "w": 64–4096 整数, "h": 64–4096 整数 }` 逻辑画布 |
| `layers` | **是** | 至少 `base`；可加 `handLeft` / `handRight` / `desk` |
| `expressions` | **是** | 至少 `default`；表情名 → 图片（路径或 `{src,x,y,w,h}`） |
| `behavior` | 否 | `{ "idleSleepMs": 毫秒, "expressions": { 状态: 表情名 } }` |
| `body` | 否 | `{x,y,w,h}` 角色本体框，气泡锚点；不写用 base 矩形 |
| `hit` | 否 | `{x,y,w,h}` 或 `{rects:[{x,y,w,h},...]}` 命中区；不写自动轮廓 |
| `motion` | 否 | 动效开关/倍率（见第 7 节） |
| `bubble` / `speech` | 否 | 思考泡/说话泡样式与位置（见第 5 节） |
| `sprites` | 否 | `{ 原图路径: 小图路径 }` |
| `displayScale` | 否 | 0.4–2.5，默认 1 |
| `voice` | 否 | 预留，当前窗口不播语音 |
| `reactions` | 否 | 点击交互：`expr`（字段名→表情名）+ `lines`（类别→台词数组），见第 12 节 |

旧写法（`expressions` 用字符串、`layers.base` 用字符串等）都兼容。

## 10. 怎么刷新 / 怎么看诊断

- **不用重启**。存好文件后刷新 DSH 页面（或切到「设置 → 桌宠」再切回来），列表会重新拉 `packs/index.json`（`cache: no-store`）。
- 服务端每次请求 `index.json` / 包文件前都会比对目录指纹（包目录、`pet.json` 的 mtime/size、目录列表），变了自动重扫；新增包、改 `name`、删包都不用管缓存。
- 看诊断（哪个包能用、哪个包为什么不能用、哪些只是提示）：

  ```
  GET http://127.0.0.1:<DSH端口>/dsh-whale-toolkit/pet/packs
  ```

  返回 `{ default, counts:{builtin,user,total,invalid}, packs:[...], errors:[{source,id,errors}], warnings:[...], dirs:{builtin,user} }`。

- 强制重扫（指纹没变但你就是想重读一遍）：

  ```
  POST http://127.0.0.1:<DSH端口>/dsh-whale-toolkit/api/pet/packs/refresh
  Header: x-guizhou-request: 1
  ```

## 11. 常见错误对照

| 诊断里看到 | 原因 | 怎么办 |
|---|---|---|
| 设置页里根本看不到你的包 | 放错位置 / 目录里没 `pet.json` / 校验没过 | 确认是 `<dataDir>/pet-packs/<id>/pet.json`；看 `/pet/packs` 的 `errors` |
| `「xxx」目录里没有 pet.json` | 目录层级不对（多套/少套了一层） | 每个 `<id>/` 目录里直接放 `pet.json` 和 `assets/` |
| `缺 name（显示名…）` / `缺 canvas…` / `缺 layers（…）` / `缺 expressions（…）` | 顶层必填字段没写 | 按第 9 节补齐 |
| `缺 layers.base（…）` / `缺 expressions.default（…）` | 图层对象里缺 `base` / 表情表缺 `default` | 各给一张图片 |
| `id 必须和目录名一致` | 目录叫 A，`pet.json` 里写 B | 改成一样 |
| `缺少图片文件 —— assets/xxx.png` | 路径拼错/大小写不对/图没放进去 | 文件名和路径逐一核对（含扩展名） |
| `图片打不开或格式不支持` | 文件不是图片，或不是 png/jpg/webp/gif（比如把 SVG/PSD 改了后缀） | 重新导出成 PNG |
| `图片路径不合法` | 写了绝对路径、`http://...` 或带 `..` | 改成相对 `pet.json` 的路径，例如 `assets/base.png` |
| `宽高比不一致…会被拉伸`（提示） | 对象图层的 `w/h` 和图片真实尺寸比例不同 | 把 `w/h` 改成图片原始像素，或按原比例 |
| `behavior.expressions.tool 指向的表情「nope」不存在`（提示） | 映射到没定义的表情名 | 补上这个表情，或改成已存在的（否则回落 `default`） |
| `hit 的 w/h 必须大于 0` / `hit 超出了画布` | 命中区写错 | 改成画布内的正矩形；不写 `hit` 就用自动轮廓 |
| `motion.speed 必须是 0.25–4` / `motion.enabled 必须是 true 或 false` | 动效字段类型/范围不对 | 按第 7 节改 |
| `sprites["assets/base.png"] 的缩略图：缺少图片文件` | 写了映射但小图没生成 | 补上小图，或删掉那条映射 |
| 改了图但画面没变 | 浏览器缓存 / 没刷新页面 | 刷新页面；仍不对就强制重扫（第 10 节） |
| `reactions 必须是对象…` / `reactions.lines.poke 最多 30 句` / `reactions.expr.poke 指向的表情「nope」不存在`（提示） | `reactions` 写法不对，或表情名没在 `expressions` 里定义 | 按第 12 节改；表情名用 `expressions` 里有的（没有就回落 `default`） |

注意：公开版只带 `example`；私用形象包（明确写「未开放再分发」的）不要跟公开版一起发。

## 12. 点击交互（reactions）

可选字段（2026-12-31 加）。页内浮层里戳、双击、拖桌宠时，渲染端按 `reactions` 换表情、冒台词，同时把这次互动发到 `POST /api/pet/interact` 记进情绪。不写这段就全部走内置默认。

```json
"reactions": {
  "expr": { "poke": "happy", "shy": "shy", "angry": "angry", "dead": "sleepy", "double": "surprised", "drag": "surprised", "wake": "surprised" },
  "lines": {
    "poke": ["别戳啦", "好痒"],
    "pokeHead": ["头发要被你弄乱了"],
    "pokeTail": ["尾巴不许碰！"],
    "shy": ["再戳我要脸红了…"],
    "angry": ["再戳我生气了！"],
    "dead": ["……"],
    "double": ["想跟我说什么？"]
  }
}
```

页内浮层实际读取的键（写错不报错，只是读不到、走内置默认）：

- `expr`：`poke`（普通戳）、`shy`（害羞）、`angry`（炸毛）、`dead`（装死）、`double`（双击）、`drag`（拖动松手）、`wake`（被点醒）。
- `lines`：`poke`、`pokeHead`、`pokeFace`、`pokeBody`、`pokeTail`（按部位）、`tired`（精力=困时的普通戳）、`shy`、`angry`、`dead`、`wake`、`double`（也是输入框 placeholder）、`drag`、`sayWait`（发话成功后那句）、`sayDone`（预留）。

点击交互规则（页内浮层）：连击窗口 2.5 秒、冷却 0.5 秒；1–2 下普通戳、3–4 下害羞、5–6 下炸毛、≥7 下装死（表情 sleepy 回「……」，10 秒内点一下叫醒）；情绪影响：炸毛≥6 炸毛门槛 5→4，害羞或黏人≥6 害羞门槛 3→2，energy=困 装死门槛 7→5 且普通戳走 `tired` 池，开心≥6 普通戳表情偏 happy；情绪读 `GET /api/mood` 的 `state.values` + `state.energy`，缓存 25 秒，拿不到走默认。双击除跳一下外还会在桌宠旁弹一个小输入框（Enter 提交 / Esc 取消），提交调 `POST /api/pet/say` 发一句话给当前跟随的会话。

| 字段 | 说明 |
|---|---|
| `expr` | 对象：互动字段名 → `expressions` 里的表情名。右边必须是在 `expressions` 里定义过的表情；没定义只给提示（不拦），渲染时回落到 `default`。字段名只能字母开头，只含字母/数字/下划线/短横线，最长 32 个字符 |
| `lines` | 对象：类别 → 台词数组。类别名只能小写字母、数字、下划线，最长 32 个字符；每类最多 30 句；每句最多 200 字。不合法在诊断里报中文错 |

- `expr` 的键名、`lines` 的类别名到底取哪些（例如 `poke` / `pokeHead` / `double` / `drag`），以渲染端实现为准——页内浮层在 `client.js` 的 `PetOverlay`；写错的键不会报错，就是不会被读到。服务端校验只管类型/数量/字数/类别名格式，只做浅校验。
- 校验不改写原文件：前端拿到的 `/pet/static/packs/<id>/pet.json` 就是磁盘上那份原样内容（`reactions` 随包原样发给前端）。
- 互动写成情绪事件（`source: 'pet'`；`cue` 不填；`mood.record` 的 `action: 'event'`）：

  | 动作 | 条件 | 情绪 | 轻重 |
  |---|---|---|---|
  | poke | 连击 1–2，戳在头/脸 | 害羞 | 小事 |
  | poke | 连击 1–2，戳在身上 | 开心 | 小事 |
  | poke | 连击 1–2，戳在尾巴 | 炸毛 | 小事 |
  | poke | 连击 1–2，其它部位 | 好奇 | 小事 |
  | poke | 连击 3–4 | 害羞 | 大事 |
  | poke | 连击 ≥5 | 炸毛 | 大事 |
  | double | — | 开心 | 小事 |
  | drag | — | 委屈 | 小事 |
  | hover | — | 不记 | — |

- 防刷：同 owner 同一个动作 30 秒内只记 1 条（内存里记时间，不查库）；窗口内再来同动作不记、但还是回 state；过了 30 秒窗口才能再记。事件文案相同（同动作+同部位+同连击档）时 mood 自己也会去重。
- 请求：`POST /api/pet/interact`，JSON `{ action, streak, region: 'head'|'body'|'tail'|'other', sessionId?, ownerId? }`，要 `x-guizhou-request: 1`。返回 `{ recorded, reason?, emotion?, intensity?, event?, state? }`（`reason` 在没记时给原因）；`state` 是裁过的情绪状态（`enabled / energy / primary / secondary / active`）。情绪模块没开时返回 `{ recorded:false, reason:'情绪模块未启用' }`（不报错）。
- 输入框发话：`POST /api/pet/say`，JSON `{ text, sessionId?, mode?: 'queue'|'steer' }`（`text` trim 后 1–2000 字）。`sessionId` 有就用；空的话服务端尽力从宿主 `sessionController.list` 取当前会话（非子代理、非空白，优先正在跑的，否则最近更新的；取不到就报 `没有指定会话（缺少 sessionId）`）。0.2 没有会话登记表，不校验目标白名单。成功 `{ ok:true, sessionId, mode, requestId, accepted }`；宿主没有 `sessionController.prompt` → `{ ok:false, error:'宿主不支持往会话发消息（sessionController.prompt 不可用）' }`。

## 配置

`config-manifest.js` 里与 pet 相关的键：

| 键 | 默认 | 说明 |
|---|---|---|
| `pet.enabled` | `true` | 桌宠事件服务（需重启生效） |
| `pet.keepAliveMs` | `25000` | SSE 保活间隔（ms） |
| `pet.historySize` | `50` | hub 保留最近事件数 |
| `pet.windowExe` | `''` | 独立桌面窗口 exe 路径（或 `WHALE_PET_WINDOW_EXE` 环境变量） |
| `pet.userPacksDir` | `''` | DIY 角色包目录；留空 = `<dataDir>/pet-packs`，相对路径按 `dataDir` 解析 |
| `modules.pet.enabled` | `true` | 内置模块开关（设置「功能」页签的真开关，与其它功能同源）：关掉后 pet 模块停用，`/pet/stream` 503「桌宠模块未启用」、`/pet/agents` 为空、`POST /api/pet/desktop/open` 被拒、页内浮层隐藏（刷新页面后生效）；`config.json` 跟着变，重启保持 |

## 已知限制

- 页内浮层与独立窗口共用一个 SSE hub，但**窗口自带渲染**（`whale-pet/window`，不在本仓库），其形象包字段更新与页内不一定同步（用户 DIY 包的读取在服务端，两个端都走同一套 `/pet/static`）。
- 形象包是静态图 + CSS 动画（呼吸/倾斜/摆动/表情淡入），不是实时 3D；`motion` 字段目前只做了校验/保留，页内浮层仍按内置 CSS 动效播放；`sprites` 预缩放要在包内自带（不写就用原图）。
- 页面未打开时事件只留最近 historySize 条；`follow` 之外的事件不推。
- 独立窗口 exe 仅 Windows；路径不对时 `POST /api/pet/desktop/open` 返回明确错误。
- 校验是轻量的文件头/结构检查（不解析像素）：坏图能认出来，但透明区域是否干净、图片是否真的是角色，得你自己看一眼。
