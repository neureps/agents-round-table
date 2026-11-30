import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

test('where는 인덱스 필드만 받고 all()과 같은 순서로 값이 일치하는 행만 돌려준다', () => {
  const store = new Store();
  for (const [id, status, runId] of [['d1', 'queued', 'r1'], ['d2', 'succeeded', 'r1'], ['d3', 'queued', 'r2'], ['d4', 'uncertain', 'r2']]) {
    store.put('deliveries', { id, status, runId });
  }
  assert.deepEqual(store.where('deliveries', 'status', 'queued').map(d => d.id), ['d1', 'd3']);
  assert.deepEqual(store.where('deliveries', 'status', ['uncertain', 'queued']).map(d => d.id), ['d1', 'd3', 'd4']);
  assert.deepEqual(store.where('deliveries', 'runId', 'r2').map(d => d.id), ['d3', 'd4']);
  assert.deepEqual(store.where('deliveries', 'status', []), []);
  assert.throws(() => store.where('deliveries', 'body', 'x'), /인덱스가 없는 필드/);
  assert.throws(() => store.where('deliveries', "status') OR 1=1 --", 'x'), /인덱스가 없는 필드/);
  const queued = store.where('deliveries', 'status', 'queued')[0]; queued.status = 'running'; store.put('deliveries', queued);
  assert.deepEqual(store.where('deliveries', 'status', 'queued').map(d => d.id), ['d3'], '바뀐 행은 곧바로 반영된다');
  store.close();
});

test('where 조회는 식 인덱스를 쓴다', () => {
  const store = new Store();
  const sql = "EXPLAIN QUERY PLAN SELECT data FROM deliveries WHERE json_extract(data, '$.runId') IN (?) ORDER BY rowid";
  const plan = store.db.prepare(sql).all('x').map(row => row.detail).join(' ');
  assert.match(plan, /USING INDEX deliveries_runId/);
  store.close();
});

test('유휴 tick은 전달이 많아도 store.all을 3번 이하만 부르고 전달 테이블은 읽지 않는다', async () => {
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });
  const pad = n => String(n).padStart(24, '0');
  for (let r = 0; r < 5; r++) {
    store.put('sessions',
      { id: pad(1000 + r), name: `s${r}`, provider: 'codex', interface: 'app', transport: 'managed', state: 'idle', cwd: '/tmp/x', nativeId: pad(5000 + r) });
    store.put(
      'runs',
      {
        id: pad(r),
        sessionId: pad(1000 + r),
        projectId: pad(9000),
        status: 'monitoring',
        startedAt: 900_000,
        limits: { durationMs: 1e9, iterations: 99, messages: 9999 },
        iteration: 1,
        messages: 1,
        criteria: [],
        nudge: { enabled: false }
      }
    );
    for (let d = 0; d < 100; d++) {
      store.put('deliveries', { id: pad(100000 + r * 100 + d), runId: pad(r), sessionId: pad(1000 + r), version: 1, status: 'succeeded', kind: 'work' });
    }
  }
  const tables = []; const all = store.all.bind(store); store.all = table => { tables.push(table); return all(table); };
  await engine.tick();
  assert.ok(tables.length <= 3, `tick당 store.all ${tables.length}번`);
  assert.ok(!tables.includes('deliveries'));
  engine.closed = true; store.close();
});

test('the database file and its -wal and -shm files are owner-only, for a new file and for an existing loose one', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'roundtable-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modes = file => ['', '-wal', '-shm'].map(suffix => (statSync(file + suffix).mode & 0o777).toString(8));
  const fresh = path.join(dir, 'fresh.sqlite'), loose = path.join(dir, 'loose.sqlite');
  const a = new Store(fresh);
  a.put('meta', { id: 'x' });
  assert.deepEqual(modes(fresh), ['600', '600', '600']);
  a.close();
  writeFileSync(loose, '');
  chmodSync(loose, 0o644);
  const b = new Store(loose);
  b.put('meta', { id: 'y' });
  assert.deepEqual(modes(loose), ['600', '600', '600'], 'an existing 0644 database is tightened');
  b.close();
});

test('a database file whose mode cannot be changed (another owner or no chmod support) stops the start with a message that names the file', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'roundtable-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'roundtable.sqlite');
  writeFileSync(file, '');
  const denied = () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); };
  const named = error => error.message.includes('데이터 파일의 권한을 바꿀 수 없습니다') && error.message.includes(file);
  assert.throws(() => new Store(file, { chmod: denied }), named);
});

test('a corrupt event row does not stop the store from opening, and the project event lookup falls back to an empty list', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'roundtable-store-'));
  const file = path.join(dir, 'roundtable.sqlite');
  const first = new Store(file);
  first.db.exec('DROP INDEX IF EXISTS events_project; DROP INDEX IF EXISTS events_run;');
  first.db.prepare('INSERT INTO events(at,kind,data) VALUES (?,?,?)').run(1, 'x', '{not json');
  first.close();
  const again = new Store(file);      // 인덱스를 만들다 깨진 행을 만나도 시작은 계속된다
  assert.deepEqual(again.eventsFor({ projectId: 'p', runIds: [], sessionIds: [] }), []);
  assert.match(again.diagnostics[0], /events 인덱스를 만들지 못했습니다/);
  again.db.prepare('INSERT INTO events(at,kind,data) VALUES (?,?,?)').run(2, 'y', '{"projectId":"p"}');
  assert.equal(again.eventsFor({ projectId: 'p', runIds: [], sessionIds: [] }).length, 1, 'valid rows are still found past the broken one');
  again.close();
  rmSync(dir, { recursive: true, force: true });
});
