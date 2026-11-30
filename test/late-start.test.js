import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { Timetable } from '../src/hardware/timetable.js';
import { lateStartWaits, decisionItems, KIND_PHRASE } from '../src/goals/decisions.js';
import { looksBusy, settings, saveSettings } from '../src/hardware/shared-hardware.js';
import { planOf } from '../src/hardware/honor/lifecycle.js';

// WO-7a: 시작 지연 질의(허가된 약속 기반 예약에 시작 통보가 없을 때), 실제 시작 기준 완료 시각, 재예약 힌트.
const MIN = 60000, GIB = 1073741824;
const inventory = async () => ({ resources: [{ localId: 'cpu', kind: 'cpu', name: 'CPU', details: { cores: 4 } }], observations: {} });
async function fixture(t) {
  const store = new Store(), clock = { t: 1760000000000 };
  const controller = new TaskResourceController({ store, nodeId: 'mac-node', inventory, now: () => clock.t });
  await controller.initialize();
  controller.configure({ enabled: true, hostNodeId: 'mac-node' });
  const wsl = { kind: 'agent', nodeId: 'wsl-node', sessionId: 'native-wsl' }, mac = { kind: 'agent', nodeId: 'mac-node', sessionId: 'native-mac' };
  const gpu = controller.scheduler.register(wsl, { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB } });
  controller.sharedHardware.share(gpu.id, true, 'Mac');
  controller.scheduler.setOnline(wsl, gpu.id, true);
  const scheduler = controller.scheduler;
  const reserve = (requestId, durationMs = 30 * MIN, actor = mac, startAt = clock.t) =>
    scheduler.reserve(actor, { requestId, resourceId: gpu.id, taskId: requestId, purpose: requestId, startAt, durationMs, mode: 'honor' });
  const row = key => scheduler.snapshot().reservations.find(r => r.id === key || r.requestId === key);
  const events = kind => store.events(0, 5000).filter(e => e.kind === kind);
  const advance = ms => {
    clock.t += ms;
    scheduler.setOnline(wsl, gpu.id, true);
    scheduler.tick();
  };
  t.after(() => store.close());
  return { store, clock, controller, scheduler, wsl, mac, gpu, reserve, row, events, advance };
}
// 관측은 몇 초마다 온다: 시계를 옮긴 직후 관측을 넣고 tick을 돈다(오래된 관측은 쓰지 않는다).
const GPU_LOW = { localId: 'GPU-3080', usedMemoryBytes: 1 * GIB, utilizationPercent: 2 };
const GPU_HIGH = { localId: 'GPU-3080', usedMemoryBytes: 9 * GIB, utilizationPercent: 80 };
const watch = (f, ms, usage) => {
  f.clock.t += ms;
  f.scheduler.setOnline(f.wsl, f.gpu.id, true);
  f.controller.sharedHardware.observe('wsl-node', [usage]);
  f.scheduler.tick();
};
// 허가(reserved)된 약속 기반 예약이 요청을 보내지 않은 채 있다가(시작 유예 기준: 묶음이 준비된 때) 시작 유예를 넘긴다.
const readyAndLate = async f => {
  const first = f.reserve('first'), second = f.reserve('second', 30 * MIN, f.wsl);
  assert.deepEqual([first.status, second.status], ['reserved', 'queued']);
  f.scheduler.tick();      // the start clock begins at the tick that sees the reservation ready
  f.advance(11 * MIN);
  return { first, second };
};

test('after the start grace a granted promise-based reservation asks instead of expiring: it stays held while the question is open', async t => {
  const f = await fixture(t), { first, second } = await readyAndLate(f);
  assert.equal(f.row(first.id).status, 'reserved', 'not cancelled');
  assert.equal(f.row(second.id).status, 'queued');
  assert.deepEqual(f.row(first.id).honor.startQuery.kind, 'start');
  assert.equal(f.events('timetable.late_start_asked').length, 1);
  assert.equal(f.events('resource.reservation_expired').length, 0, 'the old expiry did not run');
  for (let i = 0; i < 5; i++) f.advance(MIN);      // expiry ticks while the question is open
  assert.equal(f.row(first.id).status, 'reserved', 'still held');
  assert.equal(f.events('timetable.late_start_asked').length, 1, 'asked once');
  const waits = lateStartWaits(f.scheduler.snapshot());
  assert.deepEqual(waits.map(w => [w.id, w.kind, w.canDefer, w.hardware]), [[first.id, 'start', true, 'RTX 3080 Laptop']]);
  const { items } = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, lateStarts: waits, now: f.clock.t });
  const item = items.find(i => i.kind === 'latestart');
  assert.deepEqual(item.options.map(o => o.id), ['later15', 'later30', 'later60', 'no']);
  assert.match(item.detail, /정말 쓸까요/);
  assert.ok(KIND_PHRASE.latestart);
  const publicItems = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, lateStarts: waits, now: f.clock.t, redact: true }).items;
  const publicOptions = publicItems.find(i => i.kind === 'latestart').options.map(o => o.id);
  assert.deepEqual(publicOptions, ['later15', 'later30', 'later60', 'no'], 'also answerable from the public origin');
});

test('without an answer the reservation is revoked after the answer grace by the old expiry path, and the next one is granted', async t => {
  const f = await fixture(t), { first, second } = await readyAndLate(f);
  f.advance(9 * MIN);
  assert.equal(f.row(first.id).status, 'reserved', 'inside the answer grace');
  f.advance(2 * MIN);
  const gone = f.row(first.id);
  assert.deepEqual([gone.status, gone.cancelReason, gone.cancelBy, gone.honor.state], ['cancelled', 'start-revoked', 'timeout', 'revoked']);
  assert.equal(f.row(second.id).status, 'reserved', 'the next reservation was granted');
  assert.equal(f.row(second.id).handoff.by, 'revoked');
  assert.equal(f.events('resource.reservation_expired').length, 1);
  assert.equal(f.events('timetable.late_start_revoked').length, 1);
  assert.equal(f.events('timetable.late_start_revoked')[0].data.reason, 'no-answer');
  assert.equal(JSON.stringify(f.events('timetable.late_start_asked')).includes(first.id), true);
});

test('the user answers: 15/30/60 minutes later (once per reservation), or not using it; the answer is applied at once', async t => {
  const f = await fixture(t), { first, second } = await readyAndLate(f);
  assert.throws(() => f.scheduler.answerLateStart(first.id, 'record'), /쓸 수 없는 선택/);
  assert.throws(() => f.scheduler.answerLateStart(first.id, 'later45'), /쓸 수 없는 선택/);
  assert.throws(() => f.scheduler.answerLateStart('missing', 'no'), /찾을 수 없/);
  f.scheduler.answerLateStart(first.id, 'later15');
  const deferred = f.row(first.id);
  assert.equal(deferred.honor.startQuery, undefined);
  assert.equal(deferred.honor.deferUntil, f.clock.t + 15 * MIN);
  assert.equal(lateStartWaits(f.scheduler.snapshot()).length, 0, 'the item is gone');
  assert.throws(() => f.scheduler.answerLateStart(first.id, 'no'), /이미 처리됐거나/);
  f.advance(14 * MIN);
  assert.equal(f.row(first.id).status, 'reserved', 'kept during the deferral');
  f.advance(2 * MIN);
  assert.equal(f.row(first.id).status, 'cancelled', 'the deferral is not asked about again: it revokes when it runs out');
  assert.equal(f.events('timetable.late_start_revoked')[0].data.reason, 'defer-expired');
  assert.equal(f.events('timetable.late_start_deferred')[0].data.minutes, 15);
  assert.equal(f.row(second.id).status, 'reserved');
  // "not using it" revokes immediately and is recorded as the user's answer
  const g = await fixture(t), late = await readyAndLate(g);
  g.scheduler.answerLateStart(late.first.id, 'no');
  assert.deepEqual([g.row(late.first.id).status, g.row(late.first.id).cancelBy, g.row(late.second.id).status], ['cancelled', 'user', 'reserved']);
  assert.equal(g.events('timetable.late_start_revoked')[0].data.reason, 'declined');
});

test('a deferral chosen while only granted survives the start of the request; a start notice settles the question', async t => {
  const f = await fixture(t), { first } = await readyAndLate(f);
  f.scheduler.answerLateStart(first.id, 'later30');
  f.scheduler.start(f.mac, first.id, 'exec-1');      // the request is sent
  const sent = f.row(first.id);
  assert.deepEqual([sent.status, sent.honor.state, sent.honor.deferred, sent.honor.deferUntil], ['running', 'granted', true, f.clock.t + 30 * MIN]);
  f.advance(31 * MIN);
  assert.equal(f.row(first.id).status, 'cancelled', 'the promised thirty minutes passed without a start notice');
  const g = await fixture(t), late = await readyAndLate(g);
  g.scheduler.start(g.mac, late.first.id, 'exec-2');
  g.advance(11 * MIN);
  assert.equal(g.row(late.first.id).honor.startQuery.kind, 'start', 'asked once the request had been sent for the grace');
  g.scheduler.honorEvent(g.mac, late.first.id, 'started');
  assert.equal(g.row(late.first.id).honor.startQuery, undefined);
  assert.equal(lateStartWaits(g.scheduler.snapshot()).length, 0);
  g.advance(30 * MIN);
  assert.equal(g.row(late.first.id).status, 'running', 'a started reservation is never revoked');
});

test('after a revocation the agent\'s start notice is refused with a clear message; the reschedule hint depends only on the goal\'s own mark', async t => {
  const f = await fixture(t), { first } = await readyAndLate(f);
  f.scheduler.start(f.mac, first.id, 'exec-1');      // the request is sent: the start clock begins again from here
  f.advance(11 * MIN);
  f.scheduler.answerLateStart(first.id, 'no');
  assert.throws(() => f.scheduler.honorEvent(f.mac, first.id, 'started'), error => error.status === 409 && /예약이 회수됐습니다/.test(error.message));
  const hint = f.controller.rescheduleHint({ lastRevokedAt: f.clock.t });
  assert.match(hint, /다음 빈 구간은 .* KST부터입니다/);
  assert.match(hint, /자동으로 예약하지 않습니다/);
  assert.equal(f.controller.rescheduleHint({}), '', 'no mark, no hint');
  assert.equal(f.controller.rescheduleHint({ resourcePlan: { reservationIds: [first.id] } }), '', 'the cleared or old plan is not what decides it');
});

test('a revoked reservation says start-revoked, so nothing is re-reserved by the old start-timeout path', async t => {
  const f = await fixture(t), { first } = await readyAndLate(f);
  f.scheduler.answerLateStart(first.id, 'no');
  const row = f.row(first.id);
  assert.deepEqual([row.status, row.cancelReason, row.cancelBy], ['cancelled', 'start-revoked', 'user']);
  assert.notEqual(row.cancelReason, 'start-timeout');
});

test('a busy-looking reservation nobody answers is held, never revoked or handed on; one question, one item (R2)', async t => {
  const f = await fixture(t);
  f.controller.sharedHardware.observe('wsl-node', [GPU_LOW]);      // baseline while nobody reserves
  const first = f.reserve('first'), second = f.reserve('second', 30 * MIN, f.wsl);
  f.scheduler.tick();
  f.scheduler.start(f.mac, first.id, 'exec-1');
  watch(f, 9 * MIN, GPU_HIGH);
  watch(f, 2 * MIN, GPU_HIGH);
  assert.equal(f.row(first.id).honor.startQuery.kind, 'busy');
  let waits = lateStartWaits(f.scheduler.snapshot());
  assert.deepEqual(waits.map(w => [w.kind, w.held]), [['busy', false]]);
  let { items } = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, lateStarts: waits, now: f.clock.t });
  assert.deepEqual([items[0].kind, items[0].options.map(o => o.id)], ['latestart', ['record', 'no']]);
  for (let i = 0; i < 40; i++) watch(f, MIN, GPU_HIGH);      // far beyond the answer grace and any number of extensions
  assert.equal(f.row(first.id).status, 'running', 'held, not revoked');
  assert.equal(f.row(second.id).status, 'queued', 'and the next reservation is not granted');
  assert.equal(f.row(first.id).honor.startQuery.held, true);
  assert.equal(f.events('timetable.late_start_asked').length, 1, 'not asked again');
  assert.equal(f.events('reservation.busy_unanswered').length, 1, 'one record of the unanswered question');
  assert.equal(f.events('timetable.late_start_revoked').length, 0);
  waits = lateStartWaits(f.scheduler.snapshot());
  ({ items } = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, lateStarts: waits, now: f.clock.t }));
  assert.equal(items.length, 1, 'one decision item');
  assert.equal(items[0].kind, 'busyhold');
  assert.equal(items[0].id, `latestart:plan:${f.row(first.id).taskId}:${planOf(f.row(first.id))}:held`, 'the id belongs to the plan, not to a reservation');
  assert.deepEqual(items[0].options.map(o => [o.id, o.label]), [['record', '시작한 것으로 기록'], ['no', '회수']]);
  assert.match(items[0].detail, /사용 중으로 보이는 예약에 답이 없습니다/);
  assert.ok(KIND_PHRASE.busyhold, 'a push phrase of its own');
  assert.throws(() => f.scheduler.answerLateStart(first.id, 'later15'), /쓸 수 없는 선택/);
  f.scheduler.answerLateStart(first.id, 'record');
  const recorded = f.row(first.id);
  assert.deepEqual([recorded.honor.state, recorded.honor.startQuery, recorded.estimatedEndAt], ['in_use', undefined, f.clock.t + 30 * MIN]);
  assert.equal(f.events('timetable.late_start_recorded').length, 1);
});

test('a held reservation ends only by the user\'s revoke or by an observed release; missing observations keep it held', async t => {
  const run = async mutate => {
    const f = await fixture(t);
    f.controller.sharedHardware.observe('wsl-node', [GPU_LOW]);
    const first = f.reserve('first'), second = f.reserve('second', 30 * MIN, f.wsl);
    f.scheduler.tick();
    f.scheduler.start(f.mac, first.id, 'exec-1');
    watch(f, 9 * MIN, GPU_HIGH);
    watch(f, 2 * MIN, GPU_HIGH);      // asked as busy
    watch(f, 11 * MIN, GPU_HIGH);      // unanswered: held
    assert.equal(f.row(first.id).honor.startQuery.held, true);
    await mutate(f, first, second);
    return { f, first, second };
  };
  const user = await run(async (f, first) => { f.scheduler.answerLateStart(first.id, 'no'); });
  assert.deepEqual([user.f.row(user.first.id).status, user.f.row(user.first.id).cancelBy, user.f.row(user.second.id).status],
    ['cancelled', 'user', 'reserved']);
  assert.equal(user.f.events('timetable.late_start_revoked')[0].data.reason, 'declined');
  const released = await run(async f => { watch(f, MIN, GPU_LOW); });      // a fresh observation shows the hardware is free again
  assert.equal(released.f.row(released.first.id).status, 'cancelled');
  assert.equal(released.f.events('timetable.late_start_revoked')[0].data.reason, 'release-observed');
  assert.equal(released.f.row(released.second.id).status, 'reserved');
  const silent = await run(async f => { f.clock.t += 60 * MIN; f.scheduler.tick(); f.clock.t += 60 * MIN; f.scheduler.tick(); });
    // observations went stale: no information
  assert.equal(silent.f.row(silent.first.id).status, 'running', 'no information is not evidence of a release');
  assert.equal(silent.f.row(silent.second.id).status, 'queued');
});

test('an open "start" question turns into "record it?" when the hardware looks busy at the end of the answer grace', async t => {
  const f = await fixture(t);
  f.controller.sharedHardware.observe('wsl-node', [GPU_LOW]);
  const first = f.reserve('first');
  f.scheduler.tick();
  f.scheduler.start(f.mac, first.id, 'exec-1');
  watch(f, 11 * MIN, GPU_LOW);
  assert.equal(f.row(first.id).honor.startQuery.kind, 'start', 'quiet hardware: the plain question');
  watch(f, 5 * MIN, GPU_HIGH);
  assert.equal(f.row(first.id).status, 'running');
  watch(f, 6 * MIN, GPU_HIGH);      // the answer grace is over, but it looks busy now
  assert.equal(f.row(first.id).status, 'running', 'not revoked');
  assert.equal(f.row(first.id).honor.startQuery.kind, 'busy', 'the question changed');
  assert.equal(f.events('timetable.late_start_asked').length, 2);
});

test('with no observation at all the original rule applies: unanswered after the grace, revoked', async t => {
  const f = await fixture(t);      // no observation at all
  const first = f.reserve('first');
  f.scheduler.tick();
  f.scheduler.start(f.mac, first.id, 'exec-1');
  f.advance(11 * MIN);
  assert.equal(f.row(first.id).honor.startQuery.kind, 'start');
  f.advance(11 * MIN);
  assert.equal(f.row(first.id).status, 'cancelled');
  assert.equal(f.events('timetable.late_start_revoked')[0].data.reason, 'no-answer');
});

test('a goal gets at most three questions: the fourth reservation of the same goal is revoked at once, or held if it looks busy', async t => {
  const f = await fixture(t);
  const goal = n => f.scheduler.reserve(f.mac,
    { requestId: `g-${n}`, resourceId: f.gpu.id, taskId: 'same-goal', purpose: 'p', startAt: f.clock.t, durationMs: 30 * MIN, mode: 'honor' });
  for (let n = 1; n <= 3; n++) {
    const r = goal(n);
    f.scheduler.tick();
    f.advance(11 * MIN);
    assert.equal(f.row(r.id).honor.startQuery.kind, 'start', `question ${n} is asked`);
    f.advance(11 * MIN);
    assert.equal(f.row(r.id).status, 'cancelled');
  }
  const fourth = goal(4);
  f.scheduler.tick();
  f.advance(11 * MIN);
  assert.equal(f.row(fourth.id).status, 'cancelled', 'revoked without a question');
  assert.equal(f.row(fourth.id).honor.startQuery, undefined);
  assert.equal(f.events('timetable.late_start_revoked').at(-1).data.reason, 'query-limit');
  assert.equal(f.events('timetable.late_start_asked').length, 3);
  // a busy-looking fourth one is held instead (no automatic revoke of an apparently used hardware)
  const g = await fixture(t);
  g.controller.sharedHardware.observe('wsl-node', [GPU_LOW]);
  const same = n => g.scheduler.reserve(g.mac,
    { requestId: `h-${n}`, resourceId: g.gpu.id, taskId: 'busy-goal', purpose: 'p', startAt: g.clock.t, durationMs: 30 * MIN, mode: 'honor' });
  for (let n = 1; n <= 3; n++) {
    const r = same(n);
    g.scheduler.tick();
    g.advance(11 * MIN);
    g.advance(11 * MIN);
    assert.equal(g.row(r.id).status, 'cancelled');
  }
  const last = same(4);
  g.scheduler.tick();
  g.scheduler.start(g.mac, last.id, 'exec-4');
  watch(g, 11 * MIN, GPU_HIGH);
  assert.equal(g.row(last.id).status, 'running');
  assert.equal(g.row(last.id).honor.startQuery.held, true, 'held at once');
  assert.equal(g.events('timetable.late_start_asked').length, 3, 'no fourth question');
});

test('while the hardware\'s device does not answer (also right after a restart) the answer time does not run out (S1)', async t => {
  const f = await fixture(t), { first, second } = await readyAndLate(f);
  assert.equal(f.row(first.id).honor.startQuery.kind, 'start');
  f.scheduler.setOnline(f.wsl, f.gpu.id, false);
  f.clock.t += 30 * MIN;
  f.scheduler.tick();
  assert.equal(f.row(first.id).status, 'reserved', 'not revoked while the device is away');
  f.scheduler.setOnline(f.wsl, f.gpu.id, true);
  f.scheduler.tick();
  assert.ok(f.row(first.id).honor.startQuery.answerBy >= f.clock.t + 10 * MIN - 1000, 'the answer time restarts from the return');
  f.advance(9 * MIN);
  assert.equal(f.row(first.id).status, 'reserved', 'still inside the new answer time');
  f.advance(2 * MIN);
  assert.equal(f.row(first.id).status, 'cancelled', 'then revoked as usual');
  assert.equal(f.row(second.id).status, 'reserved');
  // a restart marks every resource offline until it is seen again, so an open question is carried over too
  const g = await fixture(t), late = await readyAndLate(g);
  g.scheduler.start(g.mac, late.first.id, 'exec-1');
  g.advance(11 * MIN);
  assert.equal(g.row(late.first.id).honor.startQuery.kind, 'start');
  g.scheduler.recover();
  g.clock.t += 25 * MIN;
  g.scheduler.tick();
  assert.notEqual(g.row(late.first.id).status, 'cancelled', 'a question that was open at the restart is not revoked while its device has not shown up');
  assert.equal(lateStartWaits(g.scheduler.snapshot()).length, 1, 'and it is still asked');
});


test('the expected end is the actual start plus the usage time; a later reservation is not pushed back, only marked as overlapping', async t => {
  const f = await fixture(t), first = f.reserve('first', 30 * MIN), second = f.reserve('second', 30 * MIN, f.wsl);
  f.scheduler.tick();
  f.scheduler.start(f.mac, first.id, 'exec-1');
  const granted = f.row(first.id).estimatedEndAt;
  f.advance(8 * MIN);
  f.scheduler.honorEvent(f.mac, first.id, 'started');
  const started = f.row(first.id);
  assert.equal(started.estimatedEndAt, f.clock.t + 30 * MIN);
  assert.equal(started.estimatedEndAt - granted, 8 * MIN, 'the end moved by the start delay');
  assert.equal(started.honor.plannedEndAt, granted);
  const entry = Timetable.view(f.scheduler.snapshot(), f.clock.t).hardware[0].entries.find(e => e.id === first.id);
  assert.ok(entry.flags.includes('overlap_next'), 'the waiting reservation is shown as overlapping');
  assert.equal(f.row(second.id).status, 'queued', 'and it is not moved');
  assert.equal(f.row(second.id).startAt, second.startAt);
  const quiet = await fixture(t), only = quiet.reserve('only', 30 * MIN);
  quiet.scheduler.tick();
  quiet.scheduler.start(quiet.mac, only.id, 'exec-1');
  quiet.advance(8 * MIN);
  quiet.scheduler.honorEvent(quiet.mac, only.id, 'started');
  const alone = Timetable.view(quiet.scheduler.snapshot(), quiet.clock.t).hardware[0].entries.find(e => e.id === only.id);
  assert.equal(alone.flags.includes('overlap_next'), false, 'nothing waits, nothing to mark');
});

test('settings: the start grace and the answer grace are both ten minutes and can be changed within a range', async t => {
  const f = await fixture(t);
  assert.deepEqual([settings(f.store).lateStartMs, settings(f.store).startAnswerMs], [10 * MIN, 10 * MIN]);
  saveSettings(f.store, { startAnswerMs: 20 * MIN });
  assert.equal(settings(f.store).startAnswerMs, 20 * MIN);
  assert.throws(() => saveSettings(f.store, { startAnswerMs: 1000 }), /범위/);
});

test('the three-question limit counts plans, not reservations: a plan on two resources asks once per resource but uses one of the three', async t => {
  const f = await fixture(t);
  const second = f.scheduler.register(f.wsl, { localId: 'GPU-2', kind: 'gpu', name: 'Second GPU', details: { memoryBytes: 8 * GIB } });
  f.controller.sharedHardware.share(second.id, true, 'Mac');
  const step = ms => {
    f.clock.t += ms;
    for (const id of [f.gpu.id, second.id]) f.scheduler.setOnline(f.wsl, id, true);
    f.scheduler.tick();
  };
  step(0);
  // reservations of one plan are named `<plan delivery>:<resource>` (the same naming the planner uses)
  const plan = n => [f.gpu.id,
    second.id].map(resourceId => f.scheduler.reserve(f.mac, { requestId: `plan-${n}:${resourceId}`, resourceId, taskId: 'goal-x', purpose: `p${n}`,
    startAt: f.clock.t, durationMs: 30 * MIN, mode: 'honor' }));
  for (let n = 1; n <= 3; n++) {
    const pair = plan(n);
    assert.deepEqual(pair.map(r => r.status), ['reserved', 'reserved']);
    step(0);
    step(11 * MIN);
    assert.deepEqual(pair.map(r => f.row(r.id).honor.startQuery?.kind), ['start', 'start'], `plan ${n}: both resources are asked`);
    step(11 * MIN);
    assert.deepEqual(pair.map(r => f.row(r.id).status), ['cancelled', 'cancelled']);
  }
  assert.equal(f.events('timetable.late_start_asked').length, 6, 'three plans, two questions each');
  const last = plan(4);
  step(0);
  step(11 * MIN);
  assert.deepEqual(last.map(r => f.row(r.id).status), ['cancelled', 'cancelled'], 'the fourth plan is revoked without a question');
  assert.deepEqual(last.map(r => f.row(r.id).honor.startQuery), [undefined, undefined]);
  assert.equal(f.events('timetable.late_start_asked').length, 6);
  assert.equal(f.events('timetable.late_start_revoked').filter(e => e.data.reason === 'query-limit').length, 2);
});

test('while the device is away the first grace stops as well: asked after ten minutes of being reachable, not ten minutes after the request', async t => {
  const f = await fixture(t), first = f.reserve('first');
  f.scheduler.tick();
  f.scheduler.start(f.mac, first.id, 'exec-1');
  f.advance(5 * MIN);
  f.scheduler.setOnline(f.wsl, f.gpu.id, false);
  f.scheduler.tick();      // the first tick that sees it away (ticks come every second in real life)
  for (let i = 0; i < 6; i++) {      // thirty minutes away, ticks keep coming
    f.clock.t += 5 * MIN;
    f.scheduler.tick();
  }
  assert.equal(f.row(first.id).honor.startQuery, undefined, 'no question while the device is away, however long');
  assert.equal(f.row(first.id).status, 'running');
  f.scheduler.setOnline(f.wsl, f.gpu.id, true);
  f.scheduler.tick();
  assert.equal(f.row(first.id).honor.startQuery, undefined, 'and none the moment it returns');
  assert.equal(f.row(first.id).honor.graceShiftMs, 30 * MIN, 'the away time was added to the grace');
  f.advance(4 * MIN);
  assert.equal(f.row(first.id).honor.startQuery, undefined, 'still inside the remaining five minutes');
  f.advance(2 * MIN);
  assert.equal(f.row(first.id).honor.startQuery.kind, 'start', 'asked once ten minutes of reachable time have passed');
});

test('deferring starts the deferral clean: time the device was away before the deferral does not lengthen it (7c follow-up b)', async t => {
  const f = await fixture(t), first = f.reserve('first');
  f.scheduler.tick();
  f.scheduler.start(f.mac, first.id, 'exec-1');
  f.advance(5 * MIN);
  f.scheduler.setOnline(f.wsl, f.gpu.id, false);
  f.scheduler.tick();
  f.clock.t += 30 * MIN;
  f.scheduler.tick();
  f.scheduler.setOnline(f.wsl, f.gpu.id, true);
  f.scheduler.tick();
  assert.equal(f.row(first.id).honor.graceShiftMs, 30 * MIN);
  f.advance(6 * MIN);
  assert.equal(f.row(first.id).honor.startQuery.kind, 'start');
  f.scheduler.answerLateStart(first.id, 'later15');
  const deferred = f.row(first.id).honor;
  assert.equal(deferred.graceShiftMs, 0, 'the earlier away time is not carried over');
  assert.equal(deferred.deferUntil, f.clock.t + 15 * MIN);
  f.advance(14 * MIN);
  assert.equal(f.row(first.id).status, 'running');
  f.advance(2 * MIN);
  assert.equal(f.row(first.id).status, 'cancelled', 'the deferral ended after exactly fifteen minutes, not forty-five');
  assert.equal(f.events('timetable.late_start_revoked')[0].data.reason, 'defer-expired');
  // being away after the deferral still counts: it moves the end of the deferral
  const g = await fixture(t), second = g.reserve('second');
  g.scheduler.tick();
  g.scheduler.start(g.mac, second.id, 'exec-2');
  g.advance(11 * MIN);
  g.scheduler.answerLateStart(second.id, 'later15');
  g.scheduler.setOnline(g.wsl, g.gpu.id, false);
  g.scheduler.tick();
  g.clock.t += 20 * MIN;
  g.scheduler.tick();
  g.scheduler.setOnline(g.wsl, g.gpu.id, true);
  g.scheduler.tick();
  g.advance(14 * MIN);
  assert.equal(g.row(second.id).status, 'running', 'the away time after the deferral extends it');
});

test('answering "later" while the device is away counts the away time only from the answer (7c review)', async t => {
  const f = await fixture(t), first = f.reserve('first');
  f.scheduler.tick();
  f.scheduler.start(f.mac, first.id, 'exec-1');
  f.advance(11 * MIN);
  assert.equal(f.row(first.id).honor.startQuery.kind, 'start');
  f.scheduler.setOnline(f.wsl, f.gpu.id, false);
  f.scheduler.tick();
  f.clock.t += 60 * MIN;
  f.scheduler.tick();      // sixty minutes without an answer while the device is away
  assert.ok(f.row(first.id).honor.offlineAt, 'the away time is being counted');
  f.scheduler.answerLateStart(first.id, 'later15');
  assert.equal(f.row(first.id).honor.graceShiftMs, 0);
  assert.equal(f.row(first.id).honor.offlineAt, f.clock.t, 'and now counts from the answer');
  f.scheduler.setOnline(f.wsl, f.gpu.id, true);
  f.scheduler.tick();
  assert.equal(f.row(first.id).honor.graceShiftMs, 0, 'the sixty minutes before the answer were not added to the deferral');
  f.advance(16 * MIN);
  assert.equal(f.row(first.id).status, 'cancelled', 'the deferral ran its fifteen minutes (it used to stay running with a shift of sixty)');
});

test('a reservation that was asked while only granted keeps the mark when its request is sent, so the limit counts it (minor a)', async t => {
  const f = await fixture(t), { first } = await readyAndLate(f);
  assert.equal(f.row(first.id).honor.startAsked, true);
  f.scheduler.start(f.mac, first.id, 'exec-1');
  const sent = f.row(first.id).honor;
  assert.equal(sent.startQuery, undefined, 'the open question ended with the send');
  assert.equal(sent.startAsked, true, 'but the fact that this plan was asked is kept');
  assert.equal(sent.state, 'granted');
});

test('a plan on two resources is one decision item and the answer applies to the whole plan (minor c)', async t => {
  const f = await fixture(t);
  const second = f.scheduler.register(f.wsl, { localId: 'GPU-2', kind: 'gpu', name: 'Second GPU', details: { memoryBytes: 8 * GIB } });
  f.controller.sharedHardware.share(second.id, true, 'Mac');
  const step = ms => {
    f.clock.t += ms;
    for (const id of [f.gpu.id, second.id]) f.scheduler.setOnline(f.wsl, id, true);
    f.scheduler.tick();
  };
  const plan = key => [f.gpu.id,
    second.id].map(resourceId => f.scheduler.reserve(f.mac, { requestId: `${key}:${resourceId}`, resourceId, taskId: 'goal-y', purpose: 'two gpus',
    startAt: f.clock.t, durationMs: 30 * MIN, mode: 'honor' }));
  step(0);
  const pair = plan('plan-a');
  step(0);
  step(11 * MIN);
  const waits = lateStartWaits(f.scheduler.snapshot());
  assert.equal(waits.length, 1, 'one entry for the plan');
  assert.deepEqual([waits[0].ids.length, waits[0].hardware, waits[0].kind], [2, 'RTX 3080 Laptop, Second GPU', 'start']);
  const { items } = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, lateStarts: waits, now: f.clock.t });
  assert.equal(items.filter(i => i.kind === 'latestart').length, 1, 'one item in the decision box');
  f.scheduler.answerLateStart(waits[0].id, 'later15');
  assert.deepEqual(pair.map(r => f.row(r.id).honor.deferred), [true, true], 'the answer reached both reservations');
  assert.equal(lateStartWaits(f.scheduler.snapshot()).length, 0);
  // "not using it" revokes the whole plan (the first plan gives the hardware back so that the second one is granted)
  for (const r of pair) f.scheduler.cancel(f.mac, r.id);
  const other = plan('plan-b');
  step(0);
  step(11 * MIN);
  const again = lateStartWaits(f.scheduler.snapshot());
  assert.equal(again.length, 1);
  f.scheduler.answerLateStart(again[0].id, 'no');
  assert.deepEqual(other.map(r => f.row(r.id).status), ['cancelled', 'cancelled']);
  assert.throws(() => f.scheduler.answerLateStart(other[1].id, 'no'), /이미 처리됐거나/, 'the other half has no open question any more');
  // a choice that does not fit the chosen reservation is refused as before
  const third = plan('plan-c');
  step(0);
  step(11 * MIN);
  assert.throws(() => f.scheduler.answerLateStart(third[0].id, 'record'), /쓸 수 없는 선택/);
});

test('the decision item id belongs to the plan: the same when another reservation of the plan becomes the representative', async t => {
  const f = await fixture(t);
  const second = f.scheduler.register(f.wsl, { localId: 'GPU-2', kind: 'gpu', name: 'Second GPU', details: { memoryBytes: 8 * GIB } });
  f.controller.sharedHardware.share(second.id, true, 'Mac');
  const step = ms => {
    f.clock.t += ms;
    for (const id of [f.gpu.id, second.id]) f.scheduler.setOnline(f.wsl, id, true);
    f.scheduler.tick();
  };
  step(0);
  const pair = [f.gpu.id,
    second.id].map(resourceId => f.scheduler.reserve(f.mac, { requestId: `plan-z:${resourceId}`, resourceId, taskId: 'goal-z', purpose: 'two',
    startAt: f.clock.t, durationMs: 30 * MIN, mode: 'honor' }));
  step(0);
  step(11 * MIN);
  const items = () => decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, lateStarts: lateStartWaits(f.scheduler.snapshot()),
    now: f.clock.t }).items.filter(i => i.kind === 'latestart');
  const before = items();
  assert.equal(before.length, 1);
  assert.equal(before[0].lateStartId, pair[0].id, 'the first reservation represents the plan');
  assert.equal(before[0].id, `latestart:plan:goal-z:plan-z`);
  f.scheduler.cancel(f.mac, pair[0].id);      // the representative leaves; the other reservation of the plan still has its question
  const after = items();
  assert.equal(after.length, 1);
  assert.equal(after[0].lateStartId, pair[1].id, 'another reservation represents it now');
  assert.equal(after[0].id, before[0].id, 'but the item is the same item');
});
