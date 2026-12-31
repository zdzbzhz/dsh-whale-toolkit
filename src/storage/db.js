/**
 * SQLite 存储层（node:sqlite 同步 API）。表结构与 0.5.1 数据目录兼容。
 * 索引/结构在库里，人读正文在 Markdown 里。
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { ensureDir } from '../util/fsx.js';

export const SCHEMA_VERSION = 1;

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS owner (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'local',
  external_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  meta TEXT
);

CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  channel TEXT,
  workspace TEXT,
  title TEXT,
  started_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  summary TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS session_owner ON session(owner_id, last_at DESC);

CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  ts INTEGER NOT NULL,
  source TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS message_session ON message(session_id, seq);
CREATE INDEX IF NOT EXISTS message_owner ON message(owner_id, ts);

CREATE TABLE IF NOT EXISTS turn (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  start_seq INTEGER,
  end_seq INTEGER,
  summary TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  meta TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS turn_session_seq ON turn(session_id, seq);
CREATE INDEX IF NOT EXISTS turn_owner ON turn(owner_id, ended_at DESC);

CREATE TABLE IF NOT EXISTS todo (
  session_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  todos TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS now (
  owner_id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_item (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  "key" TEXT,
  text TEXT NOT NULL,
  layer TEXT NOT NULL DEFAULT 'fact',
  source TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  superseded_by TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  score REAL NOT NULL DEFAULT 1,
  meta TEXT,
  related TEXT,
  deleted_at INTEGER,
  deleted_reason TEXT
);
CREATE INDEX IF NOT EXISTS memory_owner_topic ON memory_item(owner_id, topic, updated_at DESC);
CREATE INDEX IF NOT EXISTS memory_key ON memory_item(owner_id, topic, "key");

CREATE TABLE IF NOT EXISTS memory_tombstone (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  topic TEXT,
  "key" TEXT,
  text TEXT NOT NULL,
  source TEXT,
  deleted_at INTEGER NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS tombstone_owner ON memory_tombstone(owner_id, deleted_at DESC);

CREATE TABLE IF NOT EXISTS memory_trace (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL DEFAULT 'recall',
  query TEXT,
  items TEXT,
  status TEXT NOT NULL DEFAULT 'assembled',
  sentences TEXT,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS trace_owner ON memory_trace(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS trace_session ON memory_trace(session_id, kind, created_at DESC);

CREATE TABLE IF NOT EXISTS auto_quota (
  owner_id TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner_id, day)
);

CREATE TABLE IF NOT EXISTS memory_vec (
  item_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_vec_owner ON memory_vec(owner_id);

CREATE TABLE IF NOT EXISTS memory_usage (
  owner_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  reads INTEGER NOT NULL DEFAULT 0,
  searches INTEGER NOT NULL DEFAULT 0,
  injects INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  PRIMARY KEY(owner_id, topic)
);

CREATE TABLE IF NOT EXISTS persona (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  body TEXT NOT NULL,
  description TEXT,
  updated_at INTEGER NOT NULL,
  meta TEXT
);

CREATE TABLE IF NOT EXISTS persona_history (
  persona_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT,
  body TEXT NOT NULL,
  note TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (persona_id, version)
);

CREATE TABLE IF NOT EXISTS persona_choice (
  scope TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chunk (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  speaker TEXT,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS chunk_owner ON chunk(owner_id, ts DESC);
CREATE INDEX IF NOT EXISTS chunk_session ON chunk(session_id, idx);

CREATE TABLE IF NOT EXISTS posting (
  term TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  tf INTEGER NOT NULL,
  PRIMARY KEY (term, chunk_id)
);
CREATE INDEX IF NOT EXISTS posting_chunk ON posting(chunk_id);

CREATE TABLE IF NOT EXISTS term_stats (
  term TEXT PRIMARY KEY,
  df INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS chunk_state (
  session_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  next_idx INTEGER NOT NULL DEFAULT 0,
  buf TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS module (
  id TEXT PRIMARY KEY,
  version TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  state TEXT,
  config TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts DESC);

CREATE TABLE IF NOT EXISTS mood_state (
  owner_id TEXT PRIMARY KEY,
  vals TEXT NOT NULL,
  energy TEXT NOT NULL DEFAULT '一般',
  "primary" TEXT,
  "secondary" TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mood_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  session_id TEXT,
  action TEXT NOT NULL DEFAULT 'event',
  emotion TEXT,
  intensity TEXT,
  event TEXT,
  reason TEXT,
  cue TEXT,
  changes TEXT,
  dedupe_key TEXT,
  source TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mood_event_owner ON mood_event(owner_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS mood_event_dedupe ON mood_event(owner_id, dedupe_key);

CREATE TABLE IF NOT EXISTS mood_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  vals TEXT NOT NULL,
  energy TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mood_history_owner ON mood_history(owner_id, ts);
`;

function addColumnIfMissing(db, table, column, type) {
  try {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (columns.some((c) => c.name === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch {
    /* 加列失败不影响已有库 */
  }
}

function readMetaRow(db, key) {
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function writeMetaRow(db, key, value) {
  try {
    db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  } catch {
    /* ignore */
  }
}

/** 打开数据库并确保表齐全；返回包装句柄（exec/run/get/all/tx/quickCheck/backupTo/close）。
 *  readOnly=true 时只读打开、不建目录/不加表/不写 meta（dry-run 用）。 */
export function openDatabase(file, { readOnly = false } = {}) {
  if (!readOnly) ensureDir(path.dirname(file));
  const raw = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  if (!readOnly) {
    try {
      raw.exec('PRAGMA journal_mode = WAL;');
      raw.exec('PRAGMA synchronous = NORMAL;');
      raw.exec('PRAGMA foreign_keys = OFF;');
      raw.exec('PRAGMA busy_timeout = 4000;');
      raw.exec(DDL);
      addColumnIfMissing(raw, 'memory_item', 'related', 'TEXT');
      addColumnIfMissing(raw, 'memory_trace', 'sentences', 'TEXT');
      addColumnIfMissing(raw, 'memory_item', 'deleted_at', 'INTEGER');
      addColumnIfMissing(raw, 'memory_item', 'deleted_reason', 'TEXT');
      if (!Number(readMetaRow(raw, 'schema_version') ?? 0)) writeMetaRow(raw, 'schema_version', String(SCHEMA_VERSION));
    } catch (error) {
      try {
        raw.close();
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  const statements = new Map();
  const bind = (sql) => {
    let stmt = statements.get(sql);
    if (!stmt) {
      stmt = raw.prepare(sql);
      statements.set(sql, stmt);
    }
    return stmt;
  };
  const fix = (params) => params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

  return {
    raw,
    file,
    exec(sql) {
      raw.exec(sql);
    },
    run(sql, ...params) {
      return bind(sql).run(...fix(params));
    },
    get(sql, ...params) {
      return bind(sql).get(...fix(params)) ?? null;
    },
    all(sql, ...params) {
      return bind(sql).all(...fix(params));
    },
    tx(fn) {
      raw.exec('BEGIN');
      try {
        const result = fn();
        raw.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw error;
      }
    },
    quickCheck() {
      try {
        const row = raw.prepare('PRAGMA quick_check').get();
        return String(row ? Object.values(row)[0] : 'unknown');
      } catch (error) {
        return `error: ${error?.message ?? error}`;
      }
    },
    backupTo(target) {
      raw.exec(`VACUUM INTO '${String(target).replace(/'/g, "''")}'`);
      return target;
    },
    close() {
      try {
        statements.clear();
        raw.close();
      } catch {
        /* ignore */
      }
    },
  };
}


