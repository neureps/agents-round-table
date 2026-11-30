import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { ResourceScheduler } from '../src/hardware/resources.js';

const mac = { kind: 'agent', nodeId: 'mac', sessionId: 'mac-agent' };
const wsl = { kind: 'agent', nodeId: 'wsl', sessionId: 'wsl-agent' };
function setup(t) {
  const store = new Store(); t.after(() => store.close());
  let now = 1000; const scheduler = new ResourceScheduler(store, { now: () => now });
  const gpu = scheduler.register(mac, { localId: 'gpu-0', kind: 'gpu', name: 'GPU', details: { backend: 'test', memoryBytes: 1024 } });
  const request = (actor, requestId, startAt = 1000) => scheduler.reserve(actor, { requestId, resourceId: gpu.id, taskId: requestId, purpose: 'Scheduling test; no GPU computation', startAt, durationMs: 100 });
  return { store, scheduler, gpu, request, clock: n => { now = n; } };
}
test('two device agents queue, overrun holds ownership, verified finish grants the next exactly once', t => {
  const f = setup(t), a = f.request(mac, 'a'), b = f.request(wsl, 'b');
  assert.equal(a.status, 'reserved'); assert.equal(b.status, 'queued');
  assert.throws(() => f.scheduler.start(wsl, b.id, 'b-execution'), /대기/);
  assert.equal(f.scheduler.start(mac, a.id, 'a-execution').shouldStart, true);
  assert.equal(f.scheduler.start(mac, a.id, 'a-execution').shouldStart, false);
  f.scheduler.extend(mac, a.id, 2000);
  assert.equal(f.scheduler.snapshot().reservations[0].estimatedEndAt, 2000);
  assert.throws(() => f.scheduler.extend(wsl, a.id, 3000), /소유/);
  f.clock(9000); f.scheduler.tick(); assert.equal(f.scheduler.snapshot().reservations[1].status, 'queued');
  assert.throws(() => f.scheduler.finish(mac, a.id, { executionId: 'wrong', evidence: 'exit 0' }), /불일치/);
  f.scheduler.finish(mac, a.id, { executionId: 'a-execution', evidence: 'test process exited 0' });
  assert.equal(f.scheduler.snapshot().reservations[1].status, 'reserved');
  f.scheduler.finish(mac, a.id, { executionId: 'a-execution', evidence: 'test process exited 0' });
  assert.equal(f.store.events().filter(e => e.kind === 'resource.granted' && e.data.reservationId === b.id).length, 1);
  assert.equal(f.scheduler.start(wsl, b.id, 'b-execution').shouldStart, true);
});
test('agent-only ownership, immutable idempotent requests and hardware identity', t => {
  const f = setup(t), a = f.request(mac, 'a');
  assert.throws(() => f.scheduler.reserve({ kind: 'human' }, {}), /에이전트/);
  assert.equal(f.request(mac, 'a').id, a.id);
  assert.throws(() => f.request(mac, 'a', 2000), /내용/);
  assert.throws(() => f.scheduler.start(wsl, a.id, 'x'), /소유/);
  assert.throws(() => f.scheduler.setOnline(wsl, f.gpu.id, false), /하드웨어를 가진 기기/);
  assert.throws(() => f.scheduler.register(mac, { localId: 'gpu-0', kind: 'cpu', name: 'changed' }), /종류/);
  assert.equal(f.scheduler.snapshot().reservations.length, 1);
});
test('future reservation waits until start; offline devices and cancellation are respected', t => {
  const f = setup(t), a = f.request(mac, 'future', 2000), b = f.request(wsl, 'now');
  assert.equal(a.status, 'queued'); assert.equal(b.status, 'reserved');
  f.scheduler.setOnline(mac, f.gpu.id, false);
  f.scheduler.cancel(wsl, b.id); f.clock(3000); f.scheduler.tick();
  assert.equal(f.scheduler.snapshot().reservations[0].status, 'queued');
  f.scheduler.setOnline(mac, f.gpu.id, true);
  assert.equal(f.scheduler.snapshot().reservations[0].status, 'reserved');
});
test('database restart retains uncertain execution and blocks replay and next job until actual finish', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'roundtable-resource-')), file = path.join(dir, 'state.db');
  let store = new Store(file);
  try {
    let scheduler = new ResourceScheduler(store, { now: () => 1000 });
    const gpu = scheduler.register(mac, { localId: 'gpu-0', kind: 'gpu', name: 'GPU' });
    const req = (actor, requestId) => scheduler.reserve(actor, { requestId, resourceId: gpu.id, taskId: requestId, purpose: 'test', startAt: 0, durationMs: 10 });
    const a = req(mac, 'a'), b = req(wsl, 'b'); scheduler.start(mac, a.id, 'execution-a');
    store.close(); store = new Store(file); scheduler = new ResourceScheduler(store, { now: () => 100000 }); scheduler.recover();
    scheduler.setOnline(mac, gpu.id, true); scheduler.tick();
    assert.equal(scheduler.snapshot().reservations[0].status, 'uncertain');
    assert.equal(scheduler.snapshot().reservations[1].status, 'queued');
    assert.throws(() => scheduler.start(mac, a.id, 'execution-a'), /대기/);
    assert.throws(() => scheduler.cancel(mac, a.id), /종료 확인/);
    scheduler.finish(mac, a.id, { executionId: 'execution-a', evidence: 'persistent worker verification record: process exit 0' });
    assert.equal(scheduler.snapshot().reservations[1].status, 'reserved');
    assert.equal(scheduler.start(wsl, b.id, 'execution-b').shouldStart, true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
