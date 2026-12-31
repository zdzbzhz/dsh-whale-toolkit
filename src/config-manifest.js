/**
 * 配置清单（单一来源）：默认值、归一化规则、可编辑键、UI 设置项、模块 configSchema 都从这一份派生。
 *
 * 条目字段：
 *   key        点分路径
 *   type       boolOn | boolOff | int | num | str | strFallback | enum | raw
 *   def        默认值
 *   min/max    数值范围（int/num）
 *   values     枚举取值（enum）
 *   editable   允许设置页写入（config.json 白名单）
 *   label      设置项显示名（client 面板）
 *   pageLabel  独立设置页里若想用不同文案可给
 *   ui         是否显示在 client 面板的「参数」页
 *   page       是否显示在独立设置页的「参数」页
 *   restart    改动需要重启才生效（UI 文案自己带「需重启生效」，这里也标出来）
 *   hint       字段下方的一句说明（设置页展示，可选）
 *   valueLabels enum 的取值中文名（设置页下拉用，可选）
 */
const e = (key, type, def, extra = {}) => ({ key, type, def, ...extra });

const num = (key, def, min, max, extra = {}) => e(key, 'num', def, { min, max, ...extra });
const int = (key, def, min, max, extra = {}) => e(key, 'int', def, { min, max, ...extra });
const flag = (key, def, extra = {}) => e(key, def ? 'boolOn' : 'boolOff', def, extra);
const raw = (key, def, extra = {}) => e(key, 'raw', def, extra);
const str = (key, def, extra = {}) => e(key, 'str', def, extra);

export const CONFIG_MANIFEST = [
  raw('dataDir', ''),
  raw('ownerId', 'local', { editable: true }),
  raw('ownerMap', {}, { editable: true }),

  /* -------- persona -------- */
  flag('persona.inject', true, { editable: true, label: '注入人格核心', ui: true }),
  raw('persona.order', -500),
  int('persona.maxChars', 12000, 200, 60000, { editable: true, label: '人格核心注入上限', ui: true, page: true }),
  flag('persona.skipSubagents', true, { editable: true }),
  raw('persona.defaultId', 'default'),
  flag('persona.allowAiEdit', true, { editable: true, label: '允许 AI 改卡', ui: true, page: true }),
  int('persona.soulMaxBytes', 65536, 1024, 1048576),
  raw('persona.memoryDisabledCards', []),
  raw('persona.names.userPronoun', 'ta', { editable: true, label: '用户代词（ta/她/他）', pageLabel: '用户代词', ui: true, page: true }),
  raw('persona.names.selfPronoun', '我', { editable: true, label: 'AI 自称（我）', ui: true }),
  raw('persona.names.ownerName', '', { editable: true, label: '用户称呼（记忆里→你）', pageLabel: '用户称呼', ui: true, page: true }),
  raw('persona.names.selfName', '', { editable: true, label: 'AI 的名字（记忆里→自称）', pageLabel: 'AI 的名字', ui: true, page: true }),
  raw('persona.names.sessions', {}),
  flag('persona.names.replaceNames', true, { editable: true }),

  /* -------- recall（跨会话回忆/读回） -------- */
  flag('recall.enabled', true, { editable: true, label: '回忆注入', ui: true, page: true }),
  int('recall.maxSnippets', 4, 1, 8, { editable: true, label: '最多段数', ui: true, page: true }),
  int('recall.maxSnippetChars', 200, 40, 400, { editable: true, label: '每段最多字数', ui: true, page: true }),
  int('recall.maxTotalChars', 1200, 200, 4000, { editable: true, label: '回忆总预算', ui: true, page: true }),
  int('recall.minQueryChars', 6, 2, 40, { editable: true, label: '查询最少字数', ui: true, page: true }),
  int('recall.topK', 20, 5, 60, { editable: true, label: '候选 topK', ui: true, page: true }),
  int('recall.halfLifeDays', 45, 1, 3650, { editable: true, label: '时间衰减半衰期（天）', ui: true }),
  num('recall.timeFloor', 0.5, 0, 1, { editable: true, label: '时间权重下限', ui: true }),
  raw('recall.order', 900),
  flag('recall.skipSubagents', true, { editable: true, label: '子会话不注入', ui: true }),
  // 默认 false：群聊默认并入主 owner（ownerId，默认 local）参与注入与读回，不必手动配 ownerMap；
  // 想把某个群隔离开（独立 owner），在 ownerMap["qq-group:<群号>"] 里显式映射到另一个 owner。
  flag('recall.skipGroupSessions', false, { editable: true, label: '群聊不注入', ui: true }),
  raw('recall.excludeCurrentSession', true),
  int('recall.readbackMaxChars', 4600, 500, 20000, { editable: true, label: '新会话读回上限', ui: true, page: true }),
  flag('recall.firstTurnReadback', true, { editable: true, label: '新会话读回开关', ui: true }),
  int('recall.cacheTtlMs', 1500, 0, 60000),
  flag('recall.readbackToday', true, { editable: true, label: '读回带今天的流水', ui: true, page: true }),
  int('recall.readbackTodayChars', 1200, 100, 8000, { editable: true, label: '今天的流水字数', ui: true }),
  flag('recall.readbackDiary', true, { editable: true, label: '读回带日记最后几段', ui: true, page: true }),
  str('recall.readbackDiaryFile', '', { editable: true, label: '日记文件路径', ui: true }),
  int('recall.readbackDiarySections', 2, 1, 10, { editable: true, label: '日记取最后几段', ui: true }),
  flag('recall.readbackHotTopics', true, { editable: true, label: '读回带 topic 热度', ui: true }),
  flag('recall.readbackCoreRulesFull', false, { editable: true, label: '硬规矩输出整段', ui: true }),
  flag('recall.timeLine', true, { editable: true, label: '动态上下文带时间行', ui: true, page: true }),
  e('recall.timeZone', 'strFallback', 'Asia/Shanghai', { editable: true, label: '时区', ui: true }),
  flag('recall.livePresence', true, { editable: true, label: '别的会话在场', ui: true, page: true }),
  int('recall.liveWindowMinutes', 30, 1, 1440, { editable: true, label: '在场窗口（分钟）', ui: true }),
  int('recall.liveMaxSessions', 3, 1, 10, { editable: true, label: '在场最多会话数', ui: true }),
  flag('recall.todayDigest', false, { editable: true, label: '今日切片读回', ui: true, page: true }),
  int('recall.todayDigestChars', 1200, 200, 8000, { editable: true, label: '切片字数', ui: true }),
  raw('recall.todayDir', '', { editable: true, label: '今日切片目录（todayDir）', ui: true, page: true }),
  int('recall.circuitFailures', 5, 1, 50),
  int('recall.circuitCooldownMinutes', 10, 1, 1440),
  flag('recall.compactionRecall', true, { editable: true, label: '压缩后恢复主题', ui: true, page: true }),
  int('recall.compactionMaxTopics', 5, 1, 20, { editable: true, label: '压缩恢复最多主题数', ui: true }),
  raw('recall.logFile', ''),
  raw('recall.statusFile', ''),
  flag('recall.ruler.enabled', true, { editable: true, label: '说话尺 / 风格尺', ui: true }),
  int('recall.ruler.fragmentMin', 3, 1, 20),
  int('recall.ruler.wholeMin', 2, 1, 20),
  num('recall.ruler.entropyThreshold', 0.7, 0, 5),
  int('recall.ruler.neighborCap', 8, 2, 64),
  int('recall.ruler.sampleMin', 20, 1, 500),
  num('recall.ruler.queryGate', 0.8, 0, 10, { editable: true, label: '问句信息门槛', ui: true }),

  /* -------- memory -------- */
  flag('memory.injectIndex', true, { editable: true, label: '注入记忆索引', ui: true, page: true }),
  int('memory.indexMaxChars', 1200, 100, 8000, { editable: true, label: '索引字数上限', ui: true }),
  int('memory.archiveAfterDays', 180, 7, 3650, { editable: true, label: '归档天数', ui: true, page: true }),
  num('memory.dedupeSimilarity', 0.88, 0.5, 1, { editable: true, label: '去重相似度', ui: true, page: true }),
  int('memory.maxItemChars', 2000, 80, 20000, { editable: true, label: '单条记忆字数上限', ui: true }),
  raw('memory.maxTextForSearch', 4000),
  raw('memory.autoArchiveMinutes', 360),
  flag('memory.injectCore', true, { editable: true, label: '注入 core.md', ui: true, page: true }),
  int('memory.coreMaxChars', 8000, 200, 30000, { editable: true, label: 'core 注入上限', ui: true }),
  int('memory.coreMaxBytes', 65536, 1024, 1048576),
  int('memory.mdBackupKeep', 20, 1, 200),
  num('memory.hotWeight', 0.1, 0, 1, { editable: true, label: '热度权重（0–1）', ui: true, page: true }),
  int('memory.hotHalfLifeDays', 30, 1, 3650, { editable: true, label: '热度半衰期（天）', ui: true, page: true }),
  e('memory.indexPlacement', 'enum', 'context', { values: ['context', 'section'], editable: true, label: '主题索引位置（context / section）', ui: true, page: true }),
  e('memory.indexMode', 'enum', 'all', { values: ['all', 'recall'], editable: true, label: '索引模式（all / recall）', pageLabel: '索引模式（all/recall）', ui: true, page: true }),
  int('memory.topicRecallMax', 5, 1, 20, { editable: true, label: '按需召回主题数', ui: true }),
  int('memory.topicRecallChars', 1600, 200, 6000, { editable: true, label: '按需召回字数上限', ui: true }),
  flag('memory.truth', true, { editable: true, label: '记忆真实化（自动想起 + 没查到不许编）', pageLabel: '记忆真实化', ui: true, page: true }),
  int('memory.truthMaxChars', 800, 200, 2000, { editable: true, label: '自动回溯字数上限', ui: true, page: true }),
  raw('memory.sessionSwitch', { defaultOn: true, sessions: {} }, { editable: true }),
  flag('memory.sessionSwitch.defaultOn', true, { editable: true, label: '逐会话开关默认值', ui: true }),
  raw('memory.sessionSwitch.sessions', {}),

  /* -------- retrieval -------- */
  int('retrieval.chunkMinChars', 200, 40, 800, { editable: true, label: '切块下限', ui: true }),
  int('retrieval.chunkMaxChars', 400, 80, 1200, { editable: true, label: '切块上限', ui: true }),
  int('retrieval.queryMaxTerms', 24, 4, 64),
  num('retrieval.k1', 1.2, 0.1, 3, { editable: true, label: 'BM25 k1', ui: true }),
  num('retrieval.b', 0.75, 0, 1, { editable: true, label: 'BM25 b', ui: true }),
  int('retrieval.cacheTtlMs', 5000, 0, 60000),
  int('retrieval.minDf', 5, 1, 100, { editable: true, label: 'df 下限', ui: true, page: true }),
  num('retrieval.maxDfRatio', 0.15, 0.01, 1, { editable: true, label: 'df 上限比例', ui: true }),
  int('retrieval.minCoverage', 2, 1, 10, { editable: true, label: '最少命中词数', ui: true, page: true }),
  int('retrieval.maxTerms', 5, 1, 24, { editable: true, label: '最多查询词', ui: true, page: true }),

  /* -------- mood -------- */
  flag('mood.enabled', true, { editable: true, label: '情绪总开关', ui: true, page: true }),
  num('mood.threshold', 3, 0, 10, { editable: true, label: '情绪阈值（低于=0）', pageLabel: '情绪阈值', ui: true, page: true }),
  num('mood.primaryHigh', 7, 1, 10, { editable: true, label: '主情绪折半门槛', ui: true }),
  num('mood.decayPerHour', 1, 0, 10, { editable: true, label: '情绪每小时衰减', ui: true, page: true }),
  num('mood.sleepDrop', 0.3, 0, 1, { editable: true, label: '睡一觉掉多少（0–1）', pageLabel: '睡一觉掉多少', ui: true, page: true }),
  num('mood.sleepGapHours', 6, 1, 48, { editable: true, label: '多久算长时间无对话（小时）', ui: true }),
  num('mood.smallBase', 2, 0.5, 5, { editable: true, label: '小事基础增量', ui: true }),
  num('mood.bigBase', 4, 1, 10, { editable: true, label: '大事基础增量', ui: true }),
  raw('mood.max', 10),
  num('mood.clingThreshold', 6, 1, 10, { editable: true, label: '黏人放大门槛', ui: true }),
  num('mood.proactiveClung', 6, 1, 10, { editable: true, label: '主动开口门槛', ui: true }),
  flag('mood.memoryColor', true, { editable: true, label: '事件写进记忆（记忆上色）', pageLabel: '情绪写进记忆', ui: true, page: true }),
  e('mood.memoryTopic', 'strFallback', '情绪事', { editable: true, label: '情绪记忆 topic', ui: true }),
  num('mood.memoryWeight', 0.3, 0, 1, { editable: true, label: '情绪一致性检索权重', ui: true }),
  flag('mood.readback', false, { editable: true, label: '读回带「最近的事」（不带分）', pageLabel: '读回带「最近的事」', ui: true, page: true }),
  int('mood.readbackLimit', 4, 1, 20, { editable: true, label: '读回最多几条', ui: true }),
  int('mood.readbackChars', 300, 60, 4000, { editable: true, label: '读回字数上限', ui: true }),
  flag('mood.writeBehaviorFile', true, { editable: true, label: '写 behavior.json', ui: true }),
  e('mood.behaviorFile', 'strFallback', '', { editable: true, label: 'behavior.json 路径（空=默认）', ui: true }),
  int('mood.refreshMinutes', 5, 1, 1440, { editable: true, label: '行为文件刷新间隔（分钟）', ui: true }),
  flag('mood.auto.enabled', true, { editable: true, label: '自动记录情绪（每轮结束后台判断）', pageLabel: '自动记录情绪（每轮结束自动判断）', ui: true, page: true }),
  flag('mood.auto.useLlm', true, { editable: true, label: '自动情绪用模型判断（多花一点 token；关=规则兜底）', pageLabel: '自动情绪用模型判断（关=规则兜底）', ui: true, page: true }),
  int('mood.auto.maxPerDay', 20, 0, 200, { editable: true, label: '自动情绪每日最多记几条（0=不记）', pageLabel: '自动情绪每日上限（条/天）', ui: true, page: true }),
  int('mood.behavior.baseMaxChars', 90, 20, 400),
  int('mood.behavior.baseMaxBubbles', 4, 1, 9),
  num('mood.behavior.msPerChar', 200, 0, 5000),
  num('mood.behavior.minDelayMs', 900, 0, 600000),
  num('mood.behavior.maxDelayMs', 5500, 0, 600000),
  num('mood.behavior.firstDelayMs', 800, 0, 600000),

  /* -------- pet（桌宠） -------- */
  flag('pet.enabled', true, { editable: true, label: '桌宠事件服务', pageLabel: '桌宠事件服务', ui: true }),
  int('pet.keepAliveMs', 25000, 0, 3600000, { editable: true, label: '桌宠 SSE 保活间隔（ms）', ui: true }),
  int('pet.historySize', 50, 0, 500, { editable: true, label: '桌宠保留最近事件数', ui: true }),
  raw('pet.userPacksDir', '', { editable: true, page: true, label: '桌宠 DIY 角色包目录（留空 = <dataDir>/pet-packs；相对路径按 dataDir 解析）' }),

  /* -------- autoMemory -------- */
  flag('autoMemory.enabled', true, { editable: true, label: '自动记忆抽取', pageLabel: '自动记忆', ui: true, page: true }),
  int('autoMemory.dailyQuota', 8, 0, 100, { editable: true, label: '每日配额', ui: true, page: true }),
  flag('autoMemory.useLlm', true, { editable: true, label: '模型判断是否该记', ui: true, page: true }),
  int('autoMemory.maxPerTurn', 3, 0, 10),
  int('autoMemory.minChars', 4, 2, 100),
  int('autoMemory.maxInputChars', 4000, 200, 20000, { editable: true, label: '模型判断输入上限', ui: true }),

  /* -------- embeddings（真向量：Ollama / OpenAI 兼容；local-hash 只是词面哈希兜底） -------- */
  // 总开关：embeddings.enabled。关掉 → provider 实际是 none，不调用任何 embedding 模型/本地哈希。
  flag('embeddings.enabled', false, {
    editable: true,
    label: '向量检索（真语义）',
    pageLabel: '向量检索（真语义）',
    ui: true,
    page: true,
    hint: '总开关（保存即生效，不用重启）。打开后：来源选 ollama / OpenAI 兼容才占本机显存/CPU（local-hash 不联网、不占显存）；不需要时或想省资源时可手动关闭，关闭后不调用任何 embedding 模型，记忆检索和记忆真实化都按字面/关键词走。',
  }),
  e('embeddings.provider', 'enum', 'none', {
    values: ['none', 'local-hash', 'ollama', 'openai'],
    valueLabels: {
      none: '不选（开着总开关时按 local-hash 兜底）',
      'local-hash': 'local-hash（本地词面哈希，非语义）',
      ollama: 'Ollama（本地 embedding 服务 /api/embed）',
      openai: 'OpenAI 兼容（/v1/embeddings，远程或本机服务）',
    },
    editable: true,
    label: '向量来源',
    pageLabel: '向量来源',
    ui: true,
    page: true,
    hint: '不配 = local-hash，只是词面哈希、不理解同义；配了真 embedding（Ollama / OpenAI 兼容 + 地址 + 模型名）后，同义改写才搭得上。',
  }),
  raw('embeddings.endpoint', '', {
    editable: true,
    label: '地址 URL',
    pageLabel: '地址 URL',
    ui: true,
    page: true,
    hint: 'Ollama 留空默认 http://127.0.0.1:11434；OpenAI 兼容填到 /v1（例：http://127.0.0.1:8790/v1）。',
  }),
  raw('embeddings.model', '', {
    editable: true,
    label: '模型名',
    pageLabel: '模型名',
    ui: true,
    page: true,
    hint: 'Ollama 填 pull 下来的模型名（如 bge-small-zh-v1.5）；OpenAI 兼容填服务端接受的 model。留空默认：Ollama=nomic-embed-text，OpenAI=text-embedding-3-small。',
  }),
  raw('embeddings.apiKey', '', {
    editable: true,
    label: 'API Key',
    pageLabel: 'API Key',
    ui: true,
    page: true,
    hint: '只有 OpenAI 兼容的远程接口要填；本机服务 / Ollama 留空即可。',
  }),
  int('embeddings.dim', 256, 16, 4096, {
    editable: true,
    label: '向量维度',
    pageLabel: '向量维度',
    ui: true,
    page: true,
    hint: 'local-hash 用这个维度；真模型的向量维度由模型返回决定（这里只进缓存 key）：bge-small-zh-v1.5=512、bge-m3=1024、nomic-embed-text=768。换模型时改这里并删掉 <dataDir>/truth-vec-cache.json。',
  }),
  num('embeddings.vectorWeight', 0.3, 0, 1, { editable: true, label: '向量权重（0–1）', ui: true, page: true, hint: '记忆检索里向量相似度占多大权重（0=只看关键词）。' }),
  num('embeddings.minScore', 0.2, 0, 1, { editable: true, label: '向量最低相似度', ui: true, page: true, hint: '低于这个余弦相似度的纯向量命中不算（0–1）。' }),
  int('embeddings.batchSize', 16, 1, 128, { editable: true, label: '批量大小', pageLabel: '批量大小', ui: true, page: true, hint: '一次送多少条文本去 embed（建向量索引时用）。' }),
  int('embeddings.timeoutMs', 15000, 1000, 120000, { editable: true, label: '超时（毫秒）', pageLabel: '超时（毫秒）', ui: true, page: true, hint: '单次请求 embedding 服务的超时；超时/失败自动退回关键词检索，不报错。' }),

  /* -------- llm -------- */
  raw('llm.provider', '', { editable: true, label: '模型 provider（空=跟随宿主）', ui: true }),
  raw('llm.model', '', { editable: true, label: '模型 model（空=跟随宿主）', ui: true }),
  int('llm.maxTokens', 700, 64, 4000),
  num('llm.temperature', 0.1, 0, 2),
  flag('llm.autoExpand', true, { editable: true, label: '写记忆后自动扩词', ui: true }),

  /* -------- selfUpdate / backup / tools / privacy / modules / settingsUi -------- */
  flag('selfUpdate.enabled', true, { editable: true }),
  raw('selfUpdate.mode', 'none', { editable: true }),
  raw('selfUpdate.repo', ''),
  raw('selfUpdate.checkUrl', '', { editable: true }),
  raw('selfUpdate.command', '', { editable: true }),
  int('selfUpdate.timeoutMs', 60000, 1000, 600000),
  flag('backup.enabled', true),
  raw('backup.dir', ''),
  int('backup.dbKeep', 7, 1, 100),
  int('backup.intervalMinutes', 1440, 5, 10080),
  flag('tools.enabled', true, { editable: true, label: '模型工具', ui: true, page: true }),
  raw('privacy.blocklistFile', '', { editable: true }),
  raw('privacy.blocklistDates', [], { editable: true }),
  raw('privacy.blocklistSessions', [], { editable: true }),
  raw('modules.storage.enabled', true),
  raw('modules.persona.enabled', true),
  raw('modules.session.enabled', true),
  raw('modules.memory.enabled', true),
  raw('modules.retrieval.enabled', true),
  raw('modules.recall.enabled', true),
  raw('modules.tools.enabled', true),
  raw('modules.mood.enabled', true),
  raw('modules.orchestration.enabled', true),
  raw('modules.writing.enabled', true),
  raw('modules.parallel.enabled', true),
  raw('modules.pet.enabled', true),
  flag('settingsUi.enabled', true),
  raw('settingsUi.host', '127.0.0.1'),
  int('settingsUi.port', 4390, 0, 65535),
  raw('settingsUi.token', ''),
];

/** 模块 manifest 的 configSchema 里额外保留的、不在 app 级 DEFAULT_CONFIG 里的键。 */
export const MODULE_SCHEMA_EXTRA = {
  session: {
    readbackTurns: { type: 'number', default: 6 },
    readbackTodos: { type: 'number', default: 10 },
  },
  retrieval: {
    halfLifeDays: { type: 'number', default: 45 },
    timeFloor: { type: 'number', default: 0.5 },
  },
  // 编排增强（0.2）：并发 / 互审轮次 / 任务数 / 同时活跃的协作任务数上限（模块级 config，可写 modules.orchestration.config）
  orchestration: {
    maxParallel: { type: 'number', default: 3 },
    maxRounds: { type: 'number', default: 2 },
    maxTasks: { type: 'number', default: 20 },
    maxOpen: { type: 'number', default: 20 },
  },
};

/** 模块 id → app 配置段名。嵌套点分的键不进 configSchema（模块默认里没有它们的 schema，行为不变）。 */
const MODULE_SECTION = {
  persona: 'persona',
  retrieval: 'retrieval',
  memory: 'memory',
  recall: 'recall',
  tools: 'tools',
  mood: 'mood',
  'auto-memory': 'autoMemory',
  selfupdate: 'selfUpdate',
  pet: 'pet',
};

const SCHEMA_TYPE = { boolOn: 'boolean', boolOff: 'boolean', int: 'number', num: 'number', str: 'string', strFallback: 'string', enum: 'string', raw: 'string' };

/** 从清单派生某个模块的 configSchema（type/default）。 */
export function schemaForModule(moduleId) {
  const out = { ...(MODULE_SCHEMA_EXTRA[moduleId] ?? {}) };
  const section = MODULE_SECTION[moduleId];
  if (!section) return out;
  for (const entry of CONFIG_MANIFEST) {
    if (!entry.key.startsWith(`${section}.`)) continue;
    const rest = entry.key.slice(section.length + 1);
    if (rest.includes('.')) continue;
    out[rest] = { type: SCHEMA_TYPE[entry.type] || 'string', default: entry.def };
  }
  return out;
}

/** 设置页字段（panel=DSH 内嵌面板，page=独立本机页），由同一份清单派生。 */
export function settingsFields(kind = 'panel') {
  const flip = kind === 'page' ? 'page' : 'ui';
  return CONFIG_MANIFEST.filter((entry) => entry[flip])
    .map((entry) => ({
      key: entry.key,
      label: kind === 'page' && entry.pageLabel ? entry.pageLabel : entry.label || entry.key,
      type: entry.type === 'boolOn' || entry.type === 'boolOff' ? 'bool' : entry.type === 'int' || entry.type === 'num' ? 'num' : 'str',
      restart: !!entry.restart,
      hint: entry.hint || '',
      // enum 字段给下拉选项（中文名来自 valueLabels）；没有 valueLabels 就用原值
      ...(entry.type === 'enum'
        ? { choices: entry.values.map((value) => ({ value, label: (entry.valueLabels && entry.valueLabels[value]) || value })) }
        : {}),
    }));
}

/** 把清单里的 key 取出来（不依赖 config.js，避免循环依赖）。 */
export function getManifestEntry(key) {
  return CONFIG_MANIFEST.find((entry) => entry.key === key) || null;
}
