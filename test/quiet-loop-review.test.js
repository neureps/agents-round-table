import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { parseJson, validateLead, validateReview, leadPrompt, reviewerPrompt, describeItem } from '../src/goals/quiet-loop.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

// 방해금지 v2 Q2-4 리뷰 수정(L1~L10) 재현 시험.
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
    const role = delivery.kind === 'quiet_lead' ? 'lead' : delivery.kind === 'quiet_review' ? 'reviewer' : null;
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
    settle: quietDrivers(engine).settle };
  return w;
}
const approve = rationale => ({ choice: 'approve', rationale: rationale || '범위가 맞다', hardStop: null, followUp: 'none' });
const pass = { verdict: 'pass', alternatives: [], hardStopConcern: null, notes: '좋다' };
const fail = alt => ({ verdict: 'fail', alternatives: [alt || '범위를 줄이자'], hardStopConcern: null, notes: '반대' });
const waitingRound = (w, questions) => { const p = w.get();Object.assign(p.intake, { status: 'waiting', round: 1, questions, planApprovalRequired: false, firstGoals: [], goalChoices: [] });w.store.put('projects', p); };
const q = (idv, extra = {}) => ({ id: idv, status: 'open', question: `질문 ${idv}`, why: '', options: [], blocking: false, field: 'misc', ...extra });

test('L1: an intake round gets an answer for every open question (recommended ones included) and the round is really sent before it counts as handled', async t => {
  const w = await world(t, { planned: false });
  waitingRound(w, [q('a', { blocking: true }), q('b', { recommended: '추천값' })]);
  const submitted = [];
  w.engine.submitIntake = async pid => { submitted.push([pid, w.get().intake.questions.map(x => [x.id, x.draft?.value])]);return {}; };
  w.on();
  w.script.lead.push({ answers: [{ id: 'a', answer: '답A' }, { id: 'b', answer: '답B' }], rationale: '근거', hardStop: null, followUp: 'confirm' });w.script.reviewer.push(pass);
  assert.match(JSON.stringify(w.engine.quietLoopQuestions(w.get())), /추천값/, 'the recommended answer is shown to the lead as a hint');
  await w.settle();
  assert.equal(submitted.length, 1, 'the round was sent');
  assert.deepEqual(submitted[0][1], [['a', '답A'], ['b', '답B']], 'every open question had its draft before sending');
  assert.equal(w.rows()[0].decisionKind, 'assumption');assert.equal(w.get().quietLoopHandled.keys[`intake:${w.id}:round:1`] > 0, true);
});

test('L2: a failed loop delivery is closed (abandoned), never left as a runless uncertain delivery, so the sessions are not busy forever', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(() => ({ status: 'uncertain', reason: '응답을 확인하지 못함' }));
  await w.settle();
  const mine = w.store.all('deliveries').filter(d => d.projectId === w.id);
  assert.equal(mine.length, 1);assert.equal(mine[0].status, 'abandoned');assert.equal(w.store.where('deliveries', 'status', 'uncertain').length, 0);
  assert.equal(w.engine.intakeSessionFree(w.store.get('sessions', w.seats.lead.id)), true, 'the lead is free again');
});

test('L3: only items the loop will really pick are locked; handled or ineligible items stay with the user', async t => {
  const w = await world(t);w.on();
  assert.equal(w.plan().quietLock.reviewing, false, 'a pickable item is locked');
  w.script.lead.push({ choice: null, rationale: '푸시가 필요함', hardStop: { source: 'fixed', id: 'export', why: '푸시' }, followUp: 'none' });
  await w.settle();
  assert.ok(w.plan(), 'the item is still open after the hard stop');assert.equal(w.plan().quietLock, undefined, 'handled in this quiet period: the user may answer');
});

test('L4: the lock disables answer controls only; navigation buttons stay usable', () => {
  const html = renderDecisionCard({ id: 'x', kind: 'autocontinue', title: 't', here: true, runId: 'r', options: [{ id: 'yes', label: '계속', text: 'none' }], quietLock: { reviewing: true, round: 1 } });
  assert.match(html, /<button disabled[^>]*data-decision="x"/);assert.match(html, /<button data-run="r">/);
  assert.doesNotMatch(html, /<button disabled[^>]*data-run=/);
  const text = renderDecisionCard({ id: 'y', kind: 'autocontinue', title: 't', here: true, options: [{ id: 'fix', label: '고치기', text: 'required' }], quietLock: { reviewing: false } });
  assert.match(text, /<textarea disabled/);
});

test('L5: the disagreement choice compares only choice/answer/answers, not the rationale or follow-up', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve('초안'), approve('수정안'), { choice: 'approve', rationale: '완전히 다른 근거', hardStop: null, followUp: 'confirm' });
  w.script.reviewer.push(fail('A'), fail('B'));
  await w.settle();
  assert.match(w.rows()[0].rationale, /선택: 총괄 안/);
});

test('L6: busy waits without new model calls and resumes at the saved step; exceptions back off and resume, and more than three skip the item', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve());
  w.engine.running.set(w.seats.reviewer.id, { sessionId: w.seats.reviewer.id, kind: 'user_chat' });
  await w.settle();
  assert.equal(w.sent.filter(s => s.role === 'lead').length, 1);assert.equal(w.get().quietLoop.progress.phase, 'review', 'the lead answer is kept');
  await w.settle();await w.settle();assert.equal(w.sent.filter(s => s.role === 'lead').length, 1, 'busy: no extra lead call');
  w.engine.running.delete(w.seats.reviewer.id);w.script.reviewer.push(pass);
  const real = w.engine.quietLoopApply;let thrown = 0;
  w.engine.quietLoopApply = async function (...args) { if (thrown++ < 4) throw new Error('boom'); return real.apply(this, args); };
  await w.settle();
  assert.equal(w.sent.filter(s => s.role === 'lead').length, 1);assert.equal(w.sent.filter(s => s.role === 'reviewer').length, 1, 'reviewer answered once');
  assert.equal(w.get().quietLoop.errors, 1);assert.ok(w.get().quietLoop.nextAt > 0);
  await w.settle();assert.equal(thrown, 1, 'backoff: not retried yet');
  for (const ms of [61_000, 301_000, 901_000]) { w.jump(ms);await w.settle(); }
  assert.equal(thrown, 4);assert.equal(w.sent.length, 2, 'never a repeated model call');
  const [row] = w.rows();assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');assert.ok(Object.keys(w.get().quietLoopHandled.keys).some(k => k.startsWith(`intake:${w.id}:plan`)));
});

test('L7: stopped_hard / skipped go through the same cleanup as a send block', async t => {
  const w = await world(t);w.on();
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '목표', version: 1, startedAt: 10, criteria: [], restartRecovery: { at: 1 }, recoveryDeliveryId: 'd', limits: {} };
  w.store.put('runs', run);
  const calls = [];
  w.engine.approvals.declineRun = id2 => calls.push(['decline', id2]);w.engine.cancelQueued = id2 => calls.push(['cancelQueued', id2]);w.engine.cancelUnexposedMailbox = () => calls.push(['mailbox']);
  w.engine.quietLoopMarkRun(run.id, 'stopped_hard', '반드시 멈출 일');
  const after = w.store.get('runs', run.id);
  assert.equal(after.status, 'stopped_hard');assert.equal(after.restartRecovery, null);assert.equal(after.recoveryDeliveryId, null);assert.ok(after.pausedAt, 'time stops (openPause)');
  assert.deepEqual(calls.map(c => c[0]), ['decline', 'cancelQueued', 'mailbox']);
  w.engine.quietLoopMarkRun(run.id, 'skipped', '다시');assert.equal(w.store.get('runs', run.id).status, 'stopped_hard', 'an already parked goal is not re-parked');
});

test('L7b: a format failure on a goal item skips the goal (its decision closes) and the record carries the resume part', async t => {
  const w = await world(t, { planned: false });
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '목표', version: 1, criteria: [{ id: 'c', type: 'manual', label: '결과 확인', origin: { kind: 'system_default_result_confirmation', version: 1 } }], limits: {} };
  w.store.put('runs', run);
  w.engine.collectDecisions = () => ({ items: [{ id: `confirm:${run.id}:i1:c`, kind: 'confirm', projectId: w.id, runId: run.id, criterionId: 'c', title: '목표', here: true, options: [{ id: 'approve', label: '승인', text: 'optional' }, { id: 'reject', label: '수정', text: 'required' }] }] });
  w.script.lead.push('x', 'y', 'z');w.on();await w.settle();
  assert.equal(w.store.get('runs', run.id).status, 'skipped');const [row] = w.rows();assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');assert.match(row.summary, /목표를 건너뜀/);
});

test('L8: a manual check the user wrote is never passed by the lead; the server default result confirmation still is', async t => {
  const w = await world(t, { planned: false });
  const mk = origin => { const r = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '목표', version: 1, limits: {}, criteria: [{ id: 'c', type: 'manual', label: '내가 직접 확인할 것', ...(origin ? { origin } : {}) }] };w.store.put('runs', r);return r; };
  const explicit = mk(null), item = r => ({ id: `confirm:${r.id}:i1:c`, kind: 'confirm', projectId: w.id, runId: r.id, criterionId: 'c', title: '목표', here: true, options: [{ id: 'approve', label: '승인', text: 'optional' }, { id: 'reject', label: '수정', text: 'required' }] });
  w.engine.collectDecisions = () => ({ items: [item(explicit)] });
  w.on();await w.settle();
  assert.equal(w.sent.length, 0, 'no model call for the user-written check');
  const [row] = w.rows();assert.equal(row.decisionKind, 'provisional_done');assert.equal(row.followUp, 'confirm');assert.match(row.summary, /임시 완료\(사용자 확인 대기\)/);assert.match(row.summary, /내가 직접 확인할 것/);
  assert.equal(w.store.get('runs', explicit.id).status, 'awaiting_user', 'the goal is not parked: other criteria go on');
  const system = mk({ kind: 'system_default_result_confirmation', version: 1 });
  w.engine.collectDecisions = () => ({ items: [item(system)] });
  const answered = [];w.engine.answerDecision = async input => { answered.push(input.id);return {}; };
  w.script.lead.push({ choice: 'approve', rationale: '충분함', hardStop: null, followUp: 'none' });w.script.reviewer.push(pass);
  await w.settle();assert.deepEqual(answered, [`confirm:${system.id}:i1:c`], 'the default confirmation is handled by the loop');
});

test('L9: while the loop reviews an item the user cannot answer it (answerDecision, draftIntake, submitIntake → 409); the lead may', async t => {
  const w = await world(t);w.on();
  let release;const hold = new Promise(r => { release = r; });
  w.script.lead.push(async ({ session }) => { await hold;return { status: 'succeeded', result: JSON.stringify(approve()), nativeId: session.nativeId || id() }; });
  w.engine.quietLoopTick();await new Promise(r => setTimeout(r, 20));
  const plan = w.plan();
  await assert.rejects(w.engine.answerDecision({ id: plan.id, option: 'approve', planDigest: plan.planDigest }), error => error.status === 409 && /총괄이 검토/.test(error.message));
  w.script.reviewer.push(pass);release();await w.settle();
  assert.ok(w.get().intake.planApproval, 'the lead itself may apply (actor quiet-lead)');
  // 접수 회차를 검토 중이면 draftIntake·submitIntake도 막힌다. 루프의 적용 중에만 열린다.
  waitingRound(w, [q('a')]);
  const cur = w.get();cur.quietLoop = { itemId: `intake:${w.id}:round:1`, kind: 'intakeround', generation: cur.quietMode.generation, stage: 'lead', round: 1 };w.store.put('projects', cur);
  assert.throws(() => w.engine.draftIntake(w.id, 'a', { answer: '내 답' }), error => error.status === 409 && /총괄이/.test(error.message));
  assert.throws(() => w.engine.submitIntake(w.id), error => error.status === 409);
  w.engine.quietLoopApplying = new Set([w.id]);
  w.engine.draftIntake(w.id, 'a', { answer: '총괄 답', auto: true });assert.equal(w.get().intake.questions[0].draft.value, '총괄 답');
  w.engine.quietLoopApplying.clear();w.off();
  w.engine.draftIntake(w.id, 'a', { answer: '내 답' });assert.equal(w.get().intake.questions[0].draft.value, '내 답', 'off again: the user may answer');
});

test('L10: a reviewer created while another path bound one is discarded; otherwise it is bound with createdFor and a replaced record', async t => {
  const w = await world(t);
  const p = w.get();p.roles.reviewerSessionId = null;w.store.put('projects', p);
  const winner = await w.engine.createSession({ provider: 'codex', cwd: w.folder, mode: 'read-only', role: 'reviewer' });
  const real = w.engine.createSession.bind(w.engine);let races = true;
  w.engine.createSession = async input => { const made = await real(input);if (races) { const cur = w.get();cur.roles.reviewerSessionId = winner.id;w.store.put('projects', cur); }return made; };
  const got = await w.engine.quietReviewerId(w.get());
  assert.equal(got, winner.id, 'the session bound meanwhile wins');assert.equal(w.get().roles.reviewerSessionId, winner.id);
  assert.equal(w.store.all('sessions').filter(s => s.role === 'reviewer').length, 2, 'the extra session was discarded (seat reviewer + winner), none left over');
  const p2 = w.get();p2.roles.reviewerSessionId = null;w.store.put('projects', p2);races = false;
  const bound = await w.engine.quietReviewerId(w.get());
  const session = w.store.get('sessions', bound);
  assert.equal(session.createdFor, w.id);assert.equal(w.get().roles.reviewerSessionId, bound);assert.equal(w.get().roles.replaced.at(-1).to, bound);
});

test('rehearsal finding: the same item id with changed content (a second plan approval, the next goal candidate) is a new item for the loop; an unchanged handled one is not picked again', async t => {
  const w = await world(t);w.on();
  const plan = digest => ({ id: `intake:${w.id}:plan`, kind: 'intakeplan', projectId: w.id, title: '계획', here: true, planDigest: digest, options: [{ id: 'approve', label: '승인', text: 'none' }] });
  let current = plan('aaaaaaaaaaaaaaaaaaaa');const answered = [];
  w.engine.collectDecisions = () => ({ items: [current] });w.engine.collectDecisionsShared = () => w.engine.collectDecisions();w.engine.answerDecision = async input => { answered.push(input.planDigest);return {}; };
  w.script.lead.push(approve(), approve());w.script.reviewer.push(pass, pass);
  await w.settle();assert.deepEqual(answered, ['aaaaaaaaaaaaaaaaaaaa']);
  await w.settle();assert.deepEqual(answered, ['aaaaaaaaaaaaaaaaaaaa'], 'unchanged and handled: not again');
  current = plan('bbbbbbbbbbbbbbbbbbbb');await w.settle();
  assert.deepEqual(answered, ['aaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbb'], 'a new digest under the same id is handled');
});
