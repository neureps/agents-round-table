import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';

// 2026-11-30 공개 전: 역할 바꾸기에서 새로 만드는 총괄은 작업이 실행에게 가는 목표라면 읽기 전용이고, 총괄이 직접 작업하는 구성은 파일을 고칠 수 있어야 한다.
const jobs = engine => Promise.all([...engine.running.values()].map(j => j.promise));
const ready = ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(key => ({ id: key, status: 'ready', ...(key === 'installed' ? { detail: '1.0' } : {}) })) });
async function fixture(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-lead-')));
  const store = new Store(), calls = [], adapters = new CliAdapters();
  adapters.diagnose = async input => ready(input);
  adapters.deliver = async (s, d) => { calls.push({ session: s, delivery: d });return { status: 'succeeded', nativeId: s.nativeId || id(), result: '진행 중: 업로드 재현 완료' }; };
  const engine = new Engine(store, { adapters });
  const session = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', role: 'actor', name: 'codex-main' });
  const project = engine.createProject({ name: 'Album' });
  t.after(async () => { await engine.shutdown();store.close();await rm(cwd, { recursive: true, force: true }); });
  const create = () => engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: '업로드 오류 고치기', criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
  const cycle = async (n = 1) => { for (let i = 0; i < n; i++) { await engine.tick();await jobs(engine);await engine.roleJobs?.get(project.id); } };
  return { cwd, store, engine, session, project, calls, create, cycle };
}
async function change(t, { withWorker, reservation }) {
  const f = await fixture(t);
  const worker = withWorker ? await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write', role: 'actor', name: 'worker' }) : null;
  const r = await f.create();
  f.engine.change(r.id, 'pause');
  const run = f.engine.run(r.id);
  if (worker) Object.assign(run, { workerId: worker.id, workerNativeId: worker.nativeId || 'n' });
  if (reservation) run.requiresReservation = true; else delete run.requiresReservation;
  f.store.put('runs', run);
  const saved = f.store.get('projects', f.project.id);
  saved.roles = { preset: withWorker ? 'lead' : 'review', lead: { provider: 'codex', model: null, effort: null }, leadSessionId: f.session.id,
    ...(withWorker ? { worker: { provider: 'codex', model: null, effort: null } } : {}) };
  f.store.put('projects', saved);
  await f.engine.requestRoleChange(f.project.id, { lead: { provider: 'claude', model: 'opus', effort: 'high' } });
  await f.cycle(4);
  const done = f.store.get('projects', f.project.id), after = f.engine.run(r.id), lead = f.engine.session(after.sessionId);
  return { status: done.roleChange.status, reason: done.roleChange.reason, leadChanged: after.sessionId !== f.session.id, leadMode: lead.mode, leadRole: lead.role, leadModel: lead.model,
    workGoesTo: f.engine.workSession(after) === after.sessionId ? 'lead' : 'worker', oldLeadMode: f.engine.session(f.session.id).mode };
}
test('three agents, work goes to the Worker', async t => { const r = await change(t, { withWorker: true, reservation: true });
  assert.equal(r.status, 'done');assert.deepEqual([r.leadChanged, r.leadMode, r.workGoesTo, r.oldLeadMode], [true, 'read-only', 'worker', 'workspace-write']); });
test('older goal shape: a Worker is named but the main agent still gets the work', async t => { const r = await change(t, { withWorker: true, reservation: false });
  assert.equal(r.status, 'done');assert.deepEqual([r.leadChanged, r.leadMode, r.workGoesTo], [true, 'workspace-write', 'lead']); });
test('no Worker: the main agent does the work', async t => { const r = await change(t, { withWorker: false, reservation: true });
  assert.equal(r.status, 'done');assert.deepEqual([r.leadChanged, r.leadMode, r.workGoesTo], [true, 'workspace-write', 'lead']); });
