/**
 * 内置模块装配：BUILTINS 清单 + installBuiltins + app 配置 → 模块 config 视图。
 * manifest 在 ./manifests.js，工厂在 ./factories.js。
 */
import { BUILTIN_MANIFESTS } from './manifests.js';
import {
  storageFactory,
  personaFactory,
  sessionFactory,
  retrievalFactory,
  memoryFactory,
  recallFactory,
  toolsFactory,
  autoMemoryFactory,
  moodFactory,
  selfUpdateFactory,
  orchestrationFactory,
  writingFactory,
  parallelFactory,
  petFactory,
} from './factories.js';

export { BUILTIN_MANIFESTS } from './manifests.js';

export const BUILTINS = [
  [BUILTIN_MANIFESTS.storage, storageFactory],
  [BUILTIN_MANIFESTS.persona, personaFactory],
  [BUILTIN_MANIFESTS.session, sessionFactory],
  [BUILTIN_MANIFESTS.retrieval, retrievalFactory],
  [BUILTIN_MANIFESTS.memory, memoryFactory],
  [BUILTIN_MANIFESTS.recall, recallFactory],
  [BUILTIN_MANIFESTS.tools, toolsFactory],
  [BUILTIN_MANIFESTS.mood, moodFactory],
  [BUILTIN_MANIFESTS['auto-memory'], autoMemoryFactory],
  [BUILTIN_MANIFESTS.selfupdate, selfUpdateFactory],
  [BUILTIN_MANIFESTS.orchestration, orchestrationFactory],
  [BUILTIN_MANIFESTS.writing, writingFactory],
  [BUILTIN_MANIFESTS.parallel, parallelFactory],
  [BUILTIN_MANIFESTS.pet, petFactory],
];

export function installBuiltins(registry) {
  for (const [manifest, factory] of BUILTINS) registry.install(manifest, factory);
  return registry;
}

/** app 级配置 → 各模块的 config 视图。 */
export function moduleConfigRoot(config) {
  const m = config.modules ?? {};
  return {
    storage: { enabled: m.storage?.enabled ?? true, config: {} },
    persona: { enabled: m.persona?.enabled ?? true, config: { ...(config.persona ?? {}), ...(m.persona?.config ?? {}) } },
    session: { enabled: m.session?.enabled ?? true, config: { ...(config.session ?? {}), ...(m.session?.config ?? {}) } },
    retrieval: {
      enabled: m.retrieval?.enabled ?? true,
      config: {
        ...(config.retrieval ?? {}),
        halfLifeDays: config.recall?.halfLifeDays ?? 45,
        timeFloor: config.recall?.timeFloor ?? 0.5,
        ...(m.retrieval?.config ?? {}),
      },
    },
    memory: { enabled: m.memory?.enabled ?? true, config: { ...(config.memory ?? {}), ...(m.memory?.config ?? {}) } },
    recall: { enabled: m.recall?.enabled ?? true, config: { ...(config.recall ?? {}), ...(m.recall?.config ?? {}) } },
    // tools.enabled 不再决定模块启停（避免启动时关掉后热开不了）；toolsFactory 每次 sync 现读 appConfig.tools.enabled
    tools: { enabled: m.tools?.enabled ?? true, config: { ...(config.tools ?? {}), ...(m.tools?.config ?? {}) } },
    mood: { enabled: m.mood?.enabled ?? true, config: { ...(config.mood ?? {}), ...(m.mood?.config ?? {}) } },
    'auto-memory': { enabled: m['auto-memory']?.enabled ?? true, config: { ...(config.autoMemory ?? {}), ...(m['auto-memory']?.config ?? {}) } },
    selfupdate: { enabled: m.selfupdate?.enabled ?? true, config: { ...(config.selfUpdate ?? {}), ...(m.selfupdate?.config ?? {}) } },
    orchestration: { enabled: m.orchestration?.enabled ?? true, config: { ...(m.orchestration?.config ?? {}) } },
    writing: { enabled: m.writing?.enabled ?? true, config: { ...(m.writing?.config ?? {}) } },
    parallel: { enabled: m.parallel?.enabled ?? true, config: { ...(m.parallel?.config ?? {}) } },
    pet: { enabled: m.pet?.enabled ?? true, config: { ...(config.pet ?? {}), ...(m.pet?.config ?? {}) } },
  };
}
