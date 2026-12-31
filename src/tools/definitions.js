/**
 * 模型工具（共 40 个：31 个 guizhou_* + 9 个 whale_write_*）：只是 Host 服务方法的薄包装。
 * 记忆读写/取代/删除/扩词/提炼/向量、core、now、人格核心、跨会话检索、轨迹、时间、自更新检查、状态、情绪事件；
 * 0.2 新增 7 个编排增强工具（guizhou_orch_*：create/plan/status/advance/review/dispatch/finish）。
 * 0.2 写作能力块 9 个工具（whale_write_*：critique / rewrite_hint / progress / style_learn / style_show / outline / bible / check / polish）。
 */
import { ownerIdOfAgent } from '../services/owner.js';
import { sessionSwitchState } from '../services/memory-switch.js';
import { buildMemoryTools } from './groups/memory.js';
import { buildPersonaTools } from './groups/persona.js';
import { buildSystemTools } from './groups/system.js';
import { buildOrchestrationTools } from './groups/orchestration.js';
import { buildWritingTools } from './groups/writing.js';


const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { result: { type: 'string' } },
  required: ['result'],
  additionalProperties: false,
};

function defineTool(name, description, properties, required, run) {
  return {
    name,
    description,
    parameters: { type: 'object', properties: properties ?? {}, required: required ?? [], additionalProperties: false },
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: String(value?.result ?? '') }];
      },
    },
    async execute(args, exec) {
      const result = await run(args && typeof args === 'object' ? args : {}, exec);
      return { result: typeof result === 'string' ? result : JSON.stringify(result) };
    },
    isConcurrencySafe: () => false,
  };
}

function sourceOf(exec, session) {
  const sid = exec?.agent?.session?.id;
  if (!sid) return null;
  let seq = null;
  try {
    seq = session?.lastUserMessage(sid)?.seq ?? null;
  } catch {
    seq = null;
  }
  return { sessionId: sid, seq };
}

export function createToolDefinitions(moduleCtx) {
  const ownerConfig = moduleCtx.ownerConfig ?? {};
  const appConfig = moduleCtx.appConfig ?? {};
  const svc = (name) => {
    try {
      return moduleCtx.getService(name);
    } catch {
      return null;
    }
  };
  const ownerOf = (exec) => ownerIdOfAgent(exec?.agent, ownerConfig);
  const sidOf = (exec) => exec?.agent?.session?.id ?? null;

  const disabledCardFor = (exec) => {
    const list = appConfig.persona?.memoryDisabledCards ?? [];
    if (!Array.isArray(list) || list.length === 0) return null;
    const persona = svc('persona');
    if (!persona) return null;
    try {
      const card = persona.resolve(exec?.agent);
      return card && list.includes(card.id) ? card.id : null;
    } catch {
      return null;
    }
  };

  const requireMemory = (exec) => {
    const memory = svc('memory');
    if (!memory) throw new Error('记忆模块未启用');
    const card = disabledCardFor(exec);
    if (card) throw new Error(`人格核心「${card}」已关闭记忆（persona.memoryDisabledCards）；换卡或到设置页打开。`);
    if (!sessionSwitchState(memory.config, exec?.agent?.session?.id)) {
      throw new Error('本会话的记忆总开关已关闭（memory.sessionSwitch）；到设置页打开后再用记忆工具。');
    }
    return memory;
  };

  const markConsulted = (exec, topics) => {
    const memory = svc('memory');
    const sid = sidOf(exec);
    if (!memory || !sid || !Array.isArray(topics)) return;
    for (const topic of topics) {
      try {
        memory.markConsulted(sid, topic);
      } catch {
        /* ignore */
      }
    }
  };

  const kickExpand = (exec, memory) => {
    try {
      if (appConfig.llm?.autoExpand !== false && memory?.llm) {
        memory.expandRelated({ owner: ownerOf(exec), limit: 6, agent: exec?.agent }).catch(() => {});
      }
    } catch {
      /* ignore */
    }
  };

  const isCoreTopic = (topic) => !topic || topic === 'core' || topic === 'core.md';

    // 宿主服务直查（编排增强用：subagents / agentTeams）；拿不到就 null，工具走降级
    const hostService = (name) => {
      try {
        return moduleCtx.host?.service?.(name) ?? null;
      } catch {
        return null;
      }
    };

    const helpers = { defineTool, svc, ownerOf, sidOf, sourceOf, appConfig, requireMemory, markConsulted, kickExpand, isCoreTopic, disabledCardFor, hostService, writingService: svc('writing') || moduleCtx.writingService, dataRoot: moduleCtx.dataRoot };
    const defs = [...buildMemoryTools(helpers), ...buildPersonaTools(helpers), ...buildSystemTools(helpers), ...buildOrchestrationTools(helpers), ...buildWritingTools(helpers)];
    for (const def of defs) {
      const feature = toolFeature(def.name);
      if (feature) def.feature = feature;
    }
    return defs;
}

/** 工具 → 所属功能（模块 id）；null = 基础工具（随 tools 模块在）。 */
export function toolFeature(name) {
  const n = String(name || '');
  if (n.startsWith('whale_write_')) return 'writing';
  if (n.startsWith('guizhou_orch_')) return 'orchestration';
  if (n.startsWith('guizhou_memory_') || n.startsWith('guizhou_core_') || n === 'guizhou_now_set') return 'memory';
  if (n === 'guizhou_cross_session_search' || n === 'guizhou_traces') return 'recall';
  if (n === 'guizhou_mood') return 'mood';
  if (n.startsWith('guizhou_persona_') || n === 'guizhou_soul_update') return 'persona';
  if (n === 'guizhou_update_check') return 'selfupdate';
  return null;
}
