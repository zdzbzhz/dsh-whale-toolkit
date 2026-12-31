import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeakRuler } from '../src/services/ruler.js';
import { PersonService, replaceName, replacePronoun, mergeNamesConfig } from '../src/services/person.js';
import { makeApp, makeSession, addTurn } from './_helper.mjs';

test('说话尺：常见词稀有度低、稀有词高；半个词识别与「单独用过」翻回', () => {
  const ruler = new SpeakRuler({ sampleMin: 5, fragmentMin: 2, wholeMin: 2, queryGate: 1.0 });
  for (let i = 0; i < 5; i++) ruler.record('s1', '在吗');
  ruler.record('s1', '我的护照放哪儿了');
  assert.equal(ruler.state('s1').n, 6);
  const common = ruler.speakRarity('s1', '在吗');
  const rare = ruler.speakRarity('s1', '护照');
  assert.ok(common < rare, `common=${common} rare=${rare}`);
  assert.ok(rare > 0.5);

  for (let i = 0; i < 3; i++) ruler.record('s1', '今天去公园玩');
  assert.equal(ruler.shouldDrop('s1', '天去'), true, '天去 是夹在长词里的碎片');
  // 单独当一整段说过 2 次 → 撤销「半个词」判定
  ruler.record('s1', '天去');
  ruler.record('s1', '天去');
  assert.equal(ruler.shouldDrop('s1', '天去'), false);
});

test('说话尺：问句信息门槛（在吗 不过闸；带稀有词过闸）；样本不足不设门槛', () => {
  const young = new SpeakRuler({ sampleMin: 20 });
  assert.equal(young.allowQuery('s1', ['在吗'], () => 1), true);
  const ruler = new SpeakRuler({ sampleMin: 5, queryGate: 1.0 });
  for (let i = 0; i < 5; i++) ruler.record('s1', '在吗');
  assert.equal(ruler.allowQuery('s1', ['在吗'], () => 3), false);
  assert.equal(ruler.allowQuery('s1', ['护照'], () => 3), true);
});

test('检索 + 说话尺：rarity 影响得分；被丢的半个词不参与', () => {
  const { app, cleanup } = makeApp({ retrieval: { minCoverage: 1, maxTerms: 8, minDf: 1 } });
  try {
    const session = app.get('session');
    const retrieval = app.get('retrieval');
    const s = makeSession('session-ruler');
    addTurn(session, s, 1, 1, '今天去公园玩，公园里有桂花。', '好的，公园很香。');
    const base = retrieval.search('local', '公园 桂花', { limit: 5 });
    assert.ok(base.length >= 1);
    const fakeRuler = { shouldDrop: () => false, speakRarity: () => 0.1 };
    const low = retrieval.search('local', '公园 桂花', { limit: 5, ruler: fakeRuler, sessionId: 'x' });
    assert.ok(low.length >= 1);
    assert.ok(low[0].score < base[0].score * 0.5, 'rarity 应显著压低得分');

    const dropping = { shouldDrop: (_sid, term) => term === '桂花', speakRarity: () => 1 };
    const dropHits = retrieval.search('local', '公园 桂花', { limit: 5, ruler: dropping, sessionId: 'x' });
    assert.ok(dropHits.length >= 1);
  } finally {
    cleanup();
  }
});

test('人称：写记忆时名字→代词，但「名字本身」的句子不换', () => {
  assert.equal(replaceName('小助手喜欢安静', '小助手', '我'), '我喜欢安静');
  assert.equal(replaceName('我是小助手', '小助手', '我'), '我是小助手');
  assert.equal(replaceName('我的名字叫小助手', '小助手', '我'), '我的名字叫小助手');
  assert.equal(replaceName('她会叫我“小助手”', '小助手', '我'), '她会叫我“小助手”');
  assert.equal(replacePronoun('ta口渴了', 'ta', '她'), '她口渴了');
  assert.equal(replacePronoun('她不渴', '她', 'ta'), 'ta不渴');

  const person = new PersonService({ config: { selfName: '小助手', ownerName: '阿明', selfPronoun: '我', userPronoun: 'ta', sessions: { s2: { selfPronoun: '本小姐' } } } });
  assert.equal(person.normalizeForMemory('小助手今天跟阿明去公园', 's1'), '我今天跟你去公园');
  assert.equal(person.normalizeForMemory('我的名字叫小助手', 's1'), '我的名字叫小助手');
  assert.equal(person.localize('ta 说 ta 喜欢我', 's1'), 'ta 说 ta 喜欢我');
  assert.equal(person.forSession('s2').selfPronoun, '本小姐');
  const her = new PersonService({ config: { userPronoun: '她' } });
  assert.equal(her.localize('ta喜欢我', 's1'), '她喜欢我');
  const merged = mergeNamesConfig({ userPronoun: 'ta' }, { userPronoun: '她', sessionId: 's9', session: { selfPronoun: '我' } });
  assert.equal(merged.userPronoun, '她');
  assert.equal(merged.sessions.s9.selfPronoun, '我');
});

test('人称接入记忆：写入时替换；换称呼后台批量改旧记忆（recodePronouns）', () => {
  const { app, cleanup } = makeApp({ persona: { names: { selfName: '小助手', ownerName: '阿明', selfPronoun: '我', userPronoun: 'ta' } } });
  try {
    const memory = app.get('memory');
    const a = memory.remember({ ownerId: 'local', topic: '偏好', text: '小助手喜欢安静，ta 知道', sessionId: 's1' });
    assert.equal(memory.get(a.id).text, '我喜欢安静，ta 知道');
    const b = memory.remember({ ownerId: 'local', topic: '偏好', text: 'ta 喜欢乌龙茶', sessionId: 's1' });
    assert.equal(memory.get(b.id).text, 'ta 喜欢乌龙茶');
    const rec = memory.recodePronouns({ from: 'ta', to: '她' });
    assert.ok(rec.changed >= 2);
    assert.match(memory.get(b.id).text, /^她/);
    assert.match(memory.get(a.id).text, /她/);
  } finally {
    cleanup();
  }
});
