/**
 * 桌宠服务（host 模块用）：事件中枢 + DSH 事件桥 + 同源 SSE 通道。
 * 不自己开端口：SSE 挂在 DSH webServer 的 /dsh-guizhou/pet/stream 上（由 src/ui/dsh-routes.js 转发进来），
 * 所以没有端口冲突、同源不用 CORS，远程浏览器也能连。
 */
import { PetEventHub, isFollowing } from './pet-hub.js';
import { createPetBridge } from './pet-bridge.js';

const MAX_CLIENTS = 64;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export function createPetService({ config = {}, version = '0.0.0', logger = null } = {}) {
  const cfg = {
    enabled: config.enabled !== false,
    keepAliveMs: clampInt(config.keepAliveMs, 25000, 0, 3600000),
    historySize: clampInt(config.historySize, 50, 0, 500),
    maxClients: MAX_CLIENTS,
  };
  const hub = new PetEventHub({ historySize: cfg.historySize });
  const bridge = createPetBridge({ hub });
  /** SSE 客户端：{ res, follow }，follow 为 null 表示全量（调试）。 */
  const clients = new Set();
  let keepAlive = null;
  let closed = false;

  function startKeepAlive() {
    if (keepAlive || !cfg.keepAliveMs || cfg.keepAliveMs <= 0) return;
    keepAlive = setInterval(() => {
      for (const client of clients) {
        try {
          client.res.write(': ping\n\n');
        } catch {
          clients.delete(client);
        }
      }
    }, cfg.keepAliveMs);
    if (typeof keepAlive.unref === 'function') keepAlive.unref();
  }

  function stopKeepAlive() {
    if (keepAlive) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
  }

  function reject(res, status, error, extraHeaders) {
    try {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(extraHeaders || {}) });
      res.end(JSON.stringify({ ok: false, error }));
    } catch {
      /* 头已发就算了 */
    }
  }

  const unsubscribe = hub.subscribe((event) => {
    if (clients.size === 0) return; // 没有 SSE 客户端时别把每个 delta 都序列化一遍
    const line = `data: ${JSON.stringify(event)}\n\n`;
    const parentOf = (id) => hub.parentOf(id);
    for (const client of clients) {
      if (client.follow && !isFollowing(event.agent, client.follow, parentOf)) continue;
      try {
        client.res.write(line);
      } catch {
        clients.delete(client);
      }
    }
  });

  /**
   * 把一个 SSE 连接接到通道上。follow 为空/缺省 = 全量（调试）；否则只推该会话及其后代。
   * 用 content-encoding: identity 绕开宿主可能开的 gzip 包装，避免小事件被缓冲。
   * extraHeaders（可选，如 CORS）：并进 SSE 响应头（路由层传进来）。
   */
  function attachStream(req, res, followRaw, extraHeaders) {
    const extra = extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {};
    if (closed || !cfg.enabled) {
      reject(res, 503, '桌宠服务未启用', extra);
      return;
    }
    if (clients.size >= cfg.maxClients) {
      reject(res, 503, 'SSE 客户端过多', extra);
      return;
    }
    const follow = typeof followRaw === 'string' && followRaw.trim() ? followRaw.trim() : null;
    res.writeHead(200, {
      ...extra,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'content-encoding': 'identity',
    });
    res.write(': connected\n\n');
    const client = { res, follow };
    clients.add(client);
    startKeepAlive();
    const cleanup = () => {
      clients.delete(client);
      if (clients.size === 0) stopKeepAlive();
    };
    req.on?.('close', cleanup);
    res.on?.('error', cleanup);
    req.on?.('error', cleanup);
  }

  const service = {
    version,
    config: cfg,
    hub,
    bridge,
    get subscriberCount() {
      return hub.subscriberCount;
    },
    attachStream,
    listAgents: () => bridge.listAgents(),
    status() {
      return {
        enabled: cfg.enabled && !closed,
        clients: clients.size,
        agents: bridge.listAgents().length,
        history: hub.recent().length,
        version,
      };
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        unsubscribe();
      } catch {
        /* ignore */
      }
      stopKeepAlive();
      for (const client of clients) {
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
      }
      clients.clear();
    },
  };
  return service;
}
