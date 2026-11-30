import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { id, check, Fault, msgError } from './util.js';
import { DECISION_META_KINDS, OUTSIDE_PATH_KINDS } from './meta-keys.js';
import { openStreamDb } from './stream-db.js';
import { deliveryTransitionAllowed } from './delivery-transitions.js';
import { m } from '../../public/i18n/index.js';

// 시험 전용: RT_RECORD_DELIVERY_TRANSITIONS=<파일>이면 전달 행이 저장될 때마다 「이전 상태→새 상태 (종류)」를 그 파일에 덧붙인다(구조 개선 1번: 전달 상태 전이 표를 실제 실행에서 모은다). 운영에서는 켜지 않는다.
const RECORD_TRANSITIONS = process.env.RT_RECORD_DELIVERY_TRANSITIONS || '';
const STRICT_TRANSITIONS = process.env.RT_STRICT_TRANSITIONS === '1';
function checkDeliveryTransition(from, to, kind) {
  if (from === to) return;
  if (RECORD_TRANSITIONS) { try { appendFileSync(RECORD_TRANSITIONS, `${from ?? 'none'}->${to ?? 'none'} ${kind ?? ''}\n`); } catch { /* 기록 실패는 무시 */ } }
  if (STRICT_TRANSITIONS && !deliveryTransitionAllowed(from, to)) throw new Error(`전달 상태 전이 표에 없는 전이: ${from ?? 'none'}->${to ?? 'none'} (${kind ?? ''})`);
}
// 행 캐시(구조 개선 6번): 읽기 범위(readScope) 안의 조회는 요청이 바뀌어도 파싱한 행을 재사용한다. 행은 얼려서 내주고(고치려 하면 오류), 그 테이블에 쓰기가 있으면 그 테이블 캐시를 버린다.
// 다른 프로세스가 DB에 썼는지는 `PRAGMA data_version`으로 확인해(syncExternal) 달라졌으면 통째로 버린다. RT_NO_ROW_CACHE=1이면 캐시 없이 옛 동작(범위 안 공유만).
const ROW_CACHE = process.env.RT_NO_ROW_CACHE !== '1';
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value);for (const key of Object.keys(value)) deepFreeze(value[key]); }
  return value;
}
const tables = new Set(['sessions', 'runs', 'deliveries', 'invites', 'meta', 'peers', 'projects', 'journal', 'journal_history']);

const indexed = { deliveries: ['status', 'runId', 'sessionId', 'projectId', 'quietUncertainOpen'], runs: ['status','projectId'], projects: ['autopilot.mode'], meta:['projectId','kind'] };
// 데이터베이스와 그 -wal·-shm 파일은 소유자만 읽고 쓴다(0600). 새 파일은 처음부터 0600으로 만들고 기존 파일은 고친다.
function keepPrivate(filename, chmod = chmodSync) {
  if (filename === ':memory:') return;
  if (!existsSync(filename)) closeSync(openSync(filename, 'a', 0o600));
  for (const file of [filename, `${filename}-wal`, `${filename}-shm`]) {
    if (!existsSync(file)) continue;
    try {
      chmod(file, 0o600);
    } catch (error) {
      if (['EPERM', 'EACCES'].includes(error.code)) throw msgError(m('srvother.db.chmod', file));
      throw error;
    }
  }
}
export class Store extends EventEmitter {
  static recovery = null;      // goals/startup.js가 등록하는 재시작 복구 처리기: (store, now, { id }) => void
  constructor(filename = ':memory:', { chmod, streamRename } = {}) {
    super();
    this.diagnostics = [];
    keepPrivate(filename, chmod);
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    check(version <= 4, m('srvother.db.version'));
    this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS peers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal_history (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      PRAGMA user_version=4; COMMIT;`);
    // 자주 찾는 필드의 식 인덱스. 기존 DB에도 안전하게 더해지고(이전 코드는 무시한다) 버전을 올리지 않는다.
    for (const [table, field] of Object.entries(indexed).flatMap(([table, fields]) => fields.map(field => [table, field]))) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${field.replace('.', '_')} ON ${table} (json_extract(data, '$.${field}'))`);
    }
    // 프로젝트 활동 조회용 식 인덱스(이벤트가 많아도 프로젝트·목표 기준으로 읽는다). 기존 DB에도 안전하게 더해진다.
    try {      // 깨진 JSON 행이 하나 있어도 서버 시작이 막히지 않게 한다(그 경우 인덱스 없이 동작하고 조회는 빈 목록으로 물러난다)
      this.db.exec("CREATE INDEX IF NOT EXISTS events_project ON events (json_extract(data, '$.projectId'))");
      this.db.exec("CREATE INDEX IF NOT EXISTS events_run ON events (json_extract(data, '$.runId'))");
    } catch (error) {
      this.diagnostics.push(`events 인덱스를 만들지 못했습니다(깨진 행이 있을 수 있습니다): ${String(error?.message ?? error).slice(0, 120)}`);      // 시작은 계속된다
    }
    // 현황창의 대화 항목은 별도 DB 파일(0600)에 둔다: 백업(roundtable.sqlite만 복사)에 들어가지 않고, 크기·지우기·VACUUM을 따로 관리한다.
    this.streamFile = filename === ':memory:' ? ':memory:' : `${filename.replace(/\.sqlite$/, '')}-stream.sqlite`;
    const stream = openStreamDb(this.streamFile, file => keepPrivate(file, chmod), streamRename);
    this.streamDb = stream.db;
    this.diagnostics.push(...stream.diagnostics);
    this.filename = filename;
    keepPrivate(filename, chmod);      // WAL 파일은 첫 쓰기 때 생기므로 열린 뒤에 한 번 더 맞춘다
    this.depth = 0;
    this.pending = [];
    this.commitCallbacks = [];
    this.commitBatches = [];
    this.publishingCommit = false;
    this.watched = new Set();
    this.writeCount = 0;      // 쓰기(행·삭제·이벤트)마다 오른다: 같은 값이면 DB 내용이 그대로라는 뜻이라 계산 결과를 잠깐 재사용할 수 있다
    this.rows = new Map();      // 행 캐시: 테이블 → { all, byId, where }
    this.tableVersions = new Map();this.epoch = 0;      // 테이블별 쓰기 횟수와 통째로 버린 횟수: 같은 값이면 그 테이블들의 내용이 그대로다(versionKey)
    this.dataVersion = this.readDataVersion();
    this.rowCacheStats = { hits: 0, misses: 0, flushes: 0 };
  }
  cacheOn() { return ROW_CACHE && !this.cacheSuspended; }
  readDataVersion() { try { return Number(this.db.prepare('PRAGMA data_version').get().data_version); } catch { return null; } }
  // 다른 연결(프로세스)이 이 DB에 쓰면 data_version이 바뀐다. 바뀌었으면 행 캐시를 통째로 버린다(tick마다·요청을 받을 때마다 부른다).
  syncExternal() {
    const now = this.readDataVersion();
    if (now !== this.dataVersion) { this.dataVersion = now;this.writeCount++;this.epoch++;this.rows.clear();this.rowCacheStats.flushes++;return true; }
    return false;
  }
  // 쓰기·삭제가 있었다: 그 테이블의 읽기 범위·행 캐시를 버린다.
  touch(table) { this.writeCount++;this.tableVersions.set(table, (this.tableVersions.get(table) || 0) + 1);this.scope?.delete(table);this.rows.delete(table); }
  // 이 테이블들이 마지막으로 읽힌 뒤 바뀌었는지 알아보는 키(요약처럼 비싼 계산 결과를 같은 키일 때만 재사용한다). 다른 프로세스의 쓰기·되돌림·지우기는 epoch를 올린다.
  versionKey(...tables) { return `${this.epoch}|${tables.map(t => this.tableVersions.get(t) || 0).join('.')}`; }
  cacheEntry(table) { let entry = this.rows.get(table);if (!entry) { entry = { all: null, byId: new Map(), where: new Map() };this.rows.set(table, entry); } return entry; }
  table(table) {
    if (!tables.has(table)) throw new Fault(m('srvother.db.table'));      // 자주 부르는 곳이라 실패할 때만 문장을 만든다
    return table;
  }
  // 고칠 행: 읽기 범위 안에서도 항상 새로 읽은(얼리지 않은) 복사본을 준다. 조회 중에 메모리에서 고쳐 계산하는 코드(예: 이어하기 목록 계산)가 쓴다.
  getFresh(table, key) {
    const row = this.db.prepare(`SELECT data FROM ${this.table(table)} WHERE id=?`).get(key);
    return row ? JSON.parse(row.data) : null;
  }
  // 읽기만 하는 곳을 위한 공유 조회: 읽기 범위 밖에서도 행 캐시를 쓰고 얼린 행을 준다(고치면 오류). 쓰기가 있으면 그 테이블 캐시는 버려지므로 get·all과 같은 신선도다. RT_NO_ROW_CACHE=1이면 그냥 get·all.
  peek(table, key) {
    if (!this.cacheOn()) return this.get(table, key);
    const entry = this.cacheEntry(this.table(table));
    if (entry.byId.has(key)) { this.rowCacheStats.hits++;return entry.byId.get(key); }
    const row = this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(key), value = row ? deepFreeze(JSON.parse(row.data)) : null;
    this.rowCacheStats.misses++;entry.byId.set(key, value);return value;
  }
  // 읽기만 하는 곳을 위한 where: 얼린 공유 행을 캐시에서(쓰기가 있으면 그 테이블 캐시는 버려진다). RT_NO_ROW_CACHE=1이면 그냥 where.
  peekWhere(table, field, values) {
    if (!this.cacheOn()) return this.where(table, field, values);
    if (!(indexed[this.table(table)] || []).includes(field)) throw new Fault(m('srvother.db.index'));
    const list = [].concat(values);
    if (!list.length) return [];
    const cache = this.cacheEntry(table), key = `${field}|${list.join('\u0000')}`, hit = cache.where.get(key);
    if (hit) { this.rowCacheStats.hits++;return hit.slice(); }
    const rows = this.db.prepare(`SELECT data FROM ${table} WHERE json_extract(data, '$.${field}') IN (${list.map(() => '?').join(',')}) ORDER BY rowid`).all(...list).map(row => deepFreeze(JSON.parse(row.data)));
    this.rowCacheStats.misses++;cache.where.set(key, rows);return rows.slice();
  }
  peekAll(table) {
    if (!this.cacheOn()) return this.all(table);
    const entry = this.cacheEntry(this.table(table));
    if (entry.all) { this.rowCacheStats.hits++;return entry.all.slice(); }
    const rows = this.db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(row => deepFreeze(JSON.parse(row.data)));
    this.rowCacheStats.misses++;entry.all = rows;return rows.slice();
  }
  // get은 읽기 범위 안에서도 항상 새 복사본이다(호출하는 쪽이 고쳐 쓰는 코드가 많아 얼려 공유하지 않는다: 합류 기기 상태(join.state)가 조회 중 만료를 고쳐 쓰다 얼림에 걸린 사고). 얼린 공유는 all·where·peek·peekAll만.
  get(table, key) {
    const row = this.db.prepare(`SELECT data FROM ${this.table(table)} WHERE id=?`).get(key);
    return row ? JSON.parse(row.data) : null;
  }
  // 읽기 범위: 동기 조회 하나(예: /api/state/summary) 안에서 같은 테이블의 all()·where()를 한 번만 읽고 파싱한다(프로젝트마다 전체 목록을 다시 읽던 비용). 범위 안에서 그 테이블에 쓰면 그 테이블의 캐시를 버린다.
  // 돌려주는 배열은 복사본이지만 행 객체는 범위 안에서 공유하므로 호출하는 쪽은 행을 고치지 않는다(고치려면 get으로 새로 읽는다).
  readScope(fn) {
    if (this.scope) return fn();
    this.syncExternal();      // 요청이 시작될 때: 다른 프로세스가 썼으면 행 캐시를 버린다
    this.scope = new Map();
    try { return fn(); }
    catch (error) {
      // 안전망: 얼린 행을 고치려는 코드가 있으면(읽기 범위의 약속 위반) 요청을 실패시키지 않고 캐시 없이 한 번 다시 계산한다. 원인을 찾을 수 있게 이벤트(내용 없이 메시지 일부만)를 남긴다.
      if (!(error instanceof TypeError && /read.only|not extensible|Cannot (assign|add|delete|define)|frozen/i.test(String(error.message))) || !ROW_CACHE || this.cacheSuspended || process.env.RT_STRICT_ROWS === '1') throw error;      // 시험(RT_STRICT_ROWS=1)에서는 얼린 행을 고치려는 코드를 숨기지 않고 바로 실패시킨다
      this.rowCacheStats.frozenFallbacks = (this.rowCacheStats.frozenFallbacks || 0) + 1;
      try { this.event('rowcache.frozen_fallback', { message: String(error.message).slice(0, 200), at: String(error.stack || '').split('\n').slice(1, 4).map(l => l.trim().replace(/\(.*[\\/]/, '(').slice(0, 120)) }); } catch { /* 기록 실패는 무시 */ }
      this.rows.clear();this.scope = new Map();this.cacheSuspended = true;
      try { return fn(); } finally { this.cacheSuspended = false; }
    }
    finally { this.scope = null; }
  }
  all(table) {
    const name = this.table(table);
    if (this.scope && this.cacheOn()) {
      const entry = this.cacheEntry(name);
      if (entry.all) { this.rowCacheStats.hits++;return entry.all.slice(); }
      const rows = this.db.prepare(`SELECT data FROM ${name} ORDER BY rowid`).all().map(row => deepFreeze(JSON.parse(row.data)));
      this.rowCacheStats.misses++;entry.all = rows;return rows.slice();
    }
    const cached = this.scope?.get(name)?.all;
    if (cached) return cached.slice();
    const rows = this.db.prepare(`SELECT data FROM ${name} ORDER BY rowid`).all().map(row => JSON.parse(row.data));
    if (this.scope) { const entry = this.scope.get(name) ?? {};entry.all = rows;this.scope.set(name, entry); return rows.slice(); }
    return rows;
  }
  // 인덱스가 있는 필드가 values 중 하나인 행만 rowid 순서로 읽는다(all()과 같은 순서·같은 신선도). 전체 스캔 없이 전달·실행을 찾을 때 쓴다.
  where(table, field, values) {
    if (!(indexed[this.table(table)] || []).includes(field)) throw new Fault(m('srvother.db.index'));
    const list = [].concat(values);
    if (!list.length) return [];
    const marks = list.map(() => '?').join(',');
    const sql = `SELECT data FROM ${table} WHERE json_extract(data, '$.${field}') IN (${marks}) ORDER BY rowid`, key = `${field}|${list.join('\u0000')}`;
    if (this.scope && this.cacheOn()) {
      const cache = this.cacheEntry(table), hit = cache.where.get(key);
      if (hit) { this.rowCacheStats.hits++;return hit.slice(); }
      const rows = this.db.prepare(sql).all(...list).map(row => deepFreeze(JSON.parse(row.data)));
      this.rowCacheStats.misses++;cache.where.set(key, rows);return rows.slice();
    }
    const entry = this.scope?.get(table), cached = entry?.where?.get(key);
    if (cached) return cached.slice();
    const rows = this.db.prepare(sql).all(...list).map(row => JSON.parse(row.data));
    if (this.scope) { const slot = entry ?? {};slot.where ??= new Map();slot.where.set(key, rows);this.scope.set(table, slot); return rows.slice(); }
    return rows;
  }
  // 프로젝트의 어떤 종류 전달이 at 이후에 만들어진 것이 있는가: 전달 전체를 읽어 파싱하지 않고 DB가 인덱스(projectId)로 센다(전달 본문이 커서 전체 읽기는 한 번에 수백 ms였다).
  hasDelivery({ projectId, kind, after = 0 }) {
    return Boolean(this.db.prepare("SELECT 1 FROM deliveries WHERE json_extract(data,'$.projectId')=? AND json_extract(data,'$.kind')=? AND json_extract(data,'$.createdAt')>? LIMIT 1").get(projectId, kind, after));
  }
  // where의 반대: 색인 필드가 values 중 어느 것도 아닌 행(값이 없는 행도 포함)을 rowid 순서로. 끝난 목표를 빼고 나머지만 읽을 때 쓴다.
  whereNot(table, field, values) {
    if (!(indexed[this.table(table)] || []).includes(field)) throw new Fault(m('srvother.db.index'));
    const list = [].concat(values), marks = list.map(() => '?').join(',');
    return this.db.prepare(`SELECT data FROM ${table} WHERE json_extract(data, '$.${field}') IS NULL OR json_extract(data, '$.${field}') NOT IN (${marks || "''"}) ORDER BY rowid`).all(...list).map(row => JSON.parse(row.data));
  }
  // 이 테이블의 변경을 구독자에게 알린다: put 뒤 같은 트랜잭션 안에서 'change'({table, previous, next})를 보낸다. 트랜잭션 밖의 put은 자동으로 트랜잭션에 넣는다.
  watch(tables) { for (const table of tables) this.watched.add(this.table(table)); }
  // 테이블의 rowid가 cursor보다 큰 행(저널 이력처럼 순서가 있는 기록을 이어서 읽을 때). 반환: [{seq, record}]
  tail(table, cursor = 0, limit = 100) {
    return this.db.prepare(`SELECT rowid AS seq, data FROM ${this.table(table)} WHERE rowid>? ORDER BY rowid LIMIT ?`).all(
      cursor,
      limit
    ).map(row => ({ seq: row.seq, record: JSON.parse(row.data) }));
  }
  put(table, object) {
    const watched = this.watched.has(table);
    if (watched && !this.depth) return this.transaction(() => this.put(table, object));
    this.touch(table);
    if (table === 'deliveries' && (RECORD_TRANSITIONS || STRICT_TRANSITIONS)) checkDeliveryTransition(this.get(table, object.id)?.status ?? null, object.status ?? null, object.kind);      // 시험 전용: 전이 기록·표 확인
    const previous = watched ? this.get(table, object.id) : null;
    this.db.prepare(`INSERT INTO ${this.table(table)} (id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(
      object.id,
      JSON.stringify(object)
    );
    if (watched) this.emit('change', { table, previous, next: object });
    if (table === 'deliveries' && this.listenerCount('delivery-put')) this.emit('delivery-put', object);      // 전달이 저장되는 한 곳(실제 응답 모델 표 등이 듣는다)
    return object;
  }
  // 방금 만든 항목을 되돌릴 때만 쓴다(빠른 시작이 실패했을 때). 지울 수 있는 테이블은 허용 목록(sessions·projects)뿐이고
  // 이력을 남기는 추적 테이블(runs·deliveries)을 포함한 나머지는 지울 수 없다.
  remove(table, key) {
    const provisionalProject = table === 'projects'
      && !this.db.prepare("SELECT 1 FROM runs WHERE json_extract(data,'$.projectId')=? LIMIT 1").get(key)
      && !this.db.prepare("SELECT 1 FROM deliveries WHERE json_extract(data,'$.projectId')=? LIMIT 1").get(key);
    check(['sessions', 'projects'].includes(this.table(table)) && (!this.watched.has(this.table(table)) || provisionalProject), m('srvother.db.noDelete'));
    this.touch(table);
    this.db.prepare(`DELETE FROM ${this.table(table)} WHERE id=?`).run(key);
  }
  // 현황창의 실시간 대화 항목(WO-16): 전달 id로만 묶어 저장한다. 값은 호출하는 쪽이 이미 마스킹·절단한 것이다.
  addStream(deliveryId, at, data) {
    if (!this.streamDb) return null;
    return Number(this.streamDb.prepare('INSERT INTO stream_events(delivery_id,at,data) VALUES (?,?,?)').run(String(deliveryId), at,
      JSON.stringify(data)).lastInsertRowid);
  }
  streamSince(deliveryId, after = 0, limit = 500) {
    if (!this.streamDb) return [];
    return this.streamDb.prepare('SELECT id,at,data FROM stream_events WHERE delivery_id=? AND id>? ORDER BY id LIMIT ?').all(String(deliveryId), after, limit)
      .map(row => ({ seq: row.id, at: row.at, entry: JSON.parse(row.data) }));
  }
  // 보존 기간(사용자 결정: 90일)이 지난 대화 항목을 지운다. 지운 개수를 돌려준다.
  // 많이 지웠으면(천 건 넘게) 파일을 줄인다(VACUUM).
  pruneStream(before) {
    if (!this.streamDb) return 0;
    const removed = Number(this.streamDb.prepare('DELETE FROM stream_events WHERE at < ?').run(before).changes);
    if (removed > 1000) {
      this.streamDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.streamDb.exec('VACUUM');
    }
    return removed;
  }
  streamSize() {
    if (!this.streamDb) return 0;
    return Number(this.streamDb.prepare('PRAGMA page_count').get().page_count) * Number(this.streamDb.prepare('PRAGMA page_size').get().page_size);
  }
  streamBytes(deliveryId) {
    if (!this.streamDb) return 0;
    return Number(this.streamDb.prepare('SELECT COALESCE(SUM(LENGTH(data)),0) AS n FROM stream_events WHERE delivery_id=?').get(String(deliveryId)).n);
  }
  // 프로젝트·목표 지우기 전용: 사용자가 지우기를 눌렀을 때만 쓴다. 목표·전달·세션·프로젝트 기록을 지우고 이벤트와 저널은 남는다.
  purge(table, key) {
    check(['sessions', 'runs', 'deliveries', 'projects'].includes(this.table(table)), m('srvother.db.noDelete'));
    this.writeCount++;this.epoch++;this.scope?.clear();this.rows.clear();
    this.db.prepare(`DELETE FROM ${this.table(table)} WHERE id=?`).run(key);
    if (table === 'deliveries' && this.streamDb) this.streamDb.prepare('DELETE FROM stream_events WHERE delivery_id=?').run(String(key));      // 대화 항목도 함께 지운다
  }
  // Only report snapshots are removed with their owning run; other metadata stays protected.
  purgeManualReport(key) {
    const report = this.get('meta', key);
    check(report?.kind === 'manual-report', m('srvother.db.noReport'), 404);
    this.touch('meta');this.db.prepare('DELETE FROM meta WHERE id=?').run(key);
  }
  purgeDecisionMeta(key,projectId) {
    const row=this.get('meta',key);check(row?.projectId===projectId && DECISION_META_KINDS.includes(row.kind),m('srvother.db.decisionRecord'),404);
    this.touch('meta');this.db.prepare('DELETE FROM meta WHERE id=?').run(key);
  }
  purgeOutsidePath(key,projectId) {
    const row=this.get('meta',key);check(row?.projectId===projectId && OUTSIDE_PATH_KINDS.includes(row.kind),m('srvother.db.sourcePath'),404);
    this.touch('meta');this.db.prepare('DELETE FROM meta WHERE id=?').run(key);
  }
  purgeDecisionTombstone(key,projectId) {
    const row=this.get('meta',key);check(row?.projectId===projectId && row.kind==='decision-tombstone' && !this.get('projects',projectId),m('srvother.db.deleteDone'),409);
    this.touch('meta');this.db.prepare('DELETE FROM meta WHERE id=?').run(key);
  }
  purgeProjectChatMeta(key,projectId,legacyDeliveryIds = new Set()) {
    const row=this.get('meta',key);check((row?.projectId===projectId || (!row?.projectId && legacyDeliveryIds.has(row?.response?.deliveryId))) && (row.kind==='conversation-message' || String(row.id).startsWith('project-chat:')), m('srvother.db.noChat'),404);
    this.touch('meta');this.db.prepare('DELETE FROM meta WHERE id=?').run(key);
  }
  // 읽기·고치기·쓰기를 한 트랜잭션으로 묶는다: 고치기 직전에 다시 읽으므로, 앞서 읽고 기다리는 사이 다른 곳이 바꾼 필드를 옛 값으로 덮어쓰지 않는다.
  // mutate(object)는 동기 함수이고 던지면 아무것도 쓰지 않는다. 돌려주는 값: 쓴 객체.
  update(table, key, mutate) {
    return this.transaction(() => {
      const object = this.get(table, key);
      check(object, m('srvother.db.noTarget'), 404);
      mutate(object);
      this.put(table, object);
      return object;
    });
  }
  transaction(fn) {
    const invoke = () => {
      const result = fn();
      check(!result || typeof result.then !== 'function', m('srvother.db.asyncInTransaction'));
      return result;
    };
    if (this.depth) return invoke();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    let result;
    try {
      result = invoke();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { this.postCommitFailure('rollback'); } finally {
        this.writeCount++;this.epoch++;this.rows.clear();this.scope?.clear();      // 되돌린 쓰기가 캐시에 남지 않게 한다
        this.depth = 0; this.pending = []; this.commitCallbacks = [];
      }
      throw error;
    }
    // COMMIT succeeded. Listener failures cannot roll back or change this result.
    this.depth = 0;
    this.publishCommit({ committed: true, events: this.pending.splice(0), callbacks: this.commitCallbacks.splice(0) });
    return result;
  }
  afterCommit(work) {
    check(typeof work === 'function', m('srvother.db.postCommit'));
    if (this.depth) this.commitCallbacks.push(work);
    else this.publishCommit({ events: [], callbacks: [work] });
  }
  postCommitFailure(kind) {
    // No callback names, payloads or error messages: diagnostics must stay bounded and secret-free.
    this.diagnostics.push(`postcommit notification failed: ${kind}`);
    if (this.diagnostics.length > 50) this.diagnostics.splice(0, this.diagnostics.length - 50);
  }
  notifyCommitted(kind, ...args) {
    for (const listener of this.rawListeners(kind)) {
      try {
        const result = listener.apply(this,args);
        if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => this.postCommitFailure(kind));
      } catch { this.postCommitFailure(kind); }
    }
  }
  publishCommit(batch) {
    this.commitBatches.push(batch);
    if (this.publishingCommit) return;
    this.publishingCommit = true;
    try {
      while (this.commitBatches.length) {
        const current = this.commitBatches.shift();
        if (current.committed) this.notifyCommitted('committed');
        for (const event of current.events) this.notifyCommitted('event',event);
        for (const work of current.callbacks) {
          try {
            const result = work();
            if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => this.postCommitFailure('afterCommit'));
          } catch { this.postCommitFailure('afterCommit'); }
        }
      }
    } finally { this.publishingCommit = false; }
  }
  event(kind, data, at = Date.now()) {
    const result = this.db.prepare('INSERT INTO events(at,kind,data) VALUES (?,?,?)').run(at, kind, JSON.stringify(data));
    this.writeCount++;
    const event = { seq: Number(result.lastInsertRowid), at, kind, data };
    if (this.depth) this.pending.push(event);
    else this.publishCommit({ events: [event], callbacks: [] });
    return event;
  }
  events(after = 0, limit = 100) {
    return this.db.prepare('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(after, limit).map(row => ({ ...row, data: JSON.parse(row.data) }));
  }
  // 목표 하나에 대한 해당 종류 이벤트 중 가장 늦은 시각(없으면 null). 이벤트 본문에 runId가 그대로 들어 있다.
  lastEventAt(kind, runId) {
    // 뒤에서부터 찾아 첫 일치에서 멈춘다(최근 목표는 훑는 양이 적다).
    const row = this.db.prepare("SELECT at FROM events WHERE kind=? AND json_extract(data, '$.runId')=? ORDER BY seq DESC LIMIT 1").get(kind, String(runId));
    return row?.at ?? null;
  }
  // 한 프로젝트의 이벤트: data.projectId가 그 프로젝트이거나 data.runId가 그 목표들 중 하나이거나 data.sessionId가 주어진 세션 중 하나인 것(최신순 limit개, at > since).
  eventsFor({ projectId, runIds = [], sessionIds = [], since = 0, limit = 400 }) {
    const marks = list => list.map(() => '?').join(',') || "''";
    const sql = `SELECT * FROM events WHERE at>? AND json_valid(data) AND (json_extract(data, '$.projectId')=? OR json_extract(data, '$.runId') IN ` +
      `(${marks(runIds)})`
      + ` OR (kind IN ('session.created') AND json_extract(data, '$.sessionId') IN (${marks(sessionIds)}))) ORDER BY seq DESC LIMIT ?`;
    try {
      return this.db.prepare(sql).all(since, projectId, ...runIds, ...sessionIds, limit).map(row => ({ ...row, data: JSON.parse(row.data) }));
    } catch {
      return [];      // 깨진 행 때문에 조회가 실패하면 현황은 이벤트 없이(전달만) 그려진다
    }
  }
  sequence() { return Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get().seq); }
  latestEvents(limit = 200) {
    return this.db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(limit).reverse().map(row => ({ ...row, data: JSON.parse(row.data) }));
  }
  // 재시작 복구: 도메인 규칙(목표·전달·세션의 복구)은 goals/startup.js가 등록한 처리기가 한다(저장소는 도메인을 모른다).
  recover(now = Date.now(), options = {}) {
    check(Store.recovery, m('srvother.db.noRecovery'));
    return Store.recovery(this, now, options);
  }
  close() {
    this.emit('closing');
    try { this.streamDb?.close(); } finally { this.db.close(); }
  }
}
