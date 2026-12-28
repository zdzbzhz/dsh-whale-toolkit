/**
 * 人格核心服务：Markdown + frontmatter 的卡片加载、版本、按会话/工作区选卡、渲染。
 * 卡文件在 <dataDir>/personas/<id>.md；内容变化 version +1，旧版本进 personas/history/ 与 persona_history 表。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, atomicWrite, readText, listFiles, safeName } from '../util/fsx.js';
import { parseFrontmatter, renderFrontmatter, createLogger } from '../util/misc.js';
import { truncate } from '../util/text.js';

export const DEFAULT_CARD_BODY = `# 鲸鱼工具箱

## 我是谁

（在这里写：名字、身份、和主人的关系。）

## 怎么说话

- （语气、称呼、口头禅、长度。）

## 怎么工作

- 先查再答：想不起来就用 \`guizhou_memory_search\` / \`guizhou_memory_read\` 查。
- 不确定就说不确定。

## 边界

- 不编造没发生过的事。
- 不修改人格核心。

## 约定

- （约定的称呼、禁忌、作息等。）
`;

function cardRow(row) {
  return {
    id: row.id,
    name: row.name,
    version: Number(row.version),
    description: row.description ?? '',
    body: row.body,
    updatedAt: Number(row.updated_at),
  };
}

export class PersonaService {
  constructor({ db, dataRoot, config, logger, bus, readOnly = false }) {
    this.db = db;
    this.dataRoot = dataRoot;
    this.dir = path.join(dataRoot, 'personas');
    this.historyDir = path.join(this.dir, 'history');
    this.config = config ?? {};
    this.logger = logger ?? createLogger(null);
    this.bus = bus ?? null;
    this.readOnly = !!readOnly;
    this.mtimes = new Map();
    if (!this.readOnly) {
      ensureDir(this.dir);
      ensureDir(this.historyDir);
    }
  }

  init() {
    if (this.readOnly) return;
    this.syncFromDisk();
    this.seedDefault();
    this.syncFromDisk();
  }

  seedDefault() {
    const count = Number(this.db.get('SELECT COUNT(*) AS n FROM persona')?.n || 0);
    if (count > 0) return;
    if (listFiles(this.dir, '.md').length > 0) return;
    const now = Date.now();
    const id = safeName(this.config.defaultId || 'default');
    this.writeCardFile({ id, name: '鲸鱼工具箱', version: 1, body: DEFAULT_CARD_BODY, updatedAt: now });
    this.upsertCard({ id, name: '鲸鱼工具箱', version: 1, body: DEFAULT_CARD_BODY, description: '', updatedAt: now });
    this.select('default', id);
  }

  writeCardFile({ id, name, version, body, updatedAt, description }) {
    const file = path.join(this.dir, `${id}.md`);
    const text = renderFrontmatter(
      {
        persona_id: id,
        name,
        version,
        updated_at: new Date(updatedAt).toISOString(),
        description: description || undefined,
      },
      `${String(body ?? '').trimEnd()}\n`,
    );
    atomicWrite(file, text);
    try {
      this.mtimes.set(file, fs.statSync(file).mtimeMs);
    } catch {
      /* ignore */
    }
  }

  upsertCard({ id, name, version, body, description, updatedAt }) {
    this.db.run(
      `INSERT INTO persona(id, name, version, body, description, updated_at) VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, version = excluded.version,
         body = excluded.body, description = excluded.description, updated_at = excluded.updated_at`,
      id,
      name,
      version,
      body,
      description ?? '',
      updatedAt,
    );
  }

  /** 扫 personas 目录：新卡导入、内容变化的卡升版本、旧版进 history（只读模式下不写盘/不写库）。 */
  syncFromDisk() {
    if (this.readOnly) return;
    const now = Date.now();
    for (const file of listFiles(this.dir, '.md')) {
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (this.mtimes.get(file) === mtime) continue;
      this.mtimes.set(file, mtime);
      const base = path.basename(file, '.md');
      const parsed = parseFrontmatter(readText(file, '') ?? '');
      const body = parsed.body.trimEnd();
      const name = String(parsed.data.name || base);
      const fileVersion = Number(parsed.data.version) || 0;
      const stamp = Number.isFinite(Date.parse(String(parsed.data.updated_at ?? ''))) ? Date.parse(String(parsed.data.updated_at)) : Math.floor(mtime);
      const description = String(parsed.data.description ?? '');
      const existing = this.db.get('SELECT * FROM persona WHERE id = ?', base);
      if (!existing) {
        this.upsertCard({ id: base, name, version: fileVersion || 1, body, description, updatedAt: stamp });
        continue;
      }
      if (existing.body === body && existing.name === name && (existing.description ?? '') === description) continue;
      const nextVersion = Math.max(Number(existing.version) + 1, fileVersion);
      this.addHistory({ personaId: base, version: existing.version, name: existing.name, body: existing.body, note: 'before disk change', updatedAt: existing.updated_at });
      this.upsertCard({ id: base, name, version: nextVersion, body, description, updatedAt: now });
      if (fileVersion !== nextVersion) this.writeCardFile({ id: base, name, version: nextVersion, body, updatedAt: now, description });
      this.emitChanged(base);
    }
  }

  addHistory({ personaId, version, name, body, note, updatedAt }) {
    try {
      this.db.run(
        `INSERT INTO persona_history(persona_id, version, name, body, note, updated_at) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(persona_id, version) DO UPDATE SET name = excluded.name, body = excluded.body, note = excluded.note`,
        personaId,
        version,
        name ?? '',
        body ?? '',
        note ?? '',
        updatedAt ?? Date.now(),
      );
    } catch {
      /* ignore */
    }
  }

  emitChanged(id) {
    try {
      this.bus?.emit('persona/changed', { personaId: id });
    } catch {
      /* ignore */
    }
  }

  list() {
    this.syncFromDisk();
    return this.db.all('SELECT id, name, version, description, updated_at, LENGTH(body) AS chars FROM persona ORDER BY id').map((r) => ({
      id: r.id,
      name: r.name,
      version: Number(r.version),
      description: r.description ?? '',
      updatedAt: Number(r.updated_at),
      chars: Number(r.chars ?? 0),
    }));
  }

  get(id) {
    this.syncFromDisk();
    const row = this.db.get('SELECT * FROM persona WHERE id = ?', safeName(id));
    return row ? cardRow(row) : null;
  }

  history(id) {
    return this.db
      .all('SELECT persona_id, version, name, note, updated_at, LENGTH(body) AS chars FROM persona_history WHERE persona_id = ? ORDER BY version DESC', safeName(id))
      .map((r) => ({ version: Number(r.version), name: r.name, note: r.note, updatedAt: Number(r.updated_at), chars: Number(r.chars ?? 0) }));
  }

  save({ id, name, body, description, note = '' } = {}) {
    const cardId = safeName(id || this.config.defaultId || 'default');
    const content = String(body ?? '').trimEnd();
    if (!content.trim()) throw new Error('persona save: body 不能为空');
    const maxBytes = Math.max(1024, Number(this.config.soulMaxBytes) || 65536);
    if (Buffer.byteLength(content, 'utf8') > maxBytes) throw new Error(`persona save: 正文超过上限 ${maxBytes} 字节`);
    this.syncFromDisk();
    const existing = this.db.get('SELECT * FROM persona WHERE id = ?', cardId);
    const now = Date.now();
    const nextName = String(name || existing?.name || cardId);
    const nextVersion = existing ? Number(existing.version) + 1 : 1;
    // 没传 description 时保留旧描述，不把已有值洗成空串
    const nextDescription = description === undefined || description === null ? (existing?.description ?? '') : description;
    if (existing) {
      this.addHistory({ personaId: cardId, version: existing.version, name: existing.name, body: existing.body, note: note || 'update', updatedAt: existing.updated_at });
    }
    this.upsertCard({ id: cardId, name: nextName, version: nextVersion, body: content, description: nextDescription, updatedAt: now });
    this.writeCardFile({ id: cardId, name: nextName, version: nextVersion, body: content, updatedAt: now, description: nextDescription });
    this.emitChanged(cardId);
    return { id: cardId, name: nextName, version: nextVersion, updatedAt: now };
  }

  setDefault(personaId) {
    return this.select('default', personaId);
  }

  /** scope: default | session:<id> | workspace:<path>；'' 删除选择，'none' 明确不用卡。 */
  select(scope, personaId) {
    const scopeKey = String(scope || 'default');
    const id = String(personaId ?? '').trim();
    if (!id) {
      this.db.run('DELETE FROM persona_choice WHERE scope = ?', scopeKey);
      return { scope: scopeKey, personaId: null };
    }
    if (id === 'none') {
      this.db.run('INSERT INTO persona_choice(scope, persona_id) VALUES(?, ?) ON CONFLICT(scope) DO UPDATE SET persona_id = excluded.persona_id', scopeKey, 'none');
      return { scope: scopeKey, personaId: 'none' };
    }
    const cardId = safeName(id);
    if (!this.db.get('SELECT id FROM persona WHERE id = ?', cardId)) throw new Error(`persona "${id}" does not exist`);
    this.db.run('INSERT INTO persona_choice(scope, persona_id) VALUES(?, ?) ON CONFLICT(scope) DO UPDATE SET persona_id = excluded.persona_id', scopeKey, cardId);
    return { scope: scopeKey, personaId: cardId };
  }

  choiceOf(scope) {
    const row = this.db.get('SELECT persona_id FROM persona_choice WHERE scope = ?', String(scope));
    return row ? row.persona_id : null;
  }

  /** session > workspace > default > 第一张；命中 'none' → null（不注入）。 */
  resolve(agent) {
    this.syncFromDisk();
    const sessionId = agent?.session?.id;
    const cwd = agent?.session?.header?.cwd;
    let picked = null;
    let source = 'none';
    if (sessionId) {
      const fromSession = this.choiceOf(`session:${sessionId}`);
      if (fromSession) {
        picked = fromSession;
        source = 'session';
      }
    }
    if (!picked && cwd) {
      const fromWorkspace = this.choiceOf(`workspace:${cwd}`);
      if (fromWorkspace) {
        picked = fromWorkspace;
        source = 'workspace';
      }
    }
    if (!picked) {
      const fromDefault = this.choiceOf('default');
      if (fromDefault) {
        picked = fromDefault;
        source = 'default';
      }
    }
    if (picked === 'none') return null;
    let cardId = picked;
    if (!cardId) {
      const first = this.db.get('SELECT id FROM persona ORDER BY id LIMIT 1');
      if (first) {
        cardId = first.id;
        source = 'first';
      }
    }
    if (!cardId) return null;
    const row = this.db.get('SELECT * FROM persona WHERE id = ?', cardId);
    if (!row) return null;
    return { id: row.id, name: row.name, version: Number(row.version), body: row.body, source };
  }

  render(agent, { maxChars } = {}) {
    const card = this.resolve(agent);
    if (!card) return '';
    const cap = Math.max(200, Number(maxChars || this.config.maxChars || 12000));
    const editRule =
      this.config.allowAiEdit === false
        ? '你不得修改人格核心。'
        : '稳定下来的性格/说话方式可以用 guizhou_soul_update 折进卡里（每次改动自动升版本、旧版进历史）。';
    const header = `【人格核心 · ${card.name} · v${card.version}】\n> 规则层：这是当前会话的人格核心。记忆与卡冲突时，以卡为准；${editRule}\n\n`;
    const full = header + String(card.body ?? '');
    if (full.length <= cap) return full;
    return `${truncate(full, cap)}\n\n（人格核心过长已截断，完整内容请用 guizhou_persona_read 读取。）`;
  }

  isMemoryDisabled(agent) {
    const list = this.config.memoryDisabledCards;
    if (!Array.isArray(list) || list.length === 0) return false;
    try {
      const card = this.resolve(agent);
      return !!(card && list.includes(card.id));
    } catch {
      return false;
    }
  }

  importFromCards(cards, { active = '', overwrite = false } = {}) {
    if (!cards || typeof cards !== 'object') return [];
    const imported = [];
    for (const [name, body] of Object.entries(cards)) {
      if (typeof body !== 'string' || !body.trim()) continue;
      const id = safeName(name);
      if (this.db.get('SELECT id FROM persona WHERE id = ?', id) && !overwrite) continue;
      this.save({ id, name, body, note: 'imported from soul-md' });
      imported.push(id);
    }
    if (active) {
      const id = safeName(active);
      if (this.db.get('SELECT id FROM persona WHERE id = ?', id)) this.setDefault(id);
    }
    return imported;
  }
}

export function createPersonaService(opts) {
  const service = new PersonaService(opts);
  if (!opts?.skipInit) service.init();
  return service;
}
