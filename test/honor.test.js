import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { Timetable } from '../src/hardware/timetable.js';
import { saveSettings } from '../src/hardware/shared-hardware.js';
import { id } from '../src/core/util.js';
import { planOf } from '../src/hardware/honor/lifecycle.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

const MIN = 60000, GIB = 1073741824;
const inventory = async () => ({ resources: [{ localId: 'virtual-cpu', kind: 'cpu', name: 'Virtual slot', details: { cores: 1 } }], observations: {} });
// The agent says it started and the goal waits (blocked, not ended): its reservation stays in_use.
const startedBlocked = reservation => ({ status: 'succeeded', result: JSON.stringify({ criteria: [{ id: 'task', passed: false, reason: 'job running' }], blocked: true, summary: 'job running', timetable: { reservationId: reservation.id, event: 'started' } }) });
const verdict = (passed, tt) => JSON.stringify({ criteria: [{ id: 'task', passed, reason: 'reported' }], ...(tt ? { timetable: tt } : {}) });

// Two agents on this (host) device share one real GPU that lives on another device. Replies are scripted per request kind.
async function fixture(t, script = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-honor-'))), store = new Store(), calls = [];
  let clock = 1760000000000, release; const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());            // registered first: a reply that "never comes" is released before the engine shuts down
  const controller = new TaskResourceController({ store, nodeId: 'host-node', inventory: script.inventory || inventory, now: () => clock });
  await controller.initialize().catch(error => { if (!script.inventory) throw error; }); controller.configure({ enabled: true, hostNodeId: 'host-node' });
  const wsl = { kind: 'agent', nodeId: 'wsl-node', sessionId: 'native-wsl' };
  const gpu = controller.scheduler.register(wsl, { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB, vendor: 'NVIDIA', backend: 'cuda' } });
  if (!script.noShare) controller.sharedHardware.share(gpu.id, true, 'host');
  if (script.offline) controller.scheduler.setOnline(wsl, gpu.id, false);
  const adapters = new CliAdapters(); adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  const plan = { scope: 'honor', resourceIds: [gpu.id], purpose: 'Train the model', startAt: clock, durationMs: 30 * MIN, ...(script.plan || {}) };
  const natives = new Map();       // every reply of one agent reports the same native ID, as a real agent does
  adapters.deliver = async (s, d) => {
    calls.push({ session: s, delivery: d });
    const nativeId = s.nativeId || natives.get(s.id) || natives.set(s.id, id()).get(s.id);
    if (d.kind === 'resource_plan') return { status: 'succeeded', nativeId, result: JSON.stringify({ criteria: [], resourcePlan: plan }) };
    const reservation = controller.scheduler.snapshot().reservations.find(r => d.resourceGate?.reservationIds.includes(r.id));
    const reply = d.kind === 'timetable_confirm' ? script.confirm : script.work;
    const out = reply ? await reply({ session: s, delivery: d, reservation, calls: calls.filter(c => c.delivery.kind === d.kind).length, hold: () => gate }) : null;
    return { ...(out || { status: 'succeeded', result: verdict(true, reservation ? { reservationId: reservation.id, event: 'finished' } : undefined) }), nativeId };
  };
  const engine = new Engine(store, { adapters, resources: controller, now: () => clock });
  const sessions = [await engine.createSession({ provider: 'codex', cwd, mode: 'read-only', name: 'agent-a' }), await engine.createSession({ provider: 'claude', cwd, mode: 'read-only', name: 'agent-b' })];
  t.after(async () => { await engine.shutdown(); store.close(); await rm(cwd, { recursive: true, force: true }); });
  const run = i => engine.createRun({ workMode: 'general', sessionId: sessions[i].id, goal: `Task ${i}`, description: 'Run the training and report. No tools in this test.' });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const ticks = async (n = 1) => { for (let i = 0; i < n; i++) { await engine.tick(); await sleep(40); } };     // without waiting for requests that never finish
  const cycle = async (n = 1) => { for (let i = 0; i < n; i++) { await engine.tick(); await Promise.all([...engine.running.values()].map(j => j.promise)); } };
  const until = async (fn, max = 20) => { for (let i = 0; i < max && !fn(); i++) await cycle(1); };    // wait for a state, not for a number of ticks
  const reservations = () => controller.scheduler.snapshot().reservations;
  const events = kind => store.events(0, 5000).filter(e => e.kind === kind);
  return {
    cwd,
    store,
    engine,
    controller,
    gpu,
    wsl,
    calls,
    sessions,
    run,
    cycle,
    ticks,
    until,
    reservations,
    events,
    advance: ms => { clock += ms; controller.scheduler.setOnline(wsl, gpu.id, true); },
    now: () => clock,
    actorOf: i => controller.actor(engine.session(sessions[i].id)),
    plan
  };
}
const start = (f, run) => f.engine.change(run.id, 'resume');
const body = (f, kind, index = 0) => f.calls.filter(c => c.delivery.kind === kind)[index]?.delivery.body || '';

test('a promise-based plan on another device\'s real GPU is accepted without an executor; unshared, offline, no-duration and managed-turn GPU plans are not', async t => {
  const f = await fixture(t), r = await f.run(0);
  start(f, r);await f.cycle(2);
  const held = f.reservations().find(x => x.mode === 'honor');
  assert.ok(held, 'honor reservation exists');assert.equal(held.resourceId, f.gpu.id);assert.equal(held.verification, 'honor');assert.equal(f.engine.run(r.id).resourcePlan.scope, 'honor');
  assert.match(body(f, 'resource_plan'), /약속 기반 예약\(scope honor\)/);assert.match(body(f, 'resource_plan'), /RTX 3080 Laptop/);
  const cpuId = f.controller.scheduler.snapshot().resources.find(x => x.localId === 'virtual-cpu').id;
  for (const [label, plan, reason] of [['not shared', { resourceIds: [cpuId] }, /공유 하드웨어/], ['no duration', { durationMs: undefined }, /durationMs/], ['managed-turn GPU', { scope: 'managed-turn' }, /담당 기기의 하드웨어|GPU 작업은/]]) {
    const g = await fixture(t, { plan }), run = await g.run(0);
    start(g, run);await g.cycle(3);
    assert.equal(g.engine.run(run.id).status, 'blocked', label);assert.match(g.engine.run(run.id).reason, reason, label);assert.equal(g.reservations().length, 0, label);
  }
  const offline = await fixture(t), run = await offline.run(0);
  offline.controller.scheduler.setOnline(offline.wsl, offline.gpu.id, false);
  start(offline, run);await offline.cycle(3);
  assert.equal(offline.engine.run(run.id).status, 'blocked');assert.match(offline.engine.run(run.id).reason, /온라인/);
});

test('start notice, finish notice, one confirmation question, confirmed return, and the next agent is told it may start', async t => {
  const seen = [];                                                      // what the hub knew at each work request (the agent's own start notice applied or not)
  let works = 0;
  const f = await fixture(
    t,
    {
      work: async ({ reservation, delivery }) => {
        seen.push({ run: delivery.runId, state: reservation.honor?.state });
        works++;
        return {
          status: 'succeeded',
          result: works === 1
            ? verdict(false, { reservationId: reservation.id, event: 'started' })
            : verdict(true, { reservationId: reservation.id, event: 'finished' })
        };
      },
      confirm: async ({ delivery }) => ({
        status: 'succeeded',
        result: JSON.stringify({ timetable: { reservationId: delivery.timetable.reservationIds[0], event: 'confirmed' } })
      })
    }
  );
  const first = await f.run(0), second = await f.run(1);
  start(f, first);await f.until(() => f.reservations().some(x => x.mode === 'honor'));      // 부하가 커도 첫 예약이 먼저 잡히도록 두 번째 목표는 그 뒤에 시작한다
  start(f, second);await f.until(() => f.engine.run(first.id).status === 'completed' && f.engine.run(second.id).status === 'completed', 60);await f.cycle(2);
  const notice = body(f, 'work');
  assert.match(notice, /\[공유 하드웨어 사용 허가 · 약속 기반\]/);assert.match(notice, /RTX 3080 Laptop/);assert.match(notice, /구간 \[/);assert.match(notice, /KST/);assert.match(notice, /"event":"started"/);assert.match(notice, /"event":"finished"/);
  const [a, b] = f.reservations().filter(x => x.mode === 'honor').sort((x, y) => x.sequence - y.sequence);
  assert.equal(seen[0].state, 'granted', 'the first request is sent as soon as the reservation is granted');
  assert.equal(seen[1].state, 'in_use', 'the start notice of the first reply made it in_use before the follow-up request continued under it');
  assert.equal(f.events('timetable.started').length, 1);assert.equal(f.engine.run(first.id).status, 'completed');
  const asked = id => f.calls.filter(c => c.delivery.kind === 'timetable_confirm' && c.delivery.timetable.reservationIds.includes(id)).length;
  assert.equal(asked(a.id), 1, 'exactly one confirmation question per finish, never repeated');
  await f.cycle(3);assert.equal(asked(a.id), 1);assert.equal(asked(b.id), 1, 'each reservation is asked once');
  const question = f.calls.find(c => c.delivery.kind === 'timetable_confirm' && c.delivery.timetable.reservationIds.includes(a.id)).delivery.body;
  assert.match(question, /정말 끝났는지/);assert.match(question, /"event":"confirmed"/);assert.match(question, /"event":"still_running"/);assert.doesNotMatch(question, /프로젝트 최신 인계/);
  assert.equal(f.engine.run(first.id).messages, f.calls.filter(c => ['work', 'resource_plan'].includes(c.delivery.kind) && c.delivery.runId === first.id).length, 'the confirmation is not a work message');
  assert.equal(a.status, 'completed');assert.equal(a.honor.state, 'finished');assert.equal(a.honor.releasedBy, 'agent');
  assert.deepEqual(['timetable.started', 'timetable.finish_reported', 'timetable.confirm_requested', 'timetable.confirmed'].map(k => f.events(k).length), [1, 2, 2, 2], 'one start notice, and one finish/question/confirmation for each of the two reservations');
  for (const r of [a,
    b]) {      // the events carry the first 8 characters of the question's askId so the question and its confirmation can be matched afterwards
    const question = f.calls.find(c => c.delivery.kind === 'timetable_confirm' && c.delivery.timetable.reservationIds.includes(r.id));
    const sentAsk = question.delivery.timetable.askId.slice(0, 8);
    const of = kind => f.events(kind).find(e => e.data.reservationId === r.id).data.askId;
    assert.match(sentAsk, /^[\w-]{8}$/);assert.equal(of('timetable.confirm_requested'), sentAsk);assert.equal(of('timetable.confirmed'), sentAsk);
  }
  assert.ok(b.createdAt <= a.honor.confirmedAt && b.grantedAt >= a.honor.confirmedAt, 'the second reservation waited and was granted only when the first was returned');
  assert.equal(b.handoff.by, 'agent');assert.equal(b.handoff.fromReservationId, a.id);
  const text = f.calls.find(c => c.delivery.kind === 'work' && c.delivery.runId === second.id)?.delivery.body || '';
  assert.match(text, /반납 확인됐습니다\. 지금 시작할 수 있습니다/);assert.match(text, new RegExp(a.id.slice(0, 8)));
});

test('still_running keeps the hardware held and records why; the number of questions is capped and an exhausted cap waits for the user', async t => {
  const answers = [];
  const f = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation),
    confirm: async ({ delivery }) => ({ status: 'succeeded', nativeId: id(), result: JSON.stringify({ timetable: { reservationId: delivery.timetable.reservationIds[0], event: 'still_running', reason: 'job still saving checkpoints' } }) }) });
  const r = await f.run(0);start(f, r);await f.cycle(3);
  const key = f.reservations().find(x => x.mode === 'honor').id, actor = f.actorOf(0), asks = () => f.calls.filter(c => c.delivery.kind === 'timetable_confirm').length;
  for (let round = 1; round <= 3; round++) {
    f.controller.scheduler.honorEvent(actor, key, 'finish_reported');     // a later reply announces the finish again
    await f.cycle(2);
    assert.equal(asks(), round, `question ${round}`);
    const held = f.reservations().find(x => x.id === key);assert.equal(held.honor.state, 'in_use');assert.equal(held.status, 'running');assert.equal(held.honor.stillRunningReason, 'job still saving checkpoints');
    f.advance(6 * MIN);
  }
  assert.equal(f.events('timetable.still_running').length, 3);
  f.controller.scheduler.honorEvent(actor, key, 'finish_reported');await f.cycle(2);
  assert.equal(asks(), 3, 'no fourth question');assert.equal(f.reservations().find(x => x.id === key).honor.state, 'unconfirmed');assert.match(f.reservations().find(x => x.id === key).honor.unconfirmedReason, /상한/);
  assert.equal(answers.length, 0);
});

test('a question is not sent while the agent is busy or too soon after the last one; it goes out when the agent is idle', async t => {
  const f = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation) });
  const r = await f.run(0);start(f, r);await f.cycle(3);
  const key = f.reservations().find(x => x.mode === 'honor').id, session = f.engine.session(f.sessions[0].id);
  f.store.put('sessions', { ...session, state: 'working' });
  f.controller.scheduler.honorEvent(f.actorOf(0), key, 'finish_reported');await f.cycle(3);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'timetable_confirm').length, 0, 'deferred while the agent is working');
  assert.equal(f.reservations().find(x => x.id === key).honor.state, 'finishing');
  f.store.put('sessions', { ...f.engine.session(f.sessions[0].id), state: 'idle' });await f.cycle(2);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'timetable_confirm').length, 1, 'asked as soon as the agent is idle');
});

test('no answer, an uncertain question or an unreadable answer leaves the reservation unconfirmed, promotes nobody, and only the user can release it', async t => {
  const f = await fixture(
    t,
    {
      work: async ({ reservation }) => ({ status: 'succeeded', nativeId: id(), result: verdict(true, { reservationId: reservation.id, event: 'finished' }) }),
      confirm: async () => ({ status: 'uncertain', reason: 'the agent did not answer in time' })
    }
  );
  const first = await f.run(0), second = await f.run(1);
  start(f, first);await f.cycle(3);start(f, second);await f.cycle(3);
  const held = f.reservations().find(x => x.mode === 'honor' && x.honor?.state === 'unconfirmed');
  assert.ok(held, 'unconfirmed');assert.match(held.honor.unconfirmedReason, /did not answer/);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'timetable_confirm').length, 1, 'an uncertain question is never resent');
  f.advance(25 * MIN);await f.cycle(3);
  assert.equal(f.reservations().find(x => x.id === held.id).status, 'running', 'no automatic return, however long it takes');
  assert.equal(f.reservations().filter(x => x.mode === 'honor' && x.status === 'queued').length, 1, 'no automatic promotion');
  assert.equal(f.events('timetable.unconfirmed').length, 1);
  await assert.rejects(async () => f.controller.timetable.releaseReservation('missing'), /찾을 수 없/);
  const released = f.controller.timetable.releaseReservation(held.id);
  assert.equal(released.status, 'completed');assert.equal(released.honor.releasedBy, 'user');assert.equal(f.events('timetable.user_released').length, 1);
  await f.cycle(3);
  const text = f.calls.filter(c => c.delivery.kind === 'work' && c.delivery.runId === second.id)[0]?.delivery.body || '';
  assert.match(text, /사용자 확인으로 반납됐습니다\(에이전트 확인 없음\)/);assert.match(text, /시작하기 전에 확인하세요/);
  assert.throws(() => f.controller.timetable.releaseReservation(held.id), /사용 중인 약속 기반 예약만/);
});

test('the user cannot release a reservation that is simply in use; an unanswered confirmation window ends as unconfirmed on its own', async t => {
  const f = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation) });
  const r = await f.run(0);start(f, r);await f.cycle(3);
  const key = f.reservations().find(x => x.mode === 'honor').id;
  assert.throws(() => f.controller.timetable.releaseReservation(key), /반납 확인 대기·구간 초과/);
  f.store.put('sessions', { ...f.engine.session(f.sessions[0].id), state: 'working' });   // the question cannot be delivered
  f.controller.scheduler.honorEvent(f.actorOf(0), key, 'finish_reported');
  f.advance(6 * MIN);f.controller.scheduler.tick();
  const held = f.reservations().find(x => x.id === key);assert.equal(held.honor.state, 'unconfirmed');assert.match(held.honor.unconfirmedReason, /시간 안에/);assert.equal(held.status, 'running');
});

test('late start and overrun are flags only: the reservation stays held, the next one keeps waiting, events fire once, and a silent device is flagged', async t => {
  const f = await fixture(t, { work: async ({ hold }) => hold() });                      // the agent never replies (until the test ends)
  const first = await f.run(0), second = await f.run(1);
  start(f, first);await f.ticks(4);start(f, second);await f.ticks(3);
  const key = f.reservations().find(x => x.mode === 'honor' && x.status === 'running').id;
  const view = () => Timetable.view(f.controller.scheduler.snapshot(), f.now(), { staleMs: 45000 }).hardware.find(h => h.name === 'RTX 3080 Laptop').entries.find(e => e.id === key);
  assert.equal(view().phase, 'granted');assert.deepEqual(view().flags, []);assert.equal(view().verification, 'honor');
  f.advance(11 * MIN);f.controller.scheduler.tick();f.controller.scheduler.tick();
  assert.deepEqual(view().flags.filter(x => x !== 'peer_offline'), ['late_start']);assert.equal(f.events('timetable.late_start').length, 1, 'one event');
  assert.equal(f.events('timetable.late_start_asked').length, 1, 'and one question for the user, who defers an hour');
  f.controller.scheduler.answerLateStart(key, 'later60');
  f.advance(25 * MIN);f.controller.scheduler.tick();f.controller.scheduler.tick();
  assert.ok(view().flags.includes('overrun'));assert.equal(f.events('timetable.overrun').length, 1);
  assert.ok(view().flags.includes('peer_offline'), 'the owning device has not reported for longer than the stale window');
  assert.equal(f.reservations().find(x => x.id === key).status, 'running', 'nothing is stopped');
  assert.equal(f.reservations().filter(x => x.mode === 'honor' && x.status === 'queued').length, 1, 'the next reservation keeps waiting');
  const html = (await import('../public/views/render-timetable.js')).renderTimetable(Timetable.view(f.controller.scheduler.snapshot(), f.now(), { staleMs: 45000 }), { now: f.now() });
  assert.match(html, /에이전트 예약 · 약속 기반/);assert.match(html, /구간 초과/);assert.match(html, /시작 통보 늦음/);assert.match(html, /기기 응답 없음/);assert.match(html, /data-reservation-action="release"/);assert.match(html, /강제로 끊지 않으며/);
});

test('after a restart a finishing reservation is still finishing, its confirmation wait starts over, and nothing is returned or promoted by itself', async t => {
  const f = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation) });
  const r = await f.run(0);start(f, r);await f.cycle(3);
  const key = f.reservations().find(x => x.mode === 'honor').id;
  f.store.put('sessions', { ...f.engine.session(f.sessions[0].id), state: 'working' });
  f.controller.scheduler.honorEvent(f.actorOf(0), key, 'finish_reported');
  const before = f.reservations().find(x => x.id === key).honor.finishDeadline;
  f.advance(4 * MIN);
  const restarted = new TaskResourceController({ store: f.store, nodeId: 'host-node', inventory, now: f.now });
  await restarted.initialize();
  const after = restarted.scheduler.snapshot().reservations.find(x => x.id === key);
  assert.equal(after.honor.state, 'finishing');assert.equal(after.status, 'uncertain', 'held, not released');assert.ok(after.honor.finishDeadline > before, 'the confirmation wait is counted again');
  restarted.scheduler.tick();assert.equal(restarted.scheduler.snapshot().reservations.find(x => x.id === key).honor.state, 'finishing');
  f.advance(6 * MIN);restarted.scheduler.tick();
  assert.equal(restarted.scheduler.snapshot().reservations.find(x => x.id === key).honor.state, 'unconfirmed');
  assert.equal(restarted.scheduler.snapshot().reservations.find(x => x.id === key).status, 'uncertain');
});

test('promise-based and executor-backed reservations share one queue: a held honor reservation blocks both kinds', async t => {
  const f = await fixture(t), host = { kind: 'agent', nodeId: 'host-node', sessionId: 'native-host' };
  const honor = f.controller.scheduler.reserve(f.wsl, { requestId: 'h1', resourceId: f.gpu.id, taskId: 'h', purpose: 'honor', startAt: f.now(), durationMs: 30 * MIN, mode: 'honor' });
  assert.equal(honor.status, 'reserved');
  f.controller.scheduler.start(f.wsl, honor.id, 'run-h');
  const executor = f.controller.scheduler.reserve(host, { requestId: 'e1', resourceId: f.gpu.id, taskId: 'e', purpose: 'executor', startAt: f.now(), durationMs: 5 * MIN });
  assert.equal(executor.status, 'queued');
  for (const event of ['started', 'finish_reported']) { f.controller.scheduler.honorEvent(f.wsl, honor.id, event); f.controller.scheduler.tick(); assert.equal(f.reservations().find(x => x.id === executor.id).status, 'queued', `still queued after ${event}`); }
  assert.throws(() => f.controller.scheduler.honorEvent(f.wsl, honor.id, 'confirmed'), /질의/, 'a confirmation needs a question first');
  assert.equal(f.reservations().find(x => x.id === executor.id).status, 'queued');
  f.controller.scheduler.honorEvent(f.wsl, honor.id, 'confirm_asked', { askId: 'ask-queue-0001' });
  f.advance(10 * MIN);f.controller.scheduler.tick();assert.equal(f.reservations().find(x => x.id === executor.id).status, 'queued', 'unconfirmed holds the queue');
  assert.throws(() => f.controller.scheduler.honorEvent(f.wsl, honor.id, 'confirmed', { askId: 'ask-other-0002' }), /질의/, 'another question\'s ID is not accepted');
  f.controller.scheduler.honorEvent(f.wsl, honor.id, 'confirmed', { askId: 'ask-queue-0001' });
  const next = f.reservations().find(x => x.id === executor.id);assert.equal(next.status, 'reserved');assert.equal(next.handoff.by, 'agent');
  assert.equal(next.verification, undefined, 'the executor reservation is not marked honor');
  assert.equal(Timetable.view(f.controller.scheduler.snapshot(), f.now()).hardware[0].entries.find(e => e.id === next.id).verification, 'executor');
});

test('only the owner may notify, only for a promise-based reservation that is in use, and unknown events are refused', async t => {
  const f = await fixture(t), other = { kind: 'agent', nodeId: 'other-node', sessionId: 'native-other' };
  const honor = f.controller.scheduler.reserve(f.wsl, { requestId: 'h1', resourceId: f.gpu.id, taskId: 'h', purpose: 'honor', startAt: f.now(), durationMs: 30 * MIN, mode: 'honor' });
  assert.throws(() => f.controller.scheduler.honorEvent(f.wsl, honor.id, 'started'), /사용 중인/, 'granted but not yet in use');
  f.controller.scheduler.start(f.wsl, honor.id, 'run-h');
  assert.throws(() => f.controller.scheduler.honorEvent(other, honor.id, 'started'), /소유/);
  assert.throws(() => f.controller.scheduler.honorEvent(f.wsl, honor.id, 'finished_forever'), /지원하지 않는/);
  f.controller.scheduler.honorEvent(f.wsl, honor.id, 'started');f.controller.scheduler.honorEvent(f.wsl, honor.id, 'started');
  assert.equal(f.events('timetable.started').length, 1, 'repeating a notice changes nothing');
  assert.equal(f.controller.scheduler.honorEvent(f.wsl, honor.id, 'confirmed').honor.state, 'in_use', 'a confirmation without a finish notice is ignored');
  const plain = f.controller.scheduler.reserve(f.wsl, { requestId: 'p1', resourceId: f.controller.scheduler.snapshot().resources.find(r => r.localId === 'virtual-cpu').id, taskId: 'p', purpose: 'plain', startAt: f.now(), durationMs: MIN });
  f.controller.scheduler.start(f.wsl, plain.id, 'run-p');
  assert.throws(() => f.controller.scheduler.honorEvent(f.wsl, plain.id, 'started'), /약속 기반 예약이 아닙니다/);
  assert.equal(saveSettings(f.store, { lateStartMs: 5 * MIN, confirmMs: 2 * MIN, confirmMaxAsks: 2, confirmGapMs: MIN }).confirmMaxAsks, 2);
  assert.throws(() => saveSettings(f.store, { confirmMaxAsks: 0 }), /범위/);
});

test('a goal that ends while its agent only reported "started" counts as a finish notice: one question, and only a confirmation returns the hardware', async t => {
  const f = await fixture(
    t,
    {
      work: async ({ reservation }) => ({ status: 'succeeded', result: verdict(true, { reservationId: reservation.id, event: 'started' }) }),
      confirm: async ({ delivery }) => ({
        status: 'succeeded',
        result: JSON.stringify({ timetable: { reservationId: delivery.timetable.reservationIds[0], event: 'confirmed' } })
      })
    }
  );
  const r = await f.run(0), second = await f.run(1);
  start(f, r);start(f, second);await f.until(() => f.engine.run(r.id).status === 'completed');
  assert.equal(f.engine.run(r.id).status, 'completed');
  const [a, b] = f.reservations().filter(x => x.mode === 'honor').sort((x, y) => x.sequence - y.sequence);
  await f.until(() => f.reservations().find(x => x.id === a.id).honor.finishReportedAt > 0);
  assert.equal(f.reservations().find(x => x.id === a.id).honor.finishReportedAt > 0, true, 'the end of the goal was taken as the finish notice');
  await f.until(() => f.reservations().find(x => x.id === a.id).status === 'completed');
  assert.equal(f.calls.filter(c => c.delivery.kind === 'timetable_confirm' && c.delivery.timetable.reservationIds.includes(a.id)).length, 1, 'exactly one question');
  assert.equal(f.reservations().find(x => x.id === a.id).status, 'completed');assert.equal(f.reservations().find(x => x.id === a.id).honor.releasedBy, 'agent');
  assert.equal(f.reservations().find(x => x.id === b.id).handoff.by, 'agent', 'the queued reservation was promoted by the confirmation');
});

test('a goal that ends while in_use with an unreachable agent stays unconfirmed: no question, no automatic return', async t => {
  const f = await fixture(t, { work: async ({ reservation }) => ({ status: 'succeeded', result: verdict(true, { reservationId: reservation.id, event: 'started' }) }) });
  const r = await f.run(0);
  start(f, r);for (let i = 0; i < 8 && f.engine.run(r.id).status !== 'completed'; i++) await f.cycle(1);
  assert.equal(f.engine.run(r.id).status, 'completed');
  const key = f.reservations().find(x => x.mode === 'honor').id;
  f.store.put('sessions', { ...f.engine.session(f.sessions[0].id), state: 'disconnected' });       // the connection drops right as the goal ends
  await f.cycle(3);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'timetable_confirm').length, 0, 'a disconnected agent is not asked');
  assert.equal(f.reservations().find(x => x.id === key).honor.state, 'finishing');
  f.advance(6 * MIN);f.controller.scheduler.tick();
  const held = f.reservations().find(x => x.id === key);assert.equal(held.honor.state, 'unconfirmed');assert.equal(held.status, 'running', 'never returned by itself');
});

test('the confirmation answer must belong to the latest question: the question carries its ID, a wrong echo is not a confirmation, and an answer to an older question is refused', async t => {
  // 1) 회신이 다른 질문의 ID를 되풀이하면 확인으로 보지 않는다.
  const wrong = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation),
    confirm: async ({ delivery }) => ({ status: 'succeeded', nativeId: id(), result: JSON.stringify({ timetable: { reservationId: delivery.timetable.reservationIds[0], event: 'confirmed', askId: 'not-the-question' } }) }) });
  const one = await wrong.run(0);start(wrong, one);await wrong.cycle(3);
  const key1 = wrong.reservations().find(x => x.mode === 'honor').id;
  wrong.controller.scheduler.honorEvent(wrong.actorOf(0), key1, 'finish_reported');await wrong.cycle(3);
  const question = wrong.calls.find(c => c.delivery.kind === 'timetable_confirm'), held = wrong.reservations().find(x => x.id === key1);
  assert.ok(question.delivery.timetable.askId, 'the question delivery stores its ID');assert.equal(held.honor.lastAskId, question.delivery.timetable.askId, 'the host recorded the same ID');
  assert.ok(question.delivery.body.includes(question.delivery.timetable.askId), 'the question text carries the ID');
  assert.equal(held.honor.state, 'unconfirmed');assert.match(held.honor.unconfirmedReason, /질의 ID/);assert.equal(held.status, 'uncertain' === held.status ? 'uncertain' : 'running', 'still held');
  // 2) 질문의 ID를 되풀이하거나 생략하면 확인된다.
  for (const echo of [true, false]) {
    const ok = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation),
      confirm: async ({ delivery }) => ({ status: 'succeeded', nativeId: id(), result: JSON.stringify({ timetable: { reservationId: delivery.timetable.reservationIds[0], event: 'confirmed', ...(echo ? { askId: delivery.timetable.askId } : {}) } }) }) });
    const run = await ok.run(0);start(ok, run);await ok.cycle(3);
    const key = ok.reservations().find(x => x.mode === 'honor').id;ok.controller.scheduler.honorEvent(ok.actorOf(0), key, 'finish_reported');await ok.cycle(3);
    assert.equal(ok.reservations().find(x => x.id === key).honor.state, 'finished', `confirmed (echo ${echo})`);
  }
  // 3) 오래된 질문에 대한 회신은 새 질문이 있을 때 받아들이지 않는다.
  const stale = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation),
    confirm: async ({ delivery }) => ({ status: 'succeeded', nativeId: id(), result: JSON.stringify({ timetable: { reservationId: delivery.timetable.reservationIds[0], event: 'still_running', reason: 'busy' } }) }) });
  const three = await stale.run(0);start(stale, three);await stale.cycle(3);
  const key3 = stale.reservations().find(x => x.mode === 'honor').id, actor = stale.actorOf(0);
  for (let round = 1; round <= 2; round++) { stale.controller.scheduler.honorEvent(actor, key3, 'finish_reported');await stale.cycle(2);stale.advance(6 * MIN); }
  const asked = stale.calls.filter(c => c.delivery.kind === 'timetable_confirm').map(c => c.delivery.timetable.askId);
  assert.equal(asked.length, 2);assert.notEqual(asked[0], asked[1], 'every question has its own ID');
  stale.controller.scheduler.honorEvent(actor, key3, 'finish_reported');
  const events = stale.store.events(0, 5000).length;
  stale.controller.honorConfirmReply({ id: 'late', status: 'succeeded', result: JSON.stringify({ timetable: { reservationId: key3, event: 'confirmed' } }), timetable: { reservationIds: [key3], askId: asked[0] } }, stale.engine.session(stale.sessions[0].id));
  const after = stale.reservations().find(x => x.id === key3);
  assert.notEqual(after.honor.state, 'finished', 'an answer to the older question did not return the hardware');assert.equal(after.status === 'completed', false);
  assert.ok(stale.store.events(0, 5000).slice(events).some(e => e.kind === 'timetable.notify_failed' && /질의/.test(e.data.reason)), 'the refusal is recorded');
});

test('the question ID survives a restart and only that ID confirms after it', async t => {
  const f = await fixture(t, { work: async ({ reservation }) => startedBlocked(reservation) });
  const r = await f.run(0);start(f, r);await f.cycle(3);
  const key = f.reservations().find(x => x.mode === 'honor').id, actor = f.actorOf(0);
  f.store.put('sessions', { ...f.engine.session(f.sessions[0].id), state: 'working' });
  f.controller.scheduler.honorEvent(actor, key, 'finish_reported');f.controller.scheduler.honorEvent(actor, key, 'confirm_asked', { askId: 'ask-restart-0001' });
  const restarted = new TaskResourceController({ store: f.store, nodeId: 'host-node', inventory, now: f.now });await restarted.initialize();
  assert.equal(restarted.scheduler.snapshot().reservations.find(x => x.id === key).honor.lastAskId, 'ask-restart-0001');
  assert.throws(() => restarted.scheduler.honorEvent(actor, key, 'confirmed', { askId: 'ask-other-0002' }), /질의/);
  assert.throws(() => restarted.scheduler.honorEvent(actor, key, 'still_running', {}), /질의/);
  restarted.scheduler.honorEvent(actor, key, 'confirmed', { askId: 'ask-restart-0001' });
  assert.equal(restarted.scheduler.snapshot().reservations.find(x => x.id === key).honor.state, 'finished');
});


test('a revoked reservation is not re-reserved by itself: the goal is blocked, continuing plans anew with a hint (M2)', async t => {
  const f = await fixture(t), real = f.controller.stage.bind(f.controller);
  let workStages = 0, holder = null;
  f.controller.stage = (run, session, kind) => {
    // Stage calls of one send: the ready check, the check inside enqueue, then the pre-claim check of the dispatch.
    // By the third one the hub has asked, nobody answered, and the reservation was revoked while another agent took the hardware.
    if (kind === 'work' && run.resourcePlan && ++workStages === 3) {
      holder = f.controller.scheduler.reserve(
        f.wsl,
        { requestId: 'holder', resourceId: f.gpu.id, taskId: 'other-task', purpose: 'busy', startAt: f.now(), durationMs: 60 * MIN }
      );
      f.advance(11 * MIN);f.controller.scheduler.tick();      // the start grace is over: the question is asked
      f.advance(11 * MIN);f.controller.scheduler.tick();      // nobody answered within the answer grace: revoked
      f.controller.scheduler.start(f.wsl, holder.id, 'exec-holder');
    }
    return real(run, session, kind);
  };
  const r = await f.run(0);start(f, r);
  await f.until(() => f.engine.run(r.id).status === 'blocked', 12);
  const blocked = f.engine.run(r.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /예약을 쓰지 않아 회수했습니다\. 이어서 하면 새로 계획합니다\./);
  assert.equal(blocked.resourcePlan, null, 'the plan was cleared: nothing is re-reserved by itself');
  assert.ok(blocked.lastRevokedAt, 'the revocation is remembered on the goal, not in the cleared plan');
  assert.ok(f.events('resource.reservation_expired').length >= 1);
  assert.equal(f.events('run.reservation_revoked').length, 1);
  const ownReservations = () => f.reservations().filter(x => x.taskId === r.id);
  assert.deepEqual(ownReservations().map(x => [x.status, x.cancelReason]), [['cancelled', 'start-revoked']], 'no new reservation appeared');
  for (let i = 0; i < 6; i++) await f.cycle(1);
  assert.equal(ownReservations().length, 1, 'still no re-reservation after more ticks');
  assert.equal(f.engine.run(r.id).status, 'blocked');
  assert.equal(f.calls.filter(c => c.delivery.kind === 'work').length, 0, 'no work message was sent');
  // the user continues: the hardware is returned, a new plan is asked for and carries the hint
  f.controller.scheduler.finish(f.wsl, holder.id, { executionId: 'exec-holder', outcome: 'completed', evidence: 'done' });
  const plans = () => f.calls.filter(c => c.delivery.kind === 'resource_plan').length, before = plans();
  f.engine.change(r.id, 'resume');
  await f.until(() => plans() > before, 6);
  assert.equal(plans(), before + 1, 'one new plan request');
  assert.match(body(f, 'resource_plan', before), /다음 빈 구간은 .* KST부터입니다/);
  assert.match(body(f, 'resource_plan', before), /자동으로 예약하지 않습니다/);
  await f.until(() => ['completed', 'blocked'].includes(f.engine.run(r.id).status), 40);
  assert.equal(f.engine.run(r.id).status, 'completed');
  assert.equal(f.engine.run(r.id).lastRevokedAt, undefined, 'the hint is over once a new plan was accepted');
});

test('a goal the user ends while the dispatch waits for the folder check stays ended and leaves no open reservation, even when its reservation just expired', async t => {
  const f = await fixture(t), real = f.engine.dispatch.bind(f.engine);
  let triggered = false, goalId = null;
  f.engine.dispatch = (key, signal) => {
    const delivery = f.store.get('deliveries', key);
    if (triggered || delivery.kind !== 'work') return real(key, signal);
    triggered = true;
    f.advance(11 * MIN);f.controller.scheduler.tick();             // the unstarted reservation expires (start deadline)
    const pending = real(key, signal);                              // runs up to its first await: the folder check
    f.engine.change(goalId, 'stop');                                // the user ends the goal inside that window
    return pending;
  };
  const r = await f.run(0);goalId = r.id;start(f, r);
  await f.until(() => triggered, 12);
  await f.cycle(3);
  assert.equal(f.engine.run(r.id).status, 'cancelled', 'the ended goal is not brought back to life by a stale save');
  const open = f.reservations().filter(x => ['queued', 'reserved', 'running', 'uncertain'].includes(x.status));
  assert.equal(open.length, 0, 'no reservation stays open');
  assert.ok(f.store.all('deliveries').filter(d => d.runId === r.id && d.kind === 'work').every(d => d.status === 'cancelled'));
});

// ---- WO-7a: 공유 하드웨어가 등록돼 있지 않으면 계획 단계(모델 호출)를 건너뛴다 ----------------------------------------------------
test('with no shared hardware registered the plan step is skipped: no resource_plan request, the work starts without a reservation', async t => {
  const f = await fixture(t, { noShare: true }), r = await f.run(0);
  start(f, r);await f.cycle(4);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'resource_plan').length, 0, 'the model was not asked for a plan');
  assert.ok(f.calls.filter(c => c.delivery.kind === 'work').length >= 1, 'the work request went out');
  assert.equal(f.engine.run(r.id).requiresReservation, true, 'the executor-path flag stays on');
  assert.equal(f.engine.run(r.id).reservationSkipped, true);
  assert.equal(f.events('run.resource_plan_skipped').length, 1);
  assert.deepEqual(f.events('run.resource_plan_skipped')[0].data, { runId: r.id, shared: 0 });
  assert.equal(f.reservations().length, 0);
  assert.notEqual(f.engine.run(r.id).status, 'blocked');
});

test('shared hardware that is registered but offline does not skip the plan: whether it is online is decided when the reservation is granted', async t => {
  const f = await fixture(t, { offline: true }), r = await f.run(0);
  start(f, r);await f.cycle(2);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'resource_plan').length, 1, 'the plan is still asked for');
  assert.equal(f.events('run.resource_plan_skipped').length, 0);
  assert.equal(f.engine.run(r.id).requiresReservation, true);
});

test('with shared hardware registered the plan is asked for exactly once, as before', async t => {
  const f = await fixture(t), r = await f.run(0);
  start(f, r);await f.cycle(3);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'resource_plan').length, 1);
  assert.equal(f.events('run.resource_plan_skipped').length, 0);
});

test('when the hardware information could not be read nothing is skipped: no goal can even be created without it', async t => {
  await assert.rejects(fixture(t, { noShare: true, inventory: async () => { throw new Error('inventory failed'); } }), /하드웨어 관측을 먼저 완료/);
});

// ---- WO-7a: 시작 지연 질의는 결정함 항목이고 답은 같은 API(공개 주소 포함)로 간다 --------------------------------------------------
test('the late-start question appears in the decision box and its answer reaches the reservation, also when answered from the public origin', async t => {
  const f = await fixture(t, { work: async ({ hold }) => hold() }), r = await f.run(0);
  start(f, r);await f.ticks(4);
  const key = f.reservations().find(x => x.mode === 'honor' && x.status === 'running').id;
  assert.equal(f.engine.decisions().items.some(x => x.kind === 'latestart'), false, 'nothing is asked before the grace is over');
  f.advance(11 * MIN);f.controller.scheduler.tick();
  const list = f.engine.decisions(), item = list.items.find(x => x.kind === 'latestart');
  assert.deepEqual([item.id, item.here, item.options.map(o => o.id)],
    [`latestart:plan:${f.reservations().find(x => x.id === key).taskId}:${planOf(f.reservations().find(x => x.id === key))}`, true,
      ['later15', 'later30', 'later60', 'no']]);
  assert.equal(list.items.find(x => x.id === item.id).title, 'RTX 3080 Laptop');
  const answered = await f.engine.answerDecision({ id: item.id, option: 'later30' }, { actor: PUBLIC_ACTOR });
  assert.equal(answered.decisions.items.some(x => x.kind === 'latestart'), false, 'the item is gone once answered');
  assert.equal(f.reservations().find(x => x.id === key).honor.deferUntil, f.now() + 30 * MIN);
  await assert.rejects(f.engine.answerDecision({ id: item.id, option: 'no' }), error => error.status === 409 && /이미 처리됐습니다/.test(error.message));
  await assert.rejects(f.engine.answerDecision({ id: item.id, option: 'bogus' }), /이미 처리됐습니다/);
});

test('F6: an honor request that is certainly not sent is settled as failed at once, promotes the next one and never turns uncertain', async t => {
  let works = 0;
  const f = await fixture(t, { work: async ({ reservation }) => (++works === 1
    ? { status: 'not_sent', reason: 'the adapter refused before sending' }
    : { status: 'succeeded', result: verdict(true, { reservationId: reservation.id, event: 'finished' }) }) });
  const first = await f.run(0), second = await f.run(1);
  start(f, first);
  await f.until(() => f.reservations().some(x => x.mode === 'honor'));
  start(f, second);
  await f.until(() => f.reservations().some(x => x.mode === 'honor' && x.status === 'failed'), 30);
  const deliveries = f.store.all('deliveries').filter(d => d.runId === first.id && d.kind === 'work');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, 'not_sent', 'a certainly unsent request stays not_sent, never uncertain');
  const failed = f.reservations().find(x => x.mode === 'honor' && x.status === 'failed');
  assert.ok(failed, 'the reservation was settled as failed, not left running');
  const blocked = f.engine.run(first.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(/약속 기반 예약은 종료 보고|확인 절차/.test(blocked.reason), false, 'no internal wording leaks into the goal');
  await f.until(() => f.reservations().some(x => x.mode === 'honor' && x.id !== failed.id && ['reserved', 'running', 'completed'].includes(x.status)), 30);
  assert.ok(f.reservations().some(x => x.id !== failed.id && x.mode === 'honor' && ['reserved', 'running', 'completed'].includes(x.status)),
    'the next reservation was promoted by the cleanup');
});
