import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { quietEnabled } from '../src/goals/quiet-v2.js';
import { quietSendBlock } from '../src/goals/quiet/send-gate.js';
import { quietReady } from './helpers/quiet-v2.js';

// Q2-2 리뷰 수정(R1~R3, N1~N5): 재현 테스트.
async function world(t, { now = () => 2_000_000 } = {}) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-rev-')));
  const store = new Store(), engine = new Engine(store, { now });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'R' });
  const seats = await quietReady(engine, store, project.id, { folder });
  return { folder, store, engine, id: project.id, seats, get: () => store.get('projects', project.id) };
}
const goal = (w, extra = {}) => w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '일', criteria: [{ id: 'c', label: '확인', type: 'actor' }], ...extra });

test('R1: a delivery cancelled at claim by the send check parks its goal as paused (with the reason), releases the reservation and records an event', async t => {
  const w = await world(t);w.engine.setProjectQuietMode(w.id, true);
  const run = await goal(w);const stored = w.engine.run(run.id);Object.assign(stored, { status: 'waiting_result', startedAt: w.engine.now(), requiresReservation: true, reservationSkipped: false });w.store.put('runs', stored);
  let cancelled = 0;w.engine.resources = { cancel: r => { cancelled++;assert.equal(r.id, run.id); }, ready: () => true, loading: () => false, stage: () => 'ready', sharedRegistered: () => 0, pump: async () => {} };
  const delivery = { id: 'd-old', runId: run.id, projectId: w.id, version: stored.version, sessionId: w.seats.worker.id, instance: w.store.get('sessions', w.seats.worker.id).instance, kind: 'work',
    status: 'queued', createdAt: 1, attempts: [], result: null, quietGeneration: 99 };      // stamped in a generation that is gone
  w.store.put('deliveries', delivery);
  await w.engine.dispatch('d-old').catch(() => {});
  const d = w.store.get('deliveries', 'd-old'), r = w.engine.run(run.id);
  assert.equal(d.status, 'cancelled');assert.match(d.reason, /방해금지 상태가 바뀌어/);
  assert.equal(r.status, 'paused', 'the goal does not stay in waiting_result forever');assert.match(r.reason, /방해금지 상태가 바뀌어.*재개/);
  assert.equal(cancelled, 1, 'the hardware reservation is released');
  assert.ok(w.store.latestEvents(100).some(e => e.kind === 'run.send_blocked' && e.data.runId === run.id && e.data.deliveryId === 'd-old'));
  assert.doesNotThrow(() => w.engine.change(run.id, 'resume'), 'the user can resume it');
});

test('R2: only a user stop is the latch; a system stop makes quiet idle with the reason, the send check ignores it, and resume brings the state back', async t => {
  const w = await world(t);w.engine.setProjectQuietMode(w.id, true);
  const sysStop = w.get();w.engine.autoStopNow(sysStop, '같은 목표가 두 번 연속 실행돼 멈춤', 'stopped-by-repeat');
  w.engine.autopilotTick();
  let project = w.get();
  assert.equal(project.quietMode.state, 'idle');assert.match(project.quietMode.idleReason, /같은 목표가 두 번/);assert.equal(project.autopilot.stoppedByUser, undefined);
  assert.equal(quietSendBlock(w.engine, project, { generation: project.quietMode.generation }), null, 'a system stop does not block sends');
  w.engine.resumeAutopilot(w.id);project = w.get();assert.equal(project.quietMode.state, 'running');assert.equal(project.quietMode.idleReason, null);
  w.engine.stopAutopilot(w.id);project = w.get();
  assert.equal(project.quietMode.state, 'stopped_by_user');assert.equal(project.autopilot.stoppedByUser, true);
  assert.match(quietSendBlock(w.engine, project, { generation: project.quietMode.generation }), /사용자가 자동 진행을 멈춰/);
  w.engine.resumeAutopilot(w.id);project = w.get();assert.equal(project.quietMode.state, 'running');assert.equal(project.autopilot.stoppedByUser, undefined);assert.equal(project.autopilot.stopped, null);
  // three failures in a row (autopilotFail) is also a system stop
  const failing = w.get();failing.autopilot.stopped = { at: 1, reason: '자동 진행이 3번 연속 실패했습니다', hint: 'h' };w.store.put('projects', failing);
  w.engine.autopilotTick();assert.equal(w.get().quietMode.state, 'idle');
});

test('R3: old v1 runless uncertain deliveries are closed on recovery so resume is not refused for ever; ordinary runless uncertain rules are untouched', async t => {
  const w = await world(t);
  const make = (id, kind, extra = {}) => w.store.put('deliveries', { id, runId: null, projectId: w.id, kind, status: 'uncertain', createdAt: 1, version: 0, sessionId: 's', attempts: [], ...extra });
  make('wo1', 'work_order_review');make('wo2', 'work_order_scope_review');make('an2', 'autopilot_next');make('in1', 'intake');
  const stopped = w.get();stopped.autopilot.stopped = { at: 1, reason: 'x', hint: 'h' };w.store.put('projects', stopped);
  assert.throws(() => w.engine.resumeAutopilot(w.id), /불확실한 전달/, 'before recovery these block resume');
  w.store.recover();
  for (const id of ['wo1', 'wo2']) { const d = w.store.get('deliveries', id);assert.equal(d.status, 'abandoned', id);assert.match(d.reason, /방해금지 v1 제거로 닫음/); }
  for (const id of ['an2', 'in1']) assert.equal(w.store.get('deliveries', id).status, 'uncertain', `${id}: the ordinary runless uncertain rule is untouched`);
});

test('N1: the goal budget re-checks the quiet exemption on every call, not once when it was made', async t => {
  let now = 5_000_000;const w = await world(t, { now: () => now });
  const run = await goal(w, { maxMinutes: 1 });const stored = w.engine.run(run.id);stored.startedAt = now - 30_000;w.store.put('runs', stored);
  const budget = w.engine.goalBudget(run.id, stored.version);
  assert.ok(budget() > 0 && budget() <= 30_000, 'ordinary: the goal clock applies');
  w.engine.setProjectQuietMode(w.id, true);
  assert.ok(budget() >= 3_600_000, 'quiet turned on after the budget was made: the clock no longer cuts a delivery');
  const quietBudget = w.engine.goalBudget(run.id, stored.version);assert.ok(quietBudget() >= 3_600_000);
  w.engine.setProjectQuietMode(w.id, false);
  assert.ok(quietBudget() <= 3_600_000 * 24 && quietBudget() < 3_600_000, 'quiet turned off after a quiet budget was made: ordinary limits are back');
});

test('N3: while quiet is on the mode cannot be changed back to step', async t => {
  const w = await world(t);w.engine.setProjectQuietMode(w.id, true);
  assert.throws(() => w.engine.setAutopilotMode(w.id, 'step'), error => error.status === 409 && /방해금지를 끄고 바꾸세요/.test(error.message));
  assert.equal(w.get().autopilot.mode, 'auto');
  assert.doesNotThrow(() => w.engine.setAutopilotMode(w.id, 'auto'));
  w.engine.setProjectQuietMode(w.id, false);assert.doesNotThrow(() => w.engine.setAutopilotMode(w.id, 'step'));
});

test('N5: an old parked goal is moved to paused with a reason on recovery and the parked guard is gone', async t => {
  const w = await world(t);const run = await goal(w);const stored = w.engine.run(run.id);stored.status = 'parked';stored.reason = '보류';w.store.put('runs', stored);
  w.store.recover();
  const after = w.engine.run(run.id);assert.equal(after.status, 'paused');assert.match(after.reason, /방해금지 v1 제거/);
  const { readFile } = await import('node:fs/promises');
  assert.equal(/parked/.test(await readFile(path.resolve(import.meta.dirname, '../src/goals/continuation.js'), 'utf8')), false);
});

test('N2: a pair team gets its own reason; the roles dialog can add an independent reviewer to an idle pair project; a configured-but-unbound lead team can turn quiet on', async t => {
  const w = await world(t);
  const pairProject = w.get();pairProject.roles.preset = 'pair';delete pairProject.roles.reviewerSessionId;delete pairProject.roles.reviewer;w.store.put('projects', pairProject);
  const reason = w.engine.quietPrerequisites(w.id).find(m => m.field === 'roles.reviewer');
  assert.match(reason.reason, /두 명 팀이라 별도 리뷰가 필요합니다/);
  const { renderRolesForm, rolesPayload } = await import('../public/views/render-roles.js');
  const catalog = { codex: { status: 'ready', models: [{ id: 'm1', label: 'M1' }], efforts: ['high'], defaults: {} }, claude: { models: [], efforts: [], defaults: {} }, gemini: { models: [], efforts: [], defaults: {}, noEffort: true } };
  const info = { idleConfig: true, project: { roles: { preset: 'pair', worker: { provider: 'codex' } } } };
  assert.match(renderRolesForm({ catalog, sel: { lead: { provider: 'codex', model: 'm1' }, worker: { provider: 'codex', model: 'm1' }, reviewer: null }, info }), /독립 리뷰 추가/);
  assert.doesNotMatch(renderRolesForm({ catalog, sel: { lead: { provider: 'codex', model: 'm1' }, worker: null, reviewer: null }, info: { idleConfig: true, project: { roles: { preset: 'lead', worker: { provider: 'codex' }, reviewer: { provider: 'codex' } } } } }), /독립 리뷰 추가/);
  assert.deepEqual(rolesPayload({ lead: { provider: 'codex', model: 'm1', effort: 'high' }, worker: { provider: 'codex', model: 'm1' }, reviewer: { provider: 'codex', model: 'm1', effort: 'high' } }, { idleConfig: true }).reviewer, { provider: 'codex', model: 'm1', effort: 'high' });
  // the server side: an idle pair project becomes a three-role team
  const { hash } = await import('../src/core/util.js');
  const project = w.get();const lead = w.store.get('sessions', project.roles.leadSessionId);
  project.roles = { preset: 'pair', lead: { provider: 'codex', model: lead.model ?? null, effort: lead.effort ?? null }, worker: { provider: 'codex', model: null, effort: null }, leadSessionId: lead.id };
  project.intake.lead = { ...project.roles.lead, sessionId: lead.id };w.store.put('projects', project);
  Object.assign(lead, { transport: 'managed', interface: 'cli', role: 'coordinator', mode: 'read-only', model: 'gpt-6-sol', effort: 'high' });w.store.put('sessions', lead);
  const withModel = w.get();withModel.roles.lead = { provider: 'codex', model: 'gpt-6-sol', effort: 'high' };withModel.intake.lead = { ...withModel.roles.lead, sessionId: lead.id };w.store.put('projects', withModel);
  w.engine.detectAgents = async () => [{ provider: 'codex', usable: true }];
  const before = w.get();const expectedVersion = hash(JSON.stringify([before.roles, before.intake.lead, before.intake.revision]));
  await w.engine.updateIdleProjectRoles(w.id, { confirm: true, expectedVersion, lead: before.roles.lead, worker: before.roles.worker, reviewer: { provider: 'codex', model: null, effort: null } });
  const after = w.get();assert.equal(after.roles.preset, 'lead');assert.equal(after.roles.reviewer.provider, 'codex');assert.equal(after.roles.leadSessionId, lead.id);
  assert.deepEqual(w.engine.quietPrerequisites(w.id).filter(m => m.field.startsWith('roles')), [], 'the lead team is configured: the unbound worker and reviewer are made at the first goal start');
});

// 결함 D18: 방해금지 v1의 quietAuthorization 필드가 코드에 남아 있었다(v1 제거 뒤 이 필드를 쓰는 곳이 없다).
test('D18: no source file still reads the v1 field quietAuthorization', async () => {
  const { execFileSync } = await import('node:child_process');
  let found = '';
  try { found = execFileSync('git', ['grep', '-n', 'quietAuthorization', '--', 'src', 'public', 'scripts'], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' }); } catch { /* git grep exits 1 when nothing is found */ }
  assert.equal(found, '');
});
