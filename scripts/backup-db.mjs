// 배포(roundtable-update.sh) 직전의 운영 DB 온라인 백업. 사용법: node scripts/backup-db.mjs <데이터 폴더(절대 경로)> <새 커밋 7자리>
// <데이터 폴더>/backups/pre-<커밋 7자리>-<YYYYMMDD-HHMMSS>.sqlite 를 SQLite 백업 API로 만든다(앱이 떠 있어도 WAL을 포함한 일관 스냅샷).
// 만든 뒤 integrity_check가 ok일 때만 성공이고, 아니면 만든 파일을 지우고 실패한다. journal-history 폴더도 같은 이름 뒤에 .journal-history로 복사한다.
// 폴더는 0700, 파일은 0600. DB가 없으면(앱을 한 번도 띄우지 않은 데이터 폴더) 건너뛴다(성공, "SKIP" 한 줄).
// 표준 출력의 마지막 줄: `BACKUP <경로>` 또는 `SKIP <이유>`. 종료 코드 0 성공·건너뜀, 1 실패. 복원은 자동으로 하지 않는다.
import { DatabaseSync, backup } from 'node:sqlite';
import { chmod, cp, lstat, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { terminalLanguage } from '../src/core/system-language.js';

const [dataDir, label] = process.argv.slice(2);
const language = terminalLanguage(), msg = (ko, en) => language === 'ko' ? ko : en;
const fail = message => { console.error(`${msg('백업 실패', 'Backup failed')}: ${message}`); process.exit(1); };
if (!dataDir || !path.isAbsolute(dataDir) || !/^[0-9a-f]{7}$/i.test(label || '')) fail(msg('사용법: backup-db.mjs <절대 경로 데이터 폴더> <커밋 7자리>', 'Usage: backup-db.mjs <absolute path of the data folder> <7 character commit>'));
const exists = file => stat(file).then(() => true, () => false);
const source = path.join(dataDir, 'roundtable.sqlite');
if (!(await exists(source))) {
  console.log(`SKIP ${msg('데이터베이스가 없어 백업을 건너뜁니다', 'There is no database, so the backup is skipped')}`);
  process.exit(0);
}
const pad = n => String(n).padStart(2, '0'), now = new Date();
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const dir = path.join(dataDir, 'backups');
try {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) fail(msg('backups가 폴더가 아닙니다(심볼릭 링크이거나 파일).', 'backups is not a folder (it is a symbolic link or a file).'));
  await chmod(dir, 0o700);
} catch (error) {
  fail(`${msg('백업 폴더를 만들지 못했습니다', 'Could not create the backup folder')}: ${error.message}`);
}
let out = path.join(dir, `pre-${label.toLowerCase()}-${stamp}.sqlite`);
for (let n = 2; await exists(out); n++) out = path.join(dir, `pre-${label.toLowerCase()}-${stamp}-${n}.sqlite`);
let db;
try {
  db = new DatabaseSync(source);
  db.exec('PRAGMA busy_timeout=5000');
  // 한 번에 전부 복사한다(기본은 100쪽씩 끊어 복사하는데, 서버가 그 사이에 쓰면 처음부터 다시 시작해 끝나지 않는다: 2026-11-24 배포가 1시간 넘게 멈춘 사고).
  await backup(db, out, { rate: 1 << 30 });
} catch (error) {
  await rm(out, { force: true });
  fail(`${msg('DB를 복사하지 못했습니다', 'Could not copy the database')}: ${error.message}`);
} finally {
  db?.close();
}
let copy, checkError = null;
try {
  await chmod(out, 0o600);
  copy = new DatabaseSync(out, { readOnly: true });
  const rows = copy.prepare('PRAGMA integrity_check').all();
  copy.close();
  copy = null;
  if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error(`integrity_check: ${JSON.stringify(rows).slice(0, 200)}`);
} catch (error) {
  checkError = error;      // fail()은 프로세스를 끝내므로 정리(finally)가 끝난 뒤에 부른다
} finally {
  try { copy?.close(); } catch { /* 이미 닫혔다 */ }
  for (const suffix of ['-shm', '-wal']) await rm(out + suffix, { force: true });      // 검사하려고 열 때 생긴 부속 파일은 성공·실패와 관계없이 남기지 않는다
}
if (checkError) {
  await rm(out, { force: true });
  fail(`${msg('백업 파일 검사에 실패해 지웠습니다', 'The backup file failed the check and was deleted')}: ${checkError.message}`);
}
// journal-history는 파일 묶음이라 통째로 복사한다(없으면 건너뜀). 폴더 0700·파일 0600.
const history = path.join(dataDir, 'journal-history');
const historyInfo = await lstat(history).catch(() => null);
if (historyInfo?.isSymbolicLink()) {
  console.error(msg('경고: journal-history가 심볼릭 링크라 복사하지 않았습니다(링크가 가리키는 폴더는 건드리지 않습니다).', 'Warning: journal-history is a symbolic link, so it was not copied (the folder the link points at is not touched).'));
} else if (historyInfo) {
  const target = `${out.slice(0, -'.sqlite'.length)}.journal-history`;
  try {
    // 안의 심볼릭 링크는 복사하지 않는다(링크가 가리키는 데이터 폴더 밖 파일을 끌어오거나 권한을 바꾸지 않게).
    await cp(history, target, { recursive: true, errorOnExist: true, filter: async source => !(await lstat(source)).isSymbolicLink() });
    const fix = async folder => {
      await chmod(folder, 0o700);
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) continue;      // 링크는 따라가지 않고 권한도 바꾸지 않는다
        if (entry.isDirectory()) await fix(full);
        else await chmod(full, 0o600);
      }
    };
    await fix(target);
  } catch (error) {
    await rm(out, { force: true });
    await rm(target, { recursive: true, force: true });
    fail(`${msg('journal-history를 복사하지 못했습니다', 'Could not copy journal-history')}: ${error.message}`);
  }
}
console.log(`BACKUP ${out}`);
