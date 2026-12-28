import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeApp } from './_helper.mjs';
import { handleApi } from '../src/ui/settings-server.js';
import { EMOJI_LEVEL_MEANINGS, canProactiveOpen } from '../src/services/mood.js';

const SCRIPT = path.resolve('scripts/patch-onebot-mood.mjs');

function fakeOnebot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-onebot-'));
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-onebot-qq', version: '0.9.15' }));
  fs.writeFileSync(
    path.join(dir, 'lib', 'outbound.js'),
    [
      "import { join } from 'node:path';",
      "import { normalizeReplySplit, splitReplyText, BUBBLE_MARKER } from './bubble-split.js';",
      'export class Outbound {',
      '  async send(chatId, bubble, options) {',
      '    const split = normalizeReplySplit(this.ctx.config.replySplit);',
      '    const bubbles = splitReplyText(bubble, split);',
      '    let textCount = 0;',
      '    for (const bubble of bubbles) {',
      "      const text = bubble.replace(/\\[\\[\\s*sticker\\s*[:：]\\s*[^\\]]*\\]\\]/gi, '').trim();",
      '      await this.sendMsg(chatId, text);',
      '      textCount += 1;',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  return dir;
}

function run(args) {
  const out = execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return JSON.parse(out);
}

test('情绪发送层字段：behavior.json + API 暴露 proactive/emoji，导出语义常量', async () => {
  const { app, dir, cleanup } = makeApp();
  try {
    const mood = app.get('mood');
    mood.setValue('local', '黏人', 6);
    mood.setEnergy('local', '一般');
    mood.setValue('local', '开心', 6);
    const behavior = mood.getMoodBehavior('local');
    assert.equal(behavior.proactive, true);
    assert.equal(behavior.emoji, 2);
    assert.equal(canProactiveOpen(behavior), true);
    assert.equal(canProactiveOpen({ ...behavior, proactive: false }), false);
    assert.deepEqual(Object.keys(EMOJI_LEVEL_MEANINGS).sort(), ['0', '1', '2']);

    const file = path.join(dir, 'mood', 'behavior.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of ['maxChars', 'maxBubbles', 'msPerChar', 'minDelayMs', 'maxDelayMs', 'firstDelayMs']) {
      assert.ok(Number.isFinite(saved.reply[key]), `reply.${key}`);
    }
    assert.equal(saved.proactive, true);
    assert.equal(saved.emoji, 2);
    assert.equal('values' in saved, false, 'behavior.json 不该含情绪数值');
    assert.equal('active' in saved, false);

    const api = await handleApi({ app, method: 'GET', url: new URL('http://x/api/mood/behavior?ownerId=local'), body: {} });
    assert.equal(api.behavior.proactive, true);
    assert.equal(api.behavior.emoji, 2);
  } finally {
    cleanup();
  }
});

test('onebot 可选补丁：默认 dry-run 不写；--apply 写 helper+两处标记；幂等；--revert 还原', () => {
  const dir = fakeOnebot();
  const outbound = path.join(dir, 'lib', 'outbound.js');
  const helper = path.join(dir, 'lib', 'guizhou-mood.js');
  const backup = `${outbound}.bak-guizhou-mood`;
  const original = fs.readFileSync(outbound, 'utf8');
  try {
    const dry = run(['--onebot', dir]);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.changed, true);
    assert.equal(fs.readFileSync(outbound, 'utf8'), original);
    assert.equal(fs.existsSync(helper), false);

    const applied = run(['--onebot', dir, '--apply']);
    assert.equal(applied.applied, true);
    const patched = fs.readFileSync(outbound, 'utf8');
    assert.ok(patched.includes("import { readGuizhouMoodBehavior, applyGuizhouEmoji } from './guizhou-mood.js';"));
    assert.equal((patched.match(/guizhou-mood-patch:start/g) || []).length, 1);
    assert.equal((patched.match(/guizhou-mood-patch:emoji/g) || []).length, 1);
    assert.ok(patched.includes('applyGuizhouEmoji('));
    for (const field of ['maxChars', 'maxBubbles', 'msPerChar', 'minDelayMs', 'maxDelayMs', 'firstDelayMs']) {
      assert.ok(patched.includes(`__r.${field}`), `补丁应覆盖 ${field}`);
    }
    assert.equal(fs.existsSync(helper), true);
    assert.equal(fs.existsSync(backup), true);

    const again = run(['--onebot', dir, '--apply']);
    assert.equal(again.changed, false);
    assert.ok(again.notes.includes('already-patched'));
    assert.equal((fs.readFileSync(outbound, 'utf8').match(/guizhou-mood-patch:start/g) || []).length, 1);

    const reverted = run(['--onebot', dir, '--revert', '--apply']);
    assert.equal(reverted.ok, true);
    assert.equal(fs.readFileSync(outbound, 'utf8'), original);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.existsSync(helper), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('生成的 helper：读 behavior.json（BOM/禁用/缺失）与 emoji 0/1/2、proactive 规则', async () => {
  const dir = fakeOnebot();
  const helper = path.join(dir, 'lib', 'guizhou-mood.js');
  const behaviorFile = path.join(dir, 'behavior.json');
  try {
    run(['--onebot', dir, '--apply']);
    const mod = await import(pathToFileURL(helper).href + `?t=${Date.now()}`);
    fs.writeFileSync(
      behaviorFile,
      `\uFEFF${JSON.stringify({ v: 1, enabled: true, owner: 'local', reply: { maxChars: 104 }, proactive: true, emoji: 2 })}`,
      'utf8',
    );
    const behavior = mod.readGuizhouMoodBehavior(behaviorFile);
    assert.equal(behavior.proactive, true);
    assert.equal(behavior.emoji, 2);
    assert.equal(behavior.reply.maxChars, 104);
    assert.equal(behavior.owner, 'local');
    assert.equal(mod.allowGuizhouProactive(behavior), true);
    assert.equal(mod.allowGuizhouProactive(null), false);
    assert.equal(mod.allowGuizhouProactive({ proactive: false }), false);

    assert.equal(mod.applyGuizhouEmoji('你好', 0, 0), '你好');
    assert.equal(mod.applyGuizhouEmoji('你好', 1, 0), '你好');
    assert.equal(mod.applyGuizhouEmoji('你好', 2, 0), '你好（笑）');
    assert.equal(mod.applyGuizhouEmoji('你好', 2, 1), '你好（点头）');
    assert.equal(mod.applyGuizhouEmoji('好的（笑）', 2, 0), '好的（笑）', '已有括号颜文字不重复加');
    assert.equal(mod.applyGuizhouEmoji('', 2, 0), '');

    fs.writeFileSync(behaviorFile, JSON.stringify({ enabled: false, proactive: true, emoji: 2 }), 'utf8');
    assert.equal(mod.readGuizhouMoodBehavior(behaviorFile), null, '总开关关 → 发送层保持原配置');
    assert.equal(mod.readGuizhouMoodBehavior(path.join(dir, 'nope.json')), null, '文件缺失 → null');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
