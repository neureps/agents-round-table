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
import { quietLoopKey } from '../src/goals/quiet-loop.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

// 방해금지 v2 Q2-5: 배관 복구와 끝없는 실행 가드.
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
const run = (w, extra = {}) => { const r = { id: id(), projectId: w.id, status: 'paused', goal: '목표 하나', version: 1, startedAt: 10, createdAt: w.store.all('runs').length + 1, criteria: [{ id: 'c', type: 'command', label: '체크', status: 'pending', evidence: [] }],
  sessionId: w.seats.worker.id, workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, limits: {}, ...extra };w.store.put('runs', r);return r; };
const uncertain = (w, r, extra = {}) => { const d = { id: id(), runId: r.id, projectId: w.id, sessionId: r.sessionId, version: 1, kind: 'work', status: 'uncertain', createdAt: 1, attempts: [], ...extra };w.store.put('deliveries', d);return d; };
const spy = w => { const calls = { recover: [], reconcile: [], resume: [] };
  w.engine.recoverReply = async key => { calls.recover.push(key);return {}; };
  w.engine.reconcile = (key, decision) => { calls.reconcile.push([key, decision]);const d = w.store.get('deliveries', key);d.status = 'cancelled';w.store.put('deliveries', d); };
  w.engine.change = (key, action) => { calls.resume.push([key, action]); };
  return calls; };
const setTrace = (w, trace) => { w.engine.adapters.deliveryTrace = async () => trace; };

test('uncertain ①: the reply is found in the provider transcript, collected through the normal path, and the goal continues', async t => {
  const w = await world(t, { planned: false });const calls = spy(w);w.on();
  const r = run(w), d = uncertain(w, r);
  setTrace(w, { state: 'replied', reply: { status: 'succeeded', result: '결과', nativeId: 'n' } });
  await w.guard();
  assert.deepEqual(calls.recover, [d.id]);assert.deepEqual(calls.resume, [[r.id, 'resume']]);assert.equal(calls.reconcile.length, 0);
  assert.equal(w.store.get('deliveries', d.id).quietResolved.step, 'replied');
  const [row] = w.rows();assert.equal(row.decisionKind, 'recovery');assert.deepEqual(row.evidence, [d.id]);
  await w.guard();assert.equal(calls.recover.length, 1, 'resolved once');
});

test('uncertain ②: no trace of the request → abandon the old delivery and continue once with a new delivery ID; never the same ID', async t => {
  const w = await world(t, { planned: false });const calls = spy(w);w.on();
  const r = run(w), d = uncertain(w, r);
  setTrace(w, { state: 'absent' });
  await w.guard();
  assert.deepEqual(calls.reconcile, [[d.id, 'abandon']]);assert.deepEqual(calls.resume, [[r.id, 'resume']]);assert.equal(calls.recover.length, 0);
  assert.equal(w.store.get('runs', r.id).handoff, undefined, 'a plain resend carries no state brief');
  assert.equal(w.rows()[0].decisionKind, 'retry');
  assert.equal(w.store.all('deliveries').filter(x => x.id === d.id).length, 1, 'the old delivery is not re-sent under the same ID (it is closed)');
  assert.notEqual(w.store.get('deliveries', d.id).status, 'uncertain');
});

test('uncertain ③: undecidable → the workspace state (git status/diff, last checks) goes with a "continue from the current state" instruction to the worker', async t => {
  const w = await world(t, { planned: false });const calls = spy(w);w.on();
  execFileSync('git', ['init', '-q'], { cwd: w.folder });await writeFile(path.join(w.folder, 'a.txt'), 'x');
  const p = w.get();p.intake.folder = w.folder;w.store.put('projects', p);
  const r = run(w, { lastResult: '마지막 결과 요약' }), d = uncertain(w, r);
  setTrace(w, { state: 'unknown' });
  await w.guard();
  const cur = w.store.get('runs', r.id);
  assert.match(cur.handoff.brief, /현재 상태에서 이어가기/);assert.match(cur.handoff.brief, /a\.txt/);assert.match(cur.handoff.brief, /체크: pending/);assert.match(cur.handoff.brief, /마지막 결과 요약/);
  assert.deepEqual(cur.handoff.pendingFor, [w.seats.worker.id]);assert.deepEqual(calls.reconcile, [[d.id, 'abandon']]);assert.equal(w.rows()[0].decisionKind, 'recovery');
});

test('uncertain: after a restart (uncertain delivery, nobody running it) it is resolved and the goal resumes by itself; a quiet-off project is left alone', async t => {
  const off = await world(t, { planned: false });const offCalls = spy(off);const r0 = run(off);uncertain(off, r0);setTrace(off, { state: 'absent' });await off.guard();
  assert.equal(offCalls.reconcile.length, 0, 'quiet off: ordinary behaviour untouched');
  const w = await world(t, { planned: false });const calls = spy(w);w.on();const r = run(w);uncertain(w, r);setTrace(w, { state: 'absent' });
  await w.guard();assert.equal(calls.resume.length, 1);
});

test('uncertain: a loop delivery that stayed uncertain is closed once and its item may be picked once more', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(() => ({ status: 'uncertain', reason: 'x' }));await w.settle();
  const key = quietLoopKey(w.plan()), project = w.get();assert.ok(project.quietLoopHandled.keys[key]);
  const d = { id: id(), runId: null, projectId: w.id, sessionId: w.seats.lead.id, kind: 'quiet_lead', status: 'uncertain', quietItemId: key, createdAt: 1, attempts: [] };w.store.put('deliveries', d);
  setTrace(w, { state: 'unknown' });await w.guard();
  assert.equal(w.store.get('deliveries', d.id).status, 'abandoned');assert.equal(w.get().quietLoopHandled.keys[key], undefined, 'released once');
  const again = { ...d, id: id(), status: 'uncertain' };w.store.put('deliveries', again);await w.guard();
  assert.equal(w.engine.quietCounterGet(w.get(), `loopRetry:${key}`), 1, 'only one extra try per item');
});

test('connection recovery: 30s/2m/5m retests → reconnect → a new session with a hand-off; roles stay distinct and read-only where required', async t => {
  const w = await world(t, { planned: false });w.on();
  const resumes = [], reconnects = [];
  w.engine.change = (key, action) => { resumes.push(key);const r = w.store.get('runs', key);r.status = 'ready';w.store.put('runs', r); };
  w.engine.reconnect = async key => { reconnects.push(key); };
  const r = run(w, { status: 'blocked', reason: '연결 테스트 실패', connectionCheck: 'failed', startedAt: null });
  const breakIt = () => { const rr = w.store.get('runs', r.id);if (rr.status !== 'blocked') { rr.status = 'blocked';rr.connectionCheck = 'failed';w.store.put('runs', rr); } };
  const s = w.store.get('sessions', w.seats.worker.id);s.state = 'disconnected';w.store.put('sessions', s);
  await w.guard();assert.equal(resumes.length, 0, 'first sight: wait 30s');
  const kinds = () => w.rows().map(x => x.decisionKind);
  w.jump(31_000);await w.guard();assert.equal(resumes.length, 1);breakIt();
  w.jump(60_000);await w.guard();assert.equal(resumes.length, 1, 'next wait is 2 minutes');
  w.jump(61_000);await w.guard();assert.equal(resumes.length, 2);breakIt();
  w.jump(301_000);await w.guard();assert.equal(resumes.length, 3);breakIt();
  assert.deepEqual(kinds().filter(k => k === 'retry').length, 3);
  w.jump(61_000);await w.guard();assert.deepEqual(reconnects, [w.seats.worker.id]);breakIt();
  w.jump(61_000);await w.guard();
  const project = w.get(), fresh = w.store.get('sessions', project.roles.workerSessionId);
  assert.notEqual(fresh.id, w.seats.worker.id, 'a new session replaced the broken one');
  assert.equal(fresh.mode, w.store.get('sessions', w.seats.worker.id).mode);assert.equal(fresh.provider, 'codex');
  const seats = [project.roles.leadSessionId, project.roles.workerSessionId, project.roles.reviewerSessionId];assert.equal(new Set(seats).size, 3);
  assert.equal(w.store.get('sessions', project.roles.leadSessionId).mode, 'read-only');assert.equal(w.store.get('sessions', project.roles.reviewerSessionId).mode, 'read-only');
  const cur = w.store.get('runs', r.id);assert.equal(cur.sessionId, fresh.id);assert.match(cur.handoff.brief, /새 에이전트 인계/);assert.ok(cur.handoff.pendingFor.includes(fresh.id));
  assert.ok(kinds().includes('recovery'));
});

test('connection recovery: a fourth episode within an hour skips the goals using that role and rests (idle: 복구 한도)', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w, { status: 'blocked', reason: '연결 실패', connectionCheck: 'failed' });
  const now = w.engine.now();
  const p = w.get();p.quietHeal = { [w.seats.worker.id]: { episodes: [now - 3000, now - 2000, now - 1000] } };w.store.put('projects', p);
  const s = w.store.get('sessions', w.seats.worker.id);s.state = 'disconnected';w.store.put('sessions', s);
  w.script.lead.push({ narrative: '쉬었다' });
  await w.guard();
  assert.equal(w.store.get('runs', r.id).status, 'skipped');
  assert.equal(w.get().quietMode.state, 'idle');assert.equal(w.get().quietMode.idleReason, '복구 한도');
  assert.ok(w.rows().some(x => x.decisionKind === 'recovery' && x.followUp === 'resume'));
  assert.ok(w.rows().some(x => x.decisionKind === 'idle'));
});

test('same failure 3 times → skipped(resume); the key is (run, category, normalized message) so other categories count separately', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w, { status: 'blocked', reason: 'x' });
  assert.equal(failureKey('r', 'format', '오류 12번 "abc"'), failureKey('r', 'format', '오류 99번 "zzz"'));assert.notEqual(failureKey('r', 'format', 'a'), failureKey('r', 'connection', 'a'));assert.notEqual(failureKey('r', 'format', 'a'), failureKey('q', 'format', 'a'));
  assert.equal(failureCategory('연결 테스트 실패'), 'connection');assert.equal(failureCategory('연속 검증 진척 없음 상한에 도달했습니다.'), 'no_progress');
  assert.deepEqual([1, 2].map(() => w.engine.quietNoteFailure(r.id, 'format', '형식 오류 1').skipped), [false, false]);
  assert.deepEqual([1, 2].map(() => w.engine.quietNoteFailure(r.id, 'connection', '연결 오류 1').skipped), [false, false], 'another category counts from zero');
  assert.equal(w.store.get('runs', r.id).status, 'blocked');
  const third = w.engine.quietNoteFailure(r.id, 'format', '형식 오류 7');
  assert.equal(third.count, 3);assert.equal(third.skipped, true);assert.equal(w.store.get('runs', r.id).status, 'skipped');
  const [row] = w.rows();assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');
});

test('a blocked goal nobody handles is retried and skipped when the same reason comes back (no-progress limit unified)', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w, { status: 'blocked', reason: '연속 검증 진척 없음 상한에 도달했습니다.' });
  const resumes = [];w.engine.change = key => { resumes.push(key);const x = w.store.get('runs', key);x.status = 'blocked';w.store.put('runs', x); };
  for (let i = 0; i < 12; i++) { await w.guard();w.jump(61_000); }
  assert.equal(resumes.length, 2, 'two retries, the third sighting skips');
  assert.equal(w.store.get('runs', r.id).status, 'skipped');assert.equal(w.rows().at(-1).decisionKind, 'skipped');
});

test('format errors: two repair requests, then the step is skipped and recorded; the same failure three times rests', async t => {
  const w = await world(t, { planned: false });w.on();
  const valid = v => typeof v.done === 'boolean';
  w.script.lead.push('깨짐', '{"done":true}');
  assert.deepEqual(await w.engine.quietRepairJson(w.id, '깨진 응답', valid, '{}'), { value: { done: true } });assert.match(w.sent[1].body, /형식 수정 요청/);
  w.script.lead.push('x', 'y', 'z');
  assert.deepEqual(await w.engine.quietRepairJson(w.id, '깨진 응답', valid, '{}'), { failed: true });assert.equal(w.sent.length, 4, 'D7: the repair itself is at most two requests (the design says 2, it used to send 3)');
  w.engine.quietAskFormatFailed(w.id);w.engine.quietAskFormatFailed(w.id);assert.equal(w.get().quietMode.state, 'running');
  w.script.lead.push({ narrative: '요약' });w.engine.quietAskFormatFailed(w.id);
  assert.equal(w.get().quietMode.state, 'idle');assert.equal(w.get().quietMode.idleReason, '같은 실패 반복');
  assert.equal(w.rows().filter(x => x.decisionKind === 'skipped').length, 3);
});

test('idle (a)+(d): the lead says nothing is left and the reviewer agrees → idle(남은 일 없음), one narrative request, merged into the summary card on off', async t => {
  const w = await world(t, { planned: false });w.on();
  w.script.reviewer.push({ agree: true, notes: '동의' });w.script.lead.push({ narrative: '일이 모두 끝나 쉬었습니다.' });
  await w.engine.quietConsultDone(w.id, '더 할 일 없음');await w.guard();
  assert.equal(w.get().quietMode.state, 'idle');assert.equal(w.get().quietMode.idleReason, '남은 일 없음');
  assert.equal(w.sent.filter(s => s.body.includes('방해금지 요약')).length, 1, 'one narrative request');
  assert.equal(w.get().quietNarrative.text, '일이 모두 끝나 쉬었습니다.');
  const before = w.sent.length;for (let i = 0; i < 5; i++) { w.jump(60_000);await w.guard();w.engine.quietLoopTick(); }assert.equal(w.sent.length, before, 'no polling while idle');
  w.off();assert.equal(w.store.get('meta', `quiet-summary:${w.id}:1`).leadNarrative, '일이 모두 끝나 쉬었습니다.');
  const b = await world(t, { planned: false });b.on();
  b.script.reviewer.push({ agree: false, notes: '남은 일 있음' }, { agree: false, notes: '아직' });b.script.lead.push({ narrative: 'x' });
  await b.engine.quietConsultDone(b.id, '없음');assert.equal(b.get().quietMode.state, 'running');assert.equal(b.rows()[0].decisionKind, 'disagreement');
  await b.engine.quietConsultDone(b.id, '없음');await b.guard();assert.equal(b.get().quietMode.state, 'idle');
});

test('idle (b): candidates equal to an already done or skipped goal are refused and recorded; the rest are kept', async t => {
  const w = await world(t, { planned: false });w.on();
  const done = run(w, { status: 'completed', goal: '이미 한 목표' }), skipped = run(w, { status: 'skipped', goal: '건너뛴 목표' });
  const p = w.get();p.autopilot.generation = 1;p.intake.firstGoals = [];p.intake.goalChoices = [];w.store.put('projects', p);
  w.script.lead.push({ done: false, reason: '더 있음', goals: [{ title: '이미 한 목표', description: 'd' }, { title: '건너뛴 목표', description: 'd' }, { title: '새 목표', description: '설명' }] });
  await w.engine.autoAskNext(w.id, [done, skipped]).catch(() => {});
  const titles = w.get().intake.firstGoals.map(g => g.title);
  assert.deepEqual(titles, ['새 목표']);
  assert.ok(w.rows().some(x => x.decisionKind === 'skipped' && /같은 후보를 거절/.test(x.summary)));
});

test('idle (c): three skipped goals in a row, or three completed goals with empty checkpoint diffs, rest; a mix does not', async t => {
  const a = await world(t, { planned: false });a.on();
  [1, 2, 3].forEach(() => run(a, { status: 'skipped' }));a.script.lead.push({ narrative: 'x' });
  assert.equal(a.engine.quietIdleCheck(a.get(), a.store.all('runs')), true);assert.equal(a.get().quietMode.idleReason, '연속 무진척');
  const b = await world(t, { planned: false });b.on();
  run(b, { status: 'skipped' });run(b, { status: 'completed', quietDiff: { empty: true } });run(b, { status: 'skipped' });
  assert.equal(b.engine.quietIdleCheck(b.get(), b.store.all('runs')), false);
  const c = await world(t, { planned: false });c.on();c.script.lead.push({ narrative: 'x' });
  [1, 2, 3].forEach(() => run(c, { status: 'completed', quietDiff: { empty: true } }));assert.equal(c.engine.quietIdleCheck(c.get(), c.store.all('runs')), true);
  const d = await world(t, { planned: false });d.on();
  [true, false, true].forEach(empty => run(d, { status: 'completed', quietDiff: { empty } }));assert.equal(d.engine.quietIdleCheck(d.get(), d.store.all('runs')), false);
});

test('wake: a user chat message, a new goal, a reservation slot start, or turning off and on again brings an idle project back to running', async t => {
  const rest = async w => { w.on();w.engine.quietIdle(w.id, '쉼 시험');await w.guard();assert.equal(w.get().quietMode.state, 'idle'); };
  const a = await world(t, { planned: false });a.script.lead.push({ narrative: 'x' });await rest(a);
  await a.engine.sendProjectChat(a.id, { requestId: id(), text: '안녕' }).catch(() => {});assert.equal(a.get().quietMode.state, 'running');assert.equal(a.get().quietMode.idleReason, null);
  const b = await world(t, { planned: false });b.script.lead.push({ narrative: 'x' });await rest(b);
  await b.engine.createRun({ projectId: b.id, sessionId: b.seats.worker.id }).catch(() => {});assert.equal(b.get().quietMode.state, 'running');
  const c = await world(t, { planned: false });c.script.lead.push({ narrative: 'x' });await rest(c);
  c.engine.resources = { snapshot: () => ({ reservations: [{ id: 'r', sessionId: c.seats.worker.id }] }) };
  c.engine.quietGuardTick();c.store.event('resource.started', { reservationId: 'r' }, 1);assert.equal(c.get().quietMode.state, 'running');
  const d = await world(t, { planned: false });d.script.lead.push({ narrative: 'x' });await rest(d);
  d.off();d.on();assert.equal(d.get().quietMode.state, 'running');assert.equal(d.get().quietMode.guardIdle, undefined);
});

test('checkpoint: git → stash-create ref or HEAD with a state id; non-git → a file list/size/mtime hash; it feeds reversible.checkpoint and the end-of-goal diff', async t => {
  const w = await world(t, { planned: false });
  execFileSync('git', ['init', '-q'], { cwd: w.folder });execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'i'], { cwd: w.folder });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: w.folder, encoding: 'utf8' }).trim();
  const clean = await takeCheckpoint(w.folder);assert.equal(clean.kind, 'git');assert.equal(clean.ref, head, 'no changes: HEAD');
  await writeFile(path.join(w.folder, 'f.txt'), '1');execFileSync('git', ['add', '-N', 'f.txt'], { cwd: w.folder });
  const dirty = await takeCheckpoint(w.folder);assert.notEqual(dirty.stateId, clean.stateId);
  const plain = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-plain-')));
  const f1 = await takeCheckpoint(plain);await writeFile(path.join(plain, 'x'), 'y');const f2 = await takeCheckpoint(plain);
  assert.equal(f1.kind, 'files');assert.notEqual(f1.stateId, f2.stateId);assert.match(f2.ref, /^files:/);
  w.on();const r = run(w, { status: 'ready' });
  const p = w.get();p.intake.folder = w.folder;w.store.put('projects', p);
  const point = await w.engine.quietCheckpointStart(r.id);assert.equal(w.store.get('runs', r.id).quietCheckpoint.ref, point.ref);
  w.rows().length;const row = w.engine.recordQuietDecision(w.id, { kind: 'retry', decidedBy: 'system', summary: '시도', runId: r.id });assert.deepEqual(row.reversible, { checkpoint: point.ref });
  const cur = w.store.get('runs', r.id);cur.status = 'completed';w.store.put('runs', cur);
  w.engine.quietOnRunCompleted(r.id);await w.guard();assert.equal(w.store.get('runs', r.id).quietDiff.empty, true, 'nothing changed since the checkpoint');
  const r2 = run(w, { status: 'ready' });await w.engine.quietCheckpointStart(r2.id);await writeFile(path.join(w.folder, 'g.txt'), 'z');execFileSync('git', ['add', '-N', 'g.txt'], { cwd: w.folder });
  const c2 = w.store.get('runs', r2.id);c2.status = 'completed';w.store.put('runs', c2);w.engine.quietOnRunCompleted(r2.id);await w.guard();assert.equal(w.store.get('runs', r2.id).quietDiff.empty, false);
});

test('long loop: hundreds of ticks without a person reach idle and the model call count stops growing', async t => {
  const w = await world(t, { planned: false });w.on();
  ['알파 작업', '베타 점검', '감마 정리'].forEach(goal => run(w, { status: 'skipped', goal }));
  w.script.lead.push({ narrative: '쉽니다' });
  let calls = null;
  for (let i = 0; i < 300; i++) {
    w.jump(60_000);await w.engine.tick();await w.engine.quietSettle();
    if (w.get().quietMode.state === 'idle' && calls === null) calls = w.sent.length;
  }
  assert.equal(w.get().quietMode.state, 'idle');assert.equal(w.get().quietMode.idleReason, '연속 무진척');
  assert.ok(calls !== null);assert.equal(w.sent.length, calls, 'no model call after idle');assert.ok(w.sent.length <= 2);
});

const accessItem = (w, r) => ({ id: `blocked:${r.id}:i1`, kind: 'blocked', projectId: w.id, runId: r.id, title: '목표', here: true, detail: r.reason,
  options: [{ id: 'fix', label: '목표 고치기', text: 'required' }, { id: 'stop', label: '종료', text: 'none' }] });

test('access refusal: the blocked goal goes through the decision loop with review; an alternative is applied as a fix', async t => {
  const w = await world(t, { planned: false });
  const r = run(w, { status: 'blocked', reason: '접근 거부: ssh lab-box 권한이 없습니다.' });
  w.engine.collectDecisions = () => ({ items: [accessItem(w, r)] });
  const answered = [];w.engine.answerDecision = async input => { answered.push(input);return {}; };
  w.script.lead.push({ choice: 'fix', answer: '로컬 파일로 대신 확인하세요', rationale: '대안이 있음', hardStop: null, followUp: 'none' });w.script.reviewer.push(pass);
  w.on();await w.settle();
  assert.equal(answered.length, 1);assert.equal(answered[0].option, 'fix');assert.match(answered[0].text, /로컬 파일/);
  assert.match(w.sent[0].body, /접근·권한 부족/, 'the lead is told to look for a way without the access');
  assert.equal(w.store.get('runs', r.id).status, 'blocked', 'the goal itself is only changed by the normal fix path');
});

test('access refusal without an alternative: the goal is skipped and the record says which permission is needed (access_denied, resume)', async t => {
  const w = await world(t, { planned: false });
  const r = run(w, { status: 'blocked', reason: '접근 거부: ssh lab-box 권한이 없습니다.' });
  w.engine.collectDecisions = () => ({ items: [accessItem(w, r)] });
  w.script.lead.push({ choice: 'stop', rationale: '대안이 없다', hardStop: null, followUp: 'none' });w.script.reviewer.push(pass);
  w.on();await w.settle();
  assert.equal(w.store.get('runs', r.id).status, 'skipped');
  const [row] = w.rows();assert.equal(row.decisionKind, 'access_denied');assert.equal(row.followUp, 'resume');assert.match(row.summary, /필요한 권한: 접근 거부: ssh lab-box/);
  await w.guard();assert.equal(w.rows().length, 1, 'the blocked-goal retry logic leaves access cases to the loop');
});

test('transcript trace (Claude app): reply found / request seen without a reply / no trace in a readable transcript / unreadable', async () => {
  const { ClaudeApps } = await import('../src/agents/providers/claude-app.js');
  const { deliveryMarker } = await import('../src/agents/providers/binding.js');
  const apps = new ClaudeApps(), session = { id: 's', nativeId: 'n', cwd: '/x' }, delivery = { id: 'd-1' }, other = { id: 'd-2' };
  const asked = { type: 'user', message: { content: `일 하세요\n${deliveryMarker(delivery)}` } };
  const answered = { type: 'assistant', uuid: 'u1', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: `${deliveryMarker(delivery)}\n결과` }] } };
  const trace = async rows => { apps.transcript = async () => rows;return apps.trace(session, delivery); };
  assert.equal((await trace([asked, answered])).state, 'replied');assert.equal((await trace([asked, answered])).reply.result, '결과');
  assert.equal((await trace([asked])).state, 'unknown', 'seen but no reply: cannot decide');
  assert.equal((await trace([{ type: 'user', message: { content: `다른 일 ${deliveryMarker(other)}` } }])).state, 'absent');
  assert.equal((await trace([])).state, 'unknown', 'nothing readable: unknown, never absent');
});

test('approval refusal ①: under quiet a refused delivery leaves the session idle (nobody is waiting to approve); without quiet it stays approval_required', async t => {
  for (const quiet of [true, false]) {
    const w = await world(t, { planned: false });if (quiet) w.on();
    const r = run(w), d = { id: id(), runId: r.id, projectId: w.id, sessionId: r.sessionId, instance: w.store.get('sessions', r.sessionId).instance, version: 1, kind: 'review', status: 'running', createdAt: 1, attempts: [] };w.store.put('deliveries', d);
    w.engine.finish(d.id, { status: 'refused', reason: '승인이 필요한 도구가 거절됐습니다' });
    assert.equal(w.store.get('sessions', r.sessionId).state, quiet ? 'idle' : 'approval_required');
  }
});

test('approval refusal ②: the guard returns a session stuck in approval_required for 2 minutes to idle when nothing is in flight, records it, and leaves one with an open delivery alone', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w), session = w.store.get('sessions', r.reviewerId);session.state = 'approval_required';w.store.put('sessions', session);
  await w.guard();assert.equal(w.store.get('sessions', r.reviewerId).state, 'approval_required', 'not yet: under 2 minutes');
  w.jump(121_000);await w.guard();
  assert.equal(w.store.get('sessions', r.reviewerId).state, 'idle');
  assert.ok(w.rows().some(x => x.decisionKind === 'recovery' && /승인 대기로 남아/.test(x.summary)));
  const busy = w.store.get('sessions', r.reviewerId);busy.state = 'approval_required';w.store.put('sessions', busy);
  w.store.put('deliveries', { id: id(), runId: r.id, projectId: w.id, sessionId: r.reviewerId, version: 1, kind: 'review', status: 'running', createdAt: 1, attempts: [] });
  w.jump(300_000);await w.guard();assert.equal(w.store.get('sessions', r.reviewerId).state, 'approval_required', 'an open delivery keeps it');
});

test('approval refusal ③④: a loop item waiting on a busy lead/reviewer for 10 minutes leaves one retry record, resumes once the session is idle again, and quiet-locked items are not counted in the bell badge', async t => {
  const w = await world(t);
  assert.equal(w.engine.decisions().counts.here >= 1, true, 'quiet off: the plan approval counts');
  w.on();
  const lead = w.store.get('sessions', w.seats.lead.id);lead.state = 'approval_required';w.store.put('sessions', lead);
  const locked = w.engine.decisions();
  assert.ok(locked.items.find(i => i.projectId === w.id && i.kind === 'intakeplan')?.quietLock, 'the item is locked');
  assert.equal(locked.counts.here, 0, 'the bell badge is 0 while quiet handles it');assert.equal(locked.counts.notify, 0);
  await w.settle();w.jump(601_000);await w.settle();await w.settle();
  assert.equal(w.rows().filter(r => r.decisionKind === 'retry' && /사용할 수 없는 상태/.test(r.summary)).length, 1, 'recorded once');
  await w.guard();w.jump(121_000);await w.guard();assert.equal(w.store.get('sessions', w.seats.lead.id).state, 'idle', 'the guard returns the stuck session');
  w.script.lead.push({ choice: 'approve', rationale: '문제없음', assumptions: [] });
  await w.settle();assert.ok(w.sent.length >= 1, 'the loop resumes using the recovered session');
});

test('Q3/Q6/Q7: busy markers are per stage and round and are cleared when the item ends; the approval-seen map is per generation and cleaned; total and byKind also leave out quiet-locked items', async t => {
  const w = await world(t);w.on();
  const lead = w.store.get('sessions', w.seats.lead.id);lead.state = 'approval_required';w.store.put('sessions', lead);
  await w.settle();w.jump(601_000);await w.settle();
  const keys = [...(w.engine.quietBusySince?.keys() || [])];
  assert.ok(keys.length >= 1 && keys.every(k => /:(lead|review|final|apply)?:?\d*$|:\w+:\d+(:recorded)?$/.test(k)), `stage and round are part of the key: ${keys}`);
  const counts = w.engine.decisions().counts;assert.equal(counts.total, 0);assert.deepEqual(counts.byKind, {});
  w.engine.clearQuietLoopMarker(w.id);
  assert.equal([...(w.engine.quietBusySince?.keys() || [])].filter(k => k.startsWith(`${w.id}:`)).length, 0, 'ending the item clears since and the recorded flag');
  await w.guard();assert.ok([...(w.engine.quietApprovalSeen?.keys() || [])].every(k => k.startsWith(`${w.id}:${w.get().quietMode.generation}:`)), 'keyed by generation');
  w.off();w.on();await w.guard();assert.ok([...(w.engine.quietApprovalSeen?.keys() || [])].every(k => k.startsWith(`${w.id}:${w.get().quietMode.generation}:`)), 'old generation entries are dropped');
});

test('restart shape: a CLI goal paused by the restart (restartRecovery) with disconnected sessions is reconnected right away with the same session IDs and resumed only after the reconnect succeeded; the ordinary app-only restore does not touch it', async t => {
  const w = await world(t, { planned: false });w.on();
  const reconnects = [], resumes = [];
  w.engine.reconnect = async key => { reconnects.push(key);const s = w.store.get('sessions', key);s.state = 'idle';w.store.put('sessions', s); };
  w.engine.change = (key) => { resumes.push(key);const r = w.store.get('runs', key);r.status = 'ready';r.restartRecovery = null;w.store.put('runs', r); };
  const r = run(w, { status: 'paused', startedAt: 10, reason: '서버가 다시 시작되어 일시정지', restartRecovery: { id: 'rr', status: 'waiting_result', at: 5 } });
  for (const id of [w.seats.worker.id, w.seats.lead.id, w.seats.reviewer.id]) { const s = w.store.get('sessions', id);s.state = 'disconnected';s.interface = 'cli';w.store.put('sessions', s); }
  let restored = 0;w.engine.restoreInterrupted = async () => { restored++;throw new Error('자동 복구는 기존 관리 앱 에이전트만 지원합니다.'); };
  await w.engine.tick();w.jump(16_000);await w.engine.tick();assert.equal(restored, 0, 'quiet running: the guard owns CLI goals paused by a restart (the reason is not overwritten every 15s)');
  assert.doesNotMatch(w.store.get('runs', r.id).reason || '', /자동 복구 대기/);
  await w.guard();w.jump(1_000);await w.guard();await w.guard();
  assert.ok(reconnects.includes(w.seats.worker.id), 'reconnected on the first retry step, no 7.5 minute wait');
  assert.deepEqual(resumes, [r.id], 'resumed once, after the reconnect');
  assert.equal(w.store.get('runs', r.id).sessionId, w.seats.worker.id, 'the same session ID');
  assert.equal(w.rows().filter(x => x.decisionKind === 'retry').length, 0, 'no retry backoff piled up before the reconnect');
  // a failed reconnect does not try to resume (no backoff piled up)
  const w2 = await world(t, { planned: false });w2.on();
  const resumed2 = [];w2.engine.reconnect = async () => { throw new Error('연결 실패'); };w2.engine.change = key => { resumed2.push(key); };
  const r2 = run(w2, { status: 'paused', startedAt: 10, restartRecovery: { id: 'rr2', status: 'waiting_result', at: 5 } });
  const s2 = w2.store.get('sessions', w2.seats.worker.id);s2.state = 'disconnected';w2.store.put('sessions', s2);
  await w2.guard();w2.jump(1_000);await w2.guard();await w2.guard();
  assert.equal(resumed2.length, 0);assert.equal(w2.store.get('runs', r2.id).quietResume?.attempts ?? 0, 0);
});

test('restart shape ②: a plainly disconnected session (no connection issue, no failed connection test) is reconnected at once whatever the goal state is (awaiting_user here); with a connection issue the old 30s/2m/5m order applies', async t => {
  const w = await world(t, { planned: false });w.on();
  const reconnects = [];w.engine.reconnect = async key => { reconnects.push(key);const s = w.store.get('sessions', key);s.state = 'idle';w.store.put('sessions', s); };
  run(w, { status: 'awaiting_user', startedAt: 10 });
  const s = w.store.get('sessions', w.seats.lead.id);s.state = 'disconnected';w.store.put('sessions', s);
  await w.guard();w.jump(1_000);await w.guard();await w.guard();
  assert.deepEqual(reconnects, [w.seats.lead.id], 'reconnected on the first step, with no 7.5 minute wait');
  // with a recorded connection issue (or a failed connection test) the ordinary 30s/2m/5m order still applies
  const slow = await world(t, { planned: false });slow.on();const slowReconnects = [];slow.engine.reconnect = async key => { slowReconnects.push(key); };run(slow, { status: 'awaiting_user', startedAt: 10 });
  const l = slow.store.get('sessions', slow.seats.lead.id);l.state = 'disconnected';l.connectionIssue = { code: 'service-restart', message: 'x', at: 1 };slow.store.put('sessions', l);
  await slow.guard();slow.jump(1_000);await slow.guard();assert.deepEqual(slowReconnects, [], 'a recorded connection issue follows the ordinary backoff');
});

// 결함 D6: 에이전트가 잠깐 정상으로 보이면 교체 이력(replaced)이 지워져 1시간 교체 한도가 다시 시작됐다.
test('D6: a session that looks healthy for a moment keeps its replacement history (only the retry stage is cleared)', async t => {
  const w = await world(t, { planned: false });w.on();
  const now = w.engine.now();
  const p = w.get();p.quietHeal = { [w.seats.worker.id]: { episodes: [now - 2000], replaced: [now - 1500, now - 1000], stage: 1 } };w.store.put('projects', p);
  w.engine.quietHealTick(w.get());      // the worker session is healthy (idle)
  const heal = w.get().quietHeal[w.seats.worker.id];
  assert.equal(heal.stage, undefined, 'the retry stage is cleared');
  assert.equal(heal.replaced.length, 2, 'the replacement times are kept');assert.equal(heal.episodes.length, 1);
});

// 결함 D14: 같은 일에 기록이 두 줄 생겼다(복구 한도: 「건너뛰고 쉼」 한 줄 + 목표마다 「건너뜀」 한 줄).
test('D14: a recovery limit is recorded once (the limit row), not again for every goal it skips', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w, { status: 'blocked', reason: '연결 실패', connectionCheck: 'failed' });
  const now = w.engine.now();
  const p = w.get();p.quietHeal = { [w.seats.worker.id]: { episodes: [now - 3000, now - 2000, now - 1000] } };w.store.put('projects', p);
  const s = w.store.get('sessions', w.seats.worker.id);s.state = 'disconnected';w.store.put('sessions', s);
  w.script.lead.push({ narrative: '쉬었다' });
  await w.guard();
  assert.equal(w.store.get('runs', r.id).status, 'skipped', 'the goal is still skipped');
  assert.equal(w.rows().filter(x => x.runId === r.id).length, 0, 'no second row for the same event');
  assert.equal(w.rows().filter(x => x.decisionKind === 'recovery' && x.followUp === 'resume').length, 1, 'the limit row remains');
});

// 결함 D15: 「건너뜀」 종류를 건너뜀이 아닌 일에도 썼다(「남은 일 없음」 검토 응답을 못 받은 것은 나중에 다시 확인하는 재시도다).
test('D15: a missing "nothing left" review answer is recorded as a retry, not as a skip', async t => {
  const w = await world(t, { planned: false });w.on();
  w.script.reviewer.push('깨짐', '깨짐', '깨짐');
  await w.engine.quietConsultDone(w.id, '더 할 일 없음');
  const row = w.rows().find(x => /검토 응답을 받지 못함/.test(x.summary));
  assert.ok(row, 'recorded');assert.equal(row.decisionKind, 'retry');
});

// 결함 D16: 목표의 실패·불확실·거절 집계가 방해금지를 껐다 켜도 이어졌다(새 방해금지 기간은 0부터 센다).
test('D16: a goal\'s failure, uncertain and denial counts start again from zero in a new quiet period', async t => {
  const w = await world(t, { planned: false });w.on();
  const r = run(w, { status: 'awaiting_user' });
  w.engine.quietNoteFailure(r.id, 'format', '형식 오류');w.engine.quietNoteFailure(r.id, 'format', '형식 오류');w.engine.bumpUncertain(r.id);w.engine.bumpUncertain(r.id);
  assert.equal(Object.values(w.store.get('runs', r.id).quietFailures)[0], 2);assert.equal(w.store.get('runs', r.id).quietUncertain, 2);
  w.off();w.on();      // a new quiet period (generation)
  assert.equal(w.engine.quietNoteFailure(r.id, 'format', '형식 오류').count, 1, 'the failure count restarted');
  w.engine.bumpUncertain(r.id);assert.equal(w.store.get('runs', r.id).quietUncertain, 1, 'the uncertain count restarted');
});

// 결함 D17: 방해금지를 꺼도 진행 중인 가드의 모델 요청(남은 일 확인·형식 수정·서술 요약)이 중단되지 않았다.
test('D17: turning quiet off aborts a guard question that is still waiting for the model', async t => {
  const w = await world(t, { planned: false });w.on();
  let signal = null;
  w.script.lead.push(({ opts }) => new Promise(resolve => { signal = opts.signal;opts.signal.addEventListener('abort', () => resolve({ status: 'abandoned', reason: '중단' }), { once: true }); }));
  const pending = w.engine.quietAskJson(w.id, 'lead', '질문', v => v.ok === true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(signal && signal.aborted === false, 'the model request is open');
  w.off();
  const settled = await Promise.race([pending.then(() => 'done'), new Promise(resolve => setTimeout(() => resolve('still waiting'), 1000))]);
  assert.equal(signal.aborted, true, 'off aborted it');
  assert.equal(settled, 'done');
});

// 배포·재시작 때마다 생기는 재연결은 1시간 3회 복구 한도에 세지 않는다(재시작이 몰려 방해금지가 「복구 한도」로 쉬고 목표가 건너뛰어진 사고).
test('restart-shaped reconnects do not use the 3-per-hour recovery budget: four restarts in an hour reconnect every time and nothing rests; real failures still hit the limit', async t => {
  const w = await world(t, { planned: false });w.on();
  const reconnects = [];w.engine.reconnect = async key => { reconnects.push(key);const s = w.store.get('sessions', key);s.state = 'idle';w.store.put('sessions', s); };
  run(w, { status: 'awaiting_user', startedAt: 10 });
  for (let restart = 0; restart < 4; restart++) {
    const s = w.store.get('sessions', w.seats.lead.id);s.state = 'disconnected';w.store.put('sessions', s);
    await w.guard();w.jump(1_000);await w.guard();await w.guard();
  }
  assert.equal(reconnects.filter(k => k === w.seats.lead.id).length, 4, 'every restart was reconnected');
  assert.equal(w.get().quietMode.state, 'running', 'no recovery-limit rest');
  assert.deepEqual((w.get().quietHeal?.[w.seats.lead.id]?.episodes || []), [], 'restart reconnects are not counted as failure episodes');
  assert.equal((w.get().quietHeal?.[w.seats.lead.id]?.restarts || []).length, 4, 'they are counted separately');
  // a session with a recorded connection issue is a real failure and still counts against the 3-per-hour limit
  const bad = await world(t, { planned: false });bad.on();bad.engine.reconnect = async () => {};run(bad, { status: 'awaiting_user', startedAt: 10 });
  const l = bad.store.get('sessions', bad.seats.lead.id);l.state = 'disconnected';l.connectionIssue = { code: 'service-restart', message: 'x', at: 1 };bad.store.put('sessions', l);
  await bad.guard();
  assert.equal((bad.get().quietHeal?.[bad.seats.lead.id]?.episodes || []).length, 1, 'a real failure counts as an episode');
});

// 종료 중 저장소가 닫힌 뒤 가드 작업이 실패해도 오류 기록이 던지지 않는다(배포 중 새 서버가 「database is not open」 처리되지 않은 거부로 죽은 사고).
test('a guard job that fails after the store was closed does not raise an unhandled rejection (the error record is best effort)', async t => {
  const w = await world(t, { planned: false });
  const seen = [];const onRejection = reason => seen.push(reason);process.on('unhandledRejection', onRejection);t.after(() => process.off('unhandledRejection', onRejection));
  const realEvent = w.store.event;
  w.store.event = () => { throw Object.assign(new Error('database is not open'), { code: 'ERR_INVALID_STATE' }); };      // 닫힌 저장소와 같은 동작
  try {
    await w.engine.guardJob('late-job', async () => { throw new Error('work failed while shutting down'); });
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally { w.store.event = realEvent; }      // 세계의 종료 훅이 실제 event를 쓰므로 먼저 되돌린다
  assert.deepEqual(seen, [], 'no unhandled rejection');
});
