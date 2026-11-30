import test from 'node:test';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';

async function world(t, { preset = 'review' } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-plan-expert-'))), folder = path.join(root, 'work');
  await mkdir(folder);
  const adapters = new CliAdapters();
  adapters.codexModels = fakeCodexModels();
  adapters.diagnose = async ({ provider }) => ({
    provider,
    canTest: true,
    checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready' }))
  });
  adapters.deliver = async session => ({
    status: 'succeeded',
    nativeId: session.nativeId || id(),
    result: JSON.stringify({ fields: {}, questions: [], keyword: 'expert', complete: false })
  });
  const store = new Store(), engine = new Engine(store, { adapters, now: () => Date.UTC(2026, 9, 21, 3) });
  engine.dataDir = path.join(root, 'data');
  t.after(async () => {
    await engine.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const project = engine.startIntakeSetup({ requirement: '단위 검증과 위임 설정을 테스트합니다.' });
  await engine.finishIntakeSetup(project.id, { lead: { provider: 'claude', model: 'opus' }, roles: { workMode: preset }, folder });
  while (engine.intakeJobs?.get(project.id)) await engine.intakeJobs.get(project.id);

  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, {
    status: 'confirmed',
    revision: 1,
    planApprovalRequired: true,
    spec: { outcome: '전문가 설정 검증', workMode: preset === 'solo' ? '혼자' : '실행 + 리뷰' },
    sources: {},
    attachments: [],
    codebaseProfile: { summary: '테스트 코드베이스 요약', verifyCommands: ['npm test'] },
    firstGoals: [
      { title: '첫 번째 단위 작업', description: '첫 번째 작업 설명' },
      { title: '두 번째 단위 작업', description: '두 번째 작업 설명' }
    ],
    goalChoices: [
      { id: id(), index: 0, status: 'proposed' },
      { id: id(), index: 1, status: 'proposed' }
    ]
  });
  store.put('projects', saved);

  const current = () => store.get('projects', project.id);
  const item = () => engine.decisions().items.find(i => i.projectId === project.id && i.kind === 'intakeplan');
  const approve = async (extra = {}) => {
    const shown = item();
    return engine.answerDecision({ id: shown.id, option: 'approve', planDigest: shown.planDigest, ...extra });
  };
  return { root, folder, store, engine, project, current, item, approve };
}

test('1. setPlanCandidate updates title, description, verifyCommand, files, minutes, delegateDecision, skip and prevents old digest reuse', async t => {
  const w = await world(t);
  const initial = w.item();
  assert.ok(initial.planDigest);
  assert.equal(initial.plan.codebaseProfile?.summary, '테스트 코드베이스 요약');
  assert.equal(initial.plan.hasAttachments, false);

  // Disallowed verify commands must throw
  for (const badCmd of ['bash test.sh', 'npm test && rm -rf /', 'node test.js']) {
    assert.throws(
      () => w.engine.setPlanCandidate(w.project.id, 0, { planDigest: initial.planDigest, verifyCommand: badCmd }),
      /허용된 테스트·검증 명령 형식이 아닙니다/
    );
  }

  // Valid modifications
  const res = w.engine.setPlanCandidate(w.project.id, 0, {
    planDigest: initial.planDigest,
    title: '변경된 첫 번째 작업',
    description: '구체적인 변경 설명',
    verifyCommand: 'npm test',
    files: ['src/core.js'],
    minutes: 30,
    delegateDecision: true
  });

  const updatedItem = w.item();
  assert.notEqual(updatedItem.planDigest, initial.planDigest);
  const cand0 = updatedItem.plan.candidates[0];
  assert.equal(cand0.title, '변경된 첫 번째 작업');
  assert.equal(cand0.description, '구체적인 변경 설명');
  assert.equal(cand0.verifyCommand, 'npm test');
  assert.deepEqual(cand0.files, ['src/core.js']);
  assert.equal(cand0.minutes, 30);
  assert.equal(cand0.delegateDecision, true);
  assert.equal(cand0.editRevision, 1);

  // Trying to approve with initial planDigest fails
  await assert.rejects(
    w.engine.answerDecision({ id: initial.id, option: 'approve', planDigest: initial.planDigest }),
    /바뀌었거나/
  );

  // Reverting to old values increments editRevision and creates a new digest, so initial digest is still invalid
  w.engine.setPlanCandidate(w.project.id, 0, {
    planDigest: updatedItem.planDigest,
    title: '첫 번째 단위 작업',
    description: '첫 번째 작업 설명',
    verifyCommand: null,
    files: [],
    minutes: null,
    delegateDecision: null
  });
  const revertedItem = w.item();
  assert.notEqual(revertedItem.planDigest, initial.planDigest);
  assert.equal(revertedItem.plan.candidates[0].editRevision, 2);

  // Skip candidate 1
  const skipRes = w.engine.setPlanCandidate(w.project.id, 1, {
    planDigest: revertedItem.planDigest,
    skip: true
  });
  assert.equal(skipRes.skipped, true);
  const afterSkip = w.item();
  assert.equal(afterSkip.plan.candidates.length, 1);
  assert.equal(afterSkip.plan.candidates[0].index, 0);
});

test('2. approveIntakePlan supports mixed candidateDecisions and decideIntakeGoal sets delegateDecisions, criteria and limits', async t => {
  const w = await world(t);
  let item = w.item();

  // Set candidate 0: verifyCommand 'npm test', minutes 30
  w.engine.setPlanCandidate(w.project.id, 0, {
    planDigest: item.planDigest,
    verifyCommand: 'npm test',
    minutes: 30
  });
  item = w.item();

  // Set candidate 1: verifyCommand 'pytest', minutes 60
  w.engine.setPlanCandidate(w.project.id, 1, {
    planDigest: item.planDigest,
    verifyCommand: 'pytest',
    minutes: 60
  });
  item = w.item();

  // Mixed approval: candidate 0 has delegateDecisions: true, candidate 1 has delegateDecisions: false
  await w.engine.answerDecision({
    id: item.id,
    option: 'approve',
    planDigest: item.planDigest,
    candidateDecisions: { 0: true, 1: false }
  });

  // Decide goal 0
  const result0 = await w.engine.decideIntakeGoal(w.project.id, 0, 'create');
  const run0 = w.store.get('runs', result0.run.id);
  assert.equal(run0.delegateDecisions, true);
  assert.equal(run0.limits.durationMs, 30 * 60000);
  const cmdCrit0 = run0.criteria.find(c => c.type === 'command');
  assert.ok(cmdCrit0, 'run 0 must have command criterion');
  assert.equal([cmdCrit0.command, ...cmdCrit0.args].join(' '), 'npm test');

  // Finish run 0 so slot is freed
  run0.status = 'completed';
  w.store.put('runs', run0);

  // Decide goal 1
  const result1 = await w.engine.decideIntakeGoal(w.project.id, 1, 'create');
  const run1 = w.store.get('runs', result1.run.id);
  assert.equal(run1.delegateDecisions, false);
  assert.equal(run1.limits.durationMs, 60 * 60000);
  const cmdCrit1 = run1.criteria.find(c => c.type === 'command');
  assert.ok(cmdCrit1, 'run 1 must have command criterion');
  assert.equal([cmdCrit1.command, ...cmdCrit1.args].join(' '), 'pytest');
  assert.ok(run1.criteria.some(c => c.type === 'manual'), 'run 1 must have manual decision criterion');
});

test('3. quickGoal defaults run.nudge to enabled (idle, 15m, 3 sends) and supports configureNudge and explicit disable', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-nudge-')));
  const folder = path.join(root, 'work');
  const folder2 = path.join(root, 'work2');
  await mkdir(folder);
  await mkdir(folder2);
  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({
    provider,
    canTest: true,
    checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready' }))
  });
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = path.join(root, 'data');
  t.after(async () => {
    await engine.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  // Default quickGoal: nudge enabled
  const resDefault = await engine.quickGoal({
    requestId: id(),
    text: '기본 넛지 목표',
    folder,
    provider: 'claude'
  });
  const runDefault = store.get('runs', resDefault.run.id);
  assert.ok(runDefault.nudge);
  assert.equal(runDefault.nudge.enabled, true);
  assert.equal(runDefault.nudge.mode, 'idle');
  assert.equal(runDefault.nudge.intervalMs, 15 * 60000);
  assert.equal(runDefault.nudge.maxSends, 3);

  // configureNudge to modify settings
  engine.configureNudge(runDefault.id, { mode: 'periodic', intervalMinutes: 20, maxSends: 5 });
  const runUpdated = store.get('runs', runDefault.id);
  assert.equal(runUpdated.nudge.mode, 'periodic');
  assert.equal(runUpdated.nudge.intervalMs, 20 * 60000);
  assert.equal(runUpdated.nudge.maxSends, 5);

  // configureNudge to disable
  engine.configureNudge(runDefault.id, { enabled: false });
  const runDisabled = store.get('runs', runDefault.id);
  assert.equal(runDisabled.nudge.enabled, false);

  // Mark runDefault as completed so another run can start in its project
  runDefault.status = 'completed';
  store.put('runs', runDefault);

  // quickGoal with explicit nudge: { enabled: false } in folder2
  const resDisabled = await engine.quickGoal({
    requestId: id(),
    text: '비활성화된 넛지 목표',
    folder: folder2,
    provider: 'claude',
    nudge: { enabled: false }
  });
  const runExplicitDisabled = store.get('runs', resDisabled.run.id);
  assert.equal(runExplicitDisabled.nudge.enabled, false);

  // Low-level engine.createRun without nudge still defaults to enabled === false
  const directRun = await engine.createRun({
    goal: '직접 생성 목표',
    description: '직접 생성 세부 설명',
    workMode: 'general',
    sessionId: runDefault.sessionId
  });
  assert.equal(directRun.nudge.enabled, false, 'Direct engine.createRun must keep enabled: false default');
});
