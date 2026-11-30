import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';

// 첫 작업 전달 직전 자동 연결 테스트(connectionGate)를 켠 엔진과, 모델 호출을 기록하는 가짜 전달기를 만든다.
async function gated(t, { deliver, gate = true, clock } = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-gate-')));
  const store = new Store(), calls = [], adapters = new CliAdapters();
  let remembered;
  adapters.diagnose = async () => ({ canTest: true, checks: [], modelCalls: 0 });
  adapters.deliver = async (session, delivery, options) => {
    const test = /connection test/i.test(delivery.body);
    remembered = delivery.body.match(/ROUNDTABLE_[a-f0-9-]+/)?.[0] ?? remembered;      // 두 번째 요청에는 토큰이 없으므로 첫 요청의 것을 기억한다
    const token = remembered;
    calls.push({ kind: test ? 'test' : 'work', session });
    if (deliver) return deliver({ session, delivery, test, token, options });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: test ? token : 'done' };
  };
  const engine = new Engine(store, { adapters, connectionGate: gate, ...(clock ? { now: clock } : {}) });
  const session = await engine.createSession({ provider: 'codex', cwd, mode: 'read-only' });
    // some tests use it as a reviewer of another goal (reviewers are read-only)
  t.after(async () => { await engine.shutdown(); store.close(); });
  const create = () => engine.createRun({ sessionId: session.id, decisionFlow: false, goal: 'Small task', criteria: [{ label: 'human', type: 'manual' }] });
  const cycle = async () => {
    await engine.tick();
    await Promise.all([...engine.running.values()].map(job => job.promise));
  };
  return { engine, store, session, calls, create, cycle, adapters, kinds: () => calls.map(c => c.kind) };
}

// 전달을 gate가 풀릴 때까지 붙잡아 두는 가짜 전달기(테스트 도중 상태를 보기 위해).
const delayed = gate => async ({ test, token, session }) => {
  await gate.promise;
  return { status: 'succeeded', nativeId: session.nativeId || id(), result: test ? token : 'done' };
};

test('registering and pausing a goal never calls a model; the first start tests the connection once, then sends the work', async t => {
  const f = await gated(t), run = await f.create();
  await f.cycle();
  assert.equal(f.calls.length, 0, 'registration and idle ticks stay at zero model calls');
  assert.equal(f.engine.session(f.session.id).connectionTest, undefined);
  f.engine.change(run.id, 'resume');
  await f.cycle();
  assert.deepEqual(f.kinds(), ['test', 'test'], 'two calls: the answer and the same-UUID resume');
  assert.equal(f.store.all('deliveries').length, 0, 'no work request was queued while the test ran');
  assert.equal(f.engine.run(run.id).status, 'ready');
  await f.cycle();
  assert.deepEqual(f.kinds(), ['test', 'test', 'work']);
  const finished = f.engine.run(run.id), tested = f.engine.session(f.session.id);
  assert.equal(finished.messages, 1, 'the test is not counted in the goal message budget');
  assert.equal(finished.connectionCheck, null);
  assert.equal(tested.connectionTest.status, 'succeeded');
  assert.equal(tested.connectionTest.forRun, run.id);
  await f.cycle();
  assert.deepEqual(f.kinds().filter(kind => kind === 'test').length, 2, 'it is never tested again');
});

test('while the test runs the goal shows "connection test in progress" and the agent keeps one send lane', async t => {
  const gate = Promise.withResolvers();
  const f = await gated(t, { deliver: delayed(gate) });
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await f.engine.tick();
  assert.equal(f.engine.run(run.id).connectionCheck, 'running');
  assert.match(f.engine.run(run.id).reason, /^연결 테스트 중/);
  assert.equal(f.engine.running.has(f.session.id), true, 'the test holds the agent lane');
  await f.engine.tick();
  await f.engine.tick();
  assert.equal(f.store.all('deliveries').length, 0, 'extra ticks start no second test and queue no work');
  assert.equal(f.calls.length <= 1, true);
  gate.resolve();
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
});

test('a failed test blocks the goal with the reason and a next action; retry re-runs the test and then sends the work', async t => {
  const f = await gated(t), run = await f.create();
  f.adapters.diagnose = async () => ({ canTest: false, checks: [{ id: 'login', status: 'blocked', detail: 'CLI 로그인 상태를 확인하지 못했습니다.' }] });
  f.engine.change(run.id, 'resume');
  await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'ready', 'the first tick only starts the test');
  await f.cycle();
  const blocked = f.engine.run(run.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /^연결 테스트 실패: CLI 로그인 상태를 확인하지 못했습니다\. 다음 행동: .*다시 시도/);
  assert.equal(blocked.connectionCheck, 'failed');
  assert.equal(f.calls.length, 0, 'a failed preflight sends no model request');
  await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'blocked', 'it stays blocked until the user retries');
  f.adapters.diagnose = async () => ({ canTest: true, checks: [], modelCalls: 0 });
  f.engine.change(run.id, 'resume');
  assert.equal(f.engine.run(run.id).status, 'ready', 'retry is the normal resume');
  await f.cycle();
  await f.cycle();
  assert.deepEqual(f.kinds(), ['test', 'test', 'work']);
  assert.equal(f.engine.run(run.id).connectionCheck, null);
});

test('an uncertain test result is never retried: the goal stays blocked and asks for a new agent', async t => {
  const f = await gated(t, { deliver: async () => ({ status: 'uncertain', reason: 'no result' }) }), run = await f.create();
  f.engine.change(run.id, 'resume');
  await f.cycle();
  await f.cycle();
  const blocked = f.engine.run(run.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /^연결 테스트 실패: 전달 결과가 불확실합니다\. 다음 행동: 새 에이전트를 만들고/);
  const before = f.calls.length;
  await f.cycle();
  await f.cycle();
  assert.equal(f.calls.length, before, 'no replay after uncertainty');
  assert.throws(() => f.engine.change(run.id, 'resume'), /재연결/, 'the existing rule still asks to reconnect an unknown agent first');
});

test('an agent that already has a UUID, an app agent, or a disabled gate is never tested', async t => {
  const known = await gated(t), run = await known.create();
  const withUuid = known.engine.session(known.session.id);
  withUuid.nativeId = id();
  known.store.put('sessions', withUuid);
  known.engine.change(run.id, 'resume');
  await known.cycle();
  assert.deepEqual(known.kinds(), ['work'], 'a UUID means a real turn already happened');
  assert.equal(known.engine.needsConnectionTest({ transport: 'managed', interface: 'app', nativeId: null }), false);
  assert.equal(known.engine.needsConnectionTest({ transport: 'mailbox', interface: 'cli', nativeId: null }), false);
  assert.equal(known.engine.needsConnectionTest({ transport: 'managed', interface: 'cli', nativeId: null, connectionTest: { status: 'succeeded' } }), false);
  assert.equal(known.engine.needsConnectionTest({ transport: 'managed', interface: 'cli', nativeId: null }), true);
  const off = await gated(t, { gate: false }), second = await off.create();
  off.engine.change(second.id, 'resume');
  await off.cycle();
  assert.deepEqual(off.kinds(), ['work'], 'the gate is off unless the server turns it on');
});

test('pausing during the test keeps its result but sends no work; resuming later does not test again', async t => {
  const gate = Promise.withResolvers();
  const f = await gated(t, { deliver: delayed(gate) });
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await f.engine.tick();
  f.engine.change(run.id, 'pause');
  gate.resolve();
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
  const held = f.engine.session(f.session.id).connectionTest;
  assert.equal(held.status, 'paused', 'the answer in flight was kept and the next request was held at a checkpoint');
  assert.equal(held.checkpoint.nextTurn, 1);
  assert.equal(f.kinds().filter(kind => kind === 'test').length, 1, 'no second test request while paused');
  await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'paused');
  assert.equal(f.kinds().includes('work'), false, 'no work was sent while paused');
  f.engine.change(run.id, 'resume');
  await f.cycle();
  await f.cycle();
  assert.equal(f.kinds().filter(kind => kind === 'test').length, 2, 'the same test continues with only the remaining step');
  assert.equal(f.engine.session(f.session.id).connectionTest.status, 'succeeded');
  assert.equal(f.kinds().filter(kind => kind === 'work').length, 1);
});

test('the manual real-response test keeps its rule; only the goal about to start may test its own agent', async t => {
  const f = await gated(t), run = await f.create();
  assert.throws(() => f.engine.testSession(f.session.id), /진행 중인 목표/, 'a registered goal still blocks the manual test button');
  assert.doesNotThrow(() => { f.engine.testSession(f.session.id, { forRun: run.id }); }, 'the goal itself may, before any work was sent');
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
  const other = await gated(t), unrelated = await other.create();
  assert.throws(() => other.engine.testSession(other.session.id, { forRun: 'not-this-run' }), /진행 중인 목표/);
  other.store.put('deliveries', { id: id(), runId: unrelated.id, sessionId: other.session.id, status: 'succeeded', kind: 'work', attempts: [], version: 1 });
  assert.throws(() => other.engine.testSession(other.session.id, { forRun: unrelated.id }), /이미 작업 기록이 있어 자동 테스트를 할 수 없습니다/, 'not once work was already sent');
});

test('the own-start exception never applies when another open goal also uses the agent', async t => {
  const f = await gated(t), run = await f.create();
  f.store.put('runs', { ...f.engine.run(run.id), id: id() });
  assert.throws(() => f.engine.testSession(f.session.id, { forRun: run.id }), /진행 중인 목표/);
});

test('every place in src that builds the engine turns the connection gate on (serve is the only production entry point)', async () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src');
  const found = [];
  for (const name of await readdir(root, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const text = await readFile(path.join(root, name), 'utf8');
    for (const match of text.matchAll(/new Engine\([^;]*/g)) found.push({ name, args: match[0] });      // new Engine( 이 나오는 문장 전체
  }
  assert.deepEqual(found.map(f => f.name), ['cli.js'], 'one production entry point builds the engine');
  assert.match(found[0].args, /connectionGate: true/, 'serve turns the gate on');
});

const uuid = () => id();
const cycles = async (f, count) => { for (let i = 0; i < count; i++) await f.cycle(); };
const OK = ({ test, token, session }) => ({ status: 'succeeded', nativeId: session.nativeId || uuid(), result: test ? token : 'done' });

test('M1: a test that fails after its first turn already stored the UUID still blocks the goal, shows the failure and retries', async t => {
  const native = uuid();
  let attempts = 0;
  const f = await gated(t, { deliver: async args => {
    if (!args.test) return OK(args);
    attempts++;
    if (attempts === 1) {
      args.options.onEvent({ kind: 'identity', nativeId: native });
      return { status: 'refused', reason: 'CLI가 거절했습니다' };
    }
    return OK(args);
  } });
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await cycles(f, 2);
  const blocked = f.engine.run(run.id);
  assert.equal(f.engine.session(f.session.id).nativeId, native, 'the failed test left a UUID behind');
  assert.equal(blocked.status, 'blocked', 'the UUID must not let the goal through');
  assert.match(blocked.reason, /^연결 테스트 실패: CLI가 거절했습니다\. 다음 행동/);
  assert.equal(f.kinds().includes('work'), false, 'no work was sent on the failed test UUID');
  assert.doesNotThrow(() => f.engine.change(run.id, 'resume'), 'retry works even though a UUID is stored');
  assert.equal(f.engine.session(f.session.id).nativeId, null, 'no turn ever succeeded on that UUID, so it is dropped before the retry');
  await cycles(f, 3);
  assert.deepEqual(f.kinds(), ['test', 'test', 'test', 'work'], 'one failed call, then a fresh two-call test, then the work');
  assert.notEqual(f.engine.session(f.session.id).nativeId, native, 'the session now has the UUID of the successful test');
  assert.equal(f.engine.run(run.id).connectionCheck, null);
});

test('M1: when only the resume turn fails the goal is blocked, and the retry needs one call because the UUID exists', async t => {
  let turn = 0, phase = 'first';
  const f = await gated(t, { deliver: async args => {
    if (!args.test) return OK(args);
    if (phase === 'retry') return OK(args);
    return ++turn === 2 ? { status: 'refused', reason: '재개를 거절했습니다' } : OK(args);
  } });
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await cycles(f, 2);
  assert.equal(f.engine.run(run.id).status, 'blocked');
  assert.match(f.engine.run(run.id).reason, /재개를 거절했습니다/);
  assert.equal(f.kinds().includes('work'), false);
  const kept = f.engine.session(f.session.id).nativeId;
  phase = 'retry';
  f.engine.change(run.id, 'resume');
  assert.equal(f.engine.session(f.session.id).nativeId, kept, 'a UUID that answered the first turn is kept');
  await cycles(f, 3);
  assert.deepEqual(f.kinds(), ['test', 'test', 'test', 'work'], 'the retry is one resume call');
});

test('M1: an uncertain test that already left a UUID is never retried or resent', async t => {
  const f = await gated(t, { deliver: async args => {
    args.options.onEvent({ kind: 'identity', nativeId: uuid() });
    return { status: 'uncertain', reason: 'no result' };
  } });
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await cycles(f, 2);
  assert.equal(f.engine.session(f.session.id).nativeId !== null, true);
  assert.match(f.engine.run(run.id).reason, /^연결 테스트 실패: 전달 결과가 불확실합니다/);
  const before = f.calls.length;
  await cycles(f, 3);
  assert.equal(f.calls.length, before, 'no resend after uncertainty');
  assert.throws(() => f.engine.change(run.id, 'resume'), /재연결/);
});

test('M2: at the first start the work agent and the reviewer are tested in turn, so the review turn never waits on an untested reviewer', async t => {
  const f = await gated(t);
  const reviewer = await f.engine.createSession({ provider: 'claude', cwd: f.session.cwd, role: 'reviewer' });
  const reviewing = [{ label: 'review', type: 'reviewer' }];
  const run = await f.engine.createRun({ sessionId: f.session.id, reviewerId: reviewer.id, decisionFlow: false, goal: 'g', criteria: reviewing });
  f.engine.change(run.id, 'resume');
  await cycles(f, 6);
  const order = f.calls.map(c => `${c.session.id === f.session.id ? 'work' : 'reviewer'}:${c.kind}`);
  const expected = ['work:test', 'work:test', 'reviewer:test', 'reviewer:test', 'work:work'];
  assert.deepEqual(order.slice(0, 5), expected, 'both agents are tested before the first work request');
  assert.equal(f.engine.session(reviewer.id).connectionTest.status, 'succeeded');
});

test('M2: an untested agent used by another open goal, or with delivery records, ends blocked instead of waiting forever', async t => {
  const busy = await gated(t);
  const other = await busy.engine.createSession({ provider: 'codex', cwd: busy.session.cwd });
  const reviewing = [{ label: 'review', type: 'reviewer' }];
  const owner = await busy.engine.createRun({ sessionId: other.id, reviewerId: busy.session.id, decisionFlow: false, goal: 'a', criteria: reviewing });
  const run = await busy.create();
  assert.ok(owner.id && run.id);
  busy.engine.change(run.id, 'resume');
  await cycles(busy, 2);
  assert.equal(busy.engine.run(run.id).status, 'ready', 'the first two ticks still wait');
  assert.match(busy.engine.run(run.id).reason, /^연결 테스트 대기/);
  await cycles(busy, 1);
  assert.equal(busy.engine.run(run.id).status, 'blocked', 'the third consecutive refusal stops the goal');
  assert.match(busy.engine.run(run.id).reason, /^연결 테스트 실패: .*진행 중인 목표/);
  assert.equal(busy.calls.length, 0);
  const history = await gated(t), second = await history.create();
  history.store.put('deliveries', { id: uuid(), runId: 'old-run', sessionId: history.session.id, status: 'refused', kind: 'work', attempts: [], version: 1 });
  history.engine.change(second.id, 'resume');
  await cycles(history, 3);
  assert.equal(history.engine.run(second.id).status, 'blocked');
  assert.match(history.engine.run(second.id).reason, /^연결 테스트 실패: 이 에이전트는 이미 작업 기록이 있어/);
  assert.equal(history.calls.length, 0, 'an agent with older delivery records is not tested automatically');
});

test('S1: pausing or stopping clears the "connection test in progress" mark (the test result is still recorded)', async t => {
  for (const action of ['pause', 'stop']) {
    const gate = Promise.withResolvers();
    const f = await gated(t, { deliver: delayed(gate) });
    const run = await f.create();
    try {
      f.engine.change(run.id, 'resume');
      await f.engine.tick();
      assert.equal(f.engine.run(run.id).connectionCheck, 'running', action);
      f.engine.change(run.id, action);
      assert.equal(f.engine.run(run.id).connectionCheck, null, `${action} ends the in-progress mark`);
    } finally {
      gate.resolve();
      await Promise.all([...f.engine.running.values()].map(job => job.promise));
    }
    const recorded = f.engine.session(f.session.id).connectionTest.status;
    assert.equal(recorded, action === 'pause' ? 'paused' : 'blocked',
      'pause keeps the answer in flight as a checkpoint; stop aborts the test and records that');
  }
});

test('S2: the retry button is hidden when the reviewer, not only the work agent, had an uncertain test', async () => {
  const source = await readFile(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public', 'views', 'run.js'), 'utf8');
  assert.match(source, /\[s,reviewer\]\.some\(x=>x\?\.connectionTest\?\.status==='uncertain'\)/);
});

test('S3: a test interrupted by a server restart is flagged, and resuming starts a new test without a failure card', async t => {
  const f = await gated(t), run = await f.create();
  const session = f.engine.session(f.session.id);
  session.connectionTest = { status: 'running', modelCalls: 0, forRun: run.id, id: 'cut', responses: [] };
  f.store.put('sessions', session);
  f.store.recover();
  const cut = f.engine.session(f.session.id);
  assert.deepEqual([cut.connectionTest.status, cut.connectionTest.interrupted, cut.state], ['blocked', true, 'disconnected']);
  f.engine.change(run.id, 'resume');
  assert.equal(f.engine.run(run.id).status, 'ready', 'resume works although the restart left the agent disconnected');
  await f.cycle();
  assert.notEqual(f.engine.run(run.id).status, 'blocked', 'no failure card for an interrupted test');
  await cycles(f, 2);
  assert.deepEqual(f.kinds(), ['test', 'test', 'work']);
  const withCalls = await gated(t);
  const other = withCalls.engine.session(withCalls.session.id);
  other.connectionTest = { status: 'running', modelCalls: 1, responses: [] };
  withCalls.store.put('sessions', other);
  withCalls.store.recover();
  const kept = withCalls.engine.session(other.id).connectionTest;
  assert.deepEqual([kept.status, kept.interrupted], ['uncertain', true]);
});

test('an agent whose old test failed but whose real work request succeeded afterwards passes the gate without any model call', async t => {
  const f = await gated(t), run = await f.create();
  const session = f.engine.session(f.session.id);
  session.nativeId = uuid();
  session.connectionTest = { id: 'old', status: 'blocked', startedAt: 1000, finishedAt: 2000, reason: '예전 수동 테스트 실패', modelCalls: 0, responses: [] };
  f.store.put('sessions', session);
  const delivery = {
    id: uuid(), runId: 'earlier-run', sessionId: session.id, kind: 'work', status: 'succeeded', createdAt: 2500, finishedAt: 3000, attempts: [], version: 1
  };
  f.store.put('deliveries', delivery);
  assert.equal(f.engine.needsConnectionTest(f.engine.session(session.id)), false, 'real work succeeded after the failed test');
  const marks = [
    ['older success', { finishedAt: 1500 }], ['not work or review', { kind: 'resource_plan', finishedAt: 3000 }],
    ['not succeeded', { status: 'refused', finishedAt: 3000 }]
  ];
  for (const [label, change] of marks) {
    f.store.put('deliveries', { ...delivery, ...change });
    assert.equal(f.engine.needsConnectionTest(f.engine.session(session.id)), true, `${label} does not count as passing`);
  }
  f.store.put('deliveries', { ...delivery });
  f.engine.change(run.id, 'resume');
  await cycles(f, 2);
  assert.deepEqual(f.kinds(), ['work'], 'no test call, the goal just runs');
  const uncertain = f.engine.session(session.id);
  uncertain.connectionTest = { ...uncertain.connectionTest, status: 'uncertain' };
  assert.equal(f.engine.needsConnectionTest(uncertain), true, 'an uncertain test is never excused by later deliveries');
});

test('S-1: a restart clears the "connection test in progress" mark and the wait count but keeps the failure mark', async t => {
  const f = await gated(t);
  const running = await f.create();
  const second = await f.engine.createSession({ provider: 'codex', cwd: f.session.cwd });
  const failed = await f.engine.createRun({ sessionId: second.id, decisionFlow: false, goal: 'second', criteria: [{ label: 'c', type: 'manual' }] });
  for (const [run, mark] of [[running, 'running'], [failed, 'failed']]) {
    const row = f.engine.run(run.id);
    row.connectionCheck = mark;
    row.connectionWaits = 2;
    row.connectionWaitReason = '이유';
    f.store.put('runs', row);
  }
  f.store.recover();
  const [a, b] = [f.engine.run(running.id), f.engine.run(failed.id)];
  assert.deepEqual([a.connectionCheck, a.connectionWaits, a.connectionWaitReason], [null, 0, null]);
  assert.deepEqual([b.connectionCheck, b.connectionWaits], ['failed', 0], 'the failure card mark stays');
});

test('the limit paths clear the "connection test in progress" mark (time limit and iteration limit)', async t => {
  let time = 1e12;
  const gate = Promise.withResolvers();
  const f = await gated(t, { deliver: delayed(gate), clock: () => time });
  const run = await f.engine.createRun({ sessionId: f.session.id, decisionFlow: false, goal: 'g', maxMinutes: 1, criteria: [{ label: 'c', type: 'manual' }] });
  try {
    f.engine.change(run.id, 'resume');
    await f.engine.tick();
    assert.equal(f.engine.run(run.id).connectionCheck, 'running');
    time += 2 * 60000;
    await f.engine.tick();
    assert.equal(f.engine.run(run.id).status, 'limit_reached');
    assert.equal(f.engine.run(run.id).connectionCheck, null, 'the time limit ends the mark');
  } finally {
    gate.resolve();
    await Promise.all([...f.engine.running.values()].map(job => job.promise));
  }
  const second = await gated(t);
  const other = await second.create();
  second.engine.change(other.id, 'resume');
  const row = second.engine.run(other.id);
  row.connectionCheck = 'running';
  row.iteration = row.limits.iterations;
  second.store.put('runs', row);
  second.engine.session(second.session.id);
  await second.engine.tick();
  assert.equal(second.engine.run(other.id).status, 'limit_reached');
  assert.equal(second.engine.run(other.id).connectionCheck, null, 'the iteration limit ends the mark too');
});

test('waits are counted only while the reason stays the same, and pausing or stopping resets the count', async t => {
  const f = await gated(t);
  const other = await f.engine.createSession({ provider: 'codex', cwd: f.session.cwd });
  const reviewing = [{ label: 'review', type: 'reviewer' }];
  const owner = await f.engine.createRun({ sessionId: other.id, reviewerId: f.session.id, decisionFlow: false, goal: 'a', criteria: reviewing });
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await cycles(f, 2);
  assert.equal(f.engine.run(run.id).connectionWaits, 2);
  f.engine.change(owner.id, 'stop');
  f.store.put('deliveries', { id: uuid(), runId: 'old', sessionId: f.session.id, status: 'refused', kind: 'work', attempts: [], version: 1 });
  await cycles(f, 1);
  assert.equal(f.engine.run(run.id).connectionWaits, 1, 'a different reason starts counting again');
  assert.equal(f.engine.run(run.id).status, 'ready');
  await cycles(f, 2);
  assert.equal(f.engine.run(run.id).status, 'blocked', 'three in a row for the same reason');
  assert.match(f.engine.run(run.id).reason, /이미 작업 기록이 있어/);
  const again = await gated(t);
  const busy = await again.engine.createSession({ provider: 'codex', cwd: again.session.cwd });
  await again.engine.createRun({ sessionId: busy.id, reviewerId: again.session.id, decisionFlow: false, goal: 'a', criteria: reviewing });
  const mine = await again.create();
  again.engine.change(mine.id, 'resume');
  await cycles(again, 2);
  assert.equal(again.engine.run(mine.id).connectionWaits, 2);
  again.engine.change(mine.id, 'pause');
  assert.deepEqual([again.engine.run(mine.id).connectionWaits, again.engine.run(mine.id).connectionWaitReason], [0, null]);
});

test('WSL S-1: a failed test whose failure response carries a UUID never keeps it, and the retry opens the session under a new requested ID', async t => {
  const native = uuid();
  let attempts = 0;
  const f = await gated(t, { deliver: async args => {
    if (!args.test) return OK(args);
    if (++attempts === 1) return { status: 'refused', reason: 'CLI가 거절했습니다', nativeId: native };      // 실패 응답에도 UUID가 들어 있다
    return OK(args);
  } });
  const requested = f.engine.session(f.session.id).requestedId;
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await cycles(f, 2);
  assert.equal(f.engine.run(run.id).status, 'blocked');
  assert.doesNotThrow(() => f.engine.change(run.id, 'resume'));
  const after = f.engine.session(f.session.id);
  assert.equal(after.nativeId, null, 'a UUID that never answered a turn is dropped even when the failure response named it');
  assert.notEqual(after.requestedId, requested, 'the failed attempt may have saved the old requested ID; the retry must not reuse it');
  assert.match(after.requestedId, /^[0-9a-f-]{36}$/);
  await cycles(f, 3);
  assert.deepEqual(f.kinds(), ['test', 'test', 'test', 'work']);
});

test('WSL S-1: a failure before any UUID was known also moves the session to a new requested ID, while a UUID that answered keeps both', async t => {
  let attempts = 0;
  const f = await gated(t, { deliver: async args => (args.test && ++attempts === 1 ? { status: 'refused', reason: '거절' } : OK(args)) });
  const requested = f.engine.session(f.session.id).requestedId;
  const run = await f.create();
  f.engine.change(run.id, 'resume');
  await cycles(f, 2);
  f.engine.change(run.id, 'resume');
  assert.notEqual(f.engine.session(f.session.id).requestedId, requested);
  const kept = await gated(t, { deliver: async args => (args.test && args.session.nativeId ? { status: 'refused', reason: '재개 거절' } : OK(args)) });
  const keptRequested = kept.engine.session(kept.session.id).requestedId;
  const second = await kept.create();
  kept.engine.change(second.id, 'resume');
  await cycles(kept, 2);
  assert.equal(kept.engine.run(second.id).status, 'blocked');
  const uuidKept = kept.engine.session(kept.session.id).nativeId;
  assert.ok(uuidKept, 'the first turn answered and left a UUID');
  kept.engine.change(second.id, 'resume');
  assert.equal(kept.engine.session(kept.session.id).nativeId, uuidKept);
  assert.equal(kept.engine.session(kept.session.id).requestedId, keptRequested, 'a session with a working UUID keeps its requested ID');
});
