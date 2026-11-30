import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';

// 구조 개선 6번 마무리: 운영과 같은 모양(프로젝트 3개 중 하나는 240KB 행, 방해금지 켜진 것 2개, 끝난 목표 수십 개, 전달 수백 개)에서
// 한가한 tick과 summary 한 번이 읽는 글자 수에 상한을 둔다. 상한은 고친 뒤 값 기준이며, 값이 커지면 읽기 경로가 다시 전체를 훑는 것이다.
const NOW = Date.UTC(2026, 11, 1, 12);
const big = n => '가'.repeat(n);
const QUIET = (n = 1) => ({ enabled: true, policyRevision: 3, startedAt: NOW - 1e7, endedAt: null, state: 'idle', idleReason: '다음 목표가 비어 있습니다', generation: n, priorAutopilotMode: 'auto', guardIdle: true });
function seed(store) {
  for (const id of ['sa', 'sb', 'sc']) store.put('sessions', { id, name: id, provider: 'claude', role: 'actor', state: 'idle', instance: `i-${id}`, cwd: '/tmp', mode: 'read-only', createdAt: NOW - 1000, lastSeen: NOW - 1000 });
  const projects = [['pa', 240000, QUIET(21)], ['pb', 44000, QUIET(4)], ['pc', 10000, undefined]];
  for (const [id, size, quietMode] of projects) store.put('projects', { id, name: id, intake: { folder: '/tmp' }, roles: {}, autopilot: { mode: 'auto', started: 3, autoRounds: 2, budget: { rounds: 5, goals: 3, minutes: 360 }, budgetBase: { goals: 0, rounds: 0, at: NOW - 1e7 } }, notes: big(size), ...(quietMode ? { quietMode } : {}) });
  for (let i = 0; i < 60; i++) store.put('runs', { id: `end-${String(i).padStart(2, '0')}`, projectId: projects[i % 3][0], status: ['completed', 'cancelled', 'skipped', 'stopped_hard'][i % 4], goal: `끝난 목표 ${i}`, version: 1, sessionId: 'sa', criteria: [], createdAt: NOW - 5000, startedAt: NOW - 4000, lastResult: big(13000) });
  store.put('runs', { id: 'live-1', projectId: 'pa', status: 'awaiting_user', goal: '확인 대기', version: 1, sessionId: 'sa', criteria: [], createdAt: NOW - 5, startedAt: NOW - 2000, lastDeliveryId: 'd-0' });
  for (let i = 0; i < 400; i++) store.put('deliveries', { id: `d-${i}`, sessionId: 'sa', projectId: i % 3 ? undefined : 'pa', runId: `end-${String(i % 60).padStart(2, '0')}`, kind: ['work', 'review', 'decision', 'user_chat'][i % 4], status: 'succeeded', version: 1, createdAt: NOW - 4000 + i, finishedAt: NOW - 3000 + i, result: big(20000), body: big(30000), attempts: [] });
  for (let i = 0; i < 300; i++) store.put('meta', { id: `m-${i}`, kind: ['goal-checkpoint', 'quiet-decision', 'chat-action', 'chat-bundle'][i % 4], projectId: projects[i % 3][0], createdAt: NOW - i, resolvedAt: NOW, text: big(800) });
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

test('production-shaped store: bytes read by idle ticks and by one state summary stay under a ceiling', async t => {
  const store = new Store(), adapters = new CliAdapters();adapters.deliver = async () => { throw new Error('no model calls'); };
  const engine = new Engine(store, { adapters, now: () => NOW });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-shape-'));engine.dataDir = dir;
  seed(store);
  const web = await startServer({ store, engine, port: 0, defaultCwd: dir });
  t.after(async () => { await web.close?.();await engine.shutdown().catch(() => {});store.close();await rm(dir, { recursive: true, force: true }); });
  const get = async () => { const r = await fetch(`${web.origin}/api/state/summary`, { headers: { Authorization: `Bearer ${web.adminToken}` } });assert.equal(r.status, 200);return (await r.text()).length; };
  for (let i = 0; i < 3; i++) { await engine.tick();await new Promise(r => setTimeout(r, 150)); }      // 캐시가 데워지고 시작 때 한 번 도는 기억 재구성이 끝난다
  await get();
  const idle = counting(store);for (let i = 0; i < 5; i++) await engine.tick();
  const summary = counting(store);await get();await get();
  t.diagnostic(`idle x5: ${JSON.stringify(idle)} summary x2: ${JSON.stringify(summary)}`);
  // 상한은 고친 뒤 값에 여유를 둔 것이다(고치기 전: 한가한 tick 5번 12.8MB·summary 2번 3.6MB). 값이 커지면 읽기 경로가 프로젝트·전달 전체를 다시 훑는 것이다.
  assert.ok(idle.bytes <= 3_000_000, `five idle ticks read ${idle.bytes} characters`);
  assert.ok(summary.bytes <= 2_400_000, `two summaries read ${summary.bytes} characters`);
  // 같은 기록이면 summary의 전달 투영은 다시 계산하지 않고(같은 결과), 전달이 바뀌면 다시 계산한다.
  const projection = counting(store);await get();assert.ok(!projection.bytes || projection.bytes < summary.bytes / 2 + 1, 'the delivery projection is reused while nothing changed');
  const row = store.get('deliveries', 'd-1');row.status = 'failed';row.finishedAt = NOW;store.put('deliveries', row);
  const after = await (await fetch(`${web.origin}/api/state/summary`, { headers: { Authorization: `Bearer ${web.adminToken}` } })).json();
  assert.equal(after.deliveries.find(d => d.id === 'd-1')?.status, 'failed', 'a changed delivery shows up in the next summary');
});
