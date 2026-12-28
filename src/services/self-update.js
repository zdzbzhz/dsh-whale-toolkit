/**
 * 自更新：check() 比较本地 package.json 与远端版本；run() 按 mode 执行（none 只给指引 / git / command）。
 * 只在用户点按钮时执行 run()；模型只能 check。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { truncate } from '../util/text.js';
import { readJson } from '../util/fsx.js';

export class SelfUpdateService {
  constructor({ root, config = {}, logger = null, fetchImpl = null }) {
    this.root = root;
    this.config = { enabled: true, mode: 'none', repo: '', checkUrl: '', command: '', timeoutMs: 60000, ...config };
    this.logger = logger;
    this.fetch = fetchImpl;
  }

  current() {
    try {
      const pkg = readJson(path.join(this.root, 'package.json'), null);
      if (!pkg || typeof pkg !== 'object') throw new Error('package.json 读不到');
      return {
        name: String(pkg.name || 'dsh-whale-toolkit'),
        version: String(pkg.version || '0.0.0'),
        repository: typeof pkg.repository === 'string' ? pkg.repository : String(pkg.repository?.url || ''),
        homepage: String(pkg.homepage || ''),
      };
    } catch {
      return { name: 'dsh-whale-toolkit', version: 'unknown', repository: '', homepage: '' };
    }
  }

  async check() {
    const cur = this.current();
    if (this.config.enabled === false) return { ok: false, current: cur.version, message: '自更新已关闭' };
    let url = String(this.config.checkUrl || '');
    if (!url && this.config.repo) {
      const m = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(String(this.config.repo));
      if (m) url = `https://api.github.com/repos/${m[1]}/${m[2]}/releases/latest`;
    }
    if (!url) {
      return {
        ok: true,
        current: cur.version,
        latest: cur.version,
        hasUpdate: false,
        message: '没有配置 selfUpdate.checkUrl / repo，无法在线查新版；请在 DSH 的 Plugins 页更新或重新安装本插件。',
        instructions: 'Plugins → Add plugin → 选择本插件目录（或重新 install_bundle）',
      };
    }
    if (typeof this.fetch !== 'function') return { ok: false, current: cur.version, message: '当前运行环境没有 fetch' };
    try {
      const res = await this.fetch(url, {
        headers: { 'user-agent': 'dsh-whale-toolkit', accept: 'application/json' },
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
      });
      if (!res || !res.ok) return { ok: false, current: cur.version, message: `检查失败：HTTP ${res ? res.status : '?'}` };
      const json = await res.json();
      const latest = String(json.version ?? json.tag_name ?? json.name ?? '').replace(/^v/i, '');
      const hasUpdate = !!latest && compareVersions(latest, cur.version) > 0;
      return {
        ok: true,
        current: cur.version,
        latest: latest || cur.version,
        hasUpdate,
        url: json.html_url || json.url || url,
        notes: truncate(String(json.body ?? json.notes ?? ''), 500),
        message: hasUpdate ? `有新版 ${latest}` : '已是最新',
      };
    } catch (error) {
      return { ok: false, current: cur.version, message: `检查失败：${error?.message ?? error}` };
    }
  }

  async run() {
    const cfg = this.config;
    if (cfg.enabled === false) return { ok: false, message: '自更新已关闭' };
    const timeout = Math.max(1000, Number(cfg.timeoutMs) || 60000);
    if (cfg.mode === 'git') return spawnProcess('git', ['-C', this.root, 'pull', '--ff-only'], this.root, timeout);
    if (cfg.mode === 'command') {
      const command = String(cfg.command || '').trim();
      if (!command) return { ok: false, message: 'selfUpdate.mode=command 但没有配 selfUpdate.command' };
      const file = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
      const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
      return spawnProcess(file, args, this.root, timeout);
    }
    return {
      ok: false,
      message: 'mode=none：不在插件内自动更新。请在 DSH 的 Plugins 页更新/重装，或把 selfUpdate.mode 设为 git / command。',
      instructions: 'Plugins → Add plugin → 选择本插件目录（或重新 install_bundle）；更新后重启 DSH。',
    };
  }
}

function spawnProcess(file, args, cwd, timeout) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        const output = truncate(`${stdout || ''}${stderr || ''}`.trim(), 2000);
        if (error) resolve({ ok: false, message: error.killed ? `超时（${timeout}ms）` : String(error.message || error), output });
        else resolve({ ok: true, message: '更新命令已完成（如需生效请重启 DSH）', output });
      });
    } catch (error) {
      resolve({ ok: false, message: String(error?.message ?? error), output: '' });
    }
  });
}

/** 简化 semver 比较：a>b → 1，a<b → -1，相等 → 0（忽略 v 前缀与 prerelease）。 */
export function compareVersions(a, b) {
  const parts = (v) =>
    String(v ?? '')
      .replace(/^v/i, '')
      .split(/[+-]/)[0]
      .split('.')
      .map((n) => Number(n) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}
