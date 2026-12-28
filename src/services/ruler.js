/**
 * 说话尺 / 风格尺：从用户自己说过的话里长出来（内存中，每会话一份）。
 *   1) 词频：用户常挂嘴边的话证据价值低，偶尔说的词价值高 → speakRarity。
 *   2) 半个词：二字片段反复出现、几乎没单独整段用过、左右邻居熵很低 → 判成碎片丢掉。
 *   3) 问句门槛：样本够多时，信息量低于 queryGate 的句子不做跨会话召回。
 */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/u;

const DEFAULTS = {
  enabled: true,
  fragmentMin: 3,
  wholeMin: 2,
  entropyThreshold: 0.7,
  neighborCap: 8,
  sampleMin: 20,
  queryGate: 0.8,
};

function hanRuns(text) {
  const runs = [];
  let acc = '';
  for (const ch of String(text ?? '')) {
    if (HAN.test(ch)) {
      acc += ch;
    } else if (acc) {
      runs.push(acc);
      acc = '';
    }
  }
  if (acc) runs.push(acc);
  return runs;
}

function termSet(text) {
  const lower = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]*/g)) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  for (const run of hanRuns(lower)) {
    if (run.length === 1) {
      out.add(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2));
  }
  return out;
}

function shannon(map) {
  let total = 0;
  for (const n of map.values()) total += n;
  if (!total) return 0;
  let h = 0;
  for (const n of map.values()) {
    const p = n / total;
    h -= p * Math.log2(p);
  }
  return h;
}

export class SpeakRuler {
  constructor(config = {}) {
    this.config = { ...DEFAULTS, ...config };
    this.states = new Map();
    this.historyDone = new Set();
  }

  state(sid) {
    const key = String(sid || '');
    let rec = this.states.get(key);
    if (!rec) {
      rec = {
        n: 0,
        freq: new Map(),
        inside: new Map(),
        whole: new Map(),
        left: new Map(),
        right: new Map(),
        dropped: new Set(),
        version: 0,
      };
      this.states.set(key, rec);
    }
    return rec;
  }

  countNeighbor(rec, side, pair, char) {
    const bucket = side === 'L' ? rec.left : rec.right;
    let dist = bucket.get(pair);
    if (!dist) {
      dist = new Map();
      bucket.set(pair, dist);
    }
    if (dist.capped) return;
    dist.set(char, (dist.get(char) || 0) + 1);
    if (dist.size >= this.config.neighborCap) {
      dist.capped = true;
      dist.clear();
    }
  }

  sideEntropy(rec, side, pair) {
    const dist = (side === 'L' ? rec.left : rec.right).get(pair);
    if (!dist) return 0;
    return dist.capped ? 99 : shannon(dist);
  }

  verdict(rec, pair) {
    const rareEnough = (rec.whole.get(pair) || 0) < this.config.wholeMin;
    const entropyLow = Math.min(this.sideEntropy(rec, 'L', pair), this.sideEntropy(rec, 'R', pair)) <= this.config.entropyThreshold;
    return rareEnough && entropyLow;
  }

  judge(rec, pair) {
    const drop = this.verdict(rec, pair);
    if (drop === rec.dropped.has(pair)) return;
    if (drop) rec.dropped.add(pair);
    else rec.dropped.delete(pair);
    rec.version += 1;
  }

  record(sid, text) {
    if (this.config.enabled === false) return;
    const line = String(text ?? '').trim();
    if (!line || line.length > 1000) return;
    const rec = this.state(sid);
    rec.n += 1;
    for (const term of termSet(line)) rec.freq.set(term, (rec.freq.get(term) || 0) + 1);
    for (const run of hanRuns(line)) {
      const chars = [...run];
      const used = (rec.whole.get(run) || 0) + 1;
      rec.whole.set(run, used);
      if (used === this.config.wholeMin && rec.dropped.has(run)) {
        rec.dropped.delete(run);
        rec.version += 1;
      }
      if (chars.length <= 2) continue;
      for (let i = 0; i + 1 < chars.length; i += 1) {
        const pair = chars[i] + chars[i + 1];
        const seen = (rec.inside.get(pair) || 0) + 1;
        rec.inside.set(pair, seen);
        this.countNeighbor(rec, 'L', pair, i > 0 ? chars[i - 1] : '边');
        this.countNeighbor(rec, 'R', pair, i + 2 < chars.length ? chars[i + 2] : '边');
        if (seen >= this.config.fragmentMin) this.judge(rec, pair);
      }
    }
  }

  shouldDrop(sid, term) {
    if (this.config.enabled === false) return false;
    return this.state(sid).dropped.has(String(term));
  }

  /** 首次用到某会话的尺子时，从历史用户消息补齐（只做一次，最多 2000 句）。 */
  ensureHistory(sid, loadTexts) {
    const key = String(sid || '');
    if (!key || this.historyDone.has(key)) return;
    this.historyDone.add(key);
    try {
      const rows = loadTexts();
      if (Array.isArray(rows)) for (const row of rows.slice(-2000)) this.record(key, row);
    } catch {
      /* 补不上就算了 */
    }
  }

  /** 词在用户自己嘴里有多稀有（0..1）；样本不足返回 1。 */
  speakRarity(sid, term) {
    if (this.config.enabled === false) return 1;
    const rec = this.state(sid);
    if (rec.n < this.config.sampleMin) return 1;
    const ceiling = Math.log(rec.n + 1);
    if (!(ceiling > 0)) return 1;
    const value = Math.log((rec.n + 1) / ((rec.freq.get(term) || 0) + 1)) / ceiling;
    return value > 0 ? Math.min(1, value) : 0;
  }

  /** 一句查询的信息量；样本不足返回 Infinity（不设门槛）。 */
  infoAmount(sid, terms, dfLookup) {
    const rec = this.state(sid);
    if (rec.n < this.config.sampleMin) return Infinity;
    const ceiling = Math.log(rec.n + 1);
    if (!(ceiling > 0)) return Infinity;
    let sum = 0;
    for (const term of terms) {
      if (!dfLookup || !(dfLookup(term) > 0)) continue;
      if (rec.dropped.has(term)) continue;
      sum += Math.log((rec.n + 1) / ((rec.freq.get(term) || 0) + 1));
    }
    return sum / ceiling;
  }

  allowQuery(sid, terms, dfLookup) {
    if (this.config.enabled === false) return true;
    return this.infoAmount(sid, terms, dfLookup) >= Math.max(0, Number(this.config.queryGate) || 0);
  }

  forget(sid) {
    this.states.delete(String(sid || ''));
    this.historyDone.delete(String(sid || ''));
  }
}

