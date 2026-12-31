import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApp } from './_helper.mjs';
import {
  createTemplatePack,
  nextTemplatePackId,
  openPacksDir,
  createPetPackRegistry,
  BUILTIN_PACKS_DIR,
} from '../src/services/pet-packs.js';
import { handleApi } from '../src/ui/settings-server.js';

function tmp(prefix = 'pet-pack-ui-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function rm(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

test('nextTemplatePackId：my-pet 被占就递增，大小写不敏感', () => {
  const dir = tmp();
  try {
    assert.equal(nextTemplatePackId(dir), 'my-pet');
    fs.mkdirSync(path.join(dir, 'My-Pet'));
    assert.equal(nextTemplatePackId(dir), 'my-pet-2');
    fs.mkdirSync(path.join(dir, 'my-pet-2'));
    fs.mkdirSync(path.join(dir, 'my-pet-3'));
    assert.equal(nextTemplatePackId(dir), 'my-pet-4');
  } finally {
    rm(dir);
  }
});

test('createTemplatePack：复制 example，改 id/name、去掉 $schema，assets/sprites 都在，registry 认它', () => {
  const dir = tmp();
  try {
    const userDir = path.join(dir, 'pet-packs');
    const r1 = createTemplatePack({ userDir });
    assert.equal(r1.id, 'my-pet');
    assert.equal(r1.dir, path.join(userDir, 'my-pet'));
    const json = JSON.parse(fs.readFileSync(path.join(r1.dir, 'pet.json'), 'utf8'));
    const ex = JSON.parse(fs.readFileSync(path.join(BUILTIN_PACKS_DIR, 'example', 'pet.json'), 'utf8'));
    assert.equal(json.id, 'my-pet');
    assert.equal(json.name, '我的形象（改改看）');
    assert.equal(json.$schema, undefined);
    assert.equal(json.layers.base, ex.layers.base);
    assert.ok(fs.existsSync(path.join(r1.dir, 'assets', 'base.png')));
    assert.ok(fs.existsSync(path.join(r1.dir, 'sprites', 'base.png')));
    const d = createPetPackRegistry({ userDir }).diagnostics();
    assert.equal(d.counts.user, 1);
    assert.equal(d.counts.invalid, 0);
    assert.ok(d.packs.some((p) => p.id === 'my-pet' && p.source === 'user'));
  } finally {
    rm(dir);
  }
});

test('createTemplatePack：不覆盖已有目录，已有 my-pet / my-pet-2 就出 my-pet-3', () => {
  const dir = tmp();
  try {
    const userDir = path.join(dir, 'pet-packs');
    fs.mkdirSync(path.join(userDir, 'my-pet'), { recursive: true });
    fs.writeFileSync(path.join(userDir, 'my-pet', 'pet.json'), 'MARK');
    fs.mkdirSync(path.join(userDir, 'my-pet-2'), { recursive: true });
    const r = createTemplatePack({ userDir });
    assert.equal(r.id, 'my-pet-3');
    assert.equal(fs.readFileSync(path.join(userDir, 'my-pet', 'pet.json'), 'utf8'), 'MARK');
    assert.ok(fs.existsSync(path.join(userDir, 'my-pet-2')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, 'pet.json'), 'utf8')).id, 'my-pet-3');
  } finally {
    rm(dir);
  }
});

test('createTemplatePack：找不到 example 中文报错，不残留新目录', () => {
  const dir = tmp();
  try {
    const userDir = path.join(dir, 'pet-packs');
    const emptyBuiltin = path.join(dir, 'builtin');
    fs.mkdirSync(emptyBuiltin, { recursive: true });
    assert.throws(() => createTemplatePack({ userDir, builtinDir: emptyBuiltin }), /找不到内置示例形象包/);
    assert.equal(fs.existsSync(path.join(userDir, 'my-pet')), false);
  } finally {
    rm(dir);
  }
});

test('openPacksDir：spawn explorer.exe；非 Windows / 相对路径 / spawn 失败都给中文错误', () => {
  const dir = tmp();
  try {
    const calls = [];
    const fake = (cmd, args, opt) => {
      calls.push([cmd, args, opt]);
      return { on() {}, unref() {} };
    };
    const target = path.join(dir, 'pets');
    const out = openPacksDir(target, { spawn: fake, platform: 'win32' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'explorer.exe');
    assert.deepEqual(calls[0][1], [target]);
    assert.equal(calls[0][2].detached, true);
    assert.equal(out.dir, target);
    assert.ok(fs.existsSync(target));
    assert.throws(() => openPacksDir(target, { spawn: fake, platform: 'linux' }), /不是 Windows/);
    assert.throws(() => openPacksDir('relative/x', { spawn: fake, platform: 'win32' }), /不是绝对路径/);
    assert.throws(() => openPacksDir(target, { spawn: () => { throw new Error('boom'); }, platform: 'win32' }), /打不开形象包目录：boom/);
  } finally {
    rm(dir);
  }
});

test('handleApi：template 两次出 my-pet / my-pet-2 且马上可见；open-dir 只开用户包目录（忽略请求里的 path）', async () => {
  const { app, cleanup } = makeApp();
  try {
    const r1 = await handleApi({ app, method: 'POST', url: new URL('http://x/api/pet/packs/template'), body: {} });
    const r2 = await handleApi({ app, method: 'POST', url: new URL('http://x/api/pet/packs/template'), body: {} });
    assert.equal(r1.id, 'my-pet');
    assert.equal(r2.id, 'my-pet-2');
    assert.ok(fs.existsSync(path.join(r1.dir, 'pet.json')));
    const diag = await handleApi({ app, method: 'GET', url: new URL('http://x/api/pet/packs') });
    assert.equal(diag.counts.user, 2);
    assert.equal(diag.counts.invalid, 0);
    assert.ok(diag.packs.some((p) => p.id === 'my-pet-2' && p.source === 'user'));
    const calls = [];
    const fake = (cmd, args) => {
      calls.push([cmd, args]);
      return { on() {}, unref() {} };
    };
    const opened = await handleApi({
      app,
      method: 'POST',
      url: new URL('http://x/api/pet/packs/open-dir'),
      body: { dir: 'C:\\Windows', path: 'C:\\Windows' },
      spawn: fake,
      platform: 'win32',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'explorer.exe');
    assert.deepEqual(calls[0][1], [diag.dirs.user]);
    assert.equal(opened.dir, diag.dirs.user);
  } finally {
    cleanup();
  }
});
