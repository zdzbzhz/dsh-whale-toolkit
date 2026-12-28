import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHandbook } from '../scripts/import-handbook.mjs';
import { makeApp } from './_helper.mjs';

const SAMPLE = [
  '# 手册',
  '',
  '前言一段：动手之前先过一遍这本手册。',
  '',
  '## 零、执行纪律（优先级最高）',
  '',
  '1. 碰到、或者拿不准，就算违反。',
  '2. 不因为「就一次」就放行。',
  '',
  '## 一、硬禁令',
  '',
  '### 1. 不骂人',
  '',
  '任何时候都不骂人，群聊也不行。',
  '',
  '### 2. 不删任何东西',
  '',
  '先查谁还在用它，再问老板。',
  '',
  '## 附：这些规矩写在哪儿',
  '',
  '人设卡、core.md 的硬规矩、宿主技术限制。',
].join('\n');

test('手册解析：按 ## / ### 切成条目，key 用「二级 / 三级」，前言=概述', () => {
  const items = parseHandbook(SAMPLE, 2000);
  const keys = items.map((x) => x.key);
  assert.ok(keys.includes('概述'));
  assert.ok(keys.includes('零、执行纪律（优先级最高）'));
  assert.ok(keys.includes('一、硬禁令 / 1. 不骂人'));
  assert.ok(keys.includes('一、硬禁令 / 2. 不删任何东西'));
  assert.ok(keys.includes('附：这些规矩写在哪儿'));
  const item = items.find((x) => x.key === '一、硬禁令 / 2. 不删任何东西');
  assert.match(item.text, /先查谁还在用它/);
  assert.equal(items.find((x) => x.key === '概述').text, '前言一段：动手之前先过一遍这本手册。');
  // 标题行不进正文
  assert.doesNotMatch(item.text, /^###/m);
});

test('手册解析：超长小节按段落切成「（续N）」', () => {
  const longPara = '这是一段很长的内容。'.repeat(60); // 600 字
  const md = ['## 超长节', '', longPara, '', longPara, '', longPara].join('\n');
  const items = parseHandbook(md, 700);
  assert.ok(items.length >= 2);
  assert.ok(items[0].key.startsWith('超长节'));
  assert.ok(items.slice(1).every((x) => x.key.includes('（续')));
  assert.ok(items.every((x) => x.text.length <= 700));
});

test('手册进记忆：topic=手册 可被 memory_search 搜到，说明写明原文件为准可重导', async () => {
  const { app, cleanup } = makeApp();
  try {
    const memory = app.get('memory');
    const note = {
      key: '说明（原文件为准，可重导）',
      text: '手册以原文件 docs/手册.md 为准。本 topic 是导入副本，可重导：node scripts/import-handbook.mjs。',
    };
    for (const item of [note, ...parseHandbook(SAMPLE, 2000)]) {
      memory.remember({ ownerId: 'local', topic: '手册', key: item.key, text: item.text, source: 'handbook:test' });
    }
    assert.equal(memory.read('local', '手册').items.length, 6);
    const hits = memory.search('local', '不删任何东西 问老板', { limit: 5 });
    assert.ok(hits.length >= 1);
    assert.ok(hits.some((h) => h.topic === '手册' && /不删任何东西/.test(h.key || '')));
    const noteHit = memory.search('local', '手册 原文件 重导', { limit: 5 });
    assert.ok(noteHit.some((h) => h.topic === '手册' && h.text.includes('原文件')));
    // 同 key 重导：文变 → 取代；不变 → unchanged
    const again = memory.remember({ ownerId: 'local', topic: '手册', key: '一、硬禁令 / 1. 不骂人', text: '任何时候都不骂人，群聊也不行。', source: 'handbook:test' });
    assert.equal(again.action, 'unchanged');
    const changed = memory.remember({ ownerId: 'local', topic: '手册', key: '一、硬禁令 / 1. 不骂人', text: '任何时候都不骂人（包括私聊）。', source: 'handbook:test' });
    assert.equal(changed.action, 'superseded');
  } finally {
    cleanup();
  }
});
