#!/usr/bin/env node
/**
 * 把 profile 的 cordis.patch.yml 里 dsh-soul-md 的 sessions 映射（会话 → 卡名 / none）
 * 复制进鲸鱼工具箱的 persona_choice 表（scope = session:<id>，persona_id = 卡 id 或 'none'）。
 * 只读 profile 的 YAML（不写它）；只写 <dataDir>/guizhou.sqlite；可重复跑。
 * 用法：node scripts/migrate-soul-sessions.mjs [--patch FILE] [--dataDir DIR] [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/app.js';
import { safeName } from '../src/util/fsx.js';

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const dryRun = argv.includes('--dry-run');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const dataDir = path.resolve(option('--dataDir', process.env.GUIZHOU_DATA_DIR || path.join(dshHome, 'guizhou')));
const defaultPatch = path.join(dshHome, 'profiles', process.env.DSH_PROFILE || 'desktop', 'cordis.patch.yml');
const patchFile = path.resolve(option('--patch', defaultPatch));

/** 从 cordis.patch.yml 文本里解析 soul-md 行的 sessions 映射（纯函数）。 */
export function parseSoulMdSessions(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const result = {};
  let inSoul = false;
  let sessionsIndent = -1;
  for (const line of lines) {
    if (/^-\s+id:\s*["']?soul-md["']?\s*$/.test(line)) {
      inSoul = true;
      sessionsIndent = -1;
      continue;
    }
    if (inSoul && /^-\s+/.test(line)) {
      inSoul = false;
      sessionsIndent = -1;
      continue;
    }
    if (!inSoul) continue;
    const header = /^(\s+)sessions:\s*$/.exec(line);
    if (header) {
      sessionsIndent = header[1].length;
      continue;
    }
    if (sessionsIndent < 0 || !line.trim()) continue;
    const indent = /^(\s*)/.exec(line)[1].length;
    if (indent <= sessionsIndent) {
      sessionsIndent = -1;
      continue;
    }
    const entry = /^\s*['"]?([^'":#][^'":#]*?)['"]?\s*:\s*['"]?([^'"#]*?)['"]?\s*(?:#.*)?$/.exec(line);
    if (!entry) continue;
    const key = String(entry[1]).trim();
    if (key) result[key] = String(entry[2]).trim();
  }
  return result;
}

function main() {
  if (!fs.existsSync(patchFile)) {
    console.error(`找不到 patch 文件：${patchFile}`);
    process.exit(2);
  }
  const sessions = parseSoulMdSessions(fs.readFileSync(patchFile, 'utf8'));
  const entries = Object.entries(sessions);
  if (entries.length === 0) {
    console.error(`在 ${patchFile} 里没找到 soul-md.sessions（检查 id 是否为 soul-md）`);
    process.exit(1);
  }
  const app = createApp({ ctx: null, config: { dataDir, settingsUi: { enabled: false } }, readOnly: dryRun });
  app.init();
  try {
    const persona = app.get('persona');
    const cards = new Set(persona.list().map((c) => c.id));
    const before = new Map(app.db.all('SELECT scope, persona_id FROM persona_choice').map((r) => [r.scope, r.persona_id]));
    let applied = 0;
    let noneCount = 0;
    let sameCount = 0;
    let unknownCards = 0;
    const plan = [];
    for (const [sid, raw] of entries) {
      const value = String(raw ?? '').trim();
      if (!value) continue;
      let target;
      if (value === 'none') target = 'none';
      else {
        const id = safeName(value);
        if (cards.has(id)) target = id;
        else {
          unknownCards += 1;
          console.log(`跳过：${sid} → 「${value}」在鲸鱼工具箱里没有这张卡（已有卡：${[...cards].join('、')}）`);
          continue;
        }
      }
      const scope = `session:${sid}`;
      if (before.get(scope) === target) sameCount += 1;
      plan.push({ scope, personaId: target, from: value });
      if (!dryRun) {
        const res = persona.select(scope, target);
        if (res.personaId === target) applied += 1;
      }
      if (target === 'none') noneCount += 1;
    }
    console.log(`patch：${patchFile}`);
    console.log(`dataDir：${dataDir} ｜ 解析到 soul-md.sessions ${entries.length} 条；已有 persona_choice ${before.size} 条`);
    if (dryRun) {
      for (const p of plan) console.log(`  ${p.scope} → ${p.personaId}${p.personaId === 'none' ? '（不用卡）' : ''}${before.get(p.scope) === p.personaId ? '（已是）' : ''}`);
    }
    console.log(JSON.stringify({ parsed: entries.length, planned: plan.length, applied: dryRun ? 0 : applied, alreadySame: sameCount, none: noneCount, unknownCards, dryRun }, null, 2));
  } finally {
    app.dispose();
  }
}

if (process.argv[1]?.endsWith('migrate-soul-sessions.mjs')) main();
