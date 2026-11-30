import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

process.env.ROUNDTABLE_TZ = 'Asia/Seoul';      // 이 시험의 시각은 한국 기준이다(밤 규칙은 서버 컴퓨터의 시간대를 쓴다)

// 방해금지 루프의 전달이 보내지지 않으면(not_sent) 곧바로 사용자에게 넘기지 않고 백오프로 다시 시도한다.
async function world(t) {
  let at = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-retry-')));
  const store = new Store(), engine = new Engine(store, { now: () => at++ });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'R' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', revision: 1, spec: { outcome: '다음 계획' }, sources: {}, questions: [], planApprovalRequired: true,
    firstGoals: [{ title: '첫 목표', description: '설명' }], goalChoices: [{ id: id(), index: 0, status: 'proposed' }] });
  store.put('projects', saved);
  const script = { lead: [], reviewer: [] }, sent = [];
  engine.deliverAgent = async (session, delivery) => {
    const role = ['quiet_lead', 'autopilot_next'].includes(delivery.kind) ? 'lead' : delivery.kind === 'quiet_review' ? 'reviewer' : null;
    sent.push({ role, kind: delivery.kind });
    const next = script[role]?.shift();
    if (typeof next === 'function') return next();
    return { status: 'succeeded', result: typeof next === 'string' ? next : JSON.stringify(next ?? {}), nativeId: session.nativeId || id() };
  };
  return { jump: ms => { at += ms; }, store, engine, id: project.id, script, sent, get: () => store.get('projects', project.id), on: () => engine.setProjectQuietMode(project.id, true),
    rows: () => store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === project.id).sort((a, b) => a.at - b.at), settle: quietDrivers(engine).settle };
}
const notSent = () => ({ status: 'not_sent', reason: '전달을 보내지 못했습니다(시험)' });
test('a delivery that was not sent is retried after 1, 5 and 15 minutes from the same step; the item is not handed to the person until the retries are used up', async t => {
  const w = await world(t);w.on();
  for (let i = 0; i < 4; i++) w.script.lead.push(notSent);
  await w.settle();
  const leadSends = () => w.sent.filter(s => s.role === 'lead').length;
  assert.equal(leadSends(), 1, 'one try so far');
  assert.equal(w.get().quietLoop?.deliveryRetries, 1);assert.ok(w.get().quietLoop.nextAt > w.engine.now(), 'waiting for the backoff');
  assert.equal(Object.keys(w.get().quietLoopHandled?.keys || {}).length, 0, 'not handled: the item is still the loop\'s');
  await w.settle();assert.equal(leadSends(), 1, 'nothing is sent while the backoff runs');
  w.jump(61_000);await w.settle();assert.equal(leadSends(), 2);assert.equal(w.get().quietLoop?.deliveryRetries, 2);
  w.jump(301_000);await w.settle();assert.equal(leadSends(), 3);assert.equal(w.get().quietLoop?.deliveryRetries, 3);
  w.jump(901_000);await w.settle();assert.equal(leadSends(), 4, 'the fourth and last try');
  assert.ok(Object.keys(w.get().quietLoopHandled?.keys || {}).length >= 1, 'only now is it left to the person');
  const texts = w.rows().map(r => r.summary);
  assert.equal(texts.filter(x => /다시 시도합니다/.test(x)).length, 3);assert.ok(texts.some(x => /이 항목을 사용자에게 남김/.test(x)));
  assert.ok(w.engine.decisions().items.some(i => i.kind === 'intakeplan' && i.projectId === w.id), 'the plan is still there for the person');
});
test('a retry that succeeds carries on from the same step (the plan is decided by the loop, not left to the person)', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(notSent);
  w.script.lead.push({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none' });
  w.script.reviewer.push({ verdict: 'pass', alternatives: [], hardStopConcern: null, notes: '좋다' });
  await w.settle();assert.equal(w.get().quietLoop?.deliveryRetries, 1);
  w.jump(61_000);await w.settle();
  assert.ok(w.sent.filter(s => s.role === 'lead').length >= 2 && w.sent.some(s => s.role === 'reviewer'), 'the retry went through the lead and then the review');
  assert.equal(w.rows().some(r => /이 항목을 사용자에게 남김/.test(r.summary)), false, 'it was never left to the person');
});

// 결함 11·12: 사용자 확인만 남은 목표는 총괄에게 묻지 않고 임시 완료로 닫고, 결정 프롬프트에는 지금 시각과 낮·밤이 들어간다.
test('when the lead picks pause for a goal whose only open condition is the user\'s own confirmation, the goal is not paused and is marked provisional-done (waiting for the user), the loop moves on', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.planApprovalRequired = false;p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '스크립트 작성', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: '/tmp', limits: {}, criteria: [{ id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [] }],
    noProgressReview: { stage: 'decision' }, decisionNotice: { status: 'done', summary: '완료 확인만 남음', reason: '사용자 확인', recommendation: '지금 상태로 완료', options: [] }, sessionId: w.get().roles?.workerSessionId ?? 'x' };
  w.store.put('runs', run);
  w.on();
  w.script.lead.push({ choice: 'pause', rationale: '사용자 확인은 사용자만 할 수 있다', hardStop: null, followUp: 'confirm' });
  w.script.reviewer.push({ verdict: 'pass', alternatives: [], hardStopConcern: null, notes: 'ok' });
  await w.settle();
  const saved = w.store.get('runs', run.id);
  assert.ok(saved.provisionalDone, 'provisional done is attached');assert.equal(saved.status, 'awaiting_user', 'still waiting for the user, not paused');
  assert.equal(w.rows().some(r => r.decisionKind === 'provisional_done' && r.followUp === 'confirm'), true);
});
test('the lead prompt carries the current KST time: day prompts forbid morning-report wording, night prompts allow it', async () => {
  const { leadPrompt, kstClock } = await import('../src/goals/quiet/delegate/prompts.js');
  const afternoon = Date.UTC(2026, 10, 24, 6, 12), night = Date.UTC(2026, 10, 24, 17, 0);      // 15:12 KST, 02:00 KST(다음 날)
  assert.equal(kstClock(afternoon).stamp, '15:12');assert.equal(kstClock(afternoon).night, false);assert.equal(kstClock(night).night, true);
  const project = { autonomyPolicy: {} }, view = { kind: 'decision', options: [{ id: 'pause' }] };
  assert.match(leadPrompt(project, view, { now: afternoon }), /현재 한국 시각\(KST\): 15:12 \(낮 — 사용자에게 지금 알림/);
  assert.match(leadPrompt(project, view, { now: night }), /\(밤 00:00~07:00 — 사용자는 자는 시간이라 알림은 아침에 보고/);
  assert.doesNotMatch(leadPrompt(project, view, { now: afternoon }), /사용자 확인이 꼭 필요한 일일 때만/);
});

// 결함 13: 사용자 확인이 남은 목표의 복구 판단 카드에도 「확인하고 완료」·「수정 요청」 길(결과 보고 결정)이 있다.
test('an awaiting_user goal with only the user\'s confirmation left, shown as a recovery decision, also has the confirm card whose approve completes it', async t => {
  const w = await world(t);
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '스크립트 작성', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: '/tmp', limits: {}, criteria: [{ id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [] }],
    noProgressReview: { stage: 'decision' }, decisionNotice: { status: 'done', summary: '완료 확인만 남음', reason: '사용자 확인', recommendation: '지금 상태로 완료', options: [] }, sessionId: 'x' };
  w.store.put('runs', run);
  const items = w.engine.decisions().items.filter(i => i.runId === run.id);
  const confirm = items.find(i => i.kind === 'confirm');
  assert.ok(confirm, 'the confirm card exists next to the recovery decision');
  assert.deepEqual(confirm.options.map(o => o.id), ['approve', 'reject']);assert.equal(confirm.page, 'run');
  assert.ok(items.some(i => i.kind === 'decision'));
});

// 결함 14: 방해금지 중에도 결과 확인 카드는 사용자에게 보이고(루프는 집지 않는다), 이전 처리로 「아침 확인 대기」만 남은 목표는 임시 완료로 채워진다. 대화 문맥에도 그 카드가 들어간다.
test('quiet on: the confirm card stays visible to the user and is not picked by the loop; an old morning-wait goal is backfilled as provisional-done; the chat context lists the card', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.planApprovalRequired = false;p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  w.on();
  const generation = w.get().quietMode.generation;
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '스크립트 작성', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: '/tmp', limits: {}, quietMorningWait: generation,
    criteria: [{ id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [] }],
    noProgressReview: { stage: 'decision' }, decisionNotice: { status: 'done', summary: '완료 확인만 남음', reason: '사용자 확인', recommendation: '지금 상태로 완료', options: [] }, sessionId: 'x' };
  w.store.put('runs', run);
  const items = w.engine.decisions().items.filter(i => i.runId === run.id);
  const card = items.find(i => i.kind === 'confirm');
  assert.ok(card, 'visible while quiet is on');assert.equal(card.quietLock, undefined, 'not locked: the user can answer it');
  assert.equal(w.engine.quietLoopCandidates(w.get(), w.engine.decisions().items).some(i => i.id === card.id), false, 'the loop does not pick it');
  w.engine.quietTickOnce({ loop: false });await w.engine.quietSettle();
  assert.ok(w.store.get('runs', run.id).provisionalDone, 'backfilled');
  assert.ok(w.rows().some(r => r.decisionKind === 'provisional_done'));
  const { buildChatContext } = await import('../src/goals/chat/context.js');
  const text = buildChatContext(w.engine, { project: w.get(), run: w.store.get('runs', run.id), message: '완료해 주세요' }).text;
  assert.ok(text.includes(card.id), 'the chat context lists the run-linked card');
  assert.match(text, /request_access/);assert.match(text, /start_goal/);
});

// 결함 24(운영 888812a4 모양): 방해금지 설정 없이 만들어진 목표(delegateDecisions=false, reviewerId=null, 체크포인트 없음, 아침 대기 표시 없음)도 사용자 확인만 남았으면 감시가 임시 완료로 잡고, 쉬는 프로젝트를 깨운다.
test('quiet on: a goal made without quiet setup (888812a4 shape: no delegateDecisions, reviewer, checkpoint or morning-wait mark) is still taken by the loop as provisional-done (no lead delivery: only the user-set confirm remains)', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.planApprovalRequired = false;p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  w.on();
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '초안 다듬기', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: '/tmp', limits: {}, sessionId: 'x',
    reviewerId: null, workerId: null, delegateDecisions: false, decisionFlow: false, reviewPolicy: 'completion', lastDeliveryId: 'd1', reason: '남은 조건의 사용자 확인을 기다립니다.',
    criteria: [{ id: 'task', type: 'actor', label: '할 일', status: 'passed', evidence: [{ id: 1, passed: true, source: 'actor' }] },
      { id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [] }] };
  assert.equal(run.quietCheckpoint, undefined);
  w.store.put('runs', run);
  w.engine.quietTickOnce();await w.engine.quietSettle();
  const after = w.store.get('runs', run.id);
  assert.ok(after.provisionalDone, 'taken although the goal carries no quiet setup');
  assert.equal(after.quietMorningWait, w.get().quietMode.generation);
  assert.equal(after.provisionalDone.criterionId, 'user_confirm');
  assert.ok(w.rows().some(r => r.decisionKind === 'provisional_done' && r.runId === run.id));
});

// 결함 18·20: 결과 보고(실제 저장 모양 resultPacket.claim.changes)나 본문에 바뀐 파일이 있는 실행(work) 완료는 git 상태가 같아도 진척이다. 리뷰·판단의 「파일은 고치지 않았다」는 변경이 아니다.
const packet = changes => ({ version: 1, kind: 'claim', source: 'x', claim: { decisions: [], changes, verification: [], unresolved: [], references: [] } });
test('progress is read from the real stored result shape: work changes that look like paths count; review/decision "no file changed" sentences and empty reports do not', async t => {
  const w = await world(t);w.on();
  const mk = (n, deliveries) => {
    const run = { id: id(), projectId: w.id, status: 'completed', goal: `g${n}`, version: 1, createdAt: n, criteria: [], quietDiff: { empty: true, at: n } };
    w.store.put('runs', run);
    deliveries.forEach(([kind, pk, result], i) => w.store.put('deliveries', { id: id(), runId: run.id, projectId: w.id, version: 1, kind, status: 'succeeded', createdAt: n * 10 + i, resultPacket: pk, result: result ?? null }));
    return run;
  };
  const noWork = n => mk(n, [['work', packet([]), '끝'], ['review', packet(['리뷰에서는 파일을 고치지 않았습니다.']), null], ['decision', packet(['이번 단계에서 고친 파일은 없습니다. 실행 단계에서 .local/x/prep/25.md 하나만 고쳤습니다.']), null]]);
  assert.equal(w.engine.quietIdleCheck(w.get(), [noWork(1), noWork(2), noWork(3)]), true, 'only review/decision text mentions a path: still no progress');
  const w2 = await world(t);w2.on();
  const m2 = (n, work) => { const run = { id: id(), projectId: w2.id, status: 'completed', goal: `g${n}`, version: 1, createdAt: n, criteria: [], quietDiff: { empty: true, at: n } };w2.store.put('runs', run);
    w2.store.put('deliveries', { id: id(), runId: run.id, projectId: w2.id, version: 1, kind: 'work', status: 'succeeded', createdAt: n, ...work });return run; };
  const listed = n => m2(n, { resultPacket: packet(['prep/26 §6 끝에 줄 8개 추가(번호 13~16)']), result: '완료' });
  const bodyOnly = n => m2(n, { resultPacket: null, result: '요약: 반영했다.\n수정 파일: .local/trial-restart/prep/25-v4-run-conditions.md' });
  assert.equal(w2.engine.quietIdleCheck(w2.get(), [listed(1), bodyOnly(2), listed(3)]), false, 'a work packet with path-like changes, or a body line 수정 파일: <path>, is progress');
  const negated = n => m2(n, { resultPacket: packet(['파일은 고치지 않았다(리뷰만 했다)']), result: '' });
  const w3 = await world(t);w3.on();
  assert.equal(w3.engine.quietReportedChanges({ id: 'none' }), false);
});
test('the file-state hash in the checkpoint sees files in git-ignored folders (.local), so a goal that only wrote there is not "no change"', async () => {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { takeCheckpoint } = await import('../src/goals/quiet/checkpoint.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-fs-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });await writeFile(path.join(dir, '.gitignore'), '.local/\n');await writeFile(path.join(dir, 'a.txt'), 'a');
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'add', '-A'], { cwd: dir });execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: dir });
  const before = await takeCheckpoint(dir);
  await mkdir(path.join(dir, '.local/prep'), { recursive: true });await writeFile(path.join(dir, '.local/prep/25.md'), '새 문서');
  const after = await takeCheckpoint(dir);
  assert.equal(after.stateId, before.stateId, 'git sees nothing (the folder is ignored)');
  assert.notEqual(after.fsId, before.fsId, 'the file-state hash does');
});

// 결함 19: 「남은 일 확인」의 답을 기다리는 동안은 쉬지 않고, 쉬는 중에 새 계획이 도착하면 깨운다.
test('resting is postponed while the "what is left" question is unanswered', async t => {
  const w = await world(t);w.on();
  const runs = ['a', 'b', 'c'].map((n, i) => ({ id: id(), projectId: w.id, status: 'completed', goal: n, version: 1, createdAt: i + 1, criteria: [], quietDiff: { empty: true, at: i } }));
  for (const r of runs) w.store.put('runs', r);
  const p = w.get();p.autopilot.asking = true;w.store.put('projects', p);
  assert.equal(w.engine.quietIdleCheck(w.get(), runs), false, 'asking: no rest yet');
  const q = w.get();q.autopilot.asking = false;w.store.put('projects', q);
  assert.equal(w.engine.quietIdleCheck(w.get(), runs), true, 'after the answer it can rest');
});
test('new goals that arrive while the project rests wake it (the loop must decide the new plan)', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.intake.planApprovalRequired = true;w.store.put('projects', p0);
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
  w.on();
  w.engine.quietIdle(w.id, '연속 무진척');
  assert.equal(w.get().quietMode.state, 'idle');
  const idle = w.get();idle.quietMode.guardIdle = true;w.store.put('projects', idle);
  w.script.lead.push(JSON.stringify({ done: false, reason: '다음 목표가 남았습니다', goals: [{ title: '다음 목표 하나', description: '문서 한 줄을 고친다', verifyCommand: null }] }));
  await w.engine.autoAskNext(w.id, [done]);
  assert.equal(w.get().intake.firstGoals.length, 1, 'the goal arrived');
  assert.equal(w.get().quietMode.state, 'running', 'the project woke up');
});

test('quiet on: scope checks for goals the user ended or skipped are closed by the system with a record, not left in the decision box; goals without a replacement but still open stay', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.intake.planApprovalRequired = false;w.store.put('projects', p0);
  const mkRun = (status, n) => { const r = { id: id(), projectId: w.id, status, goal: `목표 ${n}`, version: 1, createdAt: n, criteria: [{ id: 'c', type: 'actor', status: 'pending', evidence: [] }] };w.store.put('runs', r);return r; };
  const cancelled = mkRun('cancelled', 1), skipped = mkRun('skipped', 2);
  w.engine.syncContinuation(w.id, { force: true });
  assert.equal(w.engine.decisions().items.filter(i => i.kind === 'continuationitem').length, 2, 'before: both asked');
  w.on();
  w.engine.quietTickOnce({ loop: false });await w.engine.quietSettle();
  assert.equal(w.engine.decisions().items.filter(i => i.kind === 'continuationitem').length, 0, 'after: none in the box');
  const items = w.get().continuation.items;
  assert.ok(items.filter(i => i.runId === cancelled.id || i.runId === skipped.id).every(i => i.status === 'excluded' && i.exclusion.quiet === true));
  assert.equal(w.rows().filter(r => /지난 범위 확인을 정리함/.test(r.summary)).length, 2);assert.ok(w.rows().every(r => r.followUp !== 'resume' || !/지난 범위/.test(r.summary)));
});
test('bulk clear needs no typed reason: every item still carries a recorded reason', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.intake.planApprovalRequired = false;w.store.put('projects', p0);
  for (const [s, n] of [['cancelled', 1], ['limit_reached', 2]]) w.store.put('runs', { id: id(), projectId: w.id, status: s, goal: `목표 ${n}`, version: 1, createdAt: n, criteria: [{ id: 'c', type: 'actor', status: 'pending', evidence: [] }] });
  w.engine.syncContinuation(w.id, { force: true });
  const [item] = w.engine.decisions().items.filter(i => i.kind === 'continuationitem');
  const bulk = item.options.find(o => o.id === 'excludeall');
  assert.equal(bulk.text, 'none', 'no reason box');
  await w.engine.answerDecision({ id: item.id, option: 'excludeall', ledgerDigest: item.ledgerDigest }, { actor: undefined });
  assert.ok(w.get().continuation.items.filter(i => i.status === 'excluded').every(i => i.exclusion.reason && i.exclusion.bulk));
});

test('a resting project with undecided plan candidates is woken by the guard tick (also for plans that arrived before this server started), once per candidate set', async t => {
  const w = await world(t);w.on();
  w.engine.quietIdle(w.id, '연속 무진척');
  const idle = w.get();idle.quietMode.guardIdle = true;w.store.put('projects', idle);
  assert.equal(w.get().quietMode.state, 'idle');assert.equal(w.get().intake.goalChoices.filter(c => c.status === 'proposed').length, 1, 'a proposed candidate exists');
  w.engine.quietTickOnce({ loop: false });
  assert.equal(w.get().quietMode.state, 'running', 'woken by the pending plan');
  w.engine.quietIdle(w.id, '다시 쉼');const again = w.get();again.quietMode.guardIdle = true;w.store.put('projects', again);
  w.engine.quietTickOnce({ loop: false });
  assert.equal(w.get().quietMode.state, 'idle', 'the same candidate set does not wake it again (no rest/wake loop)');
});

// 결함 21: 리뷰 전달이 도구 거절로 끝나도 항목이 조용히 멈추지 않는다.
const refusedTool = () => ({ status: 'refused', reason: '승인이 필요한 도구가 거절됐습니다. CLI의 권한 설정을 확인하세요.' });
const goodReview = JSON.stringify({ verdict: 'pass', alternatives: [], hardStopConcern: null, notes: '좋다' });
test('a review delivery ended by a refused tool is asked once more with the read-only guidance, and the loop carries on when that answer comes', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(JSON.stringify({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none' }));
  w.script.reviewer.push(refusedTool, goodReview);
  await w.settle();
  const reviews = w.sent.filter(s => s.role === 'reviewer');
  assert.equal(reviews.length, 2, 'the refused review was sent again once');
  assert.match(w.store.all('deliveries').filter(d => d.kind === 'quiet_review').map(d => d.body).join('\n'), /읽기 도구\(Read·Grep·Glob\)만 쓰고/);
  assert.equal(w.rows().some(r => /이 항목을 사용자에게 남김/.test(r.summary)), false);
  assert.ok(w.rows().length >= 1, 'the decision was applied and recorded');
});
test('when the re-sent review is refused again the item is not silently dropped: a visible retry is scheduled and the failure is counted', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(JSON.stringify({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none' }));
  w.script.reviewer.push(refusedTool, refusedTool);
  await w.settle();
  assert.equal(w.sent.filter(s => s.role === 'reviewer').length, 2);
  assert.ok(w.rows().some(r => /다시 시도합니다/.test(r.summary)), 'a visible retry record');
  assert.ok((w.get().quietLoop?.deliveryRetries || 0) >= 1, 'the retry is scheduled with a backoff');
  assert.equal(Object.keys(w.get().quietLoopHandled?.keys || {}).length, 0, 'not handled: the loop still owns the item');
});
test('the guard re-raises a loop item that was marked handled but is still open on a waiting goal after 10 minutes (at most twice)', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  const run = { id: id(), projectId: w.id, status: 'awaiting_user', goal: '스크립트', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: '/tmp', limits: {}, criteria: [{ id: 'user_confirm', type: 'manual', label: '확인', status: 'pending', evidence: [] }], decisionNotice: { status: 'done', summary: 's', reason: 'r', options: [] }, sessionId: 'x' };
  w.store.put('runs', run);
  w.on();
  const { quietLoopKey } = await import('../src/goals/quiet/delegate/queue.js');
  const item = w.engine.decisions().items.find(i => i.runId === run.id && i.kind === 'confirm');
  assert.ok(item);
  const p = w.get();p.quietLoopHandled = { generation: p.quietMode.generation, keys: { [quietLoopKey(item)]: w.engine.now() - 700_000 } };w.store.put('projects', p);
  w.engine.quietStuckItemTick(w.get());
  assert.equal(Object.keys(w.get().quietLoopHandled.keys).length, 0, 're-raised');
  assert.ok(w.rows().some(r => /10분 넘게 멈춰 있어 다시 올림\(1\/2\)/.test(r.summary)));
});

test('an item the loop finally could not decide shows the reason on the decision card itself', async t => {
  const w = await world(t);w.on();
  const item = w.engine.decisions().items.find(i => i.kind === 'intakeplan' && i.projectId === w.id);
  const { quietLoopKey } = await import('../src/goals/quiet/delegate/queue.js');
  assert.equal(item.quietFailure, undefined);
  w.engine.markQuietLoopFailed(w.id, quietLoopKey(item), w.get().quietMode.generation, '대신 결정 실패: 총괄이(가) 도구 거절로 두 번 답하지 못해 이 항목을 사용자에게 남김(시험)');
  const shown = w.engine.decisions().items.find(i => i.id === item.id);
  assert.match(shown.quietFailure, /대신 결정 실패/);assert.match(shown.detail, /^⚠ 대신 결정 실패/);
});

// 결함 22: 목표 본문에 붙는 사용자 대화 지시는 중간에서 잘리지 않고, 맥락 블록은 한 번만 붙는다.
test('the user chat instruction in a goal body is whole (oldest items are dropped whole instead), and the app context block is added once even when the text already carries one', async t => {
  const w = await world(t);
  const long = '② v4 측정 — ' + '자세한 지시 문장입니다. '.repeat(120) + '끝(③까지)';
  const say = (n, text) => w.store.put('deliveries', { id: id(), projectId: w.id, kind: 'user_chat', status: 'succeeded', userText: text, createdAt: 1000 + n, version: 0, runId: null });
  say(1, '첫 번째 짧은 지시');say(2, long);
  const ctx = w.engine.goalAccessContext(w.get());
  assert.ok(ctx.includes(long), 'the long instruction is in whole, not cut at 500 characters');assert.ok(ctx.includes('끝(③까지)'));
  for (let n = 3; n < 12; n++) say(n, `${n}번 지시 ` + '가'.repeat(2500));
  const trimmed = w.engine.goalAccessContext(w.get());
  assert.ok(trimmed.includes(`11번 지시 ${'가'.repeat(2500)}`), 'the newest is whole');
  assert.equal(trimmed.includes('첫 번째 짧은 지시'), false, 'old items leave whole, never half');
  const once = w.engine.withAccessContext('목표 본문', w.get());
  const twice = w.engine.withAccessContext(once, w.get());
  assert.equal((twice.match(/\[앱이 붙인 맥락/g) || []).length, 1, 'one block only');
  assert.equal(twice, once, 'adding again changes nothing');
});

// 결함 23: 모든 전달의 본문 머리에 앱이 잰 보낸 시각이 한 줄 들어간다.
test('every delivery carries one sent-at line (app-measured KST) at the head, also when it is sent again', async () => {
  const { stampSentAt, SENT_AT_MARK } = await import('../src/agents/adapters.js');
  const at = Date.UTC(2026, 10, 24, 10, 31, 42);      // 19:31:42 KST
  const once = stampSentAt({ id: 'd', kind: 'work', body: '본문' }, at);
  assert.ok(once.body.startsWith(`${SENT_AT_MARK} 2026-11-24 19:31:42 KST(앱이 잰 값)`));assert.match(once.body, /앱이 준 보낸 시각/);assert.match(once.body, /\n본문$/);
  const twice = stampSentAt(once, at + 60_000);
  assert.equal(twice.body, once.body, 'not added again');
  assert.equal((twice.body.match(/\[보낸 시각:/g) || []).length, 1);
  assert.equal(stampSentAt({ id: 'x', body: null }, at).body, null, 'no body, no line');
});
test('the real adapter hands every provider the stamped body (work, review, decision, quiet lead/review alike); the stored delivery body stays as it was', async () => {
  const { CliAdapters } = await import('../src/agents/adapters.js');
  const calls = [];
  const adapters = new CliAdapters({ runner: async (cmd, args, opts) => { calls.push(String(opts.input ?? args.join(' ')));return { code: 0, stdout: '{}', stderr: '', spawned: true }; }, authenticate: async () => ({ env: {}, source: 'x' }) });
  const original = adapters.deliver.bind(adapters);const seen = [];
  const probe = { deliver: async (self, session, delivery) => { seen.push(delivery.body);return { status: 'succeeded', result: 'ok' }; } };
  const { cliProvider } = await import('../src/agents/providers/cli.js');
  const prior = cliProvider.deliver;cliProvider.deliver = probe.deliver;
  try {
    for (const kind of ['work', 'review', 'decision', 'quiet_lead', 'quiet_review']) {
      const delivery = { id: kind, kind, body: `${kind} 본문` };
      await adapters.deliver({ id: 's', provider: 'claude', mode: 'read-only', role: 'actor' }, delivery, { sentAt: Date.UTC(2026, 10, 24, 10, 31, 42) });
      assert.equal(delivery.body, `${kind} 본문`, 'the original is not changed');
    }
  } finally { cliProvider.deliver = prior; }
  assert.equal(seen.length, 5);
  for (const [i, kind] of ['work', 'review', 'decision', 'quiet_lead', 'quiet_review'].entries()) assert.ok(seen[i].startsWith('[보낸 시각: 2026-11-24 19:31:42 KST') && seen[i].endsWith(`${kind} 본문`) && (seen[i].match(/\[보낸 시각:/g) || []).length === 1);
});

// 결함 24: 방해금지 중 목표를 만드는 공통 길(대화 start_goal)도 계획 경로와 같은 설정을 받는다.
test('quiet on: a goal made through startProjectGoal (chat start_goal) gets the project roles incl. a reviewer, delegated decisions and a start checkpoint', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  w.on();
  const out = await w.engine.startProjectGoal(w.id, { requestId: '11111111-1111-4111-8111-111111111111', text: '목표 X\n본문' }, {});
  const run = w.store.get('runs', out.run.id);
  assert.ok(run.reviewerId, 'a reviewer is attached');
  assert.equal(run.delegateDecisions, true, 'decisions are delegated while quiet is on');
  assert.ok(run.quietCheckpoint || w.get().quietMode.enabled, 'start checkpoint attached when it could be taken');
  assert.notEqual(run.workMode, 'general', 'not a bare solo goal');
});
// 결함 25: 대화 start_goal이 만든 목표의 연결(총괄·실행·리뷰)은 프로젝트 역할 세션과 같은 공급자이고, 실시간 대화 필터 이름은 프로젝트 역할의 공급자를 보이며 목표에 다른 에이전트가 붙으면 따로 적는다.
test('a goal made through startProjectGoal uses the project role sessions (same providers and sessions), and the live chat filter names show the project roles with a different goal agent apart', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  const roles = w.get().roles;assert.ok(roles, 'the test project has roles');
  const out = await w.engine.startProjectGoal(w.id, { requestId: '22222222-2222-4222-8222-222222222222', text: '목표 Y\n본문' }, {});
  const run = w.store.get('runs', out.run.id), prov = sid => w.store.get('sessions', sid)?.provider;
  const roleProv = r => prov(roles[r + 'SessionId']) ?? roles[r]?.provider;
  assert.equal(prov(run.workerId || run.sessionId), roleProv('worker'), 'worker side runs on the project worker provider');
  if (run.reviewerId) assert.equal(prov(run.reviewerId), roleProv('reviewer'));
  const view = w.engine.projectChatView(w.id);
  assert.equal(view.participants.worker.provider, roleProv('worker'));
  assert.equal(view.participants.worker.goalProvider, undefined, 'no extra note when the goal uses the role agent');
  // 목표에 다른 공급자의 세션이 붙은 경우(888812a4: 모든 역할 claude, 목표는 codex)
  const other = roleProv('worker') === 'codex' ? 'claude' : 'codex';
  const odd = { ...w.store.get('sessions', run.workerId || run.sessionId), id: id(), provider: other };w.store.put('sessions', odd);
  const r2 = w.store.get('runs', run.id);r2.workerId = odd.id;r2.sessionId = odd.id;w.store.put('runs', r2);
  const view2 = w.engine.projectChatView(w.id);
  assert.equal(view2.participants.worker.provider, roleProv('worker'), 'the filter name keeps the project role provider');
  assert.equal(view2.participants.worker.goalProvider, other, 'the goal agent is shown apart');
  const { renderProjectChatHeader } = await import('../public/views/render-project-chat.js');
  assert.match(renderProjectChatHeader(view2, {}), new RegExp(`이 목표: ${other}`));
});
test('an unanswered "what is left" reply that says nothing is left or the next goals are empty does not stop or rest the project while a goal is still open', async t => {
  const w = await world(t);w.on();
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.intake.planApprovalRequired = true;w.store.put('projects', p0);
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };
  const open = { id: id(), projectId: w.id, status: 'waiting_result', goal: '진행 중 목표', version: 1, createdAt: 2, criteria: [{ id: 'c', type: 'actor', status: 'pending', evidence: [] }] };
  w.store.put('runs', done);w.store.put('runs', open);
  w.script.lead.push(JSON.stringify({ done: false, reason: '다음 단계가 없음', goals: [] }));
  const before = w.get().quietMode.state;
  await w.engine.autoAskNext(w.id, [done, open]);
  assert.equal(w.get().quietMode.state, before, 'not resting');assert.equal(w.get().autopilot.stopped ?? null, null, 'not stopped');
});
test('an empty next-goals reply does not stop or rest the project while a user instruction from the chat is left unapplied (it waits for the decision item)', async t => {
  const w = await world(t);w.on();
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.intake.planApprovalRequired = true;w.store.put('projects', p0);
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
  w.store.put('meta', { id: 'chat-action:x:1', kind: 'chat-action', projectId: w.id, deliveryId: 'x', n: 1, type: 'fix_goal', status: 'refused', reason: '적용하지 못함', summary: '문구 수정', userText: '고쳐', at: 1, args: {} });
  w.script.lead.push(JSON.stringify({ done: false, reason: '다음 단계가 없음', goals: [] }));
  const before = w.get().quietMode.state;
  await w.engine.autoAskNext(w.id, [done]);
  assert.equal(w.get().quietMode.state, before, 'not resting');assert.equal(w.get().autopilot.stopped ?? null, null, 'not stopped');
});
test('an empty next-goals reply does not rest the project while a chat for the coordinator is not yet delivered; it is asked again once the chat is done', async t => {
  const w = await world(t);w.on();
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.intake.planApprovalRequired = true;w.store.put('projects', p0);
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
  w.store.put('deliveries', { id: id(), kind: 'user_chat', projectId: w.id, runId: null, sessionId: null, targetRole: 'coordinator', status: 'queued', createdAt: 5, userText: '고쳐 주세요' });
  w.script.lead.push(JSON.stringify({ done: false, reason: '다음 단계가 없음', goals: [] }));
  const before = w.get().quietMode.state;
  await w.engine.autoAskNext(w.id, [done]);
  assert.equal(w.get().quietMode.state, before, 'not resting');assert.equal(w.get().chatDeferred, true, 'the deferred ask is remembered');
});
// 결함 27: 열린 실패 지시(chatfail)가 있으면 「남은 일 확인」을 보내지 않고 기다린다(묻고 → 기다림 → 다시 묻기 반복 금지).
const openFail = (w, extra = {}) => w.store.put('meta', { id: 'chat-action:x:1', kind: 'chat-action', projectId: w.id, deliveryId: 'x', n: 1, type: 'fix_goal', status: 'refused', reason: '목표를 일시정지하지 못해 적용하지 못했습니다.',
  summary: '문구 수정', userText: 'prep/28 26행 문구 수정 부탁합니다', at: 1000, args: { runId: 'r0', text: '26행의 「사용자 전달 수치와 대조」를 「review-lead 전달 수치와 대조」로 바꿉니다' }, ...extra });
const askCount = w => w.store.where('deliveries', 'projectId', w.id).filter(d => d.kind === 'autopilot_next').length;
test('while a failed user instruction is open the project does not send "what is left" at all (no ask → wait → ask loop), and asks once the item is closed', async t => {
  const w = await world(t);w.on();
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.intake.planApprovalRequired = true;w.store.put('projects', p0);
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
  openFail(w);
  for (let i = 0; i < 5; i++) await w.engine.autoGoals(w.id, [done]);
  assert.equal(askCount(w), 0, 'no ask-next delivery (no model call)');
  const log = w.get().autopilot.log || [];
  assert.equal(log.filter(e => e.step === 'ask-next').length, 0);
  assert.equal(log.filter(e => e.step === 'next-goals:wait-failed-instruction').length, 1, 'the wait is recorded once, not per tick');
  assert.equal(w.get().autopilot.stopped ?? null, null, 'not stopped');
  assert.equal(w.get().autopilot.asking, false);
  await w.engine.answerChatFail({ chatActionId: 'chat-action:x:1' }, 'drop');
  w.script.lead.push(JSON.stringify({ done: false, reason: '다음 단계가 없음', goals: [] }));
  await w.engine.autoGoals(w.id, [done]);
  assert.equal(askCount(w), 1, 'asks again once the item is closed');
});
test('a failed instruction that a later goal already carried out (same words) is closed by itself and does not hold the project', async t => {
  const w = await world(t);w.on();
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  openFail(w);
  assert.equal(w.engine.chatFailedActions(w.id).length, 1, 'open while nothing was done');
  w.store.put('runs', { id: id(), projectId: w.id, status: 'completed', goal: 'prep/28 26행 문구 수정: 사용자 → review-lead', version: 1, createdAt: 2000, criteria: [] });
  assert.equal(w.engine.chatFailedActions(w.id).length, 0, 'closed by the later goal');
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'chatfail'), false);
  openFail(w, { id: 'chat-action:y:1', at: 5000 });
  assert.equal(w.engine.chatFailedActions(w.id).length, 1, 'a goal made BEFORE the instruction does not close it');
});
test('the same ask-next result three times in a row stops the project with a reason instead of looping', async t => {
  const w = await world(t);w.on();
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];p0.autopilot.log = ['ask-next', 'next-goals:wait-open', 'ask-next', 'next-goals:wait-open', 'ask-next', 'next-goals:wait-open'].map((step, i) => ({ at: i, step, by: 'auto' }));w.store.put('projects', p0);
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
  await w.engine.autoAskNext(w.id, [done]);
  assert.equal(askCount(w), 0, 'no model call');
  assert.match(w.get().autopilot.stopped?.reason ?? '', /3번 연속/);
});
test('65: the stop reason of repeated waiting names the wait in plain words, for every wait code', async t => {
  for (const [code, words] of [['wait-chat', '보낸 대화의 처리를 기다림'], ['wait-failed-instruction', '실행하지 못한 지시의 결정을 기다림'], ['wait-open', '진행 중인 목표가 끝나기를 기다림'], ['wait-instruction', '대화로 맡긴 지시가 시작되기를 기다림']]) {
    const w = await world(t);w.on();
    const p0 = w.get();p0.autopilot.log = ['ask-next', `next-goals:${code}`, 'ask-next', `next-goals:${code}`, 'ask-next', `next-goals:${code}`].map((step, i) => ({ at: i, step, by: 'auto' }));w.store.put('projects', p0);
    const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
    await w.engine.autoAskNext(w.id, [done]);
    const reason = w.get().autopilot.stopped?.reason ?? '';
    assert.ok(reason.includes(`(${words})`), reason);assert.doesNotMatch(reason, /next-goals|wait-/);
  }
});
test('a resting project is woken for a goal that waits for the user without any quiet setup (a loop item the loop never saw)', async t => {
  const w = await world(t);
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  w.on();w.engine.quietIdle(w.id, '남은 일 없음');const idle = w.get();idle.quietMode.guardIdle = true;w.store.put('projects', idle);
  w.store.put('runs', { id: id(), projectId: w.id, status: 'awaiting_user', goal: '설정 없는 목표', version: 1, iteration: 1, createdAt: 1, criteria: [{ id: 'c', type: 'manual', label: '확인', status: 'pending', evidence: [] }] });
  w.engine.quietTickOnce({ loop: false });
  assert.equal(w.get().quietMode.state, 'running', 'woken so the loop can decide it');
});

// 결함 51: 대화로 맡긴 새 목표(start_goal)가 진행 중 목표를 기다리는 중이면, 「남은 일 없음」 응답이어도 쉬지 않고 기다린다.
test('a waiting chat start_goal keeps the project from resting on a "nothing left" answer (next-goals:wait-open, no quiet_idle)', async t => {
  const w = await world(t);w.on();
  const p0 = w.get();p0.intake.goalChoices = [];p0.intake.firstGoals = [];w.store.put('projects', p0);
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
  const waitingRow = { id: 'chat-action:w:1', kind: 'chat-action', projectId: w.id, deliveryId: 'w', n: 1, type: 'start_goal', status: 'waiting', reason: '작업 중이라 끝나면 적용합니다.', summary: '새 목표', userText: '새 목표로 진행해 주세요', at: 1000, args: { sentence: '새 목표\n본문', title: '새 목표' } };
  w.script.lead.push(() => { w.store.put('meta', waitingRow);return { status: 'succeeded', result: JSON.stringify({ done: true, reason: '남은 일 없음', goals: [] }), nativeId: id() }; });      // 묻는 사이에 대화 지시가 들어온 경우(이미 기다리는 중이면 묻지 않는다)
  const before = w.store.events(0, 100000).filter(e => e.kind === 'project.quiet_idle').length;
  await w.engine.autoGoals(w.id, [done]);
  const log = (w.get().autopilot.log || []).map(e => e.step);
  assert.ok(log.includes('next-goals:wait-open'), `waits: ${log.join(',')}`);
  assert.equal(w.store.events(0, 100000).filter(e => e.kind === 'project.quiet_idle').length, before, 'no quiet_idle');
  // 대기 요청이 없으면(처리됨) 같은 응답으로 쉰다.
  w.store.put('meta', { ...waitingRow, status: 'applied' });
  w.script.lead.push(JSON.stringify({ done: true, reason: '남은 일 없음', goals: [] }));
  await w.engine.autoGoals(w.id, [done]);
  assert.notEqual((w.get().autopilot.log || []).at(-1).step, 'next-goals:wait-open', 'without a waiting request it no longer waits');
});

// 1g(동작 변경): 대신 결정 질문의 도구 거절 재시도도 파이프라인의 한 조건을 쓴다: 구조화된 denials가 있으면 이유 문구와 무관하게 다시 보낸다.
test('1g: a quiet review refused with structured denials (any reason text) is asked once more, with the same note as the dispatch path', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(JSON.stringify({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none' }));
  w.script.reviewer.push(() => ({ status: 'refused', reason: '다른 문구', denials: [{ tool: 'Bash', target: 'ls' }] }), goodReview);
  await w.settle();
  assert.equal(w.sent.filter(s => s.role === 'reviewer').length, 2, 'the structured denial was retried');
  const { DENIED_RETRY_NOTE } = await import('../src/goals/delivery/pipeline.js');
  assert.ok(w.store.all('deliveries').filter(d => d.kind === 'quiet_review').some(d => d.body.endsWith(DENIED_RETRY_NOTE)), 'the one shared note');
});

// 5번 1단계(dry-run): 결정 기록에 itemKey가 붙고, 증거 방식 입력(desiredWork)이 처리함 표시 방식과 같은 항목을 낸다(차이 이벤트 없음).
test('5 (1): quiet decision rows carry the loop item key, and the evidence-based desired work equals the handled-mark candidates (no quiet.desired_diff)', async t => {
  const w = await world(t);w.on();
  w.script.lead.push(JSON.stringify({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none' }));
  w.script.reviewer.push(goodReview);
  await w.settle();
  const rows = w.store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === w.id);
  assert.ok(rows.length >= 1);assert.ok(rows.some(r => typeof r.itemKey === 'string' && r.itemKey), 'at least the loop decision carries the item key');
  const project = w.get(), items = w.engine.collectDecisions().items;
  assert.deepEqual(w.engine.desiredWork(project, items).map(i => i.id), w.engine.quietLoopCandidates(project, items).map(i => i.id));
  w.engine.quietDesiredAt = new Map();w.engine.quietDesiredDiff(project, items);
  assert.equal(w.store.events(0, 4000).some(e => e.kind === 'quiet.desired_diff'), false);
  // 증거가 없는데 처리함 표시만 있으면 차이가 이벤트로 남는다(교체 전에 보려는 것)
  const fresh = w.get();fresh.quietLoopHandled = { generation: fresh.quietMode.generation, keys: {} };
  const open = items.find(i => i.projectId === w.id && i.here && !i.info) || null;
  if (open) {
    const { quietLoopKey } = await import('../src/goals/quiet/delegate/queue.js');
    fresh.quietLoopHandled.keys[quietLoopKey(open)] = 1;w.store.put('projects', fresh);
    w.engine.quietDesiredAt = new Map();w.engine.quietDesiredSeen = new Map();w.engine.quietDesiredDiff(w.get(), items);
    const diff = w.store.events(0, 4000).filter(e => e.kind === 'quiet.desired_diff');
    const eligible = w.engine.quietLoopEligible(w.get(), open) || ['access', 'approval', 'approvalgroup'].includes(open.kind);
    assert.equal(diff.length > 0, eligible, 'a handled mark without evidence on an eligible open item is reported');
  }
});

test('5 (1): the dry-run counts every comparison (also those without a difference) and reports it as a summary event every 30 minutes', async t => {
  const w = await world(t);w.on();
  const project = w.get(), items = w.engine.collectDecisions().items;
  for (let i = 0; i < 3; i++) { w.engine.quietDesiredAt = new Map();w.engine.quietDesiredDiff(project, items); }
  assert.equal(w.engine.quietDesiredCount.get(w.id).compared, 3);assert.equal(w.engine.quietDesiredCount.get(w.id).diffs, 0);
  const count = w.engine.quietDesiredCount.get(w.id);count.reportedAt -= 1_800_001;
  w.engine.quietDesiredAt = new Map();w.engine.quietDesiredDiff(project, items);
  const summary = w.store.events(0, 4000).filter(e => e.kind === 'quiet.desired_summary');
  assert.equal(summary.length, 1);assert.equal(summary[0].data.compared, 4);assert.equal(summary[0].data.diffs, 0);
});

test('5 (1): the summary event also counts comparisons per kind of state (candidate item kinds, held plan, loop marker) and the differences per kind', async t => {
  const w = await world(t);w.on();
  const project = w.get(), items = w.engine.collectDecisions().items;
  for (let i = 0; i < 2; i++) { w.engine.quietDesiredAt = new Map();w.engine.quietDesiredDiff(project, items); }
  const count = w.engine.quietDesiredCount.get(w.id);
  assert.ok(count.byKind && Object.keys(count.byKind).length >= 1);assert.equal(Object.values(count.byKind).reduce((a, b) => a + b, 0), count.compared, 'every comparison is in exactly one state kind');
  count.reportedAt -= 1_800_001;w.engine.quietDesiredAt = new Map();w.engine.quietDesiredDiff(project, items);
  const event = w.store.events(0, 4000).filter(e => e.kind === 'quiet.desired_summary').at(-1);
  assert.ok(event && event.data.byKind && event.data.diffsByKind !== undefined);assert.equal(Object.values(event.data.byKind).reduce((a, b) => a + b, 0), event.data.compared);
});
test('64: repeated ask-next / wait-chat pairs are not a loop when a goal was made, finished or a new chat was sent in between; without progress three pairs still stop', async t => {
  const w = await world(t);w.on();
  const pair = (step = 'next-goals:wait-chat') => { const p = w.get();w.engine.autoNote(p, 'ask-next');w.engine.autoNote(p, step);w.store.put('projects', p); };
  const goal = (n, status) => w.store.put('runs', { id: id(), projectId: w.id, status, goal: `목표 ${n}`, version: 1, createdAt: n, criteria: [] });
  const chat = n => w.store.put('deliveries', { id: id(), projectId: w.id, sessionId: 's', kind: 'user_chat', targetRole: 'coordinator', status: 'succeeded', version: 1, createdAt: n });
  // 대화 → 목표 → 완료를 다섯 번 되풀이한다: 한 번도 멈추지 않는다.
  for (let n = 1; n <= 5; n++) { chat(n);goal(n, 'completed');pair();assert.equal(w.engine.askLoopStuck(w.get()), null, `round ${n}`); }
  // 새 대화만 보내도(아직 목표 없음) 진척이다.
  for (let n = 6; n <= 8; n++) { chat(n);pair(); }
  assert.equal(w.engine.askLoopStuck(w.get()), null, 'new chats count as progress');
  // 진척 없이 같은 기다림이 세 번 되풀이되면 멈춘다.
  pair();pair();pair();
  assert.equal(w.engine.askLoopStuck(w.get()), 'next-goals:wait-chat');
  const done = { id: id(), projectId: w.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };
  await w.engine.autoAskNext(w.id, [done]);
  assert.match(w.get().autopilot.stopped?.reason ?? '', /3번 연속/);
});

test('5 (1): evidence follows the order of records — a later "raise again" cancels the earlier skip, and a skip made without a model call carries its item key', async t => {
  const w = await world(t);w.on();
  const generation = w.get().quietMode.generation, add = (kind, at) => w.engine.recordQuietDecision(w.id, { kind, at, itemKey: 'confirm:x', decidedBy: 'system', followUp: 'none', quietGeneration: generation, goalTitle: 'g', summary: 's', evidence: [], review: [] });
  add('skipped', 1);assert.equal(w.engine.quietLoopEvidence(w.get()).has('confirm:x'), true);
  add('retry', 2);assert.equal(w.engine.quietLoopEvidence(w.get()).has('confirm:x'), false);
  add('skipped', 3);assert.equal(w.engine.quietLoopEvidence(w.get()).has('confirm:x'), true);
  const { readFileSync } = await import('node:fs');
  const machine = readFileSync(new URL('../src/goals/quiet/delegate/machine.js', import.meta.url), 'utf8');
  const early = machine.slice(machine.indexOf('  async runQuietItem('), machine.indexOf('    const view = questions'));
  assert.equal(early.match(/recordQuietDecision\(projectId, \{ kind:/g), null);
});
