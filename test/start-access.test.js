import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';
import { renderManualBody } from '../public/views/render-manual.js';
import { renderQuietAccess } from '../public/views/quiet-topbar.js';
import { quietReady } from './helpers/quiet-v2.js';

// 2026-11-29 실사용(사용자 의견 「프로젝트 시작할 때 다 허용하고 시작할지를 물어보는 게 낫지 않아?」): 계획을 승인하고 방해금지를 켜자마자 npm run build가 거절돼 목표가 멈췄고,
// 기록에는 「결정함에서 허용하면 …」이라 적혔지만 카드가 없었다.
async function world(t) {
  let at = 1_000_000;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-start-access-'))), folder = path.join(root, 'work');
  await mkdir(folder);
  const store = new Store(), engine = new Engine(store, { now: () => at++ });
  engine.dataDir = path.join(root, 'data');
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: 'Game' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', revision: 1, spec: { outcome: '게임' }, sources: {}, questions: [], planApprovalRequired: true,
    firstGoals: [{ title: '골격 만들기', description: '작업 공간을 만든다.', verifyCommand: 'npm test', needs: [{ kind: 'network', value: 'npm 패키지 설치' }] }, { title: '화면', description: '빌드가 통과한다.', verifyCommand: 'npm run build' }],
    goalChoices: [{ id: id(), index: 0, status: 'proposed' }, { id: id(), index: 1, status: 'proposed' }] });
  saved.autonomyPolicy.shell = {};
  saved.roles = { ...saved.roles, worker: { provider: 'claude' } };      // 실행이 Claude일 때 작업 폴더 명령이 정책에 막힌다
  store.put('projects', saved);
  const get = () => store.get('projects', project.id);
  const plan = () => engine.decisions().items.find(i => i.projectId === project.id && i.kind === 'intakeplan');
  const goal = (extra = {}) => { const r = { id: id(), projectId: project.id, status: 'ready', goal: '화면', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: folder, criteria: [], sessionId: seats.worker.id,
    workerId: seats.worker.id, reviewerId: seats.reviewer.id, coordinatorId: seats.lead.id, limits: {}, ...extra };store.put('runs', r);return r; };
  const ask = async (run, command) => { const token = `tok-${run.id}`;engine.approvalTokens ||= new Map();engine.approvalTokens.set(token, { runId: run.id, deliveryId: 'd-1', sessionId: run.sessionId, pid: 1 });
    return (await engine.requestAgentApproval(token, { tool_name: 'Bash', input: { command }, pid: 1 })).answer; };
  return { store, engine, id: project.id, get, plan, goal, ask, folder };
}

test('the plan approval asks once what agents may do: needed items are checked with the reason, and approving allows exactly the checked ones so Quiet Mode runs npm run build', async t => {
  const w = await world(t);
  const item = w.plan(), offer = item.plan.accessOffer;
  assert.deepEqual(offer.pick.map(p => [p.kind, p.needed]), [['shell', true], ['shell', true]]);
  assert.ok(offer.pick[0].why.length > 0, 'the work folder shell says which goals need it');
  const html = renderDecisionCard(item, { embedded: true });
  assert.match(html, /이 프로젝트에서 에이전트에게 허용할 것/);assert.match(html, /data-access-pick="0"[^>]* checked/);assert.match(html, /push·삭제·비밀 값·과금은 이 목록에 없고/);
  assert.ok(html.indexOf('data-access-form') < html.indexOf('data-decision-option="approve"'), 'right above the approve button');
  assert.doesNotMatch(html, /data-access-allow=/, 'no separate button: approving applies the choice');
  await assert.rejects(w.engine.answerDecision({ id: item.id, option: 'approve', planDigest: 'old', access: { digest: offer.digest, picks: [0, 1] } }));
  assert.notEqual(w.get().autonomyPolicy.shell?.workFolder, true, 'a stale plan allows nothing');
  await w.engine.answerDecision({ id: item.id, option: 'approve', planDigest: item.planDigest, access: { digest: offer.digest, picks: [0, 1] } });
  assert.deepEqual([w.get().autonomyPolicy.shell.workFolder, w.get().autonomyPolicy.shell.network], [true, true]);
  assert.equal(w.engine.planAccessOffer(w.get(), undefined, { scope: 'quiet' }), null, 'nothing left to ask when Quiet Mode is turned on');
  w.engine.setProjectQuietMode(w.id, true);
  assert.equal((await w.ask(w.goal(), 'npm run build')).behavior, 'allow');
});

test('approving without checking anything allows nothing, and turning Quiet Mode on then lists what is missing with a warning', async t => {
  const w = await world(t), item = w.plan();
  await w.engine.answerDecision({ id: item.id, option: 'approve', planDigest: item.planDigest });
  assert.notEqual(w.get().autonomyPolicy.shell?.workFolder, true);
  const offer = w.engine.planAccessOffer(w.get(), undefined, { scope: 'quiet' });
  assert.deepEqual(offer.pick.map(p => p.kind), ['shell', 'shell']);
  const html = renderQuietAccess({ digest: offer.digest, pick: offer.pick }, w.id);
  assert.match(html, /빌드·실행·커밋이 막혀 목표가 멈출 수 있습니다/);assert.match(html, /허용하고 켜기/);assert.match(html, /허용하지 않고 켜기/);
  assert.equal(w.engine.planAccessOffer(w.get(), PUBLIC_ACTOR, { scope: 'quiet' }), null);
  await w.engine.allowPlanAccess(w.id, { scope: 'quiet', digest: offer.digest, picks: [0, 1] });
  w.engine.setProjectQuietMode(w.id, true);
  assert.equal((await w.ask(w.goal(), 'npm run build')).behavior, 'allow');
});

test('a new goal asks the same way: the standard items are offered unchecked and checked when the sentence needs them', async t => {
  const w = await world(t);
  const plain = w.engine.planAccessOffer(w.get(), undefined, { scope: 'quick', text: '오류 문구를 고쳐 주세요' });
  assert.deepEqual(plain.pick.map(p => p.needed), [false, false]);
  const build = w.engine.planAccessOffer(w.get(), undefined, { scope: 'quick', text: '개발 서버를 실행해 확인해 주세요' });
  assert.equal(build.pick[0].needed, true);
});

test('access refused during Quiet Mode becomes a card that allows it without turning Quiet Mode off', async t => {
  const w = await world(t);
  w.engine.setProjectQuietMode(w.id, true);
  const run = w.goal(), generation = w.get().quietMode.generation;
  assert.equal((await w.ask(run, 'npm run build')).behavior, 'deny');
  const card = w.engine.decisions().items.find(i => i.projectId === w.id && i.kind === 'accessneed');
  assert.ok(card, 'the refusal that says 「결정함에서 허용」 has a card');
  await w.engine.answerDecision({ id: card.id, option: 'addrestart', ...(card.needList?.length > 1 ? { ids: card.needList.map(n => String(n.index)) } : {}) });
  assert.deepEqual([w.get().quietMode.enabled, w.get().quietMode.generation, w.get().quietMode.policyRevision], [true, generation, w.get().autonomyPolicy.revision]);
  assert.equal((await w.ask(run, 'npm run build')).behavior, 'allow');
  assert.equal(w.engine.decisions().items.some(i => i.projectId === w.id && i.kind === 'accessneed'), false);
  assert.equal((await w.ask(run, 'npm run server')).behavior, 'deny');
  w.engine.quietSkipRun(w.get(), w.store.get('runs', run.id), '필요한 권한이 없습니다', 'access_denied');
  assert.equal(w.engine.decisions().items.filter(i => i.projectId === w.id && i.kind === 'accessneed').length, 1, 'one card for the stopped goal, not one per refusal as well');
  await assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: w.get().autonomyPolicy.revision, shell: { network: true } }), /방해금지/, 'the policy editor stays locked');
});

test('a goal the Coordinator rewrites after a refusal says so where the user decides', async t => {
  const w = await world(t);
  const run = w.goal({ status: 'blocked', quietDeniedAccess: [{ tool: 'Bash', original: 'npm run build', need: { kind: 'allowedCommand', value: '/usr/bin/true run build' } }] });
  w.engine.fixGoal = async () => w.store.get('runs', run.id);
  await w.engine.applyDecisionFix(run.id, '타입 검사만 하세요', {});
  assert.equal(w.store.get('runs', run.id).accessNarrowed, undefined, 'the user’s own change is not marked');
  await w.engine.applyDecisionFix(run.id, '타입 검사만 하세요', { quietLead: true });
  const marked = w.store.get('runs', run.id);
  assert.deepEqual(marked.accessNarrowed.commands, ['npm run build']);
  assert.match(renderManualBody({ run: marked, criterion: { id: 'c', label: 'x' } }), /권한 때문에 줄였을 수 있습니다[^<]*npm run build/);
});
