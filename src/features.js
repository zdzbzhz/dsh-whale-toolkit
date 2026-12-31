/**
 * 面向用户的功能开关清单（设置页「功能」页签 / GET /api/features 与 UI 同源）。
 * 每个功能对应一个内部模块 modules.<id>.enabled；开关走 /api/modules/toggle。
 * needs 只用于界面提示（不强制停用），其余依赖由模块 registry 的 dependsOn 级联。
 */
export const FEATURES = [
  {
    id: 'persona',
    name: '人格核心',
    desc: '让 AI 按你写的人格卡来做事、说话；关掉后不注入人格核心，人格核心相关工具也会消失。',
  },
  {
    id: 'memory',
    name: '分层记忆',
    desc: '记住你的偏好、约定和发生过的事（core.md / 主题记忆）；关掉后不读写记忆，也不注入记忆块。',
  },
  {
    id: 'recall',
    name: '跨会话回忆',
    desc: '把别的会话里说过的话、开新会话时的读回带进上下文；关掉后不再跨会话召回、不注入回忆。',
    needs: ['memory', 'retrieval'],
    needsHint: '依赖分层记忆和检索。关掉分层记忆后，跨会话回忆仍然能搜旧对话，但不会再带记忆块。',
  },
  {
    id: 'mood',
    name: '情绪',
    desc: '在后台记情绪事件（分值不进提示词）；关掉后不记情绪，读回里也不带「最近的事」。',
  },
  {
    id: 'orchestration',
    name: '编排增强',
    desc: '多子代理协作任务板（guizhou_orch_* 工具）；关掉后这些工具不再出现在模型可见工具表里。',
  },
  {
    id: 'parallel',
    name: '并行会话窗口',
    desc: '会话标题栏里的群聊式并行窗口；关掉后入口隐藏、任务板接口停用（刷新页面后生效）。',
  },
  {
    id: 'writing',
    name: '写作',
    desc: '写作体检 / 改法示范 / 迭代记录 + 文风档案（可选）/ 大纲 / 设定集 / 连续性检查 / 润色（9 个 whale_write_* 工具）；关掉后这些工具不再出现。',
  },
  {
    id: 'pet',
    name: '桌宠',
    desc: 'DSH 页内的桌宠浮层（示例形象包；独立桌面窗口可选）；关掉后桌宠数据流停用、浮层不显示（刷新页面后生效）。',
  },
];

/** 内部模块的中文名（不在功能清单里的依赖也给人话）。 */
const MODULE_LABELS = {
  storage: '存储',
  session: '会话',
  retrieval: '检索',
  tools: '工具',
  selfupdate: '自更新',
  'auto-memory': '自动记忆',
};

/** 模块 / 功能 id → 显示名。 */
export function featureNameOf(id) {
  const found = FEATURES.find((f) => f.id === id);
  if (found) return found.name;
  return MODULE_LABELS[id] || String(id);
}

/** 当前功能状态（给设置页与 /api/features）。 */
export function featureView(app) {
  const modules = app?.registry?.list?.() ?? [];
  const byId = new Map(modules.map((m) => [m.id, m]));
  const mod = (id) => byId.get(id) || null;
  const started = (id) => mod(id)?.state === 'started';
  const features = FEATURES.map((f) => {
    const m = mod(f.id);
    const blockedBy = (m?.dependsOn ?? []).filter((dep) => byId.has(dep) && !started(dep));
    const hints = [];
    if (!m) hints.push('这个功能还没装进来');
    else if (m.required) hints.push('必需模块，不能关闭');
    if (blockedBy.length) {
      hints.push(`依赖的「${blockedBy.map(featureNameOf).join('、')}」关着，这个功能跟着停用；打开依赖后会自动恢复。`);
    }
    const missingNeeds = (f.needs ?? []).filter((dep) => byId.has(dep) && !started(dep) && !blockedBy.includes(dep));
    if (missingNeeds.length && f.needsHint) hints.push(f.needsHint);
    return {
      id: f.id,
      name: f.name,
      desc: f.desc,
      enabled: started(f.id),
      installed: !!m,
      required: !!m?.required,
      state: m?.state ?? 'missing',
      module: f.id,
      dependsOn: m?.dependsOn ?? [],
      blockedBy: blockedBy.map((dep) => ({ id: dep, name: featureNameOf(dep) })),
      missingNeeds: missingNeeds.map((dep) => ({ id: dep, name: featureNameOf(dep) })),
      hints,
    };
  });
  return { features };
}
