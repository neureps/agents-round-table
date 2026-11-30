// 표시 전용 DB의 시작 실패는 주 DB와 격리한다. 손상이 확실할 때만 원본과 sidecar를 보존하고 한 번 재생성한다.
import { DatabaseSync } from 'node:sqlite';
import { closeSync, lstatSync, mkdirSync, openSync, readSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const paths = file => [file, `${file}-wal`, `${file}-shm`];
const stat = file => {
  try { return lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
function inspect(file) {
  for (const candidate of paths(file)) {
    const info = stat(candidate);
    if (info?.isSymbolicLink()) throw new Error('대화 DB의 심볼릭 링크는 허용하지 않습니다.');
    if (info && candidate !== file && !info.isFile()) throw new Error('대화 DB sidecar가 일반 파일이 아닙니다.');
  }
  const info = stat(file);
  if (!info && paths(file).slice(1).some(candidate => stat(candidate)))
    throw Object.assign(new Error('본체 없는 대화 DB WAL/SHM을 먼저 보존합니다.'), { corrupt: true });
  if (info?.isDirectory()) throw Object.assign(new Error('대화 DB 경로가 디렉터리입니다.'), { corrupt: true });
  if (info && !info.isFile()) throw new Error('대화 DB가 일반 파일이 아닙니다.');
  if (!info?.size) return;
  // 손상된 파일은 SQLite가 sidecar를 건드리기 전에 판별한다. 빈 파일은 SQLite의 정상 새 DB다.
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(16);
    const size = readSync(fd, header, 0, 16, 0);
    if (size !== 16 || header.toString('binary') !== 'SQLite format 3\0')
      throw Object.assign(new Error('대화 DB 헤더가 손상됐습니다.'), { corrupt: true });
  } finally { closeSync(fd); }
}
export function openStreamDb(file, keepPrivate, rename = renameSync) {
  const diagnostics = [];
  const note = error => diagnostics.push(`대화 DB: ${String(error?.message ?? error).slice(0, 240)}`);
  const open = () => {
    let db;
    try {
      if (file !== ':memory:') inspect(file);
      keepPrivate(file);
      db = new DatabaseSync(file);
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS stream_events (id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS stream_events_delivery ON stream_events (delivery_id, id);`);
      keepPrivate(file);      // 새 WAL/SHM도 0600. 여기서 실패해도 열린 연결은 닫는다.
      return db;
    } catch (error) {
      try { db?.close(); } catch (closeError) { note(closeError); }
      throw error;
    }
  };
  try { return { db: open(), diagnostics }; } catch (error) {
    note(error);
    // SQLITE_CORRUPT(11), SQLITE_NOTADB(26)만 복구한다. 잠금·권한·I/O·schema 오류는 원본을 옮기지 않는다.
    if (file === ':memory:' || !(error.corrupt || [11, 26].includes(error.errcode & 255))) return { db: null, diagnostics };
  }
  try {
    // 링크를 다시 확인한다. 일부 이동이 실패하면 이미 보존한 파일과 남은 원본을 그대로 두고 새 DB는 열지 않는다.
    for (const candidate of paths(file)) if (stat(candidate)?.isSymbolicLink()) throw new Error('대화 DB 복구 중 링크를 발견했습니다.');
    const preserved = `${file}.broken-${Date.now()}-${randomUUID()}`;
    mkdirSync(preserved, { mode: 0o700 });
    diagnostics.push(`대화 DB 원본 보존 경로: ${preserved}`);
    for (const candidate of paths(file)) if (stat(candidate)) rename(candidate, path.join(preserved, path.basename(candidate)));
    return { db: open(), diagnostics };
  } catch (error) {
    note(error);
    return { db: null, diagnostics };
  }
}
