import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { resolveProjectRoles } from '../src/goals/project-roles.js';
import { agentConflict, usageOf } from '../src/goals/decisions.js';
import { roleStateDefaults, rolesRequest } from '../public/views/render-setup-roles.js';
import { modelCatalog } from '../src/agents/models.js';
import { roleLineOf } from '../public/views/render-role-line.js';
import { renderPreparation } from '../public/views/render-preparation.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';

async function world(t, { revise = false, existing = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-pair-')), store = new Store(), adapters = new CliAdapters(), calls = [];
  adapters.codexModels = fakeCodexModels();
  const work = path.join(root, 'work'), data = path.join(root, 'data');
  await Promise.all([mkdir(work), mkdir(data)]);
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true,
    checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready', detail: 'fixture' })) });
  let revised = false;
  adapters.deliver = async (session, delivery) => {
    calls.push({ sessionId: session.id, kind: delivery.kind, runId: delivery.runId, body: delivery.body });
    const run = store.get('runs', delivery.runId);
    if (delivery.kind === 'work') await writeFile(path.join(work, 'proof.txt'), `proof ${run.id} ${run.iteration}`);
    const action = revise && !revised ? 'revise' : 'approve';
    if (delivery.kind === 'decision' && action === 'revise') revised = true;
    const result = delivery.kind === 'work' ? { criteria: [{ id: 'task', passed: true, reason: '파일 결과 저장' }] }
      : delivery.kind === 'review' ? { criteria: [], feedback: '파일과 사양 검토 완료' }
      : delivery.kind === 'decision' ? { criteria: [{ id: 'user_confirm', passed: true, reason: '현재 근거와 리뷰 확인' }],
        decision: { action, summary: '근거 검토', reason: action === 'revise' ? '한 번 더 확인' : '근거 통과',
          options: [{ label: '확인', impact: '현재 범위' }], recommendation: '확인', nextAction: '검증 근거 확인' } }
      : { fields: {}, questions: [], complete: false };
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify(result) };
  };
  const engine = new Engine(store, { adapters, now: () => Date.UTC(2026, 9, 21, 3) });
  engine.dataDir = data;
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const project = engine.startIntakeSetup({ requirement: '문서 확인 후 다음 결과를 확인합니다. 실제 SSH·GPU 실행 금지.' });
  const chosen = existing ? await engine.createSession({ provider: 'claude', cwd: work, name: '선택한 기존 실행 등록', role: 'actor',
    mode: 'workspace-write', model: 'opus', effort: 'high' }) : null;
  const candidate = chosen && engine.intakeLeadOptions(project.id, chosen.cwd).candidates.find(c => c.id === chosen.id);
  const lead = candidate ? { kind: 'existing', confirm: true, sessionId: chosen.id, instance: candidate.instance, revision: candidate.revision,
    selectionKey: candidate.selectionKey, model: 'opus', effort: 'high' } : { kind: 'new', confirm: true, provider: 'claude', model: 'opus', effort: 'high' };
  await engine.finishIntakeSetup(project.id, { folder: work, mode: 'step', lead,
    roles: { workMode: 'pair', worker: { provider: 'codex', model: 'gpt-6-sol', effort: 'high' } } });
  while (engine.intakeJobs?.get(project.id)) await engine.intakeJobs.get(project.id);
  const p = store.get('projects', project.id);
  Object.assign(p.intake, { status: 'confirmed', revision: 1, questions: [], spec: { done: '파일과 근거 검토', constraints: '실제 SSH·GPU 금지',
    limits: '실험 14회 · 재시도 0회', workMode: '총괄 + 실행 (2명)' }, sources: {},
    firstGoals: [{ title: '첫 확인', description: '문서 확인' }, { title: '두 번째 확인', description: '후속 결과 확인' }],
    goalChoices: [0, 1].map(index => ({ id: id(), index, status: 'proposed' })) });
  store.put('projects', p);
  const create = engine.createRun.bind(engine);
  engine.createRun = async (input, options) => {
    const run = await create({ ...input, criteria: [...input.criteria,
      { id: 'file', type: 'file', path: 'proof.txt', contains: 'proof', label: '실제 파일 근거' }] }, options);
    // Fixture has no shared hardware. Bypass reservations, never execution/evidence transitions.
    run.reservationSkipped = true; store.put('runs', run); return run;
  };
  const current = () => store.get('projects', project.id);
  const approve = () => engine.approveIntakePlan(project.id, 'approve', { planDigest: engine.intakePlanSnapshot(current()).digest, delegateDecisions: true });
  const start = index => engine.decideIntakeGoal(project.id, index, 'create');
  const finish = async runId => {
    for (let n = 0; n < 30 && engine.run(runId).status !== 'completed'; n++) {
      await engine.tick(); await Promise.all([...engine.running.values()].map(j => j.promise));
    }
    assert.equal(engine.run(runId).status, 'completed', engine.run(runId).reason);
  };
  return { work, store, engine, current, approve, start, finish, calls, chosen };
}

test('pair uses exactly the intake coordinator and one actor, revises once, then completes a second approved goal with final evidence', async t => {
  const w = await world(t, { revise: true });
  const coordinator = w.current().roles.leadSessionId;
  assert.equal(w.store.all('sessions').length, 1);
  w.approve();
  const result = await w.start(0), first = w.engine.run(result.run.id);
  assert.equal(first.coordinatorId, coordinator);
  assert.equal(first.reviewerId, coordinator);
  assert.notEqual(first.sessionId, coordinator);
  assert.equal(first.workerId, null);
  assert.equal(w.store.all('sessions').length, 2);
  assert.deepEqual(w.engine.runSessionIds(first), [first.sessionId, coordinator]);
  await w.finish(first.id);
  const seq = w.calls.filter(c => c.runId === first.id);
  assert.deepEqual(seq.map(c => c.kind), ['work', 'review', 'decision', 'work', 'review', 'decision']);
  assert.ok(seq.every(c => c.sessionId === (c.kind === 'work' ? first.sessionId : coordinator)));
  const secondResult = await w.start(1);
  await w.finish(secondResult.run.id);
  const second=w.engine.run(secondResult.run.id);
  assert.notEqual(second.sessionId,first.sessionId);assert.notEqual(second.coordinatorId,first.coordinatorId);
  assert.ok(w.store.get('sessions',coordinator),'the intake coordinator remains registered');
  assert.equal(w.engine.finalizeContinuation(w.current().id, '파일과 리뷰 검증 완료').ok, true);
  assert.deepEqual(w.current().continuation.items.map(i => i.status), ['verified', 'verified']);
  assert.ok(w.engine.run(first.id).criteria.find(c => c.id === 'file').evidence.at(-1).hash);
  assert.ok(roleLineOf(first, [...w.store.all('sessions'),...w.engine.archivedSessions()]).some(r => r.label === '총괄 (검토·판단)'));
  const ids=()=>Object.fromEntries(['sessions','runs','deliveries'].map(table=>[table,w.store.all(table).map(row=>row.id).sort()]));
  const beforeImport=ids();
  const packet = w.engine.exportBacklog(w.current().id), uploadId = id();
  const imported = w.engine.startIntakeSetup({ requestId: id(), uploads: [{ id: uploadId, name: packet.name }] });
  await w.engine.addAttachment(imported.id, { uploadId, name: packet.name, text: packet.markdown });
  const fresh = w.store.get('projects', imported.id);
  assert.equal(fresh.intake.status, 'setup'); assert.equal(fresh.intake.planApproval, undefined);
  assert.equal(fresh.completion, undefined); assert.equal(fresh.continuation, undefined);
  assert.match((await w.engine.readAttachments(imported.id))[0].text, /실험 14회 · 재시도 0회/);
  assert.deepEqual(ids(),beforeImport,'import creates no sessions, goals or deliveries');
  assert.ok(w.store.get('sessions',coordinator),'import preserves the intake coordinator');
});

test('explicit intake registration is preserved while the second goal gets a fresh pair', async t => {
  const w = await world(t, { existing: true });
  assert.equal(w.current().roles.leadSessionId, w.chosen.id); assert.equal(w.store.all('sessions').length, 1);
  w.approve();
  for (const index of [0, 1]) {
    const result = await w.start(index); if(index===0) assert.equal(result.run.coordinatorId, w.chosen.id);else assert.notEqual(result.run.coordinatorId,w.chosen.id);
    await w.finish(result.run.id);
    assert.ok(w.calls.filter(c => c.runId === result.run.id && ['review', 'decision'].includes(c.kind)).every(c => c.sessionId === result.run.coordinatorId));
  }
  assert.ok(w.store.get('sessions',w.chosen.id)); assert.equal(w.engine.finalizeContinuation(w.current().id, '명시 선택 총괄 검증 완료').ok, true);
});

test('two months later each new role receives a bound handoff and fresh file verification',async t=>{
  const w=await world(t);w.approve();const first=await w.start(0);await w.finish(first.run.id);
  const advanced=Date.UTC(2026,11,21,3);w.engine.now=()=>advanced;
  const second=await w.start(1);await w.finish(second.run.id);
  assert.notEqual(second.run.sessionId,first.run.sessionId);assert.notEqual(second.run.coordinatorId,first.run.coordinatorId);
  const records=w.store.where('deliveries','runId',second.run.id),firstBySession=new Map();
  for(const d of records) if(!firstBySession.has(d.sessionId)) firstBySession.set(d.sessionId,d);
  for(const sessionId of [second.run.sessionId,second.run.coordinatorId]) {
    const d=firstBySession.get(sessionId);assert.equal(d.handoffManifest.status,'sentconfirmed');
    assert.equal(d.handoffManifest.runVersion,second.run.version);assert.equal(d.handoffManifest.sessionId,sessionId);
    assert.equal(d.handoffManifest.finalSentHash,(await import('../src/core/util.js')).hash(d.sentBody));
    const doc=w.store.get('meta',d.handoffManifest.docId);assert.equal(doc.bodyHash,d.handoffManifest.bodyHash);assert.match(doc.body,/checkpoint/);
  }
  assert.equal(w.engine.run(second.run.id).criteria.find(c=>c.id==='file').evidence.at(-1).version,second.run.version);
});

test('pair coordinator usage is exclusive, legacy reviewers still share, and missing/edited coordinator blocks', () => {
  const pair = { id: 'p', status: 'ready', sessionId: 'a', coordinatorId: 'c', reviewerId: 'c' }, usedBy = usageOf([pair]);
  const has = () => true;
  assert.equal(agentConflict({ id: 'new', sessionId: 'b', reviewerId: 'c' }, { has, usedBy }), 'coordinator-used');
  assert.equal(agentConflict({ ...pair, id: 'new', sessionId: 'b' }, { has, usedBy }), 'coordinator-used');
  assert.equal(agentConflict(pair, { has: k => k !== 'c', usedBy }), 'missing');
  assert.equal(agentConflict(pair, { has, usedBy, editing: new Set(['c']) }), 'editing');
  const legacy = usageOf([{ id: 'l', status: 'ready', sessionId: 'lactor', reviewerId: 'c' }]);
  assert.equal(agentConflict(pair, { has, usedBy: legacy }), 'coordinator-used');
  assert.equal(agentConflict({ sessionId: 'other', reviewerId: 'c' }, { has, usedBy: legacy }), null);
});

test('pair abort and pause checkpoint address each session once; uncertain coordinator requests are not redelivered', async t => {
  const w = await world(t); w.approve(); const { run } = await w.start(0);
  const aborted = [];
  for (const key of w.engine.runSessionIds(run)) w.engine.running.set(key, { runId: run.id, controller: { abort: () => aborted.push(key) } });
  w.engine.abortRun(run); assert.deepEqual(aborted, [run.sessionId, run.coordinatorId]); w.engine.running.clear();
  const d = w.engine.enqueue(run, run.coordinatorId, 'decision');
  d.status = 'uncertain'; w.store.put('deliveries', d);
  assert.throws(() => w.engine.enqueue(run, run.coordinatorId, 'decision'), /미처리/);
  run.projectPause = { at: w.engine.now(), id: id(), priorStatus: run.status };
  const checkpoint = w.engine.checkpoint(run);
  assert.equal(checkpoint.sessions.length, 2);
  assert.equal(checkpoint.sessions.find(s => s.sessionId === run.coordinatorId).role, 'coordinator');
});

test('pair role changes atomically bind coordinator/reviewer and actor, preserve criteria and handoff to actual new sessions', async t => {
  const w = await world(t); w.approve(); const { run } = await w.start(0);
  w.engine.change(run.id, 'pause');
  const actor = await w.engine.createSession({ provider: 'claude', cwd: w.work, mode: 'workspace-write', role: 'actor', model: 'sonnet' });
  const p = w.current(), change = { id: id(), runIds: [run.id], request: { lead: { provider: 'claude', model: 'sonnet', effort: 'medium' },
    worker: { sessionId: actor.id }, note: '역할 교체 예시' } };
  run.handoff = { changeId: change.id, from: { sessionId: run.sessionId }, note: change.request.note };
  w.store.put('runs', run); p.roleChange = change; w.store.put('projects', p);
  const before = JSON.stringify([run.version, run.criteria, run.limits]);
  const bound = await w.engine.rebindRun(p.id, run.id);
  assert.equal(bound.sessionId, actor.id);
  assert.equal(bound.reviewerId, bound.coordinatorId);
  assert.notEqual(bound.coordinatorId, run.coordinatorId);
  assert.equal(w.store.get('sessions', bound.coordinatorId).mode, 'read-only');
  assert.equal(JSON.stringify([bound.version, bound.criteria, bound.limits]), before);
  assert.deepEqual(new Set(bound.handoff.pendingFor), new Set([actor.id, bound.coordinatorId]));
  const updated = w.current(); w.engine.syncProjectRoles(updated, change);
  assert.notEqual(updated.roles.leadSessionId, bound.coordinatorId);
  assert.equal(w.store.get('sessions',bound.coordinatorId).createdForRunId,run.id);
  assert.equal(updated.roles.agentSessionId, actor.id);
  assert.notEqual(updated.intake.lead.sessionId, bound.coordinatorId);
});

test('pair server and setup defaults agree and remote guidance never invents connection/GPU readiness', () => {
  const lead = { provider: 'claude', model: 'opus', effort: 'high' }, providers = [{ provider: 'claude', usable: true }];
  const state = roleStateDefaults('pair', { leadProvider: 'claude', catalog: modelCatalog(), providers });
  const roles = resolveProjectRoles(rolesRequest(state), { lead, usableProviders: ['claude'] });
  assert.equal(roles.worker.provider, 'claude'); assert.equal(roles.reviewer, undefined);
  assert.throws(() => resolveProjectRoles({ workMode: 'pair', worker: { provider: 'codex' } }, { lead, usableProviders: ['claude'] }), /설치·로그인/);
  const html = renderPreparation({ id: 'p', roles: { preset: 'pair' }, intake: { spec: { hardware: 'Ubuntu / RTX 0000', constraints: 'GPU 사용 금지' } } });
  assert.match(html, /읽기 전용 검토·판단/); assert.match(html, /확인한 결과가 아닙니다/); assert.match(html, /금지 또는 보류/);
  assert.match(html, /data-view="devices"/); assert.match(html, /data-view="timetable"/); assert.doesNotMatch(html, /준비됨|총괄도 직접 SSH/);
});


test('public role-change request accepts a managed CLI actor and rechecks ownership after asynchronous finishing', async t => {
  const w = await world(t); w.approve(); const { run } = await w.start(0);
  w.engine.change(run.id, 'pause');
  const actor = await w.engine.createSession({ provider: 'claude', cwd: w.work, mode: 'workspace-write', role: 'actor', model: 'sonnet' });
  const changed = await w.engine.requestRoleChange(w.current().id, { worker: { sessionId: actor.id }, note: '공개 API 경로 교체' });
  assert.equal(changed.roleChange.status, 'done', changed.roleChange.reason);
  assert.equal(w.engine.run(run.id).sessionId, actor.id);
  assert.equal(w.engine.run(run.id).coordinatorId, run.coordinatorId);
  const another = w.engine.createProject({ name: '다른 작업' });
  // Simulate a competing persisted claim arriving after the original selection.
  w.store.put('runs', { ...run, id: id(), projectId: another.id, sessionId: actor.id, coordinatorId: null, reviewerId: null, status: 'ready' });
  assert.throws(() => w.engine.change(run.id, 'resume'), error => error.status === 409);
  assert.throws(() => w.engine.enqueue(w.engine.run(run.id), actor.id, 'work'), error => error.status === 409);
});

test('pair rebind rejects a target claimed while the asynchronous coordinator replacement is preparing', async t => {
  const w = await world(t); w.approve(); const { run } = await w.start(0); w.engine.change(run.id, 'pause');
  const actor = await w.engine.createSession({ provider: 'claude', cwd: w.work, mode: 'workspace-write', role: 'actor', model: 'sonnet' });
  const original = w.engine.createSession.bind(w.engine);
  w.engine.createSession = async input => {
    const session = await original(input);
    w.store.put('runs', { ...run, id: id(), projectId: 'other', sessionId: actor.id, coordinatorId: null, reviewerId: null, status: 'ready' });
    return session;
  };
  const changed = await w.engine.requestRoleChange(w.current().id, { worker: { sessionId: actor.id },
    lead: { provider: 'claude', model: 'sonnet', effort: 'medium' } });
  assert.equal(changed.roleChange.status, 'failed');
  assert.notEqual(w.engine.run(run.id).sessionId, actor.id, 'the old binding stays in place');
});


test('completed pair can confirm hardware return after both sessions bind to the next goal', async t => {
  const w = await world(t); w.approve(); const first = await w.start(0); await w.finish(first.run.id);
  const second = await w.start(1);
  assert.notEqual(second.run.coordinatorId, first.run.coordinatorId);
  const confirmation = w.engine.enqueue(w.engine.run(first.run.id), first.run.coordinatorId, 'timetable_confirm', id(), '반납 확인 예시');
  await w.engine.dispatch(confirmation.id, new AbortController().signal);
  assert.equal(w.store.get('deliveries', confirmation.id).status, 'succeeded');
  assert.equal(w.engine.run(first.run.id).status, 'completed');
  assert.equal(w.engine.run(second.run.id).status, 'ready');
});
