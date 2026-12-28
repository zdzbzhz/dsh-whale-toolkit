/**
 * 旧档案导入：只读扫描 .md/.txt → 候选列表（cid 稳定）→ 只处理用户勾选的候选。
 * 写入方式：auto（有模型先提炼，否则原样）/ llm（必须模型）/ direct（原样入库）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha1, truncate, normalizeSpace } from '../util/text.js';

function firstLineOf(text) {
  const line = String(text || '')
    .split('\n')
    .find((l) => l.trim());
  return line ? line.trim().slice(0, 60) : '';
}

export class ArchiveService {
  constructor({ memory, logger = null } = {}) {
    this.memory = memory;
    this.logger = logger;
  }

  collectFiles(root, maxFiles = 50) {
    const found = [];
    const visit = (dir, depth) => {
      if (found.length >= maxFiles || depth > 3) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (found.length >= maxFiles) break;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(full, depth + 1);
        else if (/\.(md|markdown|txt)$/i.test(entry.name)) found.push(full);
      }
    };
    visit(root, 0);
    return found.slice(0, maxFiles);
  }

  splitFile(file, rel, maxChars = 1200) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    text = text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
    if (!text.trim()) return [];
    const blocks = [];
    let current = { title: '', lines: [] };
    for (const line of text.split('\n')) {
      const heading = /^#{1,3}\s+(.+?)\s*$/.exec(line);
      if (heading) {
        if (current.lines.join('\n').trim()) blocks.push({ title: current.title, body: current.lines.join('\n').trim() });
        current = { title: heading[1].trim(), lines: [] };
      } else {
        current.lines.push(line);
      }
    }
    if (current.lines.join('\n').trim()) blocks.push({ title: current.title, body: current.lines.join('\n').trim() });

    const pieces = [];
    for (const block of blocks) {
      const body = normalizeSpace(block.body);
      if (body.length < 8) continue;
      const title = block.title || firstLineOf(body);
      if (body.length <= maxChars) {
        pieces.push({ title, text: body });
        continue;
      }
      let buffer = '';
      const flush = () => {
        if (buffer.trim()) pieces.push({ title: block.title || firstLineOf(buffer), text: buffer.trim() });
        buffer = '';
      };
      for (const para of body.split(/\n{2,}/)) {
        if (buffer && (buffer + '\n\n' + para).length > maxChars) flush();
        if (para.length > maxChars) {
          for (let at = 0; at < para.length; at += maxChars) {
            pieces.push({ title: block.title || firstLineOf(para), text: para.slice(at, at + maxChars).trim() });
          }
        } else {
          buffer = buffer ? `${buffer}\n\n${para}` : para;
        }
      }
      flush();
    }
    return pieces.filter((p) => p.text.length >= 8).map((p) => ({ rel, title: p.title.slice(0, 80), text: p.text }));
  }

  /** 只读扫描目录，返回候选（不写库）。 */
  scan({ dir, maxFiles = 50, maxChars = 1200, maxCandidates = 200 } = {}) {
    const root = String(dir || '').trim();
    if (!root) throw new Error('缺少 dir');
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`目录不存在：${root}`);
    const fileLimit = Math.max(1, Math.min(500, Number(maxFiles) || 50));
    const candidateLimit = Math.max(1, Math.min(2000, Number(maxCandidates) || 200));
    const files = this.collectFiles(root, fileLimit);
    const candidates = [];
    let counter = 0;
    for (const file of files) {
      const rel = path.relative(root, file).replace(/\\/g, '/');
      for (const item of this.splitFile(file, rel, Math.max(200, Number(maxChars) || 1200))) {
        counter += 1;
        candidates.push({
          cid: sha1(`${rel}:${counter}`).slice(0, 12),
          file: rel,
          title: item.title,
          text: item.text,
          chars: item.text.length,
        });
        if (candidates.length >= candidateLimit) break;
      }
      if (candidates.length >= candidateLimit) break;
    }
    return { dir: root, files: files.length, candidates, truncated: candidates.length >= candidateLimit };
  }

  /** 只处理勾选的候选（selected 为空 = 全部）。 */
  async apply({ owner = 'local', dir, selected = [], topic = 'archive', mode = 'auto', maxFiles = 50, maxChars = 1200, maxItems = 4 } = {}) {
    if (!this.memory) return { ok: false, message: '记忆模块未启用', results: [] };
    let scanResult;
    try {
      scanResult = this.scan({ dir, maxFiles, maxChars });
    } catch (error) {
      return { ok: false, message: String(error?.message ?? error), results: [] };
    }
    const wanted = new Set((selected || []).map(String));
    const chosen = wanted.size ? scanResult.candidates.filter((c) => wanted.has(c.cid)) : scanResult.candidates;
    const llmReady = typeof this.memory.llm === 'function';
    const results = [];
    let applied = 0;
    for (const cand of chosen) {
      const useLlm = mode === 'llm' || (mode === 'auto' && llmReady);
      if (useLlm) {
        let distilled = null;
        try {
          distilled = await this.memory.distill({
            owner,
            source: `${cand.title ? `# ${cand.title}\n` : ''}${cand.text}`,
            topic,
            apply: false,
            maxItems,
            llm: this.memory.llm,
          });
        } catch (error) {
          distilled = { ok: false, message: String(error?.message ?? error), candidates: [] };
        }
        if (distilled?.ok && distilled.candidates?.length) {
          const ap = this.memory.applyCandidates(owner, distilled.candidates, { source: `archive:${cand.file}:${cand.cid}`, kind: 'archive' });
          applied += Number(ap.inserted || 0) + Number(ap.superseded || 0);
          results.push({ cid: cand.cid, file: cand.file, title: cand.title, mode: 'llm', candidates: distilled.candidates.length, inserted: ap.inserted, superseded: ap.superseded });
          continue;
        }
        if (mode === 'llm') {
          results.push({ cid: cand.cid, file: cand.file, title: cand.title, mode: 'llm', error: distilled?.message || '模型没给出候选' });
          continue;
        }
      }
      try {
        const res = this.memory.remember({
          ownerId: owner,
          topic,
          key: cand.title ? cand.title.slice(0, 60) : null,
          text: truncate(cand.text, this.memory.config.maxItemChars),
          source: `archive:${cand.file}:${cand.cid}`,
        });
        if (res.action !== 'unchanged') applied += 1;
        results.push({ cid: cand.cid, file: cand.file, title: cand.title, mode: 'direct', action: res.action });
      } catch (error) {
        results.push({ cid: cand.cid, file: cand.file, title: cand.title, mode: 'direct', error: String(error?.message ?? error) });
      }
    }
    return { ok: true, dir: scanResult.dir, files: scanResult.files, selected: chosen.length, applied, results };
  }
}
