/**
 * 自更新：check() 比较本地 package.json 与远端版本；run() 按 mode 执行（none 只给指引 / git / command）。
 * 只在用户点按钮时执行 run()；模型只能 check。
 * 默认安全：默认 mode='none'，不动插件目录。git / command 会真的改插件目录，
 * 必须由调用方显式传 { confirm: true } 才执行；否则只返回 needsConfirm 的提示与风险说明。
 */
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

  async run(options = {}) {
    const cfg = this.config;
    if (cfg.enabled === false) return { ok: false, message: '自更新已关闭' };
    const mode = String(cfg.mode || 'none');
    if (mode === 'git' || mode === 'command') {
      // 这两种模式会真的改插件目录（git pull 覆盖文件 / 执行自定义命令），必须先明确确认
      if (options?.confirm !== true) {
        return {
          ok: false,
          needsConfirm: true,
          mode,
          message:
            mode === 'git'
              ? 'selfUpdate.mode=git 会对插件目录执行 git pull --ff-only，真的改动插件文件。确认执行请再调一次并带 confirm:true。'
              : 'selfUpdate.mode=command 会在插件目录执行 selfUpdate.command，真的改动插件目录/环境。确认执行请再调一次并带 confirm:true。',
          risk: '会改插件目录里的文件，可能导致当前版本被覆盖或与本地修改冲突；执行前请自行备份，更新后需重启 DSH 生效。',
          instructions: '不想改插件目录：把 selfUpdate.mode 改回 none，改用 DSH 的 Plugins 页更新/重装。',
        };
      }
      const timeout = Math.max(1000, Number(cfg.timeoutMs) || 60000);
      if (mode === 'git') {
        const res = await spawnProcess('git', ['-C', this.root, 'pull', '--ff-only'], this.root, timeout);
        return { ...res, mode };
      }
      const command = String(cfg.command || '').trim();
      if (!command) return { ok: false, mode, message: 'selfUpdate.mode=command 但没有配 selfUpdate.command' };
      const file = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
      const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
      const res = await spawnProcess(file, args, this.root, timeout);
      return { ...res, mode };
    }
    return {
      ok: false,
      mode: 'none',
      message: 'mode=none：不在插件内自动更新（不会动插件目录）。请在 DSH 的 Plugins 页更新/重装。',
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
