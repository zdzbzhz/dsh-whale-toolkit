/**
 * 桌面桌宠窗口（Tauri）：从 DSH 里拉起/关闭 whale-pet-window.exe。
 * 窗口程序路径不写死：环境变量 WHALE_PET_WINDOW_EXE > config.pet.windowExe。
 * 窗口参数：--server <DSH origin> --follow <会话 id>；
 * 前端据此连 <server>/dsh-whale-toolkit/pet/stream?follow=<id>（找不到时试 dsh-guizhou）。
 * 同一时间只留一个窗口：再点「显示」先关旧的再开新的。
 * 进程记录在 <dataDir>/pet-desktop.json，host 重启后也能关掉之前开的窗口。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const STATE_FILE = 'pet-desktop.json';
const SID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

/** 窗口程序路径：环境变量 WHALE_PET_WINDOW_EXE > config.pet.windowExe。 */
export function windowExePath(app, env = process.env) {
  const fromEnv = String(env.WHALE_PET_WINDOW_EXE || '').trim();
  if (fromEnv) return fromEnv;
  const fromCfg = String(app?.config?.pet?.windowExe || '').trim();
  if (fromCfg) return fromCfg;
  return '';
}

/** 只接受本机回环地址的 http(s) origin；其它一律返回 ''。 */
export function normalizeDesktopServer(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const host = u.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return '';
  return u.origin;
}

function statePath(dataDir) {
  return path.join(dataDir, STATE_FILE);
}

function readState(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(dataDir, state) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(statePath(dataDir), JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* 记不下来不影响窗口 */
  }
}

function clearState(dataDir) {
  try {
    fs.rmSync(statePath(dataDir), { force: true });
  } catch {
    /* ignore */
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

/** 关掉一个进程：先 process.kill，Windows 上没死再用 taskkill /T /F。 */
export function killPid(pid) {
  const n = Number(pid);
  if (!pidAlive(n)) return false;
  try {
    process.kill(n);
  } catch {
    /* ignore */
  }
  if (pidAlive(n) && process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* ignore */
    }
  }
  return !pidAlive(n);
}

/** 打开（或重开）桌面桌宠窗口。 */
export function openPetDesktop({ app, sessionId, server, fallbackServer, env = process.env, spawnFn = spawn } = {}) {
  const sid = String(sessionId || '').trim();
  if (sid && !SID_RE.test(sid)) throw new Error('会话 id 不合法');
  const srv = normalizeDesktopServer(server) || normalizeDesktopServer(fallbackServer);
  if (!srv) throw new Error('缺少可用的 DSH 地址（需要本机 http://127.0.0.1:端口）');
  const exe = windowExePath(app, env);
  if (!exe) throw new Error('桌面桌宠窗口程序未配置：设置环境变量 WHALE_PET_WINDOW_EXE（或 config.pet.windowExe）');
  if (!fs.existsSync(exe)) throw new Error('桌面桌宠窗口程序不存在：' + exe);
  const dataDir = app?.dataDir || '';

  const prev = dataDir ? readState(dataDir) : {};
  if (prev.pid) killPid(prev.pid);

  const args = ['--server', srv];
  if (sid) args.push('--follow', sid);
  let child;
  try {
    child = spawnFn(exe, args, { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false });
  } catch (error) {
    throw new Error('启动桌面桌宠失败：' + (error?.message ?? error));
  }
  if (child && typeof child.on === 'function') {
    child.on('error', () => {
      /* 启动失败不崩 host；状态查询会显示没在跑 */
    });
  }
  if (child && typeof child.unref === 'function') child.unref();
  const pid = child && child.pid ? Number(child.pid) : 0;
  if (!pid) throw new Error('启动桌面桌宠失败：拿不到进程号');

  const state = { pid, exe, server: srv, sessionId: sid, startedAt: Date.now() };
  if (dataDir) writeState(dataDir, state);
  if (child && typeof child.on === 'function') {
    child.on('exit', () => {
      const cur = dataDir ? readState(dataDir) : {};
      if (cur.pid === pid) clearState(dataDir);
    });
  }
  return { running: true, ...state };
}

/** 关掉桌面桌宠窗口（没开也无所谓）。 */
export function closePetDesktop({ app } = {}) {
  const dataDir = app?.dataDir || '';
  const st = dataDir ? readState(dataDir) : {};
  const pid = Number(st.pid) || 0;
  const closed = pid ? killPid(pid) : false;
  if (dataDir) clearState(dataDir);
  return { running: false, closed, pid: closed ? pid : 0 };
}

/** 窗口现在开着没有。 */
export function petDesktopStatus({ app } = {}) {
  const dataDir = app?.dataDir || '';
  const st = dataDir ? readState(dataDir) : {};
  const pid = Number(st.pid) || 0;
  const running = !!pid && pidAlive(pid);
  return { running, pid: running ? pid : 0, server: st.server || '', sessionId: st.sessionId || '' };
}
