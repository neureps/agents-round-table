import test from 'node:test';
import assert from 'node:assert/strict';
import { waitsForMorning, holdsGoalSlot, awaitsUserNow, lifecycleOf } from '../src/goals/run-lifecycle.js';
import { waitsForMorning as policyWaits, holdsGoalSlot as policyHolds } from '../src/goals/quiet/run-policy.js';
import { executionEnded } from '../src/goals/states.js';
import { quietRunning } from '../src/goals/quiet-v2.js';
import { manualOnlyRemaining } from '../src/goals/quiet-classify.js';

const STATUSES = ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'completed', 'cancelled'];
const projects = [null, {}, { quietMode: { enabled: true, state: 'running', generation: 4, policyRevision: 1 } }, { quietMode: { enabled: true, state: 'idle', generation: 4, policyRevision: 1 } }, { quietMode: { enabled: false, state: 'running', generation: 4, policyRevision: 1 } }];
const criteriaSets = [[], [{ type: 'manual', status: 'pending' }], [{ type: 'manual', status: 'passed' }], [{ type: 'manual', status: 'pending' }, { type: 'command', status: 'pending' }], [{ type: 'manual', status: 'pending', origin: { kind: 'system_x' } }]];

// 옛 식(2번 이전 run-policy.js 본문 그대로)
const oldWaits = (project, run) => (run.status === 'awaiting_user' && Boolean(run.provisionalDone)) || quietRunning(project) && run.status === 'awaiting_user' && run.quietMorningWait === project.quietMode.generation && manualOnlyRemaining(run);
const oldHolds = (project, run) => !executionEnded(run.status) && !oldWaits(project, run);

test('2: the lifecycle judgments equal the old inline formulas for every status x provisional x morning-wait x quiet state x remaining criteria', () => {
  let n = 0, morning = 0;
  for (const project of projects) for (const status of STATUSES) for (const provisionalDone of [undefined, { at: 1 }]) for (const quietMorningWait of [undefined, 4, 3]) for (const criteria of criteriaSets) {
    const run = { status, provisionalDone, quietMorningWait, criteria }, tag = `${JSON.stringify(project)}/${status}/${!!provisionalDone}/${quietMorningWait}/${criteria.length}`;
    assert.equal(waitsForMorning(project, run), oldWaits(project, run), tag);
    assert.equal(holdsGoalSlot(project, run), oldHolds(project, run), tag);
    assert.equal(policyWaits(project, run), oldWaits(project, run), `alias ${tag}`);
    assert.equal(policyHolds(project, run), oldHolds(project, run), `alias ${tag}`);
    // 결함 55: 자리를 차지하는 확인 대기 목표는 깨움 대상이기도 하다(그리고 그 반대도)
    assert.equal(awaitsUserNow(project, run), status === 'awaiting_user' && holdsGoalSlot(project, run), `slot<->wake ${tag}`);
    // 호출처 인라인 식과도 같다
    assert.equal(holdsGoalSlot(project, run), !executionEnded(status) && !oldWaits(project, run), tag);
    const life = lifecycleOf(project, run);
    assert.equal(life.holdsSlot, oldHolds(project, run), tag);assert.equal(life.waitsForMorning, oldWaits(project, run), tag);assert.equal(life.ended, executionEnded(status), tag);
    assert.equal(life.needsUser, status === 'awaiting_user', tag);
    if (oldWaits(project, run) && !run.provisionalDone) morning++;
    n++;
  }
  assert.ok(n > 1000);assert.ok(morning > 0, 'the sweep reaches the quiet-running morning-wait branch');
});
test('2: lifecycleOf names the phases', () => {
  const quiet = { quietMode: { enabled: true, state: 'running', generation: 4, policyRevision: 1 } };
  assert.equal(lifecycleOf(quiet, { status: 'completed' }).phase, 'ended');
  assert.equal(lifecycleOf(quiet, { status: 'awaiting_user', provisionalDone: { at: 1 } }).phase, 'provisional_done');
  assert.equal(lifecycleOf(quiet, { status: 'awaiting_user', quietMorningWait: 4, criteria: [{ type: 'manual', status: 'pending' }] }).phase, 'morning_wait');
  assert.equal(lifecycleOf(quiet, { status: 'awaiting_user', criteria: [{ type: 'manual', status: 'pending' }] }).phase, 'awaiting_user');
  assert.equal(lifecycleOf(null, { status: 'ready' }).phase, 'ready');
});

import { pausableOnRestart, timeLimited } from '../src/goals/run-lifecycle.js';
import { active } from '../src/goals/states.js';
test('2b: pausableOnRestart and timeLimited equal the old inline conditions for every status', () => {
  for (const status of STATUSES.concat(['unknown'])) {
    const run = { status };
    assert.equal(pausableOnRestart(run), active.has(status) && status !== 'awaiting_user', status);
    assert.equal(timeLimited(run), (active.has(status) || status === 'pausing') && status !== 'awaiting_user', status);
    assert.equal(lifecycleOf(null, run).pausableOnRestart, pausableOnRestart(run));
  }
});

test('defect 55 (C): a stale quietMorningWait from an older generation no longer hides a user-waiting goal from the rest wake: holding the slot means being a wake target', () => {
  const quiet = { quietMode: { enabled: true, state: 'running', generation: 4, policyRevision: 1 } };
  const stale = { status: 'awaiting_user', quietMorningWait: 2, criteria: [{ type: 'manual', status: 'pending' }] };
  assert.equal(waitsForMorning(quiet, stale), false);assert.equal(holdsGoalSlot(quiet, stale), true);
  assert.equal(awaitsUserNow(quiet, stale), true);
  const current = { ...stale, quietMorningWait: 4 };      // 현재 세대의 표시는 그대로 아침 확인 대기: 자리도 깨움도 아니다
  assert.equal(holdsGoalSlot(quiet, current), false);assert.equal(awaitsUserNow(quiet, current), false);
});
test('defect 55 (A): the rest wake and its planDeferred early return use the same judgment (a provisional-done goal alone is not "waiting")', () => {
  const quiet = { quietMode: { enabled: true, state: 'idle', generation: 4, policyRevision: 1 } };
  assert.equal(awaitsUserNow(quiet, { status: 'awaiting_user', provisionalDone: { at: 1 } }), false);
  assert.equal(awaitsUserNow(quiet, { status: 'awaiting_user' }), true);
});

import { transition } from '../src/goals/run-state.js';
test('defect 55 (B): every path that reopens a goal into working state clears the stale provisional-done mark in the one transition function; pause/resume keeps it', () => {
  for (const to of ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring']) {
    const run = { status: 'awaiting_user', provisionalDone: { at: 1 } };transition(run, to);
    assert.equal(run.provisionalDone, undefined, `awaiting_user -> ${to}`);
  }
  for (const via of ['paused', 'pausing', 'blocked']) {
    const run = { status: 'awaiting_user', provisionalDone: { at: 1 } };transition(run, via);
    assert.ok(run.provisionalDone, `awaiting_user -> ${via} keeps the mark`);
    transition(run, 'awaiting_user');assert.ok(run.provisionalDone, `${via} -> awaiting_user (project resume) keeps it`);
  }
  const done = { status: 'awaiting_user', provisionalDone: { at: 1 } };transition(done, 'completed');assert.ok(done.provisionalDone, 'completion leaves the record alone');
});
