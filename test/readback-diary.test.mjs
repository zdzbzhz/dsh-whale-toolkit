import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { makeApp, makeSession, addTurn } from './_helper.mjs';
import { todayKey } from '../src/util/text.js';

function userMsg(text) {
  return { content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function setupFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-readback-'));
  const diaryFile = path.join(dir, 'diary.txt');
  fs.writeFileSync(
    diaryFile,
    ['2026-12-24 星期四', '第一段日记（旧）', '', '2026-12-25 星期五', '第二段日记（倒数第二）', '', '2026-12-26 星期六', '第三段日记（最后一段）'].join('\n'),
    'utf8',
  );
  const todayDir = path.join(dir, 'today');
  fs.mkdirSync(todayDir, { recursive: true });
  const day = todayKey();
  const raw = [
    '# 会话切片标题',
    'Current runtime context 不要',
    'Time sampled while preparing turn 不要',
    'Browser time zone for this request 不要',
    '<system-reminder>不要</system-reminder>',
    'SCHEDULE REMINDER BATCH 不要',
    '可能相关的记忆，仅供参考 不要',
    '<user_message>用户：今天在其他会话聊了苹果派和乌龙茶</user_message>',
    '助手：好的，记下了。',
  ].join('\n');
  fs.writeFileSync(path.join(todayDir, `${day}.txt.gz`), zlib.gzipSync(Buffer.from(raw, 'utf8')));
  return { dir, diaryFile, todayDir, day, raw };
}

test('readback 第一轮：追加「今天到目前为止」和「日记 · 最后两段」（清洗规则同旧脚本）', () => {
  const files = setupFiles();
  const { app, cleanup } = makeApp({
    recall: { readbackDiaryFile: files.diaryFile, readbackDiarySections: 2, todayDir: files.todayDir, readbackToday: true, readbackTodayChars: 1200, readbackDiary: true },
  });
  try {
    const injector = app.get('recall');
    const session = app.get('session');
    const s = makeSession('session-rb');
    addTurn(session, s, 1, 1, '早安，今天有什么安排', '先看看读回。', Date.now() - 5000);
    injector.onInboxClaimed({ agent: { session: s }, message: userMsg('早安，今天有什么安排'), turn: 2 });
    const st = injector.states.get('session-rb');
    assert.ok(st && st.readback, 'first-turn readback built');
    const text = st.readback;
    // 日记最后两段（不含最早那段）
    assert.match(text, /## 日记 · 最后两段/);
    assert.match(text, /第二段日记（倒数第二）/);
    assert.match(text, /第三段日记（最后一段）/);
    assert.doesNotMatch(text, /第一段日记（旧）/);
    // 今天的流水：噪音剔除、标签去掉、正文保留
    assert.match(text, /## 今天到目前为止（含其他会话）/);
    assert.match(text, /用户：今天在其他会话聊了苹果派和乌龙茶/);
    assert.match(text, /助手：好的，记下了。/);
    assert.doesNotMatch(text, /Current runtime context/);
    assert.doesNotMatch(text, /Time sampled while preparing turn/);
    assert.doesNotMatch(text, /Browser time zone for this request/);
    assert.doesNotMatch(text, /SCHEDULE REMINDER BATCH/);
    assert.doesNotMatch(text, /可能相关的记忆，仅供参考/);
    assert.doesNotMatch(text, /<system-reminder>/);
    assert.doesNotMatch(text, /<user_message>|<\/user_message>/);
    // 渲染时读回也带上
    const rendered = injector.render({ session: s });
    assert.match(rendered, /## 日记 · 最后两段/);
  } finally {
    cleanup();
    fs.rmSync(files.dir, { recursive: true, force: true });
  }
});

test('readback 配置可关：readbackDiary=false / readbackToday=false 不追加', () => {
  const files = setupFiles();
  const { app, cleanup } = makeApp({
    recall: { readbackDiaryFile: files.diaryFile, todayDir: files.todayDir, readbackDiary: false, readbackToday: false },
  });
  try {
    const injector = app.get('recall');
    const s = makeSession('session-rb-off');
    injector.seen.add('session-rb-off');
    injector.onInboxClaimed({ agent: { session: s }, message: userMsg('早安'), turn: 1 });
    const st = injector.states.get('session-rb-off');
    assert.ok(st);
    assert.doesNotMatch(st.readback || '', /日记 · 最后两段/);
    assert.doesNotMatch(st.readback || '', /今天到目前为止/);
  } finally {
    cleanup();
    fs.rmSync(files.dir, { recursive: true, force: true });
  }
});

test('readTodayFlow：尾部长截断规则（丢掉 300 字内的半行开头）；禁读日不读；日记段数可调', () => {
  const files = setupFiles();
  const { app, cleanup } = makeApp({ recall: { readbackDiaryFile: files.diaryFile, readbackDiarySections: 1, todayDir: files.todayDir } });
  try {
    const injector = app.get('recall');
    const flow = injector.readTodayFlow(Date.now(), 60);
    assert.ok(flow.length > 0 && flow.length <= 60);
    assert.ok(flow.startsWith('助手') || flow.startsWith('用户') || flow.startsWith('好的'), `flow=${JSON.stringify(flow)}`);
    // 段数=1 时只取最后一段，标题为「最后1段」
    const diary = injector.readDiaryTail();
    assert.match(diary, /第三段日记/);
    assert.doesNotMatch(diary, /第二段日记/);
    assert.equal(injector.diaryLabel(), '最后1段');
    // 把今天加进禁读日期 → readTodayFlow 为空，日记仍可读
    const y = new Date().getFullYear();
    const md = String(new Date().getMonth() + 1).padStart(2, '0');
    const dd = String(new Date().getDate()).padStart(2, '0');
    app.updateSettings({ 'privacy.blocklistDates': [`${y}-${md}-${dd}`] });
    // blocklist 在 blocklist 对象里；app.updateSettings 不改 blocklist 对象，这里直接给 session.blocklist 换一个
    const blk = {
      dayBlocked: (ts) => todayKey(ts) === `${y}-${md}-${dd}`,
    };
    const sess = app.get('session');
    const old = sess.blocklist;
    sess.blocklist = blk;
    try {
      assert.equal(injector.readTodayFlow(Date.now(), 60), '');
      assert.match(injector.readDiaryTail(), /第三段日记/);
    } finally {
      sess.blocklist = old;
    }
  } finally {
    cleanup();
    fs.rmSync(files.dir, { recursive: true, force: true });
  }
});

test('旧 readback 对照：todaySoFar 清洗规则逐行一致（映射函数同源）', () => {
  // 复刻旧脚本 todaySoFar 的清洗，对比 readTodayFlow 对同一份切片的清洗结果
  const NOISE = ['Current runtime context', 'Time sampled while preparing turn', 'Browser time zone for this request', '<system-reminder>', 'SCHEDULE REMINDER BATCH', '可能相关的记忆，仅供参考'];
  const raw = '# 标题\nCurrent runtime context x\n<user_message>用户：你好 世界</user_message>\n\n正常一行  多空格\n';
  const expect = raw
    .split('\n')
    .filter((l) => l && !l.startsWith('#') && !NOISE.some((n) => l.includes(n)))
    .map((l) => l.replace(/<\/?user_message[^>]*>/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  assert.equal(expect, '用户：你好 世界\n正常一行 多空格');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-today-'));
  try {
    const day = todayKey();
    fs.writeFileSync(path.join(dir, `${day}.txt.gz`), zlib.gzipSync(Buffer.from(raw, 'utf8')));
    const { app, cleanup } = makeApp({ recall: { todayDir: dir } });
    try {
      assert.equal(app.get('recall').readTodayFlow(Date.now(), 5000), expect);
    } finally {
      cleanup();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
