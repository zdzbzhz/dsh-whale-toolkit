# 向量（embedding）配置指南 · 让记忆真实化的「同义改写」搭得上

记忆真实化（`memory.truth`）和记忆检索会用向量来判断「意思像不像」。
默认什么都不配 = **local-hash**（本地词面哈希），只是词面哈希、不理解同义；
配了**真 embedding**（Ollama 或 OpenAI 兼容服务）后，同义改写才搭得上。

> 设置在哪：设置页「参数」→「**向量来源（embedding）**」一块（DSH 内嵌面板和独立设置页 `http://127.0.0.1:4390/` 同一套字段，来自 `src/config-manifest.js`）。
> 改完点「保存向量设置」/「保存参数」，**保存即生效，不用重启**。

## 一、三个来源选项

| 向量来源（`embeddings.provider`） | 说明 | 要不要联网 | 语义 |
| --- | --- | --- | --- |
| `none`（不选） | 总开关开着时按 **local-hash** 兜底 | 不联网 | 只是词面哈希 |
| `local-hash` | 本地词面哈希（`hashEmbed`，不调模型） | 不联网 | 不是真语义 |
| `ollama` | 本机 Ollama 服务的 `/api/embed` | 只连本机 | 真语义 |
| `openai` | 任何 OpenAI 兼容的 `/v1/embeddings`（远程接口，或本机的同格式服务） | 看地址 | 真语义 |

**总开关**：`embeddings.enabled`（设置页叫「**向量检索（真语义）**」）。
- 开 = 用向量；来源选 ollama / openai 才占本机显存 / CPU（local-hash 不联网、不占显存）。
- 关 = **不调用任何 embedding 模型 / 本地哈希**：不占本机显存 / CPU，记忆检索和记忆真实化都按字面 / 关键词走。不需要时或想省资源时可手动关闭。
- 保存即生效（宿主热重建 embedder），不用重启。

## 二、模型对比（按需选一个）

| 模型 | 体积（约） | 向量维度 | 说明 |
| --- | --- | --- | --- |
| **bge-small-zh-v1.5**（推荐） | **~96 MB** | **512** | 中文小模型，CPU 能跑、快；本机已装这个 |
| bge-m3 | ~1.2 GB | 1024 | 多语言、长文本更强，体积大、CPU 慢一些 |
| nomic-embed-text | ~274 MB | 768 | 英文为主，Ollama 官方库直接 pull |
| OpenAI 兼容远程接口 | 看服务商 | 看模型 | 不用本机资源；要地址、模型名，多数要 API Key |

维度值（`embeddings.dim`）在 local-hash 下决定哈希向量长度；真模型的向量维度由模型返回决定，这个字段只进缓存 key
（`truth-vec-cache.json` 的 key 是 `provider|dim|sha1(text)`）。**换模型时：改维度 → 删掉 `<dataDir>/truth-vec-cache.json` → 重新「建向量索引」**，否则旧向量会被复用。

## 三、安装方式

### 方式 A：本机 OpenAI 兼容服务（最省事）

准备一个 embedding-service 目录（权重来自 ModelScope 的 `BAAI/bge-small-zh-v1.5`，`model.safetensors` 约 95.8 MB），放到任意位置，下面用 `<embedding-service>` 指代该目录。

```powershell
# 启动（默认 127.0.0.1:8790，CPU；--Device cuda 可切显卡，--IdleUnload 秒 空闲卸载，0=不卸载）
powershell -ExecutionPolicy Bypass -File "<embedding-service>\start-embedding.ps1"
# 停止
powershell -ExecutionPolicy Bypass -File "<embedding-service>\stop-embedding.ps1"
```

- 用一个装好依赖的 python 环境（例如 ComfyUI 自带的 python），路径按自己的环境填。
- 不用改系统设置、不建计划任务、不设开机自启；只起一个用户态 python 进程（pid 写在 `embed-server.pid`，日志 `embed-server.log`）。
- 空闲卸载：默认 600 秒没请求就释放模型，下次请求自动重新加载；彻底释放内存就 `stop-embedding.ps1`。
- 接口：`POST /v1/embeddings`（OpenAI 兼容）、`POST /api/embed`（Ollama 兼容）、`GET /health`。

**设置里怎么填**（本机服务）：

| 字段 | 填什么 |
| --- | --- |
| 向量检索（真语义） | 开 |
| 向量来源 | `OpenAI 兼容（/v1/embeddings，远程或本机服务）` |
| 地址 URL | `http://127.0.0.1:8790/v1` |
| 模型名 | `bge-small-zh-v1.5` |
| API Key | 留空 |
| 向量维度 | `512`（只进缓存 key；真向量维度按模型返回） |

### 方式 B：Ollama

1. 安装 Ollama（官网 ollama.com 下载安装器；装完它自己跑一个本机服务，默认 `http://127.0.0.1:11434`）。
2. 拉模型：
   ```powershell
   ollama pull bge-m3          # ~1.2 GB，1024 维
   ollama pull nomic-embed-text # ~274 MB，768 维
   # bge-small-zh-v1.5 不在官方库里，需要自己用 Modelfile 导入（以 Ollama 文档为准）；不想折腾就用方式 A
   ```
3. 设置里填：向量来源 = `Ollama（本地 embedding 服务 /api/embed）`；地址 URL = `http://127.0.0.1:11434`（留空就是它）；模型名 = 你 pull 的名字（如 `bge-m3`）；维度按上表改（缓存 key 用）；API Key 留空。

### 方式 C：OpenAI 兼容远程接口

设置里填：向量来源 = `OpenAI 兼容`；地址 URL = 服务商的 `.../v1`；模型名 = 服务端接受的 model；API Key = 你的 key（本机服务留空）。
维度按该模型实际维度填（或先开总开关点「检测」看返回维度）。

## 四、怎么验证

1. 设置页「向量来源（embedding）」 → 点「**检测（按已保存配置）**」→ 会真发一条文本（`POST /api/embeddings/test`），回报：来源 / 模型 / 维度 / 耗时（ms）。
   - 总开关关着时按钮禁用、接口直接报「向量检索没开」。
2. 或者命令行（本机服务）：
   ```powershell
   Invoke-RestMethod -Uri http://127.0.0.1:8790/v1/embeddings -Method Post -ContentType 'application/json' -Body '{"model":"bge-small-zh-v1.5","input":"今天天气不错"}'
   # → data[0].embedding 长度 512
   ```
3. 记忆页 / 调试：点「建向量索引（前 50 条）」（`POST /api/memory/embed`）建好后，检索会融合向量相似度。

## 五、实测记录（2026-12-31，本机 CPU：i5-14600KF）

- 模型：`bge-small-zh-v1.5`，`model.safetensors` 95,827,648 字节（~91.4 MiB），512 维，L2 归一化（BGE 用 CLS pooling）。
- 启动加载（CPU）：约 4.5 秒（第二次在系统缓存里约 1.6 秒）。
- 单条短文本 embed（服务端算的时间）：约 7 ms；首次含 HTTP 握手总共约 85 ms。
- 同时送 3 条：约 48 ms。
- 进程内存：torch 运行时 + 模型约 840 MB（CPU 模式，不占显存）；`--Device cuda` 时模型在显卡上只占不到 1 GB。
- 空闲卸载：`--IdleUnload 4` 实测 12 秒后 `/health` 的 `loaded=false`，下次请求自动重载并返回 512 维。
- 相似度基线提示：bge-small 中文短句之间余弦普遍偏高（无关的日常短句也可能 0.95+，同文 1.0、代码 vs 中文约 0.39）。
  真向量的阈值和 local-hash 不是一套，`embeddings.minScore` 等参数按实际数据调；宁可调高一点，避免「沾边就算命中」。

## 六、配置字段速查

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `embeddings.enabled` | `false` | 总开关；关 = 不调任何 embedding 模型 / 本地哈希，纯字面 |
| `embeddings.provider` | `none` | `none` / `local-hash` / `ollama` / `openai`；总开关开着时 `none` = local-hash 兜底 |
| `embeddings.endpoint` | 空 | Ollama 留空 = `http://127.0.0.1:11434`；OpenAI 兼容留空 = `http://127.0.0.1:8080/v1` |
| `embeddings.model` | 空 | 留空默认：Ollama=`nomic-embed-text`，OpenAI=`text-embedding-3-small` |
| `embeddings.apiKey` | 空 | 仅 OpenAI 兼容远程接口要填 |
| `embeddings.dim` | `256` | local-hash 向量长度；真模型只进缓存 key（bge-small-zh-v1.5=512） |
| `embeddings.vectorWeight` | `0.3` | 记忆检索里向量相似度的权重（0–1） |
| `embeddings.minScore` | `0.2` | 纯向量命中最低余弦相似度 |
| `embeddings.batchSize` | `16` | 一次送多少条去 embed |
| `embeddings.timeoutMs` | `15000` | 单次请求超时；失败 / 超时自动退回关键词检索，不报错 |

## 七、常见问题

- **点了检测提示「向量检索没开」**：总开关关着，或者刚改了配置还没保存。先保存再检测。
- **检测报 HTTP 500 / 超时**：本机服务没启动（`start-embedding.ps1`）、端口填错、或 Ollama 没 pull 对应模型。
- **换了模型但检索没变**：缓存 key 还是旧的——改 `embeddings.dim`，删 `<dataDir>/truth-vec-cache.json`，再重新「建向量索引」。
- **不想占资源**：设置里把「向量检索（真语义）」关掉并保存（即时生效，纯字面继续可用）；本机服务可以 `stop-embedding.ps1`；Ollama 空闲会自动卸载。
