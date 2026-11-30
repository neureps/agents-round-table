import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import http from 'node:http';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';

// F4·F5(리뷰 2026-10-19): 취소는 그 목표가 소유한 job만, 목표에 귀속된 연결 테스트는 정지·재개에 참여한다.
// repro-pause-isolation.mjs의 두 장면(unrelated_stop, project_pause_gate)을 기대값을 뒤집어 옮겼다. 모든 파일은 임시 폴더에 둔다.
async function world(t, options = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-job-owner-'))), store = new Store(), adapters = new CliAdapters();
  const engine = new Engine(store, { adapters, ...options });
  t.after(async () => {
    await engine.shutdown();
    store.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const settle = () => Promise.all([...engine.running.values()].map(job => job.promise));
  const cycle = async () => {
    await engine.tick();
    await settle();
  };
  const agent = (mode = 'workspace-write', extra = {}) => engine.createSession({ provider: 'codex', cwd, mode, ...extra });
  return { cwd, store, adapters, engine, settle, cycle, agent };
}
const gate = () => Promise.withResolvers();

// 장면 하나: 결과 JSON '{}'로 끝나는 가짜 공급자. hold(session, delivery)가 Promise를 반환하면 그 Promise가 완료될 때까지 기다린다.
function provider(w, hold = () => null) {
  const signals = new Map(), entered = new Map();
  w.adapters.deliver = async (session, delivery, options) => {
    signals.set(`${session.id}:${delivery.kind}`, options.signal);
    entered.get(`${session.id}:${delivery.kind}`)?.resolve();
    const wait = hold(session, delivery);
    if (wait) await wait;
    return { status: options.signal.aborted ? 'cancelled' : 'succeeded', nativeId: session.nativeId || id(), result: '{}' };
  };
  return {
    signalOf: (session, kind) => signals.get(`${session.id}:${kind}`),
    entered: (session, kind) => {
      const door = gate();
      entered.set(`${session.id}:${kind}`, door);
      return door.promise;
    }
  };
}
const reviewConfig = reviewer => ({ reviewerId: reviewer.id, criteria: [{ label: 'review', type: 'reviewer' }], decisionFlow: false });

test('F4: stopping goal B does not abort the review job that goal A owns on the shared reviewer', async t => {
  const w = await world(t), release = gate();
  const p = provider(w, (session, delivery) => (delivery.kind === 'review' ? release.promise : null));
  const [a, b, reviewer] = [await w.agent(), await w.agent(), await w.agent('read-only', { role: 'reviewer' })];
  const first = await w.engine.createRun({ ...reviewConfig(reviewer), sessionId: a.id, goal: 'A' });
  const second = await w.engine.createRun({ ...reviewConfig(reviewer), sessionId: b.id, goal: 'B' });
  const inside = p.entered(reviewer, 'review');
  w.engine.change(first.id, 'resume');
  await w.cycle();
  await w.engine.tick();
  await inside;
  const job = w.engine.running.get(reviewer.id);
  assert.equal(job.runId, first.id, 'the review job belongs to A');
  assert.deepEqual([job.sessionId, job.kind], [reviewer.id, 'review'], 'jobs carry their owner, session and kind');
  assert.ok(job.deliveryId);
  w.engine.change(second.id, 'stop');
  assert.equal(p.signalOf(reviewer, 'review').aborted, false, 'B\'s stop leaves A\'s review running');
  assert.equal(w.engine.running.get(reviewer.id), job);
  release.resolve();
  await w.settle();
  const review = w.store.all('deliveries').find(d => d.runId === first.id && d.kind === 'review');
  assert.equal(review.status, 'succeeded', 'A\'s review finished normally');
});

test('F4: stopping the goal that owns the review job does abort it', async t => {
  const w = await world(t), release = gate();
  const p = provider(w, (session, delivery) => (delivery.kind === 'review' ? release.promise : null));
  const [a, reviewer] = [await w.agent(), await w.agent('read-only', { role: 'reviewer' })];
  const run = await w.engine.createRun({ ...reviewConfig(reviewer), sessionId: a.id, goal: 'A' });
  const inside = p.entered(reviewer, 'review');
  w.engine.change(run.id, 'resume');
  await w.cycle();
  await w.engine.tick();
  await inside;
  w.engine.change(run.id, 'stop');
  assert.equal(p.signalOf(reviewer, 'review').aborted, true);
  release.resolve();
  await w.settle();
});

test('F4: a time limit on goal B aborts B\'s own job but not the shared reviewer\'s job of goal A', async t => {
  const w = await world(t), releaseReview = gate();
  const p = provider(w, (session, delivery) => (delivery.kind === 'review' ? releaseReview.promise : null));
  const [a, b, reviewer] = [await w.agent(), await w.agent(), await w.agent('read-only', { role: 'reviewer' })];
  const first = await w.engine.createRun({ ...reviewConfig(reviewer), sessionId: a.id, goal: 'A' });
  const second = await w.engine.createRun({ ...reviewConfig(reviewer), sessionId: b.id, goal: 'B', maxMinutes: 1 });
  const reviewing = p.entered(reviewer, 'review');
  w.engine.change(first.id, 'resume');
  await w.cycle();
  await w.engine.tick();
  await reviewing;
  // B(같은 리뷰를 쓰는 다른 목표)가 실행 중인 것으로 만들고 시간 상한을 지난 것으로 둔다. B의 작업 job은 가짜로 등록한다.
  const late = w.engine.run(second.id);
  Object.assign(late, { status: 'waiting_result', startedAt: Date.now() - 3 * 60000 });
  w.store.put('runs', late);
  const own = new AbortController();
  w.engine.running.set(b.id, { controller: own, promise: Promise.resolve(), runId: second.id, sessionId: b.id, deliveryId: null, kind: 'work' });
  await w.engine.tick();
  assert.equal(w.engine.run(second.id).status, 'limit_reached');
  assert.equal(own.signal.aborted, true, 'B\'s own job stops');
  assert.equal(p.signalOf(reviewer, 'review').aborted, false, 'A\'s review is untouched');
  w.engine.running.delete(b.id);
  releaseReview.resolve();
  await w.settle();
});

test('F4: a team goal\'s time limit aborts the job of the worker session the work was sent to, and nothing else', async t => {
  const w = await world(t);
  const [lead, worker, reviewer, bystander] = [await w.agent(), await w.agent(), await w.agent('read-only', { role: 'reviewer' }), await w.agent()];
  const run = await w.engine.createRun({ ...reviewConfig(reviewer), sessionId: lead.id, goal: 'team', maxMinutes: 1 });
  // 팀 목표(총괄 앱 세션 + 실행)를 저장 상태로 흉내 내고, 각 세션의 job을 가짜로 등록한다.
  const team = w.engine.run(run.id);
  Object.assign(team, { workerId: worker.id, requiresReservation: true, status: 'waiting_result', startedAt: Date.now() - 3 * 60000 });
  w.store.put('runs', team);
  const job = (sessionId, runId) => {
    const item = { controller: new AbortController(), promise: Promise.resolve(), runId, sessionId, deliveryId: null, kind: 'work' };
    w.engine.running.set(sessionId, item);
    return item.controller.signal;
  };
  const workerSignal = job(worker.id, run.id), leadSignal = job(lead.id, 'another-goal'), reviewerSignal = job(reviewer.id, 'another-goal');
  const bystanderSignal = job(bystander.id, run.id + '-x');
  assert.equal(w.engine.workSession(w.engine.run(run.id)), worker.id);
  await w.engine.tick();
  assert.equal(w.engine.run(run.id).status, 'limit_reached');
  assert.equal(workerSignal.aborted, true, 'the worker\'s job — owned by this goal — was aborted');
  assert.deepEqual([leadSignal.aborted, reviewerSignal.aborted, bystanderSignal.aborted], [false, false, false], 'jobs of other goals are untouched');
  for (const id of [worker.id, lead.id, reviewer.id, bystander.id]) w.engine.running.delete(id);
});

test('F4: abortOwned only touches a job whose owner is that goal', async t => {
  const w = await world(t);
  const session = await w.agent();
  const controller = new AbortController();
  w.engine.running.set(session.id, { controller, promise: Promise.resolve(), runId: 'goal-a', sessionId: session.id, deliveryId: null, kind: 'review' });
  assert.equal(w.engine.abortOwned('goal-b', session.id), false);
  assert.equal(controller.signal.aborted, false);
  assert.equal(w.engine.abortOwned('goal-a', session.id), true);
  assert.equal(controller.signal.aborted, true);
  assert.equal(w.engine.abortOwned('goal-a', 'no-such-session'), false);
  w.engine.running.delete(session.id);
});

// ---- F5 ---------------------------------------------------------------------------------------------------------------------------
// 연결 테스트 장면: 첫 turn 응답을 붙들 수 있고, 보낸 요청의 본문을 기록한다.
async function gateWorld(t, { first = gate(), diagnose = null, outcome = null } = {}) {
  const w = await world(t, { connectionGate: true });
  const calls = [];
  w.adapters.diagnose = diagnose || (async () => ({ canTest: true, checks: [] }));
  let token = null;
  w.adapters.deliver = async (session, delivery, options) => {
    token = delivery.body.match(/ROUNDTABLE_[a-f0-9-]+/)?.[0] || token;
    calls.push({ body: delivery.body, kind: delivery.kind || 'test' });
    if (calls.length === 1) await first.promise;
    if (outcome) { const forced = outcome(calls.length); if (forced) return forced; }
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: token };
  };
  const project = w.engine.createProject({ name: 'pause gate test' });
  const actor = await w.agent('read-only');
  const run = await w.engine.createRun({ sessionId: actor.id, projectId: project.id, goal: 'automatic connection gate', decisionFlow: false,
    criteria: [{ label: 'manual', type: 'manual' }] });
  const tests = () => calls.filter(call => /connection test/.test(call.body));
  return { ...w, calls, tests, project, actor, run, first };
}

test('F5: pausing the project while the first test turn runs collects that answer, sends no second request, and the job is tracked as the goal\'s', async t => {
  const g = await gateWorld(t);
  g.engine.change(g.run.id, 'resume');
  await g.engine.tick();
  await Promise.resolve();
  const job = g.engine.running.get(g.actor.id);
  assert.equal(job.runId, g.run.id, 'the automatic test job carries the goal');
  assert.equal(job.kind, 'connection-test');
  g.engine.pauseProject(g.project.id);
  assert.equal(g.engine.run(g.run.id).status, 'pausing', 'the goal waits for the in-flight turn instead of pausing at once');
  g.first.resolve();
  await g.settle();
  await g.engine.tick();
  assert.equal(g.tests().length, 1, 'no second connection request was sent');
  assert.equal(g.engine.run(g.run.id).status, 'paused');
  const test = g.engine.session(g.actor.id).connectionTest;
  assert.equal(test.status, 'paused');
  assert.deepEqual([test.checkpoint.nextTurn, test.modelCalls, test.responses.length], [1, 1, 1], 'the first answer was kept');
  assert.ok(g.engine.session(g.actor.id).nativeId, 'and so was the session id');
});

test('F5: after the project resumes the same native id gets only the remaining step — no repeated first request, no repeated id check', async t => {
  const g = await gateWorld(t);
  g.engine.change(g.run.id, 'resume');
  await g.engine.tick();
  g.engine.pauseProject(g.project.id);
  g.first.resolve();
  await g.settle();
  await g.engine.tick();
  const nativeId = g.engine.session(g.actor.id).nativeId;
  g.engine.resumeProject(g.project.id);
  for (let i = 0; i < 4; i++) await g.cycle();
  assert.equal(g.tests().filter(call => /Remember/.test(call.body)).length, 1, 'the first request was sent once');
  assert.equal(g.tests().filter(call => /same connection test/.test(call.body)).length, 1, 'the same-id resume turn was sent once');
  assert.equal(g.engine.session(g.actor.id).nativeId, nativeId, 'the same native id was used');
  assert.equal(g.engine.session(g.actor.id).connectionTest.status, 'succeeded');
  assert.equal(g.engine.session(g.actor.id).connectionTest.responses.length, 2);
});

test('F5: a pause during the preflight check sends no model request at all and resuming starts the real test once', async t => {
  const door = gate();
  const g = await gateWorld(t, { first: Promise.withResolvers(), diagnose: async () => { await door.promise; return { canTest: true, checks: [] }; } });
  g.first.resolve();
  g.engine.change(g.run.id, 'resume');
  await g.engine.tick();
  g.engine.pauseProject(g.project.id);
  door.resolve();
  await g.settle();
  await g.engine.tick();
  assert.equal(g.calls.length, 0, 'zero requests while paused');
  assert.equal(g.engine.session(g.actor.id).connectionTest.status, 'paused');
  g.engine.resumeProject(g.project.id);
  for (let i = 0; i < 4; i++) await g.cycle();
  assert.equal(g.tests().filter(call => /Remember/.test(call.body)).length, 1);
});

test('F5: an uncertain answer is never re-sent automatically, paused or not', async t => {
  const first = gate();
  first.resolve();
  const g = await gateWorld(t, { first, outcome: n => (n === 1 ? { status: 'uncertain', reason: 'no terminal event' } : null) });
  g.engine.change(g.run.id, 'resume');
  for (let i = 0; i < 4; i++) await g.cycle();
  assert.equal(g.tests().length, 1);
  for (let i = 0; i < 4; i++) {
    try { g.engine.change(g.run.id, 'resume'); } catch { /* a blocked goal may refuse to resume: that is the point */ }
    await g.cycle();
  }
  assert.equal(g.tests().length, 1, 'still one request after retries and more ticks');
  assert.equal(g.engine.session(g.actor.id).connectionTest.status, 'uncertain');
});

test('F5: a connection test the user started by hand has no owner goal and runs to the end', async t => {
  const first = gate();
  first.resolve();
  const g = await gateWorld(t, { first });
  const spare = await g.agent('read-only');
  g.engine.testSession(spare.id);
  assert.equal(g.engine.running.get(spare.id).runId, null);
  await g.settle();
  const test = g.engine.session(spare.id).connectionTest;
  assert.equal(test.status, 'succeeded');
  assert.equal(test.responses.length, 2, 'both turns were sent');
});

test('F5: stopping the goal aborts its own connection test job', async t => {
  const g = await gateWorld(t);
  g.engine.change(g.run.id, 'resume');
  await g.engine.tick();
  await Promise.resolve();
  const signalJob = g.engine.running.get(g.actor.id);
  g.engine.change(g.run.id, 'stop');
  assert.equal(signalJob.controller.signal.aborted, true);
  g.first.resolve();
  await g.settle();
  assert.equal(g.tests().length, 1, 'nothing more was sent');
});

async function pausedAtCheckpoint(t) {
  const g = await gateWorld(t);
  g.engine.change(g.run.id, 'resume');
  await g.engine.tick();
  g.engine.pauseProject(g.project.id);
  g.first.resolve();
  await g.settle();
  await g.engine.tick();
  assert.equal(g.engine.session(g.actor.id).connectionTest.status, 'paused');
  return g;
}

test('F5: a checkpoint is continued only for the same native id and connection instance, otherwise the test starts over', async t => {
  const changes = [['reconnected (new instance)', s => { s.instance = 'another-instance'; }], ['different native id', s => { s.nativeId = id(); }]];
  for (const [label, change] of changes) {
    const g = await pausedAtCheckpoint(t);
    const session = g.engine.session(g.actor.id);
    change(session);
    g.store.put('sessions', session);
    g.engine.resumeProject(g.project.id);
    for (let i = 0; i < 4; i++) await g.cycle();
    assert.equal(g.tests().filter(call => /Remember/.test(call.body)).length, 2, `${label}: the first request is sent again from the start`);
  }
});

test('F5: the checkpoint\'s token and bindings never reach the screen\'s JSON, only the step number', async t => {
  const g = await pausedAtCheckpoint(t);
  const token = g.engine.session(g.actor.id).connectionTest.checkpoint.token;
  assert.match(token, /^ROUNDTABLE_/);
  const web = await startServer({ store: g.store, engine: g.engine, port: 0, defaultCwd: g.cwd, onDiagnostic: () => {} });
  t.after(() => web.close());
  const body = await new Promise((resolve, reject) => {
    http.get(`${web.origin}/api/state`, { headers: { Authorization: `Bearer ${web.adminToken}` } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => resolve(Buffer.concat(parts).toString()));
    }).on('error', reject);
  });
  assert.equal(body.includes(token), false, 'the token is not in the response');
  const session = JSON.parse(body).sessions.find(s => s.id === g.actor.id);
  assert.deepEqual(session.connectionTest.checkpoint, { nextTurn: 1, newSession: true });
});

test('F5: resuming while the goal\'s connection test round is still in flight explains the cause', async t => {
  const g = await gateWorld(t);
  g.engine.change(g.run.id, 'resume');
  await g.engine.tick();
  await Promise.resolve();
  g.engine.change(g.run.id, 'pause');
  assert.throws(() => g.engine.change(g.run.id, 'resume'), error => error.status === 409 && /연결 테스트가 진행 중입니다\. 끝난 뒤 재개하세요\./.test(error.message));
  g.first.resolve();
  await g.settle();
});
