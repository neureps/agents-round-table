import test from 'node:test';
import assert from 'node:assert/strict';
import * as policy from '../src/goals/quiet/run-policy.js';

const quiet = (state = 'running') => ({ id: 'p', quietMode: { enabled: true, state, policyRevision: 1, generation: 2 } });

test('run-policy: every join point answers the ordinary-mode value when quiet is off or resting, and the quiet value only when it is running', () => {
  const off = { id: 'p' }, running = quiet(), idle = quiet('idle');
  assert.deepEqual([policy.autopilotModeLocked(off), policy.autopilotModeLocked(running), policy.autopilotModeLocked(idle)], [false, true, true], 'the mode is locked while quiet is on (running or resting)');
  for (const fn of [policy.failureStopExempt, policy.nightPauseExempt, policy.defaultBudgetExempt, policy.resumesAskAfterRestart]) assert.deepEqual([fn(off), fn(running), fn(idle)], [false, true, false], fn.name);
  const engine = { store: { get: () => idle }, quietIdleCheck: () => true };
  assert.equal(policy.restsOnNoProgress(engine, 'p', []), false, 'a resting project is not asked again');
  const running_ = { store: { get: () => running }, quietIdleCheck: (project, runs) => runs.length === 3 };
  assert.deepEqual([policy.restsOnNoProgress(running_, 'p', [1, 2, 3]), policy.restsOnNoProgress(running_, 'p', [])], [true, false]);
});

test('run-policy: refusal state, old user-notice block and quiet item options', () => {
  const engine = project => ({ store: { get: (table, id) => (table === 'projects' ? project : null) } });
  assert.equal(policy.refusedSessionState(engine(quiet()), { projectId: 'p' }), 'idle', 'nobody is waiting to approve during quiet');
  assert.equal(policy.refusedSessionState(engine(null), { projectId: 'p' }), 'approval_required');
  assert.equal(policy.refusedSessionState(engine(quiet('idle')), { projectId: 'p' }), 'idle', 'quiet on (even resting) counts');
  assert.equal(policy.oldUserNoticeBlocked(engine(quiet()), { kind: 'decision' }, 'p', '앞 [사용자에게 실제 알림] 뒤'), true);
  assert.equal(policy.oldUserNoticeBlocked(engine(quiet()), { kind: 'work' }, 'p', '[사용자에게 실제 알림]'), false);
  assert.equal(policy.oldUserNoticeBlocked(engine(null), { kind: 'decision' }, 'p', '[사용자에게 실제 알림]'), false);
  const items = [{ kind: 'decision', runId: 'r', recommendation: '권장', options: [{ id: 'pause' }] }, { kind: 'confirm', runId: 'r', options: [] }];
  const e = { store: { get: (table, id) => (table === 'runs' ? { projectId: 'p' } : quiet()) } };
  policy.addQuietOptions(e, items);
  assert.deepEqual(items[0].options.map(o => o.id), ['fix', 'pause']);const { labelMsg, ...fix } = items[0].options[0];assert.deepEqual(fix, { id: 'fix', label: '수정 지시로 진행', text: 'required' });assert.equal(items[1].options.length, 0);
  policy.addQuietOptions(e, items);assert.equal(items[0].options.length, 2, 'not added twice');
  assert.equal(policy.heldByLoop({ quietLoopHeldBy: () => 'p' }, 'i', {}), true);assert.equal(policy.heldByLoop({ quietLoopHeldBy: () => 'p' }, 'i', { quietLead: true }), false, 'the loop itself may answer');
});
