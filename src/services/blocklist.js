/**
 * 禁读清单：dates（YYYY-MM-DD）与 sessions（会话 id 片段，不区分大小写）。
 * 命中的会话/日期不读、不索引、不注入、不进读回；清单文件每 10 秒最多重读一次。
 * 文件坏了就退回配置里的静态清单，绝不影响对话。
 */
import fs from 'node:fs';
import { readJson } from '../util/fsx.js';

const REREAD_INTERVAL_MS = 10_000;

export function bjDay(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n + 8 * 3600e3).toISOString().slice(0, 10);
}

export class Blocklist {
  constructor({ file = '', dates = [], sessions = [] } = {}) {
    this.file = String(file || '');
    this.staticDates = new Set((dates || []).map(String));
    this.staticSessions = (sessions || []).map((s) => String(s).toLowerCase()).filter(Boolean);
    this.dates = new Set(this.staticDates);
    this.sessions = [...this.staticSessions];
    this.checkedAt = 0;
    this.seenMtime = -1;
  }

  /** 热更新清单配置（同一个实例，所有持有引用的服务立刻生效）。 */
  reconfigure({ file = '', dates = [], sessions = [] } = {}) {
    this.file = String(file || '');
    this.staticDates = new Set((dates || []).map(String));
    this.staticSessions = (sessions || []).map((s) => String(s).toLowerCase()).filter(Boolean);
    this.dates = new Set(this.staticDates);
    this.sessions = [...this.staticSessions];
    this.checkedAt = 0;
    this.seenMtime = -1;
  }

  reload(now = Date.now()) {
    if (!this.file) return;
    if (now - this.checkedAt < REREAD_INTERVAL_MS) return;
    this.checkedAt = now;
    try {
      const stat = fs.statSync(this.file);
      if (stat.mtimeMs === this.seenMtime) return;
      this.seenMtime = stat.mtimeMs;
      const parsed = readJson(this.file, null);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('blocklist json 不是对象');
      this.dates = new Set([...this.staticDates, ...((parsed.dates || []).map(String))]);
      const fromFile = (parsed.sessions || []).map((s) => String(s).toLowerCase());
      this.sessions = [...new Set([...this.staticSessions, ...fromFile])];
    } catch {
      this.seenMtime = -1;
      this.dates = new Set(this.staticDates);
      this.sessions = [...this.staticSessions];
    }
  }

  sessionBlocked(sessionId, now = Date.now()) {
    this.reload(now);
    const sid = String(sessionId ?? '').toLowerCase();
    if (!sid) return false;
    return this.sessions.some((fragment) => fragment && sid.includes(fragment));
  }

  dayBlocked(ts, now = Date.now()) {
    this.reload(now);
    return this.dates.has(bjDay(ts));
  }

  blocked(sessionId, ts, now = Date.now()) {
    return this.sessionBlocked(sessionId, now) || this.dayBlocked(ts, now);
  }
}
