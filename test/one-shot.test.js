import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { ONE_SHOT_KINDS } from '../src/goals/one-shot.js';
import { recoveredDelivery } from '../src/goals/restart-policy.js';

async function world(t) {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  const session = { id: 'sess-1', instance: 'i1', nativeId: 'n1', provider: 'codex', state: 'idle', interface: 'cli', transport: 'managed', name: 's', mode: 'read-only' };
  store.put('sessions', session);
  const delivery = { id: 'd-1', runId: null, projectId: 'p', version: 0, sessionId: session.id, instance: session.instance, kind: 'intake_suggest', body: '본문', status: 'running', createdAt: 1, attempts: [], result: null, evaluated: true };
  store.put('deliveries', delivery);
  return { store, engine, session, delivery };
}

test('one-shot: oneShotSend registers the running mark while the model call is open and clears it afterwards, a failing call gives null, and oneShotClose writes the record once', async t => {
  const w = await world(t);let seen = null;const events = [];
  w.engine.deliverAgent = async (session, delivery, options) => { await Promise.resolve();seen = { running: w.engine.running.get(session.id), mode: session.mode, hasSignal: Boolean(options.signal), timeoutMs: options.timeoutMs };options.onEvent({ kind: 'stream', entry: { type: 'text', text: 'x' } });return { status: 'succeeded', result: '답', usage: { total: 3 }, actualModel: 'm' }; };
  w.engine.recordStream = (id, entry) => events.push([id, entry.type]);
  const result = await w.engine.oneShotSend({ delivery: w.delivery, session: w.session, controller: new AbortController(), timeoutMs: 1234, stream: '요약 글', bind: true, running: { runId: null, kind: 'intake_suggest', projectId: 'p' } });
  assert.deepEqual([result.status, seen.mode, seen.hasSignal, seen.timeoutMs, seen.running.kind, seen.running.deliveryId], ['succeeded', 'read-only', true, 1234, 'intake_suggest', 'd-1']);
  assert.equal(w.engine.running.has(w.session.id), false, 'cleared after the call');
  assert.deepEqual(events.map(e => e[1]), ['supervisor', 'text'], 'a supervisor entry first, then streamed entries');
  w.engine.deliverAgent = async () => { throw new Error('boom'); };
  assert.equal(await w.engine.oneShotSend({ delivery: w.delivery, session: w.session, controller: new AbortController(), timeoutMs: 1, running: { kind: 'x' } }), null, 'unknown whether it was sent');
  const record = w.engine.oneShotClose(w.delivery, { status: 'succeeded', result: '답', finishedAt: 5 }, { result, stream: false, drain: false });
  assert.deepEqual([record.status, record.result, record.actualModel, w.store.get('deliveries', 'd-1').finishedAt], ['succeeded', '답', 'm', 5]);
});

test('one-shot: the restart policy closes exactly these kinds as abandoned instead of uncertain', () => {
  for (const kind of ONE_SHOT_KINDS) assert.equal(recoveredDelivery({ id: 'x', kind, status: 'running' }).status, 'abandoned', kind);
  assert.equal(recoveredDelivery({ id: 'x', kind: 'work', status: 'running' }).status, 'uncertain');
});

// 결함 D4: 같은 작업 안에서 보낸 형식 수정 요청이 끝나면 앞의 진행 표시를 되돌리는데, 그동안 원래 작업이 이미 끝나 표시를 지웠다면 끝난 작업이 「진행 중」으로 되살아났다.
test('D4: a repair request restores the earlier running mark only if that work is still running; a finished work is not resurrected', async t => {
  const w = await world(t);
  try {
  const original = { controller: new AbortController(), promise: new Promise(() => {}), sessionId: w.session.id, deliveryId: 'work-1', kind: 'work', runId: 'r1' };
  w.engine.running.set(w.session.id, original);
  w.engine.deliverAgent = async () => ({ status: 'succeeded', result: 'ok' });
  await w.engine.oneShotSend({ delivery: w.delivery, session: w.session, controller: new AbortController(), timeoutMs: 1, running: { kind: 'quiet_format' }, restoreRunning: true });
  assert.equal(w.engine.running.get(w.session.id), original, 'the work was still running: its mark is back');
  w.engine.running.set(w.session.id, original);
  w.engine.deliverAgent = async () => { await Promise.resolve();w.engine.running.delete(w.session.id);return { status: 'succeeded', result: 'ok' }; };      // the original work finishes (and clears the mark) while the repair is open
  await w.engine.oneShotSend({ delivery: w.delivery, session: w.session, controller: new AbortController(), timeoutMs: 1, running: { kind: 'quiet_format' }, restoreRunning: true });
  assert.equal(w.engine.running.has(w.session.id), false, 'the finished work stays finished');
  } finally { w.engine.running.clear(); }      // a failing assertion must not leave a never-ending mark that blocks shutdown
});

// 결함 D34: 서버를 멈출 때 목표마다 전달 전체를 훑었다(목표 수 × 전달 수).
test('D34: stopping the server does not read the whole delivery table once per goal', async t => {
  const w = await world(t);
  for (let i = 0; i < 6; i++) w.store.put('runs', { id: `r${i}`, projectId: null, status: 'awaiting_user', version: 1, goal: 'g', criteria: [], sessionId: w.session.id, createdAt: i, evidenceSeq: 0 });
  const original = w.store.all.bind(w.store);let deliveryScans = 0;
  w.store.all = table => { if (table === 'deliveries') deliveryScans++;return original(table); };
  w.engine.beginShutdown('abort');
  w.store.all = original;
  assert.ok(deliveryScans <= 1, `the delivery table was scanned ${deliveryScans} times for 6 goals`);
});
