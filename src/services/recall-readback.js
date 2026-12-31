/**
 * 召回读回层：第一轮读回、今日切片、日记尾部、topic 热度、时间行。
 * 由 src/services/recall.js 的 RecallInjector 委托调用；对外导出路径不变（recall.js 再导出）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { todayKey } from '../util/text.js';

/** 今日切片里要剔掉的噪音子串（2026-12-28 重写清洗链时改了顺序）。 */
const DIGEST_NOISE = [
  '可能相关的记忆，仅供参考',
  'SCHEDULE REMINDER BATCH',
  '<system-reminder>',
  'Browser time zone for this request',
  'Time sampled while preparing turn',
  'Current runtime context',
];

/** 今日切片的一行洗澡：去标题、去噪音、去 user_message 标签、压空白。 */
function cleanDigestLine(line) {
  if (!line || line.startsWith('#')) return '';
  for (const noise of DIGEST_NOISE) {
    if (line.includes(noise)) return '';
  }
  return line.replace(/<\/?user_message[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}


/** 取 markdown 里某个 `## name` 段落（到下一个 `## ` 为止）。 */
function sectionOf(md, name) {
  const source = String(md ?? '');
  const re = new RegExp(`^##\\s+${name}\\s*$`, 'm');
  const m = re.exec(source);
  if (!m) return '';
  const rest = source.slice(m.index + m[0].length);
  const next = /^##\s+/m.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

/** 旧式待办抓取：先找含「待办」的段取前 8 条 `- `，否则末尾 6 条。 */
function todosOf(text) {
  const source = String(text ?? '');
  const m = /(^|\n)##?\s*[^\n]*待办[^\n]*\n([\s\S]{0,1200})/.exec(source);
  if (m) return m[2].split('\n').filter((l) => l.startsWith('- ')).slice(0, 8).join('\n');
  return source.split('\n').filter((l) => /^-\s/.test(l)).slice(-6).join('\n');
}

/** 「现在：YYYY-MM-DD HH:mm 星期X」——动态上下文用（默认 Asia/Shanghai）。 */
export function formatNowLine(timeZone = 'Asia/Shanghai', now = Date.now()) {
  const tz = String(timeZone || 'Asia/Shanghai');
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'long',
    }).formatToParts(new Date(now));
    const pick = (type) => parts.find((p) => p.type === type)?.value || '';
    const digits = (type) => pick(type).replace(/[^0-9]/g, '');
    const year = digits('year');
    const month = digits('month').padStart(2, '0');
    const day = digits('day').padStart(2, '0');
    const hour = digits('hour').padStart(2, '0');
    const minute = digits('minute').padStart(2, '0');
    return `现在：${year}-${month}-${day} ${hour}:${minute} ${pick('weekday')}`;
  } catch {
    return '';
  }
}

/** 读回构建器：持有 RecallInjector 引用（config/session/memory/moodProvider 都从它实时读）。 */
export class RecallReadback {
  constructor(recall) {
    this.recall = recall;
  }

  resolveTodayDir() {
    const candidates = [];
    if (this.recall.config.todayDir) candidates.push(String(this.recall.config.todayDir));
    if (process.env.DSH_HOME) candidates.push(path.join(process.env.DSH_HOME, 'sessions-text'));
    for (const dir of candidates) {
      try {
        if (fs.statSync(dir).isDirectory()) return dir;
      } catch {
        /* 试下一个 */
      }
    }
    return '';
  }

  dayBlockedNow(now = Date.now()) {
    try {
      if (this.recall.session?.blocklist?.dayBlocked) return this.recall.session.blocklist.dayBlocked(now);
      // 原先写的是 this.retrieval（不存在，应为 recall.retrieval），这条兜底从来没生效过
      if (this.recall.retrieval?.blocklist?.dayBlocked) return this.recall.retrieval.blocklist.dayBlocked(now);
    } catch {
      /* ignore */
    }
    return false;
  }

  /** 今日切片尾部：去噪音行、去标签、压空白，截尾（半行在 300 字内丢掉）。 */
  readTodayFlow(now = Date.now(), chars = this.recall.config.readbackTodayChars) {
    const day = todayKey(now);
    if (this.dayBlockedNow(now)) return '';
    let raw = '';
    try {
      const dir = this.resolveTodayDir();
      if (!dir) return '';
      raw = zlib.gunzipSync(fs.readFileSync(path.join(dir, `${day}.txt.gz`))).toString('utf8');
    } catch {
      return '';
    }
    const body = raw
      .split('\n')
      .map(cleanDigestLine)
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!body) return '';
    const cap = Math.max(50, Number(chars) || 1200);
    if (body.length <= cap) return body;
    const tail = body.slice(body.length - cap);
    const breakAt = tail.indexOf('\n');
    if (breakAt >= 0 && breakAt < 300) {
      const afterLine = tail.slice(breakAt + 1);
      if (afterLine) return afterLine;
    }
    // 没有近处换行：从第一个句读/空白边界之后开始，别从半个词（如 vices/ruler.js。 ）切起
    const punct = /(?:[\n。！？；]|[.!?;](?=\s|$))/.exec(tail.slice(0, 200));
    if (punct) {
      const afterPunct = tail.slice(punct.index + 1).replace(/^[ \t]+/, '');
      // 边界正好落在截断片尾部时 afterPunct 会为空：退回整段 tail，别把今日流水弄成空
      if (afterPunct) return afterPunct;
    }
    const gap = tail.search(/\s/);
    if (gap >= 0 && gap < 200) {
      const afterGap = tail.slice(gap + 1);
      if (afterGap) return afterGap;
    }
    return tail;
  }

  /** 日记尾部：按行首 YYYY-MM-DD 切块取最后 N 块。 */
  readDiaryTail() {
    const file = String(this.recall.config.readbackDiaryFile || '').trim();
    if (!file) return '';
    let raw = '';
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
    const count = Math.max(1, Number(this.recall.config.readbackDiarySections) || 2);
    const starts = [];
    const re = /^(\d{4}-\d{2}-\d{2})/gm;
    let m;
    while ((m = re.exec(raw))) starts.push({ at: m.index, day: m[1] });
    if (!starts.length) return raw.slice(-2000).trim();
    return raw.slice(starts[Math.max(0, starts.length - count)].at).trim();
  }

  diaryLabel() {
    const count = Math.max(1, Number(this.recall.config.readbackDiarySections) || 2);
    return count === 2 ? '最后两段' : `最后${count}段`;
  }

  readDiaryRaw() {
    try {
      return fs.readFileSync(String(this.recall.config.readbackDiaryFile || '').trim(), 'utf8');
    } catch {
      return '';
    }
  }

  renderHotTopics(owner) {
    if (!this.recall.memory?.usageOf) return '';
    try {
      const rows = this.recall.memory
        .usageOf(owner)
        .topics.map((t) => ({ name: t.topic, score: Number(t.hotness) || 0 }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score);
      if (!rows.length) return '';
      return rows.map((r) => `${r.name} ${r.score.toFixed(1)}`).join(' · ');
    } catch {
      return '';
    }
  }

  /** 第一轮读回：段序与旧 readback 对齐，受 readbackMaxChars 总上限约束。 */
  buildFirstTurnReadback(owner, sid, { memoryOff = false } = {}) {
    const cfg = this.recall.config;
    const parts = [];
    // 分层记忆模块停用时 recall.memory 为 null：按「记忆关着」处理，不注入任何记忆段
    const memoryOn = !memoryOff && !!this.recall.memory;
    parts.push(`## 现在\n${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);

    let nowText = '';
    try {
      if (this.recall.memory?.getNow) nowText = this.recall.memory.getNow(owner).text || '';
    } catch {
      nowText = '';
    }
    const nowLines = String(nowText)
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('>'))
      .join('\n')
      .trim();
    if (nowLines) parts.push(`## 此刻（now.md，会过期，但先接上）\n${nowLines}`);

    if (cfg.readbackToday !== false) {
      const flow = this.readTodayFlow(Date.now(), cfg.readbackTodayChars);
      if (flow) parts.push(`## 今天到目前为止（含其他会话）\n${flow}`);
    }
    if (cfg.readbackHotTopics !== false) {
      const hot = this.renderHotTopics(owner);
      if (hot) parts.push(`## topic 热度（越用越热）\n${hot}`);
    }

    let coreText = '';
    if (memoryOn) {
      try {
        coreText = this.recall.memory?.getCore ? this.recall.memory.getCore(owner) || '' : '';
      } catch {
        coreText = '';
      }
      parts.push(`## 记忆 · 主要工作\n${sectionOf(coreText, '主要工作') || '（没读到）'}`);
      const rules = sectionOf(coreText, '干活时的硬规矩');
      const rulesShown = cfg.readbackCoreRulesFull === true ? rules : rules.split('\n').filter((l) => l.startsWith('- ')).slice(0, 5).join('\n');
      parts.push(`## 记忆 · 硬规矩\n${rulesShown}`);
    }

    const diaryRaw = this.readDiaryRaw();
    let chunks = null;
    try {
      chunks = this.recall.session?.readbackChunks ? this.recall.session.readbackChunks(owner, sid, { topicsText: '' }) : null;
    } catch {
      chunks = null;
    }
    const todoText = todosOf(diaryRaw) || todosOf(coreText) || chunks?.todoTable || '（没读到待办）';
    parts.push(`## 待办\n${todoText}`);

    if (cfg.readbackDiary !== false) {
      const diary = this.readDiaryTail();
      if (diary) parts.push(`## 日记 · ${this.diaryLabel()}\n${diary}`);
    }

    if (chunks?.recent) parts.push(`## 最近会话摘要\n${chunks.recent}`);
    if (memoryOn && this.recall.memory?.renderIndex) {
      try {
        const topicsText = this.recall.memory.renderIndex(owner, Math.min(800, Number(cfg.maxTotalChars) || 1200) / 2);
        if (topicsText) parts.push(`## 记忆主题\n${topicsText}`);
      } catch {
        /* ignore */
      }
    }
    if (memoryOn && this.recall.moodProvider) {
      try {
        const mood = this.recall.moodProvider();
        const moodText = mood && typeof mood.renderReadback === 'function' ? mood.renderReadback(owner) : '';
        if (moodText) parts.push(`## 最近的事\n${moodText}`);
      } catch {
        /* ignore */
      }
    }

    const cap = Math.max(200, Number(cfg.readbackMaxChars) || 4600);
    let out = parts.join('\n\n');
    if (out.length > cap) out = `${out.slice(0, cap)}\n…（已截断，完整内容用 --full 或直接读文件）`;
    return out;
  }

  /** 今日切片读回（30 秒缓存）。 */
  readTodayDigest(now = Date.now()) {
    const day = todayKey(now);
    if (this.recall.digestCache.day === day && now - this.recall.digestCache.at < 30_000) return this.recall.digestCache.text;
    let text = '';
    try {
      const body = this.readTodayFlow(now, this.recall.config.todayDigestChars);
      if (body) text = `【今天到目前为止（含其他会话）】\n${body}`;
    } catch {
      text = '';
    }
    this.recall.digestCache = { at: now, day, text };
    return text;
  }
}
