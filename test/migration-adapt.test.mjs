import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeApp, makeSession, addTurn } from './_helper.mjs';
import { createToolDefinitions } from '../src/tools/definitions.js';
import { handleApi } from '../src/ui/settings-server.js';

// 脚本导出（脚本有 main guard，import 不会执行）
const { adaptText } = await import('../scripts/adapt-guizhou-data.mjs');
const { parseSoulMdSessions } = await import('../scripts/migrate-soul-sessions.mjs');

function toolCtx(app) {
  const svc = (name) => app.get(name);
  return {
    ownerConfig: { ownerId: 'local', ownerMap: {} },
    appConfig: { persona: {}, llm: {} },
    getService: (name) => {
      if (name === 'memory') return svc('memory');
      if (name === 'session') return svc('session');
      if (name === 'persona') return svc('persona');
      if (name === 'recall') return svc('recall');
      if (name === 'retrieval') return svc('retrieval');
      if (name === 'traces') return svc('traces');
      if (name === 'selfUpdate') return svc('selfUpdate');
      return svc(name);
    },
  };
}

test('数据适配：旧工具名→guizhou_*；readback 指令→鲸鱼工具箱自动读回；不重复加前缀', () => {
  const src = [
    '- `memory_search(query)` 找主题，`memory_read(topic)` 读全文。',
    '- 规则细节：`memory_read topic="合格证"`。',
    '- 写入：memory_append / memory_rewrite；改卡：soul_read / soul_update。',
    '- **新会话第一句之前先读回**：跑 `node tools/readback.mjs`（里面有 now.md），开口要接得上。',
    '- **醒来读回**：`node tools/readback.mjs`（node 用 ...）。输出记忆要点 + 待办。',
    '说完直接跑 readback，然后用一句话告诉他。',
    '新会话开场先跑 readback + 读日记尾部。',
    '3. `tools/readback.mjs`——加「topic 热度」块，分数 = count × 0.5^(距上次天数/30)。',
    '重开后靠读回（readback）+ 记忆接上。',
    '已经写好的 guizhou_memory_search 不能再变 guizhou_guizhou_memory_search。',
  ].join('\n');
  const { text, count } = adaptText(src);
  assert.match(text, /guizhou_memory_search\(query\)/);
  assert.match(text, /guizhou_memory_read\(topic\)/);
  assert.match(text, /guizhou_memory_read topic="合格证"/);
  assert.match(text, /guizhou_memory_append \/ guizhou_memory_rewrite/);
  assert.match(text, /guizhou_persona_read \/ guizhou_soul_update/);
  assert.doesNotMatch(text, /(?<!guizhou_)\bmemory_search\b/);
  assert.doesNotMatch(text, /(?<!guizhou_)\bmemory_read\b/);
  assert.doesNotMatch(text, /\bsoul_update\b/);
  assert.doesNotMatch(text, /\bsoul_read\b/);
  assert.doesNotMatch(text, /readback\.mjs/);
  assert.match(text, /鲸鱼工具箱会自动读回/);
  assert.match(text, /鲸鱼工具箱自动读回/);
  assert.match(text, /不用再跑旧脚本/);
  assert.match(text, /先看鲸鱼工具箱自动读回（不用再跑旧脚本），再读日记尾部/);
  assert.match(text, /鲸鱼工具箱的记忆热度/);
  assert.equal(count.tools, 7);
  assert.ok(count.readback >= 3);
  // 幂等：再跑一遍不再变化
  const again = adaptText(text);
  assert.equal(again.text, text);
});

test('人格核心 none：session 明确不用卡，不注入 card；"恢复默认"用空字符串', async () => {
  const { app, cleanup } = makeApp();
  try {
    const persona = app.get('persona');
    const agent = { session: { id: 'none-session', header: { cwd: 'C:/w' } } };
    assert.ok(persona.resolve(agent));
    assert.equal(persona.select('session:none-session', 'none').personaId, 'none');
    assert.equal(persona.resolve(agent), null);
    assert.equal(persona.render(agent), '');
    const api = await handleApi({ app, method: 'GET', url: new URL('http://x/api/session-persona?sessionId=none-session'), body: {} });
    assert.equal(api.choice, 'none');
    assert.equal(api.cardId, null);
    // 空字符串 → 删除该 scope 的选择，回到默认卡
    persona.select('session:none-session', '');
    assert.ok(persona.resolve(agent));
    // default 设为 none：未显式选卡的会话都不注入；显式给 session 选卡优先
    persona.select('default', 'none');
    assert.equal(persona.resolve({ session: { id: 'other', header: {} } }), null);
    persona.select('session:other', 'default');
    assert.equal(persona.resolve({ session: { id: 'other', header: {} } }).id, 'default');
    // 工作区选择也能是 none，但 session 的显式卡优先
    persona.select('session:other', '');
    persona.select('workspace:C:/w', 'none');
    assert.equal(persona.resolve({ session: { id: 'third', header: { cwd: 'C:/w' } } }), null);
  } finally {
    cleanup();
  }
});

test('对照 soul-md 语义补的工具：memory_append / memory_rewrite（含 core）、memory_read(topic=core)', async () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    const defs = Object.fromEntries(createToolDefinitions(toolCtx(app)).map((d) => [d.name, d]));
    const exec = { agent: { session: { id: 's-adapt', header: {} } } };
    assert.ok(defs.guizhou_memory_append);
    assert.ok(defs.guizhou_memory_rewrite);

    // append → topic 追加一条（不取代旧条目）
    memory.remember({ ownerId: 'local', topic: '偏好', text: '第一条偏好：喜欢安静' });
    const ap = await defs.guizhou_memory_append.execute({ content: '第二条偏好：喜欢乌龙茶', topic: '偏好', section: '饮品' }, exec);
    assert.match(ap.result, /已追加到 topic「偏好」/);
    assert.equal(memory.read('local', '偏好').items.length, 2);
    assert.ok(memory.read('local', '偏好').items.some((x) => x.text.includes('饮品') && x.text.includes('乌龙茶')));

    // append 无 topic → core.md
    const ac = await defs.guizhou_memory_append.execute({ content: '- 硬规矩：先查再答。', section: '硬规矩' }, exec);
    assert.match(ac.result, /core\.md/);
    assert.match(memory.getCore('local'), /先查再答/);

    // read(topic=core) 读 core.md
    const rc = await defs.guizhou_memory_read.execute({ topic: 'core' }, exec);
    assert.match(rc.result, /先查再答/);

    // rewrite topic：整篇替换，旧条目被取代留痕
    const rw = await defs.guizhou_memory_rewrite.execute({ topic: '偏好', content: '偏好合并成一条：安静、乌龙茶。' }, exec);
    assert.match(rw.result, /已重写/);
    const after = memory.read('local', '偏好');
    assert.equal(after.items.length, 1);
    assert.match(after.items[0].text, /安静、乌龙茶/);
    assert.equal(after.superseded.length, 2);

    // rewrite 空字符串 = 清空 topic（转墓碑）
    const clr = await defs.guizhou_memory_rewrite.execute({ topic: '偏好', content: '' }, exec);
    assert.match(clr.result, /已清空/);
    assert.equal(memory.read('local', '偏好').items.length, 0);
    assert.ok(memory.listTombstones('local').length >= 1);

    // rewrite 无 topic = 重写 core.md
    const rcore = await defs.guizhou_memory_rewrite.execute({ content: '# 核心\n\n- 新规矩。' }, exec);
    assert.match(rcore.result, /core\.md 已重写/);
    assert.match(memory.getCore('local'), /新规矩/);
  } finally {
    cleanup();
  }
});

test('soul-md.sessions → 鲸鱼工具箱 persona_choice：解析 33 条（含 none），none 语义正确', async () => {
  const yaml = [
    '- id: soul-md',
    '  name: "dsh-soul-md"',
    '  config:',
    '    active: 小助手',
    '    sessions:',
    '      session-a: 小助手',
    '      session-b: 小助手',
    '      session-c: none',
    '      onebot-group-30001-abc: 小助手',
    '    showPersonaSwitcher: true',
    '    workspaces: {}',
    '- id: dsh-onebot',
    '  name: dsh-onebot-qq',
    '  config:',
    '    sessions:',
    '      should-not-parse: 小助手',
  ].join('\n');
  const parsed = parseSoulMdSessions(yaml);
  assert.deepEqual(Object.keys(parsed).sort(), ['onebot-group-30001-abc', 'session-a', 'session-b', 'session-c']);
  assert.equal(parsed['session-c'], 'none');
  assert.equal(parsed['should-not-parse'], undefined);

  // 迁移逻辑（与脚本一致）：session → persona id / 'none'
  const { app, cleanup } = makeApp({ personas: { cards: {} } });
  try {
    const persona = app.get('persona');
    persona.save({ id: '小助手', name: '小助手', body: '# 小助手\n\n正文' });
    for (const [sid, val] of Object.entries(parsed)) persona.select(`session:${sid}`, val === 'none' ? 'none' : val);
    assert.equal(app.get('persona').choiceOf('session:session-a'), '小助手');
    assert.equal(app.get('persona').choiceOf('session:session-c'), 'none');
    assert.equal(app.get('persona').resolve({ session: { id: 'session-c', header: {} } }), null);
    assert.equal(app.get('persona').resolve({ session: { id: 'session-a', header: {} } }).id, '小助手');
  } finally {
    cleanup();
  }
});

test('群聊：默认并入主 owner 参与注入（不必手动配 ownerMap / skipGroupSessions）；ownerMap 可把群隔离；热更新也生效', async () => {
  // 默认配置：群会话 owner 就是主 owner（ownerId=local），不改任何配置就能拿到主 owner 的注入/召回
  const a = makeApp();
  try {
    const session = a.app.get('session');
    const injector = a.app.get('recall');
    const memory = a.app.get('memory');
    memory.setNow('local', '主 owner 在聊：今天在家发呆。');
    const g = makeSession('onebot-group-30001-xyz');
    addTurn(session, g, 1, 1, '群里聊了一句：苹果派怎么做才好吃', '要先烤派皮。');
    const info = session.sessionInfo('onebot-group-30001-xyz');
    assert.equal(info.ownerId, 'local', '默认群聊并入主 owner');
    assert.equal(a.app.config.recall.skipGroupSessions, false, '默认不跳过群聊，不必手动配');
    injector.onInboxClaimed({ agent: { session: g }, message: { content: [{ type: 'text', text: '苹果派 怎么做 好吃' }], source: { kind: 'user' } }, turn: 2 });
    const gtext = injector.render({ session: g });
    assert.match(gtext, /今天在家发呆/, '默认群聊共享主 owner 的读回/注入');
  } finally {
    a.cleanup();
  }

  // ownerMap 显式把群映射到独立 owner → 隔离开：群拿不到主 owner 的内容，只看到自己 owner 的
  const iso = makeApp();
  try {
    const app = iso.app;
    app.updateSettings({ ownerMap: { 'qq-group:30001': 'qq-group-30001' } });
    app.get('memory').setNow('local', '主 owner 的私事：别进群');
    app.get('memory').setNow('qq-group-30001', '群隔离 owner 的内容：周末做苹果派');
    const session = app.get('session');
    const injector = app.get('recall');
    const g = makeSession('onebot-group-30001-xyz', { title: '群聊' });
    addTurn(session, g, 1, 1, '群里在说苹果派做法', '我也听到了。');
    assert.equal(session.sessionInfo('onebot-group-30001-xyz').ownerId, 'qq-group-30001', 'ownerMap 把群隔离开');
    injector.onInboxClaimed({ agent: { session: g }, message: { content: [{ type: 'text', text: '苹果派 做法' }], source: { kind: 'user' } }, turn: 2 });
    const text = injector.render({ session: g });
    assert.match(text, /周末做苹果派/);
    assert.doesNotMatch(text, /别进群/, '隔离后的群看不到主 owner 的内容');
  } finally {
    iso.cleanup();
  }

  // 显式配置：ownerMap 群→local（与默认等价；通过 updateSettings 热更新，验证同一进程即时生效）
  const b = makeApp();
  try {
    const app = b.app;
    app.updateSettings({
      ownerMap: { 'qq-group:30001': 'local' },
      'recall.skipGroupSessions': false,
    });
    const session = app.get('session');
    const injector = app.get('recall');
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '偏好', text: '用户喜欢手冲乌龙茶' });
    // 私聊/工作台会话里有内容
    const priv = makeSession('session-private', { title: '私聊' });
    addTurn(session, priv, 1, 1, '记得我喜欢手冲乌龙茶，还提到苹果派做法。', '好的，记下了。');
    // 群会话
    const g = makeSession('onebot-group-30001-xyz', { title: '群聊' });
    addTurn(session, g, 1, 1, '群里在说苹果派做法和乌龙茶', '我也听到了。');
    const info = session.sessionInfo('onebot-group-30001-xyz');
    assert.equal(info.ownerId, 'local', '群会话 owner 并到 local');
    injector.onInboxClaimed({ agent: { session: g }, message: { content: [{ type: 'text', text: '苹果派 做法 乌龙茶 喜欢什么' }], source: { kind: 'user' } }, turn: 2 });
    const text = injector.render({ session: g });
    assert.match(text, /## 最近会话摘要|## 现在|【别的会话】|\[跨会话回忆/);
    assert.match(text, /苹果派|手冲乌龙茶/);
    // 读回里带上了私聊会话的摘要（owner 并到 local 后的预期行为）
    assert.match(text, /私聊/);
  } finally {
    b.cleanup();
  }
});
