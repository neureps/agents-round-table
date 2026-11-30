import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { quietReady } from './helpers/quiet-v2.js';

// 대화로 맡긴 지시가 시작되기를 기다리는 동안 자동 진행은 같은 일을 다시 계획하거나 먼저 시작하지 않는다.
// 2026-11-30 사용자 결정(「권장대로 가」): 지시는 임시 완료(사용자 확인 대기) 목표를 기다리지 않으므로, 그런 목표 때문에 지시도 계획의 다음 목표도 서지 않는다. 진행 중·일시정지·막힘을 기다리는 동안의 규칙은 그대로다.
async function world(t) {
  let at = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-wait-instruction-')));
  const store = new Store(), engine = new Engine(store, { now: () => at++ });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'W' });
  await quietReady(engine, store, project.id, { folder });
  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', revision: 1, spec: { outcome: '다음 계획' }, sources: {}, questions: [], planApprovalRequired: true, firstGoals: [], goalChoices: [] });
  store.put('projects', saved);
  const script = [], sent = [];
  engine.deliverAgent = async (session, delivery) => {
    sent.push(delivery.kind);
    const next = delivery.kind === 'autopilot_next' ? script.shift() : null;
    const reply = typeof next === 'function' ? next() : next;
    return { status: 'succeeded', result: JSON.stringify(reply ?? {}), nativeId: session.nativeId || id() };
  };
  engine.setProjectQuietMode(project.id, true);
  const done = { id: id(), projectId: project.id, status: 'completed', goal: '끝난 목표', version: 1, createdAt: 1, criteria: [] };
  store.put('runs', done);
  const order = (extra = {}) => store.put('meta', { id: 'chat-action:w:1', kind: 'chat-action', projectId: project.id, deliveryId: 'w', n: 1, type: 'start_goal', status: 'waiting', summary: '새 목표', userText: '새 목표로 진행해 주세요', at: 1000, args: { sentence: '화면 디자인 다시 적용\n본문', title: '화면 디자인 다시 적용' }, ...extra });
  const get = () => store.get('projects', project.id);
  return { store, engine, id: project.id, script, done, order, get,
    asks: () => sent.filter(k => k === 'autopilot_next').length, steps: () => (get().autopilot.log || []).map(e => e.step) };
}
const proposal = { done: false, reason: '남은 일', goals: [{ title: '화면 디자인 적용', description: '화면에 디자인을 적용합니다.' }] };

for (const type of ['start_goal', 'fix_goal']) {
  test(`while a chat ${type} instruction waits to start, the project does not ask what is left`, async t => {
    const w = await world(t);w.order({ type });
    w.script.push(proposal);
    for (let i = 0; i < 4; i++) await w.engine.autoGoals(w.id, [w.done]);
    assert.equal(w.asks(), 0, 'no model call');
    assert.equal(w.get().intake.firstGoals.length, 0);
    assert.equal(w.steps().filter(s => s === 'next-goals:wait-instruction').length, 1, 'recorded once, not per tick');
    assert.equal(w.get().autopilot.stopped ?? null, null);
    w.order({ type, status: 'applied' });
    await w.engine.autoGoals(w.id, [w.done]);
    assert.equal(w.asks(), 1, 'asks once the instruction has been applied');
  });
}

test('a proposed candidate does not start ahead of a waiting chat instruction', async t => {
  const w = await world(t);
  const p = w.get();p.intake.planApprovalRequired = false;p.intake.firstGoals = [{ title: '화면 디자인 적용', description: '설명' }];p.intake.goalChoices = [{ id: id(), index: 0, status: 'proposed' }];w.store.put('projects', p);
  w.order();
  await w.engine.autoGoals(w.id, [w.done]);
  assert.equal(w.steps().includes('start-goal:0'), false);
  assert.equal(w.get().intake.goalChoices[0].status, 'proposed');
  assert.equal(w.store.all('runs').filter(r => r.projectId === w.id).length, 1);
});

test('next goals that arrive after the user ordered a goal in chat are discarded, not added to the plan', async t => {
  const w = await world(t);
  w.script.push(() => { w.order();return proposal; });
  await w.engine.autoGoals(w.id, [w.done]);
  assert.equal(w.asks(), 1);
  assert.equal(w.get().intake.firstGoals.length, 0);
  assert.equal(w.get().intake.goalChoices.length, 0);
  assert.equal(w.steps().at(-1), 'next-goals:wait-instruction');
  assert.equal(w.get().autopilot.asking, false);
});

test('next goals that arrive after another goal was started are discarded, and the question is asked again once that goal ended', async t => {
  const w = await world(t);
  const other = { id: id(), projectId: w.id, status: 'waiting_result', goal: '화면 디자인 다시 적용', version: 1, createdAt: 2, criteria: [] };
  w.script.push(() => { w.store.put('runs', other);return proposal; });
  await w.engine.autoGoals(w.id, [w.done]);
  assert.equal(w.get().intake.firstGoals.length, 0);
  assert.equal(w.steps().at(-1), 'next-goals:wait-open');
  const ended = { ...other, status: 'completed' };w.store.put('runs', ended);
  w.script.push(proposal);
  await w.engine.autoGoals(w.id, [w.done, ended]);
  assert.equal(w.asks(), 2);
  assert.equal(w.get().intake.firstGoals.length, 1, 'a fresh answer is used');
});

test('the Quiet Mode delegate does not start a candidate while a chat instruction waits', async t => {
  const w = await world(t);
  const items = ['intakegoal', 'confirm'].map(kind => ({ id: `${kind}:1`, kind, projectId: w.id, here: true, options: [{ id: 'approve' }] }));
  const picked = () => w.engine.quietLoopCandidates(w.get(), items).map(i => i.kind);
  assert.equal(picked().length, 2);
  w.order();
  assert.deepEqual(picked(), ['confirm']);
});

test('a goal that only waits for the user’s confirmation stops neither a chat order nor, after it, the plan', async t => {
  const w = await world(t);
  const provisional = { id: id(), projectId: w.id, status: 'awaiting_user', provisionalDone: { generation: 1, at: 1 }, goal: '확인만 남은 목표', version: 1, createdAt: 2, criteria: [] };
  w.store.put('runs', provisional);
  w.order({ actor: { channel: 'local' } });
  for (let i = 0; i < 40; i++) { await w.engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); }
  const row = w.store.get('meta', 'chat-action:w:1');
  assert.equal(row.status, 'applied', `${row.status} ${row.reason}`);
});
