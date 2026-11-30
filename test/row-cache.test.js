import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/core/store.js';

async function tmpStore(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-rowcache-')), file = path.join(dir, 'roundtable.sqlite'), store = new Store(file);
  t.after(async () => { try { store.close(); } catch { /* 이미 닫힘 */ } await rm(dir, { recursive: true, force: true }); });
  return { dir, file, store };
}
const plain = value => JSON.parse(JSON.stringify(value));

const cacheOn = process.env.RT_NO_ROW_CACHE !== '1';      // 끄는 스위치로 전체 시험을 돌릴 때는 캐시를 가정하는 시험을 건너뛴다
test('6: inside a read scope rows are frozen shared objects; outside it get/all still return fresh mutable copies', { skip: !cacheOn }, async t => {
  const { store } = await tmpStore(t);
  store.put('sessions', { id: 's1', name: 'a', nested: { n: 1 } });
  const outside = store.get('sessions', 's1');outside.name = 'changed';assert.equal(store.get('sessions', 's1').name, 'a');
  store.readScope(() => {
    const row = store.get('sessions', 's1'), again = store.get('sessions', 's1');
    assert.notEqual(row, again, 'get is a fresh mutable copy even inside the scope (code that edits what it reads, like the join state, must keep working)');
    row.name = 'edited-copy';assert.equal(store.get('sessions', 's1').name, 'a');
    assert.throws(() => { store.all('sessions')[0].name = 'x'; }, TypeError);assert.throws(() => { store.all('sessions')[0].nested.n = 2; }, TypeError);
    assert.equal(store.all('sessions')[0], store.all('sessions')[0], 'all is shared and frozen');
    assert.throws(() => { store.where('runs', 'status', ['x']).push; store.put('runs', { id: 'r', status: 'ready' });store.where('runs', 'status', ['ready'])[0].status = 'x'; }, TypeError);
  });
  assert.equal(store.getFresh('sessions', 's1').name, 'a');
  const fresh = store.getFresh('sessions', 's1');fresh.name = 'ok';assert.equal(fresh.name, 'ok');
});

test('6: the cache equals the database after random put/remove/update/rollback sequences (all, get, where, peek, peekAll)', { skip: !cacheOn }, async t => {
  const { store } = await tmpStore(t);
  let seed = 7;const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff;return seed % n; };
  const check = () => {
    for (const table of ['sessions', 'runs']) {
      const expected = store.db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(r => JSON.parse(r.data));
      assert.deepEqual(plain(store.peekAll(table)), expected, `peekAll ${table}`);
      store.readScope(() => { assert.deepEqual(plain(store.all(table)), expected, `scoped all ${table}`);
        for (const row of expected) assert.deepEqual(plain(store.get(table, row.id)), row);
        if (table === 'runs') assert.deepEqual(plain(store.where('runs', 'status', ['a'])), expected.filter(r => r.status === 'a')); });
      for (const row of expected) assert.deepEqual(plain(store.peek(table, row.id)), row);
    }
  };
  for (let i = 0; i < 120; i++) {
    const op = rnd(5), id = `x${rnd(8)}`;
    if (op === 0) store.put('runs', { id, status: ['a', 'b'][rnd(2)], n: i });
    else if (op === 1) store.put('sessions', { id, v: i });
    else if (op === 2) try { store.remove('sessions', id); } catch { /* 없음 */ }
    else if (op === 3) try { store.update('runs', id, row => { row.n = -i; }); } catch { /* 없음 */ }
    else try { store.transaction(() => { store.put('runs', { id, status: 'a', n: 'rollback' });throw new Error('되돌림'); }); } catch { /* 의도 */ }
    if (i % 3 === 0) check();
  }
  check();
  assert.ok(store.rowCacheStats.hits > 0 && store.rowCacheStats.misses > 0);
});

test('6: a write by another connection (another process) flushes the cache through PRAGMA data_version', { skip: !cacheOn }, async t => {
  const { file, store } = await tmpStore(t);
  store.put('sessions', { id: 's1', name: 'before' });
  assert.equal(store.peek('sessions', 's1').name, 'before');assert.equal(store.syncExternal(), false);
  const other = new Store(file);
  try { other.put('sessions', { id: 's1', name: 'after-external' }); } finally { other.close(); }
  assert.equal(store.peek('sessions', 's1').name, 'before', 'stale until checked (this is why the tick and every request check)');
  assert.equal(store.syncExternal(), true, 'the version changed');
  assert.equal(store.peek('sessions', 's1').name, 'after-external');
  assert.equal(store.syncExternal(), false);
  // readScope starts with the check as well
  const second = new Store(file);
  try { second.put('sessions', { id: 's1', name: 'again' }); } finally { second.close(); }
  assert.equal(store.readScope(() => store.get('sessions', 's1').name), 'again');
});

test('6: RT_NO_ROW_CACHE=1 really turns the cache off (fresh mutable rows everywhere, no hits) and the same behaviour holds', async t => {
  const code = `
    import { Store } from '${path.resolve('src/core/store.js')}';
    const store = new Store(':memory:');store.put('sessions', { id: 's1', name: 'a' });
    const a = store.peek('sessions', 's1'), b = store.peek('sessions', 's1');
    let scoped;store.readScope(() => { scoped = store.get('sessions', 's1');scoped.name = 'mutable-in-scope-like-before'; });
    store.put('sessions', { id: 's1', name: 'b' });
    console.log(JSON.stringify({ same: a === b, frozen: Object.isFrozen(a), hits: store.rowCacheStats.hits, after: store.peek('sessions', 's1').name, scopedMutable: scoped.name, all: store.peekAll('sessions').length }));`;
  const off = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, RT_NO_ROW_CACHE: '1' }, encoding: 'utf8' });
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(JSON.parse(off.stdout), { same: false, frozen: false, hits: 0, after: 'b', scopedMutable: 'mutable-in-scope-like-before', all: 1 });
  const on = spawnSync(process.execPath, ['--input-type=module', '-e', code.replace("scoped.name = 'mutable-in-scope-like-before'", "try{scoped.name = 'x'}catch{}")], { env: { ...process.env, RT_NO_ROW_CACHE: '' }, encoding: 'utf8' });
  assert.equal(on.status, 0, on.stderr);
  const result = JSON.parse(on.stdout);assert.equal(result.same, true);assert.equal(result.frozen, true);assert.equal(result.after, 'b');assert.ok(result.hits > 0);
});

test('6: a scope body that edits a frozen row does not fail the request: it is recomputed once without the cache and the event records where', async t => {
  const { store } = await tmpStore(t);
  store.put('sessions', { id: 's1', name: 'a' });
  let calls = 0;
  const strict = process.env.RT_STRICT_ROWS;delete process.env.RT_STRICT_ROWS;      // 시험 전체는 얼린 행 수정을 바로 실패시키지만(RT_STRICT_ROWS=1), 이 시험은 운영의 안전망을 본다
  t.after(() => { if (strict !== undefined) process.env.RT_STRICT_ROWS = strict; });
  const result = store.readScope(() => { calls++;const row = store.all('sessions')[0];row.name = 'changed';return row.name; });
  assert.equal(result, 'changed');assert.equal(calls, 2, 'recomputed once');
  assert.equal(store.rowCacheStats.frozenFallbacks, 1);
  assert.ok(store.events(0, 50).some(e => e.kind === 'rowcache.frozen_fallback' && /read.only|Cannot/i.test(e.data.message)));
  assert.equal(store.get('sessions', 's1').name, 'a', 'the stored row is unchanged');
  assert.throws(() => store.readScope(() => { throw new TypeError('다른 오류'); }), /다른 오류/);
});

test('6 (3): the shared decision list is rebuilt after any write and reused otherwise', async t => {
  const { Engine } = await import('../src/engine.js');
  const { store } = await tmpStore(t);
  const engine = new Engine(store);
  t.after(async () => { try { await engine.shutdown(); } catch { /* 닫힘 */ } });
  let built = 0;const original = engine.collectDecisions.bind(engine);engine.collectDecisions = () => { built++;return original(); };
  engine.collectDecisionsShared();engine.collectDecisionsShared();engine.collectDecisionsShared();
  assert.equal(built, 1, 'no write in between: built once');
  store.put('sessions', { id: 'x', name: 'n' });engine.collectDecisionsShared();
  assert.equal(built, 2, 'a write makes the next call rebuild');
  store.event('probe', {}, 1);engine.collectDecisionsShared();
  assert.equal(built, 3, 'an event counts as a write too');
});

test('6 (3): peekWhere equals where (frozen shared rows, rowid order), is refreshed by writes, and a cache hit does not read the database again', async t => {
  const { store } = await tmpStore(t);
  for (const [id, status] of [['a', 'x'], ['b', 'y'], ['c', 'x']]) store.put('runs', { id, status });
  assert.deepEqual(plain(store.peekWhere('runs', 'status', ['x'])), store.where('runs', 'status', ['x']));
  assert.ok(Object.isFrozen(store.peekWhere('runs', 'status', ['x'])[0]));assert.throws(() => { store.peekWhere('runs', 'status', ['x'])[0].status = 'z'; }, TypeError);
  const first = store.peekWhere('runs', 'status', ['x'])[0], again = store.peekWhere('runs', 'status', ['x'])[0];assert.equal(first, again, 'the same shared object while nothing was written');
  store.put('runs', { id: 'd', status: 'x' });
  assert.deepEqual(store.peekWhere('runs', 'status', ['x']).map(r => r.id), ['a', 'c', 'd'], 'a write refreshes it');
  assert.throws(() => store.peekWhere('runs', 'goal', ['x']), /인덱스가 없는 필드/);
});

test('RT_STRICT_ROWS=1: a scope body that edits a frozen row fails the request instead of falling back (so a test run exposes the bug), and the version key moves only with writes to the named tables', async t => {
  const { store } = await tmpStore(t);
  store.put('sessions', { id: 's1', name: 'a' });
  const strict = process.env.RT_STRICT_ROWS;process.env.RT_STRICT_ROWS = '1';t.after(() => { if (strict === undefined) delete process.env.RT_STRICT_ROWS;else process.env.RT_STRICT_ROWS = strict; });
  assert.throws(() => store.readScope(() => { const row = store.all('sessions')[0];row.name = 'changed'; }), TypeError);
  assert.throws(() => store.peek('sessions', 's1').name = 'x', TypeError, 'a peeked row is frozen');
  const before = store.versionKey('deliveries', 'runs');
  store.put('sessions', { id: 's2', name: 'b' });store.event('x', {});
  assert.equal(store.versionKey('deliveries', 'runs'), before, 'writes to other tables and events do not move it');
  store.put('runs', { id: 'r1' });assert.notEqual(store.versionKey('deliveries', 'runs'), before);
});
