/**
 * DSH 适配层：整个插件里唯一直接碰 ctx.* 的地方。
 * 所有注册都 fail-open：宿主没有对应服务时返回空清理函数，不影响对话。
 */
import { createLogger } from '../util/misc.js';

const noop = () => {};

export function createHostAdapter(ctx, logger = createLogger(ctx, 'guizhou')) {
  const lookup = (name) => {
    try {
      return ctx?.get ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  };
  const promptSvc = lookup('systemPrompt');
  const toolSvc = lookup('tools');
  const canPrompt = (kind) => !!(promptSvc && typeof promptSvc[kind] === 'function');

  const registerPrompt = (kind, descriptor, label) => {
    if (!canPrompt(kind)) return noop;
    try {
      const off = promptSvc[kind](descriptor);
      return typeof off === 'function' ? off : noop;
    } catch (error) {
      logger.warn(`[guizhou] systemPrompt.${kind} 注册失败: ${error?.message ?? error}`);
      return noop;
    }
  };

  return {
    hasSystemPrompt: canPrompt('section'),
    hasTools: !!(toolSvc && typeof toolSvc.register === 'function'),

    /** 直查宿主服务（每次现查；没装/不可得就 null）。编排增强用它找 subagents / agentTeams。 */
    service(name) {
      return lookup(name) ?? null;
    },

    sessionIdOf(agent) {
      try {
        return agent?.session?.id ?? null;
      } catch {
        return null;
      }
    },

    isSubagent(agent) {
      try {
        return agent?.session?.header?.origin === 'subagent';
      } catch {
        return false;
      }
    },

    section(descriptor) {
      return registerPrompt('section', descriptor, 'section');
    },

    context(descriptor) {
      return registerPrompt('context', descriptor, 'context');
    },

    /**
     * DSH 的 system-prompt/assemble 瀑布（可 await）：在动态上下文定稿前把异步工作（如真向量查证）做完，
     * 再改写自己那条 context 的文本。宿主没有这个钩子时返回 noop，不影响同步路径。
     */
    onPromptAssemble(handler) {
      if (typeof handler !== 'function' || typeof ctx?.on !== 'function') return noop;
      try {
        const off = ctx.on('system-prompt/assemble', handler, { prepend: true });
        return typeof off === 'function' ? off : noop;
      } catch (error) {
        logger.warn(`[guizhou] system-prompt/assemble 监听失败: ${error?.message ?? error}`);
        return noop;
      }
    },

    registerTool(definition) {
      if (this.hasTools) {
        try {
          const off = toolSvc.register(definition);
          return typeof off === 'function' ? off : noop;
        } catch (error) {
          logger.warn(`[guizhou] tools.register(${definition?.name}) 失败: ${error?.message ?? error}`);
        }
      }
      return noop;
    },

    listen(event, handler, options) {
      try {
        if (typeof ctx?.on !== 'function') return noop;
        const off = options ? ctx.on(event, handler, options) : ctx.on(event, handler);
        return typeof off === 'function' ? off : noop;
      } catch (error) {
        logger.warn(`[guizhou] ${event} 监听失败: ${error?.message ?? error}`);
        return noop;
      }
    },

    onSessionEvent(handler) {
      return this.listen('session/event', handler, { global: true });
    },

    onSessionDisposed(handler) {
      return this.listen('session/disposed', handler);
    },

    onInboxClaimed(handler) {
      return this.listen('agent/inbox/claimed', handler);
    },

    registerConfigForm() {
      return noop;
    },

    /** 用宿主正在用的模型补全一次；返回 { ok, text, provider, model, message }，从不抛。 */
    async streamLlm({ system = '', prompt = '', agent = null, provider = '', model = '', sessionId = '', maxTokens = 600, temperature = 0.1 } = {}) {
      const llm = lookup('llm');
      if (!llm || typeof llm.stream !== 'function') return { ok: false, message: 'ctx.llm 不可用' };
      const route = pickModel({ llm, agent, ctx, provider, model });
      if (!route) return { ok: false, message: '拿不到可用的模型' };
      const messages = [
        { role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }], source: { kind: 'plugin', plugin: 'dsh-whale-toolkit' } },
      ];
      let sid = sessionId;
      if (!sid) {
        try {
          sid = agent?.session?.id ?? '';
        } catch {
          sid = '';
        }
      }
      let text = '';
      try {
        const stream = llm.stream({
          provider: route.provider,
          model: route.model,
          system: String(system ?? ''),
          messages,
          ...(sid ? { sessionId: sid } : {}),
          maxTokens: Math.max(32, Number(maxTokens) || 600),
          temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.1,
        });
        for await (const chunk of stream) {
          if (!chunk) continue;
          if (chunk.type === 'text-delta') text += chunk.text ?? '';
          if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
            const failure = chunk.reason.failure || {};
            return { ok: false, message: `模型报错：${failure.message || failure.code || '？'}`, provider: route.provider, model: route.model };
          }
        }
      } catch (error) {
        return { ok: false, message: `调用失败：${error?.message ?? error}`, provider: route.provider, model: route.model };
      }
      return { ok: true, text: String(text || '').trim(), provider: route.provider, model: route.model };
    },
  };
}

/** 选择模型：显式配置 > 会话当前路由 > agent 选项 > 全局默认 > 唯一 provider。 */
function pickModel({ llm, agent, ctx, provider, model }) {
  if (provider && model) return { provider, model };
  // （原 candidates 列表未使用，已移除）
  try {
    const header = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : null;
    const cfg = header?.config;
    if (cfg?.provider && cfg?.model) return { provider: cfg.provider, model: cfg.model };
  } catch {
    /* 继续往下找 */
  }
  try {
    if (agent?.options?.provider && agent?.options?.model) return { provider: agent.options.provider, model: agent.options.model };
  } catch {
    /* ignore */
  }
  try {
    const svc = ctx?.get ? ctx.get('agentDefaultModel') : null;
    const selected = typeof svc?.currentSelection === 'function' ? svc.currentSelection() : null;
    if (selected?.provider && selected?.model) return { provider: selected.provider, model: selected.model };
  } catch {
    /* ignore */
  }
  try {
    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
    if (Array.isArray(providers) && providers.length === 1) {
      return { provider: providers[0].id || providers[0].provider, model: '' };
    }
  } catch {
    /* ignore */
  }
  return null;
}
