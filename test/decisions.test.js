import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { EXTEND, KIND_PHRASE, agentConflict, continueBlock, extendPlan, decisionItems, needsRelease, reachedLimits, releaseWaits,
  usageOf } from '../src/goals/decisions.js';
import * as pub from '../public/views/render-releases.js';
import { renderDecisionCard, renderDecisionNotice, textMode } from '../public/views/render-decisions.js';
import { addDecisionSuggestion, addScopeSuggestion } from '../public/views/decision-card.js';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';

const MIN = 60000;
async function fixture(t, { clock = { t: 1e12 } } = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-decisions-')));
  const store = new Store(), adapters = new CliAdapters();
  adapters.deliver = async session => ({ status: 'succeeded', nativeId: session.nativeId || id(), result: 'done' });
  const engine = new Engine(store, { adapters, now: () => clock.t });
  const session = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write' });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const create = (extra = {}) => engine.createRun({ sessionId: session.id, decisionFlow: false, goal: 'Small task', criteria: [{ label: 'human',
    type: 'manual' }], ...extra });
  const patch = (run, fields) => { const current = store.get('runs', run.id); Object.assign(current, fields); store.put('runs', current); return current; };
  const items = () => engine.decisions().items;
  return { engine, store, session, create, patch, items, clock, cwd };
}
const awaiting = (f, run) => {
  f.store.put('deliveries', { id: `d-${run.id}`, runId: run.id, sessionId: f.session.id, version: run.version, status: 'succeeded', kind: 'work',
    result: 'ok', finishedAt: 1 });
  return f.patch(run, { status: 'awaiting_user', reason: '남은 조건의 사용자 확인을 기다립니다.', lastDeliveryId: `d-${run.id}`, startedAt: f.clock.t - MIN, iteration: 1 });
};

test('a result waiting for confirmation becomes one item with approve (optional note) and reject (note required); approving completes the goal', async t => {
  const f = await fixture(t), run = await f.create();
  awaiting(f, run);
  const [item, ...rest] = f.items();
  assert.equal(rest.length, 0);
  assert.equal(item.kind, 'confirm');
  assert.deepEqual(item.options.map(o => [o.id, o.text]), [['approve', 'optional'], ['reject', 'required']]);
  assert.equal(item.here, true);
  assert.equal(item.pageOnly, true);
  assert.equal(item.page, 'run');
  assert.equal(item.summary, '작업 결과를 확인하고 승인할지 결정하세요: ok', 'the one-line summary carries the first line of the result');
  await assert.rejects(f.engine.answerDecision({ id: item.id, option: 'reject' }), /이유나 지시/, 'a rejection needs a reason');
  assert.equal(item.resultId, `d-${run.id}`, 'the item names the result a confirmation has to refer to');
  const unseen = f.engine.answerDecision({ id: item.id, option: 'approve' });
  await assert.rejects(unseen, error => error.status === 409 && /최신 결과를 먼저 확인/.test(error.message), 'approving without having seen the result');
  await assert.rejects(f.engine.answerDecision({ id: item.id, option: 'approve', seen: 'd-older' }), error => error.status === 409);
  assert.equal(f.engine.run(run.id).status, 'awaiting_user');
  const done = await f.engine.answerDecision({ id: item.id, option: 'approve', seen: item.resultId });
  assert.equal(f.engine.run(run.id).status, 'completed');
  assert.deepEqual(done.decisions.items.filter(x => x.kind === 'confirm'), [], 'the answered item is gone from the returned list');
  assert.equal(f.engine.run(run.id).criteria[0].evidence.at(-1).detail, '사용자가 결과를 확인하고 승인했습니다.');
});

test('rejecting with a reason records it as the manual evidence', async t => {
  const f = await fixture(t), run = await f.create();
  awaiting(f, run);
  await f.engine.answerDecision({ id: f.items()[0].id, option: 'reject', text: '로그인 화면도 고쳐 주세요' });
  const criterion = f.engine.run(run.id).criteria[0];
  assert.equal(criterion.status, 'failed');
  assert.match(criterion.evidence.at(-1).detail, /로그인 화면도/);
});

test('a stale id gets 409 "이미 처리됐습니다." with the current list; a new goal version gets new ids', async t => {
  const f = await fixture(t), run = await f.create();
  awaiting(f, run);
  const first = f.items()[0];
  f.engine.change(run.id, 'pause');
  const revised = await f.engine.revise(run.id, { goal: 'Small task v2', criteria: [{ label: 'human', type: 'manual' }] });
  assert.equal(revised.version, 2);
  awaiting(f, f.engine.run(run.id));
  const second = f.items()[0];
  assert.notEqual(second.id, first.id, 'the id changes with the version');
  await assert.rejects(f.engine.answerDecision({ id: first.id, option: 'approve' }), error => error.status === 409 && error.message === '이미 처리됐습니다.'
    && error.data.decisions.items.some(x => x.id === second.id));
  assert.equal(f.engine.run(run.id).status, 'awaiting_user', 'nothing was changed by the stale answer');
});

test('a blocked goal offers retry, fix and stop; fix appends the instruction, keeps the completion conditions and resumes', async t => {
  const f = await fixture(t), run = await f.create({ criteria: [{ label: 'human', type: 'manual' }, { label: 'file', type: 'file', path: 'a.txt' }] });
  f.patch(run, { status: 'blocked', reason: '진척 없음', startedAt: f.clock.t - MIN });
  const item = f.items().find(x => x.kind === 'blocked');
  assert.deepEqual(item.options.map(o => [o.id, o.text]), [['retry', 'none'], ['fix', 'required'], ['stop', 'none']]);
  await assert.rejects(f.engine.answerDecision({ id: item.id, option: 'fix' }), /이유나 지시/);
  const result = await f.engine.answerDecision({ id: item.id, option: 'fix', text: 'a.txt를 먼저 만드세요' });
  const fixed = f.engine.run(run.id);
  assert.equal(fixed.version, 2);
  assert.match(fixed.goal, /\[수정 지시\] a\.txt를 먼저 만드세요/);
  assert.deepEqual(fixed.criteria.map(c => [c.label, c.type, c.status]), [['human', 'manual', 'pending'], ['file', 'file', 'pending']],
    'conditions kept, verdicts reset');
  assert.equal(fixed.criteria[1].path, 'a.txt');
  assert.equal(fixed.status, 'ready', 'resumed through the normal resume rules');
  assert.equal(result.result.resumed, true);
  assert.equal(f.engine.run(run.id).history.length, 1);
});

test('general goals keep their completion conditions and append the instruction to the description', async t => {
  const f = await fixture(t), run = await f.create();
  const general = f.patch(run, { workMode: 'general', description: '원래 설명', criteria: [
    { id: 'task', type: 'actor', label: 'report', status: 'passed', evidence: [{ id: 1 }] }, { id: 'user_confirm', type: 'manual', label: 'ok',
      status: 'pending', evidence: [] }], status: 'blocked', startedAt: 1 });
  await f.engine.fixGoal(general.id, '더 작게 나눠서 하세요');
  const fixed = f.engine.run(run.id);
  assert.equal(fixed.description, '원래 설명\n\n[수정 지시] 더 작게 나눠서 하세요');
  assert.deepEqual(fixed.criteria.map(c => [c.id, c.type, c.status]), [['task', 'actor', 'pending'], ['user_confirm', 'manual', 'pending']]);
});

test('retry on a blocked goal resumes it; stop ends it', async t => {
  const f = await fixture(t), run = await f.create();
  f.patch(run, { status: 'blocked', reason: 'x', startedAt: f.clock.t - MIN });
  await f.engine.answerDecision({ id: f.items().find(x => x.kind === 'blocked').id, option: 'retry' });
  assert.equal(f.engine.run(run.id).status, 'ready');
  f.patch(run, { status: 'blocked', reason: 'x' });
  await f.engine.answerDecision({ id: f.items().find(x => x.kind === 'blocked').id, option: 'stop' });
  assert.equal(f.engine.run(run.id).status, 'cancelled');
});

test('a connection-test failure has no retry when the test result is uncertain', async t => {
  const f = await fixture(t), run = await f.create();
  f.patch(run, { status: 'blocked', reason: '연결 테스트 실패: x. 다음 행동', connectionCheck: 'failed', startedAt: 1 });
  assert.deepEqual(f.items().find(x => x.kind === 'connection').options.map(o => o.id), ['retry', 'stop']);
  f.store.put('sessions', { ...f.engine.session(f.session.id), connectionTest: { id: 't', status: 'uncertain' } });
  assert.deepEqual(f.items().find(x => x.kind === 'connection').options.map(o => o.id), ['stop']);
});

test('a goal at its limit can only continue through extend: only the reached limits grow, inside the caps, same version, with an event', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10, maxMinutes: 60, maxMessages: 30 });
  f.patch(run, { status: 'limit_reached', reason: '반복 상한에 도달했습니다.', startedAt: f.clock.t - 10 * MIN, iteration: 10, messages: 5 });
  const item = f.items().find(x => x.kind === 'limit');
  assert.deepEqual(item.options.map(o => o.id), ['extend']);
  assert.match(item.detail, /반복 상한 10회 → 20회/);
  assert.doesNotMatch(item.detail, /시간 상한|전체 요청 수 상한 30/, 'limits that were not reached are not offered');
  const done = await f.engine.answerDecision({ id: item.id, option: 'extend' });
  const extended = f.engine.run(run.id);
  assert.deepEqual([extended.limits.iterations, extended.limits.durationMs, extended.limits.messages], [20, 60 * MIN, 30], 'only the iteration limit grew');
  assert.equal(extended.version, 1);
  assert.equal(extended.status, 'ready');
  assert.equal(done.result.resumed, true);
  const event = f.store.events().find(e => e.kind === 'run.extended');
  assert.deepEqual([event.data.kinds, event.data.before.iterations, event.data.after.iterations, event.data.version], [['iterations'], 10, 20, 1]);
});

test('extend grows time by 60 minutes and messages by 30, and refuses at the caps', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10, maxMinutes: 60, maxMessages: 30 });
  f.patch(run, { status: 'limit_reached', startedAt: f.clock.t - 61 * MIN, messages: 30, iteration: 2 });
  f.engine.extend(run.id);
  const limits = f.engine.run(run.id).limits;
  assert.deepEqual([limits.durationMs, limits.messages, limits.iterations], [120 * MIN, 60, 10]);
  f.engine.change(run.id, 'stop');
  const high = await f.create({ maxIterations: 100, maxMinutes: 1440, maxMessages: 300 });
  f.patch(high, { status: 'limit_reached', startedAt: f.clock.t - 1441 * MIN, iteration: 100 });
  assert.throws(() => f.engine.extend(high.id), error => error.status === 409 && /이미 최대/.test(error.message));
  assert.equal(f.engine.run(high.id).status, 'limit_reached', 'a refused extend changes nothing');
  assert.equal(EXTEND.time.cap, 1440 * MIN);
});

test('extend clamps to the caps, and time spent paused after extend does not count against the time limit', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 95, maxMinutes: 60 });
  f.patch(run, { status: 'limit_reached', startedAt: f.clock.t - 61 * MIN, iteration: 95 });
  f.store.put('sessions', { ...f.engine.session(f.session.id), state: 'disconnected' });      // 자동 재개가 안 되게 해 일시정지로 남긴다
  const before = f.engine.elapsed(f.engine.run(run.id));
  assert.equal(f.engine.extend(run.id).resumed, false);
  assert.equal(f.engine.run(run.id).limits.iterations, 100, '95 + 10 is clamped to the cap of 100');
  f.clock.t += 5 * 60 * MIN;
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), before, 'the paused hours are excluded from the elapsed time');
});

test('review fix: time spent at the limit before the person looked does not count; extending two hours later still resumes', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 });
  f.patch(run, { status: 'ready', reason: 'x', startedAt: f.clock.t - 61 * MIN });
  await f.engine.tick();
  const reached = f.engine.run(run.id);
  assert.equal(reached.status, 'limit_reached', 'the scheduler reached the time limit');
  assert.equal(reached.pausedAt, f.clock.t, 'the excluded interval opened at the moment the limit was reached');
  const atReach = f.engine.elapsed(reached);
  f.clock.t += 120 * MIN;      // 결정함을 두 시간 뒤에 봤다
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), atReach, 'the clock stays frozen while the goal waits at the limit');
  const result = f.engine.extend(run.id);
  assert.equal(result.resumed, true, JSON.stringify(result.reason));
  assert.equal(f.engine.run(run.id).limits.durationMs, 120 * MIN);
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), atReach, 'the waiting time was not charged');
  assert.equal(f.engine.run(run.id).status, 'ready');
});

test('review fix: old data (limit_reached without an excluded interval) uses the last run.limit event time, else now', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 }), start = f.clock.t - 200 * MIN;
  f.patch(run, { status: 'limit_reached', startedAt: start });
  f.store.event('run.limit', { runId: run.id }, start + 61 * MIN);      // 옛 서버가 남긴 도달 사건
  assert.equal(f.engine.run(run.id).pausedAt ?? null, null, 'no interval was recorded by the old server');
  const result = f.engine.extend(run.id);
  assert.equal(result.resumed, true, JSON.stringify(result.reason));
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), 61 * MIN, 'elapsed is the value at the reach time from the event');
  const bare = await fixture(t), other = await bare.create({ maxMinutes: 60 });
  bare.patch(other, { status: 'limit_reached', startedAt: bare.clock.t - 61 * MIN });
  await bare.engine.tick();      // 사건이 없어도 도달 직후의 tick이 그때 구간을 연다
  bare.clock.t += 120 * MIN;
  assert.equal(bare.engine.extend(other.id).resumed, true, 'without any event the tick opens the interval at that moment, so extending still works');
  assert.equal(bare.engine.elapsed(bare.engine.run(other.id)), 61 * MIN);
});

test('review fix: a later limit after an earlier extend is not dated by the older run.limit event', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60, maxIterations: 10 }), start = f.clock.t;
  f.patch(run, { status: 'limit_reached', startedAt: start - 61 * MIN, pausedAt: null });
  f.store.event('run.limit', { runId: run.id }, start - MIN);
  f.engine.extend(run.id);
  f.clock.t += 30 * MIN;
  f.patch(run, { status: 'limit_reached', iteration: 10, pausedAt: null });      // 이번에는 사건 없이 반복 상한에 도달했다
  f.engine.limitPause(f.engine.run(run.id));
  const current = f.store.get('runs', run.id);
  f.engine.limitPause(current);
  assert.equal(current.pausedAt, f.clock.t, 'the old run.limit event (before the extend) is ignored');
});

test('review fix: the open interval of a goal at its limit freezes elapsed and has no other effect (stop is still refused, ticks leave it alone)', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 });
  f.patch(run, { status: 'ready', startedAt: f.clock.t - 61 * MIN });
  await f.engine.tick();
  const before = JSON.stringify(f.engine.run(run.id));
  await f.engine.tick();
  assert.equal(JSON.stringify(f.engine.run(run.id)), before, 'later ticks change nothing');
  assert.throws(() => f.engine.change(run.id, 'stop'), /이미 종료/);
});

const reachedIterations = (f, run, extra = {}) => f.patch(run, { status: 'limit_reached', reason: '반복 상한에 도달했습니다.', startedAt: f.clock.t - MIN, iteration: 10,
  ...extra });
const BLOCKED = /이 에이전트는 다른 목표에 쓰이고 있어 이어 갈 수 없습니다/;

test('review M1: extend never revives a goal whose agent another open goal now uses, and changes nothing', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10 });
  reachedIterations(f, run);
  f.clock.t += 1000;
  const other = await f.create({ goal: 'Newer goal on the same coordinator' });      // 종료된 목표라 같은 에이전트로 새 목표가 만들어진다
  const before = JSON.stringify(f.store.get('runs', run.id));
  assert.throws(() => f.engine.extend(run.id), error => error.status === 409 && BLOCKED.test(error.message));
  assert.equal(JSON.stringify(f.store.get('runs', run.id)), before, 'nothing was changed');
  assert.equal(f.items().some(x => x.kind === 'limit' && x.runId === run.id), false, 'the limit card is hidden by the same rule');
  assert.equal(f.engine.run(other.id).status, 'paused', 'the new goal is untouched');
});

test('review M1/S-b: the work agent is exclusive like in createRun, the reviewer may be shared but must exist', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10 });
  const worker = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write', name: 'worker' });
  const reviewer = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'read-only', name: 'reviewer', role: 'reviewer' });
  reachedIterations(f, run, { workerId: worker.id, reviewerId: reviewer.id });
  assert.deepEqual(f.items().filter(x => x.kind === 'limit').map(x => x.runId), [run.id], 'free agents: extendable');
  const user = await f.engine.createRun({ sessionId: worker.id, decisionFlow: false, goal: 'uses the worker', criteria: [{ label: 'human', type: 'manual' }] });
  assert.throws(() => f.engine.extend(run.id), error => error.status === 409 && BLOCKED.test(error.message), 'the work agent is used by another open goal');
  assert.equal(f.items().some(x => x.kind === 'limit'), false, 'hidden');
  f.engine.change(user.id, 'stop');
  f.store.remove('sessions', reviewer.id);
  assert.throws(() => f.engine.extend(run.id), error => error.status === 409 && BLOCKED.test(error.message), 'a missing reviewer blocks');
});

test('review S-b: a reviewer used by another open goal does not block extend (createRun allows sharing reviewers)', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10 });
  const reviewer = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'read-only', name: 'reviewer', role: 'reviewer' });
  const other = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write', name: 'other coordinator' });
  reachedIterations(f, run, { reviewerId: reviewer.id });
  const sharing = await f.engine.createRun({ sessionId: other.id, reviewerId: reviewer.id, decisionFlow: false, goal: 'also reviewed by the same agent',
    criteria: [{ label: 'human', type: 'manual' }] });
  assert.equal(sharing.reviewerId, reviewer.id, 'createRun really allows a shared reviewer');
  assert.equal(f.items().some(x => x.kind === 'limit' && x.runId === run.id), true);
  f.engine.extend(run.id);
  assert.equal(f.engine.run(run.id).limits.iterations, 20);
});

test('review M1: a removed agent or an agent being edited gives 409 and no zombie paused goal', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10 });
  reachedIterations(f, run);
  f.engine.editingSessions.add(f.session.id);
  assert.throws(() => f.engine.extend(run.id), error => error.status === 409 && BLOCKED.test(error.message));
  f.engine.editingSessions.delete(f.session.id);
  f.store.remove('sessions', f.session.id);
  const before = JSON.stringify(f.store.get('runs', run.id));
  assert.throws(() => f.engine.extend(run.id), error => error.status === 409 && BLOCKED.test(error.message), 'not a 404 and not a half-changed goal');
  assert.equal(JSON.stringify(f.store.get('runs', run.id)), before);
  assert.equal(f.items().some(x => x.kind === 'limit'), false);
});

test('review M1/S-b: the shared rule is the createRun rule (pure function)', () => {
  const runs = [{ id: 'a', status: 'limit_reached', sessionId: 's1', workerId: 'w', reviewerId: 'r' },
    { id: 'b', status: 'ready', sessionId: 's2', workerId: null, reviewerId: 'r' }, { id: 'c', status: 'ready', sessionId: 'w', workerId: null }];
  const has = () => true, usedBy = usageOf(runs);
  assert.deepEqual(usedBy.get('w'), [{ id: 'c', as: 'coordinator' }], 'only a coordinator or work agent counts; terminal goals hold nothing');
  assert.equal(usedBy.has('r'), false, 'a shared reviewer is not exclusive');
  assert.equal(agentConflict({ id: 'new', sessionId: 's2', workerId: null }, { has, usedBy }), 'coordinator-used');
  assert.equal(agentConflict({ id: 'new', sessionId: 'w', workerId: null }, { has, usedBy }), 'coordinator-used', 'w is the coordinator of c');
  assert.equal(agentConflict({ id: 'new', sessionId: 'n', workerId: 's2' }, { has, usedBy }), 'worker-used');
  assert.equal(agentConflict({ id: 'new', sessionId: 's1', workerId: null }, { has, usedBy: usageOf([{ id: 'z', status: 'ready', sessionId: 'q',
    workerId: 's1' }]) }), 'coordinator-is-worker');
  assert.equal(agentConflict({ id: 'new', sessionId: 'n', reviewerId: 'r' }, { has, usedBy }), null, 'a reviewer another goal also uses is fine');
  assert.equal(agentConflict({ id: 'new', sessionId: 'n', reviewerId: 'gone' }, { has: key => key !== 'gone', usedBy }), 'missing');
  assert.match(continueBlock(runs[0], { has, usedBy }), BLOCKED, 'the work agent is another goal\'s coordinator');
  assert.equal(continueBlock({ id: 'a', sessionId: 's1', workerId: null, reviewerId: 'r' }, { has, usedBy }), null);
  assert.match(continueBlock({ id: 'a', sessionId: 's1' }, { has: key => key !== 's1', usedBy }), BLOCKED);
  assert.match(continueBlock({ id: 'a', sessionId: 's1', reviewerId: 'r' }, { has: key => key !== 'r', usedBy }), BLOCKED, 'a missing reviewer blocks');
  assert.match(continueBlock({ id: 'a', sessionId: 's1' }, { has, usedBy, editing: new Set(['s1']) }), BLOCKED);
});

test('review minor: createRun gives every agentConflict code its own message and status, independent of the check order', async t => {
  const f = await fixture(t);
  const create = extra => f.engine.createRun({ sessionId: f.session.id, decisionFlow: false, goal: 'g', criteria: [{ label: 'h', type: 'manual' }], ...extra });
  f.engine.editingSessions.add(f.session.id);
  await assert.rejects(create(), error => error.status === 409 && /수정 중입니다/.test(error.message));
  f.engine.editingSessions.clear();
  const reviewerGone = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'read-only', name: 'r', role: 'reviewer' });
  f.store.remove('sessions', reviewerGone.id);
  await assert.rejects(create({ reviewerId: reviewerGone.id }), error => error.status === 404 && error.message === '에이전트를 찾을 수 없습니다.');
  await create();
  await assert.rejects(create(), error => error.status === 409 && /이 총괄 에이전트에 이미 종료되지 않은 목표가 있습니다/.test(error.message));
});

test('review S1: old data that still exceeds the limit after extending is refused without changes; the last delivery time dates the reach otherwise',
  async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 }), start = f.clock.t - 300 * MIN;
  f.patch(run, { status: 'limit_reached', startedAt: start });      // 옛 데이터: 도달 사건도 전달도 없다 → 도달 시각을 알 수 없어 지금으로 본다
  const before = JSON.stringify(f.store.get('runs', run.id));
  assert.throws(() => f.engine.extend(run.id), error => error.status === 409 && /늘려도 한도를 넘습니다/.test(error.message));
  assert.equal(JSON.stringify(f.store.get('runs', run.id)), before, 'no irreversible paused state');
  f.store.put('deliveries', { id: 'late', runId: run.id, sessionId: f.session.id, version: 1, status: 'succeeded', kind: 'work',
    finishedAt: start + 61 * MIN });
  const result = f.engine.extend(run.id);
  assert.equal(result.resumed, true, JSON.stringify(result.reason));
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), 61 * MIN, 'the last delivery finish time dated the reach');
});

test('review S3: while the coordinator is still drafting the decision notice the person is not notified, afterwards yes', async t => {
  const f = await fixture(t), run = await f.create();
  awaiting(f, run);
  f.store.put('deliveries', { id: 'draft', runId: run.id, sessionId: f.session.id, version: 1, status: 'running', kind: 'decision' });
  f.patch(run, { decisionNotice: { id: 'n', status: 'pending', deliveryId: 'draft', summary: 's', reason: 'r' } });
  const drafting = f.engine.decisions();
  assert.deepEqual([drafting.items.filter(x=>x.kind==='confirm').length, drafting.counts.notify, drafting.counts.total], [0, 0, 0],
    'in-flight decisions are not presented as human work');
  f.store.put('deliveries', { id: 'draft', runId: run.id, sessionId: f.session.id, version: 1, status: 'succeeded', kind: 'decision' });
  f.patch(run, { decisionNotice: { id: 'n', status: 'ready', deliveryId: 'draft', summary: 's', reason: 'r' } });
  assert.equal(f.engine.decisions().counts.notify, 1);
});

test('coordinator in-flight and unevaluated replies suppress only the bound human decision',async t=>{
  const f=await fixture(t),run=await f.create();awaiting(f,run);
  const d={id:'draft-cycle',runId:run.id,sessionId:f.session.id,version:run.version,kind:'decision',createdAt:10};
  f.patch(run,{decisionNotice:{id:'notice',status:'pending',deliveryId:d.id}});
  for(const [status,evaluated] of [['queued',false],['claimed',false],['running',false],['succeeded',false]]) {
    f.store.put('deliveries',{...d,status,evaluated});const list=f.engine.decisions();
    assert.equal(list.items.filter(x=>['confirm','decision'].includes(x.kind)).length,0,status);
    assert.equal(list.counts.here,0);assert.equal(list.counts.notify,0);
  }
  f.store.put('deliveries',{...d,status:'succeeded',evaluated:true});assert.equal(f.engine.decisions().counts.here,1);
  for(const status of ['failed','not_sent','refused']) {f.store.put('deliveries',{...d,status});assert.equal(f.engine.decisions().counts.here,1,status);}
  f.store.put('deliveries',{...d,status:'running',version:run.version+1});assert.equal(f.engine.decisions().counts.here,1,'other version cannot hide');
  f.store.put('deliveries',{...d,status:'running',runId:'other'});assert.equal(f.engine.decisions().counts.here,1,'other goal cannot hide');
  f.store.put('deliveries',{...d,status:'running'});f.patch(run,{decisionNotice:{status:'pending'},reason:'enqueue failure'});
  assert.equal(f.engine.decisions().counts.here,1,'pending notice without ID is never assumed sent');
  f.patch(run,{decisionNotice:null});assert.equal(f.engine.decisions().counts.here,0,'legacy active delivery without a notice is accepted');
  f.store.put('deliveries',{...d,status:'running'});f.patch(run,{decisionNotice:{status:'pending',deliveryId:d.id},waitingOn:{at:1}});
  f.store.put('deliveries',{id:'uncertain-other',runId:run.id,sessionId:f.session.id,version:run.version,kind:'work',status:'uncertain'});
  const kinds=f.engine.decisions().items.map(x=>x.kind);assert.ok(kinds.includes('permission'));assert.ok(kinds.includes('uncertain'));assert.ok(!kinds.includes('confirm'));
});

test('decision request event is progress; an enqueue failure is a real human decision',async t=>{
  const f=await fixture(t),run=await f.create();awaiting(f,run);
  const current=f.engine.run(run.id);f.engine.requestDecision(current);f.store.put('runs',current);
  const events=f.store.events();assert.equal(events.filter(e=>e.kind==='run.decision_requested').length,1);
  assert.equal(events.filter(e=>e.kind==='run.decision_required').length,0);
  assert.equal(f.engine.decisions().items.filter(x=>x.kind==='confirm').length,0);
  const first=f.store.get('deliveries',current.decisionNotice.deliveryId);first.status='cancelled';f.store.put('deliveries',first);
  current.iteration++;f.engine.enqueue=()=>{throw new Error('fixture enqueue failed');};f.engine.requestDecision(current);f.store.put('runs',current);
  assert.ok(f.store.events().some(e=>e.kind==='run.decision_required'));assert.equal(f.engine.decisions().items.filter(x=>x.kind==='confirm').length,1);
});

test('review S4: one failing source empties only its kind and is named in errors; a broken goal does not hide the others', async t => {
  const f = await fixture(t), run = await f.create();
  awaiting(f, run);
  const join = { host: { status: () => { throw new Error('join down'); } } }, observer = { status: () => { throw new Error('observer down'); } };
  const list = f.engine.decisions({ join, observer });
  assert.deepEqual([...list.errors].sort(), ['join', 'remote']);
  assert.equal(list.items.some(x => x.kind === 'confirm'), true, 'goals still listed');
  f.engine.resources = { config: () => { throw new Error('timetable down'); } };
  assert.deepEqual([...f.engine.decisions().errors].sort(), ['latestart', 'release'], 'both sources read the same broken timetable');
  f.engine.resources = null;
  const broken = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write', name: 'second' });
  const second = await f.engine.createRun({ sessionId: broken.id, decisionFlow: false, goal: 'Broken', criteria: [{ label: 'human', type: 'manual' }] });
  const current = f.store.get('runs', second.id);
  Object.assign(current, { status: 'awaiting_user', criteria: null, startedAt: 1 });
  f.store.put('runs', current);
  const partial = f.engine.decisions();
  assert.deepEqual(partial.errors, ['run']);
  assert.equal(partial.items.some(x => x.kind === 'confirm' && x.runId === run.id), true, 'the healthy goal is still listed');
  assert.equal(f.engine.decisions().errors.length, 1);
});

test('review S4: the screen says part of the list failed (or all of it) with a retry button, and says nothing when all is well', () => {
  assert.equal(renderDecisionNotice({}), '');
  assert.equal(renderDecisionNotice({ failed: false, errors: [] }), '');
  assert.match(renderDecisionNotice({ errors: ['join'] }), /결정 목록 일부를 불러오지 못했습니다[\s\S]*id="decisions-retry"/);
  assert.match(renderDecisionNotice({ failed: true }), /결정 목록을 불러오지 못했습니다\.[\s\S]*다시 시도/);
});

test('review S5: a decision that comes back in the same iteration gets a new id (limit after extend, connection failure after a retry)', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 });
  f.patch(run, { status: 'limit_reached', reason: '시간 상한에 도달했습니다.', startedAt: f.clock.t - 61 * MIN, iteration: 3 });
  const first = f.items().find(x => x.kind === 'limit').id;
  f.engine.extend(run.id);
  f.clock.t += 130 * MIN;
  f.patch(run, { status: 'limit_reached', pausedAt: null, startedAt: f.clock.t - 121 * MIN });      // 같은 회차(3)에서 늘린 시간 상한에 다시 도달
  const second = f.items().find(x => x.kind === 'limit').id;
  assert.notEqual(second, first, 'same iteration number, but another limit after an extend');
  f.patch(run, { status: 'blocked', connectionCheck: 'failed', connectionFailedId: 't1', reason: 'x' });
  const one = f.items().find(x => x.kind === 'connection').id;
  f.patch(run, { connectionFailedId: 't2' });
  assert.notEqual(f.items().find(x => x.kind === 'connection').id, one, 'a new failed test is a new decision');
});

test('review N1/B7: a goal in a really paused project stays paused after extend; a stale marker is cleared and the goal resumes', async t => {
  const f = await fixture(t), project = f.engine.createProject({ name: 'p' });
  const run = await f.create({ maxIterations: 10, projectId: project.id });
  const marker = { id: 'pp', at: f.clock.t, priorStatus: 'ready', resumeAs: 'monitoring' };
  reachedIterations(f, run, { projectPause: marker });
  // 프로젝트에 일시정지된 다른 목표가 없다: 표식은 낡은 것이다 → 지우고 바로 재개한다.
  const stale = f.engine.extend(run.id);
  assert.equal(stale.resumed, true, JSON.stringify(stale.reason));
  assert.equal(f.engine.run(run.id).projectPause, null);
  assert.equal(f.engine.run(run.id).status, 'ready');
  // 프로젝트가 정말 일시정지 중(같은 프로젝트의 다른 목표가 project pause 상태)이면 일시정지로 두고 프로젝트 재개 때 함께 이어 간다.
  reachedIterations(f, f.engine.run(run.id), { limits: { ...f.engine.run(run.id).limits, iterations: 5 }, iteration: 5, pausedAt: null, projectPause: null });
  const other = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write', name: 'o2' });
  const peer = await f.engine.createRun({ sessionId: other.id, decisionFlow: false, goal: 'peer', projectId: project.id,
    criteria: [{ label: 'human', type: 'manual' }] });
  f.patch(peer, { status: 'paused', projectPause: { id: 'pp2', at: f.clock.t, priorStatus: 'ready', resumeAs: 'resume' }, startedAt: 1 });
  const held = f.engine.extend(run.id);
  assert.equal(held.resumed, false);
  assert.match(held.reason, /프로젝트를 재개하면 함께 이어 갑니다/);
  const after = f.engine.run(run.id);
  assert.deepEqual([after.status, after.projectPause.resumeAs, after.projectPause.id], ['paused', 'resume', 'pp2']);
});

test('review B7: resuming a project clears the stale pause marker of a goal that ended at its limit meanwhile', async t => {
  const f = await fixture(t), project = f.engine.createProject({ name: 'p' });
  const run = await f.create({ maxIterations: 10, projectId: project.id });
  reachedIterations(f, run, { projectPause: { id: 'pp', at: f.clock.t, priorStatus: 'ready', resumeAs: 'resume' } });
  const other = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write', name: 'o3' });
  const peer = await f.engine.createRun({ sessionId: other.id, decisionFlow: false, goal: 'peer', projectId: project.id,
    criteria: [{ label: 'human', type: 'manual' }] });
  f.patch(peer, { status: 'paused', projectPause: { id: 'pp', at: f.clock.t, priorStatus: 'ready', resumeAs: 'monitoring' }, startedAt: 1 });
  f.engine.resumeProject(project.id);
  assert.equal(f.engine.run(run.id).projectPause, null, 'the ended goal no longer carries the marker');
  assert.equal(f.engine.run(run.id).status, 'limit_reached');
});

test('review N5: a blocked goal with an uncertain delivery offers only stop; the uncertain delivery has its own card', async t => {
  const f = await fixture(t), run = await f.create();
  f.patch(run, { status: 'blocked', reason: 'x', startedAt: 1 });
  f.store.put('deliveries', { id: 'u9', runId: run.id, sessionId: f.session.id, version: 1, status: 'uncertain', kind: 'work', reason: '불확실' });
  const list = f.items();
  assert.deepEqual(list.find(x => x.kind === 'blocked').options.map(o => o.id), ['stop']);
  assert.equal(list.some(x => x.kind === 'uncertain'), true);
  f.patch(run, { connectionCheck: 'failed', connectionFailedId: 'c1' });
  assert.deepEqual(f.items().find(x => x.kind === 'connection').options.map(o => o.id), ['stop']);
});

test('recovery advice and fix suggestion require the current evaluated decision', async t => {
  const f=await fixture(t),run=await f.create();
  const proposal='독립 리뷰를 반영해 현재 범위 안에서 한 번 보완하고 다시 검토해 주세요.';
  const review={stage:'done',reviewStatus:'succeeded',decisionId:'j',workId:'w'};
  const notice={status:'ready',deliveryId:'j',nextActionKind:'bounded_fix',summary:'새 질문',reason:'새 이유',
    recommendation:'새 권장',nextAction:'새 행동',options:[{label:'새 선택',impact:'영향'}]};
  const delivery={id:'j',runId:run.id,sessionId:f.session.id,version:run.version,kind:'decision',status:'succeeded',evaluated:true,inReplyTo:'w'};
  f.store.put('deliveries',delivery);
  f.patch(run,{status:'blocked',reason:'현재 실패',lastDeliveryId:'w',noProgressReview:review,decisionNotice:notice});
  const card=()=>f.items().find(x=>x.kind==='blocked');
  const fix=()=>card()?.options.find(x=>x.id==='fix');
  assert.equal(fix().suggestion,proposal);
  assert.equal(card().question.summary,'새 질문');
  for(const kind of [undefined,'unknown','provide_evidence','scope_decision']) {
    f.patch(run,{decisionNotice:{...notice,nextActionKind:kind}}); assert.equal(fix().suggestion,undefined);
  }
  f.patch(run,{decisionNotice:notice});
  for(const change of [{version:2},{runId:'another'},{evaluated:false},{status:'failed'},{inReplyTo:'old'}]) {
    f.store.put('deliveries',{...delivery,...change});
    assert.equal(card().question,undefined); assert.equal(card().recommendation,undefined);
    assert.equal(card().nextAction,undefined); assert.equal(fix().suggestion,undefined);
    assert.match(card().detail,/현재 실패/);
  }
  f.store.put('deliveries',delivery);
  f.patch(run,{lastDeliveryId:'new-work'}); assert.equal(card().question,undefined); assert.equal(card().recommendation,undefined);
  f.patch(run,{lastDeliveryId:'w',noProgressReview:{...review,decisionId:'old'}}); assert.equal(card().question,undefined);
  f.patch(run,{noProgressReview:review,boundedFixState:{used:false},history:[{goal:`Task\n\n[수정 지시] ${proposal}`}]});
  assert.equal(fix().suggestion,undefined);
  f.patch(run,{history:[]});
  f.store.put('deliveries',{id:'uncertain-proposal',runId:run.id,sessionId:f.session.id,version:run.version,status:'uncertain',kind:'work'});
  assert.equal(fix(),undefined);
});

test('scope suggestion choices need current bound judgment and do not select or submit for the user', async t => {
  const f=await fixture(t),run=await f.create();const review={stage:'done',reviewStatus:'succeeded',decisionId:'j',workId:'w'};
  const notice={id:'n',status:'ready',deliveryId:'j',nextActionKind:'scope_decision',summary:'질문',reason:'근거',
    options:[{label:'선택 <A>',impact:'영향 A'},{label:'선택 B',impact:'영향 B'}]};
  f.store.put('deliveries',{id:'j',runId:run.id,version:run.version,kind:'decision',status:'succeeded',evaluated:true,inReplyTo:'w'});
  f.patch(run,{status:'blocked',reason:'정체',lastDeliveryId:'w',noProgressReview:review,decisionNotice:notice});
  const card=()=>f.items().find(x=>x.kind==='blocked'),fix=()=>card().options.find(o=>o.id==='fix');
  assert.equal(fix().suggestionOptions.length,2);const html=renderDecisionCard(card());
  assert.match(html,/추천안 추가/);assert.match(html,/선택 &lt;A&gt;/);assert.doesNotMatch(html,/placeholder=/);
  const field={value:'',focus(){this.focused=true;}},button={dataset:{scopeLabel:'선택 A',scopeImpact:'영향 A'},closest:()=>({querySelector:()=>field})};
  addScopeSuggestion(button);assert.match(field.value,/총괄 선택지: 선택 A/);assert.match(field.value,/총괄이 제시한 영향: 영향 A/);assert.match(field.value,/기존 결정 절차/);
  field.value='직접 입력';addScopeSuggestion(button);assert.equal(field.value,'직접 입력');
  for(const change of [{nextActionKind:'provide_evidence'},{options:[notice.options[0]]}]){f.patch(run,{decisionNotice:{...notice,...change}});assert.equal(fix().suggestionOptions,undefined);}
  f.patch(run,{decisionNotice:notice,noProgressReview:{...review,reviewStatus:'failed'}});assert.equal(fix().suggestionOptions,undefined);
  f.patch(run,{noProgressReview:review,lastDeliveryId:'new'});assert.equal(fix().suggestionOptions,undefined);
});

test('the offered fixed suggestion is consumed only after a successful fix save', async t => {
  const f=await fixture(t),run=await f.create();
  const proposal='독립 리뷰를 반영해 현재 범위 안에서 한 번 보완하고 다시 검토해 주세요.';
  f.store.put('deliveries',{id:'j',runId:run.id,sessionId:f.session.id,version:run.version,kind:'decision',status:'succeeded',evaluated:true,inReplyTo:'w'});
  f.patch(run,{status:'blocked',reason:'검토 필요',lastDeliveryId:'w',noProgressReview:{stage:'done',reviewStatus:'succeeded',decisionId:'j',workId:'w'},
    decisionNotice:{status:'ready',deliveryId:'j',nextActionKind:'bounded_fix',summary:'새 질문',reason:'근거',options:[]}});
  const item=f.items().find(x=>x.kind==='blocked');
  const revise=f.engine.revise.bind(f.engine);
  f.engine.revise=async()=>{throw new Error('save failed');};
  await assert.rejects(f.engine.answerDecision({id:item.id,option:'fix',text:proposal}),/save failed/);
  assert.equal(f.engine.run(run.id).boundedFixState,undefined);
  f.engine.revise=revise;
  f.engine.resumeAfter=async()=>({resumed:false});
  await f.engine.answerDecision({id:item.id,option:'fix',text:proposal});
  assert.equal(f.engine.run(run.id).boundedFixState.used,true);
  assert.equal(f.engine.run(run.id).version,2);
});

test('the exact fixed instruction consumes it even if entered without an offer', async t => {
  const f=await fixture(t),run=await f.create();
  const proposal='독립 리뷰를 반영해 현재 범위 안에서 한 번 보완하고 다시 검토해 주세요.';
  f.store.put('deliveries',{id:'j',runId:run.id,sessionId:f.session.id,version:run.version,kind:'decision',status:'succeeded',evaluated:true,inReplyTo:'w'});
  f.patch(run,{status:'blocked',reason:'필요한 근거',lastDeliveryId:'w',noProgressReview:{stage:'done',reviewStatus:'succeeded',decisionId:'j',workId:'w'},
    decisionNotice:{status:'ready',deliveryId:'j',nextActionKind:'provide_evidence',summary:'자료 요청',reason:'근거',options:[]}});
  const item=f.items().find(x=>x.kind==='blocked');
  assert.equal(item.options.find(x=>x.id==='fix').suggestion,undefined);
  f.engine.resumeAfter=async()=>({resumed:false});
  await f.engine.answerDecision({id:item.id,option:'fix',text:proposal});
  assert.equal(f.engine.run(run.id).boundedFixState.used,true);
});

test('a different free-form instruction does not consume the fixed suggestion', async t => {
  const f=await fixture(t),run=await f.create();
  f.patch(run,{status:'blocked',reason:'검토 필요',boundedFixState:{used:false}});
  f.engine.resumeAfter=async()=>({resumed:false});
  const item=f.items().find(x=>x.kind==='blocked');
  await f.engine.answerDecision({id:item.id,option:'fix',text:'새로운 자료를 확인해 주세요.'});
  assert.equal(f.engine.run(run.id).boundedFixState,undefined);
});

test('previous blocked evidence excludes other goals and versions', async t => {
  const f=await fixture(t),run=await f.create();
  f.patch(run,{status:'blocked',reason:'현재 실패',lastDeliveryId:'old'});
  const evidence=()=>f.items().find(x=>x.kind==='blocked').replySummary;
  const work={id:'old',runId:run.id,version:run.version,sessionId:f.session.id,kind:'work',status:'succeeded',summary:{summary:'이전 결과'}};
  f.store.put('deliveries',work); assert.deepEqual(evidence(),work.summary);
  for(const change of [{version:run.version+1},{runId:'different'}]) {
    f.store.put('deliveries',{...work,...change}); assert.equal(evidence(),null);
  }
});

test('current recovery question precedes previous evidence and escapes content', () => {
  const html=renderDecisionCard({id:'b',kind:'blocked',here:true,question:{summary:'새 <질문>',reason:'이유',options:[]},
    replySummary:{summary:'이전 결과'},options:[]});
  assert.match(html,/새 &lt;질문&gt;/);
  assert.ok(html.indexOf('새 &lt;질문&gt;') < html.indexOf('이전 실행 근거'));
});

test('fix suggestion renders only on an actionable local card with a separate label and button', () => {
  const item={id:'blocked:r:v1:i1',kind:'blocked',here:true,options:[{id:'fix',label:'목표 고치기',text:'required',suggestion:'안전한 <제안>'}]};
  const html=renderDecisionCard(item);
  assert.match(html,/data-decision-field hidden/);
  assert.match(html,/placeholder="안전한 &lt;제안&gt;"/);
  assert.match(html,/<\/textarea><\/label><button type="button"[^>]*data-decision-suggest>추천안 추가/);
  assert.doesNotMatch(renderDecisionCard({...item,here:false}),/data-decision-suggest|placeholder=/);
});

test('adding a suggestion fills only an empty field and leaves existing text intact', () => {
  const field={value:'',placeholder:'추천 지시',focus(){this.focused=true;}};
  const button={closest:()=>({querySelector:()=>field})};
  addDecisionSuggestion(button);assert.equal(field.value,'추천 지시');assert.equal(field.focused,true);
  field.value='직접 쓴 지시';addDecisionSuggestion(button);assert.equal(field.value,'직접 쓴 지시');
  field.value=' ';addDecisionSuggestion(button);assert.equal(field.value,' ', 'whitespace is user input too');
});

test('review N4: stop asks twice, the instruction box is hidden until an option that needs words is chosen', () => {
  const item = { id: 'b', kind: 'blocked', runId: 'r', title: 't', who: '', detail: '', here: true,
    options: [{ id: 'retry', label: '다시 시도', text: 'none' }, { id: 'fix', label: '목표 고치기', text: 'required' }, { id: 'stop', label: '목표 종료', text: 'none',
      confirm: true }] };
  const html = renderDecisionCard(item);
  assert.match(html, /<label class="decision-text" hidden>/);
  assert.match(html, /data-decision-option="stop"[^>]*data-confirm="1"/);
  assert.doesNotMatch(html, /data-decision-option="retry"[^>]*data-confirm/);
  const optionalOnly = renderDecisionCard({ ...item, options: [{ id: 'approve', label: '승인', text: 'optional' }] });
  assert.doesNotMatch(optionalOnly, /<label class="decision-text" hidden>/, 'an optional note is visible from the start');
});

test('review N6: the list reads only the deliveries it needs through the status index, never the whole table', async t => {
  const f = await fixture(t), run = await f.create();
  awaiting(f, run);
  const tables = [], all = f.store.all.bind(f.store);
  f.store.all = table => (tables.push(table), all(table));
  f.engine.decisions();
  assert.equal(tables.includes('deliveries'), false);
  assert.equal(tables.includes('runs'), true);
});

test('review N7: only an error built as a Fault may add its data to the response', async t => {
  const f = await fixture(t);
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.cwd, onDiagnostic: () => {} });
  t.after(() => web.close());
  f.engine.decisions = () => { throw Object.assign(new Error('boom'), { status: 409, data: { leak: 'secret' } }); };
  const response = await fetch(`${web.origin}/api/decisions`, { headers: { Authorization: `Bearer ${web.adminToken}` } });
  const body = await response.json();
  assert.deepEqual([response.status, body.error, 'leak' in body], [409, 'boom', false]);
});

const dated = (f, run, fields) => f.patch(run, { reason: 'x', ...fields });

test('review B8: a time limit reached in the middle of a long delivery freezes the clock at that moment, so the card and extend work', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 }), start = f.clock.t - 61 * MIN;
  f.store.put('deliveries', { id: 'old', runId: run.id, sessionId: f.session.id, version: 1, status: 'succeeded', kind: 'work', finishedAt: start + 2 * MIN });
  f.store.put('deliveries', { id: 'long', runId: run.id, sessionId: f.session.id, version: 1, status: 'running', kind: 'work' });
  dated(f, run, { status: 'waiting_result', startedAt: start });
  f.engine.running.set(f.session.id, { controller: new AbortController(), promise: Promise.resolve() });
  await f.engine.tick();
  f.engine.running.delete(f.session.id);
  const reached = f.engine.run(run.id);
  assert.equal(reached.status, 'limit_reached');
  assert.equal(reached.pausedAt, f.clock.t, 'the clock froze now, not at the old delivery\'s finish time');
  f.store.put('deliveries', { id: 'long', runId: run.id, sessionId: f.session.id, version: 1, status: 'cancelled', kind: 'work' });
  const card = f.items().find(x => x.kind === 'limit');
  assert.deepEqual(card.options.map(o => o.id), ['extend'], 'the time limit is recognised');
  f.clock.t += 90 * MIN;
  assert.equal(f.engine.extend(run.id).resumed, true);
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), 61 * MIN);
});

test('review B5: a time limit reached while monitoring is dated at that moment too, whatever deliveries finished earlier', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 }), start = f.clock.t - 61 * MIN;
  f.store.put('deliveries', { id: 'early', runId: run.id, sessionId: f.session.id, version: 1, status: 'succeeded', kind: 'work', finishedAt: start + MIN });
  dated(f, run, { status: 'monitoring', startedAt: start });
  await f.engine.tick();
  assert.equal(f.engine.run(run.id).status, 'limit_reached');
  assert.equal(f.engine.run(run.id).pausedAt, f.clock.t);
  assert.deepEqual(f.items().find(x => x.kind === 'limit').options.map(o => o.id), ['extend']);
  f.clock.t += 5 * 60 * MIN;
  assert.equal(f.engine.extend(run.id).resumed, true, 'even five hours later');
});

test('review M-new (behaviour): the message limit reached while a request is being claimed is dated at that moment, not at an older delivery', async t => {
  const f = await fixture(t), run = await f.create({ maxMessages: 30, maxMinutes: 600 }), start = f.clock.t - 90 * MIN;
  f.store.put('deliveries', { id: 'older', runId: run.id, sessionId: f.session.id, version: 1, status: 'succeeded', kind: 'work', finishedAt: start + MIN });
  const session = f.engine.session(f.session.id);
  f.store.put('deliveries', { id: 'next', runId: run.id, sessionId: f.session.id, version: 1, status: 'queued', kind: 'work', body: 'go', attempts: [],
    instance: session.instance });
  f.patch(run, { status: 'waiting_result', reason: 'x', startedAt: start, messages: 30, iteration: 2 });
  await f.engine.tick();
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
  const reached = f.engine.run(run.id);
  assert.equal(reached.status, 'limit_reached');
  assert.match(reached.reason, /요청 수 상한/, 'the claim path hit the request-count limit, not the time limit');
  assert.equal(reached.pausedAt, f.clock.t, 'frozen at the moment of reaching, not at the older delivery');
  assert.equal(f.store.get('deliveries', 'next').status, 'cancelled');
  f.clock.t += 3 * 60 * MIN;
  assert.equal(f.engine.extend(run.id).resumed, true);
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), 90 * MIN);
});

test('review M-new (behaviour): a time limit that arrives while a result is being checked is dated at that moment', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 }), start = f.clock.t - 61 * MIN;
  f.store.put('deliveries', { id: 'result', runId: run.id, sessionId: f.session.id, version: 1, status: 'succeeded', kind: 'work', result: '{}',
    finishedAt: start + 2 * MIN, evaluated: false });
  f.patch(run, { status: 'evaluating', reason: 'x', startedAt: start, iteration: 1, lastDeliveryId: 'result', pendingEvaluation: 'result' });
  await f.engine.evaluate('result');
  const reached = f.engine.run(run.id);
  assert.equal(reached.status, 'limit_reached');
  assert.equal(reached.pausedAt, f.clock.t, 'not the earlier finish time of the delivery being checked');
  f.clock.t += 4 * 60 * MIN;
  assert.equal(f.engine.extend(run.id).resumed, true);
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), 61 * MIN);
});

test('review M-new: every place that reaches a limit passes the reach time explicitly (no stale fallback)', async () => {
  const names = ['scheduler', 'dispatch', 'evaluate', 'recovery'];
  const sources = await Promise.all(names.map(name => readFile(new URL(`../src/goals/${name}.js`, import.meta.url), 'utf8')));
  const calls = sources.join('\n').match(/this\.limitPause\([^)]*\)[^\n]*/g);
  assert.equal(calls.length, 10);
  assert.deepEqual(calls.filter(call => !/limitPause\((run|current), this\.now\(\)\)/.test(call)).length, 1, 'only the tick safety net uses the estimate');
});

test('review S-a: a newer goal that already ended on the same agent neither hides the limit card nor blocks extend', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10 });
  reachedIterations(f, run);
  f.clock.t += 1000;
  const newer = await f.create({ goal: 'a later goal' });
  f.engine.change(newer.id, 'stop');
  assert.equal(f.items().some(x => x.kind === 'limit' && x.runId === run.id), true);
  assert.equal(f.engine.extend(run.id).resumed, true);
});

test('review B6: the card hides the extend button and says why when even the extended limit would still be exceeded', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 });
  f.patch(run, { status: 'limit_reached', startedAt: f.clock.t - 300 * MIN });      // 옛 데이터: 도달 사건도 전달도 없다
  const card = f.items().find(x => x.kind === 'limit');
  assert.deepEqual(card.options, []);
  assert.match(card.detail, /늘려도 한도를 넘습니다\. 새 목표를 등록하세요\./);
  assert.throws(() => f.engine.extend(run.id), /늘려도 한도를 넘습니다/, 'the same decision as extend');
  // 반대로 옛 데이터라도 도달 사건이 있으면 그 시각 기준으로 계산하므로 버튼이 보이고 extend도 된다(카드와 extend가 같은 시각을 쓴다).
  const g = await fixture(t), dated = await g.create({ maxMinutes: 60 }), start = g.clock.t - 300 * MIN;
  g.patch(dated, { status: 'limit_reached', startedAt: start });
  g.store.event('run.limit', { runId: dated.id }, start + 61 * MIN);
  assert.deepEqual(g.items().find(x => x.kind === 'limit').options.map(o => o.id), ['extend']);
  assert.equal(g.engine.extend(dated.id).resumed, true);
});

test('review N3: a limit reached inside an interval that was already open is recognised with the elapsed time that interval froze', async t => {
  const f = await fixture(t), run = await f.create({ maxMinutes: 60 }), start = f.clock.t - 200 * MIN;
  f.patch(run, { status: 'limit_reached', startedAt: start, pausedAt: start + 61 * MIN });      // 이미 열린 구간이 61분 시점에 얼려 둔 시간
  f.clock.t += 600 * MIN;
  assert.deepEqual(reachedLimits(f.engine.run(run.id), f.engine.elapsed(f.engine.run(run.id))), ['time']);
  assert.equal(f.engine.extend(run.id).resumed, true);
  assert.equal(f.engine.elapsed(f.engine.run(run.id)), 61 * MIN);
});

test('review minor: a goal whose item cannot be built is reported once to the server diagnostics with only its id and message', async t => {
  const f = await fixture(t), run = await f.create();
  const diagnostics = [];
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.cwd, onDiagnostic: value => diagnostics.push(value) });
  t.after(() => web.close());
  const current = f.store.get('runs', run.id);
  Object.assign(current, { status: 'awaiting_user', criteria: null, startedAt: 1, goal: '비밀 목표' });
  f.store.put('runs', current);
  const get = async () => (await fetch(`${web.origin}/api/decisions`, { headers: { Authorization: `Bearer ${web.adminToken}` } })).json();
  const first = await get();
  await get();
  assert.deepEqual(first.errors, ['run']);
  assert.equal('problems' in first, false, 'diagnostics are not part of the response');
  const lines = diagnostics.filter(x => x.event === 'decisions.item_failed');
  assert.equal(lines.length, 1, 'the same failure is reported once');
  assert.deepEqual(Object.keys(lines[0]).sort(), ['event', 'message', 'runId']);
  assert.doesNotMatch(JSON.stringify(lines[0]), /비밀/);
});

test('extend refuses a goal that is not at its limit, and a limit that cannot be determined', async t => {
  const f = await fixture(t), run = await f.create();
  assert.throws(() => f.engine.extend(run.id), /한도에 도달한 목표만/);
  f.patch(run, { status: 'limit_reached', startedAt: f.clock.t - MIN, iteration: 1, messages: 1 });
  assert.throws(() => f.engine.extend(run.id), /도달한 한도를 확인할 수 없습니다/);
  assert.deepEqual(f.items().find(x => x.kind === 'limit').options, [], 'no extend button when nothing can be extended');
  assert.deepEqual(reachedLimits({ startedAt: null, iteration: 0, messages: 0, limits: { durationMs: 1, iterations: 1, messages: 1 } }, 99), [],
    'a goal that never started has no time limit');
});

test('when the resume rules refuse after extend, the goal stays paused with the reason', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10 });
  f.patch(run, { status: 'limit_reached', startedAt: f.clock.t - MIN, iteration: 10 });
  f.store.put('sessions', { ...f.engine.session(f.session.id), state: 'disconnected' });
  const result = f.engine.extend(run.id);
  assert.equal(result.resumed, false);
  assert.match(f.engine.run(run.id).reason, /^한도를 늘렸습니다\. 자동 재개하지 못했습니다: 담당 에이전트를 먼저 재연결하세요/);
  assert.equal(f.engine.run(run.id).status, 'paused');
  assert.equal(f.engine.run(run.id).limits.iterations, 20);
});

test('a limit item disappears once a newer goal exists on the same agent', async t => {
  const f = await fixture(t), run = await f.create();
  f.patch(run, { status: 'limit_reached', startedAt: 1, iteration: 10 });
  assert.equal(f.items().some(x => x.kind === 'limit'), true);
  f.clock.t += 1000;
  await f.create();
  assert.equal(f.items().some(x => x.kind === 'limit'), false);
});

test('an app permission wait is listed but cannot be answered here', async t => {
  const f = await fixture(t), run = await f.create();
  f.patch(run, { status: 'waiting_result', waitingOn: { reason: '앱 권한', at: 5, deliveryId: 'x', sessionId: f.session.id }, startedAt: 1 });
  const item = f.items().find(x => x.kind === 'permission');
  assert.equal(item.here, false);
  await assert.rejects(f.engine.answerDecision({ id: item.id, option: 'x' }), error => error.status === 409
    && /여기서는 답할 수 없습니다\. 해당 에이전트 앱에서 처리하세요/.test(error.message));
});

test('an uncertain delivery offers accept (with a stored result) and abandon, both needing a reason', async t => {
  const f = await fixture(t), run = await f.create();
  f.patch(run, { status: 'paused', startedAt: 1 });
  f.store.put('deliveries', { id: 'u1', runId: run.id, sessionId: f.session.id, version: 1, status: 'uncertain', kind: 'work', result: 'saved',
    reason: '불확실' });
  const item = f.items().find(x => x.kind === 'uncertain');
  assert.deepEqual(item.options.map(o => [o.id, o.text]), [['accept', 'required'], ['abandon', 'required']]);
  await assert.rejects(f.engine.answerDecision({ id: item.id, option: 'abandon' }), /이유나 지시/);
  await f.engine.answerDecision({ id: item.id, option: 'abandon', text: '공급자 이력에 없음' });
  assert.equal(f.store.get('deliveries', 'u1').status, 'cancelled');
  assert.equal(f.items().some(x => x.kind === 'uncertain'), false);
});

test('pending join requests become approve/reject items; rejected ones are not listed', async t => {
  const f = await fixture(t), calls = [];
  const join = { host: { status: () => ({ requests: [{ id: 'r1', status: 'pending', name: 'WSL PC' }, { id: 'r2', status: 'rejected', name: 'old' }] }),
    approve: async key => calls.push(['approve', key]), reject: key => calls.push(['reject', key]) } };
  const list = f.engine.decisions({ join });
  const item = list.items.find(x => x.kind === 'join');
  assert.deepEqual([list.items.filter(x => x.kind === 'join').length, item.title], [1, 'WSL PC']);
  await f.engine.answerDecision({ id: item.id, option: 'approve' }, { join });
  assert.deepEqual(calls, [['approve', 'r1']]);
});

test('other devices\' runs that wait for a person are listed read-only', async t => {
  const f = await fixture(t);
  const observer = { status: () => ({ peers: [{ id: 'p1', name: 'WSL PC', snapshot: { projects: [{ runs: [
    { id: 'rr', goal: 'Remote goal', status: 'awaiting_user', version: 2, reason: '확인 필요' }, { id: 'ok', goal: 'fine', status: 'ready',
      version: 1 }] }] } }] }) };
  const items = f.engine.decisions({ observer }).items.filter(x => x.kind === 'remote');
  assert.deepEqual([items.length, items[0].here, items[0].where, items[0].notify], [1, false, 'WSL PC', false]);
  assert.equal(f.engine.decisions({ observer }).counts.here, 0, 'read-only items are not counted as answerable here');
});

test('completed goals do not reappear in decisions while a pending confirmation remains', async t => {
  const f = await fixture(t), run = await f.create();
  f.patch(run, { status: 'completed', startedAt: 1 });
  const waiting = await f.create();
  awaiting(f, waiting);
  const list = f.engine.decisions();
  assert.equal(list.items.some(x => x.runId === run.id), false);
  assert.equal(list.items.find(x => x.runId === waiting.id)?.kind, 'confirm');
  assert.equal(f.engine.run(run.id).status, 'completed');
});

test('the release rule on the server equals the one the screen uses, entry by entry', () => {
  const entries = [
    { type: 'agent', mode: 'honor', phase: 'unconfirmed' }, { type: 'agent', mode: 'honor', status: 'uncertain' },
    { type: 'agent', mode: 'honor', warnings: [{ code: 'overrun' }] }, { type: 'agent', mode: 'honor', phase: 'finishing' }, { type: 'agent', mode: 'honor',
      warnings: [] },
    { type: 'agent', mode: 'strict', phase: 'unconfirmed' }, { type: 'block', mode: 'honor', phase: 'unconfirmed' }, {}, null
  ];
  for (const entry of entries) for (const readOnly of [false, true]) assert.equal(needsRelease(entry, readOnly), pub.needsRelease(entry, readOnly),
    JSON.stringify([entry, readOnly]));
  const view = { readOnly: false, hardware: [{ name: 'GPU', entries: entries.filter(Boolean).map((entry, index) => ({ id: `e${index}`, purpose: 'train',
    ...entry })) }] };
  assert.deepEqual(releaseWaits(view), pub.releaseWaits(view));
  assert.deepEqual(releaseWaits({ ...view, readOnly: true }), pub.releaseWaits({ ...view, readOnly: true }));
  for (const entry of entries.filter(x => x?.type === 'agent')) assert.equal(pub.releaseReason(entry), releaseWaits({ hardware: [{ entries: [{ id: 'x',
    ...entry }] }] })[0]?.reason ?? pub.releaseReason(entry));
});

test('a release wait becomes an item; its answer calls the timetable release with the reservation id', async t => {
  const f = await fixture(t), released = [];
  const list = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, releases: [{ id: 'res-1', purpose: 'train', hardware: 'GPU',
    reason: '반납 확인' }] });
  const item = list.items[0];
  assert.deepEqual([item.kind, item.id, item.options.map(o => o.id)], ['release', 'release:res-1', ['release']]);
  f.engine.resources = { timetable: { releaseReservation: key => released.push(key) } };
  await f.engine.applyDecision(item, 'release', undefined, {});
  assert.deepEqual(released, ['res-1']);
  f.engine.resources = null;
});

test('every kind has a fixed notification phrase that carries no goal text, path or command', () => {
  for (const [kind, phrase] of Object.entries(KIND_PHRASE)) {
    assert.equal(typeof phrase, 'string', kind);
    assert.doesNotMatch(phrase, /[/\\]|\$\{|https?:/, `${kind}: no path, template or address`);
  }
  const list = decisionItems({ runs: [{ id: 'r', goal: '비밀 목표 문장', version: 1, iteration: 0, messages: 0, limits: { durationMs: 1, iterations: 1,
    messages: 1 }, status: 'blocked',
    sessionId: 's', criteria: [], createdAt: 1, startedAt: null, reason: 'x' }], deliveries: [], sessions: [], elapsed: () => 0 });
  assert.equal(list.counts.notify, 1);
  assert.equal(JSON.stringify(list.counts).includes('비밀'), false, 'counts never carry goal text');
});

test('computing the list for hundreds of goals and thousands of deliveries stays within 50 ms', async t => {
  const f = await fixture(t), statuses = ['awaiting_user', 'blocked', 'limit_reached', 'ready', 'completed', 'paused', 'monitoring'];
  const base = f.engine.run((await f.create()).id);
  for (let i = 0; i < 600; i++) {
    f.store.put('runs', { ...base, id: `run-${i}`, sessionId: `s-${i % 40}`, status: statuses[i % statuses.length], createdAt: i, startedAt: i % 3 ? 1 : null,
      criteria: [{ id: 'c', type: 'manual', label: 'ok', status: 'pending', evidence: [] }], iteration: i % 12, messages: i % 35 });
  }
  for (let i = 0; i < 3000; i++) f.store.put('deliveries', { id: `del-${i}`, runId: `run-${i % 600}`, sessionId: `s-${i % 40}`, version: 1,
    status: i % 50 === 0 ? 'uncertain' : 'succeeded', kind: 'work' });
  f.engine.decisions();      // 처음 한 번은 JIT 때문에 제외한다
  const times = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    f.engine.decisions();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  assert.ok(times[3] <= 50, `median ${times[3].toFixed(1)} ms for 601 goals and 3000 deliveries`);
  assert.ok(f.engine.decisions().items.length > 200, 'the list really has the items');
});

test('the cards show answers only where the server says they can be given, and a text box only when an option needs words', () => {
  const base = { id: 'x', kind: 'blocked', runId: 'r', title: '목표', who: '에이전트', detail: '이유', here: true };
  const html = renderDecisionCard({ ...base, options: [{ id: 'retry', label: '다시 시도', text: 'none' }, { id: 'fix', label: '목표 고치기', text: 'required' }] });
  assert.match(html, /data-decision-text="x"/);
  assert.match(html, /data-decision-option="fix" data-text="required"/);
  assert.match(html, /data-run="r"/, 'the open-goal button stays');
  assert.equal(textMode({ options: [{ text: 'none' }, { text: 'optional' }] }), 'optional');
  const away = renderDecisionCard({ ...base, here: false, where: '다른 PC', options: [{ id: 'retry', label: '다시 시도', text: 'none' }] });
  assert.match(away, /여기서는 답할 수 없습니다\. 다른 PC에서 처리하세요/);
  assert.doesNotMatch(away, /data-decision-option/);
  assert.doesNotMatch(renderDecisionCard({ ...base, title: '<img src=x>', options: [] }), /<img/, 'text is escaped');
});

test('the API serves the list and the answer, returns 409 with the current list for a stale id, and extends through its own route', async t => {
  const f = await fixture(t), run = await f.create({ maxIterations: 10 });
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.cwd, onDiagnostic: () => {} });
  t.after(() => web.close());
  const call = (endpoint, body) => fetch(`${web.origin}/api${endpoint}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${web.adminToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
  awaiting(f, run);
  const list = await (await call('/decisions')).json();
  assert.deepEqual([list.items[0].kind, list.counts.total, typeof list.generatedAt], ['confirm', 1, 'number']);
  const stale = await call('/decisions/answer', { id: 'confirm:gone', option: 'approve' });
  const staleBody = await stale.json();
  assert.deepEqual([stale.status, staleBody.error, staleBody.decisions.items.length], [409, '이미 처리됐습니다.', 1]);
  assert.equal((await call('/decisions/answer', { id: list.items[0].id, option: 'approve' })).status, 409, 'no seen, no approval');
  assert.equal((await call('/decisions/answer', { id: list.items[0].id, option: 'approve', seen: list.items[0].resultId })).status, 200);
  f.patch(run, { status: 'limit_reached', iteration: 10, startedAt: f.clock.t - MIN });
  const extended = await (await call(`/runs/${run.id}/extend`, {})).json();
  assert.deepEqual([extended.resumed, extended.run.limits.iterations], [true, 20]);
});

test('approving needs the id of the result that was seen on every route (run route, decision answer, stale id); the state masks the result', async t => {
  const f = await fixture(t), run = await f.create();
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.cwd, onDiagnostic: () => {} });
  t.after(() => web.close());
  const call = (endpoint, body) => fetch(`${web.origin}/api${endpoint}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${web.adminToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  awaiting(f, run);
  const delivery = f.store.get('deliveries', `d-${run.id}`);
  delivery.result = 'done: token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 was used';
  f.store.put('deliveries', delivery);
  const criterionId = f.engine.run(run.id).criteria[0].id;
  const none = await call(`/runs/${run.id}/manual`, { criterionId, passed: true });
  assert.equal(none.status, 409);
  assert.match((await none.json()).error, /최신 결과를 먼저 확인/);
  assert.equal((await call(`/runs/${run.id}/manual`, { criterionId, passed: true, seen: 'd-older' })).status, 409);
  assert.equal((await call(`/runs/${run.id}/manual`, { criterionId, passed: true, seen: 5 })).status, 409);
  assert.equal(f.engine.run(run.id).status, 'awaiting_user', 'nothing was approved');
  const state = await (await call('/state')).json();
  const shown = state.deliveries.find(d => d.id === `d-${run.id}`).result;
  assert.equal(shown.includes('sk-ant-api03'), false, 'the shown result is masked');
  assert.equal(f.store.get('deliveries', `d-${run.id}`).result.includes('sk-ant-api03'), true, 'the stored record is untouched');
  const summary = f.items()[0].summary;
  assert.equal(summary.includes('sk-ant-api03'), false, 'the one-line summary is masked');
  assert.equal((await call(`/runs/${run.id}/manual`, { criterionId, passed: false, detail: '고쳐 주세요' })).status, 200, 'a revision request needs no seen');
});

test('the summary line uses only the result of this run and version that succeeded', async t => {
  const f = await fixture(t), run = await f.create();
  awaiting(f, run);
  const record = f.store.get('deliveries', `d-${run.id}`);
  for (const change of [{ runId: 'other' }, { version: 99 }, { status: 'refused' }]) {
    f.store.put('deliveries', { ...record, ...change });
    assert.equal(f.items()[0].summary, '작업 결과를 확인하고 승인할지 결정하세요.', JSON.stringify(change));
  }
  f.store.put('deliveries', record);
  assert.match(f.items()[0].summary, /: ok$/);
});
