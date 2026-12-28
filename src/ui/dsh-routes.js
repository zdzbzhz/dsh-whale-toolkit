/**
 * 把同一套设置/管理 API 挂到宿主 webServer 的 /dsh-whale-toolkit 前缀：
 *   /dsh-whale-toolkit/ 或 /page → 设置页 HTML
 *   /dsh-whale-toolkit/api/*     → 与独立设置页相同的 JSON 接口
 * 只在宿主有 webServer 时挂；没有也不影响核心。
 */
import { handleApi, readBody, sendJson, settingsHtml, settingsAsset } from './settings-server.js';

export function registerDshRoutes(ctx, app, logger) {
  const disposers = [];
  const mount = (webServer) => {
    if (!webServer || typeof webServer.register !== 'function') return () => {};
    const off = webServer.register({
      kind: 'prefix',
      path: '/dsh-whale-toolkit',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          let sub = url.pathname.replace(/^\/dsh-whale-toolkit/, '');
          if (!sub.startsWith('/')) sub = `/${sub}`;
          const method = String(req.method || 'GET').toUpperCase();
          if (method === 'GET' && (sub === '/' || sub === '/index.html' || sub === '/page')) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(settingsHtml());
            return;
          }
          if (method === 'GET' && (sub === '/settings.js' || sub === '/settings.css')) {
            const asset = settingsAsset(sub.slice(1));
            res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
            res.end(asset.body);
            return;
          }
          if (!sub.startsWith('/api/')) {
            sendJson(res, 404, { ok: false, error: 'not found' });
            return;
          }
          if (method !== 'GET' && req.headers['x-guizhou-request'] !== '1') {
            sendJson(res, 403, { ok: false, error: '写操作需要 x-guizhou-request: 1 请求头' });
            return;
          }
          const body = method === 'GET' || method === 'HEAD' ? {} : await readBody(req);
          const data = await handleApi({ app, method, url: { pathname: sub, searchParams: url.searchParams }, body });
          sendJson(res, 200, { ok: true, data });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    });
    if (typeof off === 'function') {
      disposers.push(off);
      return off;
    }
    return () => {};
  };

  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (c) => {
        try {
          c.effect(() => mount(c.webServer), 'guizhou.webRoutes()');
        } catch (error) {
          logger?.warn?.(`[guizhou] webServer 路由注册失败: ${error?.message ?? error}`);
        }
      });
    } else if (ctx.webServer) {
      mount(ctx.webServer);
    }
  } catch (error) {
    logger?.warn?.(`[guizhou] DSH 路由挂载失败: ${error?.message ?? error}`);
  }

  return () => {
    for (const off of disposers.splice(0)) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
  };
}
