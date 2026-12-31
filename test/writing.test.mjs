import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWritingTools } from '../src/tools/groups/writing.js';
import { createToolDefinitions } from '../src/tools/definitions.js';
import { analyzeStyle, buildOutlineTemplate, createWritingService, critiqueText, parseChineseNumber, resolveRewriteCategory, splitSentences } from '../src/services/writing.js';

const WRITING_TOOLS = [
  'whale_write_style_learn',
  'whale_write_style_show',
  'whale_write_outline',
  'whale_write_bible',
  'whale_write_check',
  'whale_write_polish',
  'whale_write_critique',
  'whale_write_rewrite_hint',
  'whale_write_progress',
];

const BAD_TEXT = [
  '她站在码头边望着远处黑沉沉的水面心里忽然觉得这一夜恐怕不会再有天亮的时候了然后她转身走进了雨里。',
  '他走了进来。他看了看四周。他摇了摇头。',
  '不要过来！！快走！！',
  '他不由自主地笑了笑，嘴角微微上扬，眼中闪过一丝得意。',
  '信被他撕碎了，门也被踢开了。',
  '她突然停下，忽然又回头，猛地一推。',
  '他慢慢的的走了进来。',
  '码头很安静。码头很冷。码头没有人。',
  '我看着他。我听见她的声音。我走过去，他没有回头。我停下，她却走了。我觉得她不会再回来，我也知道等不到，她却觉得不必等，她也知道结局。',
  '她非常十分特别极其难过，缓缓轻轻默默地走了，非常非常难过。',
  '天亮了，街上的人多了起来，卖早点的摊子冒着热气，孩子背着书包跑过路口，老人提着菜篮慢慢走，远处传来车铃声。'.repeat(4),
  '这是一句写得特别长用来测试连续长句节奏的句子它一直拖下去没有停下来直到最后才结束。'.repeat(4),
  '“说好的日子，人家来取，我就在。”',
  '这不是命运的安排，而是答案。真正的温柔，是守候。',
].join('\n');

const LONG_A = '她站在码头边望着远处黑沉沉的水面想着那封一直没有寄出去的信心里觉得这一夜恐怕不会再有天亮的时候了她转身走进雨里。';
const LONG_B = '他站在桥边望着远处灰蒙蒙的河面想着那封始终没有寄出去的信心里觉得这一切恐怕不会再有结束的时候了他转身走进雾里。';

const SAMPLE = [
  '雨下了一整夜。沈青站在码头边，望着黑沉沉的水面，心里想着那封还没寄出去的信。',
  '“你还要等多久？”阿禾问。“等到天亮。”沈青说，“天亮之前，他一定会来。”',
  '阿禾没有再说话。她把伞往沈青那边挪了挪，自己半边肩膀都湿了。远处的汽笛响了一声，又一声，像是从很深的夜里传过来。她把信折好，放进大衣口袋。',
].join('\n');

function fakeDefineTool(name, description, properties, required, run) {
  return {
    name,
    description,
    parameters: { type: 'object', properties: properties ?? {}, required: required ?? [], additionalProperties: false },
    async execute(args) {
      const result = await run(args && typeof args === 'object' ? args : {}, {});
      return { result: typeof result === 'string' ? result : JSON.stringify(result) };
    },
  };
}

function makeTools(dataDir) {
  const list = buildWritingTools({ defineTool: fakeDefineTool, appConfig: { dataDir } });
  const tools = Object.fromEntries(list.map((t) => [t.name, t]));
  return { list, tools };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'whale-writing-'));
}

async function run(tools, name, args = {}) {
  const out = await tools[name].execute(args, {});
  return JSON.parse(out.result);
}

async function learn(tools, project = 'demo') {
  const res = await run(tools, 'whale_write_style_learn', { project, text: SAMPLE });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

test('writing: 注册 9 个 whale_write_* 工具，schema 形状合规，接进 definitions.js（总数 40）', () => {
  const dir = tempDir();
  try {
    const { list, tools } = makeTools(dir);
    assert.deepEqual(list.map((t) => t.name), WRITING_TOOLS);
    for (const name of WRITING_TOOLS) {
      const t = tools[name];
      assert.ok(t.description && t.description.length > 10, name);
      assert.equal(t.parameters.type, 'object');
      assert.equal(t.parameters.additionalProperties, false);
      assert.ok(Array.isArray(t.parameters.required));
    }
    assert.deepEqual(tools.whale_write_style_learn.parameters.required, ['project']);
    assert.deepEqual(tools.whale_write_outline.parameters.required, ['project']);
    assert.deepEqual(tools.whale_write_bible.parameters.required, ['project', 'action']);
    assert.deepEqual(tools.whale_write_check.parameters.required, ['project']);
    assert.deepEqual(tools.whale_write_polish.parameters.required, ['project']);
    assert.deepEqual(tools.whale_write_critique.parameters.required, ['project']);
    assert.deepEqual(tools.whale_write_rewrite_hint.parameters.required, []);
    assert.deepEqual(tools.whale_write_progress.parameters.required, ['project']);

    const defs = createToolDefinitions({ ownerConfig: {}, appConfig: { dataDir: dir }, getService: () => null });
    assert.equal(defs.length, 40);
    const names = defs.map((d) => d.name);
    for (const name of WRITING_TOOLS) assert.ok(names.includes(name), name);
    assert.ok(names.includes('guizhou_memory_search'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: 参数校验（缺 project / 缺正文 / 非法字数 / 非法 section）', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const noProject = await run(tools, 'whale_write_style_learn', { text: SAMPLE });
    assert.equal(noProject.code, 'E_INVALID_ARG');
    const noText = await run(tools, 'whale_write_style_learn', { project: 'demo' });
    assert.equal(noText.code, 'E_INVALID_ARG');
    const badType = await run(tools, 'whale_write_style_learn', { project: 'demo', text: 123 });
    assert.equal(badType.code, 'E_INVALID_ARG');
    const badWordCount = await run(tools, 'whale_write_outline', { project: 'demo', wordCount: 50 });
    assert.equal(badWordCount.code, 'E_INVALID_ARG');
    const badSection = await run(tools, 'whale_write_bible', { project: 'demo', action: 'add', section: 'nope', name: 'x' });
    assert.equal(badSection.code, 'E_INVALID_ARG');
    const badNames = await run(tools, 'whale_write_check', { project: 'demo', text: SAMPLE, names: ['a', 3] });
    assert.equal(badNames.code, 'E_INVALID_ARG');
    const badLimit = await run(tools, 'whale_write_polish', { project: 'demo', text: SAMPLE, limit: 0 });
    assert.equal(badLimit.code, 'E_INVALID_ARG');
    assert.equal(fs.existsSync(path.join(dir, 'writing')), false, '参数校验失败不落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: style_learn 生成文风档案（句长/高频词/标点/对白/人称/段落）并落盘', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const res = await learn(tools, 'demo');
    assert.equal(res.path, path.join(dir, 'writing', 'demo', 'style.json'));
    assert.ok(fs.existsSync(res.path));
    const profile = JSON.parse(fs.readFileSync(res.path, 'utf8'));
    assert.equal(profile.version, 1);
    assert.equal(profile.project, 'demo');
    assert.ok(profile.sentence.count >= 7);
    assert.ok(profile.sentence.mean > 0);
    assert.ok(profile.sentence.p90 >= profile.sentence.mean);
    assert.ok(profile.sentence.distribution && typeof profile.sentence.distribution.lt10 === 'number');
    assert.ok(profile.words.top.some((w) => w.word === '沈青'), '高频词应有 沈青');
    assert.ok(profile.punctuation.counts['。'] >= 5);
    assert.ok(profile.punctuation.commaPerSentence > 0);
    assert.ok(profile.dialogue.ratio > 0.05, `对白占比应大于 0，实际 ${profile.dialogue.ratio}`);
    assert.equal(profile.person.dominant, 'third');
    assert.equal(profile.person.dominantLabel, '第三人称');
    assert.equal(profile.paragraph.count, 3);
    assert.ok(profile.paragraph.mean > 0);
    assert.ok(Array.isArray(res.summary) && res.summary.length >= 5);

    const shown = await run(tools, 'whale_write_style_show', { project: 'demo' });
    assert.equal(shown.ok, true);
    assert.equal(shown.profile.sentence.count, profile.sentence.count);

    const missing = await run(tools, 'whale_write_style_show', { project: 'nope' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'E_NOT_FOUND');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: style_learn 支持从文件路径读样文；空/无标点文本报错', async () => {
  const dir = tempDir();
  try {
    const sampleFile = path.join(dir, 'sample.txt');
    fs.writeFileSync(sampleFile, SAMPLE, 'utf8');
    const { tools } = makeTools(dir);
    const res = await run(tools, 'whale_write_style_learn', { project: 'from-file', path: sampleFile });
    assert.equal(res.ok, true);
    assert.equal(res.profile.source.kind, 'file');
    assert.equal(res.profile.source.chars > 0, true);

    const missing = await run(tools, 'whale_write_style_learn', { project: 'x', path: path.join(dir, 'nope.txt') });
    assert.equal(missing.code, 'E_NOT_FOUND');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: 大纲模板按题材/字数算章节，只给占位不写正文', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const res = await run(tools, 'whale_write_outline', { project: '大纲测试', genre: '悬疑', wordCount: 12000, chapterWords: 3000 });
    assert.equal(res.ok, true);
    assert.equal(res.genre, '悬疑');
    assert.equal(res.chapterCount, 4);
    assert.equal(res.path, path.join(dir, 'writing', '大纲测试', 'outline.md'));
    const md = fs.readFileSync(res.path, 'utf8');
    assert.match(md, /## 章节大纲/);
    assert.match(md, /### 第 1 章 · 【章名待定】/);
    assert.match(md, /### 第 4 章 · 【章名待定】/);
    assert.doesNotMatch(md, /### 第 5 章/);
    assert.match(md, /本章目标/);
    assert.match(md, /第一幕/);
    assert.doesNotMatch(md, /雨下了一整夜/, '大纲不应带样文正文');

    const generic = await run(tools, 'whale_write_outline', { project: '通用测试', genre: '不存在的题材', wordCount: 1000, chapterWords: 1000 });
    assert.equal(generic.genre, '通用');
    assert.equal(generic.chapterCount, 1);
    assert.equal(buildOutlineTemplate({ project: 'p', wordCount: 9999999 }).chapterCount, 200, '章节数上限 200');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: bible 增删改查（角色/地点/时间线/关系）落 bible.md，重名/缺失有稳定错误码', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const add = (payload) => run(tools, 'whale_write_bible', { project: '书', action: 'add', ...payload });

    let res = await add({ section: '角色', name: '沈青', fields: { 别名: '阿青', 身份: '记者' } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(Array.isArray(res.model.sections.characters));
    res = await add({ section: 'characters', name: '阿禾', fields: { 身份: '船工' } });
    assert.equal(res.ok, true);
    res = await add({ section: 'locations', name: '码头', content: '老城边的货运码头' });
    assert.equal(res.ok, true);
    res = await add({ section: 'timeline', name: 't1', fields: { 时间: '第1天 黄昏', 关键词: '抵达码头', 事件: '抵达码头' } });
    assert.equal(res.ok, true);
    res = await add({ section: 'timeline', name: 't2', fields: { 时间: '第2天 清晨', 关键词: '发现密信', 事件: '发现密信' } });
    assert.equal(res.ok, true);
    res = await add({ section: 'relations', name: '沈青→阿禾', fields: { 类型: '搭档' } });
    assert.equal(res.ok, true);
    res = await add({ section: 'clues', name: '密信', fields: { 关键词: '密信', 状态: '埋设', 埋设章: 1, 回收章: 2 } });
    assert.equal(res.ok, true);

    const file = path.join(dir, 'writing', '书', 'bible.md');
    assert.ok(fs.existsSync(file));
    const md = fs.readFileSync(file, 'utf8');
    assert.match(md, /## 角色/);
    assert.match(md, /### 沈青/);
    assert.match(md, /- 别名：阿青/);
    assert.match(md, /## 时间线/);
    assert.match(md, /## 关系/);

    const dup = await add({ section: '角色', name: '沈青', fields: { 身份: 'x' } });
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'E_EXISTS');

    const set = await run(tools, 'whale_write_bible', { project: '书', action: 'set', section: '角色', name: '沈青', fields: { 职业: '记者' } });
    assert.equal(set.ok, true);
    const shen = set.model.sections.characters.find((e) => e.name === '沈青');
    assert.equal(shen.fields.身份, '记者', 'set 合并旧字段');
    assert.equal(shen.fields.职业, '记者');

    const show = await run(tools, 'whale_write_bible', { project: '书', action: 'show' });
    assert.equal(show.ok, true);
    assert.equal(show.exists, true);
    assert.equal(show.markdown, fs.readFileSync(file, 'utf8'));
    assert.equal(show.counts.characters, 2);
    assert.equal(show.counts.clues, 1);

    const removed = await run(tools, 'whale_write_bible', { project: '书', action: 'remove', section: 'locations', name: '码头' });
    assert.equal(removed.ok, true);
    assert.equal(removed.counts.locations, 0);
    const removeAgain = await run(tools, 'whale_write_bible', { project: '书', action: 'remove', section: 'locations', name: '码头' });
    assert.equal(removeAgain.code, 'E_NOT_FOUND');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: check 抓名字/时间线/线索冲突，写 check.log 并返回 modelRequests', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const base = { project: '查', action: 'add' };
    await run(tools, 'whale_write_bible', { ...base, section: '角色', name: '沈青', fields: { 别名: '阿青' } });
    await run(tools, 'whale_write_bible', { ...base, section: '角色', name: '阿禾' });
    await run(tools, 'whale_write_bible', { ...base, section: 'timeline', name: 't1', fields: { 时间: '第1天 黄昏', 关键词: '抵达码头', 事件: '抵达码头' } });
    await run(tools, 'whale_write_bible', { ...base, section: 'timeline', name: 't2', fields: { 时间: '第2天 清晨', 关键词: '发现密信', 事件: '发现密信' } });
    await run(tools, 'whale_write_bible', { ...base, section: 'clues', name: '密信', fields: { 关键词: '密信', 状态: '已回收', 埋设章: 3, 回收章: 2 } });

    const text = '沈青来到码头，阿青没有出现。她先发现密信，才抵达码头。路人甲在远处看着。';
    const res = await run(tools, 'whale_write_check', { project: '查', text, names: ['路人甲', '未登记的名字'] });
    assert.equal(res.ok, true);
    assert.ok(Array.isArray(res.issues) && res.issues.length >= 4, JSON.stringify(res.issues));

    const rules = res.issues.map((i) => i.rule);
    assert.ok(rules.includes('timeline'), '时间线顺序问题');
    const timelineIssue = res.issues.find((i) => i.rule === 'timeline' && /发现密信/.test(i.message));
    assert.ok(timelineIssue && timelineIssue.severity === 'warn', JSON.stringify(res.issues));

    const clueIssue = res.issues.find((i) => i.rule === 'clue' && /回收章/.test(i.message));
    assert.ok(clueIssue && clueIssue.severity === 'error', '回收章早于埋设章');
    assert.ok(res.issues.some((i) => i.rule === 'clue' && /已回收/.test(i.message)), '已回收但只出现 1 次');

    assert.ok(res.issues.some((i) => i.rule === 'name' && /未登记的名字/.test(i.message) && i.severity === 'warn'));
    assert.ok(res.issues.some((i) => i.rule === 'name' && /阿禾/.test(i.message) && /没出现/.test(i.message) && i.severity === 'info'));

    const logFile = path.join(dir, 'writing', '查', 'check.log');
    assert.equal(res.path, logFile);
    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /check · project=查/);
    assert.match(log, /\[warn\]\[timeline\]/);
    assert.match(log, /\[error\]\[clue\]/);

    assert.equal(res.modelRequests.length, 1);
    assert.equal(res.modelRequests[0].kind, 'continuity_review');

    // 再查一次 → 追加，不覆盖
    await run(tools, 'whale_write_check', { project: '查', text });
    const log2 = fs.readFileSync(logFile, 'utf8');
    assert.equal((log2.match(/check · project=查/g) || []).length, 2);

    // 没有 bible 也能查（只按 names）
    const noBible = await run(tools, 'whale_write_check', { project: '空白', text: '只有一句。', names: ['甲乙'] });
    assert.equal(noBible.ok, true);
    assert.ok(noBible.issues.some((i) => /没登记/.test(i.message)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: polish 按文风档案给引原句 + 理由的清单，不直接改写', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    await learn(tools, '润');
    const text = [
      '她站在码头边望着远处黑沉沉的水面想着那封一直没有寄出去的信心里忽然觉得这一夜恐怕不会再有天亮的时候了然后她转身走进了雨里。',
      '他慢慢的的走了进来。',
      '不要过来！快走！救命！',
    ].join('\n');
    const res = await run(tools, 'whale_write_polish', { project: '润', text });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(res.items.length > 0);
    const long = res.items.find((i) => i.rule === 'long_sentence');
    assert.ok(long, JSON.stringify(res.items));
    assert.match(long.quote, /码头/);
    assert.match(long.reason, /句长/);
    const repeat = res.items.find((i) => i.rule === 'repeat_char');
    assert.ok(repeat && /的的/.test(repeat.quote), JSON.stringify(res.items));
    for (const item of res.items) {
      assert.ok(item.quote && item.reason);
      assert.equal(item.rewritten, undefined, '工具不改写原文');
    }
    assert.equal(res.modelRequests.length, 1);
    assert.equal(res.modelRequests[0].kind, 'polish_rewrite');
    assert.ok(res.modelRequests[0].input.items.length > 0);
    assert.match(res.note, /不直接改写/);

    const missing = await run(tools, 'whale_write_polish', { project: '没学过', text });
    assert.equal(missing.ok, true, '没有 style.json 也能润色（退化成通用规则）');
    assert.equal(missing.style.used, false);
    assert.equal(missing.path, null);
    const genericLong = missing.items.find((i) => i.rule === 'long_sentence');
    assert.ok(genericLong && /通用规则/.test(genericLong.reason), JSON.stringify(missing.items));
    assert.ok(missing.items.some((i) => i.rule === 'repeat_char'), '通用规则仍能抓重复字');

    // 学习后再润色同一份样文：不应把原样文大量标成问题
    await learn(tools, '润原样');
    const same = await run(tools, 'whale_write_polish', { project: '润原样', text: SAMPLE });
    assert.equal(same.ok, true);
    assert.equal(same.style.used, true);
    assert.equal(same.items.some((i) => i.rule === 'long_sentence'), false, '样文自身不应被标长句');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: critique 机械层 15 维全部能命中，写 round-1.md + ledger.json，语义层标【待评】', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const res = await run(tools, 'whale_write_critique', { project: '体检', text: BAD_TEXT });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.round, 1);
    assert.equal(res.path, path.join(dir, 'writing', '体检', 'critiques', 'round-1.md'));
    assert.ok(fs.existsSync(res.path));
    const md = fs.readFileSync(res.path, 'utf8');
    assert.match(md, /写作体检 · 体检 · 第 1 轮/);
    assert.match(md, /【待评】/);
    assert.match(md, /人物动机/);
    assert.match(md, /逻辑硬伤/);
    assert.match(md, /Top \d+ 优先改/);
    for (const key of ['long_sentence', 'sentence_rhythm', 'repeat_word', 'repeat_char', 'cliche', 'modifier_density', 'dialogue_ratio', 'long_paragraph', 'same_subject_run', 'synonym_repeat', 'passive', 'exclamation_run', 'pov_mixed', 'environment', 'ai_flavor']) {
      assert.ok(res.counts.byCategory[key] > 0, `应命中 ${key}`);
    }
    const longDim = res.dimensions.find((d) => d.key === 'long_sentence');
    assert.ok(longDim.findings[0].quote && longDim.findings[0].position.sentence >= 1 && longDim.findings[0].position.char >= 1);
    assert.ok(longDim.findings[0].message && longDim.findings[0].advice);
    assert.equal(res.dimensions.length, 15);
    assert.equal(res.pending.length, 4);
    assert.ok(res.pending.every((p) => p.status === '【待评】' && p.owner === '主会话'));
    assert.ok(res.top.length > 0 && res.top.length <= 5);
    assert.equal(res.modelRequests[0].kind, 'critique_semantic');
    assert.equal(res.modelRequests[0].input.round, 1);
    const ledger = JSON.parse(fs.readFileSync(res.ledgerPath, 'utf8'));
    assert.equal(ledger.rounds.length, 1);
    assert.ok(ledger.rounds[0].counts.total > 0);
    assert.ok(ledger.rounds[0].top.length > 0);

    // 第二轮：改干净后，上一轮 Top 全部标为已改写
    const res2 = await run(tools, 'whale_write_critique', { project: '体检', text: '她笑了笑。她走进雨里。', top: 3, label: '改后' });
    assert.equal(res2.ok, true, JSON.stringify(res2));
    assert.equal(res2.round, 2);
    assert.ok(res2.top.length <= 3);
    assert.ok(res2.resolvedFromPrevious.length > 0);
    assert.ok(res2.resolvedFromPrevious.every((r) => /已改写/.test(r.status)), JSON.stringify(res2.resolvedFromPrevious));
    assert.ok(fs.existsSync(res2.path));
    assert.equal(JSON.parse(fs.readFileSync(res2.ledgerPath, 'utf8')).rounds.length, 2);

    const badTop = await run(tools, 'whale_write_critique', { project: '体检', text: BAD_TEXT, top: 0 });
    assert.equal(badTop.code, 'E_INVALID_ARG');
    const noText = await run(tools, 'whale_write_critique', { project: '体检' });
    assert.equal(noText.code, 'E_INVALID_ARG');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: rewrite_hint 列类别 / 取改法清单 / 带原句生成 rewrite_suggestion，不落盘', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const list = await run(tools, 'whale_write_rewrite_hint', {});
    assert.equal(list.ok, true);
    const keys = list.categories.map((c) => c.key);
    for (const key of ['long_sentence', 'cliche', 'pov_mixed', 'dialogue_ratio', 'same_subject_run', 'exclamation_run']) assert.ok(keys.includes(key), key);

    const hint = await run(tools, 'whale_write_rewrite_hint', { category: '长句' });
    assert.equal(hint.ok, true, JSON.stringify(hint));
    assert.equal(hint.category, 'long_sentence');
    assert.ok(hint.moves.length >= 3);
    assert.ok(hint.moves.every((m) => m.name && m.how && m.example && m.caution));
    assert.ok(hint.checklist.length >= 2);

    const withQuote = await run(tools, 'whale_write_rewrite_hint', { category: 'cliche', quote: '他不由自主地笑了笑。' });
    assert.equal(withQuote.ok, true);
    assert.equal(withQuote.modelRequests.length, 1);
    assert.equal(withQuote.modelRequests[0].kind, 'rewrite_suggestion');
    assert.equal(withQuote.modelRequests[0].input.category, 'cliche');
    assert.match(withQuote.modelRequests[0].expected.suggestions[0].text, /改写/);
    assert.ok(withQuote.modelRequests[0].expected.note.includes('2–3'));

    const noQuote = await run(tools, 'whale_write_rewrite_hint', { category: 'pov_mixed' });
    assert.equal(noQuote.modelRequests.length, 0);
    assert.ok(noQuote.tip);

    const bad = await run(tools, 'whale_write_rewrite_hint', { category: '不存在的类别' });
    assert.equal(bad.code, 'E_INVALID_ARG');
    const badType = await run(tools, 'whale_write_rewrite_hint', { category: 3 });
    assert.equal(badType.code, 'E_INVALID_ARG');
    assert.equal(fs.existsSync(path.join(dir, 'writing')), false, 'rewrite_hint 不落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: progress 对比多轮体检——首现轮/复发/上一轮 Top 是否已修/进步曲线', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    // 第 1 轮：长句 + 套话
    await run(tools, 'whale_write_critique', { project: '进步', text: `${LONG_A}\n他不由自主地笑了笑。` });
    // 第 2 轮：套话改掉，长句还在 → 上一轮 Top 一条已改写、一条仍存在
    await run(tools, 'whale_write_critique', { project: '进步', text: LONG_A });
    // 第 3 轮：长句换了一句新的，套话又出现 → 套话复发；上一轮的长句原句已改写
    await run(tools, 'whale_write_critique', { project: '进步', text: `${LONG_B}\n他不由自主地笑了笑。` });

    const res = await run(tools, 'whale_write_progress', { project: '进步' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.roundCount, 3);
    assert.equal(res.curve.length, 3);
    assert.equal(res.path, path.join(dir, 'writing', '进步', 'critiques', 'progress.md'));
    assert.ok(fs.existsSync(res.path));
    assert.match(fs.readFileSync(res.path, 'utf8'), /写作进步曲线 · 进步/);

    const clicheRow = res.categories.find((c) => c.key === 'cliche');
    assert.ok(clicheRow, JSON.stringify(res.categories));
    assert.deepEqual(clicheRow.appearanceRounds, [1, 3]);
    assert.equal(clicheRow.recurrences, 1);
    assert.equal(clicheRow.recurring, true);
    const longRow = res.categories.find((c) => c.key === 'long_sentence');
    assert.deepEqual(longRow.appearanceRounds, [1, 2, 3]);
    assert.equal(longRow.recurrences, 0);
    assert.ok(res.recurrences.some((c) => c.key === 'cliche'));

    assert.ok(res.curve[1].resolvedFromPrevious >= 1, '第 2 轮应显示上一轮 Top 有已改写');
    assert.ok(res.curve[1].stillPresent >= 1, '第 2 轮应显示上一轮 Top 仍有原句');
    assert.equal(res.previousTop.length, 1);
    assert.equal(res.previousTop[0].category, 'long_sentence');
    assert.match(res.previousTop[0].status, /已改写/);
    assert.ok(res.trend && res.trend.direction && res.trend.label);
    assert.match(res.markdown, /复发/);
    assert.match(res.markdown, /上一轮 Top 项复核/);

    const missing = await run(tools, 'whale_write_progress', { project: '没有记录' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'E_NOT_FOUND');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: 设置接口 GET /api/writing 只读列出项目（名称/文风摘要/文件）', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    await learn(tools, '接口项目');
    await run(tools, 'whale_write_critique', { project: '接口项目', text: BAD_TEXT });
    const { createApp } = await import('../src/app.js');
    const { handleApi } = await import('../src/ui/settings-server.js');
    const app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
    app.init();
    try {
      const res = await handleApi({ app, method: 'GET', url: new URL('http://127.0.0.1/api/writing'), body: null });
      assert.equal(res.root, path.join(dir, 'writing'));
      assert.equal(res.projects.length, 1);
      assert.equal(res.projects[0].name, '接口项目');
      assert.equal(res.projects[0].files.styleJson, true);
      assert.equal(res.projects[0].files.bible, false);
      assert.equal(res.projects[0].files.critiques, true);
      assert.equal(res.projects[0].files.ledger, true);
      assert.equal(res.projects[0].files.progress, false);
      assert.equal(res.projects[0].critique.rounds, 1);
      assert.equal(res.projects[0].critique.latestRound, 1);
      assert.ok(res.projects[0].critique.latestTotal > 0);
      assert.ok(res.projects[0].critique.latestTop.length > 0);
      assert.ok(res.projects[0].style.sentenceMean > 0);
    } finally {
      app.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: 纯函数单测（断句 / 中文数字 / 档案统计）', () => {
  assert.deepEqual(splitSentences('第一句。第二句！“第三句？”他说。'), ['第一句。', '第二句！', '“第三句？”', '他说。']);
  assert.equal(parseChineseNumber('十二'), 12);
  assert.equal(parseChineseNumber('二十'), 20);
  assert.equal(parseChineseNumber('一百零五'), 105);
  assert.equal(parseChineseNumber('7'), 7);
  const profile = analyzeStyle('一二三。四五六。');
  assert.equal(profile.sentence.count, 2);
  assert.equal(profile.person.dominant, null);
  assert.equal(analyzeStyle('   '), null);
  const clean = critiqueText('她笑了笑。窗外下着雨。');
  assert.equal(clean.counts.bySeverity.error, 0);
  assert.ok(clean.dimensions.length === 15 && clean.pending.length === 4);
  assert.equal(critiqueText('').counts.total, 0);
  assert.equal(resolveRewriteCategory('长句'), 'long_sentence');
  assert.equal(resolveRewriteCategory('CLICHE'), 'cliche');
  assert.equal(resolveRewriteCategory('视角'), 'pov_mixed');
  assert.equal(resolveRewriteCategory('环境'), 'environment');
  assert.equal(resolveRewriteCategory('环境描写'), 'environment');
  assert.equal(resolveRewriteCategory('ai_flavor'), 'ai_flavor');
  assert.equal(resolveRewriteCategory('AI 味'), 'ai_flavor');
  assert.equal(resolveRewriteCategory('金句'), 'ai_flavor');
  assert.equal(resolveRewriteCategory('nope'), null);
});

test('writing: repeat_word 过滤 n-gram 噪声（边界功能词/长切片覆盖/ignoreWords），≥5 才 warn', () => {
  const noisy = '穿枣红棉袄的姑娘说。穿枣红棉袄的姑娘笑。穿枣红棉袄的姑娘走。穿枣红棉袄的姑娘坐。';
  const r = critiqueText(noisy);
  const items = r.dimensions.find((d) => d.key === 'repeat_word').metrics.items.map((w) => w.word);
  assert.ok(items.includes('枣红棉袄'), JSON.stringify(items));
  assert.equal(items.includes('枣红棉'), false, '被更长切片覆盖的短切片不再单报');
  assert.equal(items.some((w) => w.endsWith('的') || w.startsWith('的')), false, '功能词边界切片不要');
  const f4 = r.issues.find((i) => i.category === 'repeat_word' && /枣红棉袄/.test(i.message));
  assert.ok(f4 && f4.severity === 'info', '4 次只 info');

  const ignored = critiqueText(noisy, { ignoreWords: ['枣红棉袄'] });
  const items2 = ignored.dimensions.find((d) => d.key === 'repeat_word').metrics.items.map((w) => w.word);
  assert.equal(items2.includes('枣红棉袄'), false, 'ignoreWords 白名单生效');
  assert.deepEqual(ignored.dimensions.find((d) => d.key === 'repeat_word').metrics.ignored, ['枣红棉袄']);

  const five = critiqueText('三号楼很旧。三号楼很暗。三号楼很高。三号楼很旧。三号楼很旧。');
  const f5 = five.issues.find((i) => i.category === 'repeat_word' && /三号楼/.test(i.message));
  assert.ok(f5 && f5.severity === 'warn', JSON.stringify(five.issues.filter((i) => i.category === 'repeat_word')));
  const four = critiqueText('三号楼很旧。三号楼很暗。三号楼很高。三号楼很旧。');
  const g4 = four.issues.find((i) => i.category === 'repeat_word' && /三号楼/.test(i.message));
  assert.ok(g4 && g4.severity === 'info', '4 次仍是 info');
  // 功能词切片（一个/一只/也没/都没/二十）不再单报
  const filler = critiqueText('他没有回头。他也没醒。他也没看。谁也没提。谁也没问。他都没动。他都没说。');
  const fillerItems = filler.dimensions.find((d) => d.key === 'repeat_word').metrics.items.map((w) => w.word);
  assert.equal(fillerItems.some((w) => w === '也没' || w === '都没' || w === '一个' || w === '二十'), false, JSON.stringify(fillerItems));
});

test('writing: repeat_word 局部扎堆口径——人名/称谓/常用名词不刷屏，真扎堆与口头禅仍抓', () => {
  // 人名、称谓轮番出现（全文很多次，但都是人物指代）→ 自动识别跳过，不报
  const cast = '阿哲说：“我回来了。”爷爷问：“吃过没有？”阿哲把箱子放在门口，抬头看了看柜台。爷爷低头擦表，没接话。阿哲走到窗边，外面下着雨。爷爷把蜡烛挪到柜台中间。阿哲说：“爷爷，窗得钉上。”爷爷嗯了一声。';
  const r1 = critiqueText(cast);
  const rw1 = r1.dimensions.find((d) => d.key === 'repeat_word');
  assert.equal(rw1.count, 0, JSON.stringify(rw1.findings));
  assert.ok(rw1.metrics.autoIgnored.includes('阿哲'), JSON.stringify(rw1.metrics.autoIgnored));
  assert.ok(rw1.metrics.autoIgnored.includes('爷爷'), JSON.stringify(rw1.metrics.autoIgnored));
  assert.equal(rw1.metrics.mode, 'local-cluster');

  // 全文出现 6 次但每段只 1 次（不扎堆）→ 不报，只在 globalTop 里
  const filler = '他推开门。屋里很暗。他走到桌边。他停下脚步。他低头看表。他没说话。';
  const spread = Array.from({ length: 6 }, () => `蜡烛立在一只盘子里。${filler}`).join('\n');
  const r2 = critiqueText(spread);
  const rw2 = r2.dimensions.find((d) => d.key === 'repeat_word');
  assert.equal(rw2.metrics.items.some((w) => w.word === '蜡烛'), false, JSON.stringify(rw2.metrics.items));
  assert.ok(rw2.metrics.globalTop.some((w) => w.word === '蜡烛' && w.count === 6), JSON.stringify(rw2.metrics.globalTop));
  assert.equal(rw2.findings.some((f) => /「蜡烛」/.test(f.message)), false, JSON.stringify(rw2.findings));

  // 同一段/连续 5 句内扎堆 → 照报；4 次 info、5 次 warn
  const cluster5 = '柜台很旧。柜台很暗。柜台很高。柜台很旧。柜台很旧。';
  const r3 = critiqueText(cluster5);
  const f5 = r3.issues.find((i) => i.category === 'repeat_word' && /柜台/.test(i.message));
  assert.ok(f5 && f5.severity === 'warn', JSON.stringify(r3.issues.filter((i) => i.category === 'repeat_word')));
  const r4 = critiqueText('柜台很旧。柜台很暗。柜台很高。柜台很旧。');
  const f4 = r4.issues.find((i) => i.category === 'repeat_word' && /柜台/.test(i.message));
  assert.ok(f4 && f4.severity === 'info', '局部 4 次仍是 info');

  // 口头禅/连接词（然后）单独走扎堆通道，不进内容词 items，但 findings 能抓到
  const tic = '他转身。然后他停住。然后又走。然后他回头。然后他坐下。';
  const r5 = critiqueText(tic);
  const rw5 = r5.dimensions.find((d) => d.key === 'repeat_word');
  assert.equal(rw5.metrics.items.some((w) => w.word === '然后'), false, JSON.stringify(rw5.metrics.items));
  assert.ok(rw5.metrics.fillerClusters.some((w) => w.word === '然后' && w.localCount >= 4), JSON.stringify(rw5.metrics.fillerClusters));
  assert.ok(rw5.findings.some((f) => /口头禅「然后」/.test(f.message)), JSON.stringify(rw5.findings));
});

test('writing: cliche 防子串误伤——四十分钟/由于是/认真的/一瞬间不报，十分/于是/真的照报', () => {
  const text = '他等了四十分钟。又等了二十分钟。由于是台风天，街上没人。我认真地把门关上。一瞬间，灯灭了。他十分生气。于是他走了。他真的累了。';
  const r = critiqueText(text);
  const cl = r.dimensions.find((d) => d.key === 'cliche');
  const terms = cl.metrics.top.map((t) => t.term).sort();
  assert.deepEqual(terms, ['于是', '十分', '真的'], JSON.stringify(cl.metrics.top));
  assert.equal(cl.metrics.count, 3, JSON.stringify(cl.metrics));
  const msgs = cl.findings.map((f) => `${f.message}|${f.quote}`).join('\n');
  assert.equal(/四十分钟|二十分钟|由于是|认真的|一瞬间/.test(msgs), false, msgs);
  assert.match(msgs, /口水词「十分」\|他十分生气/);
  assert.match(msgs, /口水词「于是」\|于是他走了/);
  assert.match(msgs, /口水词「真的」\|他真的累了/);
  // 修饰词密度那边同样不把「四十分钟」里的「十分」算副词
  const mod = r.dimensions.find((d) => d.key === 'modifier_density');
  assert.equal(mod.metrics.topAdverbs.some((w) => w.word === '十分' && w.count === 1), true, JSON.stringify(mod.metrics.topAdverbs));
});

test('writing: pov_mixed 放宽——第一人称叙事提到他/她不 warn，写到别人内心才 warn', () => {
  const firstPerson = '我下班的时候天已经黑了，我拎着包往车站走。他站在门口抽烟，看见我就抬了抬手。她跟在后面，喊了我一声。我回头应了一句，又往前走。他掐了烟，她加快脚步，我停在站牌底下。';
  const r1 = critiqueText(firstPerson);
  assert.equal(r1.dimensions.find((d) => d.key === 'pov_mixed').count, 0, JSON.stringify(r1.dimensions.find((d) => d.key === 'pov_mixed').metrics));

  const headHop = '我推开门。我觉得屋里冷。他站在窗边，他知道我不会留下。她低下头，她也明白这件事。我看见她的肩膀抖了一下，我却觉得她并不难过。';
  const r2 = critiqueText(headHop);
  const dim = r2.dimensions.find((d) => d.key === 'pov_mixed');
  assert.ok(dim.count > 0, JSON.stringify(dim.metrics));
  assert.ok(dim.metrics.thirdInner >= 2 && dim.metrics.firstInner >= 2, JSON.stringify(dim.metrics));
  assert.equal(dim.findings[0].severity, 'warn');
  assert.match(dim.findings[0].message, /内心/);
});

test('writing: resolvedFromPrevious 综合判定（已改写 / 已减轻 / 仍存在，带依据）', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const t1 = '司机说走吧。司机说停。司机说等。司机说好。司机说行。\n窗外下雨。窗外很冷。窗外很黑。窗外很静。窗外很暗。';
    const t2 = '司机说走吧。司机说停。司机说等。司机说好。司机说行。\n外面下雨了。远处有雾。屋里没开灯。谁都没说话。';
    await run(tools, 'whale_write_critique', { project: '复核', text: t1, top: 5 });
    const r2 = await run(tools, 'whale_write_critique', { project: '复核', text: t2, top: 5 });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    const before = r2.resolvedFromPrevious;
    const reduced = before.find((x) => x.category === 'repeat_word' && /司机/.test(x.quote));
    assert.ok(reduced, JSON.stringify(before));
    assert.equal(reduced.status, '已减轻', '引文还在但同类计数 2→1');
    assert.match(reduced.basis, /计数 2→1/);
    const rewritten = before.find((x) => x.category === 'repeat_word' && /窗外/.test(x.quote));
    assert.ok(rewritten);
    assert.equal(rewritten.status, '已改写');
    assert.match(rewritten.basis, /原句不在本轮文本里/);
    assert.match(fs.readFileSync(r2.path, 'utf8'), /已减轻/);

    const r3 = await run(tools, 'whale_write_critique', { project: '复核', text: t2, top: 5 });
    const still = r3.resolvedFromPrevious.find((x) => x.category === 'repeat_word' && /司机/.test(x.quote));
    assert.ok(still);
    assert.equal(still.status, '仍存在');
    assert.match(still.basis, /未减少/);

    const prog = await run(tools, 'whale_write_progress', { project: '复核' });
    assert.ok(prog.curve[1].reducedFromPrevious >= 1, JSON.stringify(prog.curve));
    assert.ok(prog.curve[2].stillPresent >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: path 与 filePath 都接受（service 直调 + 工具），critique/polish 能直接读文件', async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'draft.txt');
    fs.writeFileSync(file, SAMPLE, 'utf8');
    const { tools } = makeTools(dir);
    for (const key of ['path', 'filePath']) {
      const res = await run(tools, 'whale_write_critique', { project: `路径-${key}`, [key]: file });
      assert.equal(res.ok, true, `${key}: ${JSON.stringify(res)}`);
      assert.equal(res.source, 'file');
      assert.ok(res.chars > 0);
      const pol = await run(tools, 'whale_write_polish', { project: `路径-${key}`, [key]: file });
      assert.equal(pol.ok, true, `${key}: ${JSON.stringify(pol)}`);
      assert.equal(pol.source, 'file');
      const sty = await run(tools, 'whale_write_style_learn', { project: `路径-${key}`, [key]: file });
      assert.equal(sty.ok, true);
    }
    const svc = createWritingService({ dataDir: dir });
    const viaPath = svc.critique({ project: 'svc-路径', path: file });
    assert.equal(viaPath.ok, true);
    const viaFilePath = svc.critique({ project: 'svc-路径', filePath: file });
    assert.equal(viaFilePath.ok, true);
    const polishPath = svc.polish({ project: 'svc-路径', path: file });
    assert.equal(polishPath.ok, true);
    assert.throws(() => svc.critique({ project: 'svc-路径', path: path.join(dir, 'nope.txt') }), (error) => error?.code === 'E_NOT_FOUND');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: semantic 入参回写四项补评（ledger + round-n.md），不传保持【待评】', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const res = await run(tools, 'whale_write_critique', {
      project: '语义',
      text: SAMPLE,
      semantic: {
        motivation: '通过',
        scene: { status: '问题', issue: '场景目标不清', suggestion: '给“我”一个具体的想要' },
        structure: '通过',
        logic: { verdict: '问题', issue: '时间对不上', suggestion: '补一句过了一站' },
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const byKey = Object.fromEntries(res.pending.map((p) => [p.key, p]));
    assert.equal(byKey.motivation.status, '已评');
    assert.equal(byKey.motivation.verdict, '通过');
    assert.equal(byKey.scene.verdict, '问题');
    assert.equal(byKey.scene.issue, '场景目标不清');
    assert.equal(byKey.scene.suggestion, '给“我”一个具体的想要');
    assert.equal(byKey.logic.verdict, '问题');
    assert.equal(res.modelRequests.length, 0, '四项都补评后不再发 critique_semantic 请求');
    const md = fs.readFileSync(res.path, 'utf8');
    assert.match(md, /- \[x\] \*\*人物动机\*\*：通过/);
    assert.match(md, /问题：场景目标不清/);
    assert.match(md, /建议：给“我”一个具体的想要/);
    const ledger = JSON.parse(fs.readFileSync(res.ledgerPath, 'utf8'));
    const round = ledger.rounds[0];
    assert.equal(round.pending.find((p) => p.key === 'motivation').status, '已评');
    assert.equal(round.pending.find((p) => p.key === 'logic').issue, '时间对不上');

    const partial = await run(tools, 'whale_write_critique', { project: '语义2', text: SAMPLE, semantic: { motivation: '通过' } });
    assert.equal(partial.pending.filter((p) => p.status === '【待评】').length, 3);
    assert.equal(partial.modelRequests[0].kind, 'critique_semantic');
    assert.equal(partial.modelRequests[0].input.pending.length, 3);

    const bad = await run(tools, 'whale_write_critique', { project: '语义', text: SAMPLE, semantic: { nope: '通过' } });
    assert.equal(bad.code, 'E_INVALID_ARG');
    const badType = await run(tools, 'whale_write_critique', { project: '语义', text: SAMPLE, semantic: '通过' });
    assert.equal(badType.code, 'E_INVALID_ARG');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: 篇幅检查（minChars / maxChars / targetChars），不传不检', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const unchecked = critiqueText('她笑了笑。窗外下着雨。');
    assert.equal(unchecked.length.status, 'unchecked');
    assert.equal(unchecked.length.chars, 11);
    const ok = critiqueText('她笑了笑。窗外下着雨。', { targetChars: 11 });
    assert.equal(ok.length.status, 'ok');
    assert.equal(ok.length.ok, true);
    assert.equal(ok.length.target, 11);
    const over = critiqueText('她笑了笑。窗外下着雨。', { targetChars: 5 });
    assert.equal(over.length.status, 'over');

    const res = await run(tools, 'whale_write_critique', { project: '篇幅', text: SAMPLE, minChars: 5000 });
    assert.equal(res.length.status, 'under');
    assert.equal(res.length.ok, false);
    assert.match(fs.readFileSync(res.path, 'utf8'), /篇幅检查/);
    const overRes = await run(tools, 'whale_write_critique', { project: '篇幅', text: SAMPLE, maxChars: 5 });
    assert.equal(overRes.length.status, 'over');
    const ledger = JSON.parse(fs.readFileSync(overRes.ledgerPath, 'utf8'));
    assert.equal(ledger.rounds[ledger.rounds.length - 1].length.status, 'over');

    const bad = await run(tools, 'whale_write_critique', { project: '篇幅', text: SAMPLE, minChars: 0 });
    assert.equal(bad.code, 'E_INVALID_ARG');
    const bad2 = await run(tools, 'whale_write_critique', { project: '篇幅', text: SAMPLE, minChars: 500, maxChars: 100 });
    assert.equal(bad2.code, 'E_INVALID_ARG');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: 环境描写维度——背景板/纯景堆叠/空泛细节/占比偏低命中，写得具体且有人物承接不命中', () => {
  const envBad = [
    '深夜的码头连一盏路灯都没有。风很大。码头很安静。',
    '她站在码头边望着远处黑沉沉的水面，心里想着那封还没寄出去的信。',
  ].join('\n');
  const bad = critiqueText(envBad);
  const dim = bad.dimensions.find((d) => d.key === 'environment');
  assert.equal(dim.label, '环境描写');
  assert.ok(dim.count >= 3, JSON.stringify(dim.metrics));
  assert.ok(dim.metrics.backdropParagraphs >= 1, '纯环境段（背景板）');
  assert.ok(dim.metrics.maxEnvRun >= 3, '连续纯环境堆叠');
  assert.ok(dim.metrics.vagueCount >= 2, '空泛细节');
  const msgs = dim.findings.map((f) => f.message).join('|');
  assert.match(msgs, /背景板/);
  assert.match(msgs, /只有环境/);
  assert.match(msgs, /空泛/);

  const envLow = '他推开门，把外套挂在椅背上，坐下来，把手里的袋子放在桌边。'.repeat(10);
  const low = critiqueText(envLow);
  const lowDim = low.dimensions.find((d) => d.key === 'environment');
  assert.ok(lowDim.findings.some((f) => /偏低/.test(f.message)), JSON.stringify(lowDim.metrics));

  const envClean = '她推开窗，指尖碰到窗台上的雨水，凉得缩了一下手。她看了一眼楼下，路灯把水洼照得发亮，然后把窗关上。';
  const clean = critiqueText(envClean);
  const cleanDim = clean.dimensions.find((d) => d.key === 'environment');
  assert.equal(cleanDim.count, 0, JSON.stringify(cleanDim.findings));
});

test('writing: environment 不把带对白/称谓/身体动作的句子当纯环境（R2「爷爷下巴朝门口点了点」假阳性）', () => {
  const text = [
    '深夜的码头连一盏路灯都没有。风很大。码头很安静。',
    '爷爷下巴朝门口点了点：“那把椅子搬进去。”',
    '爷爷下巴朝门口点了点。',
    '老人背对着门，低头给一只马蹄表上油。',
  ].join('\n');
  const r = critiqueText(text);
  const dim = r.dimensions.find((d) => d.key === 'environment');
  assert.equal(dim.metrics.backdropParagraphs, 1, `只有第一段是纯环境段：${JSON.stringify(dim.metrics)}`);
  assert.equal(dim.metrics.maxEnvRun, 3, JSON.stringify(dim.metrics));
  const msgs = dim.findings.map((f) => `${f.message}|${f.quote}`).join('\n');
  assert.equal(/下巴朝门口点了点/.test(msgs), false, '带对白/称谓/身体动作的句子不当纯环境');
  assert.equal(/那把椅子搬进去/.test(msgs), false, '带对白句不当背景板');
  assert.equal(dim.findings.some((f) => /背景板/.test(f.message) && /第 [234] 段/.test(f.message)), false, JSON.stringify(dim.findings));
});

test('writing: rewrite_hint 有 environment（环境描写）类别，moves 围绕用环境侧面衬托人物', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const list = await run(tools, 'whale_write_rewrite_hint', {});
    const envCat = list.categories.find((c) => c.key === 'environment');
    assert.ok(envCat, JSON.stringify(list.categories.map((c) => c.key)));
    assert.equal(envCat.label, '环境描写');
    const hint = await run(tools, 'whale_write_rewrite_hint', { category: '环境' });
    assert.equal(hint.ok, true);
    assert.equal(hint.category, 'environment');
    assert.ok(hint.moves.length >= 4);
    assert.ok(hint.moves.every((m) => m.name && m.how && m.example && m.caution));
    const names = hint.moves.map((m) => m.name);
    for (const n of ['反衬', '呼应', '删', '嵌']) assert.ok(names.includes(n), `${n} in ${names.join('/')}`);
    assert.ok(hint.checklist.length >= 3);
    assert.equal(fs.existsSync(path.join(dir, 'writing')), false, 'rewrite_hint 不落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writing: ai_flavor 抓对白三连口号与格言句式，不误伤普通叙事三连，全部 info', () => {
  const hit = critiqueText('“说好的日子，人家来取，我就在。”');
  const d = hit.dimensions.find((x) => x.key === 'ai_flavor');
  assert.equal(d.label, 'AI 味 / 金句腔');
  assert.ok(d.count >= 1, JSON.stringify(d.metrics));
  assert.ok(d.findings.some((f) => f.kind === 'quoted_slogan'), JSON.stringify(d.findings));
  assert.equal(d.findings[0].severity, 'info');
  assert.ok(d.findings[0].quote.includes('说好的日子'));

  // 格言句式：不是…而是… / 真正的…是…
  const gn = critiqueText('这不是命运的安排，而是答案。真正的强大，是温柔的守候。');
  const gd = gn.dimensions.find((x) => x.key === 'ai_flavor');
  const msgs = gd.findings.map((f) => f.message).join('|');
  assert.match(msgs, /不是…而是…/);
  assert.match(msgs, /真正的…是…/);

  // 两连格言式短句、排比短句也能抓
  const two = critiqueText('“它不走，就还在。”');
  assert.ok(two.dimensions.find((x) => x.key === 'ai_flavor').count >= 1);
  const parallel = critiqueText('雨下了，风停了，灯灭了。');
  assert.ok(parallel.dimensions.find((x) => x.key === 'ai_flavor').findings.some((f) => f.kind === 'parallel'));

  // 普通叙事三连（每句各说一件事、结构不同）不误伤
  const clean = critiqueText('他走了进来。他看了看四周。他摇了摇头。');
  assert.equal(clean.dimensions.find((x) => x.key === 'ai_flavor').count, 0, JSON.stringify(clean.dimensions.find((x) => x.key === 'ai_flavor').findings));
  const clean2 = critiqueText('雨下了一整夜。沈青站在码头边，望着黑沉沉的水面，心里想着那封还没寄出去的信。');
  assert.equal(clean2.dimensions.find((x) => x.key === 'ai_flavor').count, 0);
});

test('writing: rewrite_hint 有 ai_flavor（AI 味 / 金句腔）类别，moves 覆盖拆排比/删总结句/换口语等', async () => {
  const dir = tempDir();
  try {
    const { tools } = makeTools(dir);
    const hint = await run(tools, 'whale_write_rewrite_hint', { category: '金句', quote: '“说好的日子，人家来取，我就在。”' });
    assert.equal(hint.ok, true, JSON.stringify(hint));
    assert.equal(hint.category, 'ai_flavor');
    assert.equal(hint.label, 'AI 味 / 金句腔');
    assert.ok(hint.moves.length >= 7);
    assert.ok(hint.moves.every((m) => m.name && m.how && m.example && m.caution));
    const names = hint.moves.map((m) => m.name).join('/');
    for (const n of ['拆排比', '删总结句', '换口语', '加具体动作', '改细节不喊道理', '留废话', '问句']) {
      assert.ok(names.includes(n), `${n} in ${names}`);
    }
    assert.ok(hint.checklist.length >= 3);
    assert.equal(hint.modelRequests.length, 1);
    assert.equal(hint.modelRequests[0].kind, 'rewrite_suggestion');
    assert.equal(hint.modelRequests[0].input.category, 'ai_flavor');
    assert.equal(fs.existsSync(path.join(dir, 'writing')), false, 'rewrite_hint 不落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
