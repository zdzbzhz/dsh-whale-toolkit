import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeApp, makeSession, addTurn } from './_helper.mjs';
import { settingsFields } from '../src/config-manifest.js';
import { MoodAutoService, parseMoodJudge, ruleJudge, MOOD_AUTO_SYSTEM_PROMPT } from '../src/services/mood-auto.js';

const autoEvents = (mood, owner = 'local') => mood.events(owner, 50).filter((e) => e.source === 'auto');

/** 灌一轮对话（灌的时候先把自动判断关掉，后面手动/单独触发，避免 fire-and-forget 抢跑）。 */
function seedTurn(app, turnNo, userText, assistantText, seq = 1) {
  const mood = app.get('mood');
  const auto = mood.autoJudge;
  const saved = auto.config;
  auto.config = { enabled: false };
  try {
    const session = app.get('session');
    addTurn(session, makeSession('s1'), seq, turnNo, userText, assistantText);
  } finally {
    auto.config = saved;
  }
  return seq + 4;
}

test('mood-auto: 配置默认值 + 系统提示不带数字（不注入提醒）', () => {
  const { app, cleanup } = makeApp();
  try {
    assert.deepEqual(app.config.mood.auto, { enabled: true, useLlm: true, maxPerDay: 20 });
    assert.equal(app.config.mood.readback, false, 'readback 默认仍关');
    assert.equal(/[0-9]/.test(MOOD_AUTO_SYSTEM_PROMPT), false, '判断提示里不写任何数值');
    assert.ok(app.get('mood').autoJudge, 'mood 应挂上自动判断服务');
  } finally {
    cleanup();
  }
});

test('mood-auto: has=false 不写；has=true 写 source=auto；同一轮重复调用不重复写', async () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const auto = mood.autoJudge;
    seedTurn(app, 1, '今天表格做得怎么样', '我整理好了，你看看');
    auto.llm = async () => ({ ok: true, text: '{"has":false}' });
    const no = await auto.onTurnEnd({ sessionId: 's1', turn: 1, ownerId: 'local' });
    assert.equal(no.written, false);
    assert.equal(no.skipped, 'no-event');
    assert.equal(autoEvents(mood).length, 0);

    seedTurn(app, 2, '你真棒，这次做得真细心', '被夸得有点不好意思啦', 5);
    let calls = 0;
    auto.llm = async (opts) => {
      calls += 1;
      assert.equal(opts.temperature, 0);
      assert.ok(opts.maxTokens <= 300);
      assert.ok(opts.prompt.includes('你真棒'), '输入里有本轮用户的话');
      assert.ok(opts.prompt.includes('不好意思'), '输入里有我的回复');
      return { ok: true, text: '好的：{"has":true,"emotion":"开心","intensity":"big","event":"老板夸我细心","reason":"被夸了一句","cue":"被夸"}' };
    };
    const yes = await auto.onTurnEnd({ sessionId: 's1', turn: 2, ownerId: 'local' });
    assert.equal(yes.written, true);
    let list = autoEvents(mood);
    assert.equal(list.length, 1);
    assert.equal(list[0].source, 'auto');
    assert.equal(list[0].emotion, '开心');
    assert.equal(list[0].intensity, 'big');
    assert.equal(list[0].cue, '被夸');
    assert.equal(list[0].sessionId, 's1');
    assert.equal(calls, 1);

    // 同一轮再调：seen 去重，不再调模型、不再写
    const again = await auto.onTurnEnd({ sessionId: 's1', turn: 2, ownerId: 'local' });
    assert.equal(again.written, false);
    assert.equal(again.skipped, 'seen');
    assert.equal(calls, 1, '重复轮次不该再调模型');
    assert.equal(autoEvents(mood).length, 1);

    // 换一个新实例（seen 为空）同一轮再判：record 的内容幂等键兜住，不重复
    const fresh = new MoodAutoService({ mood, session: app.get('session'), llm: auto.llm });
    const dup = await fresh.onTurnEnd({ sessionId: 's1', turn: 2, ownerId: 'local' });
    assert.equal(dup.written, false);
    assert.equal(autoEvents(mood).length, 1, '同一件事只落一条');

    // readback 仍关：自动事件不把读回钩子打开
    assert.equal(mood.renderReadback('local'), '');
  } finally {
    cleanup();
  }
});

test('mood-auto: 每日配额（只算 auto）；超配额不调模型', async () => {
  const { app, cleanup } = makeApp({ mood: { auto: { maxPerDay: 1 } } });
  try {
    const mood = app.get('mood');
    const auto = mood.autoJudge;
    seedTurn(app, 1, '你今天真乖', '嘿嘿', 1);
    seedTurn(app, 2, '辛苦了', '还行', 5);
    let calls = 0;
    auto.llm = async () => {
      calls += 1;
      return { ok: true, text: '{"has":true,"emotion":"开心","intensity":"small","event":"被夸了","reason":"被夸"}' };
    };
    const first = await auto.onTurnEnd({ sessionId: 's1', turn: 1, ownerId: 'local' });
    assert.equal(first.written, true);
    const second = await auto.onTurnEnd({ sessionId: 's1', turn: 2, ownerId: 'local' });
    assert.equal(second.written, false);
    assert.equal(second.skipped, 'quota');
    assert.equal(calls, 1, '配额满了不该再调模型');
    assert.equal(autoEvents(mood).length, 1);
    assert.equal(auto.dailyCount('local'), 1);
  } finally {
    cleanup();
  }
});

test('mood-auto: llm 报错/超时/坏输出不抛，走规则兜底或跳过', async () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const auto = mood.autoJudge;
    seedTurn(app, 1, '在吗', '在的', 1);
    auto.llm = async () => {
      throw new Error('boom');
    };
    const err = await auto.onTurnEnd({ sessionId: 's1', turn: 1, ownerId: 'local' });
    assert.equal(err.written, false);
    assert.equal(err.skipped, 'no-event', '平淡对话没规则命中就跳过');
    assert.equal(autoEvents(mood).length, 0);

    seedTurn(app, 2, '你真棒，辛苦了', '谢谢', 5);
    auto.llm = async () => ({ ok: false, message: 'timeout' });
    const fail = await auto.onTurnEnd({ sessionId: 's1', turn: 2, ownerId: 'local' });
    assert.equal(fail.written, true, '模型失败时规则兜底能记一条');
    let list = autoEvents(mood);
    assert.equal(list.length, 1);
    assert.equal(list[0].cue, '被夸');

    seedTurn(app, 3, '你真厉害', '嘿嘿', 9);
    auto.config = { ...auto.autoConfig(), timeoutMs: 50 };
    auto.llm = () => new Promise(() => {});
    const timeout = await auto.onTurnEnd({ sessionId: 's1', turn: 3, ownerId: 'local' });
    assert.equal(timeout.written, true, '超时后规则兜底，不抛');

    seedTurn(app, 4, '再夸你一次，真棒', '开心', 13);
    auto.config = { ...auto.autoConfig(), timeoutMs: 50 };
    auto.llm = async () => ({ ok: true, text: '不是 JSON' });
    const bad = await auto.onTurnEnd({ sessionId: 's1', turn: 4, ownerId: 'local' });
    assert.equal(bad.written, true);
    list = autoEvents(mood);
    assert.equal(list.length, 3);
  } finally {
    cleanup();
  }
});

test('mood-auto: useLlm=false 直接规则兜底；turn/end 事件接线真的会触发', async () => {
  const { app, cleanup } = makeApp({ mood: { auto: { useLlm: false } } });
  try {
    const mood = app.get('mood');
    const auto = mood.autoJudge;
    auto.llm = null;
    const session = app.get('session');
    addTurn(session, makeSession('s1'), 1, 1, '你真棒', '被夸了有点开心');
    for (let i = 0; i < 50 && autoEvents(mood).length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    const list = autoEvents(mood);
    assert.equal(list.length, 1, 'turn/end 后后台自动记一条');
    assert.equal(list[0].source, 'auto');
    assert.equal(list[0].emotion, '开心');
  } finally {
    cleanup();
  }
});

test('mood-auto: 解析与规则纯函数', () => {
  assert.deepEqual(parseMoodJudge('{"has":false}'), { has: false });
  assert.equal(parseMoodJudge('没有 JSON'), null);
  assert.equal(parseMoodJudge('{"has":true,"emotion":"不存在"}').has, false);
  const parsed = parseMoodJudge('```json\n{"has":true,"emotion":"委屈","intensity":"xx","event":"被凶了","cue":"乱写"}\n```');
  assert.equal(parsed.has, true);
  assert.equal(parsed.intensity, 'small');
  assert.equal(parsed.cue, null);
  assert.equal(ruleJudge('在吗', '在'), null);
  const rule = ruleJudge('你真细心', '嘿嘿');
  assert.equal(rule.emotion, '开心');
  assert.equal(rule.cue, '被夸');
  assert.ok(rule.event.includes('细心'));
});

test('mood-auto: 三个开关在两套设置页都可见（manifest 派生 + 情绪页控件）；保存即热生效', () => {
  const panel = settingsFields('panel');
  const page = settingsFields('page');
  for (const [fields, kind] of [[panel, 'panel'], [page, 'page']]) {
    const byKey = new Map(fields.map((f) => [f.key, f]));
    const enabled = byKey.get('mood.auto.enabled');
    const useLlm = byKey.get('mood.auto.useLlm');
    const maxPerDay = byKey.get('mood.auto.maxPerDay');
    assert.ok(enabled && useLlm && maxPerDay, `${kind} 应带三个自动情绪配置项`);
    assert.equal(enabled.type, 'bool');
    assert.equal(useLlm.type, 'bool');
    assert.equal(maxPerDay.type, 'num');
    assert.equal(enabled.restart, false, '保存即生效，不标需重启');
    assert.match(useLlm.label, /token|规则兜底/, '标签写明花 token / 规则兜底');
    assert.match(enabled.label, /情绪/);
  }
  const client = fs.readFileSync('client.js', 'utf8');
  const html = fs.readFileSync('src/ui/settings.html', 'utf8');
  const uiJs = fs.readFileSync('src/ui/settings.js', 'utf8');
  for (const key of ['mood.auto.enabled', 'mood.auto.useLlm', 'mood.auto.maxPerDay']) {
    assert.ok(client.includes(key), `client.js 情绪页应有 ${key} 控件`);
  }
  assert.ok(html.includes('id="mood-auto-save"'));
  assert.ok(uiJs.includes('/api/settings'));
  assert.ok(uiJs.includes('mood.auto.useLlm'));

  const { app, cleanup } = makeApp();
  try {
    const auto = app.get('mood').autoJudge;
    app.updateSettings({ 'mood.auto.enabled': false, 'mood.auto.useLlm': false, 'mood.auto.maxPerDay': 7 });
    const cfg = auto.autoConfig();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.useLlm, false);
    assert.equal(cfg.maxPerDay, 7);
  } finally {
    cleanup();
  }
});
