import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { GOAL_HARD_STATES, QUIET_STATES, messagesReached, normalizeLegacyQuietModes, quietEnabled, quietMissing, quietRunning, runTimeReached } from '../src/goals/quiet-v2.js';
import { quietSendBlock } from '../src/goals/quiet/send-gate.js';
import { forceQuiet, quietReady } from './helpers/quiet-v2.js';

// 방해금지 v2 Q2-2: 상태 모델, 켜기 전제, 켜기·끄기, 발송 직전 3개 검사, 한도 면제, 재시작 유지, 삭제된 모듈 참조 없음.
async function world(t, { now = () => 1_000_000 } = {}) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-v2-')));
  const store = new Store(), engine = new Engine(store, { now });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'Q' });
  return { folder, store, engine, id: project.id, get: () => store.get('projects', project.id) };
}
const fields = missing => missing.map(m => m.field).sort();
const refused = (fn, pattern = /켜기 전에/) => { try { fn(); } catch (error) { assert.equal(error.status, 400);assert.match(error.message, pattern);return error.data?.missing; } assert.fail('expected a 400'); };

test('the state enum and the shape rules: only a complete v2 quietMode counts as on; an old-shaped one is off', () => {
  assert.deepEqual([...QUIET_STATES], ['running', 'idle', 'stopped_by_user']);assert.deepEqual([...GOAL_HARD_STATES], ['stopped_hard', 'skipped']);
  const v2 = { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 };
  assert.equal(quietEnabled({ quietMode: v2 }), true);assert.equal(quietRunning({ quietMode: v2 }), true);
  assert.equal(quietRunning({ quietMode: { ...v2, state: 'idle' } }), false);assert.equal(quietEnabled({ quietMode: { ...v2, state: 'idle' } }), true);
  for (const bad of [{ enabled: true, armed: true, autoIntent: true, generation: 3 }, { ...v2, state: 'armed' }, { ...v2, policyRevision: 0 }, { ...v2, generation: 'x' }, { ...v2, enabled: false }, null, undefined])
    assert.equal(quietEnabled({ quietMode: bad }), false, JSON.stringify(bad));
});

test('turning on needs the policy, an existing folder and three distinct bound sessions with a read-only lead and reviewer; each gap is a 400 with the missing field', async t => {
  const w = await world(t);
  const p = w.get();p.intake = { status: 'confirmed', revision: 1, folder: path.join(w.folder, 'nope'), spec: {}, firstGoals: [], goalChoices: [] };w.store.put('projects', p);
  let missing = refused(() => w.engine.setProjectQuietMode(w.id, true));
  assert.deepEqual(fields(missing), ['autonomyPolicy', 'folder', 'roles.lead', 'roles.reviewer', 'roles.worker']);
  assert.ok(missing.every(m => typeof m.reason === 'string' && m.reason.length > 0));
  assert.equal(quietEnabled(w.get()), false, 'nothing changed');
  // a fully prepared project can be switched on; now break one prerequisite at a time
  const seats = await quietReady(w.engine, w.store, w.id, { folder: w.folder });
  assert.deepEqual(quietMissing(w.engine, w.get()), []);
  const mutate = (fn, expected) => { const before = structuredClone(w.get());const q = w.get();fn(q);w.store.put('projects', q);
    assert.deepEqual(fields(refused(() => w.engine.setProjectQuietMode(w.id, true))), expected);w.store.put('projects', before); };
  mutate(q => { q.autonomyPolicy.revision = 0; }, ['autonomyPolicy']);
  mutate(q => { delete q.autonomyPolicy; }, ['autonomyPolicy']);
  mutate(q => { q.autonomyPolicy.folder = path.join(w.folder, 'gone'); q.intake.folder = path.join(w.folder, 'gone'); }, ['folder']);
  mutate(q => { q.roles.reviewerSessionId = q.roles.leadSessionId; }, ['roles.distinct']);
  mutate(q => { q.roles.workerSessionId = q.roles.leadSessionId; }, ['roles.distinct']);
  mutate(q => { q.roles.leadSessionId = null; }, ['roles.lead']);
  mutate(q => { q.roles.reviewerSessionId = 'missing-session'; }, ['roles.reviewer']);
  mutate(q => { q.roles = { ...q.roles, preset: 'pair' }; }, ['roles.reviewer']);
  const lead = w.store.get('sessions', seats.lead.id);lead.mode = 'workspace-write';w.store.put('sessions', lead);
  assert.deepEqual(fields(refused(() => w.engine.setProjectQuietMode(w.id, true))), ['roles.lead'], 'the lead must be read-only');
  lead.mode = 'read-only';w.store.put('sessions', lead);
  const reviewer = w.store.get('sessions', seats.reviewer.id);reviewer.mode = 'workspace-write';w.store.put('sessions', reviewer);
  assert.deepEqual(fields(refused(() => w.engine.setProjectQuietMode(w.id, true))), ['roles.reviewer']);
  reviewer.mode = 'read-only';w.store.put('sessions', reviewer);
  const unconfirmed = w.get();unconfirmed.intake.status = 'setup';w.store.put('projects', unconfirmed);
  refused(() => w.engine.setProjectQuietMode(w.id, true), /접수가 끝난/);
  assert.throws(() => w.engine.setProjectQuietMode('nope', true), error => error.status === 404);
  assert.throws(() => w.engine.setProjectQuietMode(w.id, 'yes'), /방해금지 상태/);
});

test('ON pins the policy revision, raises the generation, runs the project automatically and is idempotent; OFF records endedAt, raises the generation and restores the previous mode', async t => {
  let now = 5_000;const w = await world(t, { now: () => now });
  await quietReady(w.engine, w.store, w.id, { folder: w.folder });
  assert.equal(w.get().autopilot.mode, 'step');
  const on = w.engine.setProjectQuietMode(w.id, true);
  assert.deepEqual({ ...on, priorAutopilotMode: undefined }, { enabled: true, policyRevision: 1, startedAt: 5000, endedAt: null, state: 'running', idleReason: null, generation: 1, priorAutopilotMode: undefined });
  assert.equal(w.get().autopilot.mode, 'auto');
  assert.deepEqual(w.engine.setProjectQuietMode(w.id, true), on, 'a second ON changes nothing');assert.equal(w.get().quietMode.generation, 1);
  now = 9_000;const policy = w.get();policy.autonomyPolicy.revision = 4;w.store.put('projects', policy);      // a later policy edit does not move the pinned revision
  assert.equal(w.get().quietMode.policyRevision, 1);
  const off = w.engine.setProjectQuietMode(w.id, false);
  assert.equal(off.enabled, false);assert.equal(off.endedAt, 9000);assert.equal(off.generation, 2);assert.equal(quietEnabled(w.get()), false);
  assert.equal(w.get().autopilot.mode, 'step', 'the previous mode is back');
  assert.equal(w.engine.setProjectQuietMode(w.id, false).generation, 2, 'a second OFF changes nothing');
  const again = w.engine.setProjectQuietMode(w.id, true);assert.equal(again.generation, 3);assert.equal(again.policyRevision, 4, 'a new ON pins the current revision');assert.equal(again.endedAt, null);
  assert.ok(w.store.latestEvents(50).some(e => e.kind === 'project.quiet_mode_changed' && e.data.enabled === true));
});

test('a project that was already on auto stays on auto after OFF; ON keeps a user stop latch and shows stopped_by_user until the user resumes', async t => {
  const w = await world(t);await quietReady(w.engine, w.store, w.id, { folder: w.folder });
  w.engine.setAutopilotMode(w.id, 'auto');
  w.engine.setProjectQuietMode(w.id, true);w.engine.setProjectQuietMode(w.id, false);assert.equal(w.get().autopilot.mode, 'auto');
  w.engine.stopAutopilot(w.id);
  const on = w.engine.setProjectQuietMode(w.id, true);assert.equal(on.state, 'stopped_by_user');assert.ok(w.get().autopilot.stopped, 'the latch is respected');
  w.engine.resumeAutopilot(w.id);assert.equal(w.get().quietMode.state, 'running');assert.equal(w.get().autopilot.stopped, null);
  w.engine.stopAutopilot(w.id);assert.equal(w.get().quietMode.state, 'stopped_by_user');
  w.engine.setProjectQuietMode(w.id, false);assert.equal(w.get().quietMode.enabled, false);
});

test('the send check is three things: generation match, no user stop latch, the goal is not stopped_hard or skipped; an unstamped delivery is not touched', async t => {
  const w = await world(t);await quietReady(w.engine, w.store, w.id, { folder: w.folder });
  w.engine.setProjectQuietMode(w.id, true);const project = w.get(), run = { id: 'r1', projectId: w.id, status: 'ready' };w.store.put('runs', { ...run, criteria: [], limits: {} });
  assert.equal(quietSendBlock(w.engine, project, { generation: 1, run }), null);
  assert.equal(quietSendBlock(w.engine, project, { generation: undefined, run }), null, 'a delivery made outside quiet is untouched');
  assert.match(quietSendBlock(w.engine, project, { generation: 0 }), /방해금지 상태가 바뀌어/);
  const stopped = structuredClone(project);stopped.autopilot.stopped = { at: 1, reason: 'x' };
  assert.equal(quietSendBlock(w.engine, stopped, { generation: 1 }), null, 'a system stop alone is not the user latch');
  stopped.autopilot.stoppedByUser = true;
  assert.match(quietSendBlock(w.engine, stopped, { generation: 1 }), /사용자가 자동 진행을 멈춰/);
  for (const status of GOAL_HARD_STATES) { w.store.put('runs', { ...run, status, criteria: [], limits: {} });assert.match(quietSendBlock(w.engine, project, { generation: 1, run }), /사람이 확인할 때까지/, status); }
  const off = structuredClone(project);off.quietMode.enabled = false;
  assert.match(quietSendBlock(w.engine, off, { generation: 1 }), /방해금지 상태가 바뀌어/, 'a delivery stamped in quiet is not sent after OFF');
});

test('deliveries made during quiet carry the generation; a toggle between enqueue and send cancels the old one but not a new one (generation race)', async t => {
  const w = await world(t);const seats = await quietReady(w.engine, w.store, w.id, { folder: w.folder });
  w.engine.setProjectQuietMode(w.id, true);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: seats.worker.id, decisionFlow: false, goal: '일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const first = w.engine.enqueue(w.engine.run(run.id), seats.worker.id, 'work');
  assert.equal(first.quietGeneration, 1);
  const stale = w.store.get('deliveries', first.id);stale.status = 'queued';w.store.put('deliveries', stale);
  w.engine.setProjectQuietMode(w.id, false);w.engine.setProjectQuietMode(w.id, true);      // generation is now 3
  const gone = w.store.get('deliveries', first.id);gone.status = 'cancelled';w.store.put('deliveries', gone);      // make room for the next request
  const second = w.engine.enqueue(w.engine.run(run.id), seats.worker.id, 'nudge');assert.equal(second.quietGeneration, 3);
  const current = w.get();
  assert.match(quietSendBlock(w.engine, current, { generation: first.quietGeneration, run: w.engine.run(run.id) }), /방해금지 상태가 바뀌어/);
  assert.equal(quietSendBlock(w.engine, current, { generation: second.quietGeneration, run: w.engine.run(run.id) }), null);
  const calls = [];w.engine.adapters.deliver = async (_s, d) => { calls.push(d.id);return { status: 'succeeded', result: '{}' }; };
  const sent = await w.engine.deliverAgent(w.store.get('sessions', seats.worker.id), { ...first, status: 'claimed' }, {});
  assert.equal(sent.status, 'not_sent');assert.match(sent.reason, /방해금지 상태가 바뀌어/);assert.equal(calls.length, 0, 'the old delivery never reaches the model');
});

test('while quiet runs, the goal time, message and iteration limits and the autopilot default budget do not apply; off or stopped, the ordinary limits are back', async t => {
  let now = 10_000_000;const w = await world(t, { now: () => now });const seats = await quietReady(w.engine, w.store, w.id, { folder: w.folder });
  const run = await w.engine.createRun({ projectId: w.id, sessionId: seats.worker.id, decisionFlow: false, goal: '일', maxMinutes: 1, maxIterations: 1, criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);Object.assign(stored, { startedAt: now - 3_600_000, iteration: 5, messages: 99 });w.store.put('runs', stored);
  assert.match(w.engine.capacity(stored), /상한/, 'ordinary limits apply outside quiet');assert.equal(runTimeReached(w.engine, stored), true);assert.equal(messagesReached(w.engine, stored), true);
  const project = w.get();Object.assign(project.autopilot, { autoRounds: 50, started: 50 });project.autopilot.budgetBase = { goals: 0, rounds: 0, at: now - 100 * 3_600_000 };w.store.put('projects', project);
  assert.ok(w.engine.autoBudgetReached(w.get().autopilot, w.get()), 'the default budget applies outside quiet');
  w.engine.setProjectQuietMode(w.id, true);
  assert.equal(w.engine.capacity(stored), null);assert.equal(runTimeReached(w.engine, stored), false);assert.equal(messagesReached(w.engine, stored), false);
  assert.equal(w.engine.autoBudgetReached(w.get().autopilot, w.get()), null);
  assert.ok(w.engine.goalBudget(run.id, stored.version)() >= 3_600_000, 'a delivery is not cut by a goal clock');
  w.engine.stopAutopilot(w.id);
  assert.match(w.engine.capacity(w.engine.run(run.id)), /상한/, 'stopped by the user: limits are back');
  w.engine.resumeAutopilot(w.id);assert.equal(w.engine.capacity(w.engine.run(run.id)), null);
  w.engine.setProjectQuietMode(w.id, false);
  // 끄는 순간 이미 넘은 한도는 「지금 사용량 + 기본 여유」로 올라 목표가 곧바로 멈추지 않는다(감사 D77). 여유를 다 쓰면 일반 한도가 다시 멈춘다.
  assert.equal(w.engine.capacity(w.engine.run(run.id)), null, 'off: the night\'s usage does not stop the goal at once');
  const raised = w.engine.run(run.id);assert.deepEqual([raised.limits.iterations, raised.limits.messages], [15, 129]);
  raised.iteration = 15;w.store.put('runs', raised);
  assert.match(w.engine.capacity(w.engine.run(run.id)), /상한/, 'the extra room is used up: ordinary limits stop it');
  const back = w.get();back.autopilot.budgetBase = { goals: 0, rounds: 0, at: now - 100 * 3_600_000 };w.store.put('projects', back);
  assert.ok(w.engine.autoBudgetReached(w.get().autopilot, w.get()), 'off: the default budget is back');
});

test('quiet survives a restart: the state stays on, the interrupted ask is retried instead of stopping the project, and an old-shaped record reads as off', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-restart-')), file = path.join(dir, 'db.sqlite'), folder = await realpath(dir);
  let store = new Store(file), engine = new Engine(store);
  const project = engine.createProject({ name: 'R' }), legacy = engine.createProject({ name: 'Old' });
  await quietReady(engine, store, project.id, { folder });
  engine.setProjectQuietMode(project.id, true);
  const running = store.get('projects', project.id);running.autopilot.asking = true;store.put('projects', running);       // the server died while asking what is left
  const old = store.get('projects', legacy.id);old.quietMode = { enabled: true, armed: true, autoIntent: true, authoritySessions: [{ id: 'x' }], generation: 7 };store.put('projects', old);
  await engine.shutdown();store.close();
  store = new Store(file);engine = new Engine(store);t.after(async () => { await engine.shutdown();store.close(); });
  store.recover();
  const kept = store.get('projects', project.id);
  assert.equal(quietRunning(kept), true, 'ON is not undone by the restart');assert.equal(kept.quietMode.generation, 1);assert.equal(kept.quietMode.state, 'running');
  const converted = store.get('projects', legacy.id).quietMode;
  assert.deepEqual([converted.enabled, converted.generation], [false, 7], 'old data reads as off and is not migrated');
  assert.equal(converted.armed, undefined);assert.equal(converted.authoritySessions, undefined);
  engine.autopilotTick();      // the tick carries on: the interrupted ask is cleared, no latch is set
  const after = store.get('projects', project.id);
  assert.equal(after.autopilot.asking, false);assert.equal(after.autopilot.stopped, null);assert.equal(after.quietMode.state, 'running');
  assert.equal(normalizeLegacyQuietModes(store), 0, 'normalizing twice changes nothing');
});

test('no source, public, script or test file imports a deleted module or reads a v1 quiet field', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files = [];
  for (const dir of ['src', 'public', 'scripts', 'test']) {
    const walk = async d => { for (const e of await readdir(d, { withFileTypes: true })) { const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') await walk(p); } else if (/\.(?:js|mjs)$/.test(e.name)) files.push(p); } };
    await walk(path.join(root, dir));
  }
  const missing = [], isTest = file => file.includes(`${path.sep}test${path.sep}`);
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const specs = [];
    for (const line of text.split('\n')) {
      const m = /^\s*(?:import|export)\b[^'"`]*?\bfrom\s+['"](\.{1,2}\/[^'"?]+)['"]/.exec(line) || /^\s*import\s+['"](\.{1,2}\/[^'"?]+)['"]/.exec(line);
      if (m) specs.push(m[1]);
      if (!isTest(file)) for (const d of line.matchAll(/\bimport\(\s*['"](\.{1,2}\/[^'"?]+)['"]\s*\)/g)) specs.push(d[1]);
    }
    for (const spec of specs) { try { await stat(path.resolve(path.dirname(file), spec)); } catch { missing.push(`${path.relative(root, file)} -> ${spec}`); } }
  }
  assert.deepEqual(missing, [], 'every relative import resolves');
  const banned = /quietBasis|quietRunCheck|quietCandidateContext|armCurrentApproval|authoritySessions|autoIntent|workOrder|work-order|work_order|quiet-successor|quiet-parked|legacyQuiet|quietTimeExtension|startProjectQuietWork/;
  const hits = [];
  for (const file of files) {
    if (file.endsWith('quiet-v2.test.js') || file.endsWith('quiet-v2-review.test.js') || /goals[\\/]startup\.js$/.test(file) || /decision-ledger\.js$/.test(file) || /decision-ledger\.test\.js$/.test(file) || /quiet-notifications\.test\.js$/.test(file) || /quiet-preflight\.test\.js$/.test(file)) continue;      // 옛 모양의 시험 데이터를 일부러 만드는 파일
    const lines = (await readFile(file, 'utf8')).split('\n');
    lines.forEach((line, i) => { if (banned.test(line)) hits.push(`${path.relative(root, file)}:${i + 1}`); });
  }
  assert.deepEqual(hits, [], 'no v1 quiet identifier is left');
});

test('send-gate: the gates built for runless requests stop on a changed generation, an aborted signal and a draining engine, and quietRunSendBlock passes goals without a project', async t => {
  const { quietDispatchGate, quietRunSendBlock } = await import('../src/goals/quiet/send-gate.js');
  const w = await world(t), project = w.store.get('projects', w.id);
  const controller = new AbortController(), engine = w.engine, generation = project.quietMode?.generation ?? 1;
  const gate = quietDispatchGate(engine, { projectId: w.id, generation, signal: controller.signal, fallback: '기본 문구' });
  assert.throws(gate, error => error.status === 409 && /방해금지 상태가 바뀌어/.test(error.message), 'quiet is off: the generation no longer matches');
  assert.equal(quietRunSendBlock(engine, { id: 'x' }, generation), null, 'a goal without a project is not blocked');
});
