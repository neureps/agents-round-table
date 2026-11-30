import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

// 결함 151(2026-11-29): 도는 목표에 대화로 준 수정 지시가 「목표를 일시정지하지 못해」 바로 실패로 남았고, 그 뒤 목표가 고쳐져 수행된 다음에도 「적용하지 못한 지시」 카드가 그대로였다.
function world(t, { status = 'waiting_result', delivery = null } = {}) {
  let at = 1_000_000;
  const store = new Store(), engine = new Engine(store, { now: () => ++at });
  t.after(async () => { await engine.shutdown(); store.close(); });
  store.put('projects', { id: 'p', name: 'Game', createdAt: 1 });
  store.put('sessions', { id: 's', name: 'w', provider: 'claude', state: 'idle', role: 'actor', cwd: '/tmp', createdAt: 1 });
  const run = { id: 'r', projectId: 'p', status, version: 1, goal: '렌더', startedAt: 1, createdAt: 1, criteria: [], sessionId: 's', iteration: 1, limits: {} };
  store.put('runs', run);
  if (delivery) store.put('deliveries', { id: 'd', runId: 'r', projectId: 'p', sessionId: 's', kind: 'work', status: delivery, version: 1, createdAt: 2 });
  return { store, engine, get: () => store.get('runs', 'r') };
}
test('a fix for a goal that is between requests is applied by pausing it; while a request runs it waits instead of failing', async t => {
  const calls = [];
  const w = world(t);
  w.engine.fixGoal = async key => { calls.push(w.store.get('runs', key).status);return w.store.get('runs', key); };
  await w.engine.applyDecisionFix('r', '커밋을 남기세요', { viaChat: true });
  assert.deepEqual(calls, ['paused']);
  const busy = world(t, { delivery: 'running' });
  await assert.rejects(busy.engine.applyDecisionFix('r', '커밋', { viaChat: true }), error => error.transient === true);
  const checking = world(t, { status: 'evaluating' });
  await assert.rejects(checking.engine.applyDecisionFix('r', '커밋', { viaChat: true }), error => error.transient === true);
  assert.equal(checking.get().status, 'evaluating', 'left alone');
  const held = world(t, { status: 'paused' });
  held.store.put('runs', { ...held.get(), projectPause: { id: 'x', at: 1 } });
  await assert.rejects(held.engine.applyDecisionFix('r', '커밋', { viaChat: true }), error => error.transient === true);
});
test('a failed instruction whose goal was changed or finished afterwards says it may already be done', t => {
  const w = world(t);
  w.store.put('meta', { id: 'chat-action:x:0', kind: 'chat-action', projectId: 'p', type: 'fix_goal', status: 'refused', at: 10, args: { runId: 'r', text: '커밋을 남기세요' }, summary: '커밋 지시', reason: '목표를 일시정지하지 못했습니다.', userText: '커밋해' });
  const card = () => w.engine.chatFailItems()[0];
  assert.match(card().title, /적용하지 못한 지시/);
  for (const change of [{ version: 2 }, { status: 'completed' }]) {
    w.store.put('runs', { ...w.get(), version: 1, status: 'waiting_result', ...change });
    assert.match(card().title, /반영됐는지 확인/);assert.match(card().detail, /그 뒤에 이 목표가 (고쳐졌|끝났)/);
    assert.equal(card().options.find(o => o.id === 'drop').label, '이미 반영됨으로 닫기');
  }
});
