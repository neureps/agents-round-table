import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { ResourceExecutor, virtualNoLoadExecutor } from '../src/hardware/resource-executor.js';

const request = { executionId: 'execution-1', executorId: 'virtual', reservationId: 'reservation-1', input: {} };
function fixture(t, backend) {
  const store = new Store(); t.after(() => store.close());
  return { store, executor: new ResourceExecutor(store, { registry: new Map([['virtual', backend || virtualNoLoadExecutor(store)]]) }) };
}
test('virtual execution requires independent durable verification and immutable ID binding', async t => {
  const { store, executor } = fixture(t);
  const first = await executor.run(request);
  assert.equal(first.shouldStart, true); assert.equal(first.record.state, 'completed');
  assert.match(first.record.verification.evidence, /no hardware/);
  assert.equal((await executor.run(request)).shouldStart, false);
  await assert.rejects(executor.run({ ...request, reservationId: 'other' }), /내용/);
  await assert.rejects(executor.run({ ...request, input: { command: 'anything' } }), /내용/);
  assert.equal(store.events().filter(e => e.kind === 'resource.execution.running').length, 1);
});
test('empty registry and fixture validation block unregistered hardware and command input', async t => {
  const { store, executor } = fixture(t);
  await assert.rejects(new ResourceExecutor(store).run(request), /전용 실행기/);
  await assert.rejects(executor.run({ ...request, input: { command: 'anything' } }), /빈 입력/);
  assert.equal(executor.get(request.executionId), null);
});
test('concurrent same-ID requests launch once and execute result alone cannot release', async t => {
  let release, calls = 0, inspected = false;
  const pending = new Promise(resolve => { release = resolve; });
  const { executor } = fixture(t, {
    validate: input => input,
    execute: async () => { calls++; await pending; return { state: 'completed', evidence: 'model says complete' }; },
    inspect: async () => { inspected = true; return { executionId: request.executionId, state: 'unknown' }; },
  });
  const first = executor.run(request);
  const duplicate = await executor.run(request);
  assert.equal(duplicate.shouldStart, false); assert.equal(duplicate.record.state, 'running');
  release(); assert.equal((await first).record.state, 'uncertain');
  assert.equal(calls, 1); assert.equal(inspected, true);
  assert.equal((await executor.run(request)).shouldStart, false);
});
test('backend throws, wrong execution ID or missing evidence preserve uncertain ownership', async t => {
  let throws = true, verification = { executionId: 'wrong', state: 'completed', evidence: 'exit' };
  const { executor } = fixture(t, {
    validate: input => input,
    execute: async () => { if (throws) throw Error('worker may still run'); },
    inspect: async () => verification,
  });
  assert.equal((await executor.run(request)).record.state, 'uncertain');
  assert.equal((await executor.inspect(request.executionId)).state, 'uncertain');
  throws = false; verification = { executionId: request.executionId, state: 'completed' };
  assert.equal((await executor.inspect(request.executionId)).state, 'uncertain');
  verification = { executionId: request.executionId, state: 'failed', evidence: 'Backend verified worker exited with code 1' };
  assert.equal((await executor.inspect(request.executionId)).state, 'failed');
  assert.equal((await executor.run(request)).shouldStart, false);
});
test('database reopen preserves uncertain start intent and never replays execution', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'resource-executor-'));
  const file = path.join(dir, 'state.db'); let store = new Store(file), calls = 0;
  const backend = {
    validate: input => input,
    execute: async () => { calls++; throw Error('lost worker response'); },
    inspect: async record => ({ executionId: record.executionId, state: 'completed', evidence: 'Trusted backend durable verification record: worker exited' }),
  };
  try {
    let executor = new ResourceExecutor(store, { registry: new Map([['virtual', backend]]) });
    await executor.run(request);
    // Simulate a crash at the durable intent boundary before any spawn.
    const record = executor.get(request.executionId);
    store.put('meta', { ...record, state: 'start_intent' });
    store.close(); store = new Store(file);
    executor = new ResourceExecutor(store, { registry: new Map([['virtual', backend]]) });
    assert.equal(executor.recover()[0].state, 'uncertain');
    assert.equal((await executor.run(request)).shouldStart, false);
    assert.equal(calls, 1);
    assert.equal((await executor.inspect(request.executionId)).state, 'completed');
    assert.equal((await executor.run(request)).shouldStart, false);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
