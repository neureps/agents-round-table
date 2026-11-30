import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id, hash } from '../src/core/util.js';
import { sessionFingerprint } from '../src/goals/no-progress-review.js';

// 2026-11-29 운영 결함: 진척 없음 복구 중에 쉬던 총괄이 다시 연결되면(등록 세대만 바뀜) 「담당자가 바뀌었다」며 결정 안내를 보내지 않고 사용자에게 넘겼다.
async function world(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-reconnect-')));
  const store = new Store(), calls = [], adapters = new CliAdapters();
  adapters.deliver = async (s, d, opts) => { opts.beforeDispatch?.();calls.push(d.kind);
    if (d.kind === 'work') return { status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify({ criteria: [{ id: 'task', passed: false, reason: '미충족' }] }) };
    if (d.kind === 'review') return { status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify({ criteria: [], feedback: '독립 리뷰' }) };
    return { status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify({ criteria: [], decision: { action: 'revise', summary: '보완', reason: '검토', recommendation: '보완', nextAction: '확인', options: [{ label: '확인', impact: '없음' }] } }) };
  };
  const engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown();store.close(); });
  const make = extra => engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', ...extra });
  const lead = await make(), worker = await make(), reviewer = await make({ mode: 'read-only', role: 'reviewer' });
  const created = await engine.createRun({ sessionId: lead.id, workerId: worker.id, reviewerId: reviewer.id, decisionFlow: true, delegateDecisions: true, goal: 'Small local task', criteria: [{ id: 'task', type: 'actor', label: '작업' }, { id: 'confirm', type: 'manual', label: '확인' }] });
  const run = engine.run(created.id);run.requiresReservation = true;run.reservationSkipped = true;store.put('runs', run);engine.change(run.id, 'resume');
  const cycle = async () => { await engine.tick();await Promise.all([...engine.running.values()].map(j => j.promise)); };
  await cycle();await cycle();
  assert.equal(engine.run(run.id).noProgressReview.stage, 'review');
  // 대기 중 프로세스 종료: 끊김 표시만 있고 다음 전달 때 다시 연결한다.
  const idleExit = (key, change = {}) => store.update('sessions', key, s => { Object.assign(s, { state: 'disconnected', restartRecovered: true }, change); });
  return { store, engine, calls, cycle, lead, worker, reviewer, idleExit, run: () => engine.run(run.id), of: kind => store.where('deliveries', 'runId', run.id).filter(d => d.kind === kind) };
}

test('a lead that reconnects while the recovery runs is the same agent: the decision request is sent and answered', async t => {
  const w = await world(t);
  w.idleExit(w.lead.id);
  await w.cycle();await w.cycle();
  assert.notEqual(w.store.get('sessions', w.lead.id).instance, w.lead.instance, 'it did reconnect');
  assert.deepEqual(w.of('decision').map(d => d.status), ['succeeded']);
  assert.ok(['followup', 'final_review', 'done'].includes(w.run().noProgressReview.stage), w.run().noProgressReview.stage);
});

test('a reviewer that reconnects before the recovery review is sent still gets it', async t => {
  const w = await world(t);
  w.idleExit(w.reviewer.id);
  // 이미 대기 중인 요청은 옛 세대로 만들어졌으므로 취소되고 다시 보낼 수 있어야 한다: 복구 연결 자체는 그대로다.
  w.engine.reviveRestarted(w.reviewer.id);
  assert.equal(w.engine.noProgressBinding(w.run()), true);
});

for (const [what, change] of [['model', { model: 'another-model' }], ['work folder', { cwd: '/tmp/elsewhere' }], ['mode', { mode: 'read-only' }], ['effort', { effort: 'low' }]]) {
  test(`a lead whose ${what} changed is a different agent: the recovery stays blocked`, async t => {
    const w = await world(t);
    w.store.update('sessions', w.lead.id, s => { Object.assign(s, change); });
    assert.equal(w.engine.noProgressBinding(w.run()), false);
    await w.cycle();await w.cycle();
    assert.ok(!w.of('decision').some(d => d.status === 'succeeded'));
  });
}

test('a recovery recorded before this change still matches while its agents are unchanged', async t => {
  const w = await world(t), run = w.run();
  for (const key of Object.keys(run.noProgressReview.sessions)) {
    const s = w.store.get('sessions', key);
    run.noProgressReview.sessions[key] = hash(JSON.stringify([s.id, s.instance, s.provider, s.cwd, s.mode, s.transport, s.interface, s.connection, s.authMode, s.model, s.effort, s.appHostId, s.hostId, s.nodeId]));
  }
  w.store.put('runs', run);
  assert.equal(w.engine.noProgressBinding(w.run()), true);
  assert.notEqual(sessionFingerprint(w.store.get('sessions', w.lead.id)), run.noProgressReview.sessions[w.lead.id]);
});

test('an asked-for recovery reuses the review of a reviewer that has reconnected since', async t => {
  const w = await world(t), first = w.run(), reviewer = w.store.get('sessions', w.reviewer.id);
  for (const d of w.of('review')) w.store.purge('deliveries', d.id);
  Object.assign(first, { noProgressReview: undefined, status: 'blocked', reason: '연속 검증 진척 없음 상한에 도달했습니다.', noProgress: first.limits.noProgress, reviewedIteration: first.iteration, reviewFeedback: '기존 독립 검토: 부족', reviewPending: false });
  w.store.put('runs', first);
  const work = w.store.get('deliveries', first.lastDeliveryId);work.evaluated = true;w.store.put('deliveries', work);
  const existing = { id: id(), runId: first.id, version: first.version, sessionId: reviewer.id, instance: reviewer.instance, kind: 'review', status: 'succeeded', evaluated: true, inReplyTo: work.id, result: '기존 독립 검토: 부족', createdAt: Date.now() };
  w.store.put('deliveries', existing);
  w.idleExit(reviewer.id);w.engine.reviveRestarted(reviewer.id);
  const started = w.engine.startNoProgressReview(first.id);
  assert.equal(started.noProgressReview.reviewId, existing.id);assert.equal(w.of('review').length, 1);
});

test('reconnecting keeps the record of which agents a goal owns, so they are still cleaned up and a start can continue', async t => {
  const w = await world(t), session = w.store.update('sessions', w.worker.id, s => { Object.assign(s, { createdFor: 'p', createdForRunId: w.run().id, ownership: 'exclusive' }); });
  const owned = w.store.get('sessions', w.worker.id);
  const snapshot = { provider: owned.provider, cwd: owned.cwd, mode: owned.mode, model: owned.model ?? null, effort: owned.effort ?? null, role: owned.role, interface: owned.interface, connection: owned.connection ?? null, transport: owned.transport, createdFor: 'p', createdForRunId: w.run().id, ownership: 'exclusive' };
  w.store.put('meta', { id: 'goal-role-owned:x', kind: 'goal-role-owned', runId: w.run().id, sessionId: owned.id, instance: owned.instance, ownership: 'exclusive', bindingSnapshot: snapshot });
  w.store.put('meta', { id: 'goal-start:x', kind: 'goal-start', status: 'preparing', runId: w.run().id, roles: { worker: { status: 'ready', ownership: 'exclusive', sessionId: owned.id, instance: owned.instance, binding: { sessionId: owned.id, instance: owned.instance }, bindingSnapshot: snapshot } } });
  w.idleExit(owned.id);w.engine.reviveRestarted(owned.id);
  const now = w.store.get('sessions', owned.id).instance;
  assert.equal(w.store.get('meta', 'goal-role-owned:x').currentInstance, now);
  assert.equal(w.store.get('meta', 'goal-start:x').roles.worker.binding.instance, now);
});
