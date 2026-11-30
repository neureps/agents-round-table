import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import { id } from '../src/core/util.js';
import { resolveProjectRoles, roleDefaults } from '../src/goals/project-roles.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// 접수 setup에서 작업 방식·실행·리뷰를 한 번 정하고(project.roles), 이후 모든 목표가 그대로 쓰며 세션은 시작할 때 자동으로 만들어진다.
const REQ = '사진 앨범 앱의 업로드 오류를 고쳐 주세요. 서버 코드는 건드리지 마세요.';
const lead = { provider: 'claude', model: 'opus', effort: 'high' };
const all = ['claude', 'codex', 'gemini'];

test('roles are resolved with defaults: executor = lead\'s provider with the actor model, reviewer = the same provider by default (2026-11-21 user decision), only installed ones; bad input is ' +
  'refused', () => {
  const solo = resolveProjectRoles({ workMode: 'solo' }, { lead, usableProviders: all });
  assert.deepEqual(solo, { preset: 'solo', lead });
  const review = resolveProjectRoles({ workMode: 'review' }, { lead, usableProviders: all, recentProviders: ['claude', 'gemini'] });
  assert.deepEqual([review.preset, review.worker, review.reviewer.provider], ['review', undefined, 'claude'], 'the same provider reviews by default');
  const noSame = resolveProjectRoles({ workMode: 'review' }, { lead, usableProviders: ['codex', 'gemini'], recentProviders: ['gemini'] });
  assert.equal(noSame.reviewer.provider, 'gemini', 'without the same provider: the most recently used other one');
  const full = resolveProjectRoles({ workMode: 'lead' }, { lead, usableProviders: all });
  assert.deepEqual(full.worker, { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }, 'same provider, actor default model');
  assert.deepEqual(full.reviewer, { provider: 'claude', model: 'claude-fable-5-2', effort: 'medium' }, 'same provider, its own reviewer default');
  const other = resolveProjectRoles({ workMode: 'lead', reviewer: { provider: 'codex' } }, { lead, usableProviders: all });
  assert.deepEqual(other.reviewer, { provider: 'codex', model: 'gpt-6-astra', effort: 'high' }, 'another provider picked by the user (independent review), its own reviewer default (Codex Astra)');
  const picked = resolveProjectRoles({ workMode: 'lead', worker: { provider: 'claude', model: 'opus' }, reviewer: { provider: 'claude', model: 'fable',
    effort: 'low' } },
    { lead, usableProviders: all });
  assert.deepEqual([picked.worker.model, picked.worker.effort, picked.reviewer.provider, picked.reviewer.model, picked.reviewer.effort], ['opus', 'medium',
    'claude', 'fable', 'low']);
  assert.equal(roleDefaults('review', { lead, usableProviders: all }).reviewer.provider, 'claude');
  assert.deepEqual(roleDefaults('solo', { lead, usableProviders: all }), {});
  assert.equal(roleDefaults('lead', { lead, usableProviders: all }).worker.model, 'claude-sonnet-5-5');
  for (const [input, message] of [[{ workMode: 'bogus' }, /작업 방식/], [{}, /작업 방식/], [null, /작업 방식/], [{ workMode: 'solo', reviewer: {} }, /혼자/],
    [{ workMode: 'review', worker: {} }, /실행을 따로/], [{ workMode: 'lead', extra: 1 }, /받습니다/], [{ workMode: 'lead', worker: { provider: 'nope' } },
      /실행에 쓸/],
    [{ workMode: 'lead', worker: { provider: 'claude', model: '-x' } }, /모델/]]) {
    assert.throws(() => resolveProjectRoles(input, { lead, usableProviders: all }), message, JSON.stringify(input));
  }
  assert.throws(() => resolveProjectRoles({ workMode: 'review', reviewer: { provider: 'gemini' } }, { lead, usableProviders: ['claude'] }),
    error => error.status === 409 && /설치·로그인이 확인되지 않았습니다/.test(error.message), 'an agent that is not installed or logged in is refused with the reason');
  assert.throws(() => resolveProjectRoles({ workMode: 'review' }, { lead, usableProviders: [] }), error => error.status === 409);
  assert.equal(resolveProjectRoles({ workMode: 'review' }, { lead, usableProviders: ['claude'] }).reviewer.provider, 'claude',
    'the same provider can review as a separate session');
});

async function world(t, { usable = all, replies = [] } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-roles-')));
  const folder = path.join(root, 'album'), data = path.join(root, 'data');
  await mkdir(folder);
  const adapters = new CliAdapters(), calls = [], queue = [...replies];
  adapters.codexModels = fakeCodexModels();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: usable.includes(provider)
    ? ['installed', 'cwd', 'login', 'auth', 'trust'].map(name => ({ id: name, status: 'ready', ...(name === 'installed' ? { detail: '1.0' } : {}) }))
    : [{ id: 'installed', status: 'missing', detail: '설치되지 않았습니다.' }] });
  adapters.deliver = async (session, delivery) => {
    calls.push({ session, delivery });
    const next = queue.shift();
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: next ? JSON.stringify(next)
      : JSON.stringify({ fields: {}, questions: [], complete: false }) };
  };
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = data;
  t.after(async () => { await engine.shutdown(); store.close(); });
  const setup = async (roles, extra = {}) => {
    const project = engine.startIntakeSetup({ requirement: REQ });
    const done = await engine.finishIntakeSetup(project.id, { lead, folder, ...(roles === undefined ? {} : { roles }), ...extra }, { defaultCwd: folder });
    while (engine.intakeJobs?.get(project.id)) await engine.intakeJobs.get(project.id);
    return { project, done, now: () => store.get('projects', project.id) };
  };
  return { root, folder, data, adapters, calls, store, engine, setup };
}
const workModeAsk = { fields: {}, questions: [{ field: 'workMode', question: '작업 방식은?', options: ['혼자', '실행 + 리뷰'], recommended: '혼자', blocking: true },
  { field: 'scope_in', question: '어떤 오류인가요?', options: [], blocking: false }], complete: false };

test('the setup stores project.roles with the lead session, fixes the spec\'s work mode as "set at setup" and the lead is never asked for it', async t => {
  const w = await world(t, { replies: [workModeAsk] });
  const { now } = await w.setup({ workMode: 'lead' });
  const project = now();
  assert.deepEqual([project.roles.preset, project.roles.lead.provider, project.roles.worker.model, project.roles.reviewer.provider], ['lead', 'claude',
    'claude-sonnet-5-5', 'claude']);
  assert.equal(project.roles.leadSessionId, project.intake.lead.sessionId);
  assert.deepEqual([project.intake.spec.workMode, project.intake.sources.workMode], ['총괄 + 실행 + 리뷰', { kind: 'setup' }]);
  assert.deepEqual(project.intake.questions.map(q => q.field), ['scope_in'], 'the work mode question the lead asked is dropped');
  assert.match(w.calls[0].delivery.body, /지금 값: 총괄 \+ 실행 \+ 리뷰/);
  assert.match(w.calls[0].delivery.body, /작업 방식\(workMode\)이 이미 정해져 있으면 다시 묻지 않습니다/);
  assert.equal(w.store.all('sessions').length, 1, 'only the lead session exists: the others are made when a goal starts');
});

test('without roles the setup is as before (no project.roles, the lead may ask), and an unusable or invalid choice creates nothing', async t => {
  const w = await world(t, { replies: [workModeAsk] });
  const { now } = await w.setup(undefined);
  assert.equal(now().roles, undefined);
  assert.ok(now().intake.questions.some(q => q.field === 'workMode'));
  const bad = await world(t, { usable: ['claude'] });
  const project = bad.engine.startIntakeSetup({ requirement: REQ });
  const attempt = roles => bad.engine.finishIntakeSetup(project.id, { lead, folder: bad.folder, roles }, { defaultCwd: bad.folder });
  await assert.rejects(attempt({ workMode: 'review', reviewer: { provider: 'gemini' } }), error => error.status === 409 && /설치·로그인/.test(error.message));
  await assert.rejects(attempt({ workMode: 'nope' }), /작업 방식/);
  assert.equal(bad.store.all('sessions').length, 0, 'nothing was created');
  assert.equal(bad.store.get('projects', project.id).intake.status, 'setup', 'still waiting for a valid choice');
});

test('goals of a project with roles use them as they are: the lead session is reused, executor and reviewer are made from the chosen models and marked ' +
  'for the project, a client cannot override', async t => {
  const w = await world(t);
  const { project, now } = await w.setup({ workMode: 'lead', reviewer: { provider: 'claude', model: 'fable' } });
  const saved = now();
  saved.intake.status = 'confirmed';
  w.store.put('projects', saved);
  const leadSession = saved.roles.leadSessionId;
  const request = { requestId: id(), text: '업로드 오류 수정\n설명', projectId: project.id, useProjectRoles: true, provider: 'gemini', preset: 'solo', workerIds: ['x'],
    models: { main: { model: 'haiku' } }, folder: '/etc' };
  const plan = await w.engine.quickPlan({ projectId: project.id, useProjectRoles: true }, { defaultCwd: w.folder });
  assert.deepEqual(plan.lines.map(l => [l.key, l.isNew, l.auto.project]), [['lead', false, true], ['worker', true, true], ['reviewer', true, true]],
    'the preview shows the lead it would reuse and the sessions it would make');
  assert.equal(plan.lines[0].name, w.store.get('sessions', leadSession).name);
  assert.equal(w.store.all('sessions').length, 1, 'a preview makes nothing');
  const started = await w.engine.quickGoal(request, { defaultCwd: w.folder, actor: PUBLIC_ACTOR });
  const run = w.engine.run(started.run.id), by = key => w.store.get('sessions', key);
  assert.equal(run.sessionId, leadSession, 'the intake lead session is the lead of the goal');
  assert.deepEqual([by(run.workerId).provider, by(run.workerId).model, by(run.workerId).mode, by(run.workerId).createdFor], ['claude', 'claude-sonnet-5-5',
    'workspace-write', project.id]);
  assert.deepEqual([by(run.reviewerId).provider, by(run.reviewerId).model, by(run.reviewerId).mode, by(run.reviewerId).createdFor], ['claude', 'fable',
    'read-only', project.id]);
  assert.equal(run.cwd, w.folder, 'the folder comes from the intake record, not from the request');
  assert.deepEqual(run.rolesAuto, { provider: false, model: false, reviewerProvider: false, reviewerModel: false, worker: false, project: true });
  assert.equal(run.workMode, 'collaboration');
  const noRoles = w.engine.createProject({ name: 'Plain' });
  await assert.rejects(w.engine.quickGoal({ requestId: id(), text: 'x', projectId: noRoles.id, useProjectRoles: true }, { defaultCwd: w.folder }),
    error => error.status === 409 && /역할 구성이 없습니다/.test(error.message));
  assert.match((await w.engine.quickPlan({ projectId: noRoles.id, useProjectRoles: true }, { defaultCwd: w.folder })).error, /역할 구성이 없습니다/);
});

test('review and solo projects: a writable executor with the lead\'s model is made (the read-only intake lead cannot edit), reused for the next goal; the ' +
  'lead session is only the lead of a lead project', async t => {
  const w = await world(t);
  const { project, now } = await w.setup({ workMode: 'review' });
  const saved = now();
  saved.intake.status = 'confirmed';
  w.store.put('projects', saved);
  const by = key => w.store.get('sessions', key);
  const first = await w.engine.quickGoal({ requestId: id(), text: '첫 번째 목표\n설명', projectId: project.id, useProjectRoles: true }, { defaultCwd: w.folder });
  const run = w.engine.run(first.run.id);
  assert.notEqual(run.sessionId, saved.roles.leadSessionId, 'not the read-only coordinator');
  assert.deepEqual([by(run.sessionId).mode, by(run.sessionId).model, by(run.sessionId).createdFor, run.workerId, Boolean(run.reviewerId)], ['workspace-write',
    'opus', project.id, null, true]);
  w.engine.change(run.id, 'stop');
  const sessions = w.store.all('sessions').length;
  const second = await w.engine.quickGoal({ requestId: id(), text: '두 번째 목표\n설명', projectId: project.id, useProjectRoles: true }, { defaultCwd: w.folder });
  const next = w.engine.run(second.run.id);
  assert.deepEqual([next.sessionId, next.reviewerId], [run.sessionId, run.reviewerId], 'the same executor and reader with the chosen models are reused');
  assert.equal(w.store.all('sessions').length, sessions, 'no new sessions');
  const solo = await world(t);
  const alone = await solo.setup({ workMode: 'solo' });
  const savedSolo = alone.now();
  savedSolo.intake.status = 'confirmed';
  solo.store.put('projects', savedSolo);
  const one = solo.engine.run((await solo.engine.quickGoal({ requestId: id(), text: '혼자 하는 목표\n설명', projectId: alone.project.id, useProjectRoles: true },
    { defaultCwd: solo.folder })).run.id);
  assert.deepEqual([one.workerId, one.reviewerId, one.workMode, solo.store.get('sessions', one.sessionId).mode], [null, null, 'general', 'workspace-write']);
});

test('a role change keeps project.roles in step: a new lead, a chosen executor and a new reviewer are written back, and an intake-time lead change ' +
  'updates the lead', async t => {
  const w = await world(t);
  const { project, now } = await w.setup({ workMode: 'lead' });
  const saved = now();
  saved.intake.status = 'review';
  w.store.put('projects', saved);
  const changed = await w.engine.requestRoleChange(project.id, { lead: { provider: 'claude', model: 'fable', effort: 'low' } });
  assert.deepEqual([changed.roles.lead.model, changed.roles.lead.effort, changed.roles.leadSessionId], ['fable', 'low', changed.intake.lead.sessionId]);
  assert.deepEqual([changed.roles.worker.provider, changed.roles.reviewer.provider], ['claude', 'claude'], 'the others are untouched');
  const sync = { roles: { preset: 'lead', lead, worker: { provider: 'claude', model: 'sonnet', effort: 'medium' }, reviewer: { provider: 'codex', model: null,
    effort: null } } };
  const session = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', model: 'opus', effort: 'high' });
  const run = await w.engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: 'g', description: 'd',
    criteria: [{ label: 'c', type: 'manual' }] });
  w.engine.syncProjectRoles(sync, { runIds: [run.id], request: { lead: { provider: 'claude', model: 'opus', effort: 'high' }, worker: { sessionId: session.id },
    reviewer: { provider: 'claude', model: 'fable' } } });
  assert.deepEqual([sync.roles.lead.model, sync.roles.leadSessionId, sync.roles.worker.model, sync.roles.reviewer.provider, sync.roles.reviewer.model],
    ['opus', session.id, 'opus', 'claude', 'fable']);
  const plain = { name: 'x' };
  assert.doesNotThrow(() => w.engine.syncProjectRoles(plain, { runIds: [], request: {} }), 'a project without roles is left alone');
  assert.equal(plain.roles, undefined);
});

test('the recorded intake request has no attachment text (it goes out through /api/state) while the lead gets the whole request', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ });
  await w.engine.addAttachment(project.id, { name: 'notes.md', text: '첨부 본문 비밀문장 알파' });
  await w.engine.finishIntakeSetup(project.id, { lead, folder: w.folder, roles: { workMode: 'solo' } }, { defaultCwd: w.folder });
  while (w.engine.intakeJobs?.get(project.id)) await w.engine.intakeJobs.get(project.id);
  assert.ok(w.calls[0].delivery.body.includes('첨부 본문 비밀문장 알파'), 'the lead was given the attachment');
  const record = w.store.all('deliveries').find(d => d.kind === 'intake');
  assert.equal(record.body.includes('첨부 본문 비밀문장 알파'), false, 'the stored body does not hold it');
  assert.match(record.body, /첨부 자료 1개는 기록에서 뺐습니다/);
  assert.equal(JSON.stringify(w.store.all('deliveries')).includes('비밀문장 알파'), false);
});

test('the roles shown to the screen carry no session id or folder, a plan line for a read-only lead says so, and a start whose roles changed meanwhile is ' +
  'refused', async t => {
  const w = await world(t);
  const { project, now } = await w.setup({ workMode: 'lead' });
  const saved = now();
  saved.intake.status = 'confirmed';
  w.store.put('projects', saved);
  const shown = w.engine.projectRolesFor(project.id);
  assert.deepEqual(Object.keys(shown).sort(), ['lead', 'preset', 'reviewer', 'worker']);
  assert.equal(JSON.stringify(shown).includes(saved.roles.leadSessionId), false, 'no session id');
  assert.equal(JSON.stringify(shown).includes(w.folder), false, 'no folder');
  assert.equal(w.engine.projectRolesFor(w.engine.createProject({ name: 'Plain' }).id), null);
  const plan = await w.engine.quickPlan({ projectId: project.id, useProjectRoles: true }, { defaultCwd: w.folder });
  assert.equal(plan.lines[0].readOnly, true, 'the read-only intake lead is shown as read-only');
  const original = w.engine.prepareSession.bind(w.engine);
  w.engine.prepareSession = async (...args) => {      // 세션을 준비하는 비동기 구간에서 역할 바꾸기가 끝난 것과 같다
    const result = await original(...args), current = w.store.get('projects', project.id);
    current.roles.reviewer = { provider: 'claude', model: 'fable', effort: null };
    w.store.put('projects', current);
    return result;
  };
  await assert.rejects(w.engine.quickGoal({ requestId: id(), text: '목표\n설명', projectId: project.id, useProjectRoles: true }, { defaultCwd: w.folder }),
    error => error.status === 409 && /역할 구성이 바뀌었습니다/.test(error.message));
  assert.equal(w.store.all('runs').length, 0, 'no goal started with the old roles');
  assert.deepEqual(w.store.all('sessions').map(x => x.id), [saved.roles.leadSessionId], 'only the intake lead is left: what this request made was removed');
});

test('a first goal in the lead\'s reply that comes from an attachment is marked, one from the user\'s sentence is not, through a real round', async t => {
  const goals = { fields: {}, questions: [], keyword: 'photo-upload', complete: true, firstGoals: [{ title: '큰 사진을 올릴 때 생기는 업로드 오류 재현', description: 'd' },
    { title: '사진 앨범 앱의 업로드 오류 수정', description: 'd' }] };
  const w = await world(t, { replies: [goals] });
  const project = w.engine.startIntakeSetup({ requirement: REQ });
  await w.engine.addAttachment(project.id, { name: 'backlog.md', text: '- 큰 사진을 올릴 때 생기는 업로드 오류 재현\n- 작은 사진은 문제없다' });
  await w.engine.finishIntakeSetup(project.id, { lead, folder: w.folder, roles: { workMode: 'solo' } }, { defaultCwd: w.folder });
  while (w.engine.intakeJobs?.get(project.id)) await w.engine.intakeJobs.get(project.id);
  const [first, second] = w.store.get('projects', project.id).intake.firstGoals;
  assert.deepEqual(first.fromAttachment, { n: 1, name: 'backlog.md' }, 'marked with the attachment it came from');
  assert.equal(second.fromAttachment, undefined, 'the user\'s own sentence is not');
});
