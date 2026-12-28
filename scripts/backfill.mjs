#!/usr/bin/env node
/**
 * 历史会话回填：把 DSH 会话日志里的 user/assistant 消息灌进鲸鱼工具箱的 SQLite 与检索索引。
 * 只读 DSH 的 sessions 目录；只写鲸鱼工具箱自己的 dataDir；默认跳过子代理会话。
 * 用法：node scripts/backfill.mjs [--dataDir DIR] [--sessions-root DIR] [--since-days N] [--dry-run] [--include-subagents]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createApp } from '../src/app.js';

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const flag = (name) => argv.includes(name);
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));
const sessionsRoot = path.resolve(option('--sessions-root', path.join(dshHome, 'sessions')));
const sinceDays = Number(option('--since-days', '0')) || 0;
const dryRun = flag('--dry-run');
const includeSubagents = flag('--include-subagents');
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const REPLAY_TYPES = new Set(['user/message', 'assistant/message', 'turn/start', 'turn/end', 'todo/write', 'session/title']);

function findSessionFiles(dir, out = []) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const full = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) findSessionFiles(full, out);
    else if (name === 'session.v4.jsonl.zstd' || name === 'session.jsonl') out.push(full);
  }
  return out;
}

function readSessionFile(file) {
  const raw = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return raw.toString('utf8');
  const chunks = [];
  let cursor = 0;
  for (;;) {
    const start = raw.indexOf(FRAME_MAGIC, cursor);
    if (start < 0) break;
    let end = raw.indexOf(FRAME_MAGIC, start + 4);
    if (end < 0) end = raw.length;
    try {
      chunks.push(zlib.zstdDecompressSync(raw.subarray(start, end)).toString('utf8'));
    } catch {
      /* 坏帧跳过 */
    }
    cursor = end;
  }
  return chunks.join('');
}

function parseLines(text) {
  const events = [];
  let header = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj && obj.type === 'session') header = obj;
    else if (obj && typeof obj.type === 'string') events.push(obj);
  }
  return { header, events };
}

const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: dryRun });
app.init();
const sessionService = app.get('session');
const retrieval = app.get('retrieval');
const files = findSessionFiles(sessionsRoot);
const cutoff = sinceDays > 0 ? Date.now() - sinceDays * 86400000 : 0;
let scanned = 0;
let skipped = 0;
let processed = 0;
const beforeMessages = sessionService.stats().messages;
const startedAt = Date.now();

for (const file of files) {
  scanned += 1;
  if (cutoff) {
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        skipped += 1;
        continue;
      }
    } catch {
      /* ignore */
    }
  }
  let decoded;
  try {
    decoded = readSessionFile(file);
  } catch {
    skipped += 1;
    continue;
  }
  const { header, events } = parseLines(decoded);
  if (!header) {
    skipped += 1;
    continue;
  }
  if (!includeSubagents && header.origin === 'subagent') {
    skipped += 1;
    continue;
  }
  if (cutoff && Number(header.createdAt || 0) && Number(header.createdAt) < cutoff) {
    skipped += 1;
    continue;
  }
  const sessionId = String(header.id || path.basename(path.dirname(file)));
  if (!sessionId) {
    skipped += 1;
    continue;
  }
  let title = null;
  for (const e of events) if (e.type === 'session/title' && e.data && typeof e.data.title === 'string') title = e.data.title;
  const session = {
    id: sessionId,
    title: title || undefined,
    header: {
      cwd: header.cwd,
      origin: header.origin,
      parentSession: header.parentSession,
      createdAt: header.createdAt,
      channel: sessionId.startsWith('onebot') ? 'qq' : undefined,
    },
  };
  if (dryRun) {
    const count = events.filter((e) => e.type === 'user/message' || e.type === 'assistant/message').length;
    console.log(`[dry] ${sessionId}  ${count} 条消息  ${title || ''}`);
    processed += 1;
    continue;
  }
  try {
    for (const e of events) if (REPLAY_TYPES.has(e.type)) sessionService.ingest(session, e);
    retrieval.flushSession(sessionId);
    processed += 1;
  } catch (error) {
    skipped += 1;
    console.error(`skip ${sessionId}: ${error?.message ?? error}`);
  }
}

const after = sessionService.stats();
console.log(
  JSON.stringify(
    {
      dataDir,
      sessionsRoot,
      scannedFiles: scanned,
      sessionsProcessed: processed,
      skipped,
      messagesBefore: beforeMessages,
      messagesAfter: after.messages,
      messagesAdded: after.messages - beforeMessages,
      chunks: retrieval.stats().chunks,
      dryRun,
      seconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    },
    null,
    2,
  ),
);
app.dispose();
