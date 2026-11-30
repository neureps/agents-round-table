import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { quietReady } from './helpers/quiet-v2.js';

// 결함 147(2026-11-29): 사용자가 일시정지한 목표가 서버 재시작 직후 저절로 재개됐다. 방해금지의 연결 복구(재시작 → 재연결 → 재개)가 일시정지 표시를 보지 않았다.
async function world(t, { inflight = false } = {}) {
  let at = 1_000_000;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-pause-restart-'))), folder = path.join(root, 'work');
  await mkdir(folder);
  const store = new Store(), engine = new Engine(store, { now: () => at });
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: 'Game' });
  const seats = await quietReady(engine, store, project.id, { folder });
  engine.setProjectQuietMode(project.id, true);
  const run = { id: id(), projectId: project.id, status: 'waiting_review', goal: '렌더', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: folder, criteria: [], sessionId: seats.worker.id,
    workerId: seats.worker.id, reviewerId: seats.reviewer.id, coordinatorId: seats.lead.id, limits: { iterations: 10, messages: 30, durationMs: 3600000 }, iterationNote: null };
  store.put('runs', run);
  if (inflight) store.put('deliveries', { id: 'd', runId: run.id, projectId: project.id, sessionId: seats.reviewer.id, kind: 'review', status: 'running', version: 1, createdAt: at });
  engine.pauseProject(project.id);
  engine.reconnect = async key => { const s = store.get('sessions', key);s.state = 'idle';delete s.connectionIssue;store.put('sessions', s); };
  const get = () => store.get('runs', run.id);
  // 서버가 다시 뜬 뒤의 모양: 세션이 끊겨 있고 방해금지 복구가 재연결한 다음 막혔거나 멈춘 목표를 재개한다.
  const restart = async () => {
    for (const key of [seats.lead.id, seats.worker.id, seats.reviewer.id]) { const s = store.get('sessions', key);Object.assign(s, { state: 'disconnected', restartRecovered: true });store.put('sessions', s); }
    for (let round = 0; round < 3; round++) { for (const [seat, key] of engine.quietSeats(store.get('projects', project.id))) await engine.quietHealStep(project.id, seat, key, store.get('projects', project.id).quietMode.generation);at += 60_000; }
  };
  return { store, engine, id: project.id, run: run.id, get, restart, tick: () => { at += 3600_000; } };
}
const held = run => { assert.equal(run.status, 'paused');assert.ok(run.projectPause, 'the user’s pause mark stays'); };

test('a goal the user paused completely stays paused through a restart in Quiet Mode', async t => {
  const w = await world(t);
  held(w.get());
  await w.restart();
  held(w.get());
  const run = w.get();run.quietResume = { attempts: 1, nextAt: 0 };w.store.put('runs', run);
  w.tick();w.engine.quietBlockedTick(w.store.get('projects', w.id));
  held(w.get());assert.equal(w.get().quietResume, undefined);
  assert.throws(() => w.engine.change(w.run, 'resume', { by: 'quiet-lead' }), /일시정지/);
  held(w.get());
  w.engine.resumeProject(w.id);
  assert.equal(w.get().projectPause, null, 'the user’s own resume still works');
});
test('a goal paused while its request was still finishing stays paused after the restart settles it', async t => {
  const w = await world(t, { inflight: true });
  assert.equal(w.get().status, 'pausing');
  const delivery = w.store.get('deliveries', 'd');delivery.status = 'succeeded';delivery.evaluated = true;w.store.put('deliveries', delivery);
  w.engine.settlePause(w.run);
  held(w.get());
  await w.restart();
  held(w.get());
});
test('a goal still pausing when the server comes back is not resumed by the healing either', async t => {
  const w = await world(t, { inflight: true });
  await w.restart();
  assert.ok(w.get().projectPause);assert.ok(['pausing', 'paused'].includes(w.get().status));
});
