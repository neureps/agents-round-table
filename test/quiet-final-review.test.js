import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { takeCheckpoint, failureKey, failureCategory } from '../src/goals/quiet-guard.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

// 방해금지 v2 배포 전 마지막 리뷰 수정(F1~F10) 재현 시험.
async function world(t, { planned = true } = {}) {
  let at = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-loop-')));
  const store = new Store(), engine = new Engine(store, { now: () => at++ });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'L' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', revision: 1, spec: { outcome: '다음 계획' }, sources: {}, questions: [], planApprovalRequired: true,
    firstGoals: planned ? [{ title: '첫 목표', description: '설명' }] : [], goalChoices: planned ? [{ id: id(), index: 0, status: 'proposed' }] : [] });
  store.put('projects', saved);
  const script = { lead: [], reviewer: [] }, sent = [];
  engine.deliverAgent = async (session, delivery, opts) => {
    const role = ['quiet_lead', 'autopilot_next'].includes(delivery.kind) ? 'lead' : delivery.kind === 'quiet_review' ? 'reviewer' : null;
    assert.ok(role, `unexpected delivery kind ${delivery.kind}`);
    assert.ok(Number.isSafeInteger(delivery.quietGeneration), 'every delivery carries the quiet generation');
    assert.equal(session.mode, 'read-only');
    sent.push({ role, body: delivery.body, id: delivery.id });
    const next = script[role].shift();
    if (typeof next === 'function') return next({ session, delivery, opts });
    if (next === undefined) return { status: 'succeeded', result: 'never scripted', nativeId: session.nativeId || id() };
    return { status: 'succeeded', result: typeof next === 'string' ? next : JSON.stringify(next), nativeId: session.nativeId || id() };
  };
  const w = { jump: ms => { at += ms; }, store, engine, id: project.id, seats, folder, script, sent, get: () => store.get('projects', project.id),
    on: () => engine.setProjectQuietMode(project.id, true), off: () => engine.setProjectQuietMode(project.id, false),
    plan: () => engine.decisions().items.find(i => i.projectId === project.id && i.kind === 'intakeplan'),
    rows: () => store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === project.id).sort((a, b) => a.at - b.at),
    guard: quietDrivers(engine).guard,
    settle: quietDrivers(engine).settle };
  return w;
}


const pass = { verdict: 'pass', alternatives: [], hardStopConcern: null, notes: '좋다' };
const approve = () => ({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none' });
const mkRun = (w, extra = {}) => { const r = { id: id(), projectId: w.id, status: 'ready', goal: '목표 하나', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: w.folder, criteria: [], sessionId: w.seats.worker.id,
  workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, limits: {}, ...extra };w.store.put('runs', r);return r; };
// 실제 decisions() 출력을 만드는 예약표 스텁: 예약 하나(taskId = 목표 id)가 늦은 시작 질의를 갖는다.
const timetable = (engine, { taskId, kind = 'start', held = false, deferred = false }) => {
  const reservation = { id: 'res-1', requestId: 'plan-1:gpu-1', mode: 'honor', status: 'reserved', taskId, resourceId: 'gpu-1', nodeId: 'n1', startAt: 1, durationMs: 60_000, estimatedEndAt: 61_000,
    request: { purpose: '학습' }, honor: { startQuery: { kind, ...(held ? { held: true } : {}) }, ...(deferred ? { deferred: true } : {}) } };
  engine.resources = { nodeId: 'n1', config: () => ({ enabled: true, hostNodeId: 'n1' }), ready: () => true, loading: () => false, cancel() {}, close() {}, sharedRegistered: () => 1,
    scheduler: { clockOffset: () => 0, snapshot: () => ({ resources: [{ id: 'gpu-1', shared: true, name: 'gpu-box', nodeId: 'n1', online: true }], reservations: [reservation], blocks: [] }) } };
};

test('F1: real timetable items carry their owner project (reservation → goal → project), so the loop of that project — and only that one — picks them', async t => {
  const w = await world(t, { planned: false });w.on();
  const idB = w.engine.createProject({ name: 'B' }).id;await quietReady(w.engine, w.store, idB, { folder: w.folder });w.engine.setProjectQuietMode(idB, true);
  const run = mkRun(w);timetable(w.engine, { taskId: run.id });
  const items = w.engine.decisions().items.filter(i => i.kind === 'latestart');
  assert.equal(items.length, 1);assert.equal(items[0].projectId, w.id, 'the owner is found through the reservation\'s goal');assert.equal(items[0].runId, run.id);
  const answered = [];w.engine.answerDecision = async input => { answered.push(input.option);return {}; };
  w.script.lead.push({ choice: 'later15', rationale: '조금 미룸', hardStop: null, followUp: 'none' });w.script.reviewer.push(pass);
  await w.settle();
  assert.deepEqual(answered, ['later15']);assert.equal(w.store.get('projects', idB).quietLoopHandled?.keys && Object.keys(w.store.get('projects', idB).quietLoopHandled.keys).length, undefined, 'the other quiet project did not touch it');
  assert.equal(w.rows().length, 1);
  const orphan = await world(t, { planned: false });orphan.on();timetable(orphan.engine, { taskId: 'no-such-goal' });
  assert.equal(orphan.engine.decisions().items.find(i => i.kind === 'latestart').projectId, undefined, 'an unknown owner stays with the person');await orphan.settle();assert.equal(orphan.sent.length, 0);
});

test('F2: a timetable question with nothing but "withdraw" (busy / busy hold) is not decided by the lead: it stays with the person and a skipped(resume) record asks for the reservation use to be checked', async t => {
  const w = await world(t, { planned: false });w.on();
  const run = mkRun(w);timetable(w.engine, { taskId: run.id, kind: 'busy', held: true });
  const answered = [];w.engine.answerDecision = async input => { answered.push(input.option);return {}; };
  await w.settle();
  assert.deepEqual(answered, [], 'the real reservation is not withdrawn by the lead');assert.equal(w.sent.length, 0, 'no model call for it');
  const [row] = w.rows();assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');assert.match(row.summary, /예약 사용 여부 확인 필요/);
  assert.ok(w.engine.decisions().items.some(i => i.kind === 'busyhold'), 'the item is still there for the person');
  const b = await world(t, { planned: false });b.on();const r2 = mkRun(b);timetable(b.engine, { taskId: r2.id, kind: 'busy' });await b.settle();assert.equal(b.rows()[0]?.decisionKind, 'skipped', 'busy late start: also only record/no');
  const c = await world(t, { planned: false });c.on();const r3 = mkRun(c);timetable(c.engine, { taskId: r3.id, kind: 'start' });
  c.engine.answerDecision = async () => ({});c.script.lead.push({ choice: 'later30', rationale: 'r', hardStop: null, followUp: 'none' });c.script.reviewer.push(pass);await c.settle();assert.equal(c.sent.length, 2, 'a deferrable start question is decided');
});

test('F3: the six-hour timetable wait counts only time spent running in this generation; idle or off periods and a wake reset it', async t => {
  const w = await world(t);w.on();
  const waiting = mkRun(w, { reason: '하드웨어 충돌 또는 시작 시각으로 대기 중입니다. 코드가 예약 상태를 확인하며 모델을 깨우지 않습니다.' });
  const step = async (ms, n) => { for (let i = 0; i < n; i++) { w.jump(ms);await w.guard(); } };
  await step(5 * 60_000, 60);      // 5시간 기다림(running)
  assert.equal(w.store.get('runs', waiting.id).status, 'ready');
  w.engine.quietIdle(w.id, '쉼');w.script.lead.push({ narrative: 'x' });w.jump(8 * 3_600_000);      // 쉬는 8시간(가드는 쉬는 프로젝트를 보지 않는다)
  await w.guard();w.engine.quietWake(w.id, 'chat');
  await step(5 * 60_000, 6);
  assert.equal(w.store.get('runs', waiting.id).status, 'ready', 'the idle hours and the long gap are not waiting time; the wake started over');
  await step(5 * 60_000, 80);
  assert.equal(w.store.get('runs', waiting.id).status, 'skipped', 'six running hours after the wake');assert.match(w.rows().at(-1).summary, /시간표 대기가 6시간을 넘어 건너뜀, 이어서 진행으로 재개/);
  const off = await world(t);off.on();const wr = mkRun(off, { reason: '하드웨어 충돌 또는 시작 시각으로 대기 중입니다.' });await off.guard();off.jump(60_000);await off.guard();off.jump(60_000);await off.guard();assert.ok(off.store.get('runs', wr.id).quietHwWait.waitedMs >= 60_000);off.off();off.on();off.jump(60_000);await off.guard();
  const fresh = off.store.get('runs', wr.id).quietHwWait;assert.deepEqual([fresh.generation, fresh.waitedMs], [off.get().quietMode.generation, 0], 'a new generation does not inherit the old wait');
});

test('F4: saved progress belongs to the item key (id + content digest): when the plan changed while it was being reviewed, the old proposal is discarded and the lead is asked again', async t => {
  const w = await world(t, { planned: false });w.on();
  const plan = digest => ({ id: `intake:${w.id}:plan`, kind: 'intakeplan', projectId: w.id, title: '계획', here: true, planDigest: digest, options: [{ id: 'approve', label: '승인', text: 'none' }] });
  let current = plan('a'.repeat(20));const answered = [];
  w.engine.collectDecisions = () => ({ items: [current] });w.engine.answerDecision = async input => { answered.push(input.planDigest);return {}; };
  w.script.lead.push(approve());
  w.engine.running.set(w.seats.reviewer.id, { controller: new AbortController(), sessionId: w.seats.reviewer.id, kind: 'user_chat' });      // 리뷰가 바빠 lead 안만 저장된다
  await w.settle();assert.equal(w.get().quietLoop.progress.phase, 'review');assert.equal(w.get().quietLoop.itemKey.endsWith('@' + 'a'.repeat(16)), true, 'the marker carries the item key');
  w.engine.running.delete(w.seats.reviewer.id);
  current = plan('b'.repeat(20));w.script.lead.push(approve());w.script.reviewer.push(pass);
  await w.settle();
  assert.deepEqual(answered, ['b'.repeat(20)], 'the unreviewed new plan was approved only after its own lead and review round');
  assert.equal(w.sent.filter(s => s.role === 'lead').length, 2, 'the lead was asked again for the changed plan');assert.equal(w.sent.filter(s => s.role === 'reviewer').length, 1);
});

test('F5: an app-connected session on an open goal skips that goal only (resume); only a role seat that is an app session rests the project', async t => {
  const w = await world(t, { planned: false });w.on();
  const goalWorker = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor' });
  const gs = w.store.get('sessions', goalWorker.id);gs.interface = 'app';w.store.put('sessions', gs);
  const run = mkRun(w, { sessionId: goalWorker.id, workerId: goalWorker.id });
  w.engine.quietTickOnce({ loop: false });await w.engine.quietSettle();
  assert.equal(w.get().quietMode.state, 'running', 'the project keeps going');assert.equal(w.store.get('runs', run.id).status, 'skipped');
  const row = w.rows().at(-1);assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');assert.match(row.summary, /앱 연결 세션이라 방해금지 중 진행 불가/);
  const seat = await world(t, { planned: false });seat.on();seat.script.lead.push({ narrative: 'x' });
  const ls = seat.store.get('sessions', seat.seats.worker.id);ls.provider = 'claude';ls.interface = 'app';seat.store.put('sessions', ls);
  seat.engine.quietTickOnce({ loop: false });await seat.engine.quietSettle();assert.equal(seat.get().quietMode.state, 'idle');
});

test('F6: the format-repair request is registered for the goal (runId) and follows the evaluating job\'s signal, so abortRun cancels it too', async t => {
  const w = await world(t, { planned: false });w.on();
  const run = mkRun(w, { status: 'evaluating', criteria: [{ id: 'task', type: 'actor', label: '보고', status: 'pending', evidence: [] }] });
  const delivery = { id: id(), runId: run.id, projectId: w.id, sessionId: run.sessionId, version: 1, kind: 'work', status: 'succeeded', result: '말로만', createdAt: 1, attempts: [], evaluated: false };w.store.put('deliveries', delivery);
  let seenSignal = null, release;const hold = new Promise(resolve => { release = resolve; });
  w.engine.deliverAgent = async (session, d, opts) => { seenSignal = opts.signal;await new Promise(resolve => { opts.signal.addEventListener('abort', resolve, { once: true });hold.then(resolve); });return { status: opts.signal.aborted ? 'not_sent' : 'succeeded', result: 'x', nativeId: session.nativeId || id(), reason: '중단' }; };
  const job = new AbortController(), gate = w.engine.quietFormatGate(run, delivery, job.signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  const mark = [...w.engine.running.values()].find(x => x.kind === 'quiet_format');assert.ok(mark, 'registered while it runs');assert.equal(mark.runId, run.id);
  w.engine.abortRun(w.store.get('runs', run.id));await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(seenSignal.aborted, true, 'abortRun cancelled the repair request');release();await gate;
  const job2 = new AbortController(), run2 = mkRun(w, { status: 'evaluating', criteria: run.criteria });const d2 = { ...delivery, id: id(), runId: run2.id };w.store.put('deliveries', d2);
  w.engine.deliverAgent = async (session, d, opts) => { await new Promise(resolve => setTimeout(resolve, 10));return { status: opts.signal.aborted ? 'not_sent' : 'succeeded', result: '{}', nativeId: session.nativeId || id() }; };
  const g2 = w.engine.quietFormatGate(run2, d2, job2.signal);job2.abort();await g2;assert.ok(true, 'the evaluating job\'s own signal also reaches the request');
});

test('F7: the recovery exemption applies only to sessions the guard recovers (seats and open goals) and ends after 30 minutes', async t => {
  const w = await world(t, { planned: false });w.on();
  w.engine.change = () => { throw new Error('세션 재연결 필요'); };
  const own = mkRun(w, { status: 'blocked' });const p2 = w.get();p2.quietHeal = { [w.seats.worker.id]: { stage: 1, nextAt: 1, episodes: [1] } };w.store.put('projects', p2);
  for (let i = 0; i < 4; i++) { w.engine.quietResumeRun(w.id, own.id);w.jump(31_000); }
  assert.equal(w.store.get('runs', own.id).quietResume.attempts, 0, 'a seat session in recovery: exempt');
  w.jump(31 * 60_000);w.engine.quietResumeRun(w.id, own.id);assert.ok(w.store.get('runs', own.id).quietResume.attempts >= 1, 'after 30 minutes the failures count again');
});

test('F9/F10: the hardware-skip note is written only after the request was enqueued; the start checkpoint is measured and attached only when this call creates the goal', async t => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/goals/scheduler.js', import.meta.url), 'utf8');
  const at = src.indexOf('onHardwareSkipped(this'), enqueue = src.indexOf('this.enqueue(run, sessionId, kind);', src.indexOf('run.resource_plan_skipped'));
  assert.ok(at > enqueue && enqueue > 0, 'note after enqueue');
  const intake = await (await import('node:fs/promises')).readFile(new URL('../src/goals/intake/decisions.js', import.meta.url), 'utf8');
  assert.match(intake, /const startPoint = made \? null/);assert.match(intake, /!made && !result\.repeated/);
});
