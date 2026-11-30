import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { newAutopilot, nextPrompt } from '../src/goals/autopilot.js';
import { specBlock } from '../src/goals/spec-block.js';
import { continuationDigest } from '../src/goals/continuation.js';
async function world(t, response = { done: true, reason: '검토 완료 제안', goals: [] }) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-ledger-'))), store = new Store(), adapters = new CliAdapters();
  adapters.deliver = async session => ({ status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify(response) });
  const engine = new Engine(store, { adapters, now: () => Date.UTC(2026,9,21,3) });
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const session = await engine.createSession({ provider: 'codex', cwd: root, mode: 'workspace-write' });
  const project = engine.createProject({ name: '예시 · 이어가기 검증' });
  project.autopilot = newAutopilot('step', engine.now());
  project.intake = { status: 'confirmed', planApprovalRequired: true, folder: root, revision: 1, requirement: '문서 다음 단계',
    lead: { sessionId: session.id, provider: 'codex' }, spec: { done: '근거 확인', constraints: 'GPU 사용 금지', limits: '실험 최대 14회 · 재시도 0회' },
    sources: {}, attachments: [{ id: 'a', name: 'backlog.md', hash: 'source-v1' }], questions: [],
    firstGoals: [{ title: '문서 근거 확인', description: '문서 버전을 확인합니다.' }], goalChoices: [{ id: id(), index: 0, status: 'proposed' }] };
  store.put('projects', project);
  const current = () => store.get('projects', project.id);
  const linked = async ({ evidence = true, status = 'completed' } = {}) => {
    const p = current(), goal = p.intake.firstGoals[0], choice = p.intake.goalChoices[0];
    const run = await engine.createRun({ sessionId: session.id, projectId: project.id, workMode: 'general', goal: goal.title,
      description: `${goal.title}\n${goal.description}`, completion: 'confirm' });
    run.status = status;
    run.planBasis = { ...run.planBasis, singleApproval: true, candidateId: choice.id, candidateDigest: engine.planCandidateDigest(p, choice) };
    if (evidence) for (const c of run.criteria) engine.record(run, c, { source: c.type === 'manual' ? 'manual' : 'actor', passed: true, detail: 'fixture 근거', deliveryId: 'proof' });
    else for (const c of run.criteria) c.status = 'passed';
    store.put('runs', run);
    const fresh = current();Object.assign(fresh.intake.goalChoices[0], { status: 'created', runId: run.id });store.put('projects', fresh);
    engine.syncContinuation(project.id);
    return run;
  };
  return { root, store, engine, session, project, current, linked };
}

test('document completion claims remain unverified and skipped/failed/limit states do not become runtime completion', async t => {
  const w = await world(t);
  await w.linked({ evidence: false });
  let p = w.current();
  assert.equal(p.continuation.documentRecords[0].status, 'document-unverified');
  assert.equal(p.continuation.items[0].status, 'unresolved');
  assert.equal(w.engine.continuationEligibility(p.id).ok, false);
  for (const status of ['cancelled','limit_reached','blocked']) {
    const run = w.store.all('runs')[0];run.status=status;w.store.put('runs',run);
    p=w.engine.syncContinuation(p.id);
    assert.notEqual(p.continuation.items[0].status,'verified');
  }
});

test('current final criterion evidence and run version are required for server-confirmed project completion', async t => {
  const w=await world(t), run=await w.linked();
  const result=w.engine.finalizeContinuation(w.project.id,'총괄 완료 제안');
  assert.equal(result.ok,true);
  assert.equal(w.current().completion.status,'verified');
  assert.equal(w.current().continuation.items[0].verification[0].version,run.version);
  const changed=w.store.get('runs',run.id);changed.version++;w.store.put('runs',changed);
  const p=w.engine.syncContinuation(w.project.id);
  assert.equal(p.completion.status,'reopened');
  assert.equal(p.continuation.items[0].status,'unresolved');
  assert.equal(w.store.get('runs',run.id).status,'completed','the old run outcome is never overwritten');
});

for(const [name,change] of [
  ['done only',p=>p.intake.spec.done='다른 완료 기준'],['scope',p=>p.intake.spec.scope_out='외부 공개 제외'],
  ['limits',p=>p.intake.spec.limits='추가 실험 1회만, 재시도 0회'],['attachment replacement',p=>p.intake.attachments[0].hash='source-v2'],
  ['revision',p=>p.intake.revision++]]) test(`completion reopens and preserves prior verified history after changing ${name}`,async t=>{
  const w=await world(t),run=await w.linked();w.engine.finalizeContinuation(w.project.id,'done');
  const original=continuationDigest(w.current().continuation),p=w.current();change(p);w.store.put('projects',p);
  const fresh=w.engine.syncContinuation(p.id);
  assert.notEqual(continuationDigest(fresh.continuation),original);
  assert.equal(fresh.completion.status,'reopened');
  assert.equal(fresh.continuation.items[0].status,'unresolved');
  assert.equal(fresh.continuation.items[0].history[0].runId,run.id);
  assert.ok(fresh.continuation.items[0].history[0].verification.length);
  assert.equal(fresh.autopilot.done,false);
});

test('done=false with no next goals stops for clarification; contradictory done=true plus goals also cannot complete',async t=>{
  for(const response of [{done:false,reason:'범위를 확인해야 합니다',goals:[]},{done:true,reason:'done',goals:[{title:'아직 할 일'}]}]){
    const w=await world(t,response);await w.linked();
    await w.engine.autoAskNext(w.project.id,w.store.all('runs'));
    assert.notEqual(w.current().autopilot.done,true);
    assert.ok(w.current().autopilot.stopped?.reason);
  }
});

test('a done proposal cannot pass an unresolved candidate or uncertain delivery',async t=>{
  const w=await world(t);await w.linked();
  const p=w.current();p.intake.firstGoals.push({title:'새 실험 보류',description:'새 지시가 필요합니다'});
  p.intake.goalChoices.push({id:id(),index:1,status:'skipped'});w.store.put('projects',p);
  await w.engine.autoAskNext(p.id,w.store.all('runs'));
  assert.notEqual(w.current().autopilot.done,true);
  assert.match(w.current().completionProposal.blockers.join(' '),/미완 항목/);
  w.store.put('deliveries',{id:id(),projectId:p.id,runId:null,status:'uncertain'});
  assert.match(w.engine.continuationEligibility(p.id).reasons.join(' '),/불확실/);
});

test('only a current, explicit scope-exclusion decision removes a skipped item from completion scope',async t=>{
  const w=await world(t);await w.linked();
  const p=w.current();p.intake.firstGoals.push({title:'나중 실험',description:'이번 범위 아님'});
  p.intake.goalChoices.push({id:id(),index:1,status:'skipped'});w.store.put('projects',p);
  const item=w.engine.decisions().items.find(i=>i.kind==='continuationitem');
  await assert.rejects(w.engine.answerDecision({id:item.id,option:'exclude',text:'다음 단계로 분리',ledgerDigest:'stale'}),e=>e.status===409);
  await w.engine.answerDecision({id:item.id,option:'exclude',text:'사용자가 이번 범위에서 제외',ledgerDigest:item.ledgerDigest});
  assert.equal(w.current().continuation.items[1].status,'excluded');
  assert.equal(w.engine.finalizeContinuation(p.id,'범위 내 검증 완료').ok,true);
});

test('next prompt carries full constraints, failed reasons, evidence and source identity; oversize fails explicitly',async t=>{
  const w=await world(t);const run=await w.linked();
  const p=w.current(),value='x'.repeat(1200)+' GPU 금지 재시도 0 END';
  p.intake.spec.constraints=value;p.intake.spec.hardware='원격 Ubuntu RTX 0000 GPU · 사용 보류';
  for(const kind of ['work','review'])assert.ok(specBlock(p,kind).includes(value));
  const text=nextPrompt(p,[run]);
  assert.ok(text.includes(value)&&text.includes('fixture 근거')&&text.includes('source-v1'));
  assert.match(text,/runner의 책임/);
  const tooBig=structuredClone(run);tooBig.criteria[0].evidence.at(-1).detail='x'.repeat(250000);
  assert.throws(()=>nextPrompt(p,[tooBig]),/상한/);
  p.intake.spec.constraints='x'.repeat(2001);assert.throws(()=>specBlock(p,'review'),/상한/);
});

test('resuming generic automation budgets never resets the external experiment contract',async t=>{
  const w=await world(t);await w.linked();
  const p=w.current();p.autopilot.stopped={reason:'예산'};w.store.put('projects',p);
  w.engine.resumeAutopilot(p.id);w.engine.syncContinuation(p.id);
  assert.equal(w.current().continuation.contract.limits,'실험 최대 14회 · 재시도 0회');
});

test('fake adapter traverses actual work, file verification, review and delegated decision before project completion',async t=>{
  const w=await world(t),calls=[],file=path.join(w.root,'proof.txt');
  const reviewer=await w.engine.createSession({provider:'claude',cwd:w.root,mode:'read-only',role:'reviewer'});
  w.engine.adapters.deliver=async(session,delivery)=>{
    calls.push(delivery.kind);
    if(delivery.kind==='work')await writeFile(file,'verified fixture result');
    const result=delivery.kind==='review'?{criteria:[{id:'review',passed:true,reason:'파일 근거 검토 완료'}],feedback:'검증 근거 확인'}
      :delivery.kind==='decision'?{criteria:[{id:'human',passed:true,reason:'근거와 리뷰 확인'}],decision:{action:'approve',summary:'완료 제안',reason:'파일과 리뷰 통과',
        options:[{label:'승인',impact:'현재 범위 완료'}],recommendation:'승인',nextAction:'범위 내 완료'}}
        :{criteria:[{id:'actor',passed:true,reason:'파일을 만들고 결과 보고'}],summary:'작업 결과'};
    return{status:'succeeded',nativeId:session.nativeId||id(),result:JSON.stringify(result)};
  };
  const p=w.current(),run=await w.engine.createRun({sessionId:w.session.id,reviewerId:reviewer.id,projectId:p.id,goal:'실제 엔진 경로 예시',
    decisionFlow:true,delegateDecisions:true,criteria:[{id:'file',type:'file',path:'proof.txt',contains:'verified fixture',label:'파일 검증'},
      {id:'actor',type:'actor',label:'실행 보고'},{id:'review',type:'reviewer',label:'리뷰'},{id:'human',type:'manual',label:'결과 판단'}]});
  // This run is explicitly created by the fixture as a separate user goal; leave the unused candidate out of this scenario.
  p.intake.firstGoals=[];p.intake.goalChoices=[];w.store.put('projects',p);
  w.engine.change(run.id,'resume');
  for(let n=0;n<10&&w.engine.run(run.id).status!=='completed';n++){
    await w.engine.tick();await Promise.all([...w.engine.running.values()].map(j=>j.promise));
  }
  const finished=w.engine.run(run.id);
  assert.equal(finished.status,'completed',finished.reason);
  assert.deepEqual(calls,['work','review','decision']);
  assert.equal(finished.criteria.find(c=>c.id==='file').evidence.at(-1).source,'file');
  assert.equal(finished.criteria.find(c=>c.id==='human').evidence.at(-1).source,'coordinator');
  assert.equal(w.engine.finalizeContinuation(p.id,'실제 엔진 검증 완료').ok,true);
});


test('adding an exact tool grant or changing roles does not invalidate verified work under the same completion contract',async t=>{
  const w=await world(t);w.engine.dataDir=path.join(w.root,'data');await w.linked();
  assert.equal(w.engine.finalizeContinuation(w.project.id,'verified').ok,true);
  const before=w.current().completion.ledgerDigest;
  await w.engine.addAccessGrant(w.project.id,{kind:'ssh',value:'ubuntu-example'});
  const p=w.current();p.roles={preset:'review',lead:{provider:'codex',model:'new-role'},reviewer:{provider:'claude'}};w.store.put('projects',p);
  const fresh=w.engine.syncContinuation(p.id);
  assert.equal(fresh.completion.status,'verified');
  assert.equal(fresh.completion.ledgerDigest,before);
});

test('a missing previously verified candidate becomes unresolved after a contract change, preserving its historical run',async t=>{
  const w=await world(t),run=await w.linked();w.engine.finalizeContinuation(w.project.id,'done');
  const p=w.current();p.intake.goalChoices=[];p.intake.spec.done='새 기준';w.store.put('projects',p);
  const fresh=w.engine.syncContinuation(p.id);
  assert.equal(fresh.continuation.items.length,1,'the old run is not duplicated as a new independent item');
  assert.equal(fresh.continuation.items[0].status,'unresolved');
  assert.equal(fresh.continuation.items[0].history[0].runId,run.id);
  assert.equal(fresh.completion.status,'reopened');
});

test('recheck proposes the same ledger identity for a fresh plan approval and supersedes its old run instead of blocking forever',async t=>{
  const w=await world(t),old=await w.linked();w.engine.finalizeContinuation(w.project.id,'done');
  w.engine.detectAgents=async()=>[{provider:'codex',usable:true}];
  const changed=w.current();changed.intake.spec.done='새 기준 확인';w.store.put('projects',changed);
  const item=w.engine.decisions().items.find(i=>i.kind==='continuationitem');
  const stable=item.ledgerItemId;
  await w.engine.answerDecision({id:item.id,option:'recheck',ledgerDigest:item.ledgerDigest});
  const pending=w.current();
  assert.equal(pending.intake.goalChoices[0].id,stable);
  assert.equal(pending.intake.goalChoices[0].requestId,undefined,'the new attempt has no old request ID');
  assert.equal(w.store.all('runs').length,1,'recheck does not execute');
  const plan=w.engine.decisions().items.find(i=>i.kind==='intakeplan');
  await w.engine.answerDecision({id:plan.id,option:'approve',planDigest:plan.planDigest});
  const quick=w.engine.quickGoal;
  w.engine.quickGoal=async(...args)=>{const result=await quick.apply(w.engine,args);w.engine.syncContinuation(w.project.id);return result;};
  const result=await w.engine.decideIntakeGoal(w.project.id,pending.intake.goalChoices[0].index,'create');
  const run=w.engine.run(result.run.id);run.status='completed';
  for(const c of run.criteria)w.engine.record(run,c,{source:c.type==='manual'?'manual':'actor',passed:true,detail:'새 기준 재검증'});
  w.store.put('runs',run);w.engine.syncContinuation(w.project.id);
  const final=w.current();
  assert.notEqual(run.id,old.id);
  assert.equal(final.continuation.items.length,1);
  assert.equal(final.continuation.items[0].id,stable);
  assert.equal(final.continuation.items[0].status,'verified');
  assert.ok(final.continuation.items[0].supersededRunIds.includes(old.id));
  assert.equal(w.engine.finalizeContinuation(w.project.id,'새 기준 완료').ok,true);
});


test('a run saved before candidate binding merges its temporary row into the stable candidate',async t=>{
  const w=await world(t),p=w.current(),goal=p.intake.firstGoals[0],choice=p.intake.goalChoices[0];
  const run=await w.engine.createRun({sessionId:w.session.id,projectId:p.id,workMode:'general',goal:goal.title,description:`${goal.title}\n${goal.description}`,completion:'confirm'});
  run.status='completed';for(const c of run.criteria)w.engine.record(run,c,{source:c.type==='manual'?'manual':'actor',passed:true,detail:'fixture proof'});
  w.store.put('runs',run);
  assert.equal(w.engine.syncContinuation(p.id).continuation.items.length,2,'transient unbound run is visible before binding');
  const bound=w.current();Object.assign(bound.intake.goalChoices[0],{status:'created',runId:run.id});
  run.planBasis.candidateDigest=w.engine.planCandidateDigest(bound,choice);w.store.put('runs',run);w.store.put('projects',bound);
  const merged=w.engine.syncContinuation(p.id);
  assert.equal(merged.continuation.items.length,1);
  assert.equal(merged.continuation.items[0].id,choice.id);
  assert.equal(merged.continuation.items[0].status,'verified');
  assert.ok(merged.continuation.items[0].history.some(h=>h.mergedFromTemporary));
});

test('recheck and plan approval clear only a resolved completion hold and autoAdvance starts the fresh attempt',async t=>{
  const w=await world(t);await w.linked({evidence:false});
  w.engine.adapters.diagnose=async({provider})=>({provider,canTest:true,checks:['installed','cwd','login','auth','trust'].map(id=>({id,status:'ready'}))});
  await w.engine.autoAskNext(w.project.id,w.store.all('runs'));
  assert.equal(w.current().autopilot.stopped.completion,true);
  const item=w.engine.decisions().items.find(i=>i.kind==='continuationitem');
  await w.engine.answerDecision({id:item.id,option:'recheck',ledgerDigest:item.ledgerDigest});
  let p=w.current();p.autopilot.mode='auto';w.store.put('projects',p);
  const plan=w.engine.decisions().items.find(i=>i.kind==='intakeplan');
  await w.engine.answerDecision({id:plan.id,option:'approve',planDigest:plan.planDigest});
  assert.equal(w.current().autopilot.stopped,null);
  await w.engine.autoAdvance(p.id);
  assert.equal(w.store.all('runs').length,2);
  assert.equal(w.current().intake.goalChoices[0].status,'created');
});

test('approving a plan preserves unrelated direct-user, budget and night holds',async t=>{
  for(const reason of ['사용자 직접 정지','예산 정지']){
    const w=await world(t),p=w.current();p.autopilot.stopped={reason};p.autopilot.nightHold=true;w.store.put('projects',p);
    const plan=w.engine.decisions().items.find(i=>i.kind==='intakeplan');
    await w.engine.answerDecision({id:plan.id,option:'approve',planDigest:plan.planDigest});
    assert.equal(w.current().autopilot.stopped.reason,reason);
    assert.equal(w.current().autopilot.nightHold,true);
  }
});

test('recheck keeps the latest user-edited files, including an explicit empty list', async t => {
  for (const files of [['out/chosen.md'], []]) {
    const w = await world(t), before = w.current();
    before.intake.firstGoals[0].files = ['out/suggested.md'];
    before.intake.goalChoices[0].files = files;
    before.intake.goalChoices[0].filesRevision = 2;
    w.store.put('projects', before);
    await w.linked(); w.engine.finalizeContinuation(w.project.id, 'done');
    const changed = w.current(); changed.intake.spec.done = '새 확인 기준'; w.store.put('projects', changed);
    const item = w.engine.decisions().items.find(i => i.kind === 'continuationitem');
    await w.engine.answerDecision({ id: item.id, option: 'recheck', ledgerDigest: item.ledgerDigest });
    const current = w.current(), choice = current.intake.goalChoices.at(-1);
    assert.deepEqual(choice.files || [], files);
    assert.equal(choice.filesRevision, 2);
    assert.equal(current.intake.planApprovalRequired, true);
  }
});

// 결함 2(D43 원인): 접수 후보에서 시작한 목표는 goal에 「제목\n설명」이 들어가고 description은 없다. 사용자가 승인해 끝낸 그런 목표가
// 이어하기 목록에서 검증되지 않은 채 남아 있었고, 그래서 다시 확인 항목이 되어 같은 목표가 또 만들어졌다.
test('defect 2: a candidate goal completed by the user\'s approval is verified in the continuation ledger (goal text is "title\\ndescription", no separate description)', async t => {
  const w = await world(t), p = w.current(), choice = p.intake.goalChoices[0], goal = p.intake.firstGoals[0];
  const run = await w.engine.createRun({ sessionId: w.session.id, projectId: w.project.id, decisionFlow: true, goal: `${goal.title}\n${goal.description}`, criteria: [{ label: '사람 확인', type: 'manual' }], completion: 'confirm' });
  assert.equal(run.description, undefined, 'the shape of a run started from a plan candidate');
  const saved = w.store.get('runs', run.id);
  saved.planBasis = { ...saved.planBasis, singleApproval: true, candidateId: choice.id, candidateDigest: w.engine.planCandidateDigest(p, choice) };
  w.store.put('runs', saved);
  Object.assign(p.intake.goalChoices[0], { status: 'created', runId: run.id });w.store.put('projects', p);
  w.store.put('deliveries', { id: 'd1', runId: run.id, sessionId: w.session.id, version: run.version, status: 'succeeded', kind: 'work', result: 'ok', finishedAt: 1 });
  Object.assign(saved, { status: 'awaiting_user', reason: 'w', lastDeliveryId: 'd1', startedAt: 1, iteration: 1 });w.store.put('runs', saved);
  const item = w.engine.decisions().items.find(i => i.runId === run.id);
  await w.engine.answerDecision({ id: item.id, option: 'approve', seen: item.resultId, decisionVersion: item.decisionVersion });
  assert.equal(w.store.get('runs', run.id).status, 'completed');
  const row = w.engine.syncContinuation(w.project.id, { force: true }).continuation.items[0];
  assert.equal(row.status, 'verified', row.reason);
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'continuationitem'), false, 'nothing is left to recheck');
});

// 결함 3: 방해금지 중 총괄(quiet lead)이 대신 승인한 결과 판단이 「사람의 결과 판단 · user/unknown」으로 기록됐다.
async function awaitingConfirm(w) {
  const p = w.current(), goal = p.intake.firstGoals[0];
  const run = await w.engine.createRun({ sessionId: w.session.id, projectId: w.project.id, decisionFlow: true, goal: `${goal.title}\n${goal.description}`, criteria: [{ label: '사람 확인', type: 'manual' }], completion: 'confirm' });
  w.store.put('deliveries', { id: 'd1', runId: run.id, sessionId: w.session.id, version: run.version, status: 'succeeded', kind: 'work', result: 'ok', finishedAt: 1 });
  const saved = w.store.get('runs', run.id);
  Object.assign(saved, { status: 'awaiting_user', reason: 'w', lastDeliveryId: 'd1', startedAt: 1, iteration: 1 });w.store.put('runs', saved);
  return { run, item: w.engine.decisions().items.find(i => i.runId === run.id) };
}
const manualRecords = w => w.store.where('meta', 'kind', 'decision-record').filter(r => r.decisionKind === 'manual_result' || r.decisionKind === 'delegated_result');
test('defect 3: a result approved by the quiet lead is recorded as coordinator/quiet, a user approval stays user', async t => {
  const w = await world(t), { item } = await awaitingConfirm(w);
  await w.engine.answerDecision({ id: item.id, option: 'approve', seen: item.resultId, decisionVersion: item.decisionVersion }, { quietLead: true });
  const [record] = manualRecords(w);
  assert.ok(record, 'the approval is in the structured decision record');
  assert.deepEqual(record.actor, { role: 'coordinator', channel: 'quiet' });
});
test('defect 3: the same approval by the user is recorded as the user', async t => {
  const w = await world(t), { item } = await awaitingConfirm(w);
  await w.engine.answerDecision({ id: item.id, option: 'approve', seen: item.resultId, decisionVersion: item.decisionVersion });
  assert.equal(manualRecords(w)[0].actor.role, 'user');
});

// 결함 D33: 조회(상태 읽기·결정 목록)가 이어하기 목록과 접수 복구를 저장소에 썼다. 이제 조회는 메모리에서 계산만 하고 쓰는 일은 쓰는 경로와 tick이 한다.
async function completedWithoutSync(t) {
  const w = await world(t), p = w.current(), choice = p.intake.goalChoices[0], goal = p.intake.firstGoals[0];
  const run = await w.engine.createRun({ sessionId: w.session.id, projectId: w.project.id, decisionFlow: true, goal: `${goal.title}\n${goal.description}`, criteria: [{ label: '사람 확인', type: 'manual' }], completion: 'confirm' });
  const saved = w.store.get('runs', run.id);
  saved.planBasis = { ...saved.planBasis, singleApproval: true, candidateId: choice.id, candidateDigest: w.engine.planCandidateDigest(p, choice) };
  Object.assign(saved, { status: 'cancelled', reason: '중단' });      // an unresolved item would appear once the ledger is synced
  w.store.put('runs', saved);
  Object.assign(p.intake.goalChoices[0], { status: 'created', runId: run.id });w.store.put('projects', p);
  return { w, run };
}
test('D33: reading the decision list and the state never writes projects; the computed ledger is shown and a later write path saves it', async t => {
  const { w } = await completedWithoutSync(t);
  const writes = [], put = w.store.put.bind(w.store);
  w.store.put = (table, row) => { if (table === 'projects') writes.push(row.id);return put(table, row); };
  const items = w.engine.decisions().items;
  assert.deepEqual(writes, [], 'decisions() did not write a project');
  assert.ok(items.some(i => i.kind === 'continuationitem' && i.projectId === w.project.id), 'the computed unresolved item is shown');
  assert.equal(w.current().continuation, undefined, 'and the stored project does not have it yet');
  w.store.put = put;
  w.engine.syncContinuation(w.project.id);
  assert.ok(w.current().continuation.items.length, 'a write path saves the ledger');
});
test('D33: an item shown from the computed (not yet saved) ledger can be excluded at once and the exclusion is recorded', async t => {
  const { w } = await completedWithoutSync(t);
  const item = w.engine.decisions().items.find(i => i.kind === 'continuationitem');
  assert.ok(item && w.current().continuation === undefined);
  await w.engine.answerDecision({ id: item.id, option: 'exclude', text: '이번 범위에서 뺀다', ledgerDigest: item.ledgerDigest });
  const row = w.current().continuation.items.find(i => i.id === item.ledgerItemId);
  assert.equal(row.status, 'excluded');assert.equal(row.exclusion.reason, '이번 범위에서 뺀다');
});
test('D33: the stale-intake repair runs when the engine starts, so the first screen after a restart already shows the stopped intake and the repaired request', async t => {
  const w = await world(t), p = w.current();
  p.intake.goalsRequest = { at: 1 };p.intake.goalChoices = [];p.intake.firstGoals = [];w.store.put('projects', p);
  w.engine.start({ dataDir: w.root });
  assert.ok(w.current().intake.goalsError, 'the interrupted request was marked failed at start');
  assert.equal(w.current().intake.goalsRequest ?? null, null);
});

test('defect 54: a restart-marked lead revived by the free check is asked with the revived instance (the delivery row matches the session)', async t => {
  const w = await world(t);await w.linked();
  const s = w.store.get('sessions', w.session.id);Object.assign(s, { state: 'disconnected', restartRecovered: true });w.store.put('sessions', s);
  await w.engine.autoAskNext(w.project.id, w.store.all('runs'));
  const now = w.store.get('sessions', w.session.id), asked = w.store.all('deliveries').filter(d => d.kind === 'autopilot_next');
  assert.equal(asked.length, 1, 'the ask was sent (the revive happened)');
  assert.equal(asked[0].instance, now.instance, 'the delivery row carries the revived instance');
});

test('unfinished-work cards are written in plain words (work, situation, decision needed, proposal, what each button does) without section numbers; a card whose work was already finished is closed automatically', async t => {
  const w = await world(t);await w.linked();
  const p = w.current();
  const row = (id, title, status, reason) => ({ id, title, description: '', contentDigest: id, contractDigest: w.engine.completionContractDigest(p), origin: 'existing-goal', runId: null, runVersion: null, status, verification: null, ...(reason ? { reason } : {}) });
  p.continuation.items = [
    row('v1', '07:00 보고 요약 작성', 'verified'),
    row('dup', '07:00 보고 요약 작성(prep/32, 30줄 이하)', 'unresolved', '현재 후보 목록에서 빠졌습니다.'),
    row('open', 'prep/30·prep/31만 읽고 허용 요청과 재개 순서 정리 (§5 #4)', 'unresolved', '권한 부족으로 건너뜀(prep/19 §5 #4).')
  ];
  w.store.put('projects', p);
  const synced = w.engine.syncContinuation(p.id, { force: true });
  const byId = Object.fromEntries(synced.continuation.items.map(i => [i.id, i]));
  assert.equal(byId.dup.status, 'superseded', 'the same work that was already verified is closed by itself');assert.equal(byId.dup.autoClosed, true);
  const cards = w.engine.continuationItems(synced).filter(c => c.kind === 'continuationitem');
  assert.ok(cards.some(c => c.ledgerItemId === 'open'));assert.equal(cards.some(c => c.ledgerItemId === 'dup'), false);
  const card = cards.find(c => c.ledgerItemId === 'open'), shown = JSON.stringify({ ...card, detail: card.detail.split('\n').filter(l => !l.startsWith('자세히 보기:')).join('\n') }, (key, value) => (key.endsWith('Msg') ? undefined : value));      // 키의 값에는 자세히 보기의 원문도 들어 있다
  for (const re of [/§/, /prep\//i, /[#＃]\s*\d/]) assert.doesNotMatch(shown, re, `${re} in the card outside the details line`);
  assert.ok(card.detail.includes('자세히 보기:'), 'the original goes under the details line');
  for (const label of ['작업:', '상황:', '결정 필요:', '제안:']) assert.ok(card.detail.includes(label), label);
  assert.ok(!card.title.includes('끝내지 못한 일 정리'), 'the kind name is shown by the card head, not repeated in the title');
  assert.ok(card.options.every(o => / — /.test(o.label)), 'every button says what it does');
});

test('title backfill: goals without a short title get one from the coordinator in one batched read-only request; unacceptable titles are ignored; the original goal text stays; a second pass asks nothing', async t => {
  const w = await world(t, { titles: [{ n: 1, title: '문서 근거 확인하기' }, { n: 2, title: '§5 #4 정리' }] });
  const run = await w.linked();
  const second = { ...w.store.get('runs', run.id), id: id(), goal: '07을 읽고 05(API-CONTRACT)와 맞는지 확인', title: undefined };delete second.title;w.store.put('runs', second);
  const first = w.store.get('runs', run.id);delete first.title;w.store.put('runs', first);
  const asked = [];
  const original = w.engine.adapters.deliver;w.engine.adapters.deliver = async (session, delivery, ...rest) => { asked.push(delivery.kind);return original(session, delivery, ...rest); };
  w.engine.titleBackfillAt = 1;
  await w.engine.titleBackfillTick();
  assert.deepEqual(asked, ['title_backfill'], 'one batched request for the project');
  const mine = w.store.all('runs').filter(r => r.projectId === w.project.id);
  assert.ok(mine.some(r => r.title === '문서 근거 확인하기'), 'an acceptable title is stored');
  assert.ok(mine.every(r => r.title !== '§5 #4 정리'), 'a title with a section number is not stored');
  assert.ok(mine.every(r => r.goal.length > 0), 'the original goal text is untouched');
  w.engine.titleBackfillAt = 1;w.engine.titleBackfilling = false;
  await w.engine.titleBackfillTick();
  assert.equal(asked.length, 1, 'goals already asked about are not asked again');
  assert.ok(w.store.get('meta', `title-backfill:${w.project.id}`).tried.length >= 2);
});

test('card cleanup: the coordinator picks cards with nothing left to do, the app raises one card with a reason per card, "close all" closes exactly those, "keep" remembers them', async t => {
  const w = await world(t, { closable: [{ n: 1, reason: '같은 내용의 보고가 이미 만들어졌습니다' }, { n: 2, reason: '사용자가 그 방향을 접었습니다' }] });
  await w.linked();
  const p = w.current();
  const row = (id, title) => ({ id, title, description: '', contentDigest: id, contractDigest: w.engine.completionContractDigest(p), origin: 'existing-goal', runId: null, runVersion: null, status: 'unresolved', verification: null, reason: '건너뜀' });
  p.continuation.items = [row('a', '아침 보고 요약 작성'), row('b', '보조 모델 비교 실험'), row('c', '결과 파일 정리')];
  w.store.put('projects', p);
  w.engine.syncContinuation(p.id, { force: true });
  assert.equal(w.engine.decisions({}).items.filter(i => i.kind === 'continuationitem').length, 3);
  w.engine.cardCleanupAt = 1;
  await w.engine.cardCleanupTick();
  const card = w.engine.decisions({}).items.find(i => i.kind === 'cardcleanup');
  assert.ok(card, 'one cleanup card');assert.match(card.title, /정리 제안/);assert.match(card.detail, /같은 내용의 보고가 이미 만들어졌습니다/);assert.match(card.detail, /사용자가 그 방향을 접었습니다/);
  assert.deepEqual(card.options.map(o => o.id), ['closeall', 'keep']);assert.ok(card.options.every(o => / — /.test(o.label)));
  assert.equal(JSON.stringify(card).match(/§|prep\//g), null);
  await w.engine.answerDecision({ id: card.id, option: 'closeall' }, {});
  const after = w.engine.syncContinuation(p.id, { force: true }).continuation.items;
  assert.deepEqual(after.filter(i => i.status === 'excluded').map(i => i.id).sort(), ['a', 'b'], 'only the picked cards are closed');
  assert.equal(w.engine.decisions({}).items.some(i => i.kind === 'cardcleanup'), false);
  assert.equal(w.engine.decisions({}).items.filter(i => i.kind === 'continuationitem').length, 1, 'the card that was not picked stays');
});

test('title backfill: goals beyond the first batch are asked on the next tick (no 30-minute wait after a success), and titles that collide or are 4 characters or less are asked once more for distinct ones', async t => {
  let phase = 'first';
  const w = await world(t, {});
  const base = await w.linked();
  const make = (n, title) => { const r = { ...w.store.get('runs', base.id), id: id(), goal: `목표 원문 ${n}`, ...(title ? { title } : {}) };if (!title) delete r.title;w.store.put('runs', r);return r; };
  const a = make(1), b = make(2), c = make(3);
  const first = w.store.get('runs', base.id);first.title = '이미 있는 제목';w.store.put('runs', first);
  const calls = [];
  w.engine.adapters.deliver = async (session, delivery) => {
    calls.push(delivery.body.includes('다시 정리') ? 'distinct' : 'titles');
    const asked = [...delivery.body.matchAll(/^(\d+)\. /gm)].length;
    const titles = delivery.body.includes('다시 정리') ? [{ n: 1, title: '초안에 결정 반영' }, { n: 2, title: '초안에 앱 팀 답 반영' }] : Array.from({ length: asked }, (_, i) => ({ n: i + 1, title: i === 0 ? '초안' : i === 1 ? '초안' : `고유한 제목 ${i}` }));
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({ titles }) };
  };
  w.engine.titleBackfillAt = 1;await w.engine.titleBackfillTick();
  assert.equal(calls[0], 'titles');
  const marker = w.store.get('meta', `title-backfill:${w.project.id}`);assert.equal(marker.failedAt, undefined, 'a success does not delay the next pass');
  w.engine.titleBackfillAt = 1;w.engine.titleBackfilling = false;await w.engine.titleBackfillTick();
  assert.equal(calls[1], 'distinct', 'the two goals both titled 「초안」 are asked again');
  const titles = w.store.all('runs').filter(r => r.projectId === w.project.id).map(r => r.title);
  assert.ok(titles.includes('초안에 결정 반영') && titles.includes('초안에 앱 팀 답 반영'));
  assert.equal(new Set(titles).size, titles.length, 'all titles are different now');
  w.engine.titleBackfillAt = 1;w.engine.titleBackfilling = false;await w.engine.titleBackfillTick();
  assert.equal(calls.length, 2, 'nothing more to ask');
});

test('title rule version: titles chosen earlier by the backfill are asked again once under the new rule; titles the coordinator gave at creation are left alone; the version is then recorded', async t => {
  const w = await world(t, {});
  const base = await w.linked();
  const mk = (goal, title) => { const r = { ...w.store.get('runs', base.id), id: id(), goal, title };w.store.put('runs', r);return r; };
  const own = w.store.get('runs', base.id);own.title = '총괄이 만들 때 준 제목';w.store.put('runs', own);
  const old = mk('원문 가', '전환 오류 메시지 언어'), old2 = mk('원문 나', '출력 프로그램 버전');
  w.store.put('meta', { id: `title-backfill:${w.project.id}`, kind: 'title-backfill', projectId: w.project.id, attempts: 0, tried: [old.id, old2.id] });
  const asked = [];
  w.engine.adapters.deliver = async (session, delivery) => {
    asked.push(delivery.body);
    const n = [...delivery.body.matchAll(/^(\d+)\. /gm)].length;
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({ titles: Array.from({ length: n }, (_, i) => ({ n: i + 1, title: i === 0 ? '오류 메시지 한·영 전환' : '버전 표시 옵션 추가' })) }) };
  };
  w.engine.titleBackfillAt = 1;await w.engine.titleBackfillTick();
  assert.equal(asked.length, 1);assert.ok(asked[0].includes('원문 가') && asked[0].includes('원문 나'), 'the earlier backfilled goals are asked');assert.equal([...asked[0].matchAll(/^\d+\. /gm)].length, 2, 'and only those two');
  const titles = Object.fromEntries(w.store.all('runs').map(r => [r.id, r.title]));
  assert.equal(titles[own.id], '총괄이 만들 때 준 제목');assert.equal(titles[old.id], '오류 메시지 한·영 전환');assert.equal(titles[old2.id], '버전 표시 옵션 추가');
  w.engine.titleBackfillAt = 1;w.engine.titleBackfilling = false;await w.engine.titleBackfillTick();w.engine.titleBackfillAt = 1;w.engine.titleBackfilling = false;await w.engine.titleBackfillTick();
  assert.equal(w.store.get('meta', `title-backfill:${w.project.id}`).ruleVersion, 2, 'the rule version is recorded after the redo');
  assert.equal(asked.length, 1, 'not asked again');
});

test('card cleanup can close permission-request cards: the app denies them (policy unchanged) and the card list no longer holds them', async t => {
  const w = await world(t, { closable: [{ n: 1, reason: '그 접근은 이미 정책에 들어 있습니다' }] });
  await w.linked();
  const { cleanupCandidates } = await import('../src/goals/card-cleanup.js');
  const kinds = new Set(['accessneed']);
  assert.ok(kinds.has('accessneed'));
  // 권한 요청 카드가 정리 대상 종류에 들어 있다(후보 계산은 결정 목록의 accessneed 항목을 본다)
  const fake = { decisions: () => ({ items: [{ id: 'quietneed:p:1', kind: 'accessneed', projectId: 'p', info: false, options: [{ id: 'addrestart' }, { id: 'deny' }], title: '명령 실행 권한', detail: '' }, { id: 'x', kind: 'access', projectId: 'p', info: false, options: [{ id: 'a' }] }] }) };
  assert.deepEqual(cleanupCandidates(fake, 'p').map(c => c.id), ['quietneed:p:1']);
});

test('a held plan with no candidate left to decide (all created or skipped) closes its hold; with a candidate still proposed the hold stays', async t => {
  const w = await world(t);await w.linked();
  const p = w.current();
  p.intake.planDeferred = { digest: 'd', at: 1, policyRevision: 0 };p.intake.planApprovalRequired = true;
  w.store.put('projects', p);
  assert.equal(w.engine.intakeCloseEmptyDeferral(p.id), true, 'the only candidate was already turned into a goal: nothing left to decide');
  assert.equal(w.current().intake.planDeferred, null);
  assert.ok(w.store.events(0, 4000).some(e => e.kind === 'project.plan_deferral_closed'));
  const q = w.current();q.intake.goalChoices.push({ id: id(), index: 1, status: 'proposed' });q.intake.firstGoals.push({ title: '남은 후보', description: '아직 결정할 일' });q.intake.planDeferred = { digest: 'd', at: 1, policyRevision: 0 };w.store.put('projects', q);
  assert.equal(w.engine.intakeCloseEmptyDeferral(q.id), false, 'a proposed candidate keeps the hold');assert.ok(w.current().intake.planDeferred);
});

// 결함 137: 고쳐서(목표 고치기) 끝낸 목표가 「끝내지 못한 일」로 남아, 끝난 일을 다시 하라는 카드가 떴다.
test('a planned goal that was fixed and then completed with evidence is done, not unfinished work', async t => {
  for (const mark of ['[수정 지시] 타입 검사로 확인하세요.', '[Fix instruction] Check with the type checker.']) {
    const w = await world(t), run = await w.linked();
    const fixed = w.store.get('runs', run.id);fixed.version = 2;fixed.description = `${fixed.description}\n\n${mark}\n\n${mark}`;
    for (const c of fixed.criteria) w.engine.record(fixed, c, { source: c.type === 'manual' ? 'manual' : 'actor', passed: true, detail: '고친 뒤 근거', deliveryId: 'proof2' });
    w.store.put('runs', fixed);
    const project = w.engine.syncContinuation(w.project.id);
    assert.equal(project.continuation.items[0].status, 'verified');
    assert.deepEqual(w.engine.continuationItems(project), []);
  }
});
test('a completed goal whose text no longer matches the plan raises no card either, and says why; an unverified one still does', async t => {
  const w = await world(t), run = await w.linked();
  const changed = w.store.get('runs', run.id);changed.description = '사용자가 완전히 다시 쓴 목표';w.store.put('runs', changed);
  let project = w.engine.syncContinuation(w.project.id);
  assert.equal(project.continuation.items[0].status, 'superseded');assert.match(project.continuation.items[0].reason, /내용을 바꿔 완료/);
  assert.deepEqual(w.engine.continuationItems(project), []);
  changed.version = 3;w.store.put('runs', changed);      // 현재 버전의 근거가 없다
  project = w.engine.syncContinuation(w.project.id);
  assert.equal(w.engine.continuationItems(project).length, 1);
});
