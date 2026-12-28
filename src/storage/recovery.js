/**
 * 数据库坏档恢复与一致性备份。
 * 打开前 quick_check；坏了就隔离成 .corrupt-*，再从最新备份复制回来；没有备份就建空库。
 * 备份用 VACUUM INTO，按数量轮换。
 */
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from './db.js';
import { ensureDir } from '../util/fsx.js';

const BACKUP_NAME = /^guizhou-\d{8}-\d{6}(?:-\d+)?\.sqlite$/;

export function listDbBackups(backupDir) {
  try {
    return fs
      .readdirSync(backupDir)
      .filter((name) => BACKUP_NAME.test(name))
      .sort()
      .reverse()
      .map((name) => path.join(backupDir, name));
  } catch {
    return [];
  }
}

function stampNow() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
}

/** 把坏掉的主库及其 -wal/-shm 挪到 .corrupt-<时间>，挪不动就删。 */
function setAside(file) {
  const tag = stampNow();
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${file}${suffix}`;
    try {
      if (fs.existsSync(src)) fs.renameSync(src, `${file}.corrupt-${tag}${suffix}`);
    } catch {
      try {
        if (fs.existsSync(src)) fs.rmSync(src, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/** 打开库：必要时隔离坏档并从备份恢复。返回 { db, recovered, quarantined }。
 *  readOnly=true：只读打开、不做任何隔离/恢复/建库写盘；库不存在或打不开时退回内存空库。 */
export function openDatabaseSafe({ file, backupDir, logger = null, readOnly = false }) {
  if (readOnly) {
    if (fs.existsSync(file)) {
      try {
        return { db: openDatabase(file, { readOnly: true }), recovered: null, quarantined: false };
      } catch (error) {
        logger?.warn?.(`[storage] 只读打开失败（${error?.message ?? error}），退回空库`);
      }
    }
    return { db: openDatabase(':memory:'), recovered: null, quarantined: false };
  }
  ensureDir(path.dirname(file));
  let quarantined = false;
  let recovered = null;
  if (fs.existsSync(file)) {
    try {
      const db = openDatabase(file);
      const check = db.quickCheck();
      if (check === 'ok') return { db, recovered: null, quarantined: false };
      logger?.warn?.(`[storage] 数据库自检失败（${check}），尝试从备份恢复`);
      try {
        db.close();
      } catch {
        /* ignore */
      }
    } catch (error) {
      logger?.warn?.(`[storage] 数据库打不开（${error?.message ?? error}），尝试从备份恢复`);
    }
    setAside(file);
    quarantined = true;
  }
  for (const candidate of listDbBackups(backupDir)) {
    try {
      fs.copyFileSync(candidate, file);
      const db = openDatabase(file);
      if (db.quickCheck() === 'ok') {
        recovered = candidate;
        logger?.info?.(`[storage] 已从备份恢复：${path.basename(candidate)}`);
        return { db, recovered, quarantined };
      }
      try {
        db.close();
      } catch {
        /* ignore */
      }
      fs.rmSync(file, { force: true });
    } catch {
      /* 换下一个备份 */
    }
  }
  const db = openDatabase(file);
  return { db, recovered, quarantined };
}

/** 做一份一致性快照并按 keep 轮换，返回备份文件路径。 */
export function backupDatabase(db, { backupDir, keep = 7 } = {}) {
  ensureDir(backupDir);
  const t = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${t.getFullYear()}${p2(t.getMonth() + 1)}${p2(t.getDate())}-${p2(t.getHours())}${p2(t.getMinutes())}${p2(t.getSeconds())}`;
  let target = path.join(backupDir, `guizhou-${stamp}.sqlite`);
  let suffix = 1;
  while (fs.existsSync(target)) target = path.join(backupDir, `guizhou-${stamp}-${suffix++}.sqlite`);
  db.backupTo(target);
  const keepCount = Math.max(1, Number(keep) || 7);
  for (const old of listDbBackups(backupDir).slice(keepCount)) {
    try {
      fs.rmSync(old, { force: true });
    } catch {
      /* ignore */
    }
  }
  return target;
}
