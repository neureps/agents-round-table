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

// 방해금지 v2 Q2-5 리뷰 수정(G1~G10) 재현 시험.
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
const run = (w, extra = {}) => { const r = { id: id(), projectId: w.id, status: 'paused', goal: '목표 하나', version: 1, iteration: 1, startedAt: 10, createdAt: w.store.all('runs').length + 1, criteria: [{ id: 'c', type: 'command', label: '체크', status: 'pending', evidence: [] }],
  sessionId: w.seats.worker.id, workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, limits: {}, ...extra };w.store.put('runs', r);return r; };
const uncertain = (w, r, extra = {}) => { const d = { id: id(), runId: r.id, projectId: w.id, sessionId: r.sessionId, version: 1, kind: 'work', status: 'uncertain', createdAt: 1, attempts: [], ...extra };w.store.put('deliveries', d);return d; };
const setState = (w, sessionId, state) => { const s = w.store.get('sessions', sessionId);s.state = state;w.store.put('sessions', s); };
const stubRun = w => { const calls = { reconcile: [], resume: [] };
  w.engine.reconcile = (key, decision) => { calls.reconcile.push([key, decision]);const d = w.store.get('deliveries', key);d.status = 'cancelled';w.store.put('deliveries', d); };
  w.engine.change = (key, action) => { calls.resume.push(key); };return calls; };

test('G1: the per-goal uncertain limit closes the delivery before skipping the goal', async t => {
  const w = await world(t, { planned: false });const calls = stubRun(w);w.on();
  const r = run(w, { quietUncertain: 3, quietCountsGen: w.get().quietMode.generation }), d = uncertain(w, r);w.engine.adapters.deliveryTrace = async () => ({ state: 'unknown' });
  await w.guard();
  assert.equal(w.store.get('runs', r.id).status, 'skipped');assert.deepEqual(calls.reconcile, [[d.id, 'abandon']]);assert.notEqual(w.store.get('deliveries', d.id).status, 'uncertain');
  assert.equal(w.store.get('deliveries', d.id).quietResolved.step, 'limit');
});

test('G2: after closing an uncertain delivery the session is not left "unknown" (work and loop deliveries); an unknown session without work is healed', async t => {
  const w = await world(t, { planned: false });stubRun(w);w.on();
  const r = run(w), d = uncertain(w, r);setState(w, w.seats.worker.id, 'unknown');w.engine.adapters.deliveryTrace = async () => ({ state: 'absent' });
  w.engine.reconnect = async () => { throw new Error('no inspect'); };
  await w.guard();assert.equal(w.store.get('sessions', w.seats.worker.id).state, 'idle', 'back to idle so resume can go on');assert.equal(w.store.get('deliveries', d.id).status, 'cancelled');
  const loop = { id: id(), runId: null, projectId: w.id, sessionId: w.seats.lead.id, kind: 'quiet_lead', status: 'uncertain', createdAt: 1, attempts: [] };w.store.put('deliveries', loop);setState(w, w.seats.lead.id, 'unknown');
  await w.guard();assert.equal(w.store.get('sessions', w.seats.lead.id).state, 'idle');
  const lone = await world(t, { planned: false });lone.on();setState(lone, lone.seats.worker.id, 'unknown');
  await lone.guard();assert.equal(typeof lone.get().quietHeal[lone.seats.worker.id].nextAt, 'number', 'an unknown session with no pending work starts a recovery episode');
});

test('G3: a failing resume backs off in time and ends in a skip with a record (never an unrecorded paused goal)', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w), calls = { resume: 0 };w.engine.change = () => { calls.resume++;throw new Error('담당 에이전트를 먼저 재연결하세요.'); };
  w.engine.quietResumeRun(w.id, r.id);assert.equal(calls.resume, 1);assert.equal(w.store.get('runs', r.id).quietResume.attempts, 1);
  for (let i = 0; i < 6; i++) { await w.guard(); }assert.equal(calls.resume, 1, 'no retry before the backoff time: ticks do not hammer it');
  const waits = [31_000, 121_000, 301_000, 901_000];
  for (const ms of waits) { w.jump(ms);await w.guard(); }
  assert.equal(calls.resume, 5);assert.equal(w.store.get('runs', r.id).status, 'skipped');
  const row = w.rows().find(x => /다시 이어 가지 못해/.test(x.summary));assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');
});

test('G4: a failed session replacement is counted before it is tried; an hour limit applies regardless of stage; an orphan new session is deleted', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w, { status: 'blocked', connectionCheck: 'failed', connectionFailedId: 't' });setState(w, w.seats.worker.id, 'disconnected');
  w.engine.change = () => {};w.engine.reconnect = async () => {};
  let creates = 0;const real = w.engine.createSession.bind(w.engine);w.engine.createSession = async input => { creates++;throw new Error('create failed'); };
  w.script.lead.push({ narrative: 'x' });
  for (let i = 0; i < 16; i++) { w.jump(310_000);await w.guard(); }
  assert.ok(creates <= 3, `at most 3 replacement attempts per hour, got ${creates}`);assert.ok(creates >= 1);
  assert.equal(w.store.get('runs', r.id).status, 'skipped');assert.equal(w.get().quietMode.idleReason, '복구 한도');
  const orphan = await world(t, { planned: false });orphan.on();setState(orphan, orphan.seats.worker.id, 'disconnected');
  const before = orphan.store.all('sessions').length, realCreate = orphan.engine.createSession.bind(orphan.engine);
  orphan.engine.createSession = async input => { const made = await realCreate(input);orphan.off();return made; };
  await orphan.engine.quietReplaceSession(orphan.id, 'worker', orphan.seats.worker.id, [], () => orphan.engine.quietLive(orphan.id, 1));
  assert.equal(orphan.store.all('sessions').length, before, 'the new session was removed because quiet was turned off meanwhile');
});

test('G5: leaving idle clears the rest marker; autopilot is skipped only while truly idle', async t => {
  const w = await world(t, { planned: false });w.on();w.script.lead.push({ narrative: 'x' });
  w.engine.quietIdle(w.id, '쉼 시험');assert.equal(w.get().quietMode.guardIdle, true);
  w.engine.stopAutopilot(w.id);assert.equal(w.get().quietMode.state, 'stopped_by_user');assert.equal(w.get().quietMode.guardIdle, undefined);
  w.engine.resumeAutopilot(w.id);assert.equal(w.get().quietMode.state, 'running');assert.equal(w.get().quietMode.guardIdle, undefined);
});

test('G6: a missing reviewer answer is counted (3 → idle); busy only waits without a model call', async t => {
  const w = await world(t, { planned: false });w.on();w.script.lead.push({ narrative: 'x' });
  w.engine.running.set(w.seats.reviewer.id, { sessionId: w.seats.reviewer.id, kind: 'user_chat' });
  const before = w.sent.length;for (let i = 0; i < 5; i++) assert.equal(await w.engine.quietConsultDone(w.id, '없음'), null);
  assert.equal(w.sent.length, before, 'busy: no model call');assert.equal(w.engine.quietCounterGet(w.get(), 'doneFails'), 0, 'busy is not counted');assert.equal(w.get().quietMode.state, 'running');
  w.engine.running.delete(w.seats.reviewer.id);
  w.script.reviewer.push('x', 'y', 'z', 'x', 'y', 'z', 'x', 'y', 'z');
  for (let i = 0; i < 3; i++) await w.engine.quietConsultDone(w.id, '없음');
  assert.equal(w.get().quietMode.state, 'idle');assert.equal(w.get().quietMode.idleReason, '남은 일 확인 실패');
  assert.ok(w.rows().filter(x => /검토 응답을 받지 못함/.test(x.summary)).length >= 3);
});

test('G7: one classifier for the loop and the tick (Korean and English permission words); a handled-by-loop run that re-blocks counts as access failures and is skipped at 3', async t => {
  const { accessBlockedReason } = await import('../src/goals/quiet-classify.js');
  for (const reason of ['접근 거부', '권한이 없습니다', 'Permission denied', 'operation not permitted', 'approval required', '허가되지 않았습니다']) { assert.equal(accessBlockedReason(reason), true, reason);assert.equal(failureCategory(reason), 'access', reason); }
  assert.equal(accessBlockedReason('테스트 실패'), false);assert.equal(failureCategory('연결 테스트 실패'), 'connection');
  const w = await world(t, { planned: false });w.on();
  const r = run(w, { status: 'blocked', reason: 'Permission denied: ssh lab-box' });
  const resumes = [];w.engine.change = key => { resumes.push(key);const x = w.store.get('runs', key);x.status = 'blocked';w.store.put('runs', x); };
  for (let i = 0; i < 4; i++) { await w.guard();w.jump(31 * 60_000 / 4); }
  assert.equal(resumes.length, 0, 'not touched while the loop could still handle it (before the long wait)');
  const p = w.get();p.quietLoopHandled = { generation: 1, keys: { [`blocked:${r.id}:i1`]: 1 } };w.store.put('projects', p);
  for (let i = 0; i < 14; i++) { await w.guard();w.jump(61_000); }
  assert.equal(w.store.get('runs', r.id).status, 'skipped', 'same access failure three times after the loop handled it');
  assert.equal(resumes.length, 2);
  const stale = await world(t, { planned: false });stale.on();
  const r2 = run(stale, { status: 'blocked', reason: '권한 없음: sudo' });
  await stale.guard();stale.jump(31 * 60_000);await stale.guard();stale.jump(1000);await stale.guard();
  assert.equal(stale.store.get('runs', r2.id).status, 'skipped');assert.equal(stale.rows().at(-1).decisionKind, 'access_denied');assert.match(stale.rows().at(-1).summary, /필요한 권한/);
});

test('G8: counters are per generation; a good parse, a wake and turning on again reset them (format failures count only consecutive ones)', async t => {
  const w = await world(t, { planned: false });w.on();w.script.lead.push({ narrative: 'x' });
  w.engine.quietAskFormatFailed(w.id);w.engine.quietAskFormatFailed(w.id);assert.equal(w.engine.quietCounterGet(w.get(), 'askFormat'), 2);
  w.engine.quietCounterReset(w.id, 'askFormat');w.engine.quietAskFormatFailed(w.id);assert.equal(w.engine.quietCounterGet(w.get(), 'askFormat'), 1, 'a good parse in between restarts the count');
  assert.equal(w.get().quietMode.state, 'running');
  w.engine.quietCounter(w.id, 'doneDisputes');w.engine.quietIdle(w.id, '쉼');w.engine.quietWake(w.id, 'chat');assert.equal(w.get().quietCounters, undefined, 'wake clears');
  w.engine.quietAskFormatFailed(w.id);w.off();w.on();assert.equal(w.engine.quietCounterGet(w.get(), 'askFormat'), 0, 'a new generation starts at zero');
  assert.equal(w.get().quietLoopRetry, undefined, 'the old per-project counter is gone');
});

test('G9: the checkpoint is measured at completion (not by a later tick) and a git timeout means "unknown": no checkpoint, and not counted as an empty diff', async t => {
  assert.equal(await takeCheckpoint('/work', { exec: async () => ({ code: null, reason: 'timeout', stdout: '' }) }), null, 'timeout → no checkpoint');
  const w = await world(t, { planned: false });w.on();
  const calls = [];const real = w.engine.quietOnRunCompleted.bind(w.engine);w.engine.quietOnRunCompleted = id2 => { calls.push(id2);return real(id2); };
  const r = run(w, { status: 'completed', quietCheckpoint: { kind: 'files', ref: 'files:x', stateId: 'a' } });
  const p = w.get();p.intake.folder = w.folder;w.store.put('projects', p);
  await w.guard();assert.equal(w.store.get('runs', r.id).quietDiff, undefined, 'a later guard tick does not measure');
  w.engine.quietOnRunCompleted(r.id);await w.guard();assert.equal(w.store.get('runs', r.id).quietDiff.empty, false, 'measured right at completion');
  const u = await world(t, { planned: false });u.on();u.script.lead.push({ narrative: 'x' });
  [1, 2, 3].forEach(() => run(u, { status: 'completed', quietDiff: { unknown: true } }));
  assert.equal(u.engine.quietIdleCheck(u.get(), u.store.all('runs')), false, 'unknown is not an empty diff');
  const { finalizeCompletion } = await import('../src/goals/lifecycle/checkpoint.js');
  const hooked = [];const c = await world(t, { planned: false });const stub = { store: c.store, now: () => 5, runSessionIds: () => [], quietOnRunCompleted: id2 => hooked.push(id2) };
  const done = run(c, { status: 'completed', quietCheckpoint: { kind: 'files', ref: 'f', stateId: 'a' } });
  c.store.transaction(() => { try { finalizeCompletion(stub, done.id, 1); } catch { /* 체크포인트 내용 검사는 이 시험의 관심사가 아니다 */ } });
  assert.deepEqual(hooked, [done.id], 'finalizeCompletion triggers the end measurement right after commit');
});

test('G10: a reservation slot start wakes only the project that uses that reservation\'s session', async t => {
  const a = await world(t, { planned: false });a.on();a.script.lead.push({ narrative: 'x' });a.engine.quietIdle(a.id, '쉼');
  const idB = a.engine.createProject({ name: 'B' }).id, seatsB = await quietReady(a.engine, a.store, idB, { folder: a.folder });
  a.engine.setProjectQuietMode(idB, true);a.script.lead.push({ narrative: 'y' });a.engine.quietIdle(idB, '쉼');
  a.engine.resources = { snapshot: () => ({ reservations: [{ id: 'rA', sessionId: a.seats.worker.id }, { id: 'rX', sessionId: 'nobody' }] }) };
  a.engine.quietGuardTick();
  a.store.event('resource.started', { reservationId: 'rX' }, 1);assert.equal(a.get().quietMode.state, 'idle');assert.equal(a.store.get('projects', idB).quietMode.state, 'idle', 'no one uses rX');
  a.store.event('resource.started', { reservationId: 'rA' }, 2);
  assert.equal(a.get().quietMode.state, 'running');assert.equal(a.store.get('projects', idB).quietMode.state, 'idle', 'the other project stays idle');
  a.store.event('resource.started', { reservationId: 'unknown' }, 3);assert.equal(a.store.get('projects', idB).quietMode.state, 'idle', 'an unknown reservation wakes nobody');
});

const approve = () => ({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none' });
test('checkpoint ②: the start checkpoint is taken inside decideIntakeGoal (the path of autopilot, decision loop and person alike), before the goal exists; a concurrent field update is not reverted by the attach', async t => {
  const w = await world(t);w.on();
  const p = w.get();p.intake.folder = w.folder;w.store.put('projects', p);
  w.script.lead.push(approve(), approve());w.script.reviewer.push(pass, pass);      // 계획 승인 → 첫 목표 시작 항목
  const order = [];
  const take = w.engine.quietTakeCheckpoint.bind(w.engine), attach = w.engine.quietAttachCheckpoint.bind(w.engine);
  w.engine.quietTakeCheckpoint = async project => { order.push(['take', w.store.all('runs').length]);return take(project); };
  w.engine.quietAttachCheckpoint = (runId, point) => { order.push(['attach', w.store.all('runs').length]);return attach(runId, point); };
  await w.settle();
  if (!w.store.all('runs').length) await w.engine.autoAdvance(w.id);      // 자동 진행이 시작하든 결정 루프가 시작하든 같은 decideIntakeGoal을 지난다
  const [run] = w.store.all('runs');
  assert.ok(run, 'the goal was started');assert.deepEqual(order, [['take', 0], ['attach', 1]], 'measured before the goal exists, attached right after');
  assert.ok(w.store.get('runs', run.id).quietCheckpoint?.ref);
  const later = await world(t);later.on();const r2 = { id: id(), projectId: later.id, status: 'paused', goal: 'g', version: 1, criteria: [], limits: {}, reason: '처음' };later.store.put('runs', r2);
  const fresh = later.store.get('runs', r2.id);fresh.reason = '다른 쪽이 바꿈';later.store.put('runs', fresh);
  later.engine.quietAttachCheckpoint(r2.id, { kind: 'files', ref: 'files:x', stateId: 's' });
  const after = later.store.get('runs', r2.id);assert.equal(after.reason, '다른 쪽이 바꿈');assert.equal(after.quietCheckpoint.ref, 'files:x');
  assert.equal(later.engine.quietAttachCheckpoint(r2.id, { kind: 'files', ref: 'files:y', stateId: 't' }).ref, 'files:x', 'a second attach keeps the first');
});

test('hardware ①: with a hardware controller that has no shared hardware registered the scheduler skips the reservation stage and says so once in the quiet record (an engine without any controller stays fail-closed); a goal waiting on the timetable too long is skipped so the others go on', async t => {
  const w = await world(t);w.on();
  w.engine.resources = { ready: () => true, loading: () => false, stage: () => 'plan', sharedRegistered: () => 0, cancel() {}, assertActive() {}, close() {}, config: () => ({ enabled: false }), snapshot: () => ({ resources: [], reservations: [] }) };
  const p = w.get();p.intake.folder = w.folder;w.store.put('projects', p);
  w.script.lead.push(approve(), approve());w.script.reviewer.push(pass, pass);await w.settle();
  if (!w.store.all('runs').length) await w.engine.autoAdvance(w.id);
  await w.engine.tick();await w.engine.tick();
  const [run] = w.store.all('runs');
  assert.equal(run.requiresReservation, true);assert.equal(run.reservationSkipped, true, 'no shared hardware: the planning stage is skipped by the scheduler (the real path)');
  assert.notEqual(run.reason, '검토 후 시작하세요.', 'the goal was started, not left for a person');
  const notes = w.rows().filter(r => /공유 하드웨어가 없어 예약 단계를 건너뛰고 시작함/.test(r.summary));assert.equal(notes.length, 1);assert.equal(notes[0].followUp, 'none');
  w.engine.quietNoteHardwareSkipped(run.id);assert.equal(w.rows().filter(r => /예약 단계를 건너뛰고/.test(r.summary)).length, 1, 'once per goal');
  // 예약표 충돌 대기: running으로 6시간 기다리면 그 목표만 건너뛴다(틱 사이 10분 이내의 시간만 센다)
  const waiting = { id: id(), projectId: w.id, status: 'ready', goal: '기다리는 목표', version: 1, criteria: [], limits: {}, reason: '하드웨어 충돌 또는 시작 시각으로 대기 중입니다. 코드가 예약 상태를 확인하며 모델을 깨우지 않습니다.', requiresReservation: true };
  w.store.put('runs', waiting);
  for (let i = 0; i < 60; i++) { await w.guard();w.jump(5 * 60_000); }
  assert.equal(w.store.get('runs', waiting.id).status, 'ready', 'still waiting after 5 hours');
  for (let i = 0; i < 30; i++) { await w.guard();w.jump(5 * 60_000); }
  assert.equal(w.store.get('runs', waiting.id).status, 'skipped');const row = w.rows().at(-1);assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');assert.match(row.summary, /시간표 대기가 6시간을 넘어 건너뜀, 이어서 진행으로 재개/);
  const moved = { ...waiting, id: id(), reason: '실행 요청이 저장됐습니다.', quietHwWait: { generation: 1, last: 1, waitedMs: 5 } };w.store.put('runs', moved);await w.guard();assert.equal(w.store.get('runs', moved.id).quietHwWait, undefined, 'a goal that stopped waiting loses its counter');
});

test('hardware ②: timetable items (late start, busy hold, release) go to the decision loop; the lead cannot "record" a start it cannot verify', async t => {
  const w = await world(t, { planned: false });
  const r = { id: id(), projectId: w.id, status: 'ready', goal: 'g', version: 1, criteria: [], limits: {} };w.store.put('runs', r);
  const item = (kind, options) => ({ id: `${kind}:x1`, kind, projectId: w.id, lateStartId: 'x1', title: 'gpu-box', here: true, detail: '예약이 아직 시작되지 않았습니다', options });
  const opts = [{ id: 'later15', label: '15분 뒤', text: 'none' }, { id: 'record', label: '시작한 것으로 기록', text: 'none' }, { id: 'no', label: '쓰지 않음', text: 'none' }];
  w.engine.collectDecisions = () => ({ items: [item('latestart', opts)] });
  const answered = [];w.engine.answerDecision = async input => { answered.push(input.option);return {}; };
  w.script.lead.push({ choice: 'later15', rationale: '조금 미룸', hardStop: null, followUp: 'none' });w.script.reviewer.push(pass);
  w.on();await w.settle();
  assert.deepEqual(answered, ['later15']);assert.doesNotMatch(w.sent[0].body, /"id":"record"/, 'the record option is not offered');assert.match(w.sent[0].body, /"id":"later15"/);
  // 반납 확인은 총괄이 확인할 수 없는 사실이라 사용자 몫으로 남기고 기록만 한다(모델 호출 없음)
  const b = await world(t, { planned: false });b.engine.collectDecisions = () => ({ items: [{ id: 'release:r1', kind: 'release', projectId: b.id, releaseId: 'r1', title: 'gpu-box', here: true, options: [{ id: 'release', label: '반납 확인', text: 'none' }] }] });
  const done = [];b.engine.answerDecision = async input => { done.push(input.option);return {}; };b.on();await b.settle();
  assert.deepEqual(done, []);assert.equal(b.sent.length, 0);const [rel] = b.rows();assert.equal(rel.decisionKind, 'skipped');assert.equal(rel.followUp, 'resume');assert.match(rel.summary, /반납 확인 필요/);
});

test('rehearsal finding: a failed resume is not counted while the goal\'s session is in an active recovery episode (it would skip the goal before the ladder can replace the session)', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = { id: id(), projectId: w.id, status: 'blocked', goal: 'g', version: 1, criteria: [], limits: {}, sessionId: w.seats.worker.id, workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id };w.store.put('runs', r);
  w.engine.change = () => { throw new Error('담당 에이전트를 먼저 재연결하세요.'); };
  const p = w.get();p.quietHeal = { [w.seats.worker.id]: { stage: 1, nextAt: 1, episodes: [1] } };w.store.put('projects', p);
  for (let i = 0; i < 8; i++) { w.engine.quietResumeRun(w.id, r.id);w.jump(31_000); }
  const cur = w.store.get('runs', r.id);assert.equal(cur.status, 'blocked', 'not skipped');assert.equal(cur.quietResume.attempts, 0, 'not counted');assert.equal(cur.quietResume.healing, true);
  const q = w.get();q.quietHeal = {};w.store.put('projects', q);      // 복구가 끝난 뒤에는 일반 규칙: 5번째 실패에 건너뛴다
  for (let i = 0; i < 6; i++) { w.engine.quietResumeRun(w.id, r.id); }
  assert.equal(w.store.get('runs', r.id).status, 'skipped');
});

test('rehearsal finding: fixing a goal with keepCriteria keeps the server-added origin mark of the default result confirmation (otherwise the loop would take it for a user-written check); a user-written check stays unmarked', async t => {
  const w = await world(t, { planned: false });
  const criteria = [{ id: 'task', type: 'actor', label: '보고', status: 'pending', evidence: [] },
    { id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [], origin: { kind: 'system_default_result_confirmation', version: 1 } },
    { id: 'mine', type: 'manual', label: '내가 정한 확인', status: 'pending', evidence: [] }];
  const r = { id: id(), projectId: w.id, status: 'blocked', goal: '원래 목표', version: 1, iteration: 1, criteria, limits: { durationMs: 1e6, iterations: 9, messages: 9, noProgress: 3 }, sessionId: w.seats.worker.id, workerId: w.seats.worker.id,
    reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, cwd: w.folder, requiresReservation: true, reservationSkipped: true, history: [] };
  w.store.put('runs', r);
  await w.engine.revise(r.id, { goal: '원래 목표 (고침)', description: '고친 설명', keepCriteria: true });
  const after = w.store.get('runs', r.id);
  assert.deepEqual(after.criteria.map(c => [c.id, c.origin?.kind ?? null]), [['task', null], ['user_confirm', 'system_default_result_confirmation'], ['mine', null]]);
  assert.deepEqual(after.criteria.map(c => c.status), ['pending', 'pending', 'pending'], 'the verdicts start over, the mark stays');
});
