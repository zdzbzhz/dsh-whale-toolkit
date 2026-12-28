import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeApp } from './_helper.mjs';
import { handleApi } from '../src/ui/settings-server.js';

const clientSrc = fs.readFileSync('client.js', 'utf8');
const settingsSrc = ['settings.html', 'settings.js', 'settings.css']
  .map((f) => fs.readFileSync(path.join('src/ui', f), 'utf8'))
  .join('\n');

test('情绪事件提示：Reason→提示 映射两边都有，sendEvent 不再一律显示「已记下」', () => {
  for (const key of ['missing-event', 'missing-emotion', 'bad-emotion', 'bad-action', 'disabled', 'dedupe', 'missing-energy']) {
    assert.ok(clientSrc.includes(`'${key}'`), `client.js 缺映射 ${key}`);
    assert.ok(settingsSrc.includes(`'${key}'`), `settings.html 缺映射 ${key}`);
  }
  for (const src of [clientSrc, settingsSrc]) {
    assert.match(src, /res\.applied !== false/);
    assert.match(src, /MOOD_EVENT_HINTS\[reason\]/);
    assert.match(src, /没有记下/);
  }
  assert.match(clientSrc, /setNote\(moodEventHint\(res\)\)/);
  assert.match(settingsSrc, /toast\(moodEventHint\(res\)/);
  // request()/api() 网络错误兜底
  assert.match(clientSrc, /请求失败（网络或接口不可用）/);
  assert.match(settingsSrc, /请求失败（网络或接口不可用）/);
});

test('服务端：空文字/缺情绪/重复都返回 applied:false 及对应 reason（HTTP 200）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const post = (body) => handleApi({ app, method: 'POST', url: new URL('http://x/api/mood/event'), body });
    const empty = await post({ ownerId: 'local', action: 'event', emotion: '开心', event: '', reason: '' });
    assert.equal(empty.applied, false);
    assert.equal(empty.reason, 'missing-event');
    const noEmotion = await post({ ownerId: 'local', action: 'event', emotion: null, event: '发生了一件事', reason: '' });
    assert.equal(noEmotion.applied, false);
    assert.equal(noEmotion.reason, 'missing-emotion');
    const ok = await post({ ownerId: 'local', action: 'event', emotion: '开心', event: '一件好事', reason: '' });
    assert.equal(ok.applied, true);
    const dup = await post({ ownerId: 'local', action: 'event', emotion: '开心', event: '一件好事', reason: '' });
    assert.equal(dup.applied, false);
    assert.equal(dup.reason, 'dedupe');
  } finally {
    cleanup();
  }
});

test('情绪页 UI：定宽轨道 + 4 组分隔 + 折叠区保留（两边一致）', () => {
  // client.js：固定 160px 轨道、按组分隔、折叠 details
  assert.match(clientSrc, /flex: '0 0 160px'/);
  assert.match(clientSrc, /width: '160px'/);
  assert.ok(!clientSrc.includes("minWidth: '170px'"), '旧的并排参差布局应已去掉');
  assert.match(clientSrc, /'手调'/);
  assert.match(clientSrc, /'记一件事（手工补记）'/);
  assert.match(clientSrc, /'历史曲线（最近 '/);
  assert.match(clientSrc, /h\('details'/);
  // 独立页：同样的定宽轨道 / 分组 / 折叠
  assert.match(settingsSrc, /\.mood-track \{ flex: 0 0 160px; width: 160px;/);
  assert.match(settingsSrc, /\.mood-row \{ display: flex; align-items: center; gap: 8px; height: 20px; \}/);
  assert.match(settingsSrc, /class: 'mood-groups'/);
  assert.match(settingsSrc, /class: 'mood-group'/);
  assert.equal((settingsSrc.match(/<details class="card mood-more">/g) || []).length, 3);
  assert.match(settingsSrc, /id="mood-summary"/);
});
