/**
 * 内置模块 manifest 清单（依赖/服务/监听/权限；configSchema 由 config-manifest.js 派生）。
 */
import { schemaForModule } from '../config-manifest.js';

const VERSION = '0.1.0';

const noDeps = [];
const storageDep = ['storage'];

const MANIFESTS = {
  storage: {
    id: 'storage',
    version: VERSION,
    description: 'SQLite 索引 + 数据目录 + 模块数据隔离',
    dependsOn: noDeps,
    provides: ['storage'],
    listens: [],
    required: true,
    permissions: { sharedData: ['guizhou.sqlite', 'personas/', 'memory/'], network: false },
  },
  persona: {
    id: 'persona',
    version: VERSION,
    description: '人格核心加载、切换、渲染；AI 可改卡（可关）；按卡关记忆',
    dependsOn: storageDep,
    provides: ['persona'],
    listens: ['turn/end'],
    permissions: { sharedData: ['personas/'], network: false },
  },
  session: {
    id: 'session',
    version: VERSION,
    description: 'owner / 会话 / 消息 / turn / 待办 / 读回 / 别的会话在场 / 压缩事件',
    dependsOn: storageDep,
    provides: ['session'],
    listens: ['session/event', 'turn/end', 'message/added', 'todo/write', 'session/title', 'compaction/end'],
    permissions: { sharedData: ['guizhou.sqlite'], network: false },
  },
  retrieval: {
    id: 'retrieval',
    version: VERSION,
    description: '切块 + 中文 bigram 倒排 + BM25 + 时间衰减 + df/覆盖率过滤',
    dependsOn: ['storage', 'session'],
    provides: ['retrieval'],
    listens: ['message/added', 'turn/end', 'session/disposed'],
    permissions: { sharedData: ['guizhou.sqlite'], network: false },
  },
  memory: {
    id: 'memory',
    version: VERSION,
    description: '分层记忆 + core.md + 取代/墓碑/归档 + 检索(含可选向量) + 扩词/提炼 + 旧档案导入 + Markdown 备份',
    dependsOn: storageDep,
    provides: ['memory', 'archive'],
    listens: ['memory/changed'],
    permissions: { sharedData: ['memory/'], network: false },
  },
  recall: {
    id: 'recall',
    version: VERSION,
    description: '跨会话召回 + 新会话读回 + 压缩恢复 + 别的会话在场 + 今日切片 + 熔断 + traces',
    dependsOn: ['storage', 'session', 'retrieval'],
    provides: ['recall', 'traces'],
    listens: ['agent/inbox/claimed', 'turn/end', 'session/disposed', 'compaction/end'],
    permissions: { sharedData: ['guizhou.sqlite'], network: false },
  },
  tools: {
    id: 'tools',
    version: VERSION,
    description: '模型工具（guizhou_*）：记忆/core/人格核心/跨会话/轨迹/自更新检查/状态/情绪事件',
    dependsOn: storageDep,
    provides: [],
    listens: [],
    permissions: { sharedData: ['guizhou.sqlite'], network: false },
  },
  mood: {
    id: 'mood',
    version: VERSION,
    description: '情绪（后台尺子）：事件→分值/耦合/衰减；发送层行为参数；记忆上色与检索加权；可选读回钩子',
    dependsOn: ['storage', 'session', 'memory'],
    provides: ['mood'],
    listens: [],
    permissions: { sharedData: ['guizhou.sqlite', 'mood/'], network: false },
  },
  'auto-memory': {
    id: 'auto-memory',
    version: VERSION,
    description: '自动记忆抽取（规则 + 可选模型）+ 日配额',
    dependsOn: ['storage', 'session', 'memory'],
    provides: ['autoMemory'],
    listens: ['turn/end'],
    permissions: { sharedData: ['guizhou.sqlite'], network: false },
  },
  selfupdate: {
    id: 'selfupdate',
    version: VERSION,
    description: '自更新：版本检查 + git pull / 自定义命令（只在用户点按钮时执行）',
    dependsOn: storageDep,
    provides: ['selfUpdate'],
    listens: [],
    permissions: { network: true, spawn: true },
  },
  orchestration: {
    id: 'orchestration',
    version: VERSION,
    description: '编排增强（0.2）：协作任务状态机、任务图与依赖、角色/写作用域、互审轮次、findings、指令生成与自动派发',
    dependsOn: storageDep,
    provides: ['orchestration'],
    listens: [],
    permissions: { sharedData: ['modules/orchestration/'], network: false },
  },
  writing: {
    id: 'writing',
    version: VERSION,
    description: '写作能力块（0.2）：写作体检 / 改法示范 / 迭代记录 / 文风档案（可选）/ 大纲模板 / 设定集 / 连续性检查 / 润色清单',
    dependsOn: storageDep,
    provides: ['writing'],
    listens: [],
    permissions: { sharedData: ['writing/'], network: false },
  },
  pet: {
    id: 'pet',
    version: VERSION,
    description: '桌宠事件流：assistant-stream / session 事件 → 同源 SSE（/dsh-whale-toolkit/pet/stream?follow=会话）',
    dependsOn: noDeps,
    provides: ['pet'],
    listens: [],
    permissions: { sharedData: ['modules/pet/'], network: false },
  },
  parallel: {
    id: 'parallel',
    version: VERSION,
    description: '并行会话窗口（0.2，客户端群聊式窗口）：功能开关，关掉后入口隐藏、任务板接口停用',
    dependsOn: storageDep,
    provides: [],
    listens: [],
    permissions: { sharedData: [], network: false },
  },
};
// configSchema 由 src/config-manifest.js 派生（与默认值/归一化/设置页同源），不再手工重复
for (const manifest of Object.values(MANIFESTS)) manifest.configSchema = schemaForModule(manifest.id);
export const BUILTIN_MANIFESTS = MANIFESTS;
