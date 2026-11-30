import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { plainTitle } from '../src/goals/plain-report.js';
import { transition } from '../src/goals/run-state.js';

// 2026-11-30 운영: 사용자 확인을 기다리게 둔 목표(임시 완료) 때문에 「앞 목표가 끝나면」 지시가 바로 적용됐고, 곧 들어온 수정 요청으로 두 목표가 같은 작업 폴더에서 동시에 파일을 고쳤다.
async function world(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-writer-')));
  let at = 1_000_000;
  const store = new Store(), adapters = new CliAdapters(), calls = [], gates = [];
  adapters.deliver = (s, d, opts) => { opts.beforeDispatch?.();calls.push(d);return new Promise(resolve => gates.push(() => resolve({ status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify({ criteria: [{ id: 'task', passed: true, reason: '됨' }] }) }))); };
  const engine = new Engine(store, { adapters, now: () => at++ });
  t.after(async () => { for (const open of gates.splice(0)) open();await engine.shutdown();store.close(); });
  const goal = async name => {
    const session = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', name });
    const run = await engine.createRun({ sessionId: session.id, decisionFlow: false, goal: name, criteria: [{ id: 'task', type: 'actor', label: '작업' }, { id: 'confirm', type: 'manual', label: '확인' }] }).catch(() => null);
    return run;
  };
  const first = await goal('첫 목표');
  // 같은 폴더의 둘째 목표는 만드는 길에서 막히므로, 임시 완료로 자리가 비었던 때처럼 저장소에 직접 둔다.
  const other = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', name: 'w2' });
  const second = { ...store.get('runs', first.id), id: id(), goal: '둘째 목표', sessionId: other.id, createdAt: at++ };
  for (const r of [store.get('runs', first.id), second]) { r.projectId = 'p';store.put('runs', r); }
  store.put('projects', { id: 'p', name: 'P', createdAt: 1 });
  const cycle = async () => { await engine.tick();await new Promise(r => setTimeout(r, 20));await engine.tick();await new Promise(r => setTimeout(r, 20)); };
  const settle = async () => { for (const open of gates.splice(0)) open();await Promise.all([...engine.running.values()].map(j => j.promise)); };
  return { store, engine, cwd, calls, cycle, settle, jump: ms => { at += ms; }, first: () => engine.run(first.id), second: () => engine.run(second.id), work: key => calls.filter(d => d.runId === key && d.kind === 'work').length };
}

test('two goals of one work folder never write at the same time: the later one waits, says why, and its waiting time is not counted', async t => {
  const w = await world(t);
  w.engine.change(w.second().id, 'resume');w.engine.change(w.first().id, 'resume');
  await w.cycle();
  assert.deepEqual([w.work(w.first().id), w.work(w.second().id)], [1, 0], 'the earlier goal writes first');
  assert.match(w.second().reason, /같은 작업 폴더/);
  w.jump(40 * 60000);await w.cycle();assert.equal(w.work(w.second().id), 0);
  await w.settle();await w.cycle();      // 첫 목표는 확인 대기로 간다
  assert.equal(w.first().status, 'awaiting_user');assert.equal(w.work(w.second().id), 1);
  assert.ok(w.engine.elapsed(w.second()) < 5 * 60000, String(w.engine.elapsed(w.second())));
  // 앞 목표를 다시 열어도(수정 요청) 뒤 목표의 작업이 끝날 때까지 쓰지 않는다.
  w.engine.manual(w.first().id, 'confirm', false, '고쳐 주세요', w.first().lastDeliveryId);
  await w.cycle();assert.equal(w.work(w.first().id), 1);assert.match(w.first().reason, /같은 작업 폴더/);
  await w.settle();await w.cycle();assert.equal(w.work(w.first().id), 2);
});

test('an agent that only reads is not held, and neither is a goal of another folder', async t => {
  const w = await world(t), run = w.second(), delivery = session => ({ kind: 'work', sessionId: session });
  w.engine.change(w.first().id, 'resume');
  assert.ok(w.engine.folderBusy(run, delivery(run.sessionId)));
  w.store.update('sessions', run.sessionId, s => { s.mode = 'read-only'; });
  assert.equal(w.engine.folderBusy(run, delivery(run.sessionId)), null);
  w.store.update('sessions', run.sessionId, s => { s.mode = 'workspace-write'; });
  assert.equal(w.engine.folderBusy({ ...run, cwd: '/tmp' }, delivery(run.sessionId)), null);
});

test('a title that begins with a letter or digit joined to Korean keeps it; list numbers are still removed', () => {
  for (const [text, shown] of [['B안 화면 디자인 적용', 'B안 화면 디자인 적용'], ['A안 시안 만들기', 'A안 시안 만들기'], ['2안 화면 디자인 적용', '2안 화면 디자인 적용'], ['3. 화면 디자인 적용', '화면 디자인 적용'], ['2) 화면 디자인 적용', '화면 디자인 적용']]) assert.equal(plainTitle(text), shown, text);
});

// 배포 전 리뷰(2026-11-30): 다른 프로젝트가 같은 폴더를 쓰면, 확인을 기다리는 목표에 수정을 요청했을 때 쓰는 목표가 둘이 됐다.
test('goals of two projects that share one folder never write at the same time, and the wait names the other project', async t => {
  const w = await world(t);
  w.store.put('projects', { id: 'q', name: '다른 시험 프로젝트', createdAt: 1 });
  w.store.update('runs', w.second().id, r => { r.projectId = 'q'; });
  w.engine.change(w.second().id, 'resume');w.engine.change(w.first().id, 'resume');
  await w.cycle();
  assert.deepEqual([w.work(w.first().id), w.work(w.second().id)], [1, 0]);
  assert.match(w.second().reason, /다른 프로젝트 「P」/);
  await w.settle();await w.cycle();
  assert.equal(w.work(w.second().id), 1);
});

test('time spent waiting for the folder is kept apart from time spent waiting for the user, and the mark ends with the goal', async t => {
  const w = await world(t);
  w.engine.change(w.first().id, 'resume');w.engine.change(w.second().id, 'resume');
  await w.cycle();
  assert.equal(w.second().folderWait, w.first().id);assert.equal(w.second().waitSince ?? null, null);
  w.jump(30 * 60000);
  w.engine.change(w.second().id, 'stop');
  const ended = w.second();
  assert.equal(ended.folderWait, undefined);assert.equal(ended.folderWaitSince ?? null, null);
  assert.ok(ended.folderWaitMs >= 30 * 60000, String(ended.folderWaitMs));
});

test('a goal blocked while it waited for the folder counts neither wait twice nor the folder wait against its time limit', async t => {
  const w = await world(t);
  w.engine.change(w.first().id, 'resume');w.engine.change(w.second().id, 'resume');
  await w.cycle();
  w.jump(30 * 60000);
  w.store.update('runs', w.second().id, r => transition(r, 'blocked'));
  w.jump(20 * 60000);
  assert.equal(w.second().folderWait, undefined);
  const spent = w.engine.elapsed(w.second());
  assert.ok(spent >= 0 && spent < 60000, String(spent));
});
