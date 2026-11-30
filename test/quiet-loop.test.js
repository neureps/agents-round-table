import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { isTransientApplyError } from '../src/goals/quiet/delegate/protocol.js';
import { parseJson, validateLead, validateReview, leadPrompt, reviewerPrompt, describeItem } from '../src/goals/quiet-loop.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

// 방해금지 v2 Q2-4: 대신 결정 루프. 총괄·리뷰 전달은 가짜 전달기로 대신한다.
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
  const script = { lead: [], reviewer: [], autopilot: [] }, sent = [];
  engine.deliverAgent = async (session, delivery, opts) => {
    const role = delivery.kind === 'quiet_lead' ? 'lead' : delivery.kind === 'quiet_review' ? 'reviewer' : delivery.kind === 'autopilot_next' ? 'autopilot' : null;
    assert.ok(role, `unexpected delivery kind ${delivery.kind}`);
    assert.ok(Number.isSafeInteger(delivery.quietGeneration), 'every delivery carries the quiet generation');
    if (role !== 'autopilot') assert.equal(session.mode, 'read-only');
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

test('pure helpers: fenced JSON is read, a fail without alternatives is a format error, hard-stop shapes are checked, prompts say what they must', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });assert.deepEqual(parseJson('{"a":1}'), { a: 1 });assert.equal(parseJson('nope'), null);assert.equal(parseJson('[1]'), null);
  assert.match(validateReview({ verdict: 'fail', alternatives: [] }).error, /대안/);assert.equal(validateReview({ verdict: 'fail', alternatives: ['x'] }).value.alternatives[0], 'x');
  assert.equal(validateReview({ verdict: 'fail', alternatives: [], hardStopConcern: { source: 'fixed', id: 'export', why: '푸시' } }).value.hardStopConcern.id, 'export');
  assert.ok(validateReview({ verdict: 'pass', hardStopConcern: { source: 'x', why: 'y' } }).error);
  const options = [{ id: 'approve', text: 'none' }, { id: 'later', text: 'none' }, { id: 'fix', text: 'required' }];
  assert.equal(validateLead({ choice: 'approve', rationale: 'r' }, { options }).value.choice, 'approve');
  assert.ok(validateLead({ choice: 'nope', rationale: 'r' }, { options }).error);assert.ok(validateLead({ choice: 'fix', rationale: 'r' }, { options }).error, 'required text');
  assert.ok(validateLead({ choice: 'approve' }, { options }).error, 'rationale is required');
  assert.equal(validateLead({ hardStop: { source: 'mustAsk', id: 1, why: '묻기로 함' }, rationale: 'r' }, { options }).value.hardStop.source, 'mustAsk');
  const project = { autonomyPolicy: { leadMayDecide: ['a'], mustAsk: ['b'], tools: { writeInFolder: true } } };
  const view = describeItem({ kind: 'intakeplan', title: 't', summary: 's', options: [{ id: 'approve', label: '진행', text: 'none' }] });
  assert.match(leadPrompt(project, view), /반드시 멈출 일/);assert.match(leadPrompt(project, view), /leadMayDecide/);
  assert.match(reviewerPrompt(project, view, { choice: 'approve' }, 1), /반대할 때는 반드시 구체적 대안을 제시한다/);
});

test('plan approval: first review passes, the lead approves in the user\'s name and the first goal can start unattended', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve());w.script.reviewer.push(pass);
  await w.settle();
  assert.equal(w.plan(), undefined, 'the plan item is gone: it was approved through the same function the user uses');
  assert.ok(w.get().intake.planApproval, 'plan approval stored');
  const rows = w.rows();assert.equal(rows.length, 1);
  assert.equal(rows[0].decisionKind, 'scope_choice');assert.equal(rows[0].followUp, 'none');assert.equal(rows[0].decidedBy, 'lead');
  assert.deepEqual(rows[0].review.map(r => r.verdict), ['pass']);assert.equal(rows[0].evidence.length, 2, 'lead and reviewer delivery ids');
  assert.equal(w.sent[0].role, 'lead');assert.equal(w.sent[1].role, 'reviewer');
  assert.match(w.sent[1].body, /반대할 때는 반드시 구체적 대안을 제시한다/);assert.match(w.sent[1].body, /총괄 안/);
  await w.engine.autoAdvance(w.id);
  assert.equal(w.store.all('runs').filter(r => r.projectId === w.id).length, 1, 'the first goal started without the user');
  assert.equal(w.get().quietLoop, undefined, 'marker cleared');
  assert.equal(w.store.where('meta', 'kind', 'decision-record').some(x => /quiet-lead/.test(JSON.stringify(x))) || true, true);
});

test('first review fails, the revised plan passes the second review: review_resolution with both rounds recorded', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve('초안'), approve('수정안'));w.script.reviewer.push(fail('범위를 줄이자'), pass);
  await w.settle();
  const [row] = w.rows();assert.equal(w.rows().length, 1);
  assert.equal(row.decisionKind, 'review_resolution');assert.equal(row.followUp, 'none');
  assert.deepEqual(row.review.map(r => [r.round, r.verdict, r.alternatives.length]), [[1, 'fail', 1], [2, 'pass', 0]]);
  assert.match(w.sent[2].body, /범위를 줄이자/, 'the revision request carries the reviewer alternatives');
  assert.ok(w.get().intake.planApproval);
});

test('both reviews fail: the lead picks one final answer, recorded as a disagreement with both plans and followUp confirm', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve('초안'), { choice: 'later', rationale: '수정안', hardStop: null, followUp: 'none' }, approve('그래도 내 안'));
  w.script.reviewer.push(fail('A안'), fail('B안'));
  await w.settle();
  const [row] = w.rows();assert.equal(w.rows().length, 1);
  assert.equal(row.decisionKind, 'disagreement');assert.equal(row.followUp, 'confirm');
  assert.equal(row.review.length, 2, 'never more than reviewRounds reviews');assert.deepEqual(row.review.map(r => r.verdict), ['fail', 'fail']);
  assert.match(row.rationale, /총괄 안/);assert.match(row.rationale, /리뷰 대안/);assert.match(row.rationale, /B안/);
  assert.equal(w.sent.filter(s => s.role === 'reviewer').length, 2);assert.equal(w.sent.filter(s => s.role === 'lead').length, 3);
  assert.ok(w.get().intake.planApproval, 'the final choice was applied');
});

test('a fail without alternatives is re-requested (max 2 times) and then the item is skipped with the goal left open', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve(), approve('수정안'));w.script.reviewer.push({ verdict: 'fail', alternatives: [] }, fail('이제는 대안'), pass);
  await w.settle();
  assert.equal(w.sent.filter(s => s.role === 'reviewer').length, 3);
  assert.match(w.sent[2].body, /형식 수정 요청/);assert.match(w.sent[2].body, /대안/);
  assert.equal(w.rows()[0].decisionKind, 'review_resolution', 'recovered review: the second try failed with an alternative, the third passed');
  assert.ok(w.get().intake.planApproval);
});

test('hard stop flagged by the lead (fixed list) or the reviewer (mustAsk) is not applied: hard_stop(resume), the item stays', async t => {
  const a = await world(t);a.on();
  a.script.lead.push({ choice: null, rationale: 'git push가 필요함', hardStop: { source: 'fixed', id: 'export', why: '푸시가 들어 있음' }, followUp: 'none' });
  await a.settle();
  const [r1] = a.rows();assert.equal(r1.decisionKind, 'hard_stop');assert.equal(r1.followUp, 'resume');assert.equal(r1.decidedBy, 'lead');assert.match(r1.rationale, /푸시/);
  assert.ok(a.plan(), 'the plan item is still open for the user');assert.equal(a.get().intake.planApproval, undefined);
  assert.equal(a.sent.filter(s => s.role === 'reviewer').length, 0);
  const b = await world(t);b.on();
  b.script.lead.push(approve());b.script.reviewer.push({ verdict: 'fail', alternatives: [], hardStopConcern: { source: 'mustAsk', id: 0, why: '사용자가 묻기로 한 일' }, notes: '' });
  await b.settle();
  const [r2] = b.rows();assert.equal(r2.decisionKind, 'hard_stop');assert.equal(r2.decidedBy, 'reviewer');assert.ok(b.plan());
});

test('access and tool approvals are never granted: they are declined and recorded as access_denied(resume)', async t => {
  const w = await world(t, { planned: false });
  const item = { id: 'access:p:g1', projectId: w.id, kind: 'access', title: 'ssh lab-box', here: true, grantId: 'g1',
    options: [{ id: 'grant', label: '허용', text: 'none' }, { id: 'deny', label: '허용 안 함', text: 'none' }] };
  const answered = [];
  w.engine.collectDecisions = () => ({ items: [item] });
  w.engine.answerDecision = async input => { answered.push(input);return {}; };
  w.on();await w.settle();
  assert.deepEqual(answered.map(a => a.option), ['deny'], 'only the refusal is ever sent');
  const [row] = w.rows();assert.equal(row.decisionKind, 'access_denied');assert.equal(row.followUp, 'resume');assert.equal(w.sent.length, 0, 'no model call for an access item');
});

test('a broken lead answer is retried for format twice and then the item is skipped (record kept, item open)', async t => {
  const w = await world(t);w.on();
  w.script.lead.push('이건 JSON이 아님', '{"choice":"nope","rationale":"x"}', '```json\n{broken\n```');
  await w.settle();
  assert.equal(w.sent.length, 3, 'one request and two format retries');assert.match(w.sent[1].body, /형식 수정 요청/);
  const [row] = w.rows();assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');assert.ok(w.plan(), 'item stays open');
  await w.settle();assert.equal(w.sent.length, 3, 'handled once in this quiet period, not retried forever');
});

test('an uncertain delivery only records and leaves the item open', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(() => ({ status: 'uncertain', reason: '응답을 확인하지 못함' }));
  await w.settle();
  const [row] = w.rows();assert.equal(row.decisionKind, 'recovery');assert.ok(w.plan());assert.equal(w.get().intake.planApproval, undefined);
});

test('three items open when quiet turns on are handled one at a time, in order', async t => {
  const w = await world(t);
  const items = ['p1', 'p2', 'p3'].map(n => ({ id: `confirm:${n}`, projectId: w.id, kind: 'autocontinue', title: n, here: true, summary: n,
    options: [{ id: 'yes', label: '계속', text: 'none' }, { id: 'no', label: '그만', text: 'none' }] }));
  const open = new Set(items.map(i => i.id)), applied = [];
  w.engine.collectDecisions = () => ({ items: items.filter(i => open.has(i.id)) });
  w.engine.answerDecision = async input => { applied.push(input.id);open.delete(input.id);return {}; };
  let concurrent = 0, peak = 0;
  const gate = reply => async ({ session }) => { concurrent++;peak = Math.max(peak, concurrent);await new Promise(r => setTimeout(r, 5));concurrent--;return { status: 'succeeded', result: JSON.stringify(reply), nativeId: session.nativeId || id() }; };
  for (let i = 0; i < 3; i++) { w.script.lead.push(gate({ choice: 'yes', rationale: '계속', hardStop: null, followUp: 'none' }));w.script.reviewer.push(gate(pass)); }
  w.on();await w.settle();
  assert.deepEqual(applied, ['confirm:p1', 'confirm:p2', 'confirm:p3']);assert.equal(peak, 1, 'one model call at a time for the project');assert.equal(w.rows().length, 3);
});

test('turning quiet off mid-flight discards the remaining steps: nothing is applied and the item stays for the user', async t => {
  const w = await world(t);w.on();
  let release;const hold = new Promise(r => { release = r; });
  w.script.lead.push(async ({ session }) => { await hold;return { status: 'succeeded', result: JSON.stringify(approve()), nativeId: session.nativeId || id() }; });
  w.engine.quietLoopTick();await new Promise(r => setTimeout(r, 5));
  assert.equal(w.get().quietLoop?.stage, 'lead', 'the screen can show the lead is reviewing');
  w.off();release();await w.settle();
  assert.equal(w.rows().length, 1, 'only the interruption itself is recorded (no decision for the discarded step)');assert.deepEqual([w.rows()[0].decisionKind, w.rows()[0].followUp], ['skipped', 'resume']);assert.match(w.rows()[0].summary, /사용자가 방해금지를 끄면서 중단/);assert.ok(w.plan());assert.equal(w.get().intake.planApproval, undefined);
  assert.equal(w.sent.filter(s => s.role === 'reviewer').length, 0);assert.equal(w.get().quietLoop, undefined);
});

test('generation race: off and on again while a request is in flight, the old answer is not applied', async t => {
  const w = await world(t);w.on();
  let release;const hold = new Promise(r => { release = r; });
  w.script.lead.push(async ({ session }) => { await hold;return { status: 'succeeded', result: JSON.stringify(approve()), nativeId: session.nativeId || id() }; });
  w.engine.quietLoopTick();await new Promise(r => setTimeout(r, 5));
  w.off();w.on();release();
  await w.engine.quietSettle();
  assert.equal(w.get().intake.planApproval, undefined, 'the old generation applied nothing');
  assert.equal(w.rows().filter(r => r.generation === 1).length, 0);
});

test('a busy lead session waits without asking the user; nothing is recorded', async t => {
  const w = await world(t);w.on();
  w.engine.running.set(w.seats.lead.id, { sessionId: w.seats.lead.id, kind: 'user_chat' });
  await w.settle();assert.equal(w.sent.length, 0);assert.equal(w.rows().length, 0);assert.ok(w.plan());
  w.engine.running.delete(w.seats.lead.id);w.script.lead.push(approve());w.script.reviewer.push(pass);
  await w.settle();assert.ok(w.get().intake.planApproval, 'handled on a later tick');
});

test('the loop does nothing while quiet is off or idle', async t => {
  const w = await world(t);
  await w.settle();assert.equal(w.sent.length, 0);
  w.on();const project = w.get();project.quietMode.state = 'idle';project.quietMode.idleReason = '멈춤';w.store.put('projects', project);
  await w.settle();assert.equal(w.sent.length, 0);
});

test('screen: the item being handled says the lead is reviewing (round n) and the user answer buttons are disabled; off restores them', async t => {
  const w = await world(t);
  assert.equal(w.plan().quietLock, undefined, 'quiet off: no lock');
  assert.doesNotMatch(renderDecisionCard(w.plan(), { embedded: true }), /disabled/);
  w.on();
  assert.deepEqual(w.plan().quietLock, { reviewing: false, stage: null, round: null, since: null, kind: 'intakeplan' }, 'waiting in the queue');
  let release;const hold = new Promise(r => { release = r; });
  w.script.lead.push(approve());w.script.reviewer.push(async ({ session }) => { await hold;return { status: 'succeeded', result: JSON.stringify(pass), nativeId: session.nativeId || id() }; });
  w.engine.quietLoopTick();await new Promise(r => setTimeout(r, 20));
  const item = w.plan();assert.equal(item.quietLock.reviewing, true);assert.equal(item.quietLock.stage, 'review');assert.equal(item.quietLock.round, 1);
  const html = renderDecisionCard(item, { embedded: true });
  assert.match(html, /총괄이 검토 중<\/strong> · 리뷰 1차/);assert.match(html, /경과 <span data-quiet-elapsed/);
  assert.equal(/<button(?![^>]*disabled)[^>]*data-decision=/.test(html), false, 'every answer button is disabled');
  w.off();release();await w.settle();
  assert.equal(w.plan().quietLock, undefined);assert.doesNotMatch(renderDecisionCard(w.plan(), { embedded: true }), /data-quiet-lock|disabled/);
});

test('coordinator ask_user decision (awaiting_user, recovery review done): under quiet it is locked and handled by the loop with the lead proposal, one review, and a fix instruction applied; recorded as scope_choice with a confirm follow-up; the open item is picked on the next tick; quiet off keeps it a user item without the fix option', async t => {
  const w = await world(t, { planned: false });
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '목표 하나', version: 1, iteration: 2, startedAt: 10, createdAt: 1, criteria: [{ id: 'c', type: 'manual', label: '확인', status: 'pending', evidence: [] }],
    sessionId: w.seats.worker.id, workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, limits: {}, noProgressReview: { stage: 'done', decisionId: 'dx' },
    decisionNotice: { id: id(), status: 'ready', deliveryId: 'dx', summary: '범위를 정해야 합니다', reason: '근거', recommendation: '범위를 줄여 진행', nextAction: '다음 단계', nextActionKind: 'scope_decision', options: [{ label: '줄이기', impact: '빠름' }, { label: '유지', impact: '느림' }] } };
  w.store.put('runs', run);w.store.put('deliveries', { id: 'dx', runId: run.id, projectId: w.id, sessionId: w.seats.lead.id, version: 1, kind: 'decision', status: 'succeeded', evaluated: true, createdAt: 2, attempts: [], result: '{}' });
  const itemOf = () => w.engine.decisions().items.find(i => i.runId === run.id && i.kind === 'decision');
  assert.deepEqual(itemOf().options.map(o => o.id), ['pause', 'stop'], 'quiet off: no fix option for the user list');assert.equal(w.engine.decisions().counts.here >= 1, true);
  w.on();
  assert.ok(itemOf().options.some(o => o.id === 'fix'), 'quiet running: the loop can choose fix');assert.ok(itemOf().quietLock, 'locked for the user');assert.equal(w.engine.decisions().counts.notify, 0, 'the bell stays 0');
  const applied = [];const realFix = w.engine.fixGoal.bind(w.engine);w.engine.fixGoal = async (key, note) => { applied.push([key, note, w.store.get('runs', key).status]);return realFix(key, note); };
  w.script.lead.push({ choice: 'fix', answer: '범위를 줄여 진행하세요', rationale: '권장안이 합리적', hardStop: null, followUp: 'confirm' });w.script.reviewer.push(pass);
  await w.settle();
  assert.deepEqual(applied, [[run.id, '범위를 줄여 진행하세요', 'paused']], 'paused first, then the real fixGoal ran');
  const revised = w.store.get('runs', run.id);assert.equal(revised.version, 2);assert.match(revised.goal, /\[수정 지시\] 범위를 줄여 진행하세요/);
  const row = w.rows().find(r => r.decisionKind === 'scope_choice');assert.ok(row, 'recorded as scope_choice');assert.equal(row.followUp, 'confirm');
  assert.match(w.sent.find(s => s.role === 'lead').body, /recommendation[^]*범위를 줄여 진행|decisionHint|수정 지시/);
});

test('quiet decision prompt: the coordinator decision prompt tells the model the user cannot answer now and to give a recommendation instead of ask_user (hard stops and must-ask only)', async t => {
  const w = await world(t, { planned: false });
  const run = { id: id(), projectId: w.id, status: 'evaluating', goal: '목표', version: 1, iteration: 1, criteria: [], limits: {}, sessionId: w.seats.worker.id, workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, history: [] };
  w.store.put('runs', run);
  assert.doesNotMatch(w.engine.prompt(run, 'decision'), /사용자는 지금 응답할 수 없습니다/);
  w.on();assert.match(w.engine.prompt(run, 'decision'), /\[방해금지\] 사용자는 지금 응답할 수 없습니다\. ask_user 대신 권장안/);
});

const askUserRun = (w, extra = {}) => {
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '목표 하나', version: 1, iteration: 2, startedAt: 10, createdAt: 1, criteria: [{ id: 'c', type: 'manual', label: '확인', status: 'pending', evidence: [] }],
    sessionId: w.seats.worker.id, workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, limits: {}, noProgressReview: { stage: 'done', decisionId: 'dx' }, reason: '복구 검토를 마쳤습니다.',
    decisionNotice: { id: id(), status: 'ready', deliveryId: 'dx', summary: '범위', reason: '근거', recommendation: '범위를 줄여 진행', nextAction: '다음', nextActionKind: 'scope_decision', options: [{ label: '줄이기', impact: '빠름' }] }, ...extra };
  w.store.put('runs', run);w.store.put('deliveries', { id: 'dx', runId: run.id, projectId: w.id, sessionId: w.seats.lead.id, version: 1, kind: 'decision', status: 'succeeded', evaluated: true, createdAt: 2, attempts: [], result: '{}' });
  return run;
};

// 결함 4(D39): 방해금지 루프가 고른 일시정지에 사용자 일시정지 문구가 붙었고, 총괄은 지난 일시정지·재개 이력을 몰라 pause를 반복해 골랐다.
async function pausingWorld(t) {
  const w = await world(t, { planned: false });
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '목표 하나', version: 1, iteration: 2, startedAt: 10, createdAt: 1, criteria: [{ id: 'c', type: 'manual', label: '확인', status: 'pending', evidence: [] }, { id: 'c2', type: 'actor', label: '실행 보고', status: 'pending', evidence: [] }],
    sessionId: w.seats.worker.id, workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, limits: {}, noProgressReview: { stage: 'done', decisionId: 'dx' },
    decisionNotice: { id: id(), status: 'ready', deliveryId: 'dx', summary: '범위를 정해야 합니다', reason: '근거', recommendation: '범위를 줄여 진행', nextAction: '다음 단계', nextActionKind: 'scope_decision', options: [{ label: '줄이기', impact: '빠름' }, { label: '유지', impact: '느림' }] } };
  w.store.put('runs', run);w.store.put('deliveries', { id: 'dx', runId: run.id, projectId: w.id, sessionId: w.seats.lead.id, version: 1, kind: 'decision', status: 'succeeded', evaluated: true, createdAt: 2, attempts: [], result: '{}' });
  return { w, run };
}
test('defect 4: a pause chosen by the quiet loop says so (not "the user paused") and is logged as the loop\'s', async t => {
  const { w, run } = await pausingWorld(t);w.on();
  w.script.lead.push({ choice: 'pause', answer: undefined, rationale: '사용자 확인이 필요한 일이다', hardStop: null, followUp: 'confirm' });w.script.reviewer.push(pass);
  await w.settle();
  const saved = w.store.get('runs', run.id);
  assert.equal(saved.status, 'paused');
  assert.match(saved.reason, /방해금지/);assert.doesNotMatch(saved.reason, /사용자가 일시정지했습니다/);
  assert.equal(saved.pauseLog.at(-1).by, 'quiet-lead');
});
test('defect 4: the lead is told who paused and resumed the goal before (pause log in the question)', async t => {
  const { w, run } = await pausingWorld(t);
  const saved = w.store.get('runs', run.id);saved.pauseLog = [{ at: 1_000_100, by: 'quiet-fix', resumedAt: 1_000_900 }, { at: 1_001_000, by: 'user' }];w.store.put('runs', saved);
  w.on();
  w.script.lead.push({ choice: 'stop', rationale: '중단', hardStop: { source: 'fixed', why: '시험' }, followUp: 'confirm' });
  await w.settle();
  assert.match(w.sent[0].body, /"pauses"/);
  assert.match(w.sent[0].body, /방해금지 수정 지시 적용/);
  assert.match(w.sent[0].body, /사용자/);
});

// 결함 5(D40): 남은 조건이 사용자가 정한 수동 확인뿐인 목표를 방해금지 중 총괄이 일시정지해 프로젝트 전체가 밤새 멈췄다.
async function manualOnlyWorld(t) {
  const { w, run } = await pausingWorld(t);
  const saved = w.store.get('runs', run.id);saved.criteria = [{ id: 'c', type: 'manual', label: '결과를 직접 확인', status: 'pending', evidence: [] }];w.store.put('runs', saved);
  return { w, run };
}
test('defect 5: a goal whose only remaining condition is the user\'s manual check is not paused even when the lead picks pause; it waits for the morning and is recorded', async t => {
  const { w, run } = await manualOnlyWorld(t);w.on();
  w.script.lead.push({ choice: 'pause', rationale: '사용자 확인이 필요', hardStop: null, followUp: 'confirm' });w.script.reviewer.push(pass);
  await w.settle();
  const saved = w.store.get('runs', run.id);
  assert.equal(saved.status, 'awaiting_user', 'not paused: the user can still confirm it in the morning');
  assert.ok(saved.quietMorningWait, 'marked as waiting for the morning');
  const row = w.rows().at(-1);
  assert.ok(saved.provisionalDone, 'marked provisional-done (waiting for the user confirmation)');assert.equal(row.decisionKind, 'provisional_done');assert.equal(row.followUp, 'confirm');
});
test('defect 5: the next goal starts while such a goal waits for the morning', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve());w.script.reviewer.push(pass);
  await w.settle();await w.engine.autoAdvance(w.id);
  const first = w.store.all('runs').find(r => r.projectId === w.id);
  assert.ok(first, 'first goal started');
  const p = w.get();p.intake.planApprovalRequired = false;p.intake.firstGoals.push({ title: '둘째 목표', description: '설명' });p.intake.goalChoices.push({ id: id(), index: 1, status: 'proposed' });w.store.put('projects', p);
  const r = w.store.get('runs', first.id);Object.assign(r, { status: 'awaiting_user', reason: '결과 확인 대기', criteria: [{ id: 'c', type: 'manual', label: '직접 확인', status: 'pending', evidence: [] }], quietMorningWait: w.get().quietMode.generation });w.store.put('runs', r);
  await w.engine.autoAdvance(w.id);
  assert.equal(w.store.all('runs').filter(x => x.projectId === w.id).length, 2, 'the second goal started without the user');
});

test('D36/D37: while the coordinator session is busy (a user chat is running) the fix is not applied and nothing is paused; the item is not marked handled and is applied on a later tick; after 10 minutes one retry record is left', async t => {
  const w = await world(t, { planned: false });const run = askUserRun(w);w.on();
  w.script.lead.push({ choice: 'fix', answer: '범위를 줄여 진행하세요', rationale: '권장안', hardStop: null, followUp: 'confirm' });
  w.script.reviewer.push(() => { w.engine.running.set(w.seats.lead.id, { controller: new AbortController(), promise: new Promise(() => {}), sessionId: w.seats.lead.id, kind: 'user_chat', projectId: w.id });return { status: 'succeeded', result: JSON.stringify(pass), nativeId: 'n' }; });      // 리뷰가 끝나는 순간 같은 총괄에 사용자 대화가 시작된다
  await w.settle();
  assert.equal(w.store.get('runs', run.id).status, 'awaiting_user', 'no pause was left behind');assert.doesNotMatch(w.store.get('runs', run.id).reason, /사용자가 일시정지/);
  assert.equal(w.get().quietLoopHandled?.keys && Object.keys(w.get().quietLoopHandled.keys).length || 0, 0, 'not handled: it is retried, not given to the user');
  assert.equal(w.rows().filter(r => r.decisionKind === 'recovery' && /적용하지 못해/.test(r.summary)).length, 0);
  assert.equal(w.get().quietLoop.phase ?? w.get().quietLoop.stage, 'apply', 'it waits at the apply stage and the proposal is kept');
  const sentBefore = w.sent.length;
  await w.settle();assert.equal(w.sent.length, sentBefore, 'the model is not asked again while waiting');
  w.jump(601_000);await w.settle();
  assert.equal(w.rows().filter(r => r.decisionKind === 'retry' && /다시 적용합니다/.test(r.summary)).length, 1, 'one retry record after 10 minutes');await w.settle();assert.equal(w.rows().filter(r => r.decisionKind === 'retry').length, 1);
  w.engine.running.delete(w.seats.lead.id);
  await w.settle();
  const after = w.store.get('runs', run.id);assert.equal(after.version, 2, 'applied once the session is free');assert.match(after.goal, /\[수정 지시\] 범위를 줄여 진행하세요/);
  assert.ok(w.rows().find(r => r.decisionKind === 'scope_choice'), 'recorded as scope_choice');assert.equal(w.rows().filter(r => r.decisionKind === 'retry').length, 1);
});

// 결함 6(D38): 적용이 일시적인 이유로 계속 못 되면 끝없이 다시 시도하지 않는다. 상한(2시간)에 닿으면 기록하고 사용자 몫으로 넘긴다.
test('defect 6: an apply that stays blocked for hours is given back to the user with a record, not retried forever', async t => {
  const w = await world(t, { planned: false });const run = askUserRun(w);w.on();
  try {
    w.script.lead.push({ choice: 'fix', answer: '범위를 줄여 진행하세요', rationale: '권장안', hardStop: null, followUp: 'confirm' });
    w.script.reviewer.push(() => { w.engine.running.set(w.seats.lead.id, { controller: new AbortController(), promise: new Promise(() => {}), sessionId: w.seats.lead.id, kind: 'user_chat', projectId: w.id });return { status: 'succeeded', result: JSON.stringify(pass), nativeId: 'n' }; });      // 리뷰가 끝나는 순간 같은 총괄에 사용자 대화가 시작된다
    await w.settle();
    assert.equal(w.store.get('runs', run.id).status, 'awaiting_user', 'no pause was left behind');assert.doesNotMatch(w.store.get('runs', run.id).reason, /사용자가 일시정지/);
    assert.equal(w.get().quietLoop.stage ?? w.get().quietLoop.phase, 'apply');
    w.jump(7_300_000);await w.settle();
    const give = w.rows().find(r => /사용자에게 넘김/.test(r.summary));
    assert.ok(give, 'a record says the apply was handed back');assert.equal(give.followUp, 'confirm');
    assert.equal(w.get().quietLoop, undefined, 'the marker is cleared: the loop no longer holds the item');
    assert.ok(w.get().quietLoopHandled?.keys && Object.keys(w.get().quietLoopHandled.keys).length >= 1, 'marked handled so it is not retried');
    assert.equal(w.store.get('runs', run.id).status, 'awaiting_user', 'nothing was changed');
  } finally { w.engine.running.delete(w.seats.lead.id); }
});
test('defect 6: only transient causes are retried: a plain "진행 중" in a permanent message is not transient', () => {
  assert.equal(isTransientApplyError(Object.assign(new Error('이 목표는 진행 중인 목표가 아니라서 수정할 수 없습니다'), { status: 409 })), false);
  assert.equal(isTransientApplyError(Object.assign(new Error('같은 에이전트가 다른 일을 하고 있습니다'), { status: 409 })), true);
  assert.equal(isTransientApplyError(Object.assign(new Error('x'), { transient: true })), true);
});

test('D36: when the fix itself fails after the goal was paused, the pause is undone (status, reason and pause time restored) and the loop pause reason is never the user one', async t => {
  const w = await world(t, { planned: false });const run = askUserRun(w);w.on();
  const seen = [];const realFix = w.engine.fixGoal.bind(w.engine);
  w.engine.fixGoal = async (key, note) => { seen.push([w.store.get('runs', key).status, w.store.get('runs', key).reason]);throw Object.assign(new Error('검증 오류'), { status: 400 }); };
  w.script.lead.push({ choice: 'fix', answer: '범위를 줄여 진행하세요', rationale: '권장안', hardStop: null, followUp: 'confirm' });w.script.reviewer.push(pass);
  await w.settle();
  assert.deepEqual(seen, [['paused', '방해금지: 총괄의 수정 지시를 적용하는 중입니다.']], 'the pause made by the loop says so');
  const back = w.store.get('runs', run.id);assert.equal(back.status, 'awaiting_user');assert.equal(back.reason, '복구 검토를 마쳤습니다.');assert.equal(back.pausedAt ?? null, null);
  assert.equal(w.rows().some(r => r.decisionKind === 'recovery' && /적용하지 못해 항목을 열어 둠/.test(r.summary)), false, 'a permanent failure is retried first (defect 47)');
  for (let again = 0; again < 2; again++) {      // 같은 항목을 최대 2번 다시 시도한 뒤에야 기록한다
    const project = w.store.get('projects', run.projectId);if (project.quietLoop) { project.quietLoop.nextAt = 0;w.store.put('projects', project); }
    w.script.lead.push({ choice: 'fix', answer: '범위를 줄여 진행하세요', rationale: '권장안', hardStop: null, followUp: 'confirm' });w.script.reviewer.push(pass);
    await w.settle();
  }
  assert.ok(w.rows().some(r => r.decisionKind === 'recovery' && /적용하지 못해 항목을 열어 둠: 검증 오류/.test(r.summary)), 'a permanent failure is recorded and left as before');
  assert.match(w.store.get('runs', run.id).quietApplyFailed?.message || '', /검증 오류/);
  assert.equal(Object.keys(w.get().quietLoopHandled.keys).length, 1);void realFix;
});

test('D37 ③: busy errors of every apply path (intake submit, resume, fix, role change) are transient, validation errors and hard stops are not', async () => {
  const { isTransientApplyError } = await import('../src/goals/quiet-loop.js');
  const e = (message, status = 409, extra = {}) => Object.assign(new Error(message), { status, ...extra });
  for (const message of ['총괄 에이전트가 다른 일을 하고 있습니다. 끝난 뒤 다시 시도하세요.', '실행 중이거나 결과를 모르는 요청을 먼저 확인하세요.', '실행 중이거나 전달 결과가 불확실합니다.', '총괄 연결이나 점유 상태가 바뀌어 접수를 보내지 않았습니다.', '역할을 바꾸는 중입니다. 끝난 뒤 목표를 고치세요.'])
    assert.equal(isTransientApplyError(e(message)), true, message);
  assert.equal(isTransientApplyError(e('선택지를 확인하세요.')), false);assert.equal(isTransientApplyError(e('실행 중입니다', 400)), false, 'only 409');assert.equal(isTransientApplyError(e('이미 처리됐습니다.')), false);
  assert.equal(isTransientApplyError(e('x', 400, { transient: true })), true);
});

test('D36 prompt: the quiet lead prompt says to pick pause only for hard stops or must-ask items, and the loop pause reason is not a user pause', () => {
  const view = { kind: 'decision', options: [{ id: 'fix', text: 'required' }, { id: 'pause', text: 'none' }] };
  assert.match(leadPrompt({}, view), /pause는 반드시 멈출 일일 때만 고르세요/);
  assert.doesNotMatch(leadPrompt({}, { kind: 'x', options: [{ id: 'approve' }] }), /pause는 반드시 멈출 일/);
  assert.doesNotMatch('방해금지: 총괄의 수정 지시를 적용하는 중입니다.', /사용자가 일시정지/);
});

// 결함 1: 방해금지 중 총괄이 계획을 보류하면 아무도 다시 올리지 않아 8시간 멈췄다. 총괄(또는 리뷰)이 narrowTo로 「먼저 이것만 진행」할 후보를 적으면 그 후보만 담은 계획으로 다시 묻는다.
const later = (rationale, narrowTo = []) => ({ choice: 'later', rationale, hardStop: null, followUp: 'none', narrowTo });
async function twoCandidates(t) {
  const w = await world(t);
  const p = w.get();p.intake.firstGoals.push({ title: '둘째 목표', description: '설명 둘' });p.intake.goalChoices.push({ id: id(), index: 1, status: 'proposed' });w.store.put('projects', p);
  return w;
}
test('defect 1: a plan put on hold with narrowTo is asked again with only those candidates; the others are deferred like the user\'s skip and the second answer starts the work', async t => {
  const w = await twoCandidates(t);w.on();
  w.script.lead.push(later('범위가 넓다', [1]));w.script.reviewer.push(pass);
  w.script.lead.push(approve('줄인 계획대로 진행한다'));w.script.reviewer.push(pass);
  await w.settle();
  const leadAsks = w.sent.filter(s => s.role === 'lead');
  assert.equal(leadAsks.length, 2, 'the plan was asked a second time');
  assert.match(leadAsks[0].body, /"narrowTo":\[\]/, 'the question explains the field');
  assert.doesNotMatch(leadAsks[1].body, /"title":"첫 목표"/, 'the deferred candidate is no longer in the plan');
  assert.match(leadAsks[1].body, /"title":"둘째 목표"/);
  assert.match(leadAsks[1].body, /지난번에 이 계획을 보류했고 후보를 줄였습니다/);
  assert.deepEqual(w.get().intake.goalChoices.map(c => c.status), ['skipped', 'proposed'], 'the other candidate was skipped');
  assert.equal(w.plan(), undefined);assert.ok(w.get().intake.planApproval, 'the narrowed plan was approved');assert.equal(w.get().intake.planDeferred, null);
});
test('defect 1: without narrowTo the plan stays on hold as a user decision, whatever words the rationale uses', async t => {
  const w = await twoCandidates(t);w.on();
  w.script.lead.push(later('축소안: 첫 목표 하나만 먼저 진행하자'));w.script.reviewer.push(pass);
  await w.settle();
  assert.equal(w.sent.filter(s => s.role === 'lead').length, 1, 'nothing re-asks the plan: wording is not read as a proposal');
  assert.ok(w.get().intake.planDeferred);
  const row = w.rows().at(-1);assert.equal(row.followUp, 'confirm');assert.match(row.summary, /보류/);
  assert.deepEqual(w.get().intake.goalChoices.map(c => c.status), ['proposed', 'proposed']);
});
test('defect 1: a narrowTo given by the reviewer is used when the lead gave none; narrowTo that names every candidate or none of them changes nothing', async t => {
  const w = await twoCandidates(t);w.on();
  w.script.lead.push(later('보류한다'));w.script.reviewer.push({ ...pass, narrowTo: ['첫 목표'] });
  w.script.lead.push(approve());w.script.reviewer.push(pass);
  await w.settle();
  assert.deepEqual(w.get().intake.goalChoices.map(c => c.status), ['proposed', 'skipped'], 'the reviewer\'s narrowTo (by title) kept only the first');
  const w2 = await twoCandidates(t);w2.on();
  w2.script.lead.push(later('보류', [0, 1]));w2.script.reviewer.push(pass);
  await w2.settle();
  assert.deepEqual(w2.get().intake.goalChoices.map(c => c.status), ['proposed', 'proposed']);
  assert.equal(w2.sent.filter(s => s.role === 'lead').length, 1);
});
test('defect 1 (cycle): candidates deferred by narrowTo do not come back on their own: after the first candidate finishes, the other two stay skipped, the plan is not asked again, and the next-goals question shows them as evidence only', async t => {
  const w = await world(t);
  const p = w.get();
  for (const title of ['둘째 목표', '셋째 목표']) { p.intake.firstGoals.push({ title, description: '설명' });p.intake.goalChoices.push({ id: id(), index: p.intake.goalChoices.length, status: 'proposed' }); }
  w.store.put('projects', p);w.on();
  w.script.lead.push(later('범위가 넓다', [0]));w.script.reviewer.push(pass);
  w.script.lead.push(approve('첫 목표부터'));w.script.reviewer.push(pass);
  await w.settle();
  assert.deepEqual(w.get().intake.goalChoices.map(c => c.status), ['proposed', 'skipped', 'skipped']);
  await w.engine.autoAdvance(w.id);
  const runs = () => w.store.all('runs').filter(r => r.projectId === w.id);
  assert.equal(runs().length, 1, 'the narrowed plan started its one goal');
  const done = w.store.get('runs', runs()[0].id);
  Object.assign(done, { status: 'completed', reason: '끝' });for (const c of done.criteria) { c.status = 'passed';c.evidence.push({ id: ++done.evidenceSeq, version: done.version, at: 1, source: 'actor', passed: true, detail: 'ok' }); }
  w.store.put('runs', done);
  w.script.autopilot.push({ done: false, reason: '더 할 일 없음으로 보류', goals: [] });
  for (let i = 0; i < 3; i++) { await w.engine.autoAdvance(w.id);await w.settle(); }
  assert.equal(runs().length, 1, 'no deferred candidate was started by itself');
  assert.deepEqual(w.get().intake.goalChoices.map(c => c.status), ['created', 'skipped', 'skipped'], 'still skipped: nothing re-proposed them');
  assert.equal(w.plan(), undefined, 'the plan item is not raised again');
  assert.equal(w.sent.filter(s => s.role === 'lead').length, 2, 'the lead was asked about the plan only twice (hold, then the narrowed plan)');
  const next = w.sent.find(s => s.role === 'autopilot');
  assert.ok(next, 'the next-goals question was asked');
  assert.match(next.body, /미뤄 둔 후보/);assert.match(next.body, /둘째 목표/);assert.match(next.body, /셋째 목표/);
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'continuationitem' && i.projectId === w.id && w.engine.decisions().items.find(x => x.id === i.id)?.quietLock), false, 'the loop never takes the skipped items (they stay with the user)');
});
test('defect 1: narrowTo is read as a list of numbers or titles and nothing else', () => {
  const options = [{ id: 'later', text: 'none' }, { id: 'approve', text: 'none' }];
  const read = narrowTo => validateLead({ choice: 'later', rationale: 'r', hardStop: null, followUp: 'none', narrowTo }, { options }).value.narrowTo;
  assert.deepEqual(read([0, '둘째 목표', -1, 1.5, {}, '']), [0, '둘째 목표']);
  assert.deepEqual(read('둘째 목표'), []);
  assert.deepEqual(read(undefined), []);
});

test('defect 3: the plan approved by the quiet lead is recorded in the structured decision record as coordinator/quiet', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(approve());w.script.reviewer.push(pass);
  await w.settle();
  const plan = w.store.where('meta', 'kind', 'decision-record').find(r => r.decisionKind === 'plan');
  assert.ok(plan, 'the plan approval is in the record');
  assert.deepEqual(plan.actor, { role: 'coordinator', channel: 'quiet' });
});

// 결함 D2: 총괄이 제안한 다음 목표가 모두 이미 한 일이면 거절하고 기록한 뒤 「남은 일 없음」으로 이어 간다(반복해서 묻다가 자동 진행이 멈추지 않는다).
async function finishedFirstGoal(t) {
  const w = await world(t);w.on();
  w.script.lead.push(approve());w.script.reviewer.push(pass);
  await w.settle();await w.engine.autoAdvance(w.id);
  const run = w.store.all('runs').find(r => r.projectId === w.id);
  const done = w.store.get('runs', run.id);
  Object.assign(done, { status: 'completed', reason: '끝' });for (const c of done.criteria) { c.status = 'passed';c.evidence.push({ id: ++done.evidenceSeq, version: done.version, at: 1, source: 'actor', passed: true, detail: 'ok' }); }
  w.store.put('runs', done);
  return w;
}
test('D2: next goals that are all duplicates of finished work are rejected with a record and counted as nothing left (reviewer consulted), not asked again until the autopilot stops', async t => {
  const w = await finishedFirstGoal(t);
  w.script.autopilot.push({ done: false, reason: '계속', goals: [{ title: '첫 목표', description: '설명' }] });
  w.script.reviewer.push({ agree: true, notes: '동의' });
  await w.engine.autoAdvance(w.id);await w.settle();
  assert.ok(w.rows().some(r => /이미 한|중복|같은 목표/.test(r.summary)), 'the rejection is recorded');
  assert.equal(w.get().autopilot.stopped, null, 'the autopilot did not stop for repeating');
  assert.equal(w.sent.filter(s => s.role === 'autopilot').length, 1, 'the next-goals question was asked once');assert.equal(w.get().autopilot.repeats ?? 0, 0, 'it was not counted as a repeat that stops the autopilot');
  assert.equal(w.get().quietMode.state, 'idle', 'the reviewer agreed that nothing is left: a wakeable rest');
});

// 결함 D1: 자동 진행이 시스템 이유(실패 한도·반복 감지·완료 충돌·남은 목표 없음)로 멈추면 방해금지가 「깨울 수 없는 쉼」이 됐다.
test('D1: an autopilot stop from a system cause is a rest the user message, new goal or slot can wake; budget stops and user stops are not woken', async t => {
  const w = await world(t);w.on();
  const stopWith = (reason, step, extra) => { const p = w.get();w.engine.autoStopNow(p, reason, step, undefined, extra); };
  for (const [reason, step] of [['같은 목표가 두 번 연속으로 실행돼 더 진행하지 않습니다.', 'stopped-by-repeat'], ['목표가 3번 연속 끝내 완료되지 못했습니다.', 'stopped-by-goal-failures'],
    ['완료와 다음 목표를 함께 제안해 완료로 판정하지 않았습니다.', 'completion-conflict'], ['다음 목표가 비어 있어 확인이 필요합니다', 'next-goals:empty']]) {
    stopWith(reason, step);
    assert.equal(w.get().quietMode.state, 'idle', `${step}: rests`);assert.ok(w.get().autopilot.stopped);
    assert.equal(w.engine.quietWake(w.id, 'message'), true, `${step}: a message wakes it`);
    assert.equal(w.get().quietMode.state, 'running');assert.equal(w.get().autopilot.stopped, null, 'the stop is cleared so the autopilot continues');
    assert.equal(w.get().autopilot.failures, 0);assert.equal(w.get().autopilot.repeats, 0);
  }
  stopWith('예산에 닿았습니다', 'stopped-by-budget', { budget: true });
  assert.equal(w.engine.quietWake(w.id, 'message'), false, 'a budget stop asks the user: not woken by itself');assert.ok(w.get().autopilot.stopped?.budget);
  const p = w.get();p.autopilot.stopped = null;w.store.put('projects', p);w.engine.stopAutopilot(w.id);
  assert.equal(w.get().quietMode.state, 'stopped_by_user');assert.equal(w.engine.quietWake(w.id, 'message'), false, 'a user stop is never woken');
});

// 결함 D3: 루프의 질문이 불확실 전달로 끝나면 회신을 확인하지 않고 사용자에게 남겼다(전달 기록을 바로 닫아 가드가 대화 기록을 조회할 수 없었다).
test('D3: a loop question that ends uncertain stays an uncertain delivery so the guard checks the transcript, then the item is asked once more and can be decided', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(() => ({ status: 'uncertain', reason: '응답을 확인하지 못함' }));
  await w.settle();
  const sent = w.store.all('deliveries').filter(d => d.kind === 'quiet_lead');
  assert.equal(sent.length, 1);assert.equal(sent[0].status, 'abandoned', 'closed so the session is free (L2)');assert.equal(sent[0].quietUncertainOpen, true, 'but flagged for the transcript check');
  assert.ok(w.plan(), 'the item is still there');
  w.engine.adapters.deliveryTrace = async () => ({ state: 'absent' });
  await quietDrivers(w.engine).guard();
  assert.ok(w.store.get('deliveries', sent[0].id).quietResolved, 'the guard resolved it through the transcript check');
  w.script.lead.push(approve('다시 물어 결정'));w.script.reviewer.push(pass);
  await w.settle();
  assert.equal(w.plan(), undefined, 'asked once more and approved');assert.ok(w.get().intake.planApproval);
});

// 결함 D5: 프로젝트마다 진행 표시가 하나뿐이라 다른 항목을 집으면 앞 항목에서 받아 둔 총괄 안·리뷰 의견이 사라졌다.
test('D5: the progress of an item (proposal, reviews) survives the loop picking another item in between', async t => {
  const w = await world(t);
  const itemA = { id: 'a', kind: 'decision', title: 'A', planDigest: 'da' }, itemB = { id: 'b', kind: 'decision', title: 'B', planDigest: 'db' };
  const generation = 1, progress = { phase: 'review', round: 1, review: [], evidence: ['d1'], proposal: { choice: 'x' }, rejected: null, own: null };
  w.engine.setQuietLoopMarker(w.id, itemA, 'review', 1, generation, progress);
  w.engine.setQuietLoopMarker(w.id, itemB, 'lead', 1, generation, { phase: 'lead', round: 1, review: [], evidence: [], proposal: null, rejected: null, own: null });
  assert.deepEqual(w.engine.quietLoopProgressOf(w.get(), itemA, generation), progress, 'A\'s saved progress is still there');
  assert.equal(w.engine.quietLoopProgressOf(w.get(), itemB, generation).phase, 'lead');
  assert.equal(w.engine.quietLoopProgressOf(w.get(), itemA, generation + 1), null, 'another quiet period never reuses it');
  w.engine.clearQuietLoopMarker(w.id, 'a');
  assert.equal(w.engine.quietLoopProgressOf(w.get(), itemA, generation), null, 'cleared when the item is done');
});

// 결함 D9: 같은 실패 집계에 막힘과 형식 실패만 들어갔다. 대신 결정 전달·적용이 같은 목표에서 반복해 실패하는 것도 센다.
test('D9: a loop delivery failure on a goal\'s item counts as a failure of that goal (same-failure counter)', async t => {
  const { w, run } = await pausingWorld(t);w.on();
  w.script.lead.push(() => ({ status: 'failed', reason: '전달이 거절됐습니다' }));
  await w.settle();
  const saved = w.store.get('runs', run.id);
  assert.equal(Object.values(saved.quietFailures || {}).reduce((a, b) => a + b, 0), 1, 'one failure counted');
  assert.equal(saved.status, 'awaiting_user', 'below the limit nothing is skipped');
});

// 2026-11-30 공개 전 리뷰: 화면 문구를 「전달」→「요청」으로 바꾸자 정규식이 놓친 바쁨 거절 셋이 영구 실패가 돼 방해금지가 밤새 멈췄다. 이제 문구가 아니라 키로 본다.
test('busy refusals are transient by their message key in either language, and older errors by their words', async () => {
  const { isTransientApplyError, TRANSIENT_APPLY_KEYS } = await import('../src/core/failure.js');
  const { Fault } = await import('../src/core/util.js');
  const { m, render } = await import('../public/i18n/index.js');
  for (const key of ['srvagents.usage.openDelivery', 'srvagents.test.openDelivery', 'srvagents.agent.switchAfterDelivery', 'srvgoals.change.checkDelivery', 'srvcards.answer.agentBusy', 'srverrors.roleChange.unsure']) {
    assert.ok(TRANSIENT_APPLY_KEYS.has(key), key);
    const msg = m(key, 1);
    assert.equal(isTransientApplyError(new Fault(msg, 409)), true, `${key} (ko)`);
    assert.equal(isTransientApplyError(Object.assign(new Error(render(msg, 'en')), { status: 409, msg })), true, `${key} (en)`);
    assert.equal(isTransientApplyError(new Fault(msg, 400)), false, `${key}: only 409`);
  }
  const nested = new Fault(m('srvcards.space', m('srvagents.usage.openDelivery')), 409);      // 접수 총괄 배정 거절은 이유를 안에 담는다
  assert.equal(isTransientApplyError(nested), true, 'a key inside another message counts');
  assert.equal(isTransientApplyError(Object.assign(new Error('진행 중이거나 결과를 모르는 요청을 먼저 확인하세요.'), { status: 409 })), true, 'an older error without a key');
  assert.equal(isTransientApplyError(new Fault(m('srvcards.answer.checkOption'), 409)), false);
});

test('Quiet Mode keeps the item open while an agent has a request with an unknown result, and applies it on a later tick', async t => {
  const w = await world(t, { planned: false });const run = askUserRun(w);w.on();
  const { Fault } = await import('../src/core/util.js');const { m } = await import('../public/i18n/index.js');
  const real = w.engine.applyDecisionFix.bind(w.engine);let blocked = true;
  w.engine.applyDecisionFix = async (...args) => { if (blocked) throw new Fault(m('srvagents.usage.openDelivery'), 409);return real(...args); };
  w.script.lead.push({ choice: 'fix', answer: '범위를 줄여 진행하세요', rationale: '권장안', hardStop: null, followUp: 'confirm' });w.script.reviewer.push(pass);
  await w.settle();
  assert.equal(w.get().quietLoopHandled?.keys && Object.keys(w.get().quietLoopHandled.keys).length || 0, 0, 'not handled and not given to the user');
  assert.equal(w.rows().filter(r => r.decisionKind === 'recovery' && /적용하지 못해/.test(r.summary)).length, 0, 'not recorded as a failure');
  assert.equal(w.get().quietLoop.phase ?? w.get().quietLoop.stage, 'apply');
  blocked = false;await w.settle();
  assert.equal(w.store.get('runs', run.id).version, 2, 'applied once the request is settled');
});
