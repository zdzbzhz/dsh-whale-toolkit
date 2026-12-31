/**
 * 把同一套设置/管理 API 挂到宿主 webServer 的 /dsh-whale-toolkit 前缀：
 *   /dsh-whale-toolkit/ 或 /page → 设置页 HTML
 *   /dsh-whale-toolkit/api/*     → 与独立设置页相同的 JSON 接口
 *   /dsh-whale-toolkit/pet/stream?follow=<会话> → 桌宠 SSE（同源，只推该会话 + 它的子代理）
 *   /dsh-whale-toolkit/pet/agents | /pet/status  → 桌宠调试/状态 JSON
 *   /dsh-whale-toolkit/pet/packs                 → 桌宠角色包诊断（内置 + 用户 DIY 包，哪些能用/为什么不能用）
 *   /dsh-whale-toolkit/pet/static/*              → 桌宠角色包（内置 web/pet + 用户 <dataDir>/pet-packs，index.json 动态合并）
 * 只在宿主有 webServer 时挂；没有也不影响核心。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi, readBody, sendJson, settingsHtml, settingsAsset } from './settings-server.js';
import { petPacksFor } from '../services/pet-packs.js';

const PET_WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'pet');
const PET_TYPES = {
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

/**
 * /pet/static/ 后面的相对路径 → { type, body }；越界/不认识的后缀一律 null。
 * options.registry（createPetPackRegistry 的实例）：
 *   - packs/index.json 动态生成（内置 + 用户 DIY 包，用户同 id 覆盖内置）；
 *   - packs/<id>/<file> 用户包优先，其次内置包；
 *   - 其它路径（如 packs/pet.schema.json）仍从 web/pet 内置目录读。
 */
export function petStaticFile(relRaw, options = {}) {
  let rel;
  try {
    rel = decodeURIComponent(String(relRaw || ''));
  } catch {
    return null;
  }
  rel = rel.replace(/\\/g, '/');
  if (!rel || rel.includes('\0') || rel.includes('..')) return null;
  const registry = options && options.registry;
  if (registry) {
    if (rel === 'packs/index.json') {
      return { type: PET_TYPES['.json'], body: Buffer.from(JSON.stringify(registry.index()), 'utf8') };
    }
    const m = /^packs\/([^/]+)\/(.+)$/.exec(rel);
    if (m) {
      const file = registry.packFile(`${m[1]}/${m[2]}`);
      if (file) return file;
      // 这个 id 是注册表里认得的包（用户包覆盖了内置）：缺文件就是 404，不回落到内置那份
      if (registry.has(m[1])) return null;
    }
  }
  const target = path.resolve(PET_WEB_ROOT, rel);
  const rootWithSep = PET_WEB_ROOT.endsWith(path.sep) ? PET_WEB_ROOT : PET_WEB_ROOT + path.sep;
  if (target !== PET_WEB_ROOT && !target.startsWith(rootWithSep)) return null;
  const type = PET_TYPES[path.extname(target).toLowerCase()];
  if (!type) return null;
  try {
    const st = fs.statSync(target);
    if (!st.isFile()) return null;
    return { type, body: fs.readFileSync(target) };
  } catch {
    return null;
  }
}

/** 白名单：只给 Tauri 桌面窗口（Origin: http://tauri.localhost）放行；其它网页来源一律不给 CORS 头（OPTIONS 预检会被浏览器拦下）。 */
const CORS_ALLOWED_ORIGINS = new Set(['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost']);
function corsHeaders(req) {
  const origin = String(req?.headers?.origin || '');
  const headers = {
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type, x-guizhou-request, x-guizhou-token',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
  if (CORS_ALLOWED_ORIGINS.has(origin)) headers['access-control-allow-origin'] = origin;
  return headers;
}

/** 这次请求看到的宿主地址：优先 X-Forwarded-*，否则 Host + 协议。 */
function requestOrigin(req) {
  const headers = req?.headers || {};
  const host = String(headers.host || '').trim();
  if (!host) return '';
  const proto = String(headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  return `${proto}://${host}`;
}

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
          const cors = corsHeaders(req);
          if (method === 'OPTIONS') {
            res.writeHead(204, cors);
            res.end();
            return;
          }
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
          /* -------- 桌宠（只读 GET，跨源放行给桌面窗口） -------- */
          if (sub === '/pet/stream' && method === 'GET') {
            const pet = app?.get?.('pet');
            if (!pet || typeof pet.attachStream !== 'function') {
              sendJson(res, 503, { ok: false, error: '桌宠模块未启用' }, cors);
              return;
            }
            pet.attachStream(req, res, url.searchParams.get('follow'), cors);
            return;
          }
          if (sub === '/pet/agents' && method === 'GET') {
            const pet = app?.get?.('pet');
            sendJson(res, 200, { ok: true, agents: pet && typeof pet.listAgents === 'function' ? pet.listAgents() : [] }, cors);
            return;
          }
          if (sub === '/pet/status' && method === 'GET') {
            const pet = app?.get?.('pet');
            sendJson(res, 200, {
              ok: true,
              data: pet && typeof pet.status === 'function' ? pet.status() : { enabled: false, clients: 0, agents: 0, history: 0 },
            }, cors);
            return;
          }
          if (sub === '/pet/packs' && method === 'GET') {
            const registry = petPacksFor(app);
            sendJson(res, 200, { ok: true, data: registry ? registry.diagnostics() : null }, cors);
            return;
          }
          if (sub.startsWith('/pet/static/') && (method === 'GET' || method === 'HEAD')) {
            const registry = petPacksFor(app);
            const file = petStaticFile(sub.slice('/pet/static/'.length), registry ? { registry } : undefined);
            if (!file) {
              sendJson(res, 404, { ok: false, error: 'not found' }, cors);
              return;
            }
            res.writeHead(200, {
              ...cors,
              'content-type': file.type,
              'content-length': file.body.length,
              'cache-control': 'no-cache',
              'x-content-type-options': 'nosniff',
            });
            res.end(method === 'HEAD' ? undefined : file.body);
            return;
          }
          if (!sub.startsWith('/api/')) {
            sendJson(res, 404, { ok: false, error: 'not found' }, cors);
            return;
          }
          const apiToken = String(app?.config?.settingsUi?.token || '');
          if (apiToken && String(req.headers['x-guizhou-token'] || '') !== apiToken) {
            sendJson(res, 401, { ok: false, error: '缺少或错误的 x-guizhou-token' }, cors);
            return;
          }
          if (method !== 'GET' && req.headers['x-guizhou-request'] !== '1') {
            sendJson(res, 403, { ok: false, error: '写操作需要 x-guizhou-request: 1 请求头' }, cors);
            return;
          }
          const body = method === 'GET' || method === 'HEAD' ? {} : await readBody(req);
          const data = await handleApi({ app, method, url: { pathname: sub, searchParams: url.searchParams }, body, origin: requestOrigin(req) });
          sendJson(res, 200, { ok: true, data }, cors);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }, cors);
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
          c.effect(() => mount(c.webServer), 'whale-toolkit.webRoutes()');
        } catch (error) {
          logger?.warn?.(`[whale-toolkit] webServer 路由注册失败: ${error?.message ?? error}`);
        }
      });
    } else if (ctx.webServer) {
      mount(ctx.webServer);
    }
  } catch (error) {
    logger?.warn?.(`[whale-toolkit] DSH 路由挂载失败: ${error?.message ?? error}`);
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
