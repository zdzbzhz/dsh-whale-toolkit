/**
 * 插件内的二级模块系统：manifest + 生命周期 + service 依赖 + 事件订阅 + 数据隔离。
 * 停用不删数据；卸载默认只移除注册。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, atomicWrite, isInside, listFiles, readText } from '../util/fsx.js';
import { createLogger } from '../util/misc.js';

const VALID_STATES = new Set(['installed', 'enabled', 'started', 'stopped', 'disabled']);

export class ModuleRegistry {
  constructor({ db, bus, dataRoot, config, host, logger, appConfig, ownerConfig, blocklist, pluginRoot, readOnly = false }) {
    this.db = db;
    this.bus = bus;
    this.dataRoot = dataRoot;
    this.moduleConfigRoot = config ?? {};
    this.host = host ?? null;
    this.appConfig = appConfig ?? {};
    this.ownerConfig = ownerConfig ?? {};
    this.blocklist = blocklist ?? null;
    this.pluginRoot = pluginRoot ?? '';
    this.readOnly = !!readOnly;
    this.logger = logger ?? createLogger(null);
    this.entries = new Map();
    this.services = new Map();
    /** 被依赖停用连带停掉、启用依赖后应自动拉起的模块 id（enabled 仍为 true、state=stopped） */
    this.cascadeStopped = new Set();
  }

  install(manifest, factory) {
    if (!manifest || typeof manifest !== 'object') throw new Error('module manifest must be an object');
    if (!manifest.id || !/^[a-z][a-z0-9-]*$/.test(manifest.id)) throw new Error(`invalid module id: ${manifest.id}`);
    if (!manifest.version || !/^\d+\.\d+\.\d+/.test(manifest.version)) throw new Error(`module "${manifest.id}" needs a semver version`);
    if (this.entries.has(manifest.id)) throw new Error(`module "${manifest.id}" already installed`);
    for (const dep of manifest.dependsOn ?? []) {
      if (!this.entries.has(dep)) throw new Error(`module "${manifest.id}" depends on unknown module "${dep}"`);
    }
    const enabled = this.preferredEnabled(manifest.id);
    const entry = {
      manifest,
      factory,
      disposers: [],
      provided: [],
      state: 'installed',
      enabled,
      ctx: null,
      moduleConfig: null,
      listeners: [],
    };
    this.entries.set(manifest.id, entry);
    this.saveState(manifest.id, 'installed', enabled, null);
    if (enabled) entry.state = 'enabled';
    return this;
  }

  /** 行配置 modules.<id>.enabled > DB 上次状态 > 默认启用。 */
  preferredEnabled(id) {
    const configured = this.moduleConfigRoot?.[id]?.enabled;
    if (typeof configured === 'boolean') return configured;
    try {
      const row = this.db.get('SELECT enabled FROM module WHERE id = ?', id);
      if (row && typeof row.enabled === 'number') return row.enabled !== 0;
    } catch {
      /* 读不到就当默认 */
    }
    return true;
  }

  defaultsOf(id) {
    const out = {};
    const schema = this.entries.get(id)?.manifest?.configSchema ?? {};
    for (const [key, spec] of Object.entries(schema)) {
      if (spec && Object.prototype.hasOwnProperty.call(spec, 'default')) out[key] = spec.default;
    }
    return out;
  }

  configOf(id) {
    const merged = { ...this.defaultsOf(id), ...(this.moduleConfigRoot?.[id]?.config ?? {}) };
    return merged;
  }

  saveState(id, state, enabled, config) {
    if (this.readOnly) return;
    try {
      this.db.run(
        `INSERT INTO module(id, version, enabled, state, config, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET version = excluded.version, enabled = excluded.enabled,
           state = excluded.state, config = excluded.config, updated_at = excluded.updated_at`,
        id,
        this.entries.get(id)?.manifest?.version ?? '',
        enabled ? 1 : 0,
        state,
        JSON.stringify(config ?? this.configOf(id)),
        Date.now(),
      );
    } catch {
      /* 记录失败不影响运行 */
    }
  }

  /** 模块状态变化通知（tools 用它做功能开关→工具表同步）。 */
  notify(id) {
    try {
      if (typeof this.bus?.emit === 'function') {
        this.bus.emit('module/changed', { id, state: this.entries.get(id)?.state ?? null });
      }
    } catch {
      /* ignore */
    }
  }

  startAll() {
    const failed = [];
    const seen = new Set();
    const visiting = new Set();
    const visit = (id) => {
      if (seen.has(id)) return;
      const entry = this.entries.get(id);
      if (!entry) return;
      if (visiting.has(id)) throw new Error(`module dependency cycle at "${id}"`);
      visiting.add(id);
      for (const dep of entry.manifest.dependsOn ?? []) visit(dep);
      visiting.delete(id);
      seen.add(id);
      if (!entry.enabled) return;
      try {
        this.start(id);
      } catch (error) {
        failed.push(id);
        this.logger.warn(`[module] 启动失败 ${id}: ${error?.message ?? error}`);
      }
    };
    for (const id of this.entries.keys()) {
      try {
        if (this.entries.get(id).enabled) visit(id);
      } catch (error) {
        failed.push(id);
        this.logger.warn(`[module] 依赖解析失败 ${id}: ${error?.message ?? error}`);
      }
    }
    return failed;
  }

  start(id) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`module "${id}" not installed`);
    if (entry.state === 'started') return;
    if (entry.state === 'disabled') throw new Error(`module "${id}" is disabled; enable it first`);
    for (const dep of entry.manifest.dependsOn ?? []) {
      const depEntry = this.entries.get(dep);
      if (!depEntry) throw new Error(`module "${id}": dependency "${dep}" not installed`);
      if (!depEntry.enabled) throw new Error(`module "${id}" requires "${dep}" which is disabled`);
      if (depEntry.state !== 'started') this.start(dep);
    }
    const dataDir = this.readOnly ? this.moduleDir(id) : ensureDir(this.moduleDir(id));
    const moduleConfig = this.configOf(id);
    const ctx = this.moduleContext(entry, dataDir, moduleConfig);
    const out = entry.factory(ctx) ?? {};
    entry.ctx = ctx;
    entry.moduleConfig = moduleConfig;
    entry.provided = [];
    if (out.services && typeof out.services === 'object') {
      for (const [name, value] of Object.entries(out.services)) {
        this.provide(name, value, id);
        entry.provided.push(name);
      }
    }
    if (typeof out.stop === 'function') entry.disposers.push(out.stop);
    entry.state = 'started';
    this.saveState(id, 'started', true, moduleConfig);
    this.notify(id);
  }

  moduleDir(id) {
    return path.join(this.dataRoot, 'modules', id);
  }

  makeContext(entry, dataDir, moduleConfig) {
    const registry = this;
    const manifest = entry.manifest;
    const logger = createLogger(null, `guizhou:${manifest.id}`);
    const ctx = {
      id: manifest.id,
      version: manifest.version,
      manifest,
      dataDir,
      db: this.db,
      bus: this.bus,
      host: this.host,
      logger,
      config: moduleConfig,
      appConfig: this.appConfig,
      dataRoot: this.dataRoot,
      ownerConfig: this.ownerConfig,
      blocklist: this.blocklist,
      pluginRoot: this.pluginRoot,
      readOnly: this.readOnly,
      getService: (name) => registry.getService(name),
      hasService: (name) => registry.services.has(name),
      provide: (name, value) => {
        registry.provide(name, value, manifest.id);
        entry.provided.push(name);
      },
      on: (type, fn) => {
        const off = this.bus.on(type, fn);
        entry.listeners.push(off);
        return off;
      },
      effect: (fn) => {
        const disposer = fn();
        if (typeof disposer === 'function') entry.disposers.push(disposer);
        return disposer;
      },
      privatePath: (...parts) => {
        const target = path.resolve(dataDir, ...parts.map(String));
        if (!isInside(dataDir, target)) throw new Error(`module "${manifest.id}" escaped its data directory`);
        return target;
      },
      readPrivate: (rel) => readText(ctx.privatePath(rel)),
      writePrivate: (rel, content) => {
        const target = ctx.privatePath(rel);
        atomicWrite(target, String(content ?? ''));
        return target;
      },
      listPrivate: (rel = '.', ext = null) => listFiles(ctx.privatePath(rel), ext),
    };
    return ctx;
  }

  moduleContext(entry, dataDir, moduleConfig) {
    return this.makeContext(entry, dataDir, moduleConfig);
  }

  provide(name, value, moduleId) {
    const existing = this.services.get(name);
    if (existing && existing.moduleId !== moduleId) throw new Error(`service "${name}" already provided by "${existing.moduleId}"`);
    this.services.set(name, { value, moduleId });
  }

  getService(name) {
    const found = this.services.get(name);
    return found ? found.value : null;
  }

  stop(id) {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== 'started') return;
    for (const [otherId, other] of this.entries) {
      if (otherId === id || other.state !== 'started') continue;
      if ((other.manifest.dependsOn ?? []).includes(id)) {
        // 记下来：不是用户显式停用，而是被依赖连带停的；依赖启用时要跟着回来
        this.cascadeStopped.add(otherId);
        this.stop(otherId);
      }
    }
    for (const off of entry.listeners.splice(0)) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    for (const disposer of entry.disposers.splice(0).reverse()) {
      try {
        disposer();
      } catch (error) {
        this.logger.warn(`[module] 清理 ${id} 出错: ${error?.message ?? error}`);
      }
    }
    for (const name of entry.provided.splice(0)) {
      const found = this.services.get(name);
      if (found && found.moduleId === id) this.services.delete(name);
    }
    entry.ctx = null;
    entry.state = 'stopped';
    this.saveState(id, 'stopped', entry.enabled, entry.moduleConfig);
    this.notify(id);
  }

  enable(id) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`module "${id}" not installed`);
    entry.enabled = true;
    this.cascadeStopped.delete(id);
    if (entry.manifest.required) {
      if (entry.state !== 'started') this.start(id);
      this.saveState(id, 'started', true, entry.moduleConfig);
      this.notify(id);
      this.restoreCascadeStopped();
      return;
    }
    if (entry.state === 'disabled' || entry.state === 'installed') entry.state = 'enabled';
    this.saveState(id, entry.state === 'started' ? 'started' : 'enabled', true, entry.moduleConfig);
    if (entry.state !== 'started') this.start(id);
    this.notify(id);
    this.restoreCascadeStopped();
  }

  /** 把「因依赖被停用」的模块（enabled 仍为 true、state=stopped）在依赖都回来后重新启动。 */
  restoreCascadeStopped() {
    let guard = 0;
    let progressed = true;
    while (progressed && guard < 32) {
      progressed = false;
      guard += 1;
      for (const [id, entry] of this.entries) {
        if (!this.cascadeStopped.has(id)) continue;
        if (!entry.enabled || entry.state !== 'stopped') {
          if (!entry.enabled) this.cascadeStopped.delete(id);
          continue;
        }
        const depsReady = (entry.manifest.dependsOn ?? []).every((dep) => this.isStarted(dep));
        if (!depsReady) continue;
        try {
          this.start(id);
          this.cascadeStopped.delete(id);
          progressed = true;
        } catch (error) {
          this.logger.warn(`[module] 连带恢复失败 ${id}: ${error?.message ?? error}`);
        }
      }
    }
  }

  disable(id) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`module "${id}" not installed`);
    if (entry.manifest.required) throw new Error(`module "${id}" is required and cannot be disabled`);
    this.stop(id);
    entry.enabled = false;
    entry.state = 'disabled';
    this.cascadeStopped.delete(id);
    this.saveState(id, 'disabled', false, entry.moduleConfig);
    this.notify(id);
  }

  uninstall(id, { removeData = false } = {}) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.stop(id);
    if (removeData) {
      try {
        const dir = this.moduleDir(id);
        if (isInside(path.join(this.dataRoot, 'modules'), dir)) fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        this.logger.warn(`[module] 删除私有数据失败 ${id}: ${error?.message ?? error}`);
      }
    }
    this.entries.delete(id);
  }

  isStarted(id) {
    return this.entries.get(id)?.state === 'started';
  }

  list() {
    return [...this.entries.values()].map((entry) => ({
      id: entry.manifest.id,
      version: entry.manifest.version,
      description: entry.manifest.description ?? '',
      state: entry.state,
      enabled: entry.enabled,
      required: !!entry.manifest.required,
      dependsOn: entry.manifest.dependsOn ?? [],
      provides: entry.manifest.provides ?? [],
      listens: entry.manifest.listens ?? [],
      permissions: entry.manifest.permissions ?? {},
      config: entry.moduleConfig ?? this.configOf(entry.manifest.id),
      stateValid: VALID_STATES.has(entry.state),
    }));
  }

  dispose() {
    for (const id of [...this.entries.keys()].reverse()) {
      try {
        this.stop(id);
      } catch {
        /* ignore */
      }
    }
    this.entries.clear();
    this.services.clear();
    try {
      this.bus.clear();
    } catch {
      /* ignore */
    }
  }
}
