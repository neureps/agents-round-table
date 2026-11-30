#!/usr/bin/env node
// 세션 보관 명령(구조 개선 9번 3단계). 기본은 dry-run(아무것도 옮기거나 지우지 않고 후보와 행 수만 보여 준다). --apply가 있어야 옮기고 지운다.
//   node scripts/archive-sessions.mjs [--data-dir <폴더>] [--archive-dir <폴더>] [--days 30]            # dry-run
//   node scripts/archive-sessions.mjs --apply [...]                                                   # 보관 + 대조 + 삭제(서버를 멈춘 상태에서만)
//   node scripts/archive-sessions.mjs --restore <묶음 폴더> [--data-dir <폴더>]                          # 복원(서버를 멈춘 상태에서만)
// 보관 위치: --archive-dir > ROUNDTABLE_ARCHIVE_DIR(local.env 포함) > <데이터 폴더>/archive/sessions. 설정한 위치가 없으면(외장 미연결 등) 기본 위치로 바꾸지 않고 이번 정리만 건너뛴다(기록만 남기고 아무것도 지우지 않는다).
// 지우기 전 순서: DB 전체 백업 → 묶음 쓰기 → 다시 읽어 행 수·해시 대조 → 한 트랜잭션 삭제 → integrity_check. 서버가 떠 있으면(daemon.lock이 있으면) 쓰지 않는다. VACUUM은 하지 않는다(서버를 멈춘 시간에 따로).
// 후보: 마지막 사용 뒤 N일(기본 30)이 지나고 아무도 참조하지 않는 세션(열린 목표·진행·대기 전달·카드·프로젝트 역할·지금의 대화 연결은 날짜와 무관하게 제외).
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, mkdir, open, unlink, appendFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { sessionRetentionCandidates } from '../src/goals/session-retention.js';
import { collectRows, writeBundle, verifyBundle, deleteArchived, restoreBundle, resolveArchiveDir } from '../src/goals/session-archive.js';
import { readFileSync } from 'node:fs';

const arg = (name, fallback = null) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const flag = name => process.argv.includes(name);
const here = path.dirname(fileURLToPath(import.meta.url));
// local.env(ROUNDTABLE_ENV_FILE, 기본 ~/.config/agent-roundtable/local.env)의 KEY=VALUE를 읽는다. 이미 정해진 환경변수가 우선이다(local-env.sh와 같은 규칙).
try {
  for (const line of readFileSync(process.env.ROUNDTABLE_ENV_FILE || path.join(os.homedir(), '.config/agent-roundtable/local.env'), 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* 설정 파일이 없으면 기본값 */ }
const dataDir = arg('--data-dir') || process.env.ROUNDTABLE_DATA_DIR || path.join(os.homedir(), 'Library/Application Support/AgentRoundtable');
const days = Number(arg('--days', 30)), apply = flag('--apply'), restore = arg('--restore');
const say = text => console.log(text);
const log = line => appendFile(path.join(dataDir, 'archive-sessions.log'), `${new Date().toISOString()} ${line}\n`).catch(() => {});
const withLock = async fn => {      // 서버와 같은 daemon.lock: 서버가 떠 있으면 쓰지 않는다
  const lockFile = path.join(dataDir, 'daemon.lock');
  let lock;try { lock = await open(lockFile, 'wx', 0o600); } catch { say('중단: 서버가 실행 중이거나 daemon.lock이 남아 있습니다. 서버를 멈춘 뒤 다시 하세요. 아무것도 바꾸지 않았습니다.'); process.exit(3); }
  try { return await fn(); } finally { await lock.close();await unlink(lockFile).catch(() => {}); }
};

if (restore) {
  await withLock(async () => {
    const store = new Store(path.join(dataDir, 'roundtable.sqlite'));
    try { const result = restoreBundle(store, path.resolve(restore));say(JSON.stringify(result));log(`restore ${path.basename(restore)} ${JSON.stringify(result.restored)}`); } finally { store.close(); }
  });
  process.exit(0);
}

// ① 후보 계산은 읽기 전용 사본에서(서버를 건드리지 않는다)
const work = await mkdtemp(path.join(os.tmpdir(), 'rt-sessarch-')), copy = path.join(work, 'roundtable.sqlite');
let candidates = [];
{
  const live = new DatabaseSync(path.join(dataDir, 'roundtable.sqlite'), { readOnly: true });
  try { live.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`); } finally { live.close(); }
  const store = new Store(copy), adapters = new CliAdapters();adapters.deliver = async () => { throw new Error('no model calls'); };
  await mkdir(path.join(work, 'data'));const engine = new Engine(store, { adapters });engine.dataDir = path.join(work, 'data');
  try { candidates = sessionRetentionCandidates(engine, { days }); const rows = collectRows(store, candidates.map(c => c.id));
    say(JSON.stringify({ days, candidates: candidates.length, rows: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.length])) })); }
  finally { await engine.shutdown().catch(() => {});store.close();await rm(work, { recursive: true, force: true }); }
}
if (!apply || !candidates.length) { say(apply ? '후보가 없어 할 일이 없습니다.' : 'dry-run입니다(--apply가 있어야 옮기고 지웁니다).'); process.exit(0); }

const target = resolveArchiveDir({ env: process.env, dataDir });
if (!target.available) { say(`건너뜀: 설정한 보관 위치가 없습니다(${target.dir}). 외장이 연결돼 있지 않을 수 있습니다. 아무것도 지우지 않았습니다.`);log(`skipped: archive dir missing ${target.dir}`);process.exit(0); }
await withLock(async () => {
  const backup = execFileSync(process.execPath, [path.join(here, 'backup-db.mjs'), dataDir, 'a7c41e5'], { encoding: 'utf8' }).trim().split('\n').at(-1);
  if (!backup.startsWith('BACKUP ')) { say(`중단: DB 백업을 만들지 못했습니다(${backup}). 아무것도 지우지 않았습니다.`);process.exit(4); }
  const store = new Store(path.join(dataDir, 'roundtable.sqlite'));
  try {
    const rows = collectRows(store, candidates.map(c => c.id));
    const { dir, manifest } = writeBundle(target.dir, rows, { days, appVersion: process.env.npm_package_version ?? null });
    verifyBundle(dir, { expectRows: rows });      // 확정된 묶음을 한 번 더 읽어 대조
    const removed = deleteArchived(store, rows);
    const check = store.db.prepare('PRAGMA integrity_check').get().integrity_check;
    say(JSON.stringify({ bundle: dir, removed, integrity: check, backup: backup.slice(7) }));log(`archived ${path.basename(dir)} ${JSON.stringify(removed)} integrity=${check}`);
    if (check !== 'ok') { say('경고: integrity_check가 ok가 아닙니다. 백업으로 복구를 검토하세요.');process.exit(5); }
  } finally { store.close(); }
});
