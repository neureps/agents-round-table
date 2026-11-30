import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { supersededBy, continuationDigest } from '../src/goals/continuation.js';
import { id } from '../src/core/util.js';

// 건너뛴 목표의 일을 뒤의 목표가 같은 결과 파일로 끝냈으면 미완 확인을 사용자에게 묻지 않고 「대체됨」으로 닫는다.
const cmd = (file, passed = true, version = 1) => ({ id: id(), type: 'command', status: passed ? 'passed' : 'pending', command: 'node', args: ['--check', file], label: 'x', evidence: passed ? [{ id: id(), passed: true, version, source: 'actor' }] : [] });
const mk = (status, createdAt, file, extra = {}) => ({ id: id(), projectId: 'p', status, version: 1, createdAt, goal: `g${createdAt}`, criteria: [cmd(file, status === 'completed')], ...extra });
test('supersededBy: a skipped or cancelled goal is replaced only by a later completed, verified goal with the same output file; the evidence names it', () => {
  const a = mk('skipped', 1, '/w/out/a.md'), done = mk('completed', 2, '/w/out/a.md'), other = mk('completed', 3, '/w/out/b.md'), early = mk('completed', 0, '/w/out/a.md');
  const hit = supersededBy(a, [a, done, other, early]);
  assert.equal(hit.runId, done.id);assert.deepEqual(hit.files, ['/w/out/a.md']);assert.equal(hit.rule, 'same-output-file');
  assert.equal(supersededBy(a, [a, other, early]), null, 'a different file or an earlier goal is no evidence');
  assert.equal(supersededBy(mk('completed', 1, '/w/out/a.md'), [done]), null, 'only ended-without-completion goals are replaced');
  const unverified = mk('completed', 2, '/w/out/a.md');unverified.criteria[0].evidence = [];
  assert.equal(supersededBy(a, [a, unverified]), null, 'the later goal must really be verified');
  assert.equal(supersededBy(mk('skipped', 1, 'relative.md'), [done]), null, 'no output file, no claim');
});
function ledgerWorld(t) {
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'L' });
  const p = store.get('projects', project.id);
  p.intake = { status: 'confirmed', planApprovalRequired: true, revision: 1, requirement: 'r', spec: {}, sources: {}, questions: [], firstGoals: [{ title: 'T1', description: '' }, { title: 'T2', description: '' }], goalChoices: [{ id: 'c1', index: 0, status: 'created' }, { id: 'c2', index: 1, status: 'created' }] };
  store.put('projects', p);
  return { store, engine, id: project.id };
}
test('the ledger marks a skipped item superseded (no person decision) when a later goal verified the same file; the bulk option clears the rest with one recorded reason each', t => {
  const w = ledgerWorld(t);
  const old1 = { ...mk('skipped', 1, '/w/out/a.md'), projectId: w.id }, later = { ...mk('completed', 5, '/w/out/a.md'), projectId: w.id }, old2 = { ...mk('skipped', 2, '/w/out/z.md'), projectId: w.id }, old3 = { ...mk('cancelled', 3, '/w/out/y.md'), projectId: w.id };
  for (const r of [old1, later, old2, old3]) w.store.put('runs', r);
  const p = w.store.get('projects', w.id);p.intake.goalChoices[0].runId = old1.id;p.intake.goalChoices[1].runId = old2.id;w.store.put('projects', p);
  let fresh = w.engine.syncContinuation(w.id, { force: true });
  const [i1, i2] = fresh.continuation.items;
  assert.equal(i1.status, 'superseded');assert.equal(i1.supersededBy.runId, later.id);assert.match(i1.reason, /같은 결과 파일/);
  assert.equal(i2.status, 'unresolved');
  const items = w.engine.continuationItems(fresh);
  const mineIds = new Set(['c1', 'c2', 'c3']), ask = list => list.filter(x => mineIds.has(x.ledgerItemId));
  assert.deepEqual(ask(items).map(x => x.ledgerItemId), [i2.id], 'only the item without a replacement is asked');
  
  // 둘 이상 열려 있으면 일괄 정리를 준다.
  const q = w.store.get('projects', w.id);q.intake.goalChoices.push({ id: 'c3', index: 2, status: 'created', runId: old3.id });q.intake.firstGoals.push({ title: 'T3', description: '' });w.store.put('projects', q);
  fresh = w.engine.syncContinuation(w.id, { force: true });
  const open = ask(w.engine.continuationItems(fresh));assert.equal(open.length, 2);assert.ok(open[0].options.some(o => o.id === 'excludeall'));
  w.engine.decideContinuationItem(open[0], 'excludeall', { ledgerDigest: continuationDigest(fresh.continuation) }, '지난 범위 정리');
  const after = w.store.get('projects', w.id).continuation.items;
  assert.deepEqual(after.filter(i => mineIds.has(i.id)).map(i => i.status), ['superseded', 'excluded', 'excluded']);
  assert.ok(after.filter(i => i.status === 'excluded').every(i => i.exclusion.reason === '지난 범위 정리' && i.exclusion.bulk), 'each item carries the reason');
  assert.equal(ask(w.engine.continuationItems(w.store.get('projects', w.id))).length, 0);
});
test('a goal made outside the plan (not a plan candidate) that completed with all evidence is closed as completed-outside-plan, not asked again', t => {
  const w = ledgerWorld(t);
  const done = { ...mk('completed', 5, '/w/out/c.md'), projectId: w.id };
  w.store.put('runs', done);
  const fresh = w.engine.syncContinuation(w.id, { force: true });
  const row = fresh.continuation.items.find(i => i.runId === done.id);
  assert.equal(row.status, 'superseded');assert.equal(row.supersededBy.rule, 'completed-outside-plan');
  assert.equal(w.engine.continuationItems(fresh).some(i => i.ledgerItemId === row.id), false);
});
test('a plan candidate whose run text carries the app-appended access context still matches its candidate (completed ones are verified, not asked again)', async t => {
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'M' });
  const p = store.get('projects', project.id);
  p.intake = { status: 'confirmed', planApprovalRequired: true, revision: 1, requirement: 'r', spec: {}, sources: {}, questions: [], firstGoals: [{ title: '후보 하나', description: '설명 본문' }], goalChoices: [{ id: 'c1', index: 0, status: 'created' }] };
  store.put('projects', p);
  const run = { id: id(), projectId: project.id, status: 'completed', version: 1, createdAt: 5, goal: '후보 하나', criteria: [{ id: 'c', type: 'command', status: 'passed', evidence: [{ id: 'e', passed: true, version: 1, source: 'actor' }] }],
    description: '후보 하나\n설명 본문\n\n[앱이 붙인 맥락 — 이 목표에 허용된 접근과 사용자 지시]\n읽기 폴더: /x' };
  const fresh0 = store.get('projects', project.id);fresh0.intake.goalChoices[0].runId = run.id;store.put('projects', fresh0);
  run.planBasis = { candidateId: 'c1', contractDigest: engine.completionContractDigest(store.get('projects', project.id)), contextDigest: 'x' };
  run.planBasis.candidateDigest = engine.planCandidateDigest(store.get('projects', project.id), store.get('projects', project.id).intake.goalChoices[0]);
  store.put('runs', run);
  const row = engine.syncContinuation(project.id, { force: true }).continuation.items.find(i => i.id === 'c1');
  assert.equal(row.status, 'verified', `${row.status} ${row.reason}`);
});

test('a goal stopped by a quiet-mode hard stop says why on the card title and how to continue', async () => {
  const { continuation } = await import('../src/goals/continuation.js');
  const project = { id: 'p', quietMode: { enabled: true }, continuation: { items: [{ id: 'i1', runId: 'r1', status: 'unresolved', title: '커밋하고 올리기', reason: '방해금지 중 반드시 멈출 일: 원격 저장소에 올리기(push)를 포함합니다' }] } };
  const engine = { ...continuation, store: { get: () => ({ title: '커밋하고 올리기' }), peek: () => ({ status: 'stopped_hard' }) } };
  const [card] = engine.continuationItems(project);
  assert.match(card.summary, /^사용자 확인이 필요해 멈춤: 원격 저장소에 올리기\(push\)/);
  assert.match(card.detail.split('\n')[0], /^멈춘 이유: .*push/);
  assert.match(card.detail.split('\n')[1], /방해금지를 끈 뒤 「방해금지 기록」.*「이어서 진행」/);
  engine.store.peek = () => ({ status: 'skipped' });
  assert.match(engine.continuationItems(project)[0].summary, /^시작했지만 끝나지 않은 일이 있습니다/);
});
