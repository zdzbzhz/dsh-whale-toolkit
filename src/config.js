/**
 * 配置：默认值、合并、归一化、白名单与 config.json 持久化。
 * 配置的「单一来源」是 src/config-manifest.js：DEFAULT_CONFIG、归一化规则、EDITABLE_KEYS、
 * 模块 configSchema、两个设置页面的字段列表都从那份清单派生，这里只负责合并/读写。
 * 优先级：DSH 行配置 > <dataDir>/config.json > 默认值。
 */
import path from 'node:path';
import os from 'node:os';
import { readJson, atomicWrite } from './util/fsx.js';
import { CONFIG_MANIFEST, settingsFields } from './config-manifest.js';

export { settingsFields };

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setPath(target, dotted, value) {
  const keys = dotted.split('.');
  let cursor = target;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (!isPlainObject(cursor[keys[i]])) cursor[keys[i]] = {};
    cursor = cursor[keys[i]];
  }
  cursor[keys[keys.length - 1]] = value;
}

function getPath(source, dotted) {
  return dotted.split('.').reduce((acc, key) => (isPlainObject(acc) ? acc[key] : undefined), source);
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function buildDefaults() {
  const out = {};
  for (const entry of CONFIG_MANIFEST) setPath(out, entry.key, cloneValue(entry.def));
  return out;
}

export const DEFAULT_CONFIG = buildDefaults();

export function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

export function resolveDataDir(config = {}, env = process.env) {
  const explicit = String(config.dataDir ?? '').trim();
  if (explicit) return path.resolve(explicit);
  const fromEnv = String(env.GUIZHOU_DATA_DIR ?? '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const home = String(env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh');
  return path.resolve(path.join(home, 'guizhou'));
}

export function loadFileConfig(dataDir) {
  const parsed = readJson(path.join(dataDir, 'config.json'), null);
  return isPlainObject(parsed) ? parsed : {};
}

export function buildConfig({ rowConfig = {}, env = process.env } = {}) {
  const dataDir = resolveDataDir(rowConfig, env);
  const fileConfig = loadFileConfig(dataDir);
  const config = deepMerge(deepMerge(cloneDefaults(), fileConfig), rowConfig ?? {});
  config.dataDir = dataDir;
  return { config, dataDir, fileConfig };
}

function bound(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

/** 识别字符串形式的布尔值（'false'/'0'/'off' 等），避免 'false' 被 `!== false` 当成 true。 */
function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (['false', '0', 'off', 'no'].includes(s)) return false;
    if (['true', '1', 'on', 'yes'].includes(s)) return true;
  }
  return undefined;
}

function normalizeValue(value, entry) {
  switch (entry.type) {
    case 'boolOn': {
      const b = parseBool(value);
      return b === false ? false : true;
    }
    case 'boolOff': {
      const b = parseBool(value);
      return b === true;
    }
    case 'int':
    case 'num':
      return bound(value, entry.min ?? -Infinity, entry.max ?? Infinity, entry.def);
    case 'str':
      return String(value ?? entry.def);
    case 'strFallback':
      return String(value || entry.def);
    case 'enum':
      return entry.values.includes(String(value)) ? String(value) : entry.def;
    case 'raw':
    default:
      return value === undefined ? cloneValue(entry.def) : value;
  }
}

const CONFIG_SECTIONS = ['persona', 'recall', 'memory', 'retrieval', 'mood', 'autoMemory', 'embeddings', 'llm', 'selfUpdate', 'backup', 'tools', 'privacy', 'modules', 'settingsUi', 'pet'];
const NESTED_OBJECTS = ['persona.names', 'recall.ruler', 'memory.sessionSwitch', 'mood.behavior', 'mood.auto'];

export function normalizeConfig(config) {
  const defaults = cloneDefaults();
  for (const section of CONFIG_SECTIONS) {
    // 坏段（字符串/数组/null）回落到该段的默认值，而不是空对象（否则 enabled 等标志会变 undefined）
    if (!isPlainObject(config[section])) config[section] = defaults[section];
  }
  for (const dotted of NESTED_OBJECTS) {
    if (!isPlainObject(getPath(config, dotted))) setPath(config, dotted, cloneValue(getPath(defaults, dotted)));
  }
  for (const entry of CONFIG_MANIFEST) {
    setPath(config, entry.key, normalizeValue(getPath(config, entry.key), entry));
  }

  const r = config.recall;
  // 旧配置里可能残留的「外部聊天尾」字段：功能已移除，统一丢掉
  delete r.readbackFishCabin;
  delete r.readbackFishCabinFile;
  delete r.readbackFishCabinCount;
  delete r.cabinLabels;

  const mem = config.memory;
  if (!isPlainObject(mem.sessionSwitch.sessions)) mem.sessionSwitch.sessions = {};

  const ret = config.retrieval;
  if (ret.chunkMaxChars < ret.chunkMinChars) ret.chunkMaxChars = ret.chunkMinChars;

  return config;
}

/** 设置页可写的键（清单里 editable 的条目）。 */
export const EDITABLE_KEYS = CONFIG_MANIFEST.filter((entry) => entry.editable).map((entry) => entry.key);

/** 默认值 + 文件配置（完整运行时视图）。 */
export function parent(fileConfig) {
  return deepMerge(cloneDefaults(), fileConfig);
}

/** 只写与默认值不同的部分；dataDir 只要文件里写过就保留。 */
function changedOnly(full) {
  const defaults = cloneDefaults();
  const out = {};
  for (const [key, value] of Object.entries(full)) {
    if (key === 'dataDir') {
      if (typeof value === 'string' && value.trim() !== '') out.dataDir = value;
      continue;
    }
    if (isPlainObject(value) && isPlainObject(defaults[key])) {
      const sub = {};
      for (const [k2, v2] of Object.entries(value)) {
        if (JSON.stringify(v2) !== JSON.stringify(defaults[key][k2])) sub[k2] = v2;
      }
      if (Object.keys(sub).length) out[key] = sub;
    } else if (JSON.stringify(value) !== JSON.stringify(defaults[key])) {
      out[key] = value;
    }
  }
  return out;
}

/** 已移除功能留下的旧 recall 字段：读写配置时顺手丢掉。 */
const REMOVED_RECALL_KEYS = ['readbackFishCabin', 'readbackFishCabinFile', 'readbackFishCabinCount', 'cabinLabels'];

function dropRemovedRecallKeys(config) {
  if (config && config.recall && typeof config.recall === 'object') {
    for (const key of REMOVED_RECALL_KEYS) delete config.recall[key];
  }
  return config;
}

function diffKeys(before, after, prefix = '') {
  const out = [];
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const key of keys) {
    const a = before?.[key];
    const b = after?.[key];
    const dotted = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(a) || isPlainObject(b)) {
      if (isPlainObject(a) && isPlainObject(b)) out.push(...diffKeys(a, b, dotted));
      else if (isPlainObject(b)) out.push(...diffKeys({}, b, dotted));
      else out.push(...diffKeys(a, {}, dotted));
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push(dotted);
    }
  }
  return out;
}

/** 把设置页提交的 patch 合并进 config.json。返回 { config, applied, fileKeys }：
 *  applied = 真正被白名单接受并写进去的 key；fileKeys = config.json 里实际发生变化的 key。 */
export function persistConfigPatch(dataDir, patch) {
  const fileConfig = loadFileConfig(dataDir);
  const next = dropRemovedRecallKeys(parent(fileConfig));
  const before = changedOnly(next);
  const applied = [];
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined || !EDITABLE_KEYS.includes(key)) continue;
    setPath(next, key, value);
    applied.push(key);
  }
  const after = changedOnly(next);
  atomicWrite(path.join(dataDir, 'config.json'), JSON.stringify(after, null, 2));
  return { config: next, applied, fileKeys: diffKeys(before, after) };
}

/** 持久化某个模块的启停开关（config.json → modules.<id>.enabled）。 */
export function persistModuleEnabled(dataDir, id, enabled) {
  const next = dropRemovedRecallKeys(parent(loadFileConfig(dataDir)));
  if (!isPlainObject(next.modules)) next.modules = {};
  next.modules[id] = { ...(isPlainObject(next.modules[id]) ? next.modules[id] : {}), enabled: !!enabled };
  atomicWrite(path.join(dataDir, 'config.json'), JSON.stringify(changedOnly(next), null, 2));
  return next;
}
