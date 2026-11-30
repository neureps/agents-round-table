// 세션 보관(구조 개선 9번 3단계): 오래 쓰지 않은 세션과 그 전달·이벤트·대화 스트림을 압축 묶음(gzip JSONL)으로 옮기고, 묶음을 다시 읽어 행 수·해시를 대조한 뒤에만 DB에서 뺀다.
// 이 모듈은 라이브러리다(테스트가 직접 부른다). 명령은 scripts/archive-sessions.mjs. 서버가 떠 있는 동안 DB에 쓰지 않도록 명령이 daemon.lock을 잡는다.
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync, readFileSync, renameSync, existsSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { Fault } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

export const BUNDLE_FILES = Object.freeze(['sessions', 'deliveries', 'events', 'stream_events']);
const sha = buffer => createHash('sha256').update(buffer).digest('hex');
const jsonl = rows => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
const parseJsonl = buffer => gunzipSync(buffer).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

// 보관 위치: ROUNDTABLE_ARCHIVE_DIR(local.env)가 있으면 그것, 없으면 데이터 폴더 안 archive/sessions. 설정한 위치가 지금 없으면(외장 미연결 등) 기본 위치로 바꾸지 않고 건너뛴다.
export function resolveArchiveDir({ env = process.env, dataDir }) {
  const configured = String(env.ROUNDTABLE_ARCHIVE_DIR || '').trim();
  const dir = configured || path.join(dataDir, 'archive', 'sessions');
  return { dir, configured: Boolean(configured), available: configured ? existsSync(configured) : true };
}

// 옮길 행을 모은다(읽기만): 세션 행, 그 세션의 전달, 그 세션·전달을 가리키는 이벤트, 전달의 대화 스트림. 목표(runs) 행은 옮기지 않는다.
export function collectRows(store, ids) {
  const idSet = new Set(ids), sessions = store.all('sessions').filter(s => idSet.has(s.id));
  const deliveries = store.all('deliveries').filter(d => idSet.has(d.sessionId)), deliveryIds = new Set(deliveries.map(d => d.id));
  const events = store.db.prepare('SELECT seq, at, kind, data FROM events').all().filter(e => { try { const data = JSON.parse(e.data);return idSet.has(data.sessionId) || deliveryIds.has(data.deliveryId); } catch { return false; } });
  const stream = [];
  if (store.streamDb) for (const id of deliveryIds) for (const row of store.streamDb.prepare('SELECT id, delivery_id, at, data FROM stream_events WHERE delivery_id=? ORDER BY id').all(String(id))) stream.push({ ...row });
  return { sessions, deliveries, events: events.map(e => ({ ...e })), stream_events: stream };
}

// 묶음을 쓴다: 임시 폴더에 쓰고 다시 읽어 대조한 뒤 이름을 바꿔 확정한다. 돌려주는 값: { dir, manifest }.
export function writeBundle(archiveDir, rows, meta = {}) {
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const stamp = new Date(meta.at ?? Date.now()).toISOString().replace(/[:.]/g, '-'), name = `sessions-${stamp}`, tmp = path.join(archiveDir, `.${name}.partial`), final = path.join(archiveDir, name);
  if (existsSync(final)) throw new Fault(m('srverrors.archive.exists', name), 409);
  rmSync(tmp, { recursive: true, force: true });mkdirSync(tmp, { mode: 0o700 });
  const files = {};
  for (const key of BUNDLE_FILES) {
    const buffer = gzipSync(jsonl(rows[key] ?? []));
    writeFileSync(path.join(tmp, `${key}.jsonl.gz`), buffer, { mode: 0o600 });
    files[key] = { file: `${key}.jsonl.gz`, rows: (rows[key] ?? []).length, bytes: buffer.length, sha256: sha(buffer) };
  }
  const manifest = { format: 'roundtable-session-archive@1', name, at: meta.at ?? Date.now(), days: meta.days ?? null, appVersion: meta.appVersion ?? null, sessionIds: rows.sessions.map(s => s.id), files };
  writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify(manifest, null, 1), { mode: 0o600 });
  writeFileSync(path.join(tmp, 'README.txt'), `Agent Roundtable 세션 보관 묶음 (${name})\n복원: node scripts/archive-sessions.mjs --restore "<이 폴더>"  (서버를 멈춘 상태에서, 같은 id의 행이 이미 있으면 건너뜁니다)\n검증: MANIFEST.json의 파일별 sha256·행 수와 같아야 합니다.\n`, { mode: 0o600 });
  verifyBundle(tmp, { expectRows: rows });      // 쓴 직후 다시 읽어 대조(어긋나면 던지고 확정하지 않는다)
  renameSync(tmp, final);
  return { dir: final, manifest };
}

// 묶음을 다시 읽어 파일 해시·행 수가 매니페스트와 같은지 보고(그리고 expectRows가 있으면 원래 행 수와도) 읽은 행을 돌려준다. 어긋나면 던진다.
export function verifyBundle(dir, { expectRows = null } = {}) {
  const manifest = JSON.parse(readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8')), out = {};
  if (manifest.format !== 'roundtable-session-archive@1') throw new Fault(m('srverrors.archive.format'));
  for (const key of BUNDLE_FILES) {
    const info = manifest.files[key], buffer = readFileSync(path.join(dir, info.file));
    if (sha(buffer) !== info.sha256 || buffer.length !== info.bytes) throw new Fault(m('srverrors.archive.hash', key));
    const rows = parseJsonl(buffer);
    if (rows.length !== info.rows) throw new Fault(m('srverrors.archive.rows', key, rows.length, info.rows));
    if (expectRows && rows.length !== (expectRows[key] ?? []).length) throw new Fault(m('srverrors.archive.original', key));
    out[key] = rows;
  }
  return { manifest, rows: out };
}

// 대조가 끝난 뒤에만 부른다: 한 트랜잭션으로 내장 행을 지운다(세션·전달은 store.purge가 대화 스트림까지 지움). 지운 개수를 돌려준다.
export function deleteArchived(store, rows) {
  let removed = { sessions: 0, deliveries: 0, events: 0 };
  store.transaction(() => {
    for (const d of rows.deliveries) { store.purge('deliveries', d.id);removed.deliveries++; }
    for (const s of rows.sessions) { store.purge('sessions', s.id);removed.sessions++; }
    const remove = store.db.prepare('DELETE FROM events WHERE seq=?');
    for (const e of rows.events) { remove.run(e.seq);removed.events++; }
  });
  return removed;
}

// 복원: 매니페스트 해시를 검증한 뒤 같은 id가 없는 행만 되살린다(이미 있으면 건너뜀). 서버가 꺼져 있을 때만 쓴다. 돌려주는 값: 테이블별 되살린 수·건너뛴 수.
export function restoreBundle(store, dir) {
  const { rows } = verifyBundle(dir), result = { restored: { sessions: 0, deliveries: 0, events: 0, stream_events: 0 }, skipped: { sessions: 0, deliveries: 0, events: 0, stream_events: 0 } };
  store.transaction(() => {
    for (const s of rows.sessions) { if (store.get('sessions', s.id)) result.skipped.sessions++; else { store.put('sessions', s);result.restored.sessions++; } }
    for (const d of rows.deliveries) { if (store.get('deliveries', d.id)) result.skipped.deliveries++; else { store.put('deliveries', d);result.restored.deliveries++; } }
    const insert = store.db.prepare('INSERT OR IGNORE INTO events (seq, at, kind, data) VALUES (?,?,?,?)');
    for (const e of rows.events) { const r = insert.run(e.seq, e.at, e.kind, e.data);if (Number(r.changes)) result.restored.events++; else result.skipped.events++; }
  });
  if (store.streamDb) for (const row of rows.stream_events) {
    const r = store.streamDb.prepare('INSERT OR IGNORE INTO stream_events (id, delivery_id, at, data) VALUES (?,?,?,?)').run(row.id, row.delivery_id, row.at, row.data);
    if (Number(r.changes)) result.restored.stream_events++; else result.skipped.stream_events++;
  }
  return result;
}
export const listBundles = archiveDir => (existsSync(archiveDir) ? readdirSync(archiveDir).filter(n => /^sessions-/.test(n)).sort() : []);
