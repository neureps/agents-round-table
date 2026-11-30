import test from 'node:test';
import assert from 'node:assert/strict';
import { goalStatus, runningGoal } from '../public/views/render-status.js';
import { workStatusStrip } from '../public/views/work-status-strip.js';
import { workSummary } from '../public/views/work-summary.js';
import { preparingRevision, quietDeciding } from '../public/shared/run-status.js';

const project = { id: 'p', name: '종이배 놀이', createdAt: 1 };
const run = (extra = {}) => ({ id: 'r', projectId: 'p', status: 'waiting_review', version: 1, goal: '봇', startedAt: 1, createdAt: 1, criteria: [], sessionId: 's', reviewerId: 'v', ...extra });

// 2026-11-29 실사용: 위 안내는 「독립 리뷰 중」인데 「지금 이 작업」 배지는 「결정 대기」였다.
test('while a request is running the top strip and the work summary use the same state name, even with a card waiting in the inbox', () => {
  for (const [kind, sessionId, label] of [['review', 'v', '독립 리뷰 중'], ['work', 's', '실행 중']]) {
    const state = { projects: [project], runs: [run({ status: kind === 'review' ? 'waiting_review' : 'waiting_result' })], sessions: [], deliveries: [{ id: 'd', runId: 'r', version: 1, kind, sessionId, status: 'running', createdAt: 2 }],
      decisions: [{ id: 'q', projectId: 'p', kind: 'accessneed', here: true, options: [{ id: 'a' }] }] };
    assert.equal(workStatusStrip({ state, view: 'goals', selectedProject: 'p', decisions: state.decisions }).label, label);
    const summary = workSummary(project, state);
    assert.equal(summary.stage, label);assert.equal(summary.count, 1, 'the waiting card is still counted');
  }
  const idle = { projects: [project], runs: [run({ status: 'awaiting_user' })], sessions: [], deliveries: [], decisions: [{ id: 'q', projectId: 'p', runId: 'r', kind: 'scope', here: true, options: [{ id: 'a' }] }] };
  assert.equal(workSummary(project, idle).stage, '결정 대기', 'with nothing running it is a decision that is waiting');
  const testing = { ...idle, runs: [run({ status: 'waiting_result', connectionCheck: 'running' })] };
  assert.equal(workSummary(project, testing).stage, workStatusStrip({ state: testing, view: 'goals', selectedProject: 'p' }).label);
});

// 같은 실사용: 방해금지 총괄이 「수정 요청」을 정한 뒤 작업을 다시 보내기까지 약 1분 동안 목표가 「막힘」으로 보였다.
test('between the Coordinator’s change request and the next work request the goal is preparing the revision, not blocked', () => {
  const at = Date.now() - 20_000, held = run({ status: 'blocked', quietActive: true, revisionPending: { at }, reason: '막힘' });
  const state = { projects: [project], runs: [held], sessions: [], deliveries: [{ id: 'old', runId: 'r', version: 1, kind: 'review', status: 'succeeded', createdAt: at - 5 }], decisions: [] };
  assert.equal(preparingRevision(held, state.deliveries), true);
  assert.equal(goalStatus(held, { deliveries: state.deliveries }).label, '수정 준비 중');
  assert.equal(runningGoal(held, state.deliveries), true);
  const strip = workStatusStrip({ state, view: 'goals', selectedProject: 'p' });
  assert.deepEqual([strip.label, strip.tone], ['수정 준비 중', 'normal']);
  assert.equal(workSummary(project, state).stage, '수정 준비 중');
  assert.equal(preparingRevision(held, [...state.deliveries, { id: 'new', runId: 'r', kind: 'work', createdAt: at + 5 }]), false, 'over once the work is sent again');
  assert.equal(preparingRevision({ ...held, quietActive: false }, state.deliveries), false, 'a person’s own stop stays as it is');
  assert.equal(preparingRevision(held, state.deliveries, at + 11 * 60_000), false, 'if nothing follows it shows the real state again');
});

// 결함 148: 방해금지 총괄이 대신 결정하는 중인데 맨 위·「지금」은 「내 결정 필요」, 배지는 「대기」였고 결정함은 비어 있었다.
test('while the Coordinator decides in Quiet Mode every place says so, and "your decision" only when something is really yours', () => {
  const waiting = run({ status: 'awaiting_user', quietActive: true, reason: '총괄의 검토가 끝났습니다. 사용자 결정을 기다립니다.' });
  const locked = { id: 'c', runId: 'r', projectId: 'p', kind: 'confirm', here: true, quietLock: { stage: 'lead' }, options: [{ id: 'approve' }] };
  for (const decisions of [[locked], []]) {
    const quietRun = { ...waiting, quietDeciding: quietDeciding(waiting, decisions) };
    assert.equal(quietRun.quietDeciding, true);
    const state = { projects: [project], runs: [quietRun], sessions: [], deliveries: [], decisions };
    const strip = workStatusStrip({ state, view: 'goals', selectedProject: 'p', decisions });
    assert.deepEqual([strip.label, strip.tone], ['총괄이 대신 결정 중', 'normal']);assert.doesNotMatch(strip.text, /결정함에서/);
    assert.equal(goalStatus(quietRun, {}).label, '총괄이 대신 결정 중');assert.doesNotMatch(goalStatus(quietRun, {}).next || '', /결정함/);
    const summary = workSummary(project, state);
    assert.equal(summary.stage, '총괄이 대신 결정 중');assert.match(summary.todo, /없습니다/);assert.doesNotMatch(summary.current, /내 결정|결정함/);
  }
  const mine = { ...locked, quietLock: undefined };
  assert.equal(quietDeciding(waiting, [mine]), false, 'a decision that is really the user’s keeps its name');
  assert.equal(goalStatus({ ...waiting, quietDeciding: false }, {}).label, '내 결정 필요');
  assert.equal(quietDeciding({ ...waiting, quietActive: false }, []), false);
});
