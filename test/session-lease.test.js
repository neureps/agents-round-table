import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { sessionHolders, sessionFree } from '../src/goals/session-lease.js';
import { hasIntakeRound, hasCandidateRequest, hasSuggestRequest, hasAutoAsk, hasStartingGoal, hasStartSlot, hasModelCall, isPreparing, isPreparingOrStarting } from '../src/goals/project-activity.js';

test('session-lease: the reasons an agent is not free, with the same exceptions the intake check always had', async t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  const session = { id: 's1', instance: 'i', state: 'idle', provider: 'codex', name: 's' };store.put('sessions', session);
  assert.deepEqual(sessionHolders(engine, session), []);assert.equal(sessionFree(engine, session), true);
  assert.deepEqual(sessionHolders(engine, { ...session, state: 'working' }), ['state']);
  engine.running.set('s1', { sessionId: 's1' });assert.deepEqual(sessionHolders(engine, session), ['running']);assert.deepEqual(sessionHolders(engine, session, { ignoreRunning: true }), []);engine.running.delete('s1');
  store.put('deliveries', { id: 'd1', sessionId: 's1', kind: 'user_chat', status: 'queued', createdAt: 1, attempts: [] });
  assert.deepEqual(sessionHolders(engine, session), ['delivery']);assert.deepEqual(sessionHolders(engine, session, { allowQueuedChat: true }), [], 'a queued chat is allowed when asked');
  store.put('deliveries', { id: 'd1', sessionId: 's1', kind: 'review', status: 'uncertain', createdAt: 1, attempts: [] });
  assert.deepEqual(sessionHolders(engine, session, { allowQueuedChat: true }), ['delivery']);
  store.put('deliveries', { id: 'd1', sessionId: 's1', kind: 'review', status: 'succeeded', createdAt: 1, attempts: [] });
  store.put('runs', { id: 'r1', projectId: 'p', status: 'ready', sessionId: 's1', workerId: 's1', criteria: [], limits: {}, version: 1 });
  assert.deepEqual(sessionHolders(engine, session), ['run']);assert.deepEqual(sessionHolders(engine, session, { allowedRunId: 'r1' }), []);
  assert.equal(engine.intakeSessionFree(session), false, 'the engine method is the same check');
});

test('project-activity: each predicate reads its own registry, and the composite scopes differ as recorded in D35', async t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  assert.equal(isPreparing(engine, 'p'), false);
  engine.intakeJobs.set('p', 1);assert.deepEqual([hasIntakeRound(engine, 'p'), isPreparing(engine, 'p'), isPreparingOrStarting(engine, 'p')], [true, true, true]);engine.intakeJobs.delete('p');
  engine.intakeStartingGoals.add('p:0');assert.deepEqual([hasStartingGoal(engine, 'p'), isPreparing(engine, 'p'), isPreparingOrStarting(engine, 'p'), hasStartingGoal(engine, 'q')], [true, false, true, false], 'starting goals count only for the wider scope');
  engine.intakeCandidateJobs.set('p', 1);engine.intakeSuggestJobs.set('p', 1);engine.autoRunning.add('p');
  assert.deepEqual([hasCandidateRequest(engine, 'p'), hasSuggestRequest(engine, 'p'), hasAutoAsk(engine, 'p'), hasStartSlot(engine, 'p')], [true, true, true, false]);
  engine.running.set('s', { projectId: 'p' });assert.equal(hasModelCall(engine, 'p'), true);assert.equal(hasModelCall(engine, 'q'), false);engine.running.delete('s');
});

test('decision-apply: every item kind the decision list can produce has a handler, and an unknown kind is a 409 answer that cannot be given here', async () => {
  const { DECISION_APPLY, applyDecisionItem } = await import('../src/goals/decision-apply.js');
  const kinds = ['accessneed', 'chatfail', 'chataction', 'cardcleanup', 'continuationitem', 'confirm', 'decision', 'connection', 'recovery', 'blocked', 'limit', 'uncertain', 'approvalgroup', 'approvalexpired', 'hardstop', 'approval', 'certificate', 'appcontext', 'reconnect', 'release', 'latestart', 'busyhold',
    'intake', 'intakesetup', 'intakeround', 'intakespec', 'intakefail', 'intakegoal', 'intakenogoals', 'intakeplan', 'rolechange', 'autocontinue', 'autonight', 'access', 'join'];
  assert.deepEqual(Object.keys(DECISION_APPLY).sort(), [...kinds].sort());
  assert.throws(() => applyDecisionItem({}, { kind: 'nope' }, 'x', '', {}, null), error => error.status === 409 && /여기서 답할 수 없습니다/.test(error.message));
  assert.throws(() => applyDecisionItem({}, { kind: 'toString' }, 'x', '', {}, null), error => error.status === 409, 'inherited property names are not handlers');
});

test('provider capability: externalApp is true only for Claude apps and Codex apps that are not the app server, and quiet transition uses the same predicate', async () => {
  const { isExternalApp, connectionCapabilities } = await import('../src/agents/providers/index.js');
  assert.deepEqual([isExternalApp({ interface: 'app', provider: 'claude' }), isExternalApp({ interface: 'app', provider: 'codex', connection: 'desktop' }), isExternalApp({ interface: 'app', provider: 'codex', connection: 'app-server' }),
    isExternalApp({ interface: 'cli', provider: 'claude' }), isExternalApp({ interface: 'app', provider: 'gemini' }), isExternalApp(null)], [true, true, false, false, false, false]);
  assert.equal(connectionCapabilities({ transport: 'managed', interface: 'app', provider: 'claude' }).externalApp, true);
});
