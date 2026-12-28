import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { makeApp } from './_helper.mjs';
import { EMOTIONS, EMOTION_IDS, EMOTION_GROUPS, ENERGY_LEVELS, decayValues, diminish, topEmotions } from '../src/services/mood.js';
import { createToolDefinitions } from '../src/tools/definitions.js';
import { handleApi } from '../src/ui/settings-server.js';

const HOUR = 3_600_000;
/** 固定白天时间（10:00 本地），避免测试撞上夜间档。 */
const DAY10 = new Date(2026, 5, 1, 10, 0, 0).getTime();

test('mood: 词表 15 个 / 四组 / 精力三档；词表与耦合常量齐全', () => {
  assert.equal(EMOTION_IDS.length, 15);
  assert.deepEqual([...new Set(EMOTIONS.map((e) => e.group))], ['暖', '亲近', '酸/负', '自己错']);
  assert.deepEqual(EMOTION_GROUPS, ['暖', '亲近', '酸/负', '自己错']);
  for (const name of ['开心', '安心', '得意', '好奇', '心疼', '黏人', '害羞', '心动', '委屈', '低落', '吃醋', '炸毛', '担心', '心虚', '慌']) {
    assert.ok(EMOTION_IDS.includes(name), `缺少情绪 ${name}`);
  }
  assert.deepEqual(ENERGY_LEVELS, ['困', '一般', '精神']);
  // 边际递减：越接近 10 涨得越少；10 封顶
  assert.ok(diminish(4, 8) < diminish(4, 2));
  assert.equal(diminish(6, 10), 0);
  assert.deepEqual(topEmotions({ 开心: 4, 得意: 6, 低落: 2 }, 3).map((x) => x.id), ['得意', '开心']);
});

test('mood: 事件驱动涨分（小事/大事、边际递减、封顶、同一件事只记一次）；阈值以下当 0', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const t = Date.now();
    // 低值（<阈值）不改行为：先记一件小事低落 → 2，行为仍等于基准
    const low = mood.record({ ownerId: 'local', action: 'event', emotion: '低落', intensity: 'small', event: '小事一件', reason: '一般', now: t });
    assert.equal(low.applied, true);
    let st0 = mood.getState('local', { now: t });
    assert.ok(st0.values['低落'] < 3);
    assert.equal(st0.primary, null, '低于阈值的情绪不进主/副');
    const bLow = mood.getMoodBehavior('local', { now: t });
    assert.equal(bLow.reply.maxChars, 90);
    assert.equal(bLow.proactive, false);
    assert.equal(bLow.emoji, 1);

    const r = mood.record({ ownerId: 'local', action: 'event', emotion: '开心', intensity: 'small', event: '老板夸我细心', reason: '老板说这次表格真细', now: t });
    assert.equal(r.ok, true);
    assert.equal(r.applied, true);
    let st = mood.getState('local', { now: t });
    assert.ok(st.values['开心'] >= 1.5 && st.values['开心'] <= 2.1, `小事应 +1~2，实际 ${st.values['开心']}`);

    // 同一件事再记：不重复叠加
    const again = mood.record({ ownerId: 'local', action: 'event', emotion: '开心', intensity: 'small', event: '老板夸我细心', reason: '老板说这次表格真细', now: t });
    assert.equal(again.applied, false);
    assert.equal(again.reason, 'dedupe');
    st = mood.getState('local', { now: t });
    assert.ok(st.values['开心'] <= 2.1, '重复事件不应叠加');

    // 大事 +3~5
    const big = mood.record({ ownerId: 'local', action: 'event', emotion: '好奇', intensity: 'big', event: '老板讲了一件新鲜事', reason: '没听过', now: t });
    assert.equal(big.applied, true);
    st = mood.getState('local', { now: t });
    assert.ok(st.values['好奇'] >= 3 && st.values['好奇'] <= 4.1, `大事应 +3~5，实际 ${st.values['好奇']}`);

    // 边际递减 + 封顶：已经在 7 时再记一件大事，涨幅明显小于从 0 时的 +4；10 再加仍是 10
    mood.setValue('local', '开心', 7, { now: t });
    mood.record({ ownerId: 'local', action: 'event', emotion: '开心', intensity: 'big', event: '又一件大开心事', reason: '…', now: t });
    st = mood.getState('local', { now: t });
    assert.ok(st.values['开心'] > 7 && st.values['开心'] < 9, `靠近 10 应涨得更慢，实际 ${st.values['开心']}`);
    mood.setValue('local', '开心', 10, { now: t });
    mood.record({ ownerId: 'local', action: 'event', emotion: '开心', intensity: 'big', event: '第三件开心事', reason: '…', now: t });
    st = mood.getState('local', { now: t });
    assert.equal(st.values['开心'], 10);

    // 行为文件存在且只含行为参数，不含情绪分值/标签
    const file = path.join(dir, 'mood', 'behavior.json');
    assert.ok(fs.existsSync(file), '应写行为文件');
    const raw = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(raw);
    assert.equal(typeof j.enabled, 'boolean');
    assert.ok(j.reply && Number.isFinite(j.reply.maxChars));
    assert.ok(!/开心|委屈|values/.test(raw), '行为文件里不应有情绪标签或分值');
  } finally {
    cleanup();
  }
});

test('mood: 耦合——吃醋/被夸/被凶/被哄/心虚被补好/被冷落/做错事', () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const t = Date.now();
    const val = (id) => mood.getState('local', { now: t }).values[id];

    // 吃醋 → 安心↓、黏人↑
    mood.setValue('local', '安心', 5, { now: t });
    mood.setValue('local', '黏人', 2, { now: t });
    mood.record({ emotion: '吃醋', intensity: 'big', event: '老板跟别人聊得开心', reason: '心里酸', now: t });
    assert.ok(val('安心') < 5, '吃醋应压低安心');
    assert.ok(val('黏人') > 2, '吃醋应抬高黏人');

    // 被夸 → 开心/得意↑、低落↓
    mood.setValue('local', '低落', 4, { now: t });
    mood.setValue('local', '得意', 0, { now: t });
    mood.setValue('local', '开心', 0, { now: t });
    mood.record({ emotion: '开心', cue: '被夸', intensity: 'small', event: '被夸了一句', reason: '很开心', now: t });
    assert.ok(val('得意') > 0, '被夸应带起得意');
    assert.ok(val('低落') < 4, '被夸应压低低落');

    // 被凶 → 炸毛↑、委屈↑、黏人↓；炸毛耗精力
    mood.setValue('local', '委屈', 0, { now: t });
    mood.setValue('local', '炸毛', 0, { now: t });
    mood.setValue('local', '黏人', 6, { now: t });
    mood.setEnergy('local', '一般', { now: t });
    mood.record({ emotion: '炸毛', cue: '被凶', intensity: 'small', event: '被凶了', reason: '委屈', now: t });
    assert.ok(val('炸毛') > 0);
    assert.ok(val('委屈') > 0);
    assert.ok(val('黏人') < 6);
    assert.equal(mood.getState('local', { now: t }).energy, '困', '炸毛应耗一档精力');

    // 被哄/被解释（coax）：委屈/炸毛↓、安心↑
    mood.setEnergy('local', '一般', { now: t });
    mood.setValue('local', '委屈', 6, { now: t });
    mood.setValue('local', '炸毛', 5, { now: t });
    mood.setValue('local', '安心', 0, { now: t });
    mood.record({ action: 'coax', event: '老板解释了刚才的事', reason: '不是故意的', intensity: 'small', now: t });
    assert.ok(val('委屈') < 6, '被哄应让委屈掉更多');
    assert.ok(val('炸毛') < 5, '被哄应让炸毛掉更多');
    assert.ok(val('安心') > 0, '被哄应让安心涨一点');

    // 心虚被补好 → 心虚↓、安心↑
    mood.setValue('local', '心虚', 5, { now: t });
    mood.setValue('local', '安心', 0, { now: t });
    mood.record({ cue: '心虚被补好', event: '把做错的事补好了', reason: '松了口气', now: t });
    assert.ok(val('心虚') < 5);
    assert.ok(val('安心') > 0);

    // 被冷落 → 委屈↑、黏人↑
    mood.setValue('local', '委屈', 0, { now: t });
    mood.setValue('local', '黏人', 0, { now: t });
    mood.record({ cue: '被冷落', event: '说了半天没人理', reason: '有点失落', now: t });
    assert.ok(val('委屈') > 0);
    assert.ok(val('黏人') > 0);

    // 做错事 → 心虚↑、慌↑、得意↓
    mood.setValue('local', '心虚', 0, { now: t });
    mood.setValue('local', '慌', 0, { now: t });
    mood.setValue('local', '得意', 4, { now: t });
    mood.record({ emotion: '心虚', cue: '做错事', event: '把表填错了', reason: '怕挨说', now: t });
    assert.ok(val('心虚') > 0);
    assert.ok(val('慌') > 0);
    assert.ok(val('得意') < 4);
  } finally {
    cleanup();
  }
});

test('mood: 放大/消耗——主项>7 别的增幅折半、困时正向减半负向照常、黏人高被回应翻倍/被忽略更快', () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const t = Date.now();
    const val = (id) => mood.getState('local', { now: t }).values[id];

    // 主项 >7：别的情绪增幅折半（好奇从 0 涨 4(基础)×0.5 = 2，而不是 4）
    mood.setValue('local', '开心', 8.5, { now: t });
    mood.setValue('local', '好奇', 0, { now: t });
    mood.record({ emotion: '好奇', intensity: 'big', event: '看到一个新鲜玩意', reason: '有点好奇', now: t });
    assert.ok(val('好奇') >= 1.9 && val('好奇') <= 2.1, `主项>7 时别的增幅应折半，实际 ${val('好奇')}`);

    // 困：正向减半（开心 0 → +1），负向照常（委屈 0 → +2）
    mood.setEnergy('local', '困', { now: t });
    mood.setValue('local', '开心', 0, { now: t });
    mood.setValue('local', '委屈', 0, { now: t });
    // 先把主项>7 的问题绕开：把开心/好奇都压到阈值下
    mood.setValue('local', '好奇', 1, { now: t });
    mood.record({ emotion: '开心', intensity: 'small', event: '一件小开心', reason: '…', now: t });
    assert.ok(val('开心') <= 1.1, `困时正向增幅应减半，实际 ${val('开心')}`);
    mood.record({ emotion: '委屈', intensity: 'small', event: '一件小委屈', reason: '…', now: t });
    assert.ok(val('委屈') >= 1.9 && val('委屈') <= 2.1, `困时负向应照常，实际 ${val('委屈')}`);

    // 黏人高：被回应 → 开心涨幅翻倍（2×2=4）；被忽略 → 委屈涨幅 ×1.5（2×1.5=3）
    mood.setEnergy('local', '一般', { now: t });
    mood.setValue('local', '开心', 0, { now: t });
    mood.setValue('local', '黏人', 6, { now: t });
    mood.record({ emotion: '开心', cue: '被回应', intensity: 'small', event: '老板回我了', reason: '被理了', now: t });
    assert.ok(val('开心') >= 3.9 && val('开心') <= 4.1, `被回应应翻倍，实际 ${val('开心')}`);
    mood.setValue('local', '委屈', 0, { now: t });
    mood.setValue('local', '黏人', 6, { now: t });
    mood.record({ emotion: '委屈', cue: '被忽略', intensity: 'small', event: '喊了几声没应', reason: '没人理', now: t });
    assert.ok(val('委屈') >= 2.9 && val('委屈') <= 3.1, `被忽略应涨更快，实际 ${val('委屈')}`);

    // 开心/安心回精力
    mood.setEnergy('local', '一般', { now: t });
    mood.setValue('local', '开心', 0, { now: t });
    mood.setValue('local', '黏人', 0, { now: t });
    mood.record({ emotion: '开心', intensity: 'small', event: '开心事', reason: '…', now: t });
    assert.equal(mood.getState('local', { now: t }).energy, '精神', '开心应回一档精力');
  } finally {
    cleanup();
  }
});

test('mood: 衰减——时间慢退约 −1/小时；睡一觉掉约三成并回精力；长时间无对话按睡眠算', () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    mood.setValue('local', '开心', 5, { now: DAY10 });
    mood.setValue('local', '委屈', 4, { now: DAY10 });
    const st2h = mood.getState('local', { now: DAY10 + 2 * HOUR });
    assert.equal(st2h.values['开心'], 3, '2 小时 −2');
    assert.equal(st2h.values['委屈'], 2, '2 小时 −2');

    // 长时间无对话（≥6h）→ ×0.7，精力回精神
    mood.setEnergy('local', '一般', { now: DAY10 });
    const stSleep = mood.getState('local', { now: DAY10 + 8 * HOUR });
    assert.equal(stSleep.values['开心'], 3.5, '4.999→ 还是 5；5×0.7=3.5（上面读是惰性，不落库，库里仍是 5/4）');
    assert.equal(stSleep.values['委屈'], 2.8);
    assert.equal(stSleep.energy, '精神');

    // 显式睡一觉：掉三成 + 同一天只记一次
    mood.setValue('local', '开心', 6, { now: DAY10 });
    const sl = mood.record({ action: 'sleep', event: '晚安', now: DAY10 + 1000 });
    assert.equal(sl.applied, true);
    const after = mood.getState('local', { now: DAY10 + 1000 });
    assert.equal(after.values['开心'], 4.2, '6×0.7=4.2');
    assert.equal(after.energy, '精神');
    const sl2 = mood.record({ action: 'sleep', now: DAY10 + 2000 });
    assert.equal(sl2.applied, false);
    assert.equal(sl2.reason, 'dedupe');

    // 纯函数：小时衰减 / 睡眠
    const hourly = decayValues({ 开心: 5 }, 0, HOUR, { decayPerHour: 1, sleepGapHours: 6 });
    assert.equal(hourly.kind, 'hour');
    assert.equal(hourly.values['开心'], 4);
    const slept = decayValues({ 开心: 5 }, 0, 8 * HOUR, { sleepDrop: 0.3 });
    assert.equal(slept.kind, 'sleep');
    assert.equal(slept.values['开心'], 3.5);
  } finally {
    cleanup();
  }
});

test('mood: 行为参数——开心扩字/加气泡/颜文字档；困缩字慢打；黏人高主动开口；关掉总开关回基准', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const t = Date.now();
    const base = mood.getMoodBehavior('local', { now: t });
    assert.equal(base.enabled, true);
    assert.equal(base.reply.maxChars, 90);
    assert.equal(base.reply.maxBubbles, 4);
    assert.equal(base.reply.msPerChar, 200);
    assert.equal(base.proactive, false);
    assert.equal(base.emoji, 1);

    mood.setValue('local', '开心', 6, { now: t });
    const happy = mood.getMoodBehavior('local', { now: t });
    assert.ok(happy.reply.maxChars > 90, '开心应放宽字数上限');
    assert.ok(happy.reply.maxBubbles > 4, '开心应允许多一个气泡');
    assert.equal(happy.emoji, 2, '开心应抬颜文字/语气词档');
    assert.equal(happy.proactive, false);

    mood.setEnergy('local', '困', { now: t });
    const tired = mood.getMoodBehavior('local', { now: t });
    assert.ok(tired.reply.maxChars < happy.reply.maxChars, '困应缩字数');
    assert.ok(tired.reply.msPerChar > 200, '困应放慢打字');
    assert.ok(tired.reply.minDelayMs > 900, '困应拉长停顿');

    mood.setEnergy('local', '一般', { now: t });
    mood.setValue('local', '开心', 0, { now: t });
    mood.setValue('local', '黏人', 6, { now: t });
    const clung = mood.getMoodBehavior('local', { now: t });
    assert.equal(clung.proactive, true, '黏人高应主动开口');
    assert.ok(clung.reply.firstDelayMs < 800, '黏人高应缩短首条停顿');

    // 阈值以下全当 0：黏人 2.9 不触发
    mood.setValue('local', '黏人', 2.9, { now: t });
    const below = mood.getMoodBehavior('local', { now: t });
    assert.equal(below.proactive, false);
    assert.equal(below.reply.maxBubbles, 4);

    // 总开关关掉：行为回基准、记录拒绝、行为文件 enabled=false
    app.updateSettings({ 'mood.enabled': false });
    const off = mood.getMoodBehavior('local', { now: t });
    assert.equal(off.enabled, false);
    assert.equal(off.reply.maxChars, 90);
    assert.equal(off.proactive, false);
    assert.equal(mood.record({ emotion: '开心', event: '关了以后的事', reason: '…', now: t }).applied, false);
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'mood', 'behavior.json'), 'utf8'));
    assert.equal(j.enabled, false);
  } finally {
    cleanup();
  }
});

test('mood: 记忆上色 + 检索按情绪一致性加权（高兴更容易想起高兴的事），召回只出记忆本身', () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const mem = app.get('memory');
    // 事件写进记忆库（topic 情绪事，meta.emotion 有极性）
    mood.setValue('local', '开心', 0);
    mood.record({ emotion: '开心', intensity: 'small', event: '老板夸我表格做得细', reason: '老板说这次真细致' });
    const items = mem.list('local', { topic: '情绪事', includeSuperseded: false, limit: 50 });
    assert.equal(items.length, 1);
    assert.match(items[0].text, /老板夸我表格做得细/);
    assert.ok(!/\d\.\d/.test(items[0].text), '记忆正文不写数值');
    const meta = JSON.parse(items[0].meta);
    assert.equal(meta.emotion.label, '开心');
    assert.equal(meta.emotion.polarity, 1);
    assert.equal(items[0].layer, 'mood');

    // 构造两条只差情绪的同类记忆（同 topic、同长度、同命中词）
    mem.remember({ ownerId: 'local', topic: '情绪事', text: '老板夸我表格做得细', source: 'test', emotion: { label: '开心', polarity: 1, intensity: 'small' } });
    mem.remember({ ownerId: 'local', topic: '情绪事', text: '老板说我表格做错了', source: 'test', emotion: { label: '委屈', polarity: -1, intensity: 'small' } });

    const T = Date.now();
    // 当前开心（≥阈值）→ 正向记忆排前
    mood.setValue('local', '开心', 6, { now: T });
    mood.setValue('local', '委屈', 0, { now: T });
    let rows = mem.search('local', '表格', { limit: 5 });
    assert.ok(rows.length >= 2);
    assert.match(rows[0].text, /夸我/, `开心时正向记忆应排前，实际：${rows.map((r) => r.text).join(' | ')}`);

    // 当前委屈（≥阈值）→ 负向记忆排前
    mood.setValue('local', '开心', 0, { now: T });
    mood.setValue('local', '委屈', 6, { now: T });
    rows = mem.search('local', '表格', { limit: 5 });
    assert.match(rows[0].text, /做错了/, `委屈时负向记忆应排前，实际：${rows.map((r) => r.text).join(' | ')}`);

    // 阈值以下：信号为空，不加权
    mood.setValue('local', '开心', 1, { now: T });
    mood.setValue('local', '委屈', 1, { now: T });
    assert.equal(mood.searchSignal('local', { now: T }), null);
    const f1 = mem.moodFactor(rows[0], 'local');
    assert.equal(f1, 1);
  } finally {
    cleanup();
  }
});

test('mood: 读回钩子只写事不带分；默认关；阈值以下不出现；不碰 core/人格核心', () => {
  const { app, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const recall = app.get('recall');
    const t = Date.now();
    mood.setValue('local', '好奇', 0, { now: t });
    mood.setValue('local', '开心', 0, { now: t });
    mood.record({ emotion: '好奇', intensity: 'small', event: '一件小新鲜事', reason: '有点意思', now: t }); // 好奇 2 < 3
    mood.record({ emotion: '开心', intensity: 'big', event: '老板夸我表格做得细', reason: '这次真细致', now: t });

    // 默认关
    assert.equal(mood.renderReadback('local', { now: t }), '');
    assert.doesNotMatch(recall.buildFirstTurnReadback('local', 'sid-1', { memoryOff: false }), /最近的事/);

    app.updateSettings({ 'mood.readback': true });
    const text = mood.renderReadback('local', { now: t });
    assert.match(text, /老板夸我表格做得细/);
    assert.match(text, /开心/);
    assert.doesNotMatch(text, /一件小新鲜事/, '低于阈值的事件不进读回');
    assert.doesNotMatch(text, /\d+\.\d/, '读回不带分值');

    // 走一遍读回装配：只在动态上下文的读回里出现「## 最近的事」
    const rb = recall.buildFirstTurnReadback('local', 'sid-1', { memoryOff: false });
    assert.match(rb, /## 最近的事/);
    const block = rb.split('## 最近的事')[1] || '';
    assert.match(block, /老板夸我表格做得细/);
    assert.doesNotMatch(block, /\d+\.\d/, '「最近的事」块里没有分值');

    // 不进人格核心 / core.md
    const persona = app.get('persona');
    const card = persona?.resolve(null);
    if (card) assert.ok(!/老板夸我表格做得细/.test(card.body));
    assert.equal(app.get('memory').getCore('local').includes('老板夸我表格做得细'), false, '情绪事件不写 core.md');
  } finally {
    cleanup();
  }
});

test('mood: 模型工具 guizhou_mood 只写事、返回值里没有任何数字/分值', async () => {
  const { app, cleanup } = makeApp();
  try {
    const defs = createToolDefinitions({ ownerConfig: app.ownerConfig(), appConfig: app.config, getService: (n) => app.get(n) });
    const def = defs.find((d) => d.name === 'guizhou_mood');
    assert.ok(def, '应有 guizhou_mood 工具');
    const exec = { agent: { session: { id: 'session-mood-1', header: {} } } };
    const out = await def.execute({ event: '老板夸我细心', emotion: '开心', intensity: 'big', reason: '老板说这次真细' }, exec);
    assert.equal(typeof out.result, 'string');
    assert.doesNotMatch(out.result, /\d/, '工具返回值里不应出现任何数字/分值');
    const st = app.get('mood').getState('local');
    assert.ok(st.values['开心'] >= 3, '事件应已换算成分值');

    const dup = await def.execute({ event: '老板夸我细心', emotion: '开心', intensity: 'big', reason: '老板说这次真细' }, exec);
    assert.match(dup.result, /已经记过/);
    assert.doesNotMatch(dup.result, /\d/);

    // 睡一觉 / 报精力档
    const slept = await def.execute({ action: 'sleep', event: '晚安' }, exec);
    assert.match(slept.result, /记下了/);
    assert.doesNotMatch(slept.result, /\d/);
    const energy = await def.execute({ action: 'energy', energy: '困', event: '熬到很晚' }, exec);
    assert.match(energy.result, /记下了/);
    assert.doesNotMatch(energy.result, /\d/);
    assert.equal(app.get('mood').getState('local').energy, '困');
  } finally {
    cleanup();
  }
});

test('mood: HTTP API（状态/手记/手调/总开关）与面板入口（独立页 + DSH 客户端）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const call = (method, pathname, body) => handleApi({ app, method, url: new URL('http://x' + pathname), body: body || {} });
    const initial = await call('GET', '/api/mood?ownerId=local');
    assert.equal(initial.enabled, true);
    assert.equal(initial.catalog.length, 15);
    assert.equal(Object.keys(initial.state.values).length, 15);

    const ev = await call('POST', '/api/mood/event', { ownerId: 'local', action: 'event', emotion: '得意', intensity: 'big', cue: '被夸', event: '老板夸我表格做得好', reason: '被肯定了' });
    assert.equal(ev.applied, true);
    assert.ok(ev.state.values['得意'] > 3);

    const set = await call('POST', '/api/mood/set', { ownerId: 'local', emotion: '得意', value: 7 });
    assert.equal(set.applied, true);
    assert.equal(set.state.values['得意'], 7);

    const energy = await call('POST', '/api/mood/set', { ownerId: 'local', energy: '困' });
    assert.equal(energy.state.energy, '困');

    const sw = await call('POST', '/api/mood/switch', { ownerId: 'local', enabled: false });
    assert.equal(sw.enabled, false);
    assert.equal(app.config.mood.enabled, false);
    const after = await call('GET', '/api/mood?ownerId=local');
    assert.equal(after.enabled, false);
    assert.equal(after.behavior.enabled, false);
    // 关着也能看数值（面板只展示，不喂给模型）
    assert.equal(after.state.values['得意'], 7);

    const behavior = await call('GET', '/api/mood/behavior?ownerId=local');
    assert.equal(behavior.behavior.enabled, false);

    // 面板入口存在（独立页 + DSH 客户端）
    const html = ['settings.html', 'settings.js', 'settings.css']
      .map((f) => fs.readFileSync(path.resolve('src/ui', f), 'utf8'))
      .join('\n');
    assert.match(html, /data-tab="mood"/);
    assert.match(html, /id="tab-mood"/);
    assert.match(html, /\/api\/mood\/event/);
    const client = fs.readFileSync(path.resolve('client.js'), 'utf8');
    assert.match(client, /\['mood', '情绪'\]/);
    assert.match(client, /\/api\/mood\?ownerId=/);
  } finally {
    cleanup();
  }
});

test('mood: 跨会话/重启后状态还在（同一 dataDir 新 App 读回）；衰减按时间算', () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    const t = Date.now();
    mood.record({ emotion: '安心', intensity: 'big', event: '老板说别担心', reason: '被安抚了', now: t });
    const before = mood.getState('local', { now: t }).values['安心'];
    assert.ok(before >= 3);
    app.dispose();
    const app2 = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false }, recall: { readbackToday: false, readbackDiary: false, readbackHotTopics: false, timeLine: false } } });
    try {
      app2.init();
      const mood2 = app2.get('mood');
      const st = mood2.getState('local', { now: t });
      assert.ok(Math.abs(st.values['安心'] - before) < 0.2, '重启后状态应还在（同一 dataDir）');
      const later = mood2.getState('local', { now: t + 3 * HOUR });
      assert.ok(later.values['安心'] <= st.values['安心'] + 0.05, '过 3 小时应衰减（夜间则掉三成）');
      assert.ok(mood2.events('local', 10).length >= 1);
      assert.ok(mood2.history('local', 50).length >= 1);
    } finally {
      app2.dispose();
    }
  } finally {
    cleanup();
  }
});
