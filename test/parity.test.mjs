import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { makeApp, makeSession, addTurn } from './_helper.mjs';
import { extractRuleCandidates, AutoMemoryService } from '../src/services/auto-memory.js';
import { todayKey } from '../src/util/text.js';

function userMsg(text) {
  return { content: [{ type: 'text', text }], source: { kind: 'user' } };
}

test('core.md：读写/追加/每轮注入文本 + 旧版备份', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    assert.equal(memory.getCore('local'), '');
    const r1 = memory.setCore('local', '# 核心记忆\n\n- 硬规矩：先查再答。');
    assert.ok(r1.chars > 0);
    const r2 = memory.appendCore('local', '硬规矩', '- 不编造没做过的事。');
    assert.ok(r2.chars > r1.chars);
    const core = memory.getCore('local');
    assert.match(core, /先查再答/);
    assert.match(core, /不编造没做过的事/);
    const rendered = memory.renderCore('local');
    assert.match(rendered, /核心记忆/);
    assert.match(rendered, /先查再答/);
    const backups = fs.readdirSync(path.join(dir, 'memory', 'local', '.backup')).filter((n) => n.startsWith('core-'));
    assert.ok(backups.length >= 1, `backups=${backups.length}`);
    assert.throws(() => memory.setCore('local', '字'.repeat(70000)), /超过上限/);
  } finally {
    cleanup();
  }
});

test('memory：删除写墓碑；md 留痕；检索不再命中；可列墓碑', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    const a = memory.remember({ ownerId: 'local', topic: '偏好', text: '喜欢喝乌龙茶' });
    assert.equal(memory.search('local', '乌龙茶').length, 1);
    const del = memory.forget(a.id, { reason: '用户要求' });
    assert.equal(del.action, 'deleted');
    assert.equal(memory.search('local', '乌龙茶').length, 0);
    const tombs = memory.listTombstones('local');
    assert.equal(tombs.length, 1);
    assert.equal(tombs[0].id, a.id);
    assert.equal(memory.get(a.id).deletedAt > 0, true);
    const md = fs.readFileSync(path.join(dir, 'memory', 'local', 'topics', '偏好.md'), 'utf8');
    assert.match(md, /已删除（墓碑）/);
    assert.match(md, /喜欢喝乌龙茶/);
    // 墓碑不计入生效
    assert.equal(memory.stats().active, 0);
  } finally {
    cleanup();
  }
});

test('memory：applyCandidates 合并保护（别处新写的条目不会被整批覆盖）', () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.remember({ ownerId: 'local', topic: '约定', text: '周五晚上整理台账' });
    const out = memory.applyCandidates('local', [{ topic: '约定', text: '周五晚上整理台账（并发新写入）' }, { topic: '偏好', text: '喜欢安静' }], { source: 'test' });
    assert.ok(out.inserted >= 1);
    assert.ok(out.superseded + out.inserted === 2, JSON.stringify(out));
    const active = memory.list('local', { limit: 50 });
    // 旧条目仍在（不被整批快照覆盖），新候选也在
    assert.ok(active.some((x) => x.topic === '偏好'));
    assert.ok(active.some((x) => x.text.includes('并发新写入')));
    assert.ok(active.some((x) => x.text === '周五晚上整理台账'));
  } finally {
    cleanup();
  }
});

test('retrieval：df 过滤与覆盖度（一个词不召回；常见词被过滤）', () => {
  const { app, cleanup } = makeApp({ retrieval: { minDf: 2, minCoverage: 2, maxTerms: 4 } });
  try {
    const session = app.get('session');
    const retrieval = app.get('retrieval');
    const s = makeSession('session-df');
    addTurn(session, s, 1, 1, '我下周三要去贵阳出差，记得提醒我带伞和感冒药，还要订酒店。', '好的，下周三贵阳出差，带伞和感冒药，酒店我来查。');
    // 只有一个词命中 → 低于 minCoverage=2 → 不召回
    assert.equal(retrieval.search('local', '贵阳').length, 0);
    // 两个词命中 → 召回
    const hits = retrieval.search('local', '贵阳 出差 酒店');
    assert.ok(hits.length >= 1);
  } finally {
    cleanup();
  }
});

test('recall：别的会话实时在场块 + 今日切片读回', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'gz-live-'));
  try {
    const today = todayKey();
    fs.writeFileSync(path.join(dir, `${today}.txt.gz`), zlib.gzipSync(Buffer.from('# 今天\n用户：今天在其他会话里的流水记录，值得读一下。\n', 'utf8')));
    const { app, cleanup } = makeApp({ recall: { todayDigest: true, todayDir: dir, minQueryChars: 6 } });
    try {
      const session = app.get('session');
      const injector = app.get('recall');
      const sA = makeSession('session-live-a', { title: '隔壁会话' });
      addTurn(session, sA, 1, 1, '我正在准备一只很大的行李箱，准备去贵阳出差', '好的，别忘了带伞。', Date.now() - 120000);
      const sB = makeSession('session-live-b');
      injector.onInboxClaimed({ agent: { session: sB }, message: userMsg('随便聊两句看看今天'), turn: 1 });
      const text = injector.render({ session: sB });
      assert.match(text, /【别的会话】/);
      assert.match(text, /隔壁会话/);
      assert.match(text, /今天到目前为止/);
      assert.match(text, /今天在其他会话里的流水记录/);
    } finally {
      cleanup();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recall：压缩恢复（查过的主题摘要）+ traces 记录/被用上', () => {
  const { app, cleanup } = makeApp();
  try {
    const session = app.get('session');
    const memory = app.get('memory');
    const injector = app.get('recall');
    const traces = app.get('traces');
    memory.remember({ ownerId: 'local', topic: '偏好', text: '喜欢安静，不喜欢吵闹。' });
    const sA = makeSession('session-traces-a');
    addTurn(session, sA, 1, 1, '请记住我喜欢安静和乌龙茶', '好的，记下了。');
    // 另一个会话里有相关内容，供跨会话召回（这样才会产生 trace）
    const sOther = makeSession('session-traces-other', { title: '别处的主题讨论' });
    addTurn(session, sOther, 1, 1, '上次压缩前聊过的话题：关于主题恢复的继续讨论，主要是偏好和安静。', '好的，记下了这个主题。');
    memory.markConsulted('session-traces-a', '偏好');
    injector.onCompaction({ sessionId: 'session-traces-a' });
    // 压缩后的下一条用户消息仍在同一会话里
    session.ingest(sA, { seq: 99, type: 'user/message', time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '压缩前我们聊过什么主题，继续刚才的话题' }], source: { kind: 'user' } } });
    injector.onInboxClaimed({ agent: { session: sA }, message: userMsg('压缩前我们聊过什么主题，继续刚才的话题'), turn: 2 });
    const text = injector.render({ session: sA });
    assert.match(text, /压缩前查过的主题/);
    assert.match(text, /偏好/);

    const rows = traces.list('local', 10);
    assert.ok(rows.length >= 1);
    const assembled = rows.find((t) => t.status === 'assembled') || rows[0];
    assert.ok(assembled);
    // 用回答复述注入片段里的词 → 标记 consumed
    const consumed = traces.markConsumed({ sessionId: 'session-traces-a', text: `根据之前的记录，${text.replace(/\s+/g, ' ')}` });
    assert.ok(consumed >= 1, `consumed=${consumed}`);
  } finally {
    cleanup();
  }
});

test('recall：连续失败熔断 + status.json / recall.log', () => {
  const { app, dir, cleanup } = makeApp({ recall: { circuitFailures: 2, circuitCooldownMinutes: 1 } });
  try {
    const session = app.get('session');
    const injector = app.get('recall');
    const s = makeSession('session-circuit');
    addTurn(session, s, 1, 1, '记住一个很清楚的条件：这是熔断测试用的句子。', '好的。');
    injector.retrieval.search = () => {
      throw new Error('boom');
    };
    const agent = { session: makeSession('session-circuit-2') };
    injector.onInboxClaimed({ agent, message: userMsg('这是一句足够长的查询，用来触发检索失败'), turn: 1 });
    assert.equal(injector.render(agent), '');
    assert.equal(injector.runtime.failures, 1);
    assert.equal(injector.render(agent), '');
    assert.equal(injector.runtime.failures, 2);
    assert.ok(injector.runtime.circuitUntil > Date.now());
    // 熔断期间直接返回空，不再尝试
    injector.runtime.lastAttempt = 0;
    assert.equal(injector.render(agent), '');
    assert.equal(injector.runtime.lastAttempt, 0);
    assert.ok(fs.existsSync(path.join(dir, 'logs', 'status.json')));
    assert.match(fs.readFileSync(path.join(dir, 'logs', 'recall.log'), 'utf8'), /circuit open/);
  } finally {
    cleanup();
  }
});

test('自动记忆：规则抽取 + 日配额', async () => {
  const cands = extractRuleCandidates('以后叫我老板。我喜欢安静。记住：周五晚上整理台账。今天天气真好。');
  assert.ok(cands.some((c) => c.topic === '称呼' && c.key === '称呼'));
  assert.ok(cands.some((c) => c.topic === '偏好'));
  assert.ok(cands.some((c) => c.topic === '约定'));
  const { app, cleanup } = makeApp({ autoMemory: { enabled: false } });
  try {
    const session = app.get('session');
    const memory = app.get('memory');
    const s = makeSession('session-auto');
    addTurn(session, s, 1, 1, '以后叫我老板。我喜欢安静。记住：周五晚上整理台账。', '好的。');
    const auto = new AutoMemoryService({
      session,
      memory,
      config: { enabled: true, dailyQuota: 2, useLlm: false, maxPerTurn: 3, minChars: 4 },
      llm: null,
    });
    const out = await auto.onTurnEnd({ sessionId: 'session-auto', ownerId: 'local', turn: 1 });
    assert.ok(out.added >= 1 && out.added <= 2, `added=${out.added}`);
    assert.equal(memory.autoQuotaToday('local'), out.added);
    assert.ok(memory.list('local', { limit: 50 }).length >= 1);
    // 配额用完 / 重复 → 不再写
    const out2 = await auto.onTurnEnd({ sessionId: 'session-auto', ownerId: 'local', turn: 1 });
    assert.ok(out2.added <= 1);
  } finally {
    cleanup();
  }
});

test('LLM：扩词写入 related 后可被检索；提炼候选并按需写入', async () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    memory.setLlm(async ({ system }) => {
      if (String(system).includes('检索词')) return { ok: true, text: '1|茶 饮品 乌龙\n' };
      return { ok: true, text: '[{"text":"提炼出来的记忆：周三去贵阳","topic":"出差","key":"出差","importance":2}]' };
    });
    const a = memory.remember({ ownerId: 'local', topic: '饮品', text: '喜欢喝乌龙' });
    const ex = await memory.expandRelated({ owner: 'local', limit: 5 });
    assert.equal(ex.ok, true);
    assert.equal(ex.expanded, 1);
    assert.deepEqual(memory.get(a.id).related, ['茶', '饮品', '乌龙']);
    const found = memory.search('local', '饮品');
    assert.ok(found.some((x) => x.id === a.id));

    const dry = await memory.distill({ owner: 'local', source: '用户：周三要去贵阳出差，记住带伞。', apply: false });
    assert.equal(dry.ok, true);
    assert.equal(dry.candidates.length, 1);
    assert.equal(memory.list('local', { topic: '出差' }).length, 0);
    const wet = await memory.distill({ owner: 'local', source: '用户：周三要去贵阳出差，记住带伞。', apply: true });
    assert.equal(wet.applied.inserted, 1);
    assert.equal(memory.list('local', { topic: '出差' }).length, 1);
  } finally {
    cleanup();
  }
});

test('人格核心：allowAiEdit=false 时提示不得修改；AI 改卡走 save 版本 +1', () => {
  const { app: app1, cleanup: c1 } = makeApp({ persona: { allowAiEdit: false } });
  try {
    const text = app1.get('persona').render({ session: { id: 'x', header: {} } });
    assert.match(text, /不得修改人格核心/);
    assert.doesNotMatch(text, /guizhou_soul_update/);
  } finally {
    c1();
  }
  const { app, cleanup } = makeApp();
  try {
    const persona = app.get('persona');
    const before = persona.resolve({ session: { id: 'x', header: {} } });
    const saved = persona.save({ id: before.id, name: before.name, body: `${before.body}\n\n## 新折进来的一条\n\n更稳了。`, note: 'soul_update' });
    assert.equal(saved.version, 2);
    assert.equal(persona.history(before.id).length, 1);
    assert.equal(persona.history(before.id)[0].note, 'soul_update');
  } finally {
    cleanup();
  }
});
