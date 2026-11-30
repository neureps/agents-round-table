import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { id, hash } from '../src/core/util.js';

// F2·F3(리뷰 2026-10-19): 새 목표 버전이 옛 결과를 승인하지 못하고, 리뷰 뒤에도 기계 검증이 다시 돈다.
// repro-goal-evidence.mjs의 두 장면(revised_manual, review_stale)을 기대값을 뒤집어 옮겼다. 모든 파일은 임시 폴더에 둔다.
async function fixture(t, deliver) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-goal-evidence-'))), store = new Store(), adapters = new CliAdapters(), calls = [];
  adapters.deliver = async (session, delivery, options) => {
    calls.push({ kind: delivery.kind, session: session.id, delivery: delivery.id });
    return deliver(session, delivery, options, cwd);
  };
  const engine = new Engine(store, { adapters });
  t.after(async () => {
    await engine.shutdown();
    store.close();
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, store, engine, calls, async cycle() {
    await engine.tick();
    await Promise.all([...engine.running.values()].map(job => job.promise));
  } };
}
const succeed = result => async session => ({ status: 'succeeded', nativeId: session.nativeId || id(), result });

async function revisedRun(t) {
  const f = await fixture(t, succeed('version one result'));
  const actor = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write' });
  const run = await f.engine.createRun({ sessionId: actor.id, goal: 'version 1', decisionFlow: false,
    criteria: [{ id: 'old', label: 'v1 manual sign-off', type: 'manual' }] });
  f.engine.change(run.id, 'resume');
  await f.cycle();
  f.engine.change(run.id, 'pause');
  const before = f.engine.run(run.id);
  await f.engine.revise(run.id, { goal: 'version 2: different work', criteria: [{ id: 'new', label: 'v2 outcome confirmed', type: 'manual' }] });
  return { f, actor, run, before };
}

test('F2: after a revision the old version\'s result cannot approve the new version (409, nothing recorded, still paused)', async t => {
  const { f, run, before } = await revisedRun(t);
  const oldDelivery = f.store.get('deliveries', before.lastDeliveryId);
  assert.equal(oldDelivery.version, 1);
  const revised = f.engine.run(run.id);
  assert.equal(revised.version, 2);
  assert.equal(revised.lastDeliveryId, null, 'the revision forgets the old result');
  assert.equal(revised.reviewedIteration, 0);
  assert.throws(() => f.engine.manual(run.id, 'new', true, 'approve', f.engine.run(run.id).lastDeliveryId),
    error => error.status === 409 && /이 버전의 실행 결과가 없습니다/.test(error.message));
  const after = f.engine.run(run.id);
  assert.equal(after.status, 'paused');
  assert.equal(after.criteria[0].evidence.length, 0, 'no evidence was recorded');
  const confirms = f.engine.decisions().items.filter(item => item.runId === run.id && item.kind === 'confirm');
  assert.equal(confirms.length, 0, 'the decision box offers no confirm card either');
  assert.equal(f.calls.length, 1, 'no new actor call was made by the attempt');
});

test('F2: the cumulative budget survives the revision and the new version is approvable only after its own result is collected', async t => {
  const { f, run, before } = await revisedRun(t);
  const revised = f.engine.run(run.id);
  assert.deepEqual([revised.iteration, revised.messages, revised.limits.iterations],
    [before.iteration, before.messages, before.limits.iterations], 'iterations and messages carry over');
  f.engine.change(run.id, 'resume');
  await f.cycle();
  const second = f.engine.run(run.id), result = f.store.get('deliveries', second.lastDeliveryId);
  assert.equal(result.version, 2, 'the new result belongs to version 2');
  assert.ok(second.iteration > before.iteration, 'the count kept growing');
  const done = f.engine.manual(run.id, 'new', true, 'approve',f.engine.run(run.id).lastDeliveryId);
  assert.equal(done.status, 'completed');
  assert.equal(done.criteria[0].evidence.at(-1).deliveryId, result.id, 'the evidence points at the version-2 result');
  assert.equal(done.criteria[0].evidence.at(-1).version, 2);
});

test('F2: a result that is not from this run, not collected successfully, or not of this version never approves', async t => {
  const { f, run } = await revisedRun(t);
  f.engine.change(run.id, 'resume');
  await f.cycle();
  f.engine.change(run.id, 'pause');
  const current = f.engine.run(run.id), good = f.store.get('deliveries', current.lastDeliveryId);
  const second = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write' });
  const other = await f.engine.createRun({ sessionId: second.id, goal: 'other', criteria: [{ id: 'm', label: 'm', type: 'manual' }], decisionFlow: false });
  const swap = patch => {
    f.store.put('deliveries', { ...good, ...patch });
  };
  const cases = [['another run\'s result', { runId: other.id }], ['a failed delivery', { status: 'failed' }], ['an older version', { version: 1 }]];
  for (const [label, patch] of cases) {
    swap(patch);
    assert.throws(() => f.engine.manual(run.id, 'new', true, 'approve',f.engine.run(run.id).lastDeliveryId), error => error.status === 409, label);
    swap({ runId: good.runId, status: good.status, version: good.version });
  }
  assert.equal(f.engine.run(run.id).criteria[0].evidence.length, 0);
  assert.equal(f.engine.manual(run.id, 'new', true, 'approve',f.engine.run(run.id).lastDeliveryId).status, 'completed', 'the intact result is accepted');
});

test('F2: the HTTP route answers 409 for the old version\'s result and the detail button is off without a result', async t => {
  const { f, run } = await revisedRun(t);
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.cwd, onDiagnostic: () => {} });
  t.after(() => web.close());
  const reply = await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ criterionId: 'new', passed: true });
    const req = http.request(`${web.origin}/api/runs/${run.id}/manual`, { method: 'POST',
      headers: { Authorization: `Bearer ${web.adminToken}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString() }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(reply.status, 409);
  assert.match(reply.text, /이 버전의 실행 결과가 없습니다/);
  const view = await readFile(new URL('../public/views/run.js', import.meta.url), 'utf8');
  assert.match(view, /!r\.lastDeliveryId\?"disabled"/, 'the detail screen disables the confirm button while the run has no result of its version');
});

// ---- F3 ------------------------------------------------------------------------------------------------------------------------
function reviewFixture(t, reviewerWrites) {
  return fixture(t, async (session, delivery, options, cwd) => {
    if (delivery.kind === 'review' && reviewerWrites) await writeFile(path.join(cwd, 'proof.txt'), 'BROKEN');
    if (delivery.kind !== 'review') await writeFile(path.join(cwd, 'proof.txt'), 'GREEN');
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({
      criteria: delivery.kind === 'review' ? [{ id: 'review', passed: true, reason: 'review passes' }] : [] }) };
  });
}
async function reviewedRun(f, criteria, mode = 'read-only') {
  const actor = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write' });
  const reviewer = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode, role: 'reviewer' });
  const run = await f.engine.createRun({ sessionId: actor.id, reviewerId: reviewer.id, criteria, decisionFlow: false,
    goal: 'make and independently review a GREEN artifact' });
  f.engine.change(run.id, 'resume');
  await f.cycle();
  await f.cycle();
  return f.engine.run(run.id);
}
const fileAndReviewer = [{ id: 'file', label: 'GREEN file', type: 'file', path: 'proof.txt', contains: 'GREEN' },
  { id: 'review', label: 'independent review', type: 'reviewer' }];

test('F3: a file that changes while a read-only review runs is caught: not completed, the file criterion fails, the latest hash is recorded', async t => {
  const f = await reviewFixture(t, true);
  const current = await reviewedRun(f, fileAndReviewer);
  const bytes = await readFile(path.join(f.cwd, 'proof.txt'));
  assert.equal(bytes.toString(), 'BROKEN');
  assert.notEqual(current.status, 'completed', 'a stale pass must not complete the goal');
  const file = current.criteria.find(c => c.id === 'file');
  assert.equal(file.status, 'failed');
  assert.ok(file.evidence.length >= 2, 'one check after the actor and one after the review');
  assert.equal(file.evidence.at(-1).hash, hash(bytes), 'the recorded hash is the actual file now');
  assert.equal(f.calls.filter(call => call.kind === 'review').length >= 1, true);
});

test('F3: an unchanged artifact is re-verified after the review too (second evidence with the same hash) and the goal completes', async t => {
  const f = await reviewFixture(t, false);
  const current = await reviewedRun(f, fileAndReviewer);
  const file = current.criteria.find(c => c.id === 'file'), bytes = await readFile(path.join(f.cwd, 'proof.txt'));
  assert.equal(current.status, 'completed');
  assert.equal(file.evidence.length, 2, 'verified after the actor and again after the review');
  assert.deepEqual(file.evidence.map(e => e.hash), [hash(bytes), hash(bytes)]);
  assert.equal(f.calls.length, 2, 'no extra model call was made to re-verify');
});

test('F3: a command criterion that starts failing during the review is caught', async t => {
  const f = await fixture(t, async (session, delivery, options, cwd) => {
    await writeFile(path.join(cwd, 'proof.txt'), delivery.kind === 'review' ? 'BROKEN' : 'GREEN');
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({
      criteria: delivery.kind === 'review' ? [{ id: 'review', passed: true, reason: 'review passes' }] : [] }) };
  });
  const script = "process.exit(require('fs').readFileSync('proof.txt','utf8')==='GREEN'?0:1)";
  const current = await reviewedRun(f, [{ id: 'check', label: 'proof is green', type: 'command', command: process.execPath, args: ['-e', script] },
    { id: 'review', label: 'independent review', type: 'reviewer' }]);
  assert.notEqual(current.status, 'completed');
  assert.equal(current.criteria.find(c => c.id === 'check').status, 'failed');
});

// 실제 경로: 실행 결과가 저장되고 리뷰가 대기하는 동안 일시정지해 사용자 확인을 남기고, 재개하면 리뷰가 돈다.
// 리뷰가 파일을 어떻게 하느냐에 따라 앞서 남긴 사용자 확인이 새 산출물에 대한 것인지가 갈린다.
async function signedBeforeReview(t, reviewerAction, { actorWrites = true, reviewPolicy = 'completion' } = {}) {
  const f = await fixture(t, async (session, delivery, options, cwd) => {
    if (delivery.kind === 'review') {
      if (reviewerAction === 'modify') await writeFile(path.join(cwd, 'proof.txt'), 'BROKEN');
      if (reviewerAction === 'delete') await rm(path.join(cwd, 'proof.txt'));
      if (reviewerAction === 'create') await writeFile(path.join(cwd, 'proof.txt'), 'GREEN');
    } else if (actorWrites) await writeFile(path.join(cwd, 'proof.txt'), 'GREEN');
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({
      criteria: delivery.kind === 'review' ? [{ id: 'review', passed: true, reason: 'review passes' }] : [] }) };
  });
  const actor = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'workspace-write' });
  const reviewer = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, mode: 'read-only', role: 'reviewer' });
  const run = await f.engine.createRun({ sessionId: actor.id, reviewerId: reviewer.id, goal: 'artifact', decisionFlow: false, reviewPolicy,
    criteria: [...fileAndReviewer, { id: 'ok', label: 'person confirms', type: 'manual' }] });
  f.engine.change(run.id, 'resume');
  await f.cycle();      // 작업 결과를 평가했고 리뷰가 대기한다
  const waiting = f.engine.run(run.id);
  assert.equal(waiting.reviewPending, true, 'the review is waiting');
  assert.equal(f.calls.filter(call => call.kind === 'review').length, 0, 'and has not been sent yet');
  f.engine.change(run.id, 'pause');
  f.engine.manual(run.id, 'ok', true, 'signed before the review',f.engine.run(run.id).lastDeliveryId);      // 일시정지 중에는 실제로 확인할 수 있다
  assert.equal(f.engine.run(run.id).criteria.find(c => c.id === 'ok').status, 'passed');
  f.engine.change(run.id, 'resume');
  await f.cycle();      // 리뷰를 보내고 그 결과를 평가한다(다음 작업은 아직 보내지 않았다)
  return { f, run: f.engine.run(run.id) };
}

test('F3: the reviewer changes the file after a human signed off: the sign-off is pending again and the goal does not complete', async t => {
  const { run } = await signedBeforeReview(t, 'modify');
  assert.equal(run.criteria.find(c => c.id === 'ok').status, 'pending');
  assert.equal(run.criteria.find(c => c.id === 'file').status, 'failed', 'the check after the review saw the change');
  assert.notEqual(run.status, 'completed');
});

test('F3: the reviewer deletes the file after a human signed off: the sign-off is pending again and more work is requested', async t => {
  const { f, run } = await signedBeforeReview(t, 'delete');
  assert.equal(run.criteria.find(c => c.id === 'ok').status, 'pending');
  assert.equal(run.criteria.find(c => c.id === 'file').status, 'failed', 'the check after the review saw the change');
  assert.notEqual(run.status, 'completed');
  assert.ok(f.calls.filter(call => call.kind !== 'review').length >= 1);
});

test('F3: a file that did not exist before and appears during the review also counts as a change for the earlier sign-off', async t => {
  const { run } = await signedBeforeReview(t, 'create', { actorWrites: false, reviewPolicy: 'checkpoint' });
  assert.equal(run.criteria.find(c => c.id === 'ok').status, 'pending');
  assert.equal(run.criteria.find(c => c.id === 'file').status, 'passed', 'the check after the review saw the new file');
});

test('F3: an untouched artifact keeps the sign-off made before the review and the goal completes', async t => {
  const { run } = await signedBeforeReview(t, 'none');
  assert.equal(run.criteria.find(c => c.id === 'ok').status, 'passed');
  assert.equal(run.status, 'completed');
});

test('F3: evaluating a finished review again while the goal is still evaluating adds no evidence and calls no model', async t => {
  const f = await reviewFixture(t, false);
  const current = await reviewedRun(f, fileAndReviewer);
  const review = f.store.all('deliveries').find(d => d.runId === current.id && d.kind === 'review');
  const counts = () => JSON.stringify(f.engine.run(current.id).criteria.map(c => c.evidence.length)), before = counts(), calls = f.calls.length;
  for (let round = 0; round < 2; round++) {
    const again = f.engine.run(current.id);
    Object.assign(again, { status: 'evaluating', reason: 'recovery', pendingEvaluation: review.id });
    f.store.put('runs', again);
    await f.engine.evaluate(review.id);
  }
  assert.equal(counts(), before, 'the same verdicts and hashes are not recorded twice');
  assert.equal(f.calls.length, calls, 'no model was called');
});
