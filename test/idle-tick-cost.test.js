import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';

const NOW = Date.UTC(2026, 11, 1, 12);
const big = n => '가'.repeat(n);
// 같은 씨앗으로 같은 DB를 만든다: 끝난 목표(큰 본문) 60개, 진행 중 2개, 전달(큰 본문) N개, 세션 몇 개
function seed(store, { deliveries }) {
  store.put('sessions', { id: 's1', name: 's', provider: 'claude', role: 'actor', state: 'idle', instance: 'i1', cwd: '/tmp', mode: 'read-only', createdAt: NOW - 1000, lastSeen: NOW - 1000 });
  store.put('projects', { id: 'p', name: 'P', intake: {}, roles: {}, autopilot: { mode: 'step' } });
  for (let i = 0; i < 60; i++) store.put('runs', { id: `end-${String(i).padStart(2, '0')}`, projectId: 'p', status: ['completed', 'cancelled', 'skipped', 'stopped_hard'][i % 4], goal: `끝난 목표 ${i}`, version: 1, sessionId: 's1', criteria: [], createdAt: NOW - 5000 + i,
    lastResult: big(13000), pausedAt: i % 7 === 0 ? NOW - 100 : undefined, startedAt: NOW - 4000, nudge: { enabled: true, nextDue: 0, intervalMs: 1000, expiresAt: NOW + 1e9, sends: 0, maxSends: 3 } });
  store.put('runs', { id: 'live-1', projectId: 'p', status: 'paused', goal: '진행', version: 1, sessionId: 's1', criteria: [], createdAt: NOW - 10, startedAt: NOW - 3000, pausedAt: NOW - 50, restartRecovery: { nextCheckAt: NOW + 1e9, id: 'r', status: 'paused', at: NOW } });
  store.put('runs', { id: 'live-2', projectId: 'p', status: 'awaiting_user', goal: '확인 대기', version: 1, sessionId: 's1', criteria: [], createdAt: NOW - 5, startedAt: NOW - 2000 });
  for (let i = 0; i < deliveries; i++) store.put('deliveries', { id: `d-${i}`, sessionId: 's1', projectId: 'p', runId: `end-${String(i % 60).padStart(2, '0')}`, kind: 'work', status: 'succeeded', version: 1, createdAt: NOW - 4000, finishedAt: NOW - 3000, attempts: [], body: big(26000), result: big(26000) });
}
function counting(store) {
  const counter = { bytes: 0, rows: 0, calls: 0 }, original = store.db.prepare.bind(store.db);
  store.db.prepare = sql => {
    const stmt = original(sql);
    for (const method of ['all', 'get']) { const fn = stmt[method].bind(stmt);stmt[method] = (...args) => { const out = fn(...args);counter.calls++;for (const row of Array.isArray(out) ? out : out ? [out] : []) { counter.rows++;for (const v of Object.values(row)) if (typeof v === 'string') counter.bytes += v.length; }return out; }; }
    return stmt;
  };
  return counter;
}
async function engineWith(t, options) {
  const store = new Store(), adapters = new CliAdapters();adapters.deliver = async () => { throw new Error('no model calls'); };
  const engine = new Engine(store, { adapters, now: () => NOW });t.after(async () => { await engine.shutdown().catch(() => {});store.close(); });
  seed(store, options);return { store, engine };
}

test('store.whereNot returns the rows whose indexed field is none of the values (rows without the field included) in rowid order, like all().filter', () => {
  const store = new Store();
  for (const [id, status] of [['a', 'completed'], ['b', 'ready'], ['c', undefined], ['d', 'skipped'], ['e', 'paused']]) store.put('runs', { id, status });
  const skip = ['completed', 'skipped'];
  assert.deepEqual(store.whereNot('runs', 'status', skip).map(r => r.id), store.all('runs').filter(r => !skip.includes(r.status)).map(r => r.id));
  assert.deepEqual(store.whereNot('runs', 'status', skip).map(r => r.id), ['b', 'c', 'e']);
  assert.deepEqual(store.whereNot('runs', 'status', []).map(r => r.id), ['a', 'b', 'c', 'd', 'e']);
  assert.throws(() => store.whereNot('runs', 'goal', ['x']), /인덱스가 없는 필드/);
  store.close();
});

test('an idle tick gives the same result as before: finished goals are skipped by the status index and none of them is changed (also those with pausedAt or a nudge)', async t => {
  const fresh = await engineWith(t, { deliveries: 20 }), old = await engineWith(t, { deliveries: 20 });
  old.store.whereNot = (table) => old.store.all(table);      // 옛 동작: 끝난 목표까지 모두 훑는다
  const before = JSON.stringify(fresh.store.all('runs'));
  await fresh.engine.tick();await old.engine.tick();
  assert.equal(JSON.stringify(fresh.store.all('runs')), JSON.stringify(old.store.all('runs')), 'the runs table after a tick is identical with and without the skip');
  const ended = r => ['completed', 'cancelled', 'skipped', 'stopped_hard'].includes(r.status);
  assert.deepEqual(fresh.store.all('runs').filter(ended).map(r => JSON.stringify(r)), JSON.parse(before).filter(ended).map(r => JSON.stringify(r)), 'finished goals are byte-identical after the tick');
  assert.equal(JSON.stringify(fresh.store.all('deliveries')), JSON.stringify(old.store.all('deliveries')));
});

test('bytes parsed by an idle tick have a ceiling that does not grow with the number of deliveries (60 finished goals of 13 KB, deliveries of 52 KB each)', async t => {
  const measure = async deliveries => {
    const { store, engine } = await engineWith(t, { deliveries });
    await engine.tick();      // 첫 tick: 캐시가 데워지고 시작 정리가 돈다
    const counter = counting(store);await engine.tick();await engine.tick();
    return { ...counter, deliveryBytes: deliveries * 52000 };
  };
  const few = await measure(40), many = await measure(400);
  const CEILING = 50_000;      // 한가한 tick 두 번이 읽는 글자 수 상한(현재 약 2.6KB, 끝난 목표를 모두 훑던 옛 동작은 약 3.2MB). 상한은 전달 수와 끝난 목표 수가 늘어도 커지지 않아야 한다
  assert.ok(few.bytes <= CEILING, `40 deliveries: ${few.bytes} bytes read by two idle ticks`);
  assert.ok(many.bytes <= CEILING, `400 deliveries: ${many.bytes} bytes read by two idle ticks (delivery bodies would be ${many.deliveryBytes})`);
  assert.ok(many.bytes <= few.bytes * 1.05 + 1000, `the ceiling does not grow with the delivery count (${few.bytes} → ${many.bytes})`);
});

test('67: startBusyReason and intakeGoalBusy read each large row at most once per tick-sized burst (bytes do not grow with the number of goals) and give the old answers', async t => {
  const { store, engine } = await engineWith(t, { deliveries: 0 });
  const big = store.get('projects', 'p');big.notes = '가'.repeat(240000);store.put('projects', big);
  engine.startBusyReason({ projectId: 'p' });engine.intakeGoalBusy('p');      // 캐시를 데운다
  const counter = counting(store);
  for (let i = 0; i < 20; i++) { engine.startBusyReason({ projectId: 'p' });engine.intakeGoalBusy('p'); }
  assert.ok(counter.bytes <= 50_000, `20 bursts read ${counter.bytes} characters`);
  // 같은 답: 옛 전체 훑기 버전과 비교
  const old = engine.startBusyReason.bind(engine);
  const answer = engine.startBusyReason({ projectId: 'p' }), busy = engine.intakeGoalBusy('p');
  store.peekAll = table => store.all(table).map(x => x);store.peekWhere = (table, field, v) => store.where(table, field, v);store.peek = (table, key) => store.get(table, key);
  assert.deepEqual(old({ projectId: 'p' }), answer);assert.equal(engine.intakeGoalBusy('p'), busy);
});
