import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { ResourceAuthority } from '../src/hardware/resource-authority.js';
import { id } from '../src/core/util.js';
import { forceQuiet } from './helpers/quiet-v2.js';
import { projectPauseSummary, pauseBanner } from '../public/views/render-project.js';

// 2026-11-30 운영: 일시정지한 프로젝트에서 마지막 목표를 중지하자 계획의 다음 목표가 저절로 만들어져 작업이 나갔다(일시정지 표시가 목표에만 있어 함께 사라졌다).
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-pause-hold-'))), folder = path.join(root, 'work'), data = path.join(root, 'data');await mkdir(folder);await mkdir(data, { recursive: true });
  let at = Date.UTC(2026, 10, 29, 15, 0);
  const store = new Store(), adapters = new CliAdapters(), calls = [];
  adapters.deliver = (s, d) => { calls.push(d);return new Promise(() => {}); };
  const resources = new ResourceAuthority({ store, nodeId: 'n', manifestPath: path.join(data, 'r.json'), inventory: async () => ({ resources: [] }) });
  await resources.initialize();resources.configure({ enabled: true, hostNodeId: 'n' });
  const engine = new Engine(store, { adapters, resources, now: () => at++ });engine.dataDir = data;
  t.after(async () => { await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: 'Game' });
  const lead = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'coordinator' }), worker = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', role: 'actor' });
  const saved = store.get('projects', project.id);
  Object.assign(saved, { roles: { preset: 'lead', lead: { provider: 'codex' }, worker: { provider: 'codex' }, leadSessionId: lead.id, workerSessionId: worker.id },
    intake: { status: 'confirmed', revision: 1, folder, lead: { sessionId: lead.id, provider: 'codex' }, spec: { outcome: 'g' }, sources: {}, questions: [], firstGoals: [{ title: '첫 목표', description: 'a' }, { title: '다음 목표', description: 'b' }], goalChoices: [{ id: id(), index: 0, status: 'created', runId: 'going' }, { id: id(), index: 1, status: 'proposed' }] },
    autopilot: { mode: 'auto', steps: 0, failures: 0, log: [], stopped: null, generation: 1, budget: { rounds: 5, goals: 9, minutes: 360 }, budgetBase: { goals: 0, rounds: 0, at: 1 } } });
  store.put('projects', saved);
  store.put('runs', { id: 'going', projectId: project.id, version: 1, goal: '첫 목표', status: 'awaiting_user', startedAt: 2, createdAt: 1, criteria: [], cwd: folder, sessionId: worker.id, iteration: 1, limits: {}, nudge: { enabled: false } });
  const auto = async () => { for (let i = 0; i < 30; i++) { engine.autopilotTick();await engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); } };
  const get = () => store.get('projects', project.id);
  return { store, engine, id: project.id, get, auto, runs: () => store.where('runs', 'projectId', project.id) };
}

test('a paused project stays paused after its last goal is stopped: the plan\'s next goal and queued chat starts wait for Resume', async t => {
  const w = await world(t);
  w.engine.pauseProject(w.id);assert.ok(w.get().userPause);
  w.store.put('meta', { id: 'chat-action:x:0', kind: 'chat-action', projectId: w.id, deliveryId: 'x', n: 0, type: 'start_goal', status: 'waiting', at: 1, args: { sentence: '이어서 마무리', title: '이어서' }, summary: '이어서', userText: '해줘', actor: { channel: 'local' } });
  w.engine.change('going', 'stop');
  await w.auto();
  assert.equal(w.runs().length, 1, 'nothing new was made');
  const order = w.store.get('meta', 'chat-action:x:0');
  assert.equal(order.status, 'waiting');assert.match(order.reason, /재개하면 시작/);
  const summary = projectPauseSummary({ runs: w.runs(), projects: [w.get()] }, w.id);
  assert.deepEqual([summary.targets, summary.held, summary.canResume], [0, true, true]);
  assert.match(pauseBanner(summary), /재개하면/);
  w.engine.resumeProject(w.id);assert.equal(w.get().userPause, undefined);
  await w.auto();
  assert.equal(w.runs().length, 2, 'it starts after Resume');
});

test('the Quiet Mode delegate does not pick a goal to start while the project is paused', async t => {
  const w = await world(t);forceQuiet(w.store, w.id);
  const items = ['intakeplan', 'intakegoal', 'autocontinue', 'confirm'].map(kind => ({ id: `${kind}:1`, kind, projectId: w.id, here: true, options: [{ id: 'approve' }] }));
  const picked = () => w.engine.quietLoopCandidates(w.get(), items).map(i => i.kind);
  assert.equal(picked().length, 4);
  w.store.update('projects', w.id, p => { p.userPause = { at: 1 }; });
  assert.deepEqual(picked(), ['confirm']);
});

test('a project paused before this change stays paused when its paused goal is stopped', async t => {
  const w = await world(t);
  w.engine.pauseProject(w.id);w.store.update('projects', w.id, p => { delete p.userPause; });
  w.engine.change('going', 'stop');
  assert.ok(w.get().userPause);await w.auto();assert.equal(w.runs().length, 1);
});

test('resuming the paused goal itself lifts the project pause; a role change pause does not set it', async t => {
  const w = await world(t);
  w.engine.pauseProject(w.id);w.engine.resumeGoalFromProjectPause('going');assert.equal(w.get().userPause, undefined);
  w.engine.pauseProject(w.id, { hold: false });assert.equal(w.get().userPause, undefined);
});

// 배포 전 리뷰(2026-11-30): 일시정지 중에 역할을 바꾸면 재개를 누르지 않아도 풀렸다.
const roleChangeResuming = (w, extra = {}) => w.store.update('projects', w.id, p => { p.roleChange = { id: 'rc', status: 'resuming', requestedAt: 1, request: {}, runIds: ['going'], reason: null, leadSummary: null, summaryTried: true, results: [], ...extra }; });
test('a role change made while the project is paused leaves it paused', async t => {
  const w = await world(t);
  w.engine.pauseProject(w.id);roleChangeResuming(w, { pausedRunIds: [] });
  await w.engine.advanceRoleChange(w.id);
  assert.equal(w.get().roleChange.status, 'done');
  assert.equal(w.store.get('runs', 'going').status, 'paused');assert.ok(w.get().userPause);
});

test('Pause pressed while a role change is going on holds: the change does not resume the goals it paused', async t => {
  const w = await world(t);
  w.engine.pauseProject(w.id, { hold: false });roleChangeResuming(w, { pausedRunIds: ['going'] });
  w.engine.pauseProject(w.id);assert.ok(w.get().userPause);
  await w.engine.advanceRoleChange(w.id);
  assert.equal(w.store.get('runs', 'going').status, 'paused');assert.ok(w.get().userPause);
  w.engine.resumeProject(w.id);assert.equal(w.store.get('runs', 'going').status, 'awaiting_user');
});

test('a role change resumes only the goals it paused itself', async t => {
  const w = await world(t);
  w.engine.pauseProject(w.id, { hold: false });roleChangeResuming(w, { pausedRunIds: [] });
  await w.engine.advanceRoleChange(w.id);
  assert.equal(w.store.get('runs', 'going').status, 'paused', 'someone else paused it');
  roleChangeResuming(w, { pausedRunIds: ['going'] });
  await w.engine.advanceRoleChange(w.id);
  assert.equal(w.store.get('runs', 'going').status, 'awaiting_user');
});

test('a project whose only open goal is blocked can be paused, and nothing starts until Resume', async t => {
  const w = await world(t);
  w.store.update('runs', 'going', r => { r.status = 'blocked';r.reason = 'x'; });
  assert.equal(projectPauseSummary({ runs: w.runs(), projects: [w.get()] }, w.id).canPause, true);
  w.engine.pauseProject(w.id);
  assert.ok(w.get().userPause);
  const summary = projectPauseSummary({ runs: w.runs(), projects: [w.get()] }, w.id);
  assert.deepEqual([summary.held, summary.canPause, summary.canResume], [true, false, true]);
  await w.auto();assert.equal(w.runs().length, 1);
  assert.throws(() => w.engine.pauseProject(w.id), /일시정지할/);
  w.engine.resumeProject(w.id);assert.equal(w.get().userPause, undefined);
});
