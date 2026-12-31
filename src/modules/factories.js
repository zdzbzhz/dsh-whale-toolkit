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
import { MoodAutoService } from '../services/mood-auto.js';
import { createOrchestrationService } from '../services/orchestration.js';
import { OrchestrationSync } from '../services/orchestration-sync.js';
import { createPetService } from '../services/pet.js';
import { createWritingService } from '../services/writing.js';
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
      const indexText = (assembly) => {
        try {
          if (memory.config.injectIndex === false) return '';
          const agent = assembly?.agent;
          if (memoryCardDisabled(persona, agent, disabledCards())) return '';
          if (!sessionSwitchState(memory.config, agent?.session?.id)) return '';
          return memory.renderIndex(ownerIdOfAgent(agent, ctx.ownerConfig), memory.config.indexMaxChars);
        } catch {
          return '';
        }
      };
      // 主题索引挂在 system prompt 段还是动态上下文，由 memory.indexPlacement 决定；
      // 保存设置后（config/changed）重新挂载，热生效不用重启。
      const liveAtStart = ctx.appConfig?.memory?.indexPlacement;
      let watchedLive = liveAtStart;
      let placement = String(ctx.config?.indexPlacement ?? liveAtStart) === 'section' ? 'section' : 'context';
      let indexOff = null;
      let mountedPlacement = null;
      const mountIndex = () => {
        const live = ctx.appConfig?.memory?.indexPlacement;
        if (live !== watchedLive) {
          watchedLive = live;
          placement = live === 'section' ? 'section' : 'context';
        }
        if (indexOff && mountedPlacement === placement) return;
        try {
          indexOff?.();
        } catch {
          /* ignore */
        }
        indexOff = null;
        mountedPlacement = placement;
        const register = placement === 'section' ? ctx.host.section : ctx.host.context;
        if (typeof register !== 'function') return;
        try {
          const off = register.call(ctx.host, {
            name: 'guizhou:memory-index',
            order: placement === 'section' ? 10 : 850,
            interpolate: false,
            text: indexText,
          });
          indexOff = typeof off === 'function' ? off : null;
        } catch (error) {
          ctx.logger.warn(`[memory] 主题索引注册失败: ${error?.message ?? error}`);
        }
      };
      mountIndex();
      ctx.effect(() => () => {
        try {
          indexOff?.();
        } catch {
          /* ignore */
        }
        indexOff = null;
      });
      if (typeof ctx.on === 'function') ctx.on('config/changed', () => mountIndex());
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
    config: {
      ...(ctx.config ?? {}),
      // memory.truth 开关（默认开）：同步给 recall 的自动回溯
      truth: ctx.appConfig?.memory?.truth !== false,
      truthMaxChars: ctx.appConfig?.memory?.truthMaxChars ?? 800,
    },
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
  // 真 embedding 主路径：在 system-prompt/assemble（可 await）里等本轮 truth 的真实向量算完，
  // 再重算一次 guizhou:recall 的上下文文本，不让同步 render() 里的 run() 回退成主路径。
  if (ctx.host?.onPromptAssemble) {
    ctx.effect(() =>
      ctx.host.onPromptAssemble(async (_assembly, context, next) => {
        const agent = context?.agent;
        if (!agent) return next();
        try {
          await injector.prepareTruthFor(agent);
        } catch (error) {
          ctx.logger.warn(`[truth] 组装前异步查证失败: ${error?.message ?? error}`);
        }
        const assembly = await next();
        try {
          const entry = assembly?.contexts?.find((c) => c && c.name === 'guizhou:recall');
          if (entry) entry.text = injector.render(agent);
        } catch (error) {
          ctx.logger.warn(`[truth] 重算召回上下文失败: ${error?.message ?? error}`);
        }
        return assembly;
      }),
    );
  }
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
      if (msg?.role === 'assistant') {
        traces.markConsumed({ sessionId: msg.sessionId, text: msg.text });
        // 轻量后验：回答断言旧事但本轮回溯没命中 → trace 标「未取证」
        injector.checkAnswer({ sessionId: msg.sessionId, ownerId: msg.ownerId, text: msg.text });
      }
    } catch {
      /* ignore */
    }
  });
  return { services: { recall: injector, traces } };
}

export function toolsFactory(ctx) {
  let defs = [];
  try {
    defs = createToolDefinitions(ctx);
  } catch (error) {
    ctx.logger.warn(`[tools] 构造工具失败: ${error?.message ?? error}`);
    defs = [];
  }
  const registered = new Map();
  // 功能模块在不在（服务由模块提供；模块停用后服务被撤掉）→ 对应工具不注册 / 已注册的撤掉
  // 特例：selfupdate 模块提供的服务名是 selfUpdate
  const serviceOfFeature = { selfupdate: 'selfUpdate' };
  const featureOn = (feature) => {
    if (!feature) return true;
    try {
      return !!ctx.getService(serviceOfFeature[feature] || feature);
    } catch {
      return false;
    }
  };
  // tools.enabled 改完热生效：每次 sync 现读 appConfig（对象引用稳定，updateSettings 原地改）
  const allowed = (def) => ctx.appConfig?.tools?.enabled !== false && featureOn(def.feature);
  const sync = () => {
    if (!ctx.host?.registerTool) return;
    for (const [name, off] of [...registered]) {
      const def = defs.find((d) => d.name === name);
      if (def && allowed(def)) continue;
      registered.delete(name);
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    for (const def of defs) {
      if (registered.has(def.name) || !allowed(def)) continue;
      const off = ctx.host.registerTool(def);
      registered.set(def.name, typeof off === 'function' ? off : () => {});
    }
  };
  sync();
  if (typeof ctx.on === 'function') {
    ctx.on('module/changed', () => sync());
    ctx.on('config/changed', () => sync());
  }
  return {
    services: {},
    stop() {
      for (const off of registered.values()) {
        try {
          off();
        } catch {
          /* ignore */
        }
      }
      registered.clear();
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
    // 自动情绪事件：每轮结束后台判断一次（fire-and-forget，只写库/行为文件，不碰任何 prompt）
    const session = ctx.getService('session');
    if (session) {
      const llm = ctx.host?.streamLlm
        ? (opts = {}) =>
            ctx.host.streamLlm({
              ...opts,
              provider: opts?.provider ?? ctx.appConfig?.llm?.provider ?? '',
              model: opts?.model ?? ctx.appConfig?.llm?.model ?? '',
              maxTokens: opts?.maxTokens ?? 220,
              temperature: opts?.temperature ?? 0,
            })
        : null;
      const auto = new MoodAutoService({ mood: service, session, llm, logger: ctx.logger });
      service.autoJudge = auto;
      ctx.on('turn/end', (payload) => {
        auto.onTurnEnd(payload).catch((error) => ctx.logger.warn(`[mood-auto] 处理失败: ${error?.message ?? error}`));
      });
    }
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
  // 回填 / Team 同步：service.sync（工具层调用 syncToTeam；子代理事件在这里订阅）
  const sync = new OrchestrationSync({
    service,
    getService: (name) => {
      try {
        return ctx.getService?.(name) ?? ctx.host?.service?.(name) ?? null;
      } catch {
        return null;
      }
    },
    logger: ctx.logger,
  });
  service.sync = sync;
  if (!ctx.readOnly && ctx.host?.listen) {
    // DSH 子代理生命周期事件：subagent/start / subagent/end（payload 见 @deepseek-ai/dsh-subagent）
    const offStart = ctx.host.listen(
      'subagent/start',
      (info) => {
        sync.onSubagentStart(info);
      },
      { global: true },
    );
    const offEnd = ctx.host.listen(
      'subagent/end',
      (info) => {
        sync.onSubagentEnd(info);
      },
      { global: true },
    );
    ctx.effect(() => () => {
      try {
        offStart?.();
      } catch {
        /* ignore */
      }
      try {
        offEnd?.();
      } catch {
        /* ignore */
      }
    });
  }
  return { services: { orchestration: service } };
}

export function writingFactory(ctx) {
  // 写作数据一直放 <dataRoot>/writing/<项目名>/（与设置页 GET /api/writing 一致）
  const service = createWritingService({ dataDir: ctx.dataRoot });
  return { services: { writing: service } };
}

export function petFactory(ctx) {
  const service = createPetService({ config: ctx.config ?? {}, version: '0.2.0', logger: ctx.logger });
  // 只订阅事件，不往系统提示/注入块里加任何东西（不影响上下文缓存）。
  const offStream = ctx.host?.listen?.(
    'agent/assistant-stream',
    (payload) => {
      try {
        service.bridge.handleAssistantStream(payload);
      } catch (error) {
        ctx.logger?.warn?.(`[pet] assistant-stream 处理失败: ${error?.message ?? error}`);
      }
    },
    { global: true },
  );
  const offSession = ctx.host?.listen?.(
    'session/event',
    (session, event) => {
      try {
        service.bridge.handleSessionEvent(session, event);
      } catch (error) {
        ctx.logger?.warn?.(`[pet] session/event 处理失败: ${error?.message ?? error}`);
      }
    },
    { global: true },
  );
  ctx.effect(() => () => {
    try {
      offStream?.();
    } catch {
      /* ignore */
    }
    try {
      offSession?.();
    } catch {
      /* ignore */
    }
    try {
      service.close();
    } catch {
      /* ignore */
    }
  });
  return { services: { pet: service } };
}

export function parallelFactory() {
  // 并行会话窗口是客户端窗口 + /api/parallel/tasks；这个模块只承载功能开关状态
  return { services: {} };
}
