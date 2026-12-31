/**
 * GuizhouApp：配置、存储（含坏档恢复/备份）、事件总线、模块注册表、DSH 适配层、设置界面。
 * 核心服务不认识 DSH；只有 adapters/dsh.js 与 ui 层碰 ctx.*。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfig, normalizeConfig, persistConfigPatch, persistModuleEnabled } from './config.js';
import { openDatabaseSafe, backupDatabase, listDbBackups } from './storage/recovery.js';
import { EventBus } from './core/bus.js';
import { ModuleRegistry } from './core/registry.js';
import { installBuiltins, moduleConfigRoot } from './modules/builtins.js';
import { createHostAdapter } from './adapters/dsh.js';
import { createLogger, every } from './util/misc.js';
import { ensureDir } from './util/fsx.js';
import { createSettingsServer } from './ui/settings-server.js';
import { registerDshRoutes } from './ui/dsh-routes.js';
import { Blocklist } from './services/blocklist.js';
import { createEmbedder } from './services/embeddings.js';
import { featureNameOf } from './features.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = '0.5.1';

export class GuizhouApp {
  constructor({ ctx = null, config = {}, readOnly = false }) {
    this.ctx = ctx;
    this.rowConfig = config ?? {};
    this.readOnly = !!readOnly;
    this.logger = createLogger(ctx, 'guizhou');
    const { config: merged, dataDir } = buildConfig({ rowConfig: this.rowConfig });
    this.config = normalizeConfig(merged);
    this.dataDir = dataDir;
    this.pluginRoot = PLUGIN_ROOT;
    if (!this.readOnly) {
      for (const dir of ['', 'personas', 'memory', 'modules', 'logs', 'backups']) {
        ensureDir(path.join(dataDir, dir));
      }
    }
    const opened = openDatabaseSafe({ file: path.join(dataDir, 'guizhou.sqlite'), backupDir: path.join(dataDir, 'backups'), logger: this.logger, readOnly: this.readOnly });
    this.db = opened.db;
    this.recovered = opened.recovered;
    this.quarantined = opened.quarantined;
    this.bus = new EventBus();
    this.host = ctx ? createHostAdapter(ctx, this.logger) : null;
    const privacy = this.config.privacy ?? {};
    this.blocklist = new Blocklist({ file: privacy.blocklistFile, dates: privacy.blocklistDates, sessions: privacy.blocklistSessions });
    this.registry = null;
    this.server = null;
    this.dshRoutesStop = null;
    this._backupStop = null;
    this._disposed = false;
    // 稳定引用：服务与工具都持有这个对象，热更新时原地改字段（ownerMap 等才即时生效）
    this._ownerConfig = {
      ownerId: this.config.ownerId,
      ownerMap: this.config.ownerMap ?? {},
      memoryDisabledCards: this.config.persona?.memoryDisabledCards ?? [],
    };
  }

  init() {
    const cfg = this.config;
    this.registry = new ModuleRegistry({
      db: this.db,
      bus: this.bus,
      dataRoot: this.dataDir,
      config: moduleConfigRoot(cfg),
      host: this.host,
      logger: this.logger,
      appConfig: cfg,
      ownerConfig: this.ownerConfig(),
      blocklist: this.blocklist,
      pluginRoot: this.pluginRoot,
      readOnly: this.readOnly,
    });
    installBuiltins(this.registry);
    const failed = this.registry.startAll();
    if (failed.length) this.logger.warn(`[guizhou] 以下模块启动失败：${failed.join(', ')}`);
    if (this.readOnly) return;
    try {
      if (cfg.backup?.enabled !== false) {
        const minutes = Math.max(5, Number(cfg.backup?.intervalMinutes) || 1440);
        this._backupStop = every(minutes * 60_000, () => this.backupNow());
      }
    } catch (error) {
      this.logger.warn(`[guizhou] 备份定时器启动失败：${error?.message ?? error}`);
    }
    try {
      if (this.ctx) this.dshRoutesStop = registerDshRoutes(this.ctx, this, this.logger);
    } catch (error) {
      this.logger.warn(`[guizhou] DSH 路由注册失败（不影响核心）：${error?.message ?? error}`);
      this.dshRoutesStop = null;
    }
    try {
      if (cfg.settingsUi?.enabled) this.server = createSettingsServer({ app: this, logger: this.logger });
    } catch (error) {
      this.logger.warn(`[guizhou] 独立设置页启动失败（不影响核心）：${error?.message ?? error}`);
      this.server = null;
    }
  }

  ownerConfig() {
    return this._ownerConfig;
  }

  get(name) {
    try {
      return this.registry?.getService(name) ?? null;
    } catch {
      return null;
    }
  }

  /** 工作区列表：宿主 workspaceRegistry 优先，退回会话表里出现过的 workspace。 */
  workspaces() {
    const out = [];
    const seen = new Set();
    try {
      const registry = this.ctx?.get ? this.ctx.get('workspaceRegistry') : null;
      if (registry && typeof registry.list === 'function') {
        for (const entry of registry.list() || []) {
          const p = String(entry?.path ?? '').trim();
          if (!p || seen.has(p)) continue;
          seen.add(p);
          out.push({ path: p, title: String(entry?.title ?? ''), source: 'registry' });
        }
      }
    } catch {
      /* 宿主没就绪就退回会话表 */
    }
    if (out.length === 0) {
      try {
        for (const row of this.db.all("SELECT DISTINCT workspace FROM session WHERE workspace IS NOT NULL AND workspace <> '' ORDER BY workspace")) {
          const p = String(row.workspace);
          if (p && !seen.has(p)) {
            seen.add(p);
            out.push({ path: p, title: '', source: 'sessions' });
          }
        }
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  backupNow() {
    try {
      const file = backupDatabase(this.db, { backupDir: path.join(this.dataDir, 'backups'), keep: this.config.backup?.dbKeep ?? 7 });
      this.logger.info(`[guizhou] 数据库已备份：${path.basename(file)}`);
      return { ok: true, file };
    } catch (error) {
      this.logger.warn(`[guizhou] 数据库备份失败：${error?.message ?? error}`);
      return { ok: false, message: String(error?.message ?? error) };
    }
  }

  /** 设置页保存：写 config.json（白名单键）并热更新运行中的服务。
   *  applied = 真正写进去的 key（白名单过滤后）；fileKeys = config.json 实际发生变化的 key。 */
  updateSettings(patch = {}) {
    const saved = persistConfigPatch(this.dataDir, patch);
    const next = normalizeConfig(buildConfig({ rowConfig: this.rowConfig }).config);
    // 原地更新 this.config，保持对象引用不变：已持有 appConfig 引用的工具/模块能立刻看到新值
    for (const key of Object.keys(this.config)) {
      if (!(key in next)) delete this.config[key];
    }
    Object.assign(this.config, next);
    this.applyLiveConfig();
    return { applied: saved.applied, fileKeys: saved.fileKeys };
  }

  setModuleEnabled(id, enabled) {
    const entry = this.registry.list().find((m) => m.id === id);
    if (!entry) throw new Error(`没有模块 ${id}`);
    if (entry.required) throw new Error(`模块 ${id} 是必需的，不能停用`);
    if (enabled) {
      const missing = (entry.dependsOn ?? []).filter((dep) => !this.registry.isStarted(dep));
      if (missing.length) {
        throw new Error(
          `不能开启「${featureNameOf(id)}」：它依赖的「${missing.map(featureNameOf).join('、')}」还没开，先把依赖打开再试。`,
        );
      }
    }
    if (enabled) this.registry.enable(id);
    else this.registry.disable(id);
    // 跨会话回忆持有 memory 引用（不声明硬依赖）：记忆开关变化时同步换掉，关掉后读回不再出记忆块
    if (id === 'memory') {
      const recall = this.get('recall');
      if (recall && 'memory' in recall) recall.memory = this.get('memory') || null;
    }
    persistModuleEnabled(this.dataDir, id, enabled);
    this.config.modules[id] = { ...(this.config.modules[id] ?? {}), enabled: !!enabled };
    this.logger.info(`[guizhou] 模块 ${id} 已${enabled ? '启用' : '停用'}`);
    return { id, enabled: !!enabled, state: this.registry.list().find((m) => m.id === id)?.state };
  }

  applyLiveConfig() {
    const cfg = this.config;
    const sync = (name, next) => {
      const service = this.get(name);
      if (service && service.config && typeof service.config === 'object') Object.assign(service.config, next);
    };
    sync('persona', cfg.persona ?? {});
    sync('memory', cfg.memory ?? {});
    sync('session', cfg.session ?? {});
    sync('retrieval', { ...(cfg.retrieval ?? {}), halfLifeDays: cfg.recall?.halfLifeDays, timeFloor: cfg.recall?.timeFloor });
    sync('recall', { ...(cfg.recall ?? {}), truth: cfg.memory?.truth !== false, truthMaxChars: cfg.memory?.truthMaxChars ?? 800 });
    sync('autoMemory', cfg.autoMemory ?? {});
    sync('mood', cfg.mood ?? {});
    sync('selfUpdate', cfg.selfUpdate ?? {});
    sync('pet', cfg.pet ?? {});
    try {
      this.get('mood')?.refresh?.();
    } catch {
      /* ignore */
    }
    for (const name of ['memory', 'recall']) {
      const service = this.get(name);
      if (service?.person) service.person.config = { ...service.person.config, ...(cfg.persona?.names ?? {}) };
      if (service?.ruler) service.ruler.config = { ...service.ruler.config, ...(cfg.recall?.ruler ?? {}) };
    }
    const memory = this.get('memory');
    if (memory?.setEmbedder) memory.setEmbedder(createEmbedder(cfg.embeddings ?? {}, { logger: this.logger }));
    // 禁读清单：同一个实例原地更新，session/retrieval 立刻按新清单过滤
    try {
      this.blocklist?.reconfigure?.({
        file: cfg.privacy?.blocklistFile ?? '',
        dates: cfg.privacy?.blocklistDates ?? [],
        sessions: cfg.privacy?.blocklistSessions ?? [],
      });
    } catch (error) {
      this.logger.warn(`[guizhou] 禁读清单热更新失败：${error?.message ?? error}`);
    }
    // llm.*：重建 memory / auto-memory 的模型调用闭包（provider/model/参数即改即用）
    if (this.host?.streamLlm) {
      const llmCfg = cfg.llm ?? {};
      const buildCall = (fallbackTokens) => (opts = {}) =>
        this.host.streamLlm({
          ...opts,
          provider: opts?.provider ?? llmCfg.provider ?? '',
          model: opts?.model ?? llmCfg.model ?? '',
          maxTokens: opts?.maxTokens ?? llmCfg.maxTokens ?? fallbackTokens,
          temperature: opts?.temperature ?? llmCfg.temperature ?? 0.1,
        });
      if (memory?.setLlm) memory.setLlm(buildCall(700), llmCfg);
      const auto = this.get('autoMemory');
      if (auto) {
        auto.llm = buildCall(900);
        auto.llmConfig = llmCfg;
      }
      const moodAuto = this.get('mood')?.autoJudge;
      if (moodAuto) moodAuto.llm = buildCall(220);
    }
    if (this._ownerConfig) {
      this._ownerConfig.ownerId = cfg.ownerId;
      this._ownerConfig.ownerMap = cfg.ownerMap ?? {};
      this._ownerConfig.memoryDisabledCards = cfg.persona?.memoryDisabledCards ?? [];
    }
    if (this.registry) {
      this.registry.moduleConfigRoot = moduleConfigRoot(cfg);
      this.registry.ownerConfig = this.ownerConfig();
      this.registry.appConfig = cfg;
    }
    // 通知依赖「配置保存即生效」的服务（主题索引挂载位置、工具注册表等）重新同步
    try {
      if (typeof this.bus?.emit === 'function') this.bus.emit('config/changed', {});
    } catch (error) {
      this.logger.warn(`[guizhou] config/changed 通知失败: ${error?.message ?? error}`);
    }
  }

  stats() {
    const out = { dataDir: this.dataDir, pluginRoot: this.pluginRoot, version: VERSION, modules: this.registry ? this.registry.list() : [] };
    try {
      const owner = this.config.ownerId || 'local';
      out.memory = this.get('memory')?.stats() ?? null;
      out.session = this.get('session')?.stats() ?? null;
      out.retrieval = this.get('retrieval')?.stats() ?? null;
      out.persona = { cards: this.get('persona')?.list() ?? [] };
      out.traces = this.get('traces')?.stats(owner) ?? null;
      out.usage = this.get('memory')?.usageOf(owner) ?? null;
      const embedder = this.get('memory')?.embedder;
      out.embeddings = embedder ? { enabled: !!embedder.enabled, provider: embedder.provider, model: embedder.model || '', dim: embedder.dim } : null;
      out.autoMemory = this.get('autoMemory')?.lastRun ?? null;
      out.mood = this.get('mood')?.summary(owner) ?? null;
      const su = this.get('selfUpdate');
      out.selfUpdate = su ? { ...su.current(), mode: su.config?.mode ?? 'none' } : null;
      out.backups = listDbBackups(path.join(this.dataDir, 'backups')).slice(0, 5).map((p) => path.basename(p));
      out.recovered = this.recovered ? path.basename(this.recovered) : null;
      out.quarantined = !!this.quarantined;
      out.recallRuntime = this.get('recall')?.runtime ? { ...this.get('recall').runtime } : null;
      out.pet = this.get('pet')?.status?.() ?? null;
    } catch (error) {
      out.error = String(error?.message ?? error);
    }
    return out;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    try {
      this._backupStop?.();
    } catch {
      /* ignore */
    }
    try {
      this.dshRoutesStop?.();
    } catch {
      /* ignore */
    }
    try {
      this.server?.close();
    } catch {
      /* ignore */
    }
    this.server = null;
    try {
      this.registry?.dispose();
    } catch {
      /* ignore */
    }
    try {
      this.db?.close();
    } catch {
      /* ignore */
    }
  }
}

export function createApp(options) {
  return new GuizhouApp(options);
}
