import test from 'node:test';import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import { applyQuietNotificationPolicy } from '../src/goals/quiet-notifications.js';
import { quietApprovalQueue } from '../src/goals/quiet-approval-queue.js';
import { Store } from '../src/core/store.js';import { Engine } from '../src/engine.js';
import { quietReady } from './helpers/quiet-v2.js';

// 방해금지 v2: 결정함 항목은 그대로 보이고, 푸시와 배지(notify)만 끈다.
const on = (extra = {}) => ({ enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1, ...extra });
const quiet = { id: 'p', quietMode: on(), intake: { failure: { status: 'uncertain', at: 1 } } };
test('quiet turns every decision notification off but keeps all items and their actions; other projects and a quiet OFF are untouched', () => {
  const projects = [quiet, { id: 'n', quietMode: { ...on(), enabled: false } }], runs = [{ id: 'r', projectId: 'p' }];
  const rows = ['permission', 'approval', 'approvalgroup', 'access', 'decision', 'uncertain', 'intakesetup', 'intakeplan', 'confirm', 'blocked']
    .map((kind, i) => ({ id: `${kind}:${i}`, kind, runId: 'r', notify: true, options: [{ id: 'keep' }] }));
  rows.push({ id: 'other', kind: 'decision', projectId: 'n', notify: true });
  const total = rows.length;
  applyQuietNotificationPolicy(rows, { projects, runs });
  assert.equal(rows.length, total, 'no item is hidden');
  assert.ok(rows.slice(0, -1).every(x => x.notify === false && x.options[0].id === 'keep'));
  assert.equal(rows.at(-1).notify, true);
  const plain = { id: 'x', projectId: 'p', kind: 'confirm', notify: true };
  applyQuietNotificationPolicy([plain], { projects: [{ ...quiet, quietMode: { ...on(), enabled: false } }] });
  assert.equal(plain.notify, true, 'OFF restores notifications');
  const v1 = { id: 'y', projectId: 'p', kind: 'confirm', notify: true };
  applyQuietNotificationPolicy([v1], { projects: [{ id: 'p', quietMode: { enabled: true, armed: true, autoIntent: true } }] });
  assert.equal(v1.notify, true, 'an old-shaped quietMode is read as off');
});
test('session-only incidents are muted only for uniquely quiet-owned sessions; shared sessions and device incidents stay audible', () => {
  const projects = [{ id: 'q', quietMode: on(), roles: { leadSessionId: 'quiet-role' }, intake: { lead: { sessionId: 'intake-q' } } }, { id: 'other', quietMode: { ...on(), enabled: false }, roles: { leadSessionId: 'shared' } }];
  const runs = [{ id: 'r', projectId: 'q', sessionId: 'quiet-run', workerId: 'shared' }], sessions = [{ id: 'quiet-created', createdFor: 'q' }];
  const muted = ['quiet-role', 'intake-q', 'quiet-run', 'quiet-created'].map(sessionId => ({ kind: 'appcontext', sessionId, notify: true }));
  const audible = [{ kind: 'appcontext', sessionId: 'shared', notify: true }, { kind: 'certificate', notify: true }, { kind: 'appcontext', sessionId: 'unknown', notify: true }, { kind: 'intakeplan', projectId: 'other', notify: true }];
  const cards = ['intakeplan', 'intakegoal', 'intakespec'].map(kind => ({ kind, projectId: 'q', notify: true }));
  applyQuietNotificationPolicy([...muted, ...audible, ...cards], { projects, runs, sessions });
  assert.ok(audible.every(x => x.notify));assert.ok([...muted, ...cards].every(x => !x.notify));
});
test('provider approval checks the current quiet mode on every request and never auto-accepts', async () => {
  let state = false, called = 0, declines = 0;
  const engine = { store: { get: table => table === 'runs' ? { projectId: 'p' } : { quietMode: state ? on() : { ...on(), enabled: false } } },
    approvals: { request: () => { called++; return { id: 'a', answer: Promise.resolve('accept') }; }, declineDelivery: () => declines++ },
    quietToolDecision: async () => ({ allow: false, step: 'denied', message: 'x' }), quietEnforceDecision() {}, now: () => 1 };      // 방해금지 running이면 정책 판정(여기서는 거절)으로 바로 답한다
  const q = quietApprovalQueue(engine, 'r');
  assert.equal(await q.request({}).answer, 'accept');assert.equal(called, 1);
  state = true;assert.equal(await q.request({}).answer, 'decline');assert.equal(called, 1);q.declineDelivery('d', 'finished');assert.equal(declines, 1);
  state = false;assert.equal(await q.request({}).answer, 'accept');assert.equal(called, 2);
});
async function world(t) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-notify-')));
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  return { folder, store, engine };
}
test('the server keeps decision items in the list while quiet is on, but the notify count and badge go to zero; OFF brings them back', async t => {
  const w = await world(t), p = w.engine.startIntakeSetup({ requirement: 'fixture' });
  await quietReady(w.engine, w.store, p.id, { folder: w.folder });
  const project = w.store.get('projects', p.id);project.intake.status = 'review';w.store.put('projects', project);
  const before = w.engine.decisions();
  assert.ok(before.items.some(i => i.projectId === p.id && i.notify), 'a notifying item exists before quiet');
  w.engine.setProjectQuietMode(p.id, true);
  const during = w.engine.decisions();
  assert.equal(during.items.filter(i => i.projectId === p.id).length, before.items.filter(i => i.projectId === p.id).length, 'the items stay visible');
  assert.ok(during.items.filter(i => i.projectId === p.id).every(i => !i.notify));
  assert.equal(during.counts.notify, 0);
  assert.equal(w.store.get('projects', p.id).intake.requirement, 'fixture', 'stored input survives');
  w.engine.setProjectQuietMode(p.id, false);
  assert.ok(w.engine.decisions().items.some(i => i.projectId === p.id && i.notify));
});
test('grouped approvals are muted in quiet, and requests declined on ON do not reappear after OFF', async t => {
  const w = await world(t), p = w.engine.startIntakeSetup({ requirement: 'fixture' });
  await quietReady(w.engine, w.store, p.id, { folder: w.folder });
  w.store.put('runs', { id: 'r', projectId: p.id, status: 'paused', goal: 'goal', criteria: [] });
  const a = w.engine.approvals.request({ runId: 'r', deliveryId: 'd', sessionId: 's', method: 'agent/tool', params: { tool: 'Bash', command: 'a' } });
  const b = w.engine.approvals.request({ runId: 'r', deliveryId: 'd', sessionId: 's', method: 'agent/tool', params: { tool: 'Bash', command: 'b' } });
  w.engine.setProjectQuietMode(p.id, true);
  assert.deepEqual([await a.answer, await b.answer], ['decline', 'decline']);assert.equal(w.engine.approvals.list().length, 0);
  w.engine.setProjectQuietMode(p.id, false);assert.equal(w.engine.approvals.list().length, 0);
});
test('a blocked decision keeps its options and is only silenced in quiet', () => {
  const normal = { id: 'blocked:r', runId: 'r', kind: 'blocked', notify: true, options: [] };
  const scope = { id: 'blocked:r:i2', runId: 'r', kind: 'blocked', notify: true, question: { summary: '범위' }, options: [{ id: 'fix', suggestionOptions: [{ label: 'A', impact: 'a' }, { label: 'B', impact: 'b' }] }] };
  applyQuietNotificationPolicy([normal, scope], { projects: [quiet], runs: [{ id: 'r', projectId: 'p' }] });
  assert.equal(normal.notify, false);assert.equal(scope.notify, false);assert.equal(scope.options[0].suggestionOptions.length, 2);
});
test('quiet does not rewrite goal status or hide waiting goals from the counts: only push and badge are silenced (the item notify flag)', async () => {
  const { goalStatus } = await import('../public/views/render-status.js');const { isDecisionWait } = await import('../public/views/render-home.js');
  const run = { id: 'r', projectId: 'q', goal: 'goal', status: 'awaiting_user', quietActive: true, reason: '결과를 확인하세요', criteria: [] };
  assert.equal(goalStatus(run).label, '내 결정 필요');assert.equal(isDecisionWait(run), true, 'the goal is still counted as waiting for a decision');
  run.quietActive = false;assert.equal(isDecisionWait(run), true);
});
