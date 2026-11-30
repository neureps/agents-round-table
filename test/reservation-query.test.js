import test from 'node:test';
import assert from 'node:assert/strict';
import { reservationUsage } from '../src/hardware/reservation-query.js';
const service = reservations => ({ scheduler: { snapshot: () => ({ reservations }) } });
test('unconfigured resources are distinct from an unavailable or malformed configured service', () => {
  for (const resources of [null, undefined]) assert.deepEqual(reservationUsage(resources), { state: 'none', reason: 'unconfigured' });
  for (const resources of [{}, { scheduler: null }, { scheduler: {} }, { scheduler: { snapshot: 1 } }])
    assert.equal(reservationUsage(resources).state, 'unknown');
});
test('task and registration/native IDs use the same held/none query', () => {
  for (const status of ['running', 'uncertain']) {
    const resources = service([{ status, taskId: 'run-a', sessionId: 'native-a' }]);
    assert.equal(reservationUsage(resources, { taskIds: ['run-a'] }).state, 'held');
    assert.equal(reservationUsage(resources, { sessionIds: ['registration-a', 'native-a'] }).state, 'held');
    assert.equal(reservationUsage(resources, { taskIds: ['run-b'], sessionIds: ['native-b'] }).state, 'none');
  }
  for (const status of ['queued', 'reserved', 'completed', 'failed', 'cancelled'])
    assert.equal(reservationUsage(service([{ status, taskId: 'run-a' }]), { taskIds: ['run-a'] }).state, 'none');
});
test('bad snapshots or entries cannot become an empty list', () => {
  const invalid = [null, undefined, [], 'bad', {}, { reservations: null }, { reservations: {} }, { reservations: [null] },
    { reservations: [{ taskId: 'a' }] }, { reservations: [{ status: 'new-unknown-status' }] },
    { reservations: [{ status: 'running', taskId: 42 }] }, Promise.resolve({ reservations: [] })];
  for (const snapshot of invalid) assert.equal(reservationUsage({ scheduler: { snapshot: () => snapshot } }).state, 'unknown');
  assert.equal(reservationUsage({ scheduler: { snapshot() { throw Error('fixture unavailable'); } } }).state, 'unknown');
});
test('a held entry with missing ownership cannot prove the queried owner is free', () => {
  assert.equal(reservationUsage(service([{ status: 'running', sessionId: 'native-a' }]), { taskIds: ['run-a'] }).state, 'unknown');
  assert.equal(reservationUsage(service([{ status: 'uncertain', taskId: 'run-a' }]), { sessionIds: ['native-a'] }).state, 'unknown');
  assert.equal(reservationUsage(service([]), { taskIds: ['run-a'] }).state, 'none');
});
