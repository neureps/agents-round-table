import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id, hash } from '../src/core/util.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';
import { renderAutonomyCard } from '../public/views/render-autonomy-policy.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';
import { cleanGoalUnit, sanitizeIntakeGoals } from '../src/goals/intake/parse.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-plan-'))), folder = path.join(root, 'work');
  await mkdir(folder);
  const adapters = new CliAdapters();
  adapters.codexModels = fakeCodexModels();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed','cwd','login','auth','trust']
    .map(id => ({ id, status: 'ready' })) });
  adapters.deliver = async session => ({ status: 'succeeded', nativeId: session.nativeId || id(),
    result: JSON.stringify({ fields: {}, questions: [], keyword: 'example', complete: false }) });
  const store = new Store(), engine = new Engine(store, { adapters, now: () => Date.UTC(2026, 9, 21, 3) });
  engine.dataDir = path.join(root, 'data');
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const project = engine.startIntakeSetup({ requirement: '문서를 확인하고 다음 목표를 정합니다. GPU 사용 금지. 재시도 0회.' });
  await engine.finishIntakeSetup(project.id, { lead: { provider: 'claude', model: 'fable' }, roles: { workMode: 'review' }, folder });
  while (engine.intakeJobs?.get(project.id)) await engine.intakeJobs.get(project.id);
  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', revision: 1, spec: { outcome: '다음 계획', constraints: 'GPU 사용 금지. 재시도 0회.' }, sources: {},
    attachments: [{ id: 'a1', n: 1, name: 'backlog.md', hash: 'fixed-source-hash', size: 3 }],
    firstGoals: [{ title: '기존 근거 읽기', description: '기존 검토와 버전을 확인한다.' }, { title: '남은 판독 정리', description: '실험 없이 남은 항목을 정리한다.' }],
    goalChoices: [{ id: id(), index: 0, status: 'proposed' }, { id: id(), index: 1, status: 'proposed' }] });
  store.put('projects', saved);
  const current = () => store.get('projects', project.id);
  const item = () => engine.decisions().items.find(i => i.projectId === project.id && i.kind === 'intakeplan');
  const approve = async (extra = {}) => {
    const shown = item();
    return engine.answerDecision({ id: shown.id, option: 'approve', planDigest: shown.planDigest, ...extra });
  };
  return { root, folder, store, engine, project, current, item, approve };
}

test('explicit plan files require a fresh approval and become server-verified file criteria', async t => {
  const w=await world(t), old=w.item();
  for (const bad of ['../outside','/tmp/x','.git/config','.roundtable-owner','a/.hidden'])
    assert.throws(()=>w.engine.setPlanFiles(w.project.id,0,{planDigest:old.planDigest,files:[bad]}));
  w.engine.setPlanFiles(w.project.id,0,{planDigest:old.planDigest,files:['greeting_test/hello.py','greeting_test/call_hello.py','greeting_test/hello.py']});
  const changed=w.item();assert.notEqual(changed.planDigest,old.planDigest);
  assert.deepEqual(changed.plan.candidates[0].files,['greeting_test/hello.py','greeting_test/call_hello.py']);
  await assert.rejects(w.engine.answerDecision({id:old.id,option:'approve',planDigest:old.planDigest}),/바뀌었거나/);
  await assert.rejects(w.engine.decideIntakeGoal(w.project.id,0,'create'),/먼저 확인/);
  await w.approve();await w.engine.autoAdvance(w.project.id);
  assert.deepEqual(w.store.all('runs')[0].criteria.filter(c=>c.type==='file').map(c=>c.path),changed.plan.candidates[0].files);
  assert.equal(w.store.all('runs')[0].criteria.filter(c=>c.type==='file').every(c=>c.status==='pending'),true);
});

test('removing previously added files cannot revive an older plan approval', async t => {
  const w=await world(t), old=w.item();
  w.engine.setPlanFiles(w.project.id,0,{planDigest:old.planDigest,files:['hello.py']});
  const withFiles=w.item();w.engine.setPlanFiles(w.project.id,0,{planDigest:withFiles.planDigest,files:[]});
  assert.notEqual(w.item().planDigest,old.planDigest);
  await assert.rejects(w.engine.answerDecision({id:old.id,option:'approve',planDigest:old.planDigest}),/바뀌었거나/);
});

test('a recovered created goal retains its approved files and cannot be edited as a fresh candidate', async t => {
  const w=await world(t), old=w.item();
  w.engine.setPlanFiles(w.project.id,0,{planDigest:old.planDigest,files:['hello.py']});
  await w.approve();await w.engine.autoAdvance(w.project.id);
  const first=w.store.all('runs')[0], p=w.current(), choice=p.intake.goalChoices[0];
  choice.status='proposed';delete choice.runId;p.intake.revision++;w.store.put('projects',p);
  const snapshot=w.engine.intakePlanSnapshot(p);
  assert.equal(w.engine.setPlanFiles(p.id,0,{planDigest:snapshot.digest,files:['hello.py','hello.py']}).digest,snapshot.digest);
  assert.throws(()=>w.engine.setPlanFiles(p.id,0,{planDigest:snapshot.digest,files:['different.py']}),/기존 목표를 먼저 복구/);
  await w.approve();const result=await w.engine.decideIntakeGoal(p.id,0,'create');
  assert.equal(result.run.id,first.id);
  assert.deepEqual(result.run.criteria.filter(c=>c.type==='file').map(c=>c.path),['hello.py']);
});

test('changed idle team is shown in preview and used by the first work request', async t => {
  const w=await world(t), p=w.current();
  w.engine.resources=new TaskResourceController({store:w.store,nodeId:'fixture',inventory:async()=>({resources:[],observations:{}})});
  await w.engine.resources.initialize();w.engine.resources.configure({enabled:true,hostNodeId:'fixture'});
  p.roles={...p.roles,preset:'lead',worker:{provider:'codex',model:'old-worker',effort:'high'}};
  w.store.put('projects',p);w.engine.detectAgents=async()=>[{provider:'codex',usable:true},{provider:'claude',usable:true}];
  const calls=[];w.engine.adapters.deliver=async (session,delivery)=>{calls.push({session,delivery});return {status:'succeeded',nativeId:id(),result:'{}'};};
  const input={confirm:true,expectedVersion:hash(JSON.stringify([p.roles,p.intake.lead,p.intake.revision])),
    lead:{provider:'codex',model:'gpt-6-sol',effort:'high'},worker:{provider:'codex',model:'gpt-5.6-terra',effort:'high'},
    reviewer:{provider:'claude',model:'claude-opus-5-5',effort:'medium'}};
  const changed=await w.engine.updateIdleProjectRoles(p.id,input);
  const preview=await w.engine.quickPlan({projectId:p.id,useProjectRoles:true},{defaultCwd:w.folder});
  assert.ok(preview.lines.some(line=>line.model==='gpt-5.6-terra' && line.effort==='high'));
  assert.equal(w.engine.session(changed.roles.leadSessionId).model,'gpt-6-sol');
  await w.approve();await w.engine.autoAdvance(p.id);
  const run=w.store.all('runs')[0];if(run.status==='paused')w.engine.change(run.id,'resume');
  await w.engine.tick();
  await Promise.all([...w.engine.running.values()].map(x=>x.promise));
  const work=calls.find(x=>x.delivery.kind==='work');assert.ok(work,JSON.stringify({calls:calls.map(x=>x.delivery.kind),runs:w.store.all('runs').map(r=>({status:r.status,reason:r.reason}))}));
  assert.equal(work.session.model,'gpt-5.6-terra');assert.equal(work.session.effort,'high');
});

test('one browser plan approval authorizes only the shown candidates and serially starts them under existing guards', async t => {
  const w = await world(t), shown = w.item();
  assert.ok(shown && shown.plan.candidates.length === 2);
  await w.engine.autoAdvance(w.project.id);
  assert.equal(w.store.all('runs').length, 0, 'attachment goals wait before approval');
  const response = await w.approve({ delegateDecisions: true });
  assert.equal(response.result.approved, 2);
  assert.equal(w.item(), undefined, 'no repeat plan approval while its candidates are unchanged');
  await w.engine.autoAdvance(w.project.id);
  assert.equal(w.store.all('runs').length, 1);
  const first = w.store.all('runs')[0];
  assert.equal(first.delegateDecisions, true, 'only the existing result decision flag is passed through');
  await w.engine.autoAdvance(w.project.id);
  assert.equal(w.store.all('runs').length, 1, 'the next candidate waits for the first goal');
  first.status = 'completed';
  for (const c of first.criteria) c.status = 'passed';
  w.store.put('runs', first);
  await w.engine.autoAdvance(w.project.id);
  assert.equal(w.store.all('runs').length, 2);
  const fresh = w.current();
  fresh.intake.firstGoals.push({ title: '새 후보', description: '추가된 별도 후보' });
  fresh.intake.goalChoices.push({ id: id(), index: 2, status: 'proposed' });
  w.store.put('projects', fresh);
  assert.equal(w.item().plan.candidates.length, 1);
  assert.equal(w.engine.planGoalAuthorization(w.current(), fresh.intake.goalChoices[2]), null);
});

test('defer is persistent, does not mean completion and blocks automatic start even without attachments', async t => {
  const w = await world(t), saved = w.current();
  saved.intake.attachments = [];
  w.store.put('projects', saved);
  const shown = w.item();
  await w.engine.answerDecision({ id: shown.id, option: 'later', planDigest: shown.planDigest });
  await w.engine.autoAdvance(w.project.id);
  assert.equal(w.store.all('runs').length, 0);
  assert.ok(w.current().intake.planDeferred);
  assert.notEqual(w.current().autopilot.done, true);
  assert.match(w.item().summary, /보류/);
  await w.approve();
  assert.equal(w.current().intake.planDeferred, null);
  await w.engine.autoAdvance(w.project.id);
  assert.equal(w.store.all('runs').length, 1);
  assert.equal(w.store.all('runs')[0].delegateDecisions, false, 'delegation is off unless explicitly chosen');
});

test('a new setup without attachments still requires plan approval and newly added candidates cannot bypass it', async t => {
  const w = await world(t), saved = w.current();
  saved.intake.attachments = [];
  w.store.put('projects', saved);
  await w.engine.autoAdvance(w.project.id);
  assert.equal(w.store.all('runs').length, 0);
  assert.match(w.current().autopilot.needsPerson.reason, /계획/);
});

for (const [name, change] of [
  ['revision', p => p.intake.revision++], ['spec', p => p.intake.spec.constraints += ' 외부 호출 금지'],
  ['source', p => { p.intake.sources.outcome = { kind: 'quote', quote: 'changed' }; }],
  ['attachment hash', p => { p.intake.attachments[0].hash = 'replaced'; }],
  ['role', p => { p.roles.lead.model = 'changed-model'; }], ['folder', p => { p.intake.folder += '-other'; }],
  ['candidate title', p => { p.intake.firstGoals[0].title = '다른 일'; }],
  ['candidate description', p => { p.intake.firstGoals[0].description = 'ssh remote new-command'; }],
  ['candidate identity', p => { p.intake.goalChoices[0].id = id(); }]
]) test(`a stale browser approval is refused after ${name} changes`, async t => {
  const w = await world(t), shown = w.item(), saved = w.current();
  change(saved);
  w.store.put('projects', saved);
  await assert.rejects(w.engine.answerDecision({ id: shown.id, option: 'approve', planDigest: shown.planDigest }), error => error.status === 409);
  assert.equal(w.current().intake.planApproval, undefined);
});

test('duplicate approval or another tab cannot approve the same snapshot twice', async t => {
  const w = await world(t), shown = w.item();
  await w.approve();
  await assert.rejects(w.engine.answerDecision({ id: shown.id, option: 'approve', planDigest: shown.planDigest }), error => error.status === 409);
  assert.equal(w.current().intake.planApproval.candidates.length, 2);
});

test('single-candidate approval also rejects a changed displayed candidate rather than trusting an old index', async t => {
  const w = await world(t), shown = w.engine.decisions().items.find(i => i.kind === 'intakegoal'), saved = w.current();
  saved.intake.firstGoals[0].description = 'changed since displayed';
  w.store.put('projects', saved);
  await assert.rejects(w.engine.answerDecision({ id: shown.id, option: 'create', goalDigest: shown.goalDigest }), error => error.status === 409);
  assert.equal(w.store.all('runs').length, 0);
});

test('async start guard retains the exact approval identity and delegation value, including revoke/reapprove races', async t => {
  const w = await world(t);
  await w.approve({ delegateDecisions: true });
  const original = w.engine.quickGoal;
  w.engine.quickGoal = async (_request, context) => {
    const fresh = w.current();
    fresh.intake.planApproval = null;
    // Re-approve the same bytes with a different delegation value while session creation would be waiting.
    fresh.intake.goalChoices[0].status = 'proposed';
    w.store.put('projects', fresh);
    await w.approve({ delegateDecisions: false });
    context.planGuard();
    throw new Error('should not reach this');
  };
  await assert.rejects(w.engine.decideIntakeGoal(w.project.id, 0, 'create'), /승인된 계획 범위/);
  w.engine.quickGoal = original;
  assert.equal(w.store.all('runs').length, 0);
});

test('approval survives a stored-project reload, while skipped candidates remain skipped and no access is granted', async t => {
  const w = await world(t);
  await w.approve();
  const saved = JSON.parse(JSON.stringify(w.current()));
  w.store.put('projects', saved);
  assert.ok(w.engine.planGoalAuthorization(w.current(), saved.intake.goalChoices[1]));
  await w.engine.decideIntakeGoal(w.project.id, 0, 'skip');
  assert.equal(w.current().intake.goalChoices[0].status, 'skipped');
  assert.notEqual(w.current().autopilot.done, true);
  assert.equal(w.engine.planGrants(w.project.id).length, 0);
});

test('delegation changes the quick request body hash and the plan UI exposes constraints before its unchecked delegation option', async t => {
  const w = await world(t), input = { text: 'work', delegateDecisions: false };
  assert.notEqual(w.engine.quickBodyHash(input), w.engine.quickBodyHash({ ...input, delegateDecisions: true }));
  const html = renderDecisionCard(w.item(), { embedded: true });
  assert.match(html, /GPU 사용 금지\. 재시도 0회/);
  assert.match(html, /data-plan-delegate/);
  assert.doesNotMatch(html, /data-plan-delegate checked/);
  assert.match(html, /자료 속 과거 승인은 현재 승인으로 재사용하지 않습니다/);
});


test('plan and single-goal alternatives are counted and notified as one decision', async t => {
  const w = await world(t), decisions = w.engine.decisions();
  const single = decisions.items.find(i => i.kind === 'intakegoal');
  assert.equal(single.info, true);
  assert.equal(single.notify, false);
  assert.equal(decisions.counts.byKind.intakeplan, 1);
  assert.equal(decisions.counts.byKind.intakegoal || 0, 0);
  assert.equal(renderDecisionCard(single), '');
  assert.match(renderDecisionCard(single, { embedded: true }), /이 목표 시작/);
});


test('a legacy quick receipt still returns its original run, but cannot migrate into delegation=true', async t => {
  const w = await world(t), input = { requestId: id(), text: 'legacy goal', folder: w.folder, provider: 'claude', projectId: w.project.id };
  const original = await w.engine.quickGoal(input), receipt = w.store.get('meta', `quick-goal:${input.requestId}`);
  receipt.bodyHash = w.engine.quickBodyHash(input, { legacy: true });
  w.store.put('meta', receipt);
  const recovered = await w.engine.quickGoal(input);
  assert.equal(recovered.run.id, original.run.id);
  await assert.rejects(w.engine.quickGoal({ ...input, delegateDecisions: true }), error => error.status === 409);
});


test('a granted tool/access change does not require reapproving the plan, and revocation is read by the next delivery',async t=>{
  const w=await world(t);await w.approve();
  const before=w.current(),choice=before.intake.goalChoices[0],authorization=w.engine.planGoalAuthorization(before,choice);
  await w.engine.addAccessGrant(w.project.id,{kind:'ssh',value:'ubuntu-example'});
  assert.equal(w.engine.planGoalAuthorization(w.current(),choice).approvalId,authorization.approvalId);
  assert.equal(w.item(),undefined);
  const run={projectId:w.project.id};
  assert.ok((await w.engine.accessFor(run)).ssh.includes('ubuntu-example'));
  const grant=(await w.engine.listAccessGrants(w.project.id)).find(g=>g.kind==='ssh'&&g.value==='ubuntu-example');
  await w.engine.revokeAccessGrant(w.project.id,grant.id);
  assert.equal(await w.engine.accessFor(run),null);
  assert.equal(w.engine.planGoalAuthorization(w.current(),choice).approvalId,authorization.approvalId);
});

test('pre-check: needs written on a goal candidate that the autonomy policy does not cover are shown on the plan item before anything starts; covered ones and ones inside the work folder are not; the card lists them', async t => {
  const w = await world(t), ref = path.join(w.root, 'ref-folder');
  await mkdir(ref);await mkdir(path.join(w.folder, 'inside'));
  const saved = w.current();
  saved.intake.firstGoals[0].needs = [{ kind: 'readFolder', value: ref }, { kind: 'readFolder', value: path.join(w.folder, 'inside') }, { kind: 'modelCopy', value: '모델 파일' }];
  saved.intake.firstGoals[1].needs = [{ kind: 'safeCommand', value: 'git-status' }, { kind: 'readFolder', value: ref }];
  w.store.put('projects', saved);
  const gap = w.item().plan.needsGap;
  assert.deepEqual(gap.map(n => [n.kind, n.value.endsWith('ref-folder') ? 'ref' : n.value, n.auto]), [['readFolder', 'ref', true], ['modelCopy', '모델 파일', false], ['safeCommand', 'git-status', true]], 'the same need from two goals is shown once; the folder inside the work folder is not a gap');
  assert.equal(gap[0].goal, '기존 근거 읽기');
  const html = renderDecisionCard(w.item(), { embedded: true });
  assert.match(html, /이 계획에 부족한 접근/);assert.match(html, /모델 복사/);
  const again = w.current();again.autonomyPolicy = { revision: 1, folder: w.folder, leadMayDecide: [], mustAsk: [], tools: { writeInFolder: true, safeCommands: ['git-status'], testCommands: [] }, readFolders: [await realpath(ref)], network: { grantIds: [] }, reviewRounds: 2, sameFailureLimit: 3 };
  w.store.put('projects', again);
  assert.deepEqual(w.item().plan.needsGap.map(n => n.kind), ['modelCopy'], 'the policy now covers the folder and the command; the model copy stays manual');
  const none = w.current();none.intake.firstGoals.forEach(g => delete g.needs);w.store.put('projects', none);
  assert.equal(w.item().plan.needsGap.length, 0);
});

test('the intake reply keeps well-formed needs on a goal and the prompts ask for them', async () => {
  const { cleanGoalUnit } = await import('../src/goals/intake/parse.js');
  assert.deepEqual(cleanGoalUnit({ title: '목표', description: '설명', needs: [{ kind: 'readFolder', value: '/a' }, { kind: 'x', value: 'y' }] }).needs, [{ kind: 'readFolder', value: '/a' }]);
  assert.equal('needs' in cleanGoalUnit({ title: '목표', description: '설명' }), false);
});

// 2026-11-29 실사용: 계획의 네트워크 접근이 「따로 허용해야 함」으로만 나오고 허용할 곳이 없었다. 허용해 둔 뒤에도 부족분에 남았다.
const NET = [{ kind: 'network', value: 'npm 레지스트리에서 vite 설치' }, { kind: 'network', value: 'Playwright 브라우저 설치' }];
const withNeeds = (w, needs = NET) => { const p = w.current();p.intake.firstGoals[0].needs = [needs[0]];p.intake.firstGoals[1].needs = needs.slice(1);w.store.put('projects', p); };

test('a plan\'s network needs can be allowed right on the plan: one row per switch, the same widening as the access card, and the gap closes', async t => {
  const w = await world(t);withNeeds(w);
  const offer = w.item().plan.accessOffer;
  assert.deepEqual(offer.pick.map(p => p.kind), ['shell', 'shell'], 'work folder shell and network, each once however many needs ask for them');
  const html = renderDecisionCard(w.item(), { embedded: true });
  assert.match(html, /data-access-form/);assert.match(html, /data-access-pick="1"/);
  await assert.rejects(w.engine.allowPlanAccess(w.project.id, { scope: 'plan', digest: offer.digest, picks: [0, 1] }, { viaChat: true }), /사용자/);
  await assert.rejects(w.engine.allowPlanAccess(w.project.id, { scope: 'plan', digest: offer.digest, picks: [0, 1] }, { actor: PUBLIC_ACTOR }));
  await assert.rejects(w.engine.allowPlanAccess(w.project.id, { scope: 'plan', digest: 'old', picks: [0, 1] }), /바뀌었/);
  await assert.rejects(w.engine.allowPlanAccess(w.project.id, { scope: 'plan', digest: offer.digest, picks: [] }), /고르세요/);
  assert.notEqual(w.current().autonomyPolicy?.shell?.network, true, 'a refused request changes nothing');
  await w.engine.allowPlanAccess(w.project.id, { scope: 'plan', digest: offer.digest, picks: [0, 1] });
  assert.equal(w.current().autonomyPolicy.shell.workFolder, true);assert.equal(w.current().autonomyPolicy.shell.network, true);
  assert.equal(w.item().plan.needsGap.length, 0);assert.equal(w.item().plan.accessOffer, null);
});

test('the autonomy policy view offers the same rows for every goal that has not started, also after the plan was approved', async t => {
  const w = await world(t);withNeeds(w);
  await w.approve();
  const view = await w.engine.autonomyPolicyView(w.project.id);
  assert.equal(view.planNeeds.length, 2);assert.deepEqual(view.accessOffer.pick.map(p => p.kind), ['shell', 'shell']);
  assert.match(renderAutonomyCard({ view }, { projectId: w.project.id }), /data-access-allow=/);
  assert.doesNotMatch(renderAutonomyCard({ view }, { projectId: w.project.id, quietOn: true }), /data-access-allow="[^"]*"(?![^>]*disabled)[^>]*>/);
  assert.equal((await w.engine.autonomyPolicyView(w.project.id, { actor: PUBLIC_ACTOR })).accessOffer, null, 'an address that may not widen access gets no button');
});

// 같은 실사용: 총괄은 목표마다 검증 명령을 냈지만 첨부에서 나온 목표라 앱이 말없이 지워, 모든 목표가 직접 확인으로만 끝나게 됐다.
test('a verify command the app does not take by itself is offered on the plan: shown with the reason and added only by the user', async t => {
  const w = await world(t), p = w.current();
  const clean = sanitizeIntakeGoals([cleanGoalUnit({ title: '기존 근거 읽기', description: '', verifyCommand: 'npm test && npm run build' })].map(g => ({ ...g, fromAttachment: { n: 1, name: 'backlog.md' } })), p.intake)[0];
  assert.equal(clean.verifyCommand, undefined);assert.deepEqual(clean.verifySuggested, ['npm test', 'npm run build']);
  assert.deepEqual(sanitizeIntakeGoals([cleanGoalUnit({ title: '붙여 쓴 명령', verifyCommand: 'npm test && rm -rf /' })], p.intake)[0].verifySuggested, ['npm test']);
  assert.deepEqual(sanitizeIntakeGoals([{ title: '한 명령', fromAttachment: { n: 1, name: 'a' }, verifyCommand: 'npm run test:e2e' }], p.intake)[0].verifySuggested, ['npm run test:e2e']);
  p.intake.firstGoals[0] = { ...p.intake.firstGoals[0], ...clean };
  p.intake.codebaseProfile = { summary: 's', verifyCommands: ['npm run check'], conventions: [] };
  w.store.put('projects', p);
  const item = w.item();
  assert.deepEqual(item.plan.verifyHints, { 0: { commands: ['npm test', 'npm run build'], attachment: true }, 1: { commands: ['npm run check'], attachment: false } });
  assert.equal(item.plan.candidates[0].verifyCommand, undefined);
  const html = renderDecisionCard(item, { embedded: true });
  assert.match(html, /data-plan-verify-add="0" data-command="npm test"/);assert.match(html, /첨부 자료에서 나온 목표/);
  w.engine.setPlanCandidate(w.project.id, 0, { planDigest: item.planDigest, verifyCommand: 'npm test' });
  assert.equal(w.item().plan.candidates[0].verifyCommand, 'npm test');assert.equal(w.item().plan.verifyHints[0], undefined);
  assert.match(renderDecisionCard(w.item(), { embedded: true }), /검증 명령: <code>npm test<\/code>/);
});

// 결함 135: 계획에 빌드·서버 실행이 있는데 부족한 접근에 작업 폴더 셸이 없어, 방해금지를 켠 직후 npm run build가 거절돼 목표가 멈췄다.
test('a plan that builds or runs a server lists the work folder shell as missing, offers it, and drops it once allowed', async t => {
  for (const goal of [{ title: '화면 렌더', description: '품질 단계를 둔다.', verifyCommand: 'npm run build' },
    { title: '같은 와이파이 대전', description: 'Node.js 서버가 판정을 맡고 서버 실행 방법을 둔다.' },
    { title: '자동 경기', description: 'AI 대 AI 100판을 돌리는 스크립트를 추가한다.' },
    { title: 'Share build', description: 'Add a dev server and a build step.' },
    { title: '화면 흐름', description: '자동 시험', verifySuggested: ['npm test', 'npm run test:e2e'] }]) {
    const w = await world(t), p = w.current();
    p.intake.firstGoals[0] = goal;p.intake.firstGoals[1] = { title: '문서 정리', description: '남은 항목을 적는다.', verifyCommand: 'npm test' };w.store.put('projects', p);
    const item = w.item();
    assert.deepEqual(item.plan.needsGap.map(n => [n.kind, n.value, n.goal]), [['shell', 'workFolder', goal.title]], goal.title);
    assert.deepEqual(item.plan.accessOffer.pick.filter(r => r.needed).map(r => r.kind), ['shell']);
    const html = renderDecisionCard(item, { embedded: true });
    assert.match(html, /빌드·서버·스크립트 명령 실행/);assert.doesNotMatch(html, /<code>workFolder<\/code>/);
    assert.deepEqual((await w.engine.autonomyPolicyView(w.project.id)).planNeeds.map(n => n.value), ['workFolder'], 'the list shown before turning on Quiet Mode');
    await w.engine.allowPlanAccess(w.project.id, { scope: 'plan', digest: item.plan.accessOffer.digest, picks: [0] });
    assert.equal(w.item().plan.needsGap.length, 0);assert.deepEqual(w.item().plan.accessOffer.pick.map(r => r.needed), [false], 'only the optional network row is left');
  }
});
test('plans whose commands are already allowed, or whose agent is Codex, do not ask for the work folder shell', async t => {
  const w = await world(t), p = w.current();
  p.intake.firstGoals = [{ title: '문서 확인', description: '기존 검토를 읽고 정리한다.', verifyCommand: 'npm test' }, { title: '린트', description: '규칙을 맞춘다.', verifyCommand: 'npm run lint' }];
  w.store.put('projects', p);
  assert.equal(w.item().plan.needsGap.length, 0);
  const codex = w.current();codex.intake.firstGoals[0] = { title: '빌드', description: '빌드한다.', verifyCommand: 'npm run build' };codex.roles = { ...codex.roles, preset: 'solo', lead: { provider: 'codex' }, worker: null };w.store.put('projects', codex);
  assert.equal(w.item().plan.needsGap.length, 0);
});
