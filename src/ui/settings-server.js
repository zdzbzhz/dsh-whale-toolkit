/**
 * 设置页 / DSH 内嵌接口共用的 HTTP API。
 *   - 独立本机页：http://127.0.0.1:4390/（只绑 localhost；写操作要 x-guizhou-request: 1；可配 token）
 *   - DSH 内嵌：由 ui/dsh-routes.js 把同一套 handleApi 挂到宿主 webServer 的 /dsh-whale-toolkit 前缀
 */
import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readText } from '../util/fsx.js';
import { mergeNamesConfig } from '../services/person.js';
import { sessionSwitchState, setSessionSwitch, clearSessionSwitch } from '../services/memory-switch.js';
import { EMOTION_GROUPS, EMOTIONS, ENERGY_LEVELS, CUES } from '../services/mood.js';
import { settingsFields } from '../config.js';
import { featureView } from '../features.js';
import { openPetDesktop, closePetDesktop, petDesktopStatus, normalizeDesktopServer } from '../services/pet-desktop.js';
import { petPacksFor, createTemplatePack, openPacksDir } from '../services/pet-packs.js';
import { recordPetInteraction, validatePetSay, PET_INTERACT_ACTIONS } from '../services/pet-interact.js';
import { listTruthFeedback, recordTruthFeedback, toEvalCases, truthFeedbackPath } from '../services/truth-feedback.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML_FILE = path.join(HERE, 'settings.html');
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function sendJson(res, status, payload, extraHeaders) {
  res.writeHead(status, {
    ...(extraHeaders || {}),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体超过 2MB'));
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(parts).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw.replace(/^\uFEFF/, '')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

export function settingsHtml() {
  return readText(HTML_FILE, '<h1>鲸鱼工具箱设置页缺失</h1>');
}

/** 设置页的静态资源（外置的 settings.js / settings.css）。 */
export function settingsAsset(name) {
  if (name !== 'settings.js' && name !== 'settings.css') return null;
  return {
    type: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
    body: readText(path.join(HERE, name), ''),
  };
}

export function createSettingsServer({ app, logger }) {
  const cfg = app.config.settingsUi ?? {};
  const host = String(cfg.host || '127.0.0.1');
  const rawPort = Number(cfg.port);
  const port = Number.isFinite(rawPort) ? Math.max(0, Math.min(65535, rawPort)) : 4390;
  const token = String(cfg.token || '');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`);
    try {
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(settingsHtml());
        return;
      }
      if (url.pathname === '/settings.js' || url.pathname === '/settings.css') {
        const asset = settingsAsset(url.pathname.slice(1));
        res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
        res.end(asset.body);
        return;
      }
      if (token && req.headers['x-guizhou-token'] !== token) {
        sendJson(res, 401, { ok: false, error: '缺少或错误的 x-guizhou-token' });
        return;
      }
      const method = String(req.method || 'GET').toUpperCase();
      if (method !== 'GET' && req.headers['x-guizhou-request'] !== '1') {
        sendJson(res, 403, { ok: false, error: '写操作需要 x-guizhou-request: 1 请求头' });
        return;
      }
      const body = method === 'GET' ? {} : await readBody(req);
      const data = await handleApi({ app, method, url, body, origin: url.origin });
      sendJson(res, 200, { ok: true, data });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });

  server.on('error', (error) => {
    logger?.warn?.(`[guizhou] 设置页监听失败（${host}:${port}）：${error?.message ?? error}`);
  });

  const handle = {
    server,
    url: `http://${host}:${port}/`,
    close() {
      try {
        server.close();
      } catch {
        /* ignore */
      }
    },
  };

  server.listen(port, host, () => {
    const addr = server.address();
    const actual = addr && typeof addr === 'object' ? addr.port : port;
    app.config.settingsUi.port = actual;
    handle.url = `http://${host}:${actual}/`;
    logger?.info?.(`[guizhou] 设置页：http://${host}:${actual}/`);
  });
  if (typeof server.unref === 'function') server.unref();
  return handle;
}

/**
 * 没给 sessionId 时尽量取「当前会话」：查宿主 sessionController.list，
 * 在非子代理、非空白的会话里优先取正在跑的，否则取最近更新（updatedAt 最大）的那个。
 * 拿不到就返回 ''（调用方报「没有指定会话」）。
 */
async function currentPetSessionId(controller) {
  if (!controller || typeof controller.list !== 'function') return '';
  try {
    const res = await controller.list({}, new AbortController().signal);
    const items = Array.isArray(res) ? res : res && Array.isArray(res.items) ? res.items : [];
    const usable = items.filter((it) => it && typeof it.sessionId === 'string' && it.sessionId && !it.blank && it.origin !== 'subagent' && !it.parentSessionId);
    if (!usable.length) return '';
    usable.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    const running = usable.find((it) => it.running);
    return (running || usable[0]).sessionId;
  } catch {
    return '';
  }
}

/** 所有 API 路由（独立页与 DSH 内嵌共用）。url.pathname 形如 /api/status。
 *  origin 是这次请求自己看到的宿主地址（DSH 内嵌时由 dsh-routes 从 Host 头推出来）。 */
export async function handleApi({ app, method, url, body, origin = '', spawn, platform }) {
  const query = url.searchParams;
  const pathname = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
  const input = body && typeof body === 'object' ? body : {};
  const get = (name) => app.get(name);
  const ownerOf = (value) => String(value || app.config.ownerId || 'local');
  const item = (method === 'GET' ? 'GET' : 'POST') + ' ' + pathname;

  switch (item) {
    /* -------- 状态 -------- */
    case 'GET /api/status': {
      const stats = app.stats();
      return {
        ...stats,
        config: app.config,
        choices: app.db.all('SELECT scope, persona_id FROM persona_choice').map((r) => ({ scope: r.scope, personaId: r.persona_id })),
        owners: app.db.all('SELECT id, kind, external_id FROM owner ORDER BY created_at').map((r) => ({ id: r.id, kind: r.kind, externalId: r.external_id })),
        paths: { dataDir: app.dataDir },
      };
    }

    /* -------- 人格核心 -------- */
    case 'GET /api/personas': {
      const persona = get('persona');
      if (!persona) throw new Error('人格核心模块未启用');
      return {
        cards: persona.list(),
        choices: app.db.all('SELECT scope, persona_id FROM persona_choice').map((r) => ({ scope: r.scope, personaId: r.persona_id })),
      };
    }
    case 'GET /api/persona': {
      const persona = get('persona');
      if (!persona) throw new Error('人格核心模块未启用');
      const id = String(query.get('id') || '');
      return { card: persona.get(id), history: persona.history(id) };
    }
    case 'POST /api/personas': {
      const persona = get('persona');
      if (!persona) throw new Error('人格核心模块未启用');
      return persona.save({ id: input.id, name: input.name, body: input.body, description: input.description, note: input.note || 'edited from settings page' });
    }
    case 'POST /api/persona/select': {
      const persona = get('persona');
      if (!persona) throw new Error('人格核心模块未启用');
      return persona.select(String(input.scope || 'default'), input.personaId ?? '');
    }
    case 'GET /api/persona/names': {
      return { names: app.config.persona?.names ?? {} };
    }
    case 'POST /api/persona/names': {
      const current = app.config.persona?.names ?? {};
      const next = mergeNamesConfig(current, {
        userPronoun: input.userPronoun,
        selfPronoun: input.selfPronoun,
        ownerName: input.ownerName,
        selfName: input.selfName,
        replaceNames: input.replaceNames,
        sessionId: input.sessionId,
        session: input.session,
      });
      app.updateSettings({ 'persona.names': next });
      let recoded = null;
      if (input.recodeFrom && input.recodeTo && input.recodeFrom !== input.recodeTo) {
        const memory = get('memory');
        if (memory) recoded = memory.recodePronouns({ from: input.recodeFrom, to: input.recodeTo, owner: ownerOf(input.ownerId) });
      }
      return { names: next, recoded };
    }
    case 'GET /api/workspaces': {
      return {
        workspaces: app.workspaces(),
        choices: app.db.all("SELECT scope, persona_id FROM persona_choice WHERE scope LIKE 'workspace:%'").map((r) => ({ scope: r.scope, personaId: r.persona_id })),
      };
    }
    case 'GET /api/session-persona': {
      const persona = get('persona');
      if (!persona) throw new Error('人格核心模块未启用');
      const sid = String(query.get('sessionId') || '');
      const choice = sid ? persona.choiceOf(`session:${sid}`) : null;
      const resolved = sid ? persona.resolve({ session: { id: sid, header: {} } }) : persona.resolve(null);
      return { sessionId: sid, choice, cardId: resolved?.id ?? null, cards: persona.list() };
    }

    /* -------- 记忆 -------- */
    case 'GET /api/memory': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      const ownerId = ownerOf(query.get('ownerId'));
      const q = String(query.get('q') || '').trim();
      const topic = String(query.get('topic') || '').trim() || null;
      const all = query.get('all') === '1';
      const items = q
        ? await memory.searchAsync(ownerId, q, { limit: Number(query.get('limit')) || 30, includeSuperseded: all, includeArchived: all })
        : memory.list(ownerId, { topic, includeSuperseded: all, includeArchived: all, limit: Number(query.get('limit')) || 200 });
      return { ownerId, topics: memory.listTopics(ownerId), items, now: memory.getNow(ownerId), tombstones: all ? memory.listTombstones(ownerId, 50) : [] };
    }
    case 'POST /api/memory': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return memory.remember({
        ownerId: ownerOf(input.ownerId),
        topic: input.topic || 'general',
        key: input.key || null,
        text: input.text,
        source: 'settings-page',
        importance: Number(input.importance) || 1,
      });
    }
    case 'GET /api/memory/sessions': {
      const session = get('session');
      if (!session) throw new Error('会话模块未启用');
      const ownerId = ownerOf(query.get('ownerId'));
      const rows = session.listSessions(ownerId, Number(query.get('limit')) || 100);
      return {
        ownerId,
        sessionSwitch: app.config.memory?.sessionSwitch ?? { defaultOn: true, sessions: {} },
        sessions: rows.map((s) => ({ ...s, memoryOn: sessionSwitchState(app.config, s.id) })),
      };
    }
    case 'POST /api/memory/session-switch': {
      const sessionId = String(input.sessionId || '').trim();
      if (!sessionId) throw new Error('缺少 sessionId');
      const current = app.config.memory?.sessionSwitch ?? { defaultOn: true, sessions: {} };
      const next = input.enabled === null || input.enabled === undefined ? clearSessionSwitch(current, sessionId) : setSessionSwitch(current, sessionId, !!input.enabled);
      app.updateSettings({ 'memory.sessionSwitch': next });
      return { sessionId, memoryOn: sessionSwitchState({ memory: { sessionSwitch: next } }, sessionId), sessionSwitch: next };
    }
    case 'POST /api/memory/embed': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return memory.embedItems({ owner: ownerOf(input.ownerId), limit: Number(input.limit) || 50, force: !!input.force });
    }
    case 'POST /api/embeddings/test': {
      // 设置页「检测」按钮：用当前已保存的配置真发一条文本，回报来源/维度/耗时。
      const memory = get('memory');
      const embedder = memory?.embedder;
      if (!embedder || !embedder.enabled) throw new Error('向量检索没开（总开关关着，或来源未配置）：打开总开关再检测');
      const started = Date.now();
      const res = await embedder.embed(['记忆真实化向量检测：今天天气不错']);
      const ms = Date.now() - started;
      if (!res || !res.ok || !Array.isArray(res.vectors) || !Array.isArray(res.vectors[0]) || res.vectors[0].length === 0) {
        throw new Error(`向量调用失败：${(res && res.message) || '没有返回向量'}`);
      }
      return { provider: embedder.provider, model: embedder.model || '', dim: res.vectors[0].length, ms };
    }
    case 'POST /api/memory/supersede': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      const old = memory.get(String(input.id || ''));
      if (!old) throw new Error(`找不到条目 ${input.id}`);
      return memory.supersede(old.id, { text: input.text, source: 'settings-page' });
    }
    case 'POST /api/memory/delete': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return memory.forget(String(input.id || ''), { reason: input.reason || 'settings-page' });
    }
    case 'POST /api/memory/expand': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return memory.expandRelated({ owner: ownerOf(input.ownerId), topic: input.topic || null, limit: Number(input.limit) || 12, force: !!input.force });
    }
    case 'POST /api/memory/distill': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return memory.distill({ owner: ownerOf(input.ownerId), source: input.source, topic: input.topic || 'general', apply: input.apply !== false, maxItems: Number(input.maxItems) || 8 });
    }
    case 'GET /api/usage': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      const ownerId = ownerOf(query.get('ownerId'));
      return memory.usageOf(ownerId);
    }

    /* -------- 旧档案导入 -------- */
    case 'POST /api/archive/scan': {
      const archive = get('archive');
      if (!archive) throw new Error('记忆/档案模块未启用');
      return archive.scan({
        dir: input.dir,
        maxFiles: Number(input.maxFiles) || 50,
        maxChars: Number(input.maxChars) || 1200,
        maxCandidates: Number(input.maxCandidates) || 200,
      });
    }
    case 'POST /api/archive/apply': {
      const archive = get('archive');
      if (!archive) throw new Error('记忆/档案模块未启用');
      return archive.apply({
        owner: ownerOf(input.ownerId),
        dir: input.dir,
        selected: Array.isArray(input.selected) ? input.selected : [],
        topic: input.topic || 'archive',
        mode: input.mode || 'auto',
        maxFiles: Number(input.maxFiles) || 50,
        maxChars: Number(input.maxChars) || 1200,
        maxItems: Number(input.maxItems) || 4,
      });
    }

    /* -------- 轨迹 -------- */
    case 'GET /api/traces': {
      const traces = get('traces');
      if (!traces) throw new Error('traces 服务未启用');
      return { ownerId: ownerOf(query.get('ownerId')), traces: traces.list(ownerOf(query.get('ownerId')), Number(query.get('limit')) || 50), stats: traces.stats(ownerOf(query.get('ownerId'))) };
    }

    /* -------- 记忆真实化 · 坏样本反馈（<dataDir>/truth-feedback.jsonl） -------- */
    case 'GET /api/truth/feedback': {
      const ownerId = ownerOf(query.get('ownerId'));
      const items = listTruthFeedback({
        dataDir: app.dataDir,
        ownerId,
        sessionId: query.get('sessionId') || '',
        date: query.get('date') || '',
        limit: Number(query.get('limit')) || 50,
      });
      if (query.get('format') === 'eval') return { ownerId, cases: toEvalCases(items) };
      return { ownerId, file: truthFeedbackPath(app.dataDir), items };
    }
    case 'POST /api/truth/feedback': {
      const out = recordTruthFeedback({
        dataDir: app.dataDir,
        traces: get('traces'),
        trace: input.trace && typeof input.trace === 'object' ? input.trace : null,
        traceId: input.traceId ?? null,
        ownerId: ownerOf(input.ownerId),
        sessionId: input.sessionId || null,
        text: String(input.text ?? input.message ?? ''),
        reason: String(input.reason ?? ''),
        answer: String(input.answer ?? ''),
        force: input.force === true,
      });
      if (!out.ok) {
        if (out.reason === 'no-trace') throw new Error('没有找到上一轮 truth 记录（需要 sessionId / traceId，或直接传 trace）');
        if (out.reason === 'stale-trace') throw new Error('上一轮 truth 记录太久远了（超过 10 分钟窗口），不算这一轮的反馈');
        if (out.reason === 'same-turn') throw new Error('拿到的是本轮自己的 truth 记录，不算上一轮');
        if (out.reason === 'no-denial') throw new Error('没有识别到否定词（不对/不是这个/记错了/没这回事 等）');
        throw new Error(out.error || `记录失败：${out.reason}`);
      }
      return out;
    }
    case 'POST /api/truth/feedback/eval': {
      const ownerId = ownerOf(input.ownerId);
      let items = listTruthFeedback({
        dataDir: app.dataDir,
        ownerId,
        sessionId: input.sessionId || '',
        date: input.date || '',
        limit: Number(input.limit) || 500,
      });
      if (Array.isArray(input.ids) && input.ids.length) {
        const want = new Set(input.ids.map(String));
        items = items.filter((r) => want.has(String(r.id)));
      }
      return { ownerId, cases: toEvalCases(items) };
    }

    /* -------- core.md / now.md -------- */
    case 'GET /api/core': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return { ownerId: ownerOf(query.get('ownerId')), text: memory.getCore(ownerOf(query.get('ownerId'))) };
    }
    case 'POST /api/core': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      if (input.append) return memory.appendCore(ownerOf(input.ownerId), input.section || '', input.text);
      return memory.setCore(ownerOf(input.ownerId), input.text);
    }
    case 'GET /api/now': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return memory.getNow(ownerOf(query.get('ownerId')));
    }
    case 'POST /api/now': {
      const memory = get('memory');
      if (!memory) throw new Error('记忆模块未启用');
      return memory.setNow(ownerOf(input.ownerId), String(input.text ?? ''));
    }

    /* -------- 设置项清单（与 config-manifest.js 同源） -------- */
    case 'GET /api/settings-schema': {
      return { panel: settingsFields('panel'), page: settingsFields('page') };
    }

    /* -------- 桌面桌宠窗口（Tauri，显示在 DSH 之外） -------- */
    case 'GET /api/pet/desktop': {
      return petDesktopStatus({ app });
    }
    case 'POST /api/pet/desktop/open': {
      if (!get('pet')) throw new Error('桌宠模块未启用：先在设置「功能」里打开「桌宠」。');
      return openPetDesktop({
        app,
        sessionId: input.sessionId,
        server: normalizeDesktopServer(input.server) || origin,
        fallbackServer: origin,
      });
    }
    case 'POST /api/pet/desktop/close': {
      return closePetDesktop({ app });
    }

    /* -------- 桌宠互动：戳/双击/拖 → 情绪事件（source: pet）；输入框发话 → 当前会话 -------- */
    case 'POST /api/pet/interact': {
      const mood = get('mood');
      if (!mood) return { recorded: false, reason: '情绪模块未启用' };
      const action = String(input.action ?? '').trim().toLowerCase();
      if (!PET_INTERACT_ACTIONS.includes(action)) {
        throw new Error(`不认识的动作：${input.action}（只有 poke / double / drag / hover）`);
      }
      return recordPetInteraction({
        mood,
        ownerId: ownerOf(input.ownerId),
        sessionId: input.sessionId || null,
        input: { action, streak: input.streak, region: input.region },
      });
    }
    case 'POST /api/pet/say': {
      const text = validatePetSay(input.text ?? '');
      const host = app.host;
      let controller = null;
      try {
        controller = host && typeof host.service === 'function' ? host.service('sessionController') : null;
      } catch {
        controller = null;
      }
      if (!controller || typeof controller.prompt !== 'function') {
        return { ok: false, error: '宿主不支持往会话发消息（sessionController.prompt 不可用）' };
      }
      let sessionId = String(input.sessionId ?? '').trim();
      if (!sessionId) sessionId = await currentPetSessionId(controller);
      if (!sessionId) return { ok: false, error: '没有指定会话（缺少 sessionId）' };
      const mode = input.mode === 'steer' ? 'steer' : 'queue';
      const requestId = randomUUID();
      const request = {
        requestId,
        sessionId,
        mode,
        content: [{ type: 'text', text }],
        clientTimeZone: String(app.config?.recall?.timeZone || 'Asia/Shanghai'),
      };
      try {
        const out = await controller.prompt(request, new AbortController().signal);
        return { ok: true, sessionId, mode, requestId, accepted: !out || out.accepted !== false };
      } catch (error) {
        return { ok: false, error: `发送失败：${String(error?.message ?? error)}`, sessionId, mode };
      }
    }

    /* -------- 桌宠 DIY 角色包（发现/校验/强制重扫；包文件走 /pet/static/packs/） -------- */
    case 'GET /api/pet/packs': {
      return petPacksFor(app)?.diagnostics() ?? null;
    }
    case 'POST /api/pet/packs/refresh': {
      const registry = petPacksFor(app);
      if (!registry) throw new Error('找不到桌宠角色包目录（dataDir 未配置）');
      return registry.refresh();
    }
    case 'POST /api/pet/packs/template': {
      const registry = petPacksFor(app);
      if (!registry || !registry.userDir) throw new Error('找不到用户形象包目录（dataDir 未配置）');
      const out = createTemplatePack({ userDir: registry.userDir, builtinDir: registry.builtinDir });
      registry.refresh();
      return out;
    }
    case 'POST /api/pet/packs/open-dir': {
      const registry = petPacksFor(app);
      if (!registry || !registry.userDir) throw new Error('找不到用户形象包目录（dataDir 未配置）');
      // 只打开 registry 自己的用户包目录，不接受请求里的路径
      return openPacksDir(registry.userDir, { ...(spawn ? { spawn } : {}), ...(platform ? { platform } : {}) });
    }

    /* -------- 面向用户的功能开关（人话 + 依赖提示；开关走 /api/modules/toggle） -------- */
    case 'GET /api/features': {
      return featureView(app);
    }

    /* -------- 情绪 -------- */
    case 'GET /api/mood': {
      const mood = get('mood');
      if (!mood) throw new Error('情绪模块未启用');
      const ownerId = ownerOf(query.get('ownerId'));
      const st = mood.getState(ownerId);
      return {
        ownerId,
        enabled: st.enabled,
        threshold: st.threshold,
        groups: EMOTION_GROUPS,
        catalog: EMOTIONS,
        energyLevels: ENERGY_LEVELS,
        cues: CUES,
        state: st,
        behavior: mood.getMoodBehavior(ownerId),
        events: mood.events(ownerId, Number(query.get('limit')) || 30),
        history: mood.history(ownerId, Number(query.get('history')) || 120),
      };
    }
    case 'GET /api/mood/behavior': {
      const mood = get('mood');
      if (!mood) throw new Error('情绪模块未启用');
      const ownerId = ownerOf(query.get('ownerId'));
      return { ownerId, behavior: mood.getMoodBehavior(ownerId) };
    }
    case 'POST /api/mood/event': {
      const mood = get('mood');
      if (!mood) throw new Error('情绪模块未启用');
      const ownerId = ownerOf(input.ownerId);
      const res = mood.record({
        ownerId,
        action: input.action || 'event',
        event: input.event ?? '',
        emotion: input.emotion || null,
        intensity: input.intensity === 'big' ? 'big' : 'small',
        reason: input.reason ?? '',
        cue: input.cue || null,
        energy: input.energy || null,
        source: 'panel',
      });
      return { ...res, state: mood.getState(ownerId) };
    }
    case 'POST /api/mood/set': {
      const mood = get('mood');
      if (!mood) throw new Error('情绪模块未启用');
      const ownerId = ownerOf(input.ownerId);
      let res;
      if (input.emotion !== undefined && input.emotion !== null && input.emotion !== '') {
        res = mood.setValue(ownerId, String(input.emotion), Number(input.value), { reason: String(input.reason || '面板手调') });
      } else if (input.energy !== undefined && input.energy !== null && input.energy !== '') {
        res = mood.setEnergy(ownerId, String(input.energy));
      } else {
        throw new Error('要给 emotion+value 或 energy');
      }
      return { ...res, state: mood.getState(ownerId) };
    }
    case 'POST /api/mood/switch': {
      const enabled = input.enabled !== false;
      app.updateSettings({ 'mood.enabled': enabled });
      try {
        get('mood')?.writeBehaviorFile(null);
      } catch {
        /* ignore */
      }
      const mood = get('mood');
      return { enabled, state: mood ? mood.getState(ownerOf(input.ownerId)) : null };
    }

    /* -------- 模块 / 参数 / 备份 / 自更新 -------- */
    case 'POST /api/modules/toggle': {
      return app.setModuleEnabled(String(input.id || ''), !!input.enabled);
    }
    case 'POST /api/settings': {
      const patch = input.patch && typeof input.patch === 'object' ? input.patch : {};
      return app.updateSettings(patch);
    }
    case 'POST /api/backup': {
      return app.backupNow();
    }
    case 'POST /api/self-update/check': {
      const su = get('selfUpdate');
      if (!su) throw new Error('自更新模块未启用');
      return su.check();
    }
    case 'POST /api/self-update/run': {
      const su = get('selfUpdate');
      if (!su) throw new Error('自更新模块未启用');
      // git / command 会真的改插件目录：只有请求里显式带 confirm:true 才执行，否则只回 needsConfirm 提示
      return su.run({ confirm: input.confirm === true });
    }

    /* -------- 并行会话：当前会话的 0.2 编排任务板（读不到就返回 available:false，不报错） -------- */
    case 'GET /api/parallel/tasks': {
      const ownerId = ownerOf(query.get('ownerId'));
      const sessionId = String(query.get('sessionId') || '').trim() || null;
      const parallelOn = !app.registry || typeof app.registry.isStarted !== 'function' || app.registry.isStarted('parallel');
      if (!parallelOn) {
        return { available: false, ownerId, sessionId, reason: '并行会话窗口已在设置的功能开关里关闭。', orchestrations: [] };
      }
      const engine = get('orchestration');
      if (!engine || typeof engine.list !== 'function') return { available: false, ownerId, sessionId, orchestrations: [] };
      const summaries = engine.list(ownerId, sessionId ? { sessionId } : {});
      const orchestrations = [];
      for (const row of summaries.slice(0, 8)) {
        let full = row;
        try {
          if (typeof engine.get === 'function') full = engine.get(ownerId, row.id);
        } catch {
          /* 拿不到完整条目就用摘要 */
        }
        orchestrations.push({
          id: full.id,
          title: full.title || '',
          goal: String(full.goal || '').slice(0, 200),
          status: full.status || 'active',
          updatedAt: full.updatedAt || 0,
          tasks: (Array.isArray(full.tasks) ? full.tasks : []).map((t) => ({
            id: t.id,
            title: t.title || '',
            role: t.role || '',
            status: t.status || 'todo',
            assignee: t.assignee || '',
            agent: t.agent || '',
            round: Number(t.round) || 0,
            failedReason: t.failedReason || '',
          })),
          findings: (Array.isArray(full.findings) ? full.findings : [])
            .filter((f) => f && f.status === 'open')
            .map((f) => ({
              id: f.id,
              taskId: f.taskId || '',
              severity: f.severity || '',
              message: String(f.message || '').slice(0, 240),
              file: f.file || '',
              line: Number(f.line) || 0,
            })),
        });
      }
      return { available: true, ownerId, sessionId, orchestrations };
    }

    /* -------- 写作 -------- */
    case 'GET /api/writing': {
      const root = path.join(app.dataDir, 'writing');
      let names = [];
      try {
        names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        names = [];
      }
      const projects = names.map((name) => {
        const dir = path.join(root, name);
        const has = (file) => {
          try {
            return fs.existsSync(path.join(dir, file));
          } catch {
            return false;
          }
        };
        let style = null;
        let styleMtime = null;
        try {
          style = JSON.parse(fs.readFileSync(path.join(dir, 'style.json'), 'utf8').replace(/^\uFEFF/, ''));
          styleMtime = fs.statSync(path.join(dir, 'style.json')).mtime.toISOString();
        } catch {
          style = null;
        }
        let critique = null;
        try {
          const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'critiques', 'ledger.json'), 'utf8').replace(/^\uFEFF/, ''));
          const rounds = Array.isArray(ledger.rounds) ? ledger.rounds : [];
          const latest = rounds[rounds.length - 1] ?? null;
          critique = {
            rounds: rounds.length,
            latestRound: latest?.round ?? null,
            latestAt: latest?.createdAt ?? null,
            latestTotal: latest?.counts?.total ?? 0,
            latestByCategory: latest?.counts?.byCategory ?? {},
            latestTop: (latest?.top ?? []).slice(0, 3).map((t) => ({ category: t.category, label: t.label, severity: t.severity, quote: t.quote })),
          };
        } catch {
          critique = null;
        }
        let updatedAt = styleMtime || critique?.latestAt || null;
        if (!updatedAt) {
          for (const file of ['outline.md', 'bible.md', 'check.log']) {
            try {
              const t = fs.statSync(path.join(dir, file)).mtime.toISOString();
              if (!updatedAt || t > updatedAt) updatedAt = t;
            } catch {
              /* ignore */
            }
          }
        }
        return {
          name,
          path: dir,
          files: {
            styleJson: has('style.json'),
            outline: has('outline.md'),
            bible: has('bible.md'),
            checkLog: has('check.log'),
            critiques: has(path.join('critiques')),
            ledger: has(path.join('critiques', 'ledger.json')),
            progress: has(path.join('critiques', 'progress.md')),
          },
          style: style
            ? {
                sentenceMean: style.sentence?.mean ?? null,
                dialogueRatio: style.dialogue?.ratio ?? null,
                person: style.person?.dominantLabel ?? null,
                topWords: (style.words?.top ?? []).slice(0, 8).map((w) => w.word),
              }
            : null,
          critique,
          updatedAt,
        };
      }).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      return { root, projects };
    }

    /* -------- 会话 / 召回测试 -------- */
    case 'GET /api/sessions': {
      const session = get('session');
      if (!session) throw new Error('会话模块未启用');
      const ownerId = ownerOf(query.get('ownerId'));
      return { ownerId, sessions: session.listSessions(ownerId, Number(query.get('limit')) || 50) };
    }
    case 'GET /api/recall': {
      const ownerId = ownerOf(query.get('ownerId'));
      const q = String(query.get('q') || '');
      if (!q.trim()) throw new Error('缺少 q');
      const recall = get('recall');
      if (recall) return { ownerId, results: recall.search(ownerId, q, { limit: Number(query.get('limit')) || 5 }) };
      const retrieval = get('retrieval');
      if (retrieval) {
        const rows = retrieval.search(ownerId, q, { limit: Number(query.get('limit')) || 5 });
        return {
          ownerId,
          results: rows.map((r) => ({ id: r.id, date: r.date, sessionId: r.sourceSession, speaker: r.speaker, snippet: r.text.slice(0, 300), score: Number(r.score.toFixed(4)) })),
        };
      }
      throw new Error('检索模块未启用');
    }
    default:
      throw new Error(`未知接口：${method} ${pathname}`);
  }
}
