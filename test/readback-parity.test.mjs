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

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-rb-parity-'));
  const diaryFile = path.join(dir, 'diary.txt');
  fs.writeFileSync(
    diaryFile,
    [
      '2026-12-25 星期五',
      '旧一天的内容（不取）',
      '',
      '2026-12-26 星期六',
      '今天日记内容',
      '',
      '## 待办',
      '- 旧式待办一（来自日记）',
      '- 旧式待办二（来自日记）',
    ].join('\n'),
    'utf8',
  );
  const todayDir = path.join(dir, 'today');
  fs.mkdirSync(todayDir, { recursive: true });
  fs.writeFileSync(path.join(todayDir, `${todayKey()}.txt.gz`), zlib.gzipSync(Buffer.from('用户：今天流水里的内容\n', 'utf8')));
  return { dir, diaryFile, todayDir };
}

test('读回对齐：段序/现在时间戳/此刻缩进/流水/热度/主要工作/硬规矩(前5条)/旧式待办/日记/新增两段', () => {
  const f = fixture();
  const { app, cleanup } = makeApp({
    recall: {
      readbackToday: true,
      todayDir: f.todayDir,
      readbackDiary: true,
      readbackDiaryFile: f.diaryFile,
      readbackDiarySections: 2,
      readbackHotTopics: true,
      readbackMaxChars: 20000,
    },
  });
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const session = app.get('session');
    memory.setCore('local', ['# 核心', '', '## 主要工作', '- 做台账', '', '## 干活时的硬规矩', '- 规矩一', '- 规矩二', '- 规矩三', '- 规矩四', '- 规矩五', '- 规矩六', '', '## 待办', '- 核心里的待办'].join('\n'));
    memory.setNow('local', '2026-12-26 早上\n  - **在做**：嵌套缩进要保留\n- 悬着：一件事');
    memory.bumpUsage('local', '台账', 'read', 4, Date.parse('2026-12-24'));
    memory.bumpUsage('local', '炒股', 'read', 3, Date.parse('2026-12-21'));
    memory.remember({ ownerId: 'local', topic: '偏好', text: '喜欢手冲乌龙茶' });
    const s = makeSession('session-rb-parity');
    addTurn(session, s, 1, 1, '早上的安排是什么', '先看读回。', Date.now() - 5000);
    session.ingest(s, { seq: 50, type: 'todo/write', time: Date.now(), data: { todos: [{ content: 'todo 表里的待办（兜底用）', status: 'pending' }] } });
    injector.onInboxClaimed({ agent: { session: s }, message: userMsg('读回'), turn: 2 });
    const rb = injector.states.get('session-rb-parity').readback;

    // 现在：时间戳（旧格式）
    assert.match(rb, /^## 现在\n\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2}\n/);
    // 此刻：保留行首缩进
    assert.match(rb, /## 此刻（now\.md，会过期，但先接上）\n2026-12-26 早上\n  - \*\*在做\*\*：嵌套缩进要保留/);
    // 今天到目前为止（照旧渲染）
    assert.match(rb, /## 今天到目前为止（含其他会话）\n用户：今天流水里的内容/);
    // topic 热度：旧格式 name 分数(1位小数) 用 · 分隔；台账(4×0.5^(2/30)≈3.8) 应排在 炒股 前
    const hot = /## topic 热度（越用越热）\n([^\n]+)/.exec(rb);
    assert.ok(hot, 'hot section');
    assert.match(hot[1], /台账 \d+\.\d/);
    assert.match(hot[1], /炒股 \d+\.\d/);
    assert.ok(hot[1].indexOf('台账') < hot[1].indexOf('炒股'));
    // 主要工作 / 硬规矩（默认只前 5 条）
    assert.match(rb, /## 记忆 · 主要工作\n- 做台账/);
    const rules = /## 记忆 · 硬规矩\n([\s\S]*?)\n\n## /.exec(rb);
    assert.ok(rules, 'rules section');
    assert.equal(rules[1].split('\n').length, 5);
    assert.doesNotMatch(rules[1], /规矩六/);
    // 待办：旧式（日记的「待办」段）优先，不用 todo 表
    assert.match(rb, /## 待办\n- 旧式待办一（来自日记）\n- 旧式待办二（来自日记）/);
    assert.doesNotMatch(rb, /todo 表里的待办/);
    // 日记最后两段
    assert.match(rb, /## 日记 · 最后两段\n2026-12-25 星期五/);
    // 段序
    const order = ['## 现在', '## 此刻（now.md', '## 今天到目前为止', '## topic 热度', '## 记忆 · 主要工作', '## 记忆 · 硬规矩', '## 待办', '## 日记 · 最后两段', '## 最近会话摘要', '## 记忆主题'];
    let last = -1;
    for (const key of order) {
      const at = rb.indexOf(key);
      assert.ok(at > last, `order: ${key} at ${at} after ${last}`);
      last = at;
    }
    // 新增两段在最后（未被截断时）
    assert.match(rb, /## 最近会话摘要/);
    assert.match(rb, /## 记忆主题/);
  } finally {
    cleanup();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('读回总上限默认 4600：超限截断并带旧 readback 的提示语', () => {
  const f = fixture();
  const { app, cleanup } = makeApp({
    recall: {
      readbackDiaryFile: f.diaryFile,
      readbackDiary: true,
      readbackDiarySections: 2,
      readbackToday: false,
      readbackHotTopics: false,
      readbackMaxChars: 500,
    },
  });
  try {
    const memory = app.get('memory');
    const injector = app.get('recall');
    const big = Array.from({ length: 120 }, (_, i) => `- 很长的主要工作第${i + 1}条：${'内容'.repeat(10)}`).join('\n');
    memory.setCore('local', `## 主要工作\n${big}\n\n## 干活时的硬规矩\n- 规矩一`);
    const s = makeSession('session-rb-cap');
    injector.onInboxClaimed({ agent: { session: s }, message: userMsg('读回'), turn: 1 });
    const rb = injector.states.get('session-rb-cap').readback;
    assert.ok(rb.length <= 500 + 60, `len=${rb.length}`);
    assert.ok(rb.endsWith('\n…（已截断，完整内容用 --full 或直接读文件）'));
    assert.match(rb, /^## 现在\n/);
    // 默认值检查
    assert.equal(app.config.recall.readbackMaxChars, 500);
  } finally {
    cleanup();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('读回对齐：各段可关（热度/主要工作硬规矩不受开关影响？—— 开关只关热度）', () => {
  const f = fixture();
  const { app, cleanup } = makeApp({
    recall: {
      readbackDiaryFile: f.diaryFile,
      readbackDiary: true,
      readbackToday: false,
      readbackHotTopics: false,
      readbackMaxChars: 20000,
    },
  });
  try {
    const memory = app.get('memory');
    memory.setCore('local', '## 主要工作\n- 工作\n\n## 干活时的硬规矩\n- 规矩');
    memory.bumpUsage('local', '台账', 'read', 4);
    const injector = app.get('recall');
    const s = makeSession('session-rb-off2');
    injector.onInboxClaimed({ agent: { session: s }, message: userMsg('读回'), turn: 1 });
    const rb = injector.states.get('session-rb-off2').readback;
    assert.doesNotMatch(rb, /topic 热度/);
    assert.match(rb, /## 记忆 · 主要工作\n- 工作/);
    assert.match(rb, /## 记忆 · 硬规矩\n- 规矩/);
    // 默认配置里 readbackMaxChars 应为 4600
    const { app: app2, cleanup: c2 } = makeApp();
    try {
      assert.equal(app2.config.recall.readbackMaxChars, 4600);
    } finally {
      c2();
    }
  } finally {
    cleanup();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
