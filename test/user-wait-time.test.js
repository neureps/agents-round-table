import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { quietReady } from './helpers/quiet-v2.js';
import { transition } from '../src/goals/run-state.js';
import { elapsedMs } from '../src/goals/run-clock.js';

// 사용자 결정(2026-11-26): 사용자를 기다린 시간은 목표의 시간 한도와 프로젝트 시간 예산에 넣지 않는다. 에이전트가 실제로 일한 시간만 센다.
const HOUR = 3600000;
async function world(t) {
  let now = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-wait-')));
  const store = new Store(), engine = new Engine(store, { now: () => now });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'W' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const run = await engine.createRun({ projectId: project.id, sessionId: seats.worker.id, decisionFlow: false, goal: 'g', criteria: [{ id: 'c', label: 'c', type: 'actor' }], maxMinutes: 60 });
  return { store, engine, id: project.id, run, tick: ms => { now += ms; }, at: () => now };
}

test('wait exclusion: hours in awaiting_user or blocked do not count; real work over the limit still stops', async t => {
  const w = await world(t);
  const r = w.store.get('runs', w.run.id);r.startedAt = w.at();r.status = 'monitoring';w.store.put('runs', r);
  w.tick(10 * 60000);                       // 10분 일함
  const a = w.store.get('runs', w.run.id);transition(a, 'awaiting_user');w.store.put('runs', a);
  w.tick(13 * HOUR);                        // 사용자 대기 13시간
  assert.equal(w.engine.elapsed(w.store.get('runs', w.run.id)), 10 * 60000, 'waiting for the user does not add to elapsed');
  assert.equal(w.engine.capacity(w.store.get('runs', w.run.id)), null, 'the 60-minute limit is not reached after 13 hours of waiting');
  const b = w.store.get('runs', w.run.id);transition(b, 'ready');w.store.put('runs', b);      // 수정 요청 뒤 다시 일한다
  assert.equal(w.engine.elapsed(w.store.get('runs', w.run.id)), 10 * 60000);
  w.tick(20 * 60000);
  const c = w.store.get('runs', w.run.id);transition(c, 'blocked');w.store.put('runs', c);
  w.tick(5 * HOUR);
  assert.equal(w.engine.elapsed(w.store.get('runs', w.run.id)), 30 * 60000, 'blocked waiting is excluded too');
  const d = w.store.get('runs', w.run.id);transition(d, 'ready');w.store.put('runs', d);
  w.tick(40 * 60000);
  assert.match(w.engine.capacity(w.store.get('runs', w.run.id)) || '', /시간 상한/, 'real work past the limit still stops the goal');
});

test('wait exclusion: pure elapsed formula subtracts closed and open waits and stays disjoint from pauses', () => {
  assert.equal(elapsedMs({ startedAt: 0, userWaitMs: 2000, waitSince: 8000 }, 10000), 6000);
  assert.equal(elapsedMs({ startedAt: 0, pausedMs: 1000 }, 10000), 9000);
  assert.equal(elapsedMs({ startedAt: 0, waitSince: 3000, pausedAt: 5000 }, 10000), 3000, 'an open pause ends the open wait at the pause start');
});

test('project time budget counts agent work spans (merged), not the wall clock the user kept the project waiting', async t => {
  const w = await world(t);
  const base = w.at();
  const mk = (id, from, to) => w.store.put('deliveries', { id, projectId: w.id, runId: null, sessionId: 's', kind: 'user_chat', status: 'succeeded', createdAt: from, finishedAt: to, attempts: [] });
  mk('d1', base + 5 * 60000, base + 20 * 60000);
  mk('d2', base + 10 * 60000, base + 35 * 60000);      // 겹침: 합쳐 30분
  w.tick(10 * HOUR);                                      // 사용자 대기 10시간
  assert.equal(Math.round(w.engine.projectWorkMinutes(w.id, base)), 30);
  assert.equal(Math.round(w.engine.projectWorkMinutes(w.id, base + 25 * 60000)), 10, 'only the part after the budget base counts');
  const ap = { budget: { rounds: null, goals: null, minutes: 360 }, budgetBase: { goals: 0, rounds: 0, at: base } };
  assert.equal(w.engine.autoBudgetReached(ap, { id: w.id }), null, '10 hours of waiting + 30 minutes of work is under 360 minutes');
  mk('d3', base + 40 * 60000, base + 40 * 60000 + 340 * 60000);
  assert.match(w.engine.autoBudgetReached(ap, { id: w.id }) || '', /예산\(360분\)/);
});
