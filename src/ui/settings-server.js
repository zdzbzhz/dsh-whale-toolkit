/**
 * 设置页 / DSH 内嵌接口共用的 HTTP API。
 *   - 独立本机页：http://127.0.0.1:4390/（只绑 localhost；写操作要 x-guizhou-request: 1；可配 token）
 *   - DSH 内嵌：由 ui/dsh-routes.js 把同一套 handleApi 挂到宿主 webServer 的 /dsh-whale-toolkit 前缀
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readText } from '../util/fsx.js';
import { mergeNamesConfig } from '../services/person.js';
import { sessionSwitchState, setSessionSwitch, clearSessionSwitch } from '../services/memory-switch.js';
import { EMOTION_GROUPS, EMOTIONS, ENERGY_LEVELS, CUES } from '../services/mood.js';
import { settingsFields } from '../config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML_FILE = path.join(HERE, 'settings.html');
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function sendJson(res, status, payload) {
  res.writeHead(status, {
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
      const data = await handleApi({ app, method, url, body });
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

/** 所有 API 路由（独立页与 DSH 内嵌共用）。url.pathname 形如 /api/status。 */
export async function handleApi({ app, method, url, body }) {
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
      return su.run();
    }

    /* -------- 并行会话：当前会话的 0.2 编排任务板（读不到就返回 available:false，不报错） -------- */
    case 'GET /api/parallel/tasks': {
      const ownerId = ownerOf(query.get('ownerId'));
      const sessionId = String(query.get('sessionId') || '').trim() || null;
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
