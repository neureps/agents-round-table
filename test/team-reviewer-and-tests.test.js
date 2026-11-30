import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { quietReady } from './helpers/quiet-v2.js';
import { quietMissing } from '../src/goals/quiet-v2.js';
import { safeRunnerCommand } from '../src/goals/spec-goal.js';
import { testCommandCandidates } from '../src/goals/test-mentions.js';
import { goalsPrompt } from '../src/goals/intake/parse.js';
import { renderRolesForm, rolesPayload } from '../public/views/render-roles.js';
import { renderSetupRoles } from '../public/views/render-setup-roles.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';

// 2026-11-29 새 프로젝트를 사용자처럼 만들다 나온 두 결함: ① 추천 두 명 팀은 방해금지를 켤 수 없고 안내한 「역할 바꾸기」에 리뷰를 더할 칸이 없었다.
// ② 완료 조건에 자동 시험이 있는데 검증 명령이 비어 「직접 확인해야 끝납니다」만 보였고, 필요한 접근은 「꼭 필요하지 않음」이었다.
async function world(t, { provider = 'claude', done = '' } = {}) {
  let at = 1_000_000;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-team-'))), folder = path.join(root, 'work');await mkdir(folder);
  const store = new Store(), engine = new Engine(store, { now: () => at++ });
  engine.dataDir = path.join(root, 'data');
  t.after(async () => { await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  engine.detectAgents = async () => ['codex', 'claude'].map(p => ({ provider: p, usable: true }));
  const project = engine.createProject({ name: 'Notes' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', revision: 1, spec: { outcome: '메모 앱', done }, sources: {}, questions: [], requirement: '메모 앱', planApprovalRequired: true,
    firstGoals: [{ title: '메모와 태그 검색', description: '구현한다.' }], goalChoices: [{ id: id(), index: 0, status: 'proposed' }] });
  saved.autonomyPolicy.shell = {};
  saved.roles = { ...saved.roles, worker: { provider } };
  store.put('projects', saved);
  const get = () => store.get('projects', project.id);
  const pair = () => { const p = get();p.roles = { preset: 'pair', lead: p.roles.lead, worker: p.roles.worker, leadSessionId: seats.lead.id, agentSessionId: seats.worker.id, reviewerSessionId: seats.lead.id };store.put('projects', p); };
  return { store, engine, id: project.id, get, pair, seats, folder, plan: () => engine.decisions().items.find(i => i.projectId === project.id && i.kind === 'intakeplan') };
}

test('a two-agent team with an open goal can add a Reviewer from the role dialog, after which Quiet Mode no longer asks for one', async t => {
  const w = await world(t);w.pair();
  const run = { id: 'r', projectId: w.id, status: 'waiting_result', version: 1, goal: 'g', startedAt: 1, createdAt: 1, cwd: w.folder, criteria: [], sessionId: w.seats.worker.id, coordinatorId: w.seats.lead.id, reviewerId: w.seats.lead.id, limits: {} };
  w.store.put('runs', run);
  assert.ok(quietMissing(w.engine, w.get()).some(row => row.field === 'roles.reviewer'));
  await assert.rejects(w.engine.requestRoleChange(w.id, { reviewer: { provider: 'codex' }, lead: { provider: 'codex', model: 'gpt-6-sol' } }), /따로/);
  assert.equal(w.get().roles.preset, 'pair');
  await w.engine.requestRoleChange(w.id, { reviewer: { provider: 'codex', model: 'gpt-6-sol' } });
  const roles = w.get().roles;
  assert.equal(roles.preset, 'lead');assert.equal(roles.reviewer.provider, 'codex');assert.equal(roles.reviewerSessionId, undefined, 'made when first needed');
  assert.equal(roles.workerSessionId, w.seats.worker.id);assert.equal(roles.agentSessionId, undefined);
  assert.deepEqual(quietMissing(w.engine, w.get()), []);
  assert.equal(w.store.get('runs', 'r').status, 'waiting_result', 'the goal that is running is left alone');
  const reviewer = await w.engine.quietReviewerId(w.get());
  assert.ok(reviewer && reviewer !== w.seats.lead.id && reviewer !== w.seats.worker.id);assert.equal(w.store.get('sessions', reviewer).mode, 'read-only');
  w.engine.syncProjectRoles(w.get(), { request: { lead: { provider: 'codex', model: 'gpt-6-sol' } }, runIds: ['r'] });
  const kept = w.get();w.engine.syncProjectRoles(kept, { request: { lead: { provider: 'codex', model: 'gpt-6-sol' } }, runIds: ['r'] });
  assert.equal(kept.roles.reviewerSessionId, reviewer, 'a later lead change on the old pair goal does not take the reviewer seat back');
});

test('the role dialog of a two-agent team with goals offers the Reviewer fields and sends only that', () => {
  const info = { project: { roles: { preset: 'pair' } }, intake: false, idleConfig: false, hasReviewer: false, hasWorker: true, workers: [], addReviewer: true };
  const html = renderRolesForm({ catalog: {}, sel: {}, info });
  assert.match(html, /data-role="reviewer" data-field="provider"/);assert.match(html, /독립 리뷰 추가/);
  assert.deepEqual(rolesPayload({ lead: {}, reviewer: { provider: 'codex', model: 'm' }, worker: '', note: '' }, info), { reviewer: { provider: 'codex', model: 'm', effort: null } });
});

test('the team choice says before the project starts which setup Quiet Mode needs', () => {
  for (const workMode of [undefined, 'pair', 'lead']) assert.match(renderSetupRoles(workMode ? { workMode } : {}, {}), /방해금지로 맡기려면 「총괄 \+ 실행 \+ 리뷰」/);
});

test('a plan whose completion includes automated tests offers commands to run them and says what to choose', async t => {
  const python = await world(t, { done: '파이썬으로 만들고 로컬 자동 테스트가 통과한다.' }), plan = python.plan().plan;
  assert.deepEqual(plan.verifyHints[0], { commands: ['pytest -q'], attachment: false, tests: true });
  const html = renderDecisionCard(python.plan(), { embedded: true });
  assert.match(html, /자동 시험이 들어 있습니다/);assert.match(html, /data-command="pytest -q"/);
  assert.deepEqual((await world(t, { done: 'Node 스크립트의 자동 시험이 통과한다.' })).plan().plan.verifyHints[0].commands, ['npm test']);
  assert.deepEqual((await world(t, { done: '로컬 자동 테스트가 통과한다.' })).plan().plan.verifyHints[0].commands, ['npm test', 'pytest -q']);
  const none = (await world(t, { done: '문서를 쓴다.' })).plan().plan.verifyHints[0];
  assert.deepEqual([none.commands, none.tests], [[], undefined]);
});

test('every offered command is one the app accepts as a check command (the interpreter rule is unchanged)', () => {
  for (const words of ['파이썬', 'node', '그 밖']) for (const command of testCommandCandidates(words)) assert.equal(safeRunnerCommand(command), command);
  assert.equal(safeRunnerCommand('python3 -m unittest'), null);
});

test('with tests in the completion the work folder shell is listed as needed for Claude; for Codex the row says what it is for', async t => {
  const claude = await world(t, { done: '자동 시험이 통과한다.' }), row = claude.plan().plan.accessOffer.pick[0];
  assert.equal(row.needed, true);
  assert.equal((await world(t, { done: '문서를 쓴다.' })).plan().plan.accessOffer.pick[0].needed, false);
  const codex = await world(t, { provider: 'codex', done: '자동 시험이 통과한다.' }), html = renderDecisionCard(codex.plan(), { embedded: true });
  assert.match(html, /Codex는 이 허용이 없어도 작업 폴더에서 시험을 실행합니다/);assert.doesNotMatch(html, /지금 계획에는 꼭 필요하지 않음<\/span><\/li><li[^>]*><label><input[^>]*data-access-pick="0"/);
});

test('the Coordinator is asked for a check command only when the completion conditions mention tests', () => {
  const intake = done => ({ spec: { outcome: 'o', done }, sources: {}, folder: '/w', requirement: 'r' });
  assert.match(goalsPrompt(intake('자동 테스트가 통과한다')), /verifyCommand를 반드시/);
  assert.doesNotMatch(goalsPrompt(intake('문서를 쓴다')), /verifyCommand를 반드시/);
});

// 2026-11-29: 사용자는 주로 방해금지로 맡기므로 추천은 방해금지를 켤 수 있는 세 명 구성에 둔다. 처음에 골라진 것은 없다.
test('the recommended team is the three-agent one, listed first, and nothing is chosen for the user', () => {
  const html = renderSetupRoles({}, {});
  assert.deepEqual([...html.matchAll(/data-setup-workmode="(\w+)" aria-pressed="(\w+)"/g)].map(m => [m[1], m[2]]), [['lead', 'false'], ['pair', 'false'], ['solo', 'false'], ['review', 'false']]);
  assert.match(html, /총괄 \+ 실행 \+ 리뷰 \(추천 · 3명\)/);assert.equal((html.match(/추천/g) || []).length, 1);
});
