import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { quietReady } from './helpers/quiet-v2.js';
import { goalNo } from '../public/lib/goal-no.js';
import { numberedTitle } from '../src/goals/plain-report.js';

// 사용자 요청(2026-11-26): 목표 앞에 프로젝트 안에서 만든 순서의 고정 번호(「1. 」)를 붙인다.
async function world(t) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-seq-')));
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const make = async name => {
    const project = engine.createProject({ name });
    const seats = await quietReady(engine, store, project.id, { folder });
    const goal = n => { for (const r of store.all('runs').filter(x => x.projectId === project.id && x.status !== 'completed' && x.status !== 'cancelled')) { r.status = 'completed';store.put('runs', r); } return engine.createRun({ projectId: project.id, sessionId: seats.worker.id, decisionFlow: false, goal: `목표 ${n}`, criteria: [{ id: 'c', label: 'c', type: 'actor' }] }); };
    return { project, goal };
  };
  return { store, engine, make };
}

test('goal numbers: created order per project, independent across projects, unchanged by status changes or new goals', async t => {
  const w = await world(t);
  const a = await w.make('A'), b = await w.make('B');
  const a1 = await a.goal(1), b1 = await b.goal(1), a2 = await a.goal(2);
  assert.deepEqual([a1.seq, a2.seq, b1.seq], [1, 2, 1]);
  for (const [id, status] of [[a1.id, 'completed'], [a2.id, 'cancelled']]) { const r = w.store.get('runs', id);r.status = status;w.store.put('runs', r); }
  const a3 = await a.goal(3);
  assert.equal(a3.seq, 3);
  assert.deepEqual([a1.id, a2.id].map(id => w.store.get('runs', id).seq), [1, 2], 'existing numbers stay');
  assert.equal(numberedTitle(w.store.get('runs', a3.id)), '3. 목표 3');
  assert.equal(goalNo(a3), '3. ');
  assert.equal(goalNo({}), '');
});

test('goal numbers: the project keeps its last number, so a number is never handed out twice', async t => {
  const w = await world(t);
  const a = await w.make('A');
  await a.goal(1);
  const p = w.store.get('projects', a.project.id);p.runSeq = 7;w.store.put('projects', p);
  assert.equal((await a.goal(2)).seq, 8);
});

test('goal numbers: old goals without a number are filled once in createdAt order', async t => {
  const w = await world(t);
  const a = await w.make('A');
  const r1 = await a.goal(1), r2 = await a.goal(2), r3 = await a.goal(3);
  for (const [r, at] of [[r1, 300], [r2, 100], [r3, 200]]) { const x = w.store.get('runs', r.id);delete x.seq;x.createdAt = at;w.store.put('runs', x); }
  const p = w.store.get('projects', a.project.id);delete p.runSeq;w.store.put('projects', p);
  assert.equal(w.engine.backfillRunSeq(), 3);
  assert.deepEqual([r2, r3, r1].map(r => w.store.get('runs', r.id).seq), [1, 2, 3]);
  assert.equal(w.engine.backfillRunSeq(), 0, 'second run changes nothing');
  assert.equal((await a.goal(4)).seq, 4);
});
