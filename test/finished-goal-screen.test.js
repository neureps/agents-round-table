import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { planPosition, planText } from '../public/views/render-progress.js';
import { currentResumeResults } from '../public/views/render-project.js';
import { recoveredDelivery } from '../src/goals/restart-policy.js';

// 2026-11-29 사용자 관점 결함 3건: 계획 밖 목표를 세지 않는 숫자, 지나간 「재개됨」 줄, 끝난 목표에 남은 지시를 사용자가 git log로 확인해야 하는 것.
const planned = { id: 'p', intake: { status: 'confirmed', firstGoals: [{ title: 'A' }, { title: 'B' }], goalChoices: [{ index: 0, status: 'started', runId: 'a' }, { index: 1, status: 'started', runId: 'b' }] } };
const run = (id, status, createdAt, extra = {}) => ({ id, projectId: 'p', status, createdAt, startedAt: createdAt, ...extra });

test('goals added outside the plan are counted beside the plan numbers', () => {
  const runs = [run('early', 'completed', 1), run('a', 'completed', 10), run('b', 'completed', 20), run('x', 'completed', 30), run('y', 'waiting_result', 40),
    run('old', 'cancelled', 25), run('stopped', 'stopped_hard', 26), { ...run('z', 'completed', 50), projectId: 'other' }];
  const position = planPosition(planned, runs);
  assert.deepEqual([position.done, position.total, position.extra], [2, 2, { total: 2, done: 1, running: true }]);
  assert.equal(planText(position), '계획 완료 2/2 · 추가 목표 완료 1/2 · 추가 목표 진행 중');
  assert.equal(planText(planPosition(planned, runs.slice(1, 3))), '계획 완료 2/2');
});

test('a resume result line is shown only while it says something about a goal that is still going', () => {
  const results = [{ runId: 'a', goal: 'A', outcome: 'resumed' }, { runId: 'b', goal: 'B', outcome: 'held', reason: 'r' }];
  const live = [run('a', 'waiting_result', 1), run('b', 'paused', 2, { projectPause: { id: 'x' } })];
  assert.equal(currentResumeResults(results, live).length, 2);
  assert.deepEqual(currentResumeResults(results, [run('a', 'completed', 1), run('b', 'completed', 2)]), []);
  assert.deepEqual(currentResumeResults(results, [run('a', 'paused', 1, { projectPause: { id: 'y' } }), run('b', 'waiting_result', 2)]), [], 'paused again or resumed since');
});

async function world(t, answer) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'rt-check-'));t.after(() => rm(folder, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: folder });
  git('init', '-q');await writeFile(path.join(folder, 'game.js'), 'x');git('add', '-A');git('commit', '-qm', 'Commit the first three results');
  await writeFile(path.join(folder, 'left.txt'), 'y');
  let at = Date.now();
  const store = new Store(), engine = new Engine(store, { now: () => ++at });
  t.after(async () => { await engine.shutdown();store.close(); });
  store.put('projects', { id: 'p', name: 'Game', createdAt: 1, intake: { folder } });
  store.put('sessions', { id: 'chat', name: 'lead', provider: 'claude', state: 'idle', interface: 'cli', transport: 'managed', cwd: folder, projectId: 'p', createdAt: 1 });
  store.put('runs', { id: 'r', projectId: 'p', status: 'completed', version: 1, goal: '렌더', title: '렌더', createdAt: 1, criteria: [] });
  store.put('meta', { id: 'chat-action:x:0', kind: 'chat-action', projectId: 'p', type: 'fix_goal', status: 'refused', at: 10, args: { runId: 'r', text: '결과를 커밋하세요' }, summary: '커밋 지시', reason: '목표를 일시정지하지 못했습니다.', userText: '커밋해' });
  engine.ensureChatSession = async () => {};engine.chatSessionIdFor = () => 'chat';
  const sent = [];
  engine.deliverAgent = async (session, delivery) => { sent.push({ mode: session.mode, delivery });return answer(); };
  return { store, engine, sent, row: () => store.get('meta', 'chat-action:x:0'), card: () => engine.chatFailItems()[0] };
}
const reply = (applied, note) => () => ({ status: 'succeeded', result: JSON.stringify({ applied, note }) });

test('an instruction left over after its goal finished is checked by the coordinator with the commit list; when applied the card closes itself', async t => {
  const w = await world(t, reply('yes', '커밋 「Commit the first three results」에 들어 있습니다.'));
  assert.match(w.card().detail, /총괄이 반영됐는지 확인하는 중/);
  await w.engine.chatInstructionCheckTick();
  assert.equal(w.sent.length, 1);assert.equal(w.sent[0].mode, 'read-only');
  assert.match(w.sent[0].delivery.body, /결과를 커밋하세요/);assert.match(w.sent[0].delivery.body, /Commit the first three results/);assert.match(w.sent[0].delivery.body, /left\.txt/);
  assert.equal(w.store.get('deliveries', w.sent[0].delivery.id).status, 'succeeded');
  assert.deepEqual(w.engine.chatFailItems(), []);
  assert.equal(w.row().status, 'confirmed');assert.match(w.row().reason, /반영된 것을 확인/);assert.match(w.row().reason, /Commit the first three/);
  await w.engine.chatInstructionCheckTick();assert.equal(w.sent.length, 1, 'asked once');
});

test('when it is not applied the card asks whether to try again, in plain words, and closing is one button', async t => {
  const w = await world(t, reply('no', 'left.txt가 아직 커밋되지 않았습니다.'));
  await w.engine.chatInstructionCheckTick();
  const card = w.card();
  assert.match(card.title, /^반영 안 됨/);assert.match(card.detail, /left\.txt가 아직/);assert.match(card.detail, /다시 시도할까요/);
  assert.deepEqual(card.options.map(o => o.id), ['retry', 'drop']);
  assert.equal(card.options[1].label, '버림 — 이 지시는 없던 일로 합니다');      // 반영 안 됐을 때는 「이미 반영됨」이 아니라 보통의 두 선택지(이름 + 설명 한 줄)
});

test('an unclear or failed check keeps the card for the user; a goal that is still open is not asked about', async t => {
  const unsure = await world(t, reply('unsure', '판단할 근거가 없습니다.'));
  await unsure.engine.chatInstructionCheckTick();
  assert.match(unsure.card().title, /반영됐는지 확인/);assert.match(unsure.card().detail, /판단하지 못했습니다/);
  assert.doesNotMatch(unsure.card().options.find(o => o.id === 'drop').label, / — /);
  const broken = await world(t, () => ({ status: 'succeeded', result: 'no json' }));
  for (let i = 0; i < 4; i++) await broken.engine.chatInstructionCheckTick();
  assert.equal(broken.sent.length, 2, 'two tries');assert.doesNotMatch(broken.card().detail, /확인하는 중/);
  const open = await world(t, reply('yes', 'n'));
  open.store.put('runs', { ...open.store.get('runs', 'r'), status: 'waiting_result' });
  await open.engine.chatInstructionCheckTick();assert.equal(open.sent.length, 0);
});

test('a check or a bundle write-up cut off by a restart is closed, not left blocking the chat', () => {
  for (const kind of ['chat_check', 'chat_bundle']) assert.equal(recoveredDelivery({ id: 'x', kind, status: 'running' }).status, 'abandoned', kind);
});
