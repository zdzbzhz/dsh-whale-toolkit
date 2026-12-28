/**
 * 内置模块工厂：把服务按 ctx 装配起来（事件/定时器/宿主注册都 fail-open）。
 * 由 builtins.js 引用；对外导出路径不变。
 */
import { createPersonaService } from '../services/persona.js';
import { createMemoryService } from '../services/memory.js';
import { createSessionService } from '../services/session.js';
import { createRetrievalService } from '../services/retrieval.js';
import { RecallInjector } from '../services/recall.js';
import { TraceService } from '../services/traces.js';
import { AutoMemoryService } from '../services/auto-memory.js';
import { SelfUpdateService } from '../services/self-update.js';
import { SpeakRuler } from '../services/ruler.js';
import { PersonService } from '../services/person.js';
import { ArchiveService } from '../services/archive.js';
import { createMoodService } from '../services/mood.js';
import { createOrchestrationService } from '../services/orchestration.js';
import { createEmbedder } from '../services/embeddings.js';
import { sessionSwitchState } from '../services/memory-switch.js';
import { createToolDefinitions } from '../tools/definitions.js';
import { ownerIdOfAgent } from '../services/owner.js';
import { every } from '../util/misc.js';

function memoryCardDisabled(persona, agent, list) {
  if (!persona || !Array.isArray(list) || list.length === 0) return false;
  try {
    const card = persona.resolve(agent);
    return !!(card && list.includes(card.id));
  } catch {
    return false;
  }
}

export function storageFactory(ctx) {
  return {
    services: {
      storage: {
        db: ctx.db,
        dataRoot: ctx.dataRoot,
        config: ctx.appConfig ?? {},
        ownerConfig: ctx.ownerConfig,
        dir: (...parts) => ctx.privatePath(...parts),
      },
    },
  };
}

export function personaFactory(ctx) {
  const storage = ctx.getService('storage');
  const persona = createPersonaService({
    db: storage.db,
    dataRoot: storage.dataRoot,
    config: ctx.config,
    logger: ctx.logger,
    bus: ctx.bus,
    readOnly: !!ctx.readOnly,
    skipInit: !!ctx.readOnly,
  });
  if (ctx.host?.section) {
    ctx.effect(() =>
      ctx.host.section({
        name: 'guizhou:persona',
        order: Number(ctx.config.order ?? -500),
        interpolate: false,
        text: (assembly) => {
          try {
            if (persona.config.inject === false) return '';
            const agent = assembly?.agent;
            if (persona.config.skipSubagents !== false && agent?.session?.header?.origin === 'subagent') return '';
            return persona.render(agent, { maxChars: persona.config.maxChars });
          } catch (error) {
            ctx.logger.warn(`[persona] 渲染失败: ${error?.message ?? error}`);
            return '';
          }
        },
      }),
    );
  }
  return { services: { persona } };
}

export function sessionFactory(ctx) {
  const storage = ctx.getService('storage');
  const session = createSessionService({
    db: storage.db,
    config: ctx.config,
    ownerConfig: storage.ownerConfig ?? ctx.ownerConfig,
    logger: ctx.logger,
    bus: ctx.bus,
    blocklist: ctx.blocklist,
  });
  if (ctx.host?.onSessionEvent) {
    ctx.effect(() => ctx.host.onSessionEvent((s, event) => session.ingest(s, event)));
  }
  return { services: { session } };
}

export function retrievalFactory(ctx) {
  const storage = ctx.getService('storage');
  const retrieval = createRetrievalService({ db: storage.db, config: ctx.config, logger: ctx.logger, blocklist: ctx.blocklist });
  ctx.on('message/added', (msg) => {
    try {
      retrieval.addMessage(msg);
    } catch (error) {
      ctx.logger.warn(`[retrieval] 索引消息失败: ${error?.message ?? error}`);
    }
  });
  ctx.on('turn/end', (payload) => {
    try {
      retrieval.flushSession(payload?.sessionId);
    } catch {
      /* ignore */
    }
  });
  ctx.on('session/disposed', (payload) => {
    try {
      retrieval.flushSession(payload?.sessionId);
    } catch {
      /* ignore */
    }
  });
  try {
    const session = ctx.getService('session');
    if (session && !ctx.readOnly) retrieval.catchUp(session);
  } catch (error) {
    ctx.logger.warn(`[retrieval] 补索引失败: ${error?.message ?? error}`);
  }
  return { services: { retrieval } };
}

export function memoryFactory(ctx) {
  const storage = ctx.getService('storage');
  const persona = ctx.getService('persona');
  const memory = createMemoryService({
    db: storage.db,
    dataRoot: storage.dataRoot,
    config: ctx.config,
    logger: ctx.logger,
    bus: ctx.bus,
    skipInit: !!ctx.readOnly,
    readOnly: !!ctx.readOnly,
  });
  memory.setPerson(new PersonService({ config: ctx.appConfig?.persona?.names ?? {} }));
  memory.setEmbedder(createEmbedder(ctx.appConfig?.embeddings ?? {}, { logger: ctx.logger }));
  memory.setMoodSignal((owner) => {
    try {
      const mood = ctx.getService('mood');
      return mood && typeof mood.searchSignal === 'function' ? mood.searchSignal(owner) : null;
    } catch {
      return null;
    }
  });
  const archive = new ArchiveService({ memory, logger: ctx.logger });
  if (ctx.host?.streamLlm) {
    memory.setLlm(
      (opts) =>
        ctx.host.streamLlm({
          ...opts,
          provider: opts?.provider ?? ctx.appConfig?.llm?.provider ?? '',
          model: opts?.model ?? ctx.appConfig?.llm?.model ?? '',
          maxTokens: opts?.maxTokens ?? ctx.appConfig?.llm?.maxTokens ?? 700,
          temperature: opts?.temperature ?? ctx.appConfig?.llm?.temperature ?? 0.1,
        }),
      ctx.appConfig?.llm ?? {},
    );
  }
  const disabledCards = () => ctx.appConfig?.persona?.memoryDisabledCards ?? ctx.ownerConfig?.memoryDisabledCards ?? [];
  if (ctx.host?.section) {
    // 总是注册；injectCore / injectIndex 在渲染时实时判断（设置页改完即时生效）
    ctx.effect(() =>
      ctx.host.section({
        name: 'guizhou:memory-core',
        order: 0.5,
        interpolate: false,
        text: (assembly) => {
          try {
            if (memory.config.injectCore === false) return '';
            const agent = assembly?.agent;
            if (memoryCardDisabled(persona, agent, disabledCards())) return '';
            if (!sessionSwitchState(memory.config, agent?.session?.id)) return '';
            return memory.renderCore(ownerIdOfAgent(agent, ctx.ownerConfig), memory.config.coreMaxChars);
          } catch {
            return '';
          }
        },
      }),
    );
    {
      const placement = ctx.config.indexPlacement === 'section' ? 'section' : 'context';
      const register = placement === 'section' ? ctx.host.section : ctx.host.context;
      if (typeof register === 'function') {
        ctx.effect(() =>
          register.call(ctx.host, {
            name: 'guizhou:memory-index',
            order: placement === 'section' ? 10 : 850,
            interpolate: false,
            text: (assembly) => {
              try {
                if (memory.config.injectIndex === false) return '';
                const agent = assembly?.agent;
                if (memoryCardDisabled(persona, agent, disabledCards())) return '';
                if (!sessionSwitchState(memory.config, agent?.session?.id)) return '';
                return memory.renderIndex(ownerIdOfAgent(agent, ctx.ownerConfig), memory.config.indexMaxChars);
              } catch {
                return '';
              }
            },
          }),
        );
      }
    }
  }
  if (!ctx.readOnly) {
    const archiveMinutes = Math.max(5, Number(ctx.config.autoArchiveMinutes) || 360);
    ctx.effect(() =>
      every(archiveMinutes * 60_000, () => {
        try {
          memory.archiveStale();
        } catch (error) {
          ctx.logger.warn(`[memory] 归档失败: ${error?.message ?? error}`);
        }
      }),
    );
  }
  return { services: { memory, archive } };
}

export function recallFactory(ctx) {
  const storage = ctx.getService('storage');
  const traces = new TraceService({ db: storage.db, logger: ctx.logger });
  const injector = new RecallInjector({
    session: ctx.getService('session'),
    retrieval: ctx.getService('retrieval'),
    memory: ctx.getService('memory'),
    persona: ctx.getService('persona'),
    traces,
    ruler: new SpeakRuler({ ...(ctx.config?.ruler ?? {}) }),
    person: new PersonService({ config: ctx.appConfig?.persona?.names ?? {} }),
    ownerConfig: ctx.ownerConfig,
    config: ctx.config,
    logger: ctx.logger,
    dataDir: ctx.dataRoot,
    moodProvider: () => {
      try {
        return ctx.getService('mood');
      } catch {
        return null;
      }
    },
  });
  if (ctx.host?.onInboxClaimed) ctx.effect(() => ctx.host.onInboxClaimed((payload) => injector.onInboxClaimed(payload)));
  if (ctx.host?.onSessionDisposed) ctx.effect(() => ctx.host.onSessionDisposed((session) => injector.onSessionDisposed(session)));
  if (ctx.host?.context) {
    ctx.effect(() =>
      ctx.host.context({
        name: 'guizhou:recall',
        order: Number(ctx.config.order ?? 900),
        interpolate: false,
        text: (assembly) => {
          try {
            return injector.render(assembly?.agent);
          } catch (error) {
            ctx.logger.warn(`[recall] 渲染失败: ${error?.message ?? error}`);
            return '';
          }
        },
      }),
    );
  }
  ctx.on('turn/end', (payload) => injector.onTurnEnd(payload));
  ctx.on('compaction/end', (payload) => injector.onCompaction(payload));
  ctx.on('session/disposed', (payload) => injector.onSessionDisposed({ id: payload?.sessionId }));
  ctx.on('message/added', (msg) => {
    try {
      if (msg?.role === 'assistant') traces.markConsumed({ sessionId: msg.sessionId, text: msg.text });
    } catch {
      /* ignore */
    }
  });
  return { services: { recall: injector, traces } };
}

export function toolsFactory(ctx) {
  const disposers = [];
  if (ctx.host?.registerTool) {
    let defs = [];
    try {
      defs = createToolDefinitions(ctx);
    } catch (error) {
      ctx.logger.warn(`[tools] 构造工具失败: ${error?.message ?? error}`);
      defs = [];
    }
    for (const def of defs) {
      const off = ctx.host.registerTool(def);
      if (typeof off === 'function') disposers.push(off);
    }
  }
  return {
    services: {},
    stop() {
      for (const off of disposers.splice(0)) {
        try {
          off();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

export function autoMemoryFactory(ctx) {
  const session = ctx.getService('session');
  const memory = ctx.getService('memory');
  if (ctx.readOnly || !session || !memory) return { services: {} };
  const llm = ctx.host?.streamLlm
    ? (opts) =>
        ctx.host.streamLlm({
          ...opts,
          provider: opts?.provider ?? ctx.appConfig?.llm?.provider ?? '',
          model: opts?.model ?? ctx.appConfig?.llm?.model ?? '',
          maxTokens: opts?.maxTokens ?? ctx.appConfig?.llm?.maxTokens ?? 900,
          temperature: opts?.temperature ?? ctx.appConfig?.llm?.temperature ?? 0.1,
        })
    : null;
  const service = new AutoMemoryService({ session, memory, config: ctx.config, llm, llmConfig: ctx.appConfig?.llm ?? {}, logger: ctx.logger });
  ctx.effect(() =>
    ctx.bus.on('turn/end', (payload) => {
      service.onTurnEnd(payload).catch((error) => ctx.logger.warn(`[auto-memory] 处理失败: ${error?.message ?? error}`));
    }),
  );
  return { services: { autoMemory: service } };
}

export function moodFactory(ctx) {
  const storage = ctx.getService('storage');
  const memory = ctx.getService('memory');
  const service = createMoodService({
    db: storage.db,
    dataRoot: storage.dataRoot,
    config: ctx.config,
    logger: ctx.logger,
    ownerConfig: ctx.ownerConfig ?? {},
    memory,
    readOnly: !!ctx.readOnly,
  });
  if (!ctx.readOnly) {
    try {
      service.refresh();
    } catch (error) {
      ctx.logger.warn(`[mood] 初始化行为文件失败: ${error?.message ?? error}`);
    }
    const minutes = Math.max(1, Number(ctx.config.refreshMinutes) || 5);
    ctx.effect(() => every(minutes * 60_000, () => service.refresh()));
  }
  return { services: { mood: service } };
}

export function selfUpdateFactory(ctx) {
  const storage = ctx.getService('storage');
  const service = new SelfUpdateService({
    root: ctx.pluginRoot || storage?.dataRoot || process.cwd(),
    config: ctx.config,
    logger: ctx.logger,
    fetchImpl: globalThis.fetch,
  });
  return { services: { selfUpdate: service } };
}

export function orchestrationFactory(ctx) {
  // 数据放模块私有目录：<dataRoot>/modules/orchestration/orchestrations.json（停用不删）
  const service = createOrchestrationService({
    dir: ctx.dataDir,
    config: ctx.config,
    logger: ctx.logger,
    readOnly: !!ctx.readOnly,
  });
  return { services: { orchestration: service } };
}
