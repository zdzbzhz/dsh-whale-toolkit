import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

export function makeApp(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guizhou-test-'));
  // 测试默认不读外部真实文件（日记/今天的切片/旧 usage）；需要时在 extra.recall 里显式打开
  const extraRecall = (extra && extra.recall) || {};
  const app = createApp({
    ctx: null,
    config: {
      dataDir: dir,
      settingsUi: { enabled: false },
      ...extra,
      recall: {
        readbackToday: false,
        readbackDiary: false,
        readbackHotTopics: false,
        timeLine: false,
        ...extraRecall,
      },
    },
  });
  app.init();
  return {
    app,
    dir,
    cleanup() {
      try {
        app.dispose();
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export function makeSession(id, extra = {}) {
  return {
    id,
    title: extra.title ?? '',
    header: { cwd: extra.cwd ?? 'C:/work', origin: extra.origin, ...(extra.header ?? {}) },
  };
}

let clock = 1_700_000_000_000;
export function tick(ms = 1000) {
  clock += ms;
  return clock;
}
export function now() {
  return clock;
}

export function ev(seq, type, data, extra = {}) {
  return { seq, type, data, time: extra.time ?? tick(), ...extra };
}

/** 往会话里灌一轮对话（turn/start → user → assistant → turn/end）。返回下一个可用 seq。 */
export function addTurn(sessionService, session, startSeq, turnNo, userText, assistantText, time) {
  const t = time ?? tick();
  let seq = startSeq;
  sessionService.ingest(session, ev(seq++, 'turn/start', { turn: turnNo }, { time: t }));
  sessionService.ingest(session, ev(seq++, 'user/message', { role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } }, { time: t + 1 }));
  if (assistantText) {
    sessionService.ingest(session, ev(seq++, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] } }, { time: t + 2 }));
  }
  sessionService.ingest(session, ev(seq++, 'turn/end', { turn: turnNo, reason: 'completed' }, { time: t + 3 }));
  return seq;
}
