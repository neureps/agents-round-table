import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';
import { createManualController } from '../public/controllers/manual.js';
import { manualRequest, renderManualBody, recommendsFix } from '../public/views/render-manual.js';

// 2026-11-29 운영: 남은 조건이 「사용자가 결과를 확인하고 완료로 정한다」뿐인 목표에서 총괄이 고를 수 있는 것이 승인·수정뿐이라 매번 작은 수정을 보냈고
// 작업 → 리뷰 → 결정이 끝없이 돌았다. 그동안 결과 확인 창의 버튼은 설명 없이 꺼져 있었다.
async function world(t, extra = {}) {
  let at = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-confirm-loop-')));
  const store = new Store(), engine = new Engine(store, { now: () => at++ });
  t.after(async () => { await engine.shutdown();store.close(); });
  const project = engine.createProject({ name: 'Shelf' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const script = { lead: [], reviewer: [] }, sent = [];
  engine.deliverAgent = async (session, delivery) => {
    const role = delivery.kind === 'quiet_lead' ? 'lead' : delivery.kind === 'quiet_review' ? 'reviewer' : null;
    sent.push({ role, kind: delivery.kind, body: delivery.body });
    return { status: 'succeeded', result: JSON.stringify(script[role]?.shift() ?? {}), nativeId: session.nativeId || id() };
  };
  const run = { id: id(), projectId: project.id, status: 'awaiting_user', goal: '책 목록 페이지', version: 1, iteration: 3, startedAt: 10, createdAt: 1, cwd: folder, limits: { iterations: 10, noProgress: 2, messages: 30, durationMs: 3600000 },
    sessionId: seats.worker.id, workerId: seats.worker.id, reviewerId: seats.reviewer.id, coordinatorId: seats.lead.id, lastDeliveryId: 'work', decisionFlow: true,
    criteria: [{ id: 'task', type: 'actor', label: '작업', status: 'passed', evidence: [] }, { id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [], origin: { kind: 'system_default_result_confirmation', version: 1 } }], ...extra };
  store.put('runs', run);
  store.put('deliveries', { id: 'work', runId: run.id, projectId: project.id, sessionId: seats.worker.id, kind: 'work', status: 'succeeded', version: 1, result: '결과', evaluated: true, createdAt: 5 });
  engine.setProjectQuietMode(project.id, true);
  const item = () => ({ id: `confirm:${run.id}:v1:i3:user_confirm`, kind: 'confirm', projectId: project.id, runId: run.id, criterionId: 'user_confirm', title: '책 목록 페이지', here: true, resultId: 'work',
    options: [{ id: 'approve', label: '승인하고 완료', text: 'optional' }, { id: 'reject', label: '수정 요청', text: 'required' }] });
  engine.collectDecisions = () => ({ items: ['completed'].includes(store.get('runs', run.id).status) ? [] : [item()] });
  engine.collectDecisionsShared = engine.collectDecisions;
  const answered = [];
  engine.answerDecision = async input => { answered.push(input); };
  return { store, engine, id: project.id, script, sent, answered, run: () => store.get('runs', run.id), settle: quietDrivers(engine).settle, rows: () => store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === project.id) };
}
const lead = choice => ({ choice, answer: choice === 'reject' ? '확인 기록에 한 줄 더하세요' : undefined, rationale: '근거', hardStop: null, followUp: 'none' });
const pass = { verdict: 'pass', alternatives: [], hardStopConcern: null, notes: 'ok' };

test('the Coordinator can leave a user-only confirmation to the user: no work, no more judging, the goal waits', async t => {
  const w = await world(t);
  w.script.lead.push(lead('wait'));
  await w.settle();
  assert.match(w.sent[0].body, /"id":\s*"wait"/);assert.match(w.sent[0].body, /사용자만 확인할 수 있으면 wait/);
  assert.equal(w.answered.length, 0, 'no approval and no revision');assert.deepEqual(w.sent.map(s => s.kind), ['quiet_lead'], 'no review of doing nothing');
  assert.equal(w.run().status, 'awaiting_user');assert.ok(w.run().provisionalDone);assert.equal(w.run().quietMorningWait, 1);
  assert.ok(w.rows().some(r => r.decisionKind === 'provisional_done' && r.followUp === 'confirm'));
  await w.settle();assert.equal(w.sent.length, 1);
});

test('after two revisions on a goal whose checks already pass, the app stops sending more and leaves it to the user without asking the model', async t => {
  const w = await world(t);
  for (let round = 1; round <= 2; round++) {
    w.script.lead.push(lead('reject'));w.script.reviewer.push(pass);await w.settle();
    assert.equal(w.answered.length, round);assert.equal(w.run().quietPassedRevisions, round);
    const p = w.store.get('projects', w.id);delete p.quietLoopHandled;w.store.put('projects', p);      // 다음 회차의 확인 항목
  }
  const before = w.sent.length;
  await w.settle();
  assert.equal(w.sent.length, before, 'no model call');assert.equal(w.answered.length, 2);
  assert.ok(w.run().provisionalDone);assert.ok(w.rows().some(r => r.decisionKind === 'provisional_done' && /두 번/.test(r.rationale)));
});

test('a goal with a failed check is still fixed by the Coordinator: no wait option and no count', async t => {
  const w = await world(t);
  const r = w.run();r.criteria[0].status = 'failed';w.store.put('runs', r);
  w.script.lead.push(lead('reject'));w.script.reviewer.push(pass);await w.settle();
  assert.doesNotMatch(w.sent[0].body, /"id":\s*"wait"/);assert.equal(w.answered.length, 1);assert.equal(w.run().quietPassedRevisions, undefined);
});

test("the user's own decision starts the count and the waiting mark afresh", async t => {
  const w = await world(t, { quietPassedRevisions: 2, quietMorningWait: 1, provisionalDone: { at: 1 } });
  w.engine.manual(w.run().id, 'user_confirm', false, '삭제 기능을 더하세요', 'work');
  assert.deepEqual([w.run().quietPassedRevisions, w.run().quietMorningWait, w.run().provisionalDone], [undefined, undefined, undefined]);
});

test('the confirmation window says why its buttons are off while work or a judgment is running', async () => {
  for (const [patch, words] of [[{ status: 'waiting_result' }, /작업이나 검토가 돌고 있어/], [{ status: 'awaiting_user', quietDeciding: true }, /총괄 판단이 진행 중/], [{ status: 'awaiting_user', version: 2 }, /확인 대상이 바뀌었습니다/]]) {
    let note = null;
    const run = { id: 'r', version: 1, lastDeliveryId: 'd', status: 'awaiting_user', criteria: [{ id: 'c', type: 'manual' }] };
    const dialog = { open: false, showModal() { this.open = true; }, close() {}, addEventListener() {}, removeEventListener() {} };
    const body = { textContent: '', innerHTML: '', prepend(node) { note = node; } };
    const ui = { state: { runs: [run] }, selectedRun: 'r', currentView: 'goals' };
    const controller = createManualController({ document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], createElement: () => ({ dataset: {} }) }, ui,
      $: s => (s === '#manual-dialog' ? dialog : s === '#manual-body' ? body : s === '#manual-body [data-manual-stale]' ? note : null),
      api: async url => (url.startsWith('/deliveries') ? { delivery: { id: 'd', runId: 'r', version: 1, status: 'succeeded', result: 'x' } } : url.startsWith('/relay') ? { required: false } : { report: null }),
      toast() {}, refresh: async () => {}, identity: () => 'a', manualRequest, manualSuggestion: () => '', renderManualBody });
    await controller.openManual('c');
    Object.assign(run, patch);controller.validateManual();
    assert.match(note.textContent, words);
  }
});

test('advice to approve is not marked as advice to ask for changes', () => {
  const judged = recommendation => ({ version: 1, iteration: 1, reviewedIteration: 0, lastDeliveryId: 'd', decisionRequested: '1:1:0:d', decisionNotice: { status: 'ready', recommendation } });
  for (const text of ['추가 자동 작업과 검토는 멈추고, 실제 기록을 넣기 전에 계속 쓸 브라우저에서 직접 확인하세요. 문제가 없으면 완료로 정하고, 책 삭제·수정은 다음 작업으로 추가하기를 권합니다. 지금은 잘못 넣은 책을 화면에서 고치거나 지울 수 없기 때문입니다.',
    '5단계로 확인하고, 문제가 있으면 수정을 요청하세요. 문제가 없으면 완료로 정하세요.', '지금 상태로 완료로 정하세요.']) assert.equal(recommendsFix(judged(text)), false, text);
  for (const text of ['수정을 요청하세요.', '승인하지 말고 먼저 고치세요.', '보완 지시를 보낸 뒤 완료로 정하세요.', 'Request fixes and new tests']) assert.equal(recommendsFix(judged(text)), true, text);
});

test('what was refused is told in words: a folder read is not shown as a command', () => {
  const html = renderManualBody({ run: { id: 'r', version: 1, criteria: [{ id: 'c', type: 'manual', label: 'l', status: 'pending' }], accessNarrowed: { commands: ['/Applications', 'npm run build', 'registry.npmjs.org'], items: [{ tool: 'Glob', original: '/Applications' }, { tool: 'Bash', original: 'npm run build' }, { tool: 'WebFetch', original: 'registry.npmjs.org' }] } }, criterion: { id: 'c', type: 'manual', label: 'l' } });
  assert.match(html, /\/Applications 폴더·파일 읽기/);assert.match(html, /명령 npm run build 실행/);assert.match(html, /인터넷 접속\(registry\.npmjs\.org\)/);assert.doesNotMatch(html, /거절된 명령/);
  const old = renderManualBody({ run: { id: 'r', version: 1, criteria: [], accessNarrowed: { commands: ['/Applications'] } }, criterion: { id: 'c', type: 'manual', label: 'l' } });
  assert.match(old, /\/Applications 폴더·파일 읽기/);
});
