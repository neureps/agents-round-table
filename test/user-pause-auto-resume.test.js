import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';

// 배포 전 리뷰(2026-11-30): 사용자가 멈춘 목표를 방해금지 재개 같은 사람이 아닌 경로가 다시 시작해, 일시정지 중에 파일을 썼다.
async function world(t) {
  let at = 1_000_000;
  const store = new Store(), adapters = new CliAdapters(), calls = [], gates = [], folders = [];
  adapters.deliver = (session, delivery, options) => {
    options.beforeDispatch?.();calls.push(delivery);
    return new Promise(resolve => gates.push(() => resolve({ status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({ criteria: [{ id: 'task', passed: true, reason: 'ok' }] }) })));
  };
  const engine = new Engine(store, { adapters, now: () => at++ });
  t.after(async () => { for (const open of gates.splice(0)) open();await engine.shutdown();store.close();for (const folder of folders) await rm(folder, { recursive: true, force: true }); });
  store.put('projects', { id: 'p', name: '시험 프로젝트', createdAt: 1 });
  const goal = async name => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-hold-')));folders.push(cwd);
    const session = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', name });
    const created = await engine.createRun({ projectId: 'p', sessionId: session.id, decisionFlow: false, goal: name, criteria: [{ id: 'task', type: 'actor', label: '할 일' }, { id: 'confirm', type: 'manual', label: '확인' }] });
    return engine.run(created.id);
  };
  // 대기 요청이 다 나가거나(또는 보류된 채) 더 바뀌지 않을 때까지 돌린다: 고정 시간만 기다리면 바쁜 기기에서 첫 요청이 늦게 나가 흔들렸다.
  const turn = async () => {
    let last = -1, still = 0;
    for (let i = 0; i < 400 && still < 3; i++) {
      await engine.tick();await new Promise(r => setTimeout(r, 5));
      const now = store.where('deliveries', 'status', 'queued').length + calls.length * 1000;
      still = now === last && i >= 20 ? still + 1 : 0;last = now;      // 적어도 20틱은 돌린다(요청이 만들어지고 나가는 데 몇 틱이 걸린다)
    }
  };
  return { engine, store, calls, goal, turn, run: key => engine.run(key), sent: key => calls.filter(d => d.runId === key).length };
}
const block = (w, key) => w.store.update('runs', key, r => { r.status = 'blocked';r.reason = '시험 막힘'; });
// X는 일하는 중, Y는 막힘인 채로 프로젝트를 일시정지한다.
async function pausedWithBlocked(t) {
  const w = await world(t), x = await w.goal('엑스'), y = await w.goal('와이');
  w.engine.change(x.id, 'resume');w.engine.change(y.id, 'resume');block(w, y.id);
  for (const d of w.store.where('deliveries', 'runId', y.id)) w.store.put('deliveries', { ...d, status: 'cancelled' });
  w.engine.pauseProject('p');
  return { w, x, y };
}

test('under a project pause, automatic recovery does not restart a goal that was blocked', async t => {
  const { w, y } = await pausedWithBlocked(t);
  w.engine.quietResumeRun('p', y.id);
  await w.turn();
  assert.equal(w.run(y.id).status, 'blocked');assert.equal(w.sent(y.id), 0);
  assert.throws(() => w.engine.change(y.id, 'resume', { by: 'quiet-lead' }), /일시정지/);
});

test('under a project pause, the blocked-goal check neither retries nor skips the goal', async t => {
  const { w, y } = await pausedWithBlocked(t);
  const project = w.store.get('projects', 'p');project.quietMode = { state: 'on', generation: 1 };w.store.put('projects', project);
  w.store.update('runs', y.id, r => { r.quietResume = { attempts: 1, nextAt: 0 }; });
  for (let i = 0; i < 3; i++) { w.engine.quietBlockedTick(w.store.get('projects', 'p'));w.engine.now = (now => () => now() + 3_600_000)(w.engine.now); }
  assert.equal(w.run(y.id).status, 'blocked');assert.ok(w.run(y.id).quietResume, 'the retry stays scheduled for after Resume');
  assert.equal(w.store.where('meta', 'projectId', 'p').filter(m => m.kind === 'quiet-decision').length, 0);
});

test('under a project pause, a fix from the Coordinator (Quiet Mode or chat) waits instead of restarting the goal', async t => {
  const { w, y } = await pausedWithBlocked(t);
  for (const services of [{ quietLead: true }, { viaChat: true }])
    await assert.rejects(w.engine.applyDecisionFix(y.id, '고쳐 주세요', services), error => error.transient === true && error.waits === 'user-pause');
  await assert.rejects(w.engine.fixGoal(y.id, '고쳐 주세요'), error => error.waits === 'user-pause');
  await w.turn();
  assert.equal(w.run(y.id).status, 'blocked');assert.equal(w.run(y.id).version, 1);assert.equal(w.sent(y.id), 0);
});

test('under a project pause, the user can still retry a blocked goal and it is sent', async t => {
  const { w, y } = await pausedWithBlocked(t);
  w.engine.change(y.id, 'resume', { human: true });
  await w.turn();
  assert.equal(w.sent(y.id), 1);assert.ok(w.store.get('projects', 'p').userPause, 'the other goals stay paused');
});

test('a queued request is not sent while the project is paused', async t => {
  const w = await world(t), y = await w.goal('와이');
  w.engine.change(y.id, 'resume');
  w.engine.enqueue(w.run(y.id), y.sessionId, 'work');w.store.update('runs', y.id, r => { r.status = 'waiting_result'; });
  const project = w.store.get('projects', 'p');project.userPause = { at: w.engine.now(), id: 'pause-1' };w.store.put('projects', project);
  await w.turn();
  assert.equal(w.sent(y.id), 0);assert.equal(w.store.where('deliveries', 'runId', y.id).at(-1).status, 'queued');
  w.engine.liftUserPause('p');
  await w.turn();
  assert.equal(w.sent(y.id), 1);
});

test('a goal the user paused on its own is not restarted by recovery, and its scheduled retry is dropped', async t => {
  const w = await world(t), y = await w.goal('와이');
  w.engine.change(y.id, 'resume');
  w.store.update('runs', y.id, r => { r.quietResume = { attempts: 1, nextAt: 0 }; });
  w.engine.change(y.id, 'pause');
  assert.equal(w.run(y.id).quietResume, undefined);
  w.engine.quietResumeRun('p', y.id);
  assert.throws(() => w.engine.change(y.id, 'resume', { by: 'quiet-lead' }), /일시정지/);
  await assert.rejects(w.engine.applyDecisionFix(y.id, '고쳐 주세요', { viaChat: true }), error => error.waits === 'goal-pause');
  await w.turn();
  assert.equal(w.run(y.id).status, 'paused');assert.equal(w.sent(y.id), 0);
  w.engine.change(y.id, 'resume', { human: true });
  await w.turn();
  assert.equal(w.sent(y.id), 1);
});

test('a pause made by Quiet Mode itself can still be resumed by it', async t => {
  const w = await world(t), y = await w.goal('와이');
  w.engine.change(y.id, 'resume');
  w.engine.change(y.id, 'pause', { by: 'quiet-lead' });
  w.engine.quietResumeRun('p', y.id);
  await w.turn();
  assert.equal(w.sent(y.id), 1);
});
