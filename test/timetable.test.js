import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { Timetable } from '../src/hardware/timetable.js';
import { hardwareStatus, saveSettings, settings, DEFAULT_SETTINGS } from '../src/hardware/shared-hardware.js';

const MIN = 60000, GIB = 1073741824;
const inventory = async () => ({ resources: [{ localId: 'cpu', kind: 'cpu', name: 'CPU', details: { cores: 4 } }], observations: {} });
async function fixture(t) {
  const store = new Store(), clock = { t: 1760000000000 };
  const controller = new TaskResourceController({ store, nodeId: 'mac-node', inventory, now: () => clock.t });
  await controller.initialize(); controller.configure({ enabled: true, hostNodeId: 'mac-node' });
  const wsl = { kind: 'agent', nodeId: 'wsl-node', sessionId: 'native-wsl' }, mac = { kind: 'agent', nodeId: 'mac-node', sessionId: 'native-mac' };
  const gpu = controller.scheduler.register(wsl, { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB, vendor: 'NVIDIA', backend: 'cuda' } });
  controller.sharedHardware.share(gpu.id, true, 'Mac');
  const reserve = (requestId, durationMs, actor = mac, startAt = clock.t) => controller.scheduler.reserve(actor, { requestId, resourceId: gpu.id, taskId: requestId, purpose: requestId, startAt, durationMs });
  const status = key => controller.scheduler.snapshot().reservations.find(r => r.id === key || r.requestId === key).status;
  t.after(() => store.close());
  return { store, clock, controller, wsl, mac, gpu, reserve, status, table: controller.timetable,
    advance: ms => { clock.t += ms; controller.scheduler.setOnline(wsl, gpu.id, true); controller.scheduler.tick(); } };
}

test('manual blocks need shared hardware, a future start, a sane range and no overlap with another block', async t => {
  const f = await fixture(t), cpu = f.controller.scheduler.snapshot().resources.find(r => r.localId === 'cpu');
  const now = f.clock.t, input = (extra = {}) => ({ resourceId: f.gpu.id, startAt: now + 60 * MIN, endAt: now + 120 * MIN, purpose: 'training run', ...extra });
  assert.throws(() => f.table.create(input({ resourceId: cpu.id }), 'Mac'), /공유 하드웨어/);
  assert.throws(() => f.table.create(input({ resourceId: 'missing' }), 'Mac'), /공유 하드웨어/);
  assert.throws(() => f.table.create(input({ startAt: now - 1 }), 'Mac'), /과거/);
  assert.throws(() => f.table.create(input({ endAt: now + 60 * MIN }), 'Mac'), /종료/);
  assert.throws(() => f.table.create(input({ endAt: now + 60 * MIN + 8 * 86400000 }), 'Mac'), /7일/);
  assert.throws(() => f.table.create(input({ purpose: '' }), 'Mac'), /용도/);
  assert.throws(() => f.table.create({ ...input(), extra: 1 }, 'Mac'), /항목/);
  const made = f.table.create(input(), 'Mac');
  assert.equal(made.block.phase, 'scheduled');assert.equal(made.block.createdBy, 'Mac');assert.deepEqual(made.warnings, []);
  assert.throws(() => f.table.create(input({ startAt: now + 90 * MIN, endAt: now + 150 * MIN }), 'Mac'), /겹칩니다/);
  assert.throws(() => f.table.create(input({ startAt: now + 30 * MIN, endAt: now + 61 * MIN }), 'Mac'), /겹칩니다/);
  assert.equal(f.table.create(input({ startAt: now + 120 * MIN, endAt: now + 180 * MIN }), 'Mac').block.phase, 'scheduled', 'back-to-back blocks do not overlap');
  assert.equal(f.store.events(0, 100).filter(e => e.kind === 'timetable.block.created').length, 2);
});

test('an agent reservation that would overlap a future manual block stays queued until the block ends', async t => {
  const f = await fixture(t), now = f.clock.t;
  const block = f.table.create({ resourceId: f.gpu.id, startAt: now + 30 * MIN, endAt: now + 90 * MIN, purpose: 'manual training' }, 'Mac').block;
  const long = f.reserve('one-hour-agent', 60 * MIN);
  assert.equal(long.status, 'queued', '30 minutes before the block, a one-hour request must wait');
  const short = f.reserve('ten-minute-agent', 10 * MIN, f.wsl);
  assert.equal(short.status, 'reserved', 'a request that fits before the block is granted');
  f.controller.scheduler.start(f.wsl, short.id, 'run-1');f.controller.scheduler.finish(f.wsl, short.id, { executionId: 'run-1', outcome: 'completed', evidence: 'done' });
  f.advance(45 * MIN);
  assert.equal(f.status('one-hour-agent'), 'queued', 'still queued while the manual block is active');
  assert.equal(Timetable.view(f.controller.scheduler.snapshot(), f.clock.t).hardware[0].entries.find(e => e.id === block.id).phase, 'active');
  f.advance(46 * MIN);                                   // the block ended
  assert.equal(f.status('one-hour-agent'), 'reserved', 'promoted once the manual block is over');
});

test('isolated future GPU schedule keeps the original block while cancellation promotes only the eligible request', async t => {
  const f=await fixture(t), now=f.clock.t;
  const original=f.table.create({resourceId:f.gpu.id,startAt:now+90*MIN,endAt:now+120*MIN,purpose:'existing'},'Mac').block;
  const trial=f.table.create({resourceId:f.gpu.id,startAt:now+40*MIN,endAt:now+70*MIN,purpose:'temporary fixture'},'Mac').block;
  const overlap=f.reserve('overlap',40*MIN,f.mac,now+10*MIN), fits=f.reserve('fits',10*MIN,f.wsl,now+10*MIN);
  assert.equal(overlap.status,'queued');assert.equal(fits.status,'queued');
  f.advance(10*MIN);
  assert.equal(f.status(overlap.id),'queued');assert.equal(f.status(fits.id),'reserved');
  f.controller.scheduler.cancel(f.wsl,fits.id);assert.equal(f.status(overlap.id),'queued');
  f.table.cancel(trial.id);assert.equal(f.status(overlap.id),'reserved');
  const stored=f.controller.scheduler.snapshot().blocks.find(b=>b.id===original.id);
  const {phase,...savedOriginal}=original;assert.deepEqual(stored,savedOriginal);
});

test('a manual block over a running agent reservation warns, waits for its real end and never cuts it off', async t => {
  const f = await fixture(t), now = f.clock.t;
  const running = f.reserve('running-agent', 60 * MIN);f.controller.scheduler.start(f.mac, running.id, 'run-2');
  const { block, warnings } = f.table.create({ resourceId: f.gpu.id, startAt: now + 10 * MIN, endAt: now + 40 * MIN, purpose: 'planned' }, 'Mac');
  assert.equal(warnings.length, 1);assert.equal(warnings[0].reservationId, running.id);assert.equal(warnings[0].code, 'agent-reservation-running');
  f.advance(15 * MIN);
  const row = () => Timetable.view(f.controller.scheduler.snapshot(), f.clock.t).hardware[0].entries.find(e => e.id === block.id);
  assert.equal(row().phase, 'waiting', 'the block window has started but the agent still holds the hardware');
  assert.equal(f.status(running.id), 'running');
  f.controller.scheduler.finish(f.mac, running.id, { executionId: 'run-2', outcome: 'completed', evidence: 'done' });
  assert.equal(row().phase, 'active');
});

test('cancel works only before a block starts; after that only an early release frees the hardware at once', async t => {
  const f = await fixture(t), now = f.clock.t;
  const early = f.table.create({ resourceId: f.gpu.id, startAt: now + 10 * MIN, endAt: now + 20 * MIN, purpose: 'later' }, 'Mac').block;
  assert.equal(f.table.cancel(early.id).phase, 'cancelled');assert.throws(() => f.table.cancel(early.id), /이미/);assert.throws(() => f.table.release(early.id), /이미/);
  assert.equal(f.table.create({ resourceId: f.gpu.id, startAt: now + 10 * MIN, endAt: now + 20 * MIN, purpose: 'again' }, 'Mac').block.phase, 'scheduled', 'a cancelled block frees its slot');
  const active = f.table.create({ resourceId: f.gpu.id, startAt: now + 30 * MIN, endAt: now + 120 * MIN, purpose: 'long' }, 'Mac').block;
  assert.throws(() => f.table.release(active.id), /시작해서/);
  const waiting = f.reserve('waiting-agent', 20 * MIN, f.wsl, now + 31 * MIN);
  f.advance(40 * MIN);
  assert.equal(f.status('waiting-agent'), 'queued', 'queued behind the active block');
  assert.throws(() => f.table.cancel(active.id), /조기 반납/);
  const released = f.table.release(active.id);
  assert.equal(released.phase, 'released');assert.equal(released.endAt, f.clock.t);assert.equal(released.plannedEndAt, now + 120 * MIN);
  assert.equal(f.status('waiting-agent'), 'reserved', 'the freed hardware goes to the next agent immediately');
  assert.deepEqual(f.store.events(0, 200).filter(e => e.kind.startsWith('timetable.block.')).map(e => e.kind), ['timetable.block.created', 'timetable.block.cancelled', 'timetable.block.created', 'timetable.block.created', 'timetable.block.released']);
  assert.throws(() => f.table.cancel('missing'), /찾을 수 없/);
});

test('blocks survive a restart and a participant sees the same table read-only from the snapshot', async t => {
  const f = await fixture(t), now = f.clock.t;
  f.table.create({ resourceId: f.gpu.id, startAt: now + 10 * MIN, endAt: now + 50 * MIN, purpose: 'kept across restart' }, 'Mac');
  f.reserve('queued-agent', 30 * MIN, f.wsl, now + 100 * MIN);
  const again = new TaskResourceController({ store: f.store, nodeId: 'mac-node', inventory, now: () => f.clock.t });
  await again.initialize();
  const view = Timetable.view(again.scheduler.snapshot(), f.clock.t).hardware;
  assert.equal(view.length, 1);assert.equal(view[0].name, 'RTX 3080 Laptop');
  assert.deepEqual(view[0].entries.map(e => [e.type, e.phase]), [['manual', 'scheduled'], ['agent', 'queued']]);
  // The snapshot is plain data: a copy (what a participant caches) renders the same table and offers no write path.
  const copy = JSON.parse(JSON.stringify(again.scheduler.snapshot()));
  assert.deepEqual(Timetable.view(copy, f.clock.t).hardware[0].entries.map(e => e.id), view[0].entries.map(e => e.id));
  assert.equal(Timetable.view({ resources: copy.resources.map(r => ({ ...r, shared: false })), reservations: copy.reservations, blocks: copy.blocks }, f.clock.t).hardware.length, 0, 'only shared hardware is shown');
});

test('unscheduled use is flagged only in empty slots above the thresholds, never blocked, and only when observed', async t => {
  const f = await fixture(t), hw = f.controller.sharedHardware, now = f.clock.t;
  const usage = (memory, util) => [{ localId: 'GPU-3080', usedMemoryBytes: memory, utilizationPercent: util }];
  const flag = () => f.controller.scheduler.snapshot().resources.find(r => r.id === f.gpu.id).unscheduledUse;
  assert.deepEqual(hw.observe('wsl-node', usage(100 * 1048576, 5)), [], 'the first observation is the baseline');assert.equal(flag(), undefined);
  assert.equal(hw.observe('wsl-node', usage(2 * GIB, 5)).length, 0, 'baseline 100 MiB: +1.9 GiB is below the 2 GiB default');
  assert.equal(hw.observe('wsl-node', usage(3 * GIB, 5)).length, 1, 'memory 2 GiB above the baseline');
  assert.equal(flag().usedMemoryBytes, 3 * GIB);
  hw.observe('wsl-node', usage(3 * GIB, 50));
  assert.equal(f.store.events(0, 100).filter(e => e.kind === 'hardware.unscheduled_use').length, 1, 'one event per detection');
  assert.equal(hw.observe('wsl-node', usage(0, 44)).length, 0, 'utilization 39 points above the baseline is below the 40% default');
  assert.equal(hw.observe('wsl-node', usage(0, 45)).length, 1, 'utilization 40 points above the baseline');
  hw.observe('wsl-node', usage(10, 1));assert.equal(flag(), undefined, 'cleared when usage drops');
  f.table.create({ resourceId: f.gpu.id, startAt: now + MIN, endAt: now + 60 * MIN, purpose: 'planned use' }, 'Mac');
  f.advance(5 * MIN);
  assert.deepEqual(hw.observe('wsl-node', usage(8 * GIB, 90)), [], 'use inside a manual block is on the timetable');
  f.advance(60 * MIN);
  assert.equal(hw.observe('wsl-node', usage(8 * GIB, 90)).length, 1, 'the same use after the block is not');
  assert.deepEqual(hw.observe('wsl-node', [{ localId: 'GPU-3080' }]), [], 'no observation, no warning');
  assert.deepEqual(hw.observe('other-node', usage(8 * GIB, 90)), [], 'only the owning device can report on its hardware');
  assert.equal(saveSettings(f.store, { memoryBytes: 16 * GIB }).memoryBytes, 16 * GIB);
  hw.observe('wsl-node', usage(8 * GIB, 5));assert.equal(flag(), undefined, 'thresholds are settings');
  assert.throws(() => saveSettings(f.store, { utilizationPercent: 101 }), /범위/);assert.throws(() => saveSettings(f.store, { nope: 1 }), /항목/);
  assert.equal(settings(f.store).staleMs, DEFAULT_SETTINGS.staleMs);
});

test('hardware status: pending until first seen, offline after the stale window, record kept; sharing cannot be turned off while in use',async t=>{
  const f = await fixture(t), hw = f.controller.sharedHardware, now = f.clock.t;
  const pending = f.controller.scheduler.state();
  f.store.transaction(() => f.controller.scheduler.change(state => { hw.record(state, { nodeId: 'wsl-node', localId: 'GPU-new', kind: 'gpu', name: 'Pending GPU', details: {} }, 'Mac'); }));
  const record = f.controller.scheduler.snapshot().resources.find(r => r.localId === 'GPU-new');
  assert.equal(record.shared, true);assert.equal(hardwareStatus(record, now), 'pending-online');
  f.controller.scheduler.register(f.wsl, { localId: 'GPU-new', kind: 'gpu', name: 'Pending GPU', details: {} });
  const seen = f.controller.scheduler.snapshot().resources.find(r => r.localId === 'GPU-new');
  assert.equal(seen.id, record.id, 'register updates the pre-created record');assert.equal(seen.shared, true);assert.equal(hardwareStatus(seen, now), 'online');
  assert.equal(hardwareStatus(seen, now + 46000), 'offline');assert.equal(hardwareStatus(seen, now + 44000), 'online');assert.ok(pending);
  assert.deepEqual(hw.list().map(r => [r.localId, r.status]).sort(), [['GPU-3080', 'online'], ['GPU-new', 'online']]);
  const queued = f.reserve('in-use', 10 * MIN);
  assert.throws(() => hw.share(f.gpu.id, false, 'Mac'), /공유를 끌 수 없습니다/);
  f.controller.scheduler.cancel(f.mac, queued.id);
  assert.equal(hw.share(f.gpu.id, false, 'Mac').shared, false);
  assert.throws(() => f.table.create({ resourceId: f.gpu.id, startAt: now + MIN, endAt: now + 2 * MIN, purpose: 'x' }, 'Mac'), /공유 하드웨어/);
  assert.throws(() => hw.share('missing', true, 'Mac'), /찾을 수 없/);
});

test('shared hardware without news for staleMs goes offline once, is never granted meanwhile, and comes back online once on re-register', async t => {
  const f = await fixture(t), events = kind => f.store.events(0,
    5000).filter(e => e.kind === kind), snapshotGpu = () => f.controller.scheduler.snapshot().resources.find(r => r.id === f.gpu.id);
  f.clock.t += 44000; f.controller.scheduler.tick();
  assert.equal(events('hardware.offline').length, 0, 'within 45 seconds it is still online');
  f.clock.t += 2000; f.controller.scheduler.tick(); f.controller.scheduler.tick();
  assert.equal(events('hardware.offline').length, 1, 'one offline event no matter how many ticks follow');
  assert.equal(snapshotGpu().online, false); assert.equal(hardwareStatus(snapshotGpu(), f.clock.t), 'offline');
  assert.equal(events('hardware.offline')[0].data.localId, 'GPU-3080');
  const waiting = f.reserve('while-offline', 10 * MIN, f.wsl);
  assert.equal(waiting.status, 'queued', 'offline hardware grants nothing'); f.controller.scheduler.tick(); assert.equal(f.status('while-offline'), 'queued');
  f.controller.scheduler.register(f.wsl,
    { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB, vendor: 'NVIDIA', backend: 'cuda' } });
  assert.equal(events('hardware.online').length, 1); assert.equal(events('hardware.online')[0].data.offlineAt, events('hardware.offline')[0].at);
  f.controller.scheduler.tick(); assert.equal(f.status('while-offline'), 'reserved', 'granted once the device is back');
  f.controller.scheduler.register(f.wsl,
    { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB, vendor: 'NVIDIA', backend: 'cuda' } });
  assert.equal(events('hardware.online').length, 1, 'a second register is not a transition');
  assert.deepEqual(snapshotGpu().presence.map(p => p.state), ['offline', 'online']);
  const row = Timetable.view(f.controller.scheduler.snapshot(), f.clock.t).hardware[0];
  assert.deepEqual(row.presence.map(p => p.state), ['offline', 'online']); assert.equal(row.offlineAt, null);
});

test('observation reports also bring offline hardware back, and the host\'s own shared hardware never goes offline', async t => {
  const f = await fixture(t), events = kind => f.store.events(0, 5000).filter(e => e.kind === kind);
  const own = f.controller.scheduler.register(f.mac, { localId: 'GPU-own', kind: 'gpu', name: 'Mac GPU', details: { memoryBytes: 8 * GIB } });
  f.controller.sharedHardware.share(own.id, true, 'Mac');
  f.clock.t += 120000; f.controller.scheduler.tick();
  const state = () => f.controller.scheduler.snapshot().resources;
  assert.equal(state().find(r => r.id === own.id).online, true, 'the host itself is alive by definition');
  assert.equal(state().find(r => r.id === f.gpu.id).online, false);
  f.controller.sharedHardware.observe('wsl-node', [{ localId: 'GPU-3080', usedMemoryBytes: 0, utilizationPercent: 0 }]);
  assert.equal(state().find(r => r.id === f.gpu.id).online, true); assert.equal(events('hardware.online').length, 1);
});

test('the baseline is the first observed value, can be reset to the current values, and a high start is not flagged afterwards', async t => {
  const f = await fixture(t), hw = f.controller.sharedHardware, usage = (memory, util) => [
    { localId: 'GPU-3080', usedMemoryBytes: memory, utilizationPercent: util }
  ];
  const gpu = () => f.controller.scheduler.snapshot().resources.find(r => r.id === f.gpu.id);
  assert.equal(DEFAULT_SETTINGS.memoryBytes, 2 * GIB); assert.equal(DEFAULT_SETTINGS.utilizationPercent, 40);
  hw.observe('wsl-node', usage(5 * GIB, 10));
  assert.equal(gpu().baseline.usedMemoryBytes, 5 * GIB, 'a desktop already using 5 GiB when first seen is the normal state');
  assert.deepEqual(hw.observe('wsl-node', usage(6 * GIB, 30)), []);
  assert.equal(hw.observe('wsl-node', usage(7 * GIB, 30)).length, 1, '+2 GiB over the baseline');
  hw.resetBaseline(f.gpu.id);
  assert.equal(gpu().baseline.usedMemoryBytes, 7 * GIB); assert.equal(gpu().unscheduledUse, undefined, 'reset clears the warning');
  assert.deepEqual(hw.observe('wsl-node', usage(7 * GIB, 30)), [], 'the new normal is not flagged');
  assert.equal(f.store.events(0, 100).filter(e => e.kind === 'hardware.baseline_reset').length, 1);
  assert.throws(() => hw.resetBaseline('missing'), /찾을 수 없/);
  assert.equal(Timetable.view(f.controller.scheduler.snapshot(), f.clock.t).hardware[0].baseline.usedMemoryBytes, 7 * GIB);
});

test('a reserved reservation that never starts within lateStartMs is cancelled with one event and the next one is granted; a running one is never cancelled',
async t => {
  const f = await fixture(t), events = kind => f.store.events(0, 500).filter(e => e.kind === kind);
  const orphan = f.reserve('orphan', 10 * MIN, f.wsl), waiting = f.reserve('waiting', 10 * MIN, f.mac);
  assert.deepEqual([orphan.status, waiting.status], ['reserved', 'queued']);
  f.controller.scheduler.tick();      // the hub tick (every second) is when the start clock begins
  f.advance(9 * MIN); assert.equal(f.status('orphan'), 'reserved', 'still inside the grace period');
  f.advance(2 * MIN);
  assert.equal(f.status('orphan'), 'cancelled'); assert.equal(f.status('waiting'), 'reserved', 'the hardware was released to the next reservation');
  assert.equal(events('resource.reservation_expired').length, 1); assert.equal(events('resource.reservation_expired')[0].data.reservationId, orphan.id);
  f.controller.scheduler.start(f.mac, waiting.id, 'exec-1');
  f.advance(60 * MIN); assert.equal(f.status('waiting'), 'running', 'a started reservation is not an orphan');
  assert.equal(events('resource.reservation_expired').length, 1);
});

test('the start deadline counts from the moment the whole bundle is reserved and its hardware is online, not from the first grant', async t => {
  const f = await fixture(t), online = [f.gpu.id], tick = ms => {
    f.clock.t += ms;
    for (const id of online) f.controller.scheduler.setOnline(f.wsl, id, true);
    f.controller.scheduler.tick();
  };
  const gpu2 = f.controller.scheduler.register(f.wsl, { localId: 'GPU-2', kind: 'gpu', name: 'Second GPU', details: { memoryBytes: 8 * GIB } });
  f.controller.sharedHardware.share(gpu2.id, true, 'Mac'); online.push(gpu2.id);
  const holder = f.controller.scheduler.reserve(f.mac,
    { requestId: 'holder', resourceId: gpu2.id, taskId: 'other', purpose: 'busy', startAt: f.clock.t, durationMs: 120 * MIN });
  f.controller.scheduler.start(f.mac, holder.id, 'exec-holder');
  const mine = (requestId, resourceId) => f.controller.scheduler.reserve(
    f.wsl,
    { requestId, resourceId, taskId: 'bundle-task', purpose: 'two gpus', startAt: f.clock.t, durationMs: 30 * MIN }
  );
  const first = mine('b-1', f.gpu.id), second = mine('b-2', gpu2.id);
  assert.deepEqual([first.status, second.status], ['reserved', 'queued'], 'the first resource is held while the second waits');
  for (let i = 0; i < 12; i++) tick(MIN);                                  // 12 minutes with a half-reserved bundle
  assert.equal(f.status('b-1'), 'reserved', 'the first reservation is kept: the bundle is not complete');
  assert.equal(f.store.events(0, 500).filter(e => e.kind === 'resource.reservation_expired').length, 0);
  f.controller.scheduler.finish(f.mac, holder.id, { executionId: 'exec-holder', outcome: 'completed', evidence: 'done' });
  tick(0); assert.equal(f.status('b-2'), 'reserved', 'the whole bundle is reserved now');
  for (let i = 0; i < 9; i++) tick(MIN); assert.equal(f.status('b-1'), 'reserved', 'inside the 10 minutes after the bundle became ready');
  for (let i = 0; i < 2; i++) tick(MIN);
  assert.deepEqual([f.status('b-1'), f.status('b-2')], ['cancelled', 'cancelled'], 'an unstarted complete bundle expires');
  assert.ok(f.store.events(0, 500).filter(e => e.kind === 'resource.reservation_expired').length >= 1);
});

test('hardware that is offline does not run the start clock: a granted reservation survives eleven offline minutes', async t => {
  const f = await fixture(t), reservation = f.reserve('offline-wait', 10 * MIN, f.wsl);
  assert.equal(reservation.status, 'reserved');
  f.clock.t += 60000; f.controller.scheduler.tick();                      // silent past staleMs: offline
  assert.equal(f.controller.scheduler.snapshot().resources.find(r => r.id === f.gpu.id).online, false);
  for (let i = 0; i < 11; i++) { f.clock.t += MIN; f.controller.scheduler.tick(); }
  assert.equal(f.status('offline-wait'), 'reserved', 'offline time does not count');
  f.controller.scheduler.register(f.wsl,
    { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB, vendor: 'NVIDIA', backend: 'cuda' } });
  for (let i = 0; i < 9; i++) { f.clock.t += MIN; f.controller.scheduler.setOnline(f.wsl, f.gpu.id, true); f.controller.scheduler.tick(); }
  assert.equal(f.status('offline-wait'), 'reserved', 'the clock started when it came back');
  for (let i = 0; i < 3; i++) { f.clock.t += MIN; f.controller.scheduler.setOnline(f.wsl, f.gpu.id, true); f.controller.scheduler.tick(); }
  assert.equal(f.status('offline-wait'), 'cancelled');
});

test('a plan whose reservation expired unstarted is re-reserved under a new generation by stage() and can be granted again', async t => {
  const f = await fixture(t), tick = ms => { f.clock.t += ms; f.controller.scheduler.setOnline(f.wsl, f.gpu.id, true); f.controller.scheduler.tick(); };
  const session = { id: 'agent-session', transport: 'managed', nativeId: 'native-mac' }, actor = f.controller.actor(session);
  const request = { purpose: 'train', startAt: f.clock.t, durationMs: 30 * MIN };
  const first = f.controller.scheduler.reserve(actor, { requestId: 'd1:' + f.gpu.id, resourceId: f.gpu.id, taskId: 'run-x', ...request });
  const run = {
    id: 'run-x',
    version: 1,
    resourcePlan: {
      deliveryId: 'd1',
      version: 1,
      sessionId: session.id,
      nativeId: session.nativeId,
      kind: 'work',
      scope: 'managed-turn',
      resourceIds: [f.gpu.id],
      request,
      reservationIds: [first.id],
      usedBy: null
    }
  };
  f.controller.scheduler.tick();
  assert.equal(f.controller.stage(run, session, 'work'), 'ready');
  for (let i = 0; i < 12; i++) tick(MIN);                                  // the session stayed busy: nothing started it
  assert.equal(f.status(first.id), 'cancelled');
  assert.equal(f.controller.stage(run, session, 'work'), 'ready', 'stage() re-reserved the same plan and the hub granted it again');
  assert.equal(run.resourcePlan.generation, 1);assert.equal(run.resourcePlan.history.at(-1).reason, 'start-timeout');
  assert.equal(run.resourcePlan.reservationIds.length, 1);assert.notEqual(run.resourcePlan.reservationIds[0], first.id);
  assert.equal(f.status(run.resourcePlan.reservationIds[0]), 'reserved');
});

test('the baseline is taken at the first observation outside any reservation or manual block, never from planned use', async t => {
  const f = await fixture(t), hw = f.controller.sharedHardware, usage = (memory, util) => [
    { localId: 'GPU-3080', usedMemoryBytes: memory, utilizationPercent: util }
  ];
  const gpu = () => f.controller.scheduler.snapshot().resources.find(r => r.id === f.gpu.id);
  const held = f.reserve('planned-use', 30 * MIN, f.wsl);
  f.controller.scheduler.start(f.wsl, held.id, 'exec-1');
  hw.observe('wsl-node', usage(9 * GIB, 95));
  assert.equal(gpu().baseline, undefined, 'a busy GPU under a running reservation is not "normal"');assert.equal(gpu().lastObserved.usedMemoryBytes, 9 * GIB);
  f.controller.scheduler.finish(f.wsl, held.id, { executionId: 'exec-1', outcome: 'completed', evidence: 'done' });
  assert.deepEqual(hw.observe('wsl-node', usage(1 * GIB, 3)), [], 'the first free observation becomes the baseline');
  assert.equal(gpu().baseline.usedMemoryBytes, 1 * GIB);
});

test('the start clock resets when a bundle member goes offline again, and only restarts when the whole bundle is reserved and online', async t => {
  const f = await fixture(t), online = [f.gpu.id];
  const tick = ms => { f.clock.t += ms; for (const id of online) f.controller.scheduler.setOnline(f.wsl, id, true); f.controller.scheduler.tick(); };
  const gpu2 = f.controller.scheduler.register(f.wsl, { localId: 'GPU-2', kind: 'gpu', name: 'Second GPU', details: { memoryBytes: 8 * GIB } });
  f.controller.sharedHardware.share(gpu2.id, true, 'Mac');online.push(gpu2.id);
  const request = { taskId: 'bundle-2', purpose: 'two', durationMs: 30 * MIN };
  const mine = (requestId, resourceId) => f.controller.scheduler.reserve(f.wsl, { requestId, resourceId, startAt: f.clock.t, ...request });
  mine('c-1', f.gpu.id);mine('c-2', gpu2.id);tick(0);
  const reservation = key => f.controller.scheduler.snapshot().reservations.find(r => r.requestId === key);
  assert.ok(reservation('c-1').readyAt, 'the whole bundle is reserved and online: the clock runs');
  online.pop();tick(MIN);                                        // the second GPU falls silent past staleMs
  tick(MIN);
  assert.equal(reservation('c-1').readyAt, undefined, 'a member is offline: the clock is reset, not paused');
  for (let i = 0; i < 12; i++) tick(MIN);
  assert.equal(f.status('c-1'), 'reserved', 'no expiry while the bundle is not whole');
  online.push(gpu2.id);tick(0);
  assert.ok(reservation('c-1').readyAt, 'the clock restarts from the moment the bundle is whole again');
});
