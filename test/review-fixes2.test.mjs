import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createApp } from '../src/app.js';
import { readJson } from '../src/util/fsx.js';
import { makeApp } from './_helper.mjs';
import { todayKey } from '../src/util/text.js';

test('带 UTF-8 BOM 的 config.json 能正常读（readJson 与 createApp）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-bom-'));
  let app = null;
  try {
    const cfg = { settingsUi: { enabled: false }, ownerId: 'bom-owner', recall: { maxSnippets: 3 } };
    fs.writeFileSync(path.join(dir, 'config.json'), `\uFEFF${JSON.stringify(cfg, null, 2)}`, 'utf8');
    assert.deepEqual(readJson(path.join(dir, 'config.json'), null), cfg);

    app = createApp({ ctx: null, config: { dataDir: dir } });
    app.init();
    assert.equal(app.config.ownerId, 'bom-owner');
    assert.equal(app.config.recall.maxSnippets, 3);
    assert.equal(app.config.settingsUi.enabled, false);
    assert.equal(app.server, null, 'BOM 配置里的 settingsUi.enabled=false 应生效（不该起独立端口）');
  } finally {
    try {
      app?.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config.json 里的 dataDir 在保存其它设置后仍保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-datadir-'));
  let app = null;
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ dataDir: 'X:/kept-data', recall: { maxSnippets: 2 } }), 'utf8');
    app = createApp({ ctx: null, config: { dataDir: dir, settingsUi: { enabled: false } } });
    app.init();
    app.updateSettings({ 'recall.maxSnippets': 5 });
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(after.dataDir, 'X:/kept-data', 'dataDir 不该被保存其它设置时抹掉');
    assert.equal(after.recall.maxSnippets, 5);
  } finally {
    try {
      app?.dispose();
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('今日流水截断：句读边界正好是截断片最后一个字符时，不返回空串', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-cut2-'));
  const { app, cleanup } = makeApp({ recall: { todayDir: dir, readbackToday: true } });
  try {
    const cap = 50;
    const tail = `${'P'.repeat(cap - 1)}。`;
    const body = '开头' + 'X'.repeat(60) + tail;
    fs.writeFileSync(path.join(dir, `${todayKey()}.txt.gz`), zlib.gzipSync(Buffer.from(body, 'utf8')));
    const flow = app.get('recall').readTodayFlow(Date.now(), cap);
    assert.equal(flow, tail, '边界吃光时退回整段 tail，不能变空串');
    assert.ok(flow.length > 0);
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('今日流水尾部长截断：不从半个词开头（在句读边界起）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-cut-'));
  const { app, cleanup } = makeApp({ recall: { todayDir: dir, readbackToday: true } });
  try {
    const cap = 80;
    const marker = 'src/services/ruler.js';
    let suffix = '。后续的完整句子。';
    while (suffix.length < 70) suffix += '尾';
    assert.equal(suffix.length, 70);
    const prefix = 'P'.repeat(200);
    const body = prefix + marker + suffix;
    // 截尾 cap 字后，起点落在 marker 中间（模拟 vices/ruler.js。 那种半个词）
    const tailStart = body.length - cap;
    assert.ok(tailStart > prefix.length && tailStart < prefix.length + marker.length, '起点应在标记内部');
    assert.ok(body.slice(tailStart, prefix.length + marker.length).includes('ruler.js'));
    fs.writeFileSync(path.join(dir, `${todayKey()}.txt.gz`), zlib.gzipSync(Buffer.from(`${body}\n`, 'utf8')));
    const injector = app.get('recall');
    const flow = injector.readTodayFlow(Date.now(), cap);
    assert.ok(flow.length > 0 && flow.length <= cap);
    assert.ok(!flow.includes('ruler.js'), `不该从半个词开始：${flow.slice(0, 40)}`);
    assert.ok(flow.startsWith(suffix.slice(1)), `应从完整句子开始，实际：${flow.slice(0, 40)}`);
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
