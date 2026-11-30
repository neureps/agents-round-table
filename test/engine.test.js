import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { verify, criteria } from '../src/goals/verifiers.js';
import { id, hash } from '../src/core/util.js';
import { validResultIntegrity } from '../src/agents/result-integrity.js';
import { buildReviewPacket } from '../src/relay/review-packet.js';
import { validDetailIntegrity } from '../src/goals/detail-integrity.js';
import { runSummary } from '../src/web/state-summary.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';

function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};}
async function fixture(t, { deliver, verifier, now }={}) {
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-한글 ')));
  const store=new Store();let calls=[];
  const adapters=new CliAdapters();adapters.deliver=async(s,d,opts)=>{calls.push({session:s,delivery:d});return deliver?deliver(s,d,opts):{status:'succeeded',nativeId:s.nativeId||id(),result:'done'};};
  const engine=new Engine(store,{adapters,verifier,now});
  const session=await engine.createSession({provider:'codex',cwd,mode:'workspace-write'});
  t.after(async()=>{await engine.shutdown();store.close();});
  const create=options=>engine.createRun({sessionId:session.id,decisionFlow:false,goal:'Small local task',criteria:[{label:'proof',type:'file',path:'proof.txt'}],...options});
  const cycle=async()=>{await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise));};
  return{cwd,store,engine,session,calls,create,cycle};
}


test('real file/command verification drives failure → same session follow-up → completion',async t=>{
  let cwd,count=0;
  const f=await fixture(t,{deliver:async s=>{await writeFile(path.join(cwd,'proof.txt'),++count===1?'first':'first second');return{status:'succeeded',nativeId:s.nativeId||id(),result:'I am finished'};}});cwd=f.cwd;
  const r=await f.create({criteria:[{label:'artifact',type:'file',path:'proof.txt',contains:'second'},{label:'command',type:'command',command:process.execPath,args:['-e',"if(!require('fs').readFileSync('proof.txt','utf8').includes('second'))process.exit(1)"]}]});
  f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'ready');
  assert.equal(f.engine.run(r.id).criteria[0].status,'failed');await f.cycle();
  const result=f.engine.run(r.id);assert.equal(result.status,'completed');assert.equal(result.iteration,2);assert.equal(result.criteria[0].evidence.length,2);
  assert.equal(f.calls[0].session.id,f.calls[1].session.id);assert.equal(f.calls[1].session.nativeId,f.engine.session(f.session.id).nativeId);
  assert.match(f.calls[1].delivery.body,/최근 검증/);assert.equal(f.store.all('deliveries')[1].inReplyTo,f.store.all('deliveries')[0].id);
  await f.cycle();assert.equal(f.calls.length,2);
});

test('dashboard snapshots, paused timers, probe-free engine state never call the model',async t=>{
  const f=await fixture(t);await f.create();for(let n=0;n<20;n++){f.store.all('runs');f.store.events();await f.cycle();}assert.equal(f.calls.length,0);
});

test('finish preserves a valid managed result proof only when the stored full body still matches',async t=>{
  const f=await fixture(t),run=await f.create({criteria:[{type:'manual',label:'검토'}]});
  const s=f.engine.session(f.session.id);Object.assign(s,{interface:'app',transport:'managed',connection:'app-server'});f.store.put('sessions',s);
  const emit=(body,proofBody=body)=>{
    const delivery=f.store.transaction(()=>f.engine.enqueue(f.engine.run(run.id),s.id,'work'));
    const turnId=id(),proof={schemaVersion:1,provider:'codex',transport:'managed-app-server',deliveryId:delivery.id,turnId,
      terminal:'turn/completed',bodyHash:hash(proofBody),utf8Bytes:Buffer.byteLength(proofBody),charLength:proofBody.length};
    f.engine.finish(delivery.id,{status:'succeeded',result:body,remoteTurnId:turnId,authSource:'chatgpt-app-server',resultIntegrity:proof});
    return f.store.get('deliveries',delivery.id);
  };
  const good=emit('한글 ✅');assert.equal(validResultIntegrity(good),true);
  const bad=emit('변경됨','원래 본문');assert.equal(bad.resultIntegrity,undefined);
  const truncated=emit('가'.repeat(48001));assert.equal(truncated.resultIntegrity,undefined);
});

test('standard actor plus manual goal shares the complete recorded reason only with its integrity proof',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',nativeId:id(),result:JSON.stringify({criteria:[{id:'c1',passed:true,reason:'검증 근거'}]})})});
  const project=f.engine.createProject({name:'P'}),run=await f.create({projectId:project.id,criteria:[{type:'actor',label:'검토'},{type:'manual',label:'확인'}]});
  f.engine.change(run.id,'resume');await f.cycle();const current=f.engine.run(run.id),delivery=f.store.get('deliveries',current.lastDeliveryId);
  assert.equal(current.status,'awaiting_user');assert.ok(current.criteria[0].evidence[0].detail);
  delivery.remoteTurnId=id();delivery.resultIntegrity={schemaVersion:1,provider:'codex',transport:'managed-app-server',deliveryId:delivery.id,
    turnId:delivery.remoteTurnId,terminal:'turn/completed',bodyHash:hash(delivery.result),utf8Bytes:Buffer.byteLength(delivery.result),charLength:delivery.result.length};
  const binding={sourceNodeId:id(),hubNodeId:id(),projectId:project.id,grantId:id(),grantRevision:1,joinRequestId:id(),publicAudience:false};
  const packet=buildReviewPacket({binding,run:current,delivery,criterionId:'c2',authorize:()=>true});
  assert.equal(packet.criteria[0].evidence[0].detail,'검증 근거');
  delete current.criteria[0].evidence[0].detailIntegrity;
  assert.throws(()=>buildReviewPacket({binding,run:current,delivery,criterionId:'c2',authorize:()=>true}),/검증 근거의 전체/);
});

test('overlong actor reasons are truncated locally but never receive a completeness proof',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',nativeId:id(),result:JSON.stringify({criteria:[{id:'c1',passed:true,reason:'가'.repeat(8001)}]})})});
  const project=f.engine.createProject({name:'P'}),run=await f.create({projectId:project.id,criteria:[{type:'actor',label:'검토'},{type:'manual',label:'확인'}]});
  f.engine.change(run.id,'resume');await f.cycle();const current=f.engine.run(run.id),delivery=f.store.get('deliveries',current.lastDeliveryId);
  assert.equal(current.criteria[0].evidence[0].detail.length,8000);assert.equal(current.criteria[0].evidence[0].detailIntegrity,undefined);
  delivery.remoteTurnId=id();delivery.resultIntegrity={schemaVersion:1,provider:'codex',transport:'managed-app-server',deliveryId:delivery.id,
    turnId:delivery.remoteTurnId,terminal:'turn/completed',bodyHash:hash(delivery.result),utf8Bytes:Buffer.byteLength(delivery.result),charLength:delivery.result.length};
  const binding={sourceNodeId:id(),hubNodeId:id(),projectId:project.id,grantId:id(),grantRevision:1,joinRequestId:id(),publicAudience:false};
  assert.throws(()=>buildReviewPacket({binding,run:current,delivery,criterionId:'c2',authorize:()=>true}),/검증 근거의 전체/);
});

test('same session title is never used to address another session',async t=>{
  const f=await fixture(t);const other=await f.engine.createSession({provider:'codex',cwd:f.cwd,name:f.session.name});
  const r=await f.create({criteria:[{label:'manual',type:'manual'}]});f.engine.change(r.id,'resume');await f.cycle();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].session.id,f.session.id);assert.notEqual(f.calls[0].session.id,other.id);
});

test('one active goal per actor; messages are idempotent only for identical bytes and binding',async t=>{
  const f=await fixture(t);const r=await f.create();await assert.rejects(()=>f.create(),/이미/);
  f.store.transaction(()=>{const d=f.engine.enqueue(r,f.session.id,'work','message-1','one');assert.equal(f.engine.enqueue(r,f.session.id,'work','message-1','one').id,d.id);assert.throws(()=>f.engine.enqueue(r,f.session.id,'work','message-1','two'),/내용/);});
  assert.equal(f.store.all('deliveries').length,1);
});

test('pause retains result; resume verifies saved output without another model request',async t=>{
  const gate=deferred();let entered=deferred();
  const f=await fixture(t,{deliver:async()=>{entered.resolve();await gate.promise;await writeFile(path.join(f.cwd,'proof.txt'),'proof');return{status:'succeeded',nativeId:id(),result:'saved'};}});
  const r=await f.create();f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;f.engine.change(r.id,'pause');gate.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  assert.equal(f.engine.run(r.id).status,'paused');assert.equal(f.store.all('deliveries')[0].result,'saved');assert.equal(f.engine.run(r.id).criteria[0].evidence.length,0);
  f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'completed');assert.equal(f.calls.length,1);
});

test('stop aborts owned in-flight job, records uncertainty, never revives cancelled goal',async t=>{
  const entered=deferred();
  const f=await fixture(t,{deliver:async(s,d,{signal})=>{entered.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return{status:'uncertain',reason:'cancelled'};}});
  const r=await f.create();f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;f.engine.change(r.id,'stop');await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  assert.equal(f.engine.run(r.id).status,'cancelled');const d=f.store.all('deliveries')[0];assert.equal(d.status,'uncertain');
  f.engine.reconcile(d.id,'abandon','Provider history inspected');assert.equal(f.engine.run(r.id).status,'cancelled');assert.throws(()=>f.engine.change(r.id,'resume'),/종료/);
  await f.cycle();assert.equal(f.calls.length,1);
});

test('queued request is cancelled before stop, without dispatch',async t=>{
  const f=await fixture(t);const r=await f.create();f.engine.change(r.id,'resume');f.store.transaction(()=>f.engine.enqueue(f.engine.run(r.id),f.session.id,'work'));f.engine.change(r.id,'stop');await f.cycle();assert.equal(f.calls.length,0);assert.equal(f.store.all('deliveries')[0].status,'cancelled');
});

test('late/stale results cannot update revised goal evidence',async t=>{
  const gate=deferred(), verifying=deferred();
  const f=await fixture(t,{verifier:async()=>{verifying.resolve();await gate.promise;return{passed:true,source:'file',detail:'old'};}});
  const r=await f.create();f.engine.change(r.id,'resume');await f.engine.tick();await verifying.promise;
  f.store.transaction(()=>{const current=f.engine.run(r.id);current.version++;current.criteria[0].label='new criterion';f.store.put('runs',current);});
  gate.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));assert.equal(f.engine.run(r.id).criteria[0].evidence.length,0);assert.ok(f.store.events().some(e=>e.kind==='result.stale'));
});

test('goal revision keeps cumulative iterations/time budget and invalidates queued work',async t=>{
  const f=await fixture(t);const r=await f.create({maxNoProgress:5,maxIterations:4});f.engine.change(r.id,'resume');await f.cycle();f.engine.change(r.id,'pause');
  const before=f.engine.run(r.id);await f.engine.revise(r.id,{goal:'Changed',criteria:[{label:'new',type:'manual'}]});const after=f.engine.run(r.id);
  assert.equal(after.version,2);assert.equal(after.iteration,1);assert.equal(after.startedAt,before.startedAt);assert.equal(after.history[0].version,1);assert.equal(after.criteria[0].evidence.length,0);
});

test('no-progress bound stops repeated verified failures despite completion claims',async t=>{
  const f=await fixture(t);const r=await f.create();f.engine.change(r.id,'resume');await f.cycle();await f.cycle();assert.equal(f.engine.run(r.id).status,'blocked');assert.match(f.engine.run(r.id).reason,/진척 없음/);await f.cycle();assert.equal(f.calls.length,2);
});

test('iteration and overall request limits terminate failed runs',async t=>{
  const f=await fixture(t);const r=await f.create({maxIterations:1,maxNoProgress:5});f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'limit_reached');assert.equal(f.calls.length,1);
});

test('time limit counts working time only: a user pause is excluded and the remaining time is kept',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');
  now+=20000;f.engine.change(r.id,'pause');assert.equal(f.engine.run(r.id).pausedAt,now);
  now+=2*3600000;assert.equal(f.engine.elapsed(f.engine.run(r.id)),20000,'the open interval is frozen');
  f.engine.change(r.id,'resume');const run=f.engine.run(r.id);
  assert.equal(run.pausedMs,2*3600000);assert.equal(run.pausedAt,null);assert.equal(f.engine.elapsed(run),20000);
  await f.engine.tick();assert.notEqual(f.engine.run(r.id).status,'limit_reached');
  now+=39999;assert.equal(f.engine.elapsed(f.engine.run(r.id)),59999);
  now+=1;await f.engine.tick();assert.equal(f.engine.run(r.id).status,'limit_reached');assert.equal(f.calls.length,0);
});

test('strict report policy separates agent self-assessment from machine evidence',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',nativeId:id(),result:JSON.stringify({criteria:[{id:'c1',passed:true,reason:'Self assessed'},{id:'c2',passed:true,reason:'Agent tries to pass missing file'}]})})});
  const r=await f.create({criteria:[{type:'actor',label:'Qualitative'},{type:'file',label:'Machine',path:'missing'}],maxIterations:1});f.engine.change(r.id,'resume');await f.cycle();const current=f.engine.run(r.id);assert.equal(current.criteria[0].evidence[0].source,'actor');assert.equal(current.criteria[0].status,'passed');assert.equal(current.criteria[1].status,'failed');assert.equal(current.status,'limit_reached');
});

test('manual criteria retain denominator, need a reason only to reject, and wake no extra turn',async t=>{
  const f=await fixture(t);await writeFile(path.join(f.cwd,'proof.txt'),'ready');const r=await f.create({criteria:[{type:'file',label:'Artifact',path:'proof.txt'},{type:'manual',label:'Human check'}]});
  f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.equal(f.engine.run(r.id).criteria.length,2);
  assert.throws(()=>f.engine.manual(r.id,'c2',false,''),/확인 근거/,'a rejection still needs a reason');
  assert.throws(()=>f.engine.manual(r.id,'c2',false,'   '),/확인 근거/);
  f.engine.manual(r.id,'c2',true,'',f.engine.run(r.id).lastDeliveryId);assert.equal(f.engine.run(r.id).status,'completed','an approval needs no reason');
  const evidence=f.engine.run(r.id).criteria[1].evidence.at(-1);
  assert.equal(evidence.detail,'사용자가 결과를 확인하고 승인했습니다.');assert.equal(evidence.detailIntegrity.kind,'default');
  assert.equal(validDetailIntegrity(evidence,'c2'),true);await f.cycle();assert.equal(f.calls.length,1);
});

test('reviewer has separate identity, read-only scope, policy sources, and shared message cap',async t=>{
  const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:s.nativeId||id(),result:d.kind==='review'?JSON.stringify({criteria:[{id:'c2',passed:true,reason:'Verified review'},{id:'c1',passed:false,reason:'cannot replace actor verdict'}],feedback:'Evidence accepted'}):JSON.stringify({criteria:[{id:'c1',passed:true,reason:'Actor assessment'}]})})});
  const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
  const r=await f.create({reviewerId:reviewer.id,criteria:[{type:'actor',label:'Actor criterion'},{type:'reviewer',label:'Review criterion'}]});f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'waiting_review');await f.cycle();
  const current=f.engine.run(r.id);assert.equal(current.status,'completed');assert.equal(current.messages,2);assert.equal(current.iteration,1);assert.equal(f.calls[1].session.id,reviewer.id);assert.equal(f.calls[1].session.mode,'read-only');assert.equal(current.criteria[0].status,'passed');assert.equal(current.criteria[1].evidence[0].source,'reviewer');
  assert.equal(validDetailIntegrity(current.criteria[1].evidence[0],'c2'),true);
});

test('labelled command evidence with one JSON actor verdict dispatches independent review', async t => {
  const verdict = JSON.stringify({ criteria: [{ id: 'c1', passed: true, reason: 'Output verified' }] });
  const evidence = ['python3 hello.py Alice', 'Hello World! Alice', 'python3 call_hello.py', 'Hello World! Bulbasaur\nHello World! Charmander\nHello World! Squirtle']
    .map(value => '```text\n' + value + '\n```').join('\n');
  const f = await fixture(t, { deliver: async (s, d) => ({ status: 'succeeded', nativeId: s.nativeId || id(), result: d.kind === 'review' ? JSON.stringify({ criteria: [] }) : evidence + '\n```json\n' + verdict + '\n```' }) });
  const reviewer = await f.engine.createSession({ provider: 'claude', cwd: f.cwd, mode: 'read-only' });
  const r = await f.create({ reviewerId: reviewer.id, criteria: [{ type: 'actor', label: 'Actor criterion' }, { type: 'manual', label: 'Human confirmation' }] });
  f.engine.change(r.id, 'resume'); await f.cycle();
  assert.equal(f.engine.run(r.id).criteria[0].status, 'passed');
  assert.equal(f.engine.run(r.id).status, 'waiting_review');
  assert.equal(f.store.all('deliveries').filter(d => d.kind === 'review').length, 1);
});

test('reviewer must be separate and read-only: a writing session is refused for a new goal with 400, a read-only one is accepted',async t=>{
  const f=await fixture(t);await assert.rejects(()=>f.create({reviewerId:f.session.id}),/리뷰/);
  const writing=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'workspace-write'});
  await assert.rejects(()=>f.create({reviewerId:writing.id}),error=>error.status===400&&/^리뷰는 읽기 전용입니다/.test(error.message));
  assert.equal(f.engine.session(writing.id).mode,'workspace-write','the stored session is not changed');
  const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
    assert.equal((await f.create({reviewerId:reviewer.id})).reviewerId,reviewer.id);
});

test('nudge collapses missed intervals; supervisor wins the same lane; completed run stays asleep',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const r=await f.create({autoContinue:false,maxNoProgress:5,nudge:{enabled:true,intervalMinutes:1,maxSends:2,expiryMinutes:30}});
  f.engine.change(r.id,'resume');now+=180000;await f.cycle();assert.equal(f.calls.length,1);assert.equal(f.engine.run(r.id).nudge.sends,0);assert.equal(f.engine.run(r.id).status,'monitoring');
  now+=180000;await f.cycle();assert.equal(f.calls.length,2);assert.equal(f.calls[1].delivery.kind,'nudge');assert.equal(f.engine.run(r.id).nudge.sends,1);
  const current=f.engine.run(r.id);current.status='completed';f.store.put('runs',current);now+=180000;await f.cycle();assert.equal(f.calls.length,2);
});

test('busy, unknown, permission-required and paused states never receive nudge',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const r=await f.create({nudge:{enabled:true,intervalMinutes:1}});let current=f.engine.run(r.id);current.status='monitoring';current.startedAt=now;f.store.put('runs',current);
  for(const state of ['working','unknown','approval_required','disconnected']){const s=f.engine.session(f.session.id);s.state=state;f.store.put('sessions',s);now+=60001;await f.cycle();}
  assert.equal(f.calls.length,0);assert.equal(f.engine.run(r.id).nudge.sends,0);
});

test('uncertain is never retried or nudged and prevents rebind/resume until reconciled',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'uncertain',reason:'timeout after spawn'})});const r=await f.create({nudge:{enabled:true,intervalMinutes:1}});f.engine.change(r.id,'resume');await f.cycle();for(let i=0;i<5;i++)await f.cycle();assert.equal(f.calls.length,1);assert.equal(f.engine.run(r.id).status,'blocked');assert.throws(()=>f.engine.change(r.id,'resume'),/불확실/);await assert.rejects(()=>f.engine.reconnect(f.session.id),/불확실/);
});

test('mailbox one-time registration expires, binds exact cwd/UUID, and isolates helper credentials',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const entry=await f.engine.mailboxSession({provider:'claude',cwd:f.cwd});
  await assert.rejects(()=>f.engine.register({code:entry.code,nativeId:id(),cwd:os.homedir()}),/불일치/);
  const registered=await f.engine.register({code:entry.code,nativeId:id(),cwd:f.cwd});assert.equal(registered.identitySource,'self_report');
  await assert.rejects(()=>f.engine.register({code:entry.code,nativeId:id(),cwd:f.cwd}),/사용/);
  const r=await f.engine.createRun({sessionId:entry.session.id,goal:'Manual mailbox',criteria:[{label:'human',type:'manual'}]});f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.calls.length,0);
  const messages=f.engine.mailboxRead(registered.token);assert.equal(messages.length,1);assert.equal(messages[0].sessionId,entry.session.id);
  assert.throws(()=>f.engine.mailboxRead('wrong'),/자격/);await assert.rejects(()=>f.engine.mailboxReply(registered.token,'wrong','x'),/연결/);
  await f.engine.mailboxReply(registered.token,messages[0].id,'done');assert.equal(f.engine.run(r.id).status,'awaiting_user');
  await assert.rejects(()=>f.engine.mailboxReply(registered.token,messages[0].id,'again'),/회신/);
  const next=f.engine.invite({sessionId:entry.session.id});now+=300001;await assert.rejects(()=>f.engine.register({code:next.code,nativeId:id(),cwd:f.cwd}),/만료/);
});

test('mailbox binds mandatory handoff to one stable body and refuses changed specifications',async t=>{
  const f=await fixture(t),project=f.engine.createProject({name:'합성 인계'});
  project.intake={spec:{outcome:'합성 결과'},questions:[],revision:1};f.store.put('projects',project);
  const entry=await f.engine.mailboxSession({provider:'claude',cwd:f.cwd});
  const registered=await f.engine.register({code:entry.code,nativeId:id(),cwd:f.cwd});
  const run=await f.engine.createRun({projectId:project.id,sessionId:entry.session.id,goal:'메일박스',criteria:[{label:'확인',type:'manual'}]});
  f.engine.change(run.id,'resume');await f.cycle();
  const paused=f.engine.run(run.id),previousStatus=paused.status;paused.status='pausing';f.store.put('runs',paused);
  assert.throws(()=>f.engine.mailboxRead(registered.token),/현재 목표/);
  assert.equal(f.store.all('deliveries').find(d=>d.runId===run.id).mailboxExposure,undefined);
  paused.status=previousStatus;f.store.put('runs',paused);
  const first=f.engine.mailboxRead(registered.token)[0],second=f.engine.mailboxRead(registered.token)[0];
  assert.match(first.body,/필수 프로젝트 인계/);assert.equal(first.body,second.body);assert.equal(first.handoffManifest,undefined);
  const stored=f.store.get('deliveries',first.id);assert.equal(stored.handoffManifest.status,'exposed');assert.equal(stored.handoffManifest.finalSentHash,hash(first.body));
  const changed=f.store.get('projects',project.id);changed.intake.spec.outcome='바뀐 사양';f.store.put('projects',changed);
  assert.throws(()=>f.engine.mailboxRead(registered.token),/변경됐습니다/);
});
test('project pause releases unread mailbox delivery and resume prepares a fresh request',async t=>{
  const f=await fixture(t),project=f.engine.createProject({name:'pause mailbox'}),entry=await f.engine.mailboxSession({provider:'claude',cwd:f.cwd});
  const registered=await f.engine.register({code:entry.code,nativeId:id(),cwd:f.cwd});
  const run=await f.engine.createRun({projectId:project.id,sessionId:entry.session.id,goal:'mailbox',criteria:[{label:'manual',type:'manual'}]});
  f.engine.change(run.id,'resume');await f.cycle();const before=f.store.where('deliveries','runId',run.id)[0];
  assert.equal(before.status,'running');f.engine.pauseProject(project.id);
  assert.equal(f.engine.run(run.id).status,'paused');assert.equal(f.store.get('deliveries',before.id).status,'not_sent');
  assert.equal(f.engine.session(entry.session.id).state,'idle');assert.deepEqual(f.engine.mailboxRead(registered.token),[]);
  f.engine.resumeProject(project.id);await f.cycle();const after=f.engine.mailboxRead(registered.token);
  assert.equal(after.length,1);assert.notEqual(after[0].id,before.id);assert.match(after[0].body,/필수 프로젝트 인계/);
});

test('graceful shutdown finishes current validation and starts no follow-up/review/nudge',async t=>{
  const gate=deferred(), entered=deferred();const f=await fixture(t,{deliver:async()=>{entered.resolve();await gate.promise;return{status:'succeeded',nativeId:id(),result:'done'};}});
  const r=await f.create({maxNoProgress:5});f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;f.engine.beginShutdown('wait');const wait=f.engine.shutdown('wait');gate.resolve();await wait;
  assert.equal(f.engine.run(r.id).status,'paused');assert.equal(f.engine.run(r.id).criteria[0].evidence.length,1);assert.equal(f.calls.length,1);assert.equal(f.store.all('deliveries')[0].status,'succeeded');assert.equal(f.store.events().at(-1).kind,'program.stopped');
  assert.throws(()=>f.engine.change(r.id,'resume'),/종료/);
});

test('single lane claim persists before adapter executes, under simultaneous ticks',async t=>{
  const gate=deferred(), entered=deferred();const f=await fixture(t,{deliver:async(s,d)=>{assert.equal(f.store.get('deliveries',d.id).status,'claimed');assert.equal(f.store.get('deliveries',d.id).attempts.length,1);entered.resolve();await gate.promise;return{status:'succeeded',nativeId:id(),result:'done'};}});
  const r=await f.create();f.engine.change(r.id,'resume');await Promise.all([f.engine.tick(),f.engine.tick(),f.engine.tick()]);await entered.promise;assert.equal(f.calls.length,1);gate.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
});

test('SQLite rollback publishes no events; persisted crash recovery blocks ambiguous claims',async t=>{
  const f=await fixture(t);let published=0;f.store.on('event',()=>published++);assert.throws(()=>f.store.transaction(()=>{f.store.event('rolled-back',{});throw Error('abort');}));assert.equal(published,0);assert.ok(!f.store.events().some(e=>e.kind==='rolled-back'));
  const filename=path.join(f.cwd,'crash.sqlite');
  const script=`import {Store} from './src/core/store.js';const s=new Store(process.argv[1]);s.put('sessions',{id:'s',instance:'old',state:'working'});s.put('runs',{id:'r',status:'waiting_result'});s.put('deliveries',{id:'d',runId:'r',sessionId:'s',status:'claimed',attempts:[{}]});s.put('deliveries',{id:'q',runId:'r',sessionId:'s',status:'queued'});process.exit(9);`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,filename],{cwd:process.cwd()});assert.equal(child.status,9);
  const recovered=new Store(filename);recovered.recover();assert.equal(recovered.get('deliveries','d').status,'uncertain');assert.equal(recovered.get('deliveries','q').status,'waiting_for_binding');assert.equal(recovered.get('runs','r').status,'paused');assert.notEqual(recovered.get('sessions','s').instance,'old');recovered.close();
});

test('file verifier refuses parent escape, escaping symlink and overlarge contents; numeric zero supported',async t=>{
  const f=await fixture(t);assert.throws(()=>criteria([{type:'file',label:'bad',path:'../x'}]),/상대 경로/);
  await symlink(os.homedir(),path.join(f.cwd,'escape'),process.platform==='win32'?'junction':'dir');const escaped=await verify({type:'file',path:'escape/.zshrc'},f.cwd);assert.equal(escaped.passed,false);
  await writeFile(path.join(f.cwd,'large'),Buffer.alloc(2*1024*1024+1));assert.equal((await verify({type:'file',path:'large'},f.cwd)).passed,false);
  const zero=await verify({type:'numeric',command:process.execPath,args:['-e','console.log(0)'],timeoutMs:1000,operator:'==',target:0},f.cwd);assert.equal(zero.passed,true);assert.equal(zero.value,0);
});

test('cwd symlink alias canonicalized; nonabsolute paths rejected; provider UUID cannot conflict',async t=>{
  const f=await fixture(t);const alias=path.join(f.cwd,'alias');await mkdir(path.join(f.cwd,'child'));await symlink(path.join(f.cwd,'child'),alias,process.platform==='win32'?'junction':'dir');const s=await f.engine.createSession({provider:'claude',cwd:alias});assert.equal(s.cwd,path.join(f.cwd,'child'));
  await assert.rejects(()=>f.engine.createSession({provider:'codex',cwd:'.'}),/절대/);
  const m=await f.engine.mailboxSession({provider:'codex',cwd:f.cwd});const native=id();const existing=f.engine.session(f.session.id);existing.nativeId=native;f.store.put('sessions',existing);await assert.rejects(()=>f.engine.register({code:m.code,nativeId:native,cwd:f.cwd}),/이미/);
});

test('saved final-iteration result can be verified after pause without expanding call budget',async t=>{
  const gate=deferred(),entered=deferred();const f=await fixture(t,{deliver:async()=>{entered.resolve();await gate.promise;await writeFile(path.join(f.cwd,'proof.txt'),'ready');return{status:'succeeded',nativeId:id(),result:'ready'};}});const r=await f.create({maxIterations:1});f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;f.engine.change(r.id,'pause');gate.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'completed');assert.equal(f.calls.length,1);
});

test('numeric progress towards target prevents false stagnation without passing unmet criterion',async t=>{
  let value=0;const f=await fixture(t,{verifier:async()=>({source:'numeric',passed:value>=3,value:++value,detail:`observed ${value}`})});const r=await f.create({criteria:[{type:'numeric',label:'metric',command:'node',args:[],target:4,operator:'>='}],maxIterations:5,maxNoProgress:2});f.engine.change(r.id,'resume');await f.cycle();await f.cycle();await f.cycle();assert.equal(f.engine.run(r.id).noProgress,0);assert.equal(f.engine.run(r.id).criteria[0].status,'failed');await f.cycle();assert.equal(f.engine.run(r.id).status,'completed');
});

test('review policy is enforced when message budget prevents review',async t=>{
  const f=await fixture(t);await writeFile(path.join(f.cwd,'proof.txt'),'ready');const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});const r=await f.create({reviewerId:reviewer.id,maxMessages:1});f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'limit_reached');assert.match(f.engine.run(r.id).reason,/리뷰/);assert.equal(f.calls.length,1);
});

test('shutdown before review saves pending review; restart of work requests review without rerunning actor',async t=>{
  const gate=deferred(),entered=deferred();const f=await fixture(t,{deliver:async(s,d)=>{if(d.kind==='work'){entered.resolve();await gate.promise;}return{status:'succeeded',nativeId:s.nativeId||id(),result:'reviewed'};}});await writeFile(path.join(f.cwd,'proof.txt'),'ready');const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});const r=await f.create({reviewerId:reviewer.id});f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;f.engine.beginShutdown('wait');gate.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));assert.equal(f.engine.run(r.id).status,'paused');assert.equal(f.engine.run(r.id).reviewPending,true);
  // Simulate a restored, explicitly reconnected engine; runtime ownership stays in the fixture.
  f.engine.draining=false;f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.calls.length,2);assert.equal(f.calls[1].delivery.kind,'review');assert.equal(f.engine.run(r.id).status,'completed');
});

test('external verifier exception blocks while saved response remains reusable',async t=>{
  let fails=true;const f=await fixture(t,{verifier:async()=>{if(fails)throw Error('verifier failed');return{passed:true,source:'file',detail:'verified'};}});const r=await f.create();f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'blocked');assert.equal(f.store.all('deliveries')[0].status,'succeeded');fails=false;f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'completed');assert.equal(f.calls.length,1);
});

test('registration generation invalidates unused older invites after one successful registration',async t=>{
  const f=await fixture(t);const mailbox=await f.engine.mailboxSession({provider:'codex',cwd:f.cwd,interface:'app'});const second=f.engine.invite({sessionId:mailbox.session.id});await f.engine.register({code:mailbox.code,nativeId:id(),cwd:f.cwd});await assert.rejects(()=>f.engine.register({code:second.code,nativeId:id(),cwd:f.cwd}),/세대/);assert.equal(f.engine.session(mailbox.session.id).interface,'app');
});

test('restored human-confirmation wait rechecks stored result without a fresh agent call',async t=>{
  const f=await fixture(t);await writeFile(path.join(f.cwd,'proof.txt'),'ready');const r=await f.create({criteria:[{type:'file',label:'artifact',path:'proof.txt'},{type:'manual',label:'human'}]});f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'awaiting_user');f.store.recover();await f.engine.reconnect(f.session.id);f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.equal(f.calls.length,1);
});

test('human rejection requests a bounded correction then waits for a fresh human verdict',async t=>{
  const f=await fixture(t);
  const r=await f.create({criteria:[{type:'manual',label:'Human acceptance'}]});
  assert.throws(()=>f.engine.manual(r.id,'c1',true,'too early',f.engine.run(r.id).lastDeliveryId),/수집/);
  f.engine.change(r.id,'resume');
  await f.cycle();
  f.engine.manual(r.id,'c1',false,'Please fix the layout');
  assert.equal(f.engine.run(r.id).status,'ready');
  await f.cycle();
  assert.equal(f.calls.length,2);
  assert.match(f.calls[1].delivery.body,/Please fix the layout/);
  assert.equal(f.engine.run(r.id).status,'awaiting_user');
  assert.equal(f.engine.run(r.id).criteria[0].status,'pending');
  f.engine.manual(r.id,'c1',true,'Now accepted',f.engine.run(r.id).lastDeliveryId);
  assert.equal(f.engine.run(r.id).status,'completed');
  
});

test('follow-up prompt sends unmet evidence and omits unchanged passed command/log',async t=>{
  const f=await fixture(t);const r=await f.create({criteria:[{type:'command',label:'already passed',command:'node',args:['SENSITIVE_UNNEEDED_LOG']},{type:'file',label:'remaining',path:'missing'}]});r.criteria[0].status='passed';r.criteria[0].evidence=[{detail:'SENSITIVE_UNNEEDED_LOG'}];const message=f.engine.prompt(r,'work');assert.ok(!message.includes('SENSITIVE_UNNEEDED_LOG'));assert.match(message,/remaining/);assert.match(f.engine.prompt(r,'review'),/already passed/);
});


test('a legacy writing reviewer is sent read-only, and file changes it makes anyway are reverified before completion', async t => {
  const modes = [];
  const f = await fixture(t, { deliver: async (s, d) => {
    modes.push([d.kind, s.mode]);
    await writeFile(path.join(s.cwd, 'proof.txt'), d.kind === 'review' ? 'broken by review' : 'ready');
    return { status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify({ criteria: [{ id: 'c2', passed: true, reason: 'review says done' }] }) };
  } });
  const reviewer = await f.engine.createSession({ provider: 'claude', cwd: f.cwd, mode: 'read-only' });
  const run = await f.create({ reviewerId: reviewer.id, criteria: [{ type: 'file', label: 'proof', path: 'proof.txt', contains: 'ready' }, { type: 'reviewer', label: 'review' }] });
  f.store.put('sessions', { ...f.engine.session(reviewer.id), mode: 'workspace-write', role: 'reviewer' });
    // data written before the rule: a writing reviewer
  f.engine.change(run.id, 'resume'); await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'waiting_review'); await f.cycle();
  const result = f.engine.run(run.id);
  assert.equal(result.criteria[0].status, 'failed');
  assert.equal(result.criteria[0].evidence.length, 2);
  assert.notEqual(result.status, 'completed');
  assert.ok(modes.some(([kind]) => kind === 'review'), 'a review request was sent');
  assert.deepEqual(modes.filter(([kind]) => kind === 'review').map(([, mode]) => mode), ['read-only'], 'the reviewer was sent read-only, whatever is stored');
  assert.equal(f.engine.session(reviewer.id).mode, 'workspace-write', 'the stored session is not changed');
});

test('restored app reply reaches review before manual sign-off without repeating work', async t => {
  const f = await fixture(t, { deliver: async (s, d) => d.kind === 'review'
    ? { status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify({ criteria: [{ id: 'c2', passed: true, reason: 'Independent verification passed' }] }) }
    : { status: 'uncertain', nativeId: s.requestedId, reason: 'Old collector rejected a final reply' } });
  const actor = f.engine.session(f.session.id); actor.interface = 'app'; f.store.put('sessions', actor);
  const reviewer = await f.engine.createSession({ provider: 'claude', cwd: f.cwd, mode: 'read-only' });
  await writeFile(path.join(f.cwd, 'proof.txt'), 'ready');
  const run = await f.create({ reviewerId: reviewer.id, reviewPolicy: 'completion', criteria: [
    { type: 'file', label: 'proof', path: 'proof.txt' }, { type: 'reviewer', label: 'reviewed' }, { type: 'manual', label: 'Sign off after review' }
  ] });
  f.engine.change(run.id, 'resume'); await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'blocked');
  const delivery = f.store.all('deliveries')[0]; let reads = 0;
  f.engine.adapters.recoverReply = async s => { reads++; return { status: 'succeeded', nativeId: s.nativeId, remoteTurnId: 'completed-original-turn', result: 'Work was already completed.' }; };
  const recovered = await f.engine.recoverReply(delivery.id);
  assert.equal(recovered.status, 'succeeded'); assert.equal(recovered.attempts.length, 1);
  assert.equal(f.engine.run(run.id).status, 'paused'); assert.equal(f.engine.run(run.id).messages, 1);
  assert.equal(reads, 1); assert.equal(f.calls.length, 1);
  f.engine.change(run.id, 'resume'); await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'waiting_review');
  await f.cycle();
  const current = f.engine.run(run.id);
  assert.equal(current.status, 'awaiting_user'); assert.equal(current.iteration, 1); assert.equal(current.messages, 2);
  assert.equal(f.calls.filter(c => c.delivery.kind === 'work').length, 1);
  assert.equal(current.criteria[1].status, 'passed'); assert.equal(current.criteria[2].status, 'pending');
  f.engine.change(run.id, 'resume'); await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'awaiting_user');
  assert.equal(f.engine.run(run.id).messages, 2);
  assert.equal(f.calls.length, 2);
  f.engine.manual(run.id, 'c3', true, 'Read the independent review and coordinator approval.',f.engine.run(run.id).lastDeliveryId);
  assert.equal(f.engine.run(run.id).status, 'completed');
  await assert.rejects(() => f.engine.recoverReply(delivery.id), /불확실하거나/);
});

test('engine passes the full configured time budget to long-running app collection', async t => {
  let budget;
  const f = await fixture(t, { deliver: async (s, d, opts) => { budget = opts.timeoutMs; return { status: 'succeeded', nativeId: id(), result: 'done' }; } });
  const run = await f.create({ maxMinutes: 120 }); f.engine.change(run.id, 'resume'); await f.cycle();
  assert.ok(budget > 119 * 60000); assert.ok(budget <= 120 * 60000);
});

test('program automatically recovers a matching app reply and continues without a second work request', async t => {
  const f = await fixture(t, { deliver: async s => ({ status: 'uncertain', nativeId: s.requestedId, reason: 'temporary collection error' }) });
  const actor = f.engine.session(f.session.id); actor.interface = 'app'; f.store.put('sessions', actor);
  await writeFile(path.join(f.cwd, 'proof.txt'), 'ready');
  const run = await f.create(); f.engine.change(run.id, 'resume'); await f.cycle();
  let reads = 0;
  f.engine.adapters.recoverReply = async s => { reads++; return { status: 'succeeded', nativeId: s.nativeId, remoteTurnId: 'finished-turn', result: 'Already done' }; };
  await f.engine.tick(); await Promise.all([...f.engine.replyChecks.values()]); await f.cycle();
  assert.equal(f.engine.run(run.id).status, 'completed'); assert.equal(reads, 1);
  assert.equal(f.calls.length, 1); assert.equal(f.engine.run(run.id).messages, 1); assert.equal(f.engine.run(run.id).iteration, 1);
});

test('explicit pause during app history recovery is respected', async t => {
  const f = await fixture(t, { deliver: async s => ({ status: 'uncertain', nativeId: s.requestedId, reason: 'collection error' }) });
  const actor = f.engine.session(f.session.id); actor.interface = 'app'; f.store.put('sessions', actor);
  const run = await f.create(); f.engine.change(run.id, 'resume'); await f.cycle();
  const gate = deferred(); f.engine.adapters.recoverReply = async s => { await gate.promise; return { status: 'succeeded', nativeId: s.nativeId, remoteTurnId: 'turn', result: 'done' }; };
  await f.engine.tick(); f.engine.change(run.id, 'pause'); gate.resolve(); await Promise.all([...f.engine.replyChecks.values()]);
  assert.equal(f.engine.run(run.id).status, 'paused'); assert.equal(f.store.all('deliveries')[0].status, 'uncertain'); assert.equal(f.calls.length, 1);
});

test('coordinator delegates to an exact existing worker and prevents competing goals', async t => {
  const f = await fixture(t);
  const worker = await f.engine.createSession({ provider: 'codex', cwd: f.cwd, role: 'actor' });
  worker.interface = 'app'; worker.nativeId = id(); worker.appHostId = 'local'; f.store.put('sessions', worker);
  const run = await f.create({ workerId: worker.id });
  assert.equal(run.workerNativeId, worker.nativeId);
  const prompt = f.engine.prompt(run, 'work');
  assert.ok(prompt.includes(worker.nativeId)); assert.match(prompt, /중복 착수하지/); assert.match(prompt, /별도 리뷰 에이전트를 깨우거나 중복 요청하지/);
  await assert.rejects(() => f.engine.createRun({ sessionId: worker.id, goal: 'competing', criteria: [{ type: 'manual', label: 'done' }] }), /실행/);
  worker.nativeId = id(); f.store.put('sessions', worker);
  assert.throws(() => f.engine.prompt(run, 'work'), /앱 에이전트가 변경/);
});

test('server restart preserves final human sign-off without waking any model', async t => {
  const f = await fixture(t);
  const run = await f.create({ criteria: [{ type: 'manual', label: 'Final sign-off' }] });
  f.engine.change(run.id, 'resume'); await f.cycle(); assert.equal(f.engine.run(run.id).status, 'awaiting_user');
  await f.engine.shutdown('wait'); assert.equal(f.engine.run(run.id).status, 'awaiting_user');
  f.store.recover(); assert.equal(f.engine.run(run.id).status, 'awaiting_user'); assert.equal(f.calls.length, 1);
});

function decisionReply(action='ask_user', criteria=[]) {
  return JSON.stringify({ criteria, decision: { action, summary: '제출 결과를 승인할지 결정하세요', reason: '외부 리뷰와 검증을 확인했습니다', options: [{ label:'승인', impact:'현재 목표 완료' },{ label:'수정 요청', impact:'수정 후 다시 리뷰' }], recommendation:'승인 권장', nextAction:'결정에 따라 완료하거나 수정합니다' } });
}

test('review returns to coordinator for a decision brief, then human changes loop through work and review', async t => {
  const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:s.nativeId||id(),result:d.kind==='decision'?decisionReply('approve',[{id:'c2',passed:true,reason:'모델 주장'}]):JSON.stringify({criteria:[{id:'c1',passed:true,reason:'independent review'}]})})});
  const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd});
  const r=await f.create({decisionFlow:true,reviewerId:reviewer.id,autoContinue:false,maxNoProgress:10,criteria:[{id:'c1',type:'reviewer',label:'review'},{id:'c2',type:'manual',label:'decision'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.cycle();await f.cycle();
  assert.deepEqual(f.calls.map(x=>x.delivery.kind),['work','review','decision']);
  assert.equal(f.calls[2].session.id,f.session.id);assert.match(f.calls[2].delivery.body,/사용자가 직접 결정/);
  let current=f.engine.run(r.id);assert.equal(current.status,'awaiting_user');assert.equal(current.criteria[1].status,'pending');assert.equal(current.iteration,1);assert.equal(current.messages,3);
  assert.equal(current.decisionNotice.summary,'제출 결과를 승인할지 결정하세요');
  for(let n=0;n<3;n++)await f.cycle();assert.equal(f.calls.length,3);
  f.engine.manual(r.id,'c2',false,'추가 근거를 기록하세요');assert.equal(f.engine.run(r.id).status,'ready');
  await f.cycle();await f.cycle();await f.cycle();
  assert.deepEqual(f.calls.map(x=>x.delivery.kind),['work','review','decision','work','review','decision']);assert.match(f.calls[3].delivery.body,/추가 근거/);
  f.engine.manual(r.id,'c2',true,'사용자가 근거 확인',f.engine.run(r.id).lastDeliveryId);assert.equal(f.engine.run(r.id).status,'completed');
});

test('explicit delegation accepts only coordinator manual verdicts after verification and review', async t => {
  const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:s.nativeId||id(),result:d.kind==='decision'?decisionReply('approve',[{id:'c1',passed:true,reason:'범위와 근거 확인'}]):'done'})});
  const r=await f.create({decisionFlow:true,delegateDecisions:true,maxIterations:1,criteria:[{id:'c1',type:'manual',label:'final decision'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  const current=f.engine.run(r.id);assert.equal(current.status,'completed');assert.equal(current.iteration,1);assert.equal(current.messages,2);
  assert.equal(current.criteria[0].evidence[0].source,'coordinator');assert.equal(current.criteria[0].evidence[0].delegated,true);
});

test('delegated revision loops once and cannot exceed the iteration limit', async t => {
  const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:s.nativeId||id(),result:d.kind==='decision'?decisionReply('revise'):'done'})});
  const r=await f.create({decisionFlow:true,delegateDecisions:true,maxIterations:1,criteria:[{type:'manual',label:'decision'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  assert.equal(f.engine.run(r.id).status,'limit_reached');await f.cycle();assert.equal(f.calls.length,2);
});

test('delegation revoked during coordinator response cannot approve human conditions', async t => {
  const entered=deferred(),reply=deferred();
  const f=await fixture(t,{deliver:async(s,d)=>{if(d.kind==='decision'){entered.resolve();await reply.promise;}return{status:'succeeded',nativeId:s.nativeId||id(),result:d.kind==='decision'?decisionReply('approve',[{id:'c1',passed:true,reason:'passed'}]):'done'};}});
  const r=await f.create({decisionFlow:true,delegateDecisions:true,criteria:[{type:'manual',label:'decision'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.engine.tick();await entered.promise;f.engine.delegation(r.id,false);reply.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.equal(f.engine.run(r.id).criteria[0].status,'pending');
});

test('invalid or incomplete coordinator approval never becomes manual evidence', async t => {
  for(const result of ['completed',decisionReply('approve',[])]){
    const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:s.nativeId||id(),result:d.kind==='decision'?result:'done'})});
    const r=await f.create({decisionFlow:true,delegateDecisions:true,criteria:[{type:'manual',label:'decision'}]});
    f.engine.change(r.id,'resume');await f.cycle();await f.cycle();assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.equal(f.engine.run(r.id).criteria[0].evidence.length,0);
    assert.ok(f.store.events().some(e=>e.kind==='run.decision_required'));
  }
});

test('message budget exhaustion leaves visible human decision without an extra model request', async t => {
  let now=1000;const f=await fixture(t,{now:()=>now});
  const r=await f.create({decisionFlow:true,maxMessages:1,maxMinutes:1,criteria:[{type:'manual',label:'decision'}]});
  f.engine.change(r.id,'resume');await f.cycle();now+=3600000;await f.cycle();
  assert.equal(f.calls.length,1);assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.match(f.engine.run(r.id).reason,/한도/);
  f.engine.manual(r.id,'c1',true,'사용자 확인',f.engine.run(r.id).lastDeliveryId);assert.equal(f.engine.run(r.id).status,'completed');
});

test('new reviewed goal gets an explicit final decision gate and human mode by default', async t => {
  const f=await fixture(t);const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd});
  const r=await f.engine.createRun({sessionId:f.session.id,reviewerId:reviewer.id,goal:'review workflow',criteria:[{type:'reviewer',label:'review'}]});
  assert.equal(r.decisionFlow,true);assert.equal(r.delegateDecisions,false);assert.equal(r.criteria.at(-1).type,'manual');
});

test('granting delegation while waiting asks for a fresh decision with the new authority', async t => {
  const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:s.nativeId||id(),result:d.kind==='decision'?decisionReply('approve',[{id:'c1',passed:true,reason:'scope verified'}]):'done'})});
  const r=await f.create({decisionFlow:true,criteria:[{type:'manual',label:'decision'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.cycle();assert.equal(f.engine.run(r.id).status,'awaiting_user');
  f.engine.delegation(r.id,true);await f.cycle();assert.equal(f.engine.run(r.id).status,'completed');
  assert.equal(f.calls.length,3);assert.equal(f.calls[2].delivery.kind,'decision');assert.match(f.calls[2].delivery.body,/명시 위임/);
});

test('failed coordinator briefing retains the pending human gate and emits an actionable notice', async t => {
  const f=await fixture(t,{deliver:async(s,d)=>d.kind==='decision'?{status:'uncertain',reason:'lost result'}:{status:'succeeded',nativeId:s.nativeId||id(),result:'done'}});
  const r=await f.create({decisionFlow:true,criteria:[{type:'manual',label:'decision'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.cycle();await f.cycle();
  assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.match(f.engine.run(r.id).reason,/안내를 받지 못/);assert.equal(f.calls.length,2);assert.equal(f.engine.run(r.id).criteria[0].status,'pending');
});

async function interruptedApp(f, options = {}) {
  const session = f.engine.session(f.session.id);
  Object.assign(session, { interface: 'app', nativeId: id(), appHostId: 'local' }); f.store.put('sessions', session);
  f.engine.adapters.inspectExisting = async s => ({ nativeId: s.nativeId, state: 'idle' });
  const run = await f.create(options); f.engine.change(run.id, 'resume');
  const current = f.engine.run(run.id), delivery = f.engine.enqueue(current, session.id, 'work');
  delivery.status = 'claimed'; delivery.attempts.push({ id: id(), at: Date.now(), instance: session.instance });
  current.status = 'waiting_result'; current.iteration = 1; current.messages = 1;
  f.store.put('deliveries', delivery); f.store.put('runs', current);
  return { run, delivery };
}
async function settleRecovery(f) {
  await f.engine.tick(); await Promise.all(f.engine.restartChecks.values());
  await f.engine.tick(); await Promise.all(f.engine.replyChecks.values());
  await f.cycle();
}

test('server restart recovers an existing work reply and continues through review and coordinator decision without resending work', async t => {
  const f = await fixture(t, { deliver: async (s,d) => ({ status:'succeeded', nativeId:s.nativeId, result: d.kind==='review'
    ? JSON.stringify({criteria:[{id:'review',passed:true,reason:'independent check'}],feedback:'OK'})
    : JSON.stringify({criteria:[],decision:{action:'ask_user',summary:'Choose',reason:'reviewed',options:[{label:'Approve',impact:'finish'}],recommendation:'Approve',nextAction:'Finish current goal'}}) }) });
  const reviewer = await f.engine.createSession({provider:'claude',cwd:f.cwd});
  Object.assign(reviewer,{interface:'app',nativeId:id()}); f.store.put('sessions',reviewer);
  const {run,delivery} = await interruptedApp(f,{decisionFlow:true,reviewerId:reviewer.id,criteria:[{id:'work',type:'actor',label:'work'},{id:'review',type:'reviewer',label:'review'},{id:'human',type:'manual',label:'decision'}]});
  let reads=0; f.engine.adapters.recoverReply=async s=>{reads++;return {status:'succeeded',nativeId:s.nativeId,remoteTurnId:'original-turn',result:JSON.stringify({criteria:[{id:'work',passed:true,reason:'existing work'}]})};};
  f.store.recover(); await settleRecovery(f); await f.cycle(); await f.cycle();
  assert.equal(f.engine.run(run.id).status,'awaiting_user'); assert.equal(f.engine.run(run.id).decisionNotice.status,'ready');
  assert.equal(reads,1); assert.deepEqual(f.calls.map(c=>c.delivery.kind),['review','decision']);
  assert.equal(f.store.get('deliveries',delivery.id).attempts.length,1);
});

test('restart recovery keeps retrying a temporarily missing app connection without dispatch',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const {run}=await interruptedApp(f);f.store.recover(now);
  let checks=0;f.engine.adapters.inspectExisting=async s=>{checks++;if(checks===1)throw Error('app unavailable');return {nativeId:s.nativeId,state:'idle'};};
  await f.engine.tick();await Promise.all(f.engine.restartChecks.values());assert.match(f.engine.run(run.id).reason,/app unavailable/);
  await f.engine.tick();assert.equal(checks,1);assert.equal(f.calls.length,0);
  now+=15001;await f.engine.tick();await Promise.all(f.engine.restartChecks.values());assert.equal(checks,2);assert.equal(f.engine.run(run.id).status,'waiting_result');assert.equal(f.calls.length,0);
});

test('explicit pause during restart inspection cancels automatic recovery',async t=>{
  const f=await fixture(t);const {run}=await interruptedApp(f);f.store.recover();const gate=deferred();
  f.engine.adapters.inspectExisting=async s=>{await gate.promise;return {nativeId:s.nativeId,state:'idle'};};
  await f.engine.tick();f.engine.change(run.id,'pause');gate.resolve();await Promise.all(f.engine.restartChecks.values());await f.engine.tick();
  assert.equal(f.engine.run(run.id).restartRecovery,null);assert.match(f.engine.run(run.id).reason,/사용자가/);assert.equal(f.calls.length,0);
});

const HOUR=3600000;
async function stoppedRun(f){      // 목표를 시작해 두고 프로그램을 정지·재시작한 상태를 만든다(세션은 다시 연결된 것으로 본다)
  const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');return r;
}
function restarted(f,now){
  f.store.recover(now());f.engine.closed=false;f.engine.draining=false;
  const s=f.engine.session(f.session.id);s.state='idle';f.store.put('sessions',s);
}

test('hours of program stop do not count against the time limit when restart recovery succeeds',async t=>{
  let now=1000;const entered=deferred();
  const f=await fixture(t,{now:()=>now,deliver:async(s,d,{signal})=>{entered.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return {status:'uncertain',reason:'observation stopped'};}});
  const s=f.engine.session(f.session.id);Object.assign(s,{interface:'app',nativeId:id()});f.store.put('sessions',s);
  f.engine.adapters.inspectExisting=async s=>({nativeId:s.nativeId,state:'idle'});
  f.engine.adapters.recoverReply=async s=>({status:'succeeded',nativeId:s.nativeId,remoteTurnId:'original',result:'done'});
  await writeFile(path.join(f.cwd,'proof.txt'),'done');const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  now+=10000;await f.engine.shutdown('abort');const stopped=now;      // 확인 불가 전달 때문에 blocked로 끝나므로 정지 시각은 복구 대기 표식에 남는다
  now+=3*HOUR;f.store.recover(now);f.engine.closed=false;f.engine.draining=false;assert.equal(f.engine.run(r.id).pausedAt,stopped);
  await settleRecovery(f);const run=f.engine.run(r.id);
  assert.equal(run.status,'completed');assert.notEqual(run.status,'limit_reached');assert.equal(run.pausedMs,3*HOUR);assert.equal(f.engine.elapsed(run),10000);
});

test('after a program stop the user can resume the goal directly, and the stop is excluded from the time limit',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const r=await stoppedRun(f);
  now+=10000;await f.engine.shutdown('abort');assert.equal(f.engine.run(r.id).status,'paused');assert.equal(f.engine.run(r.id).pausedAt,now);
  now+=5*HOUR;restarted(f,()=>now);
  f.engine.change(r.id,'resume');const run=f.engine.run(r.id);
  assert.equal(run.status,'ready');assert.equal(run.pausedMs,5*HOUR);assert.equal(run.pausedAt,null);assert.equal(f.engine.elapsed(run),10000);
  now+=50000;await f.engine.tick();assert.equal(f.engine.run(r.id).status,'limit_reached');      // 10s + 50s of working time
});

test('a project pause that overlaps a program stop is counted once',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const project=f.engine.createProject({name:'P'});
  const r=await f.create({maxMinutes:1,projectId:project.id});f.engine.change(r.id,'resume');
  now+=10000;f.engine.pauseProject(project.id);const opened=f.engine.run(r.id).pausedAt;assert.equal(opened,now);
  now+=HOUR;await f.engine.shutdown('abort');assert.equal(f.engine.run(r.id).pausedAt,opened,'an open interval is never reopened');
  now+=2*HOUR;restarted(f,()=>now);assert.equal(f.engine.run(r.id).pausedAt,opened);
  f.engine.resumeProject(project.id);const run=f.engine.run(r.id);
  assert.equal(run.pausedMs,3*HOUR);assert.equal(run.pausedAt,null);assert.equal(f.engine.elapsed(run),10000);
});

test('a project pause on a goal waiting for restart recovery keeps one open interval until the recovery resumes it',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const project=f.engine.createProject({name:'P'});
  const {run}=await interruptedApp(f,{maxMinutes:1,projectId:project.id});now+=10000;f.store.recover(now);
  const since=f.engine.run(run.id).pausedAt;assert.equal(since,now);assert.equal(f.engine.run(run.id).restartRecovery.at,now);
  now+=HOUR;f.engine.pauseProject(project.id);assert.equal(f.engine.run(run.id).pausedAt,since);
  now+=HOUR;f.engine.resumeProject(project.id);const held=f.engine.run(run.id);
  assert.equal(held.projectPause,null);assert.equal(held.pausedAt,since,'the interval stays open while the recovery is still pending');assert.equal(held.pausedMs||0,0);
  now+=HOUR;await f.engine.tick();await Promise.all(f.engine.restartChecks.values());
  const recovered=f.engine.run(run.id);assert.equal(recovered.status,'waiting_result');assert.equal(recovered.pausedMs,3*HOUR);assert.equal(recovered.pausedAt,null);
});

test('a goal that is still active when the program finally stops starts its excluded interval at that moment',async t=>{
  let now=1000;const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());
  const f=await fixture(t,{now:()=>now,deliver:async s=>{entered.resolve();await gate.promise;return{status:'succeeded',nativeId:s.nativeId||id(),result:'partial'};}});
  const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  f.engine.beginShutdown('wait');assert.equal(f.engine.run(r.id).pausedAt??null,null,'work that is still running keeps counting');
  now+=5000;gate.resolve();await f.engine.shutdown('wait');
  const run=f.engine.run(r.id);assert.equal(run.status,'paused');assert.equal(run.pausedAt,now);
});

test('a goal held back by another running turn is paused at the final stop, and its excluded interval starts then',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');
  f.engine.running.set(f.session.id,{controller:new AbortController(),promise:Promise.resolve(),runId:'other'});      // 같은 세션의 다른 작업이 아직 실행 중이다
  f.engine.beginShutdown('wait');assert.equal(f.engine.run(r.id).status,'ready');assert.equal(f.engine.run(r.id).pausedAt??null,null);
  now+=7000;f.engine.running.delete(f.session.id);await f.engine.shutdown('wait');
  const run=f.engine.run(r.id);assert.equal(run.status,'paused');assert.equal(run.pausedAt,now);
});

test('an active goal never keeps an open excluded interval: the next tick closes it',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');
  const run=f.engine.run(r.id);run.pausedAt=now;f.store.put('runs',run);now+=HOUR;
  await f.engine.tick();const after=f.engine.run(r.id);assert.equal(after.pausedAt,null);assert.equal(after.pausedMs,HOUR);assert.notEqual(after.status,'limit_reached');
});

function appRecovery(f){      // 앱 연결 세션: 자동 복구 확인이 성공하도록 맞춘다
  const s=f.engine.session(f.session.id);Object.assign(s,{interface:'app',nativeId:id(),appHostId:'local'});f.store.put('sessions',s);
  f.engine.adapters.inspectExisting=async x=>({nativeId:x.nativeId,state:'idle'});
}
const recoverNow=async f=>{await f.engine.tick();await Promise.all(f.engine.restartChecks.values());};

test('data saved by an older version is upgraded at boot: a restart marker or the boot time opens the excluded interval',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});
  const mine=async()=>f.engine.createRun({sessionId:(await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'})).id,decisionFlow:false,goal:'g',criteria:[{label:'proof',type:'file',path:'proof.txt'}],maxMinutes:1});
  const a=await stoppedRun(f),b=await mine(),c=await mine();f.engine.change(b.id,'resume');
  const marked=f.engine.run(a.id);marked.status='paused';marked.restartRecovery={id:id(),status:'ready',at:now+5000};marked.pausedAt=null;f.store.put('runs',marked);
  const userPaused=f.engine.run(b.id);userPaused.status='paused';userPaused.pausedAt=null;userPaused.restartRecovery=null;f.store.put('runs',userPaused);
  const stale=f.engine.run(c.id);stale.startedAt=1000;stale.status='ready';stale.restartRecovery={id:id(),status:'ready',at:2000};f.store.put('runs',stale);      // 이전 버전이 직접 재개 뒤에도 남긴 표식
  now+=2*HOUR;f.store.recover(now);
  assert.equal(f.engine.run(c.id).pausedAt,now,'a goal that was working is excluded from the boot, not from a stale marker');
  assert.equal(f.engine.run(a.id).pausedAt,1000+5000,'a restart marker left by the stop is the start');
  assert.equal(f.engine.run(b.id).pausedAt,now,'a plain pause is excluded from the upgrade onward');
  assert.equal(f.engine.elapsed(f.engine.run(a.id)),5000);
});

test('a direct resume ends the restart marker, so a later crash does not exclude the hour of real work in between',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});appRecovery(f);const r=await stoppedRun(f);
  now+=10000;await f.engine.shutdown('abort');now+=2*HOUR;restarted(f,()=>now);
  f.engine.change(r.id,'resume');const resumed=f.engine.run(r.id);assert.equal(resumed.restartRecovery,null);assert.equal(resumed.pausedMs,2*HOUR);
  now+=HOUR;f.store.recover(now);      // 두 번째 재시작은 강제 종료다
  const crashed=f.engine.run(r.id);assert.equal(crashed.pausedAt,now);assert.equal(f.engine.elapsed(crashed),10000+HOUR);
  await recoverNow(f);const after=f.engine.run(r.id);
  assert.equal(after.pausedMs,2*HOUR,'the working hour is not excluded');assert.equal(f.engine.elapsed(after),10000+HOUR);
});

test('automatic recovery measures the time limit without the stop: 50 seconds of work survive an hour of downtime',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});appRecovery(f);const r=await stoppedRun(f);
  now+=50000;await f.engine.shutdown('abort');now+=HOUR;restarted(f,()=>now);
  await recoverNow(f);const run=f.engine.run(r.id);
  assert.notEqual(run.status,'limit_reached');assert.equal(f.engine.elapsed(run),50000);assert.equal(run.pausedMs,HOUR);
});

test('automatic recovery ends a goal that was already over the limit once, without retrying every few seconds',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});appRecovery(f);const r=await stoppedRun(f);
  now+=140000;await f.engine.shutdown('abort');now+=HOUR;restarted(f,()=>now);
  await recoverNow(f);const run=f.engine.run(r.id);
  assert.equal(run.status,'limit_reached');assert.match(run.reason,/자동 복구 중 목표 시간 상한/);assert.equal(run.restartRecovery,null);
  now+=20000;await recoverNow(f);assert.equal(f.engine.run(r.id).status,'limit_reached');assert.equal(f.store.events(0,2000).filter(e=>e.kind==='run.limit').length,1);
});

test('a goal restored to waiting for the user drops its restart marker, so waiting for days is not read as a stop at the next restart',async t=>{
  let now=1000,cwd;const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());
  const f=await fixture(t,{now:()=>now,deliver:async s=>{entered.resolve();await gate.promise;await writeFile(path.join(cwd,'proof.txt'),'ok');return{status:'succeeded',nativeId:s.nativeId||id(),result:'done'};}});cwd=f.cwd;
  const r=await f.create({maxMinutes:1000,criteria:[{label:'proof',type:'file',path:'proof.txt'},{label:'human',type:'manual'}]});
  f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  f.engine.beginShutdown('wait');now+=5000;gate.resolve();await f.engine.shutdown('wait');
  assert.equal(f.engine.run(r.id).status,'paused');assert.ok(f.engine.run(r.id).restartRecovery,'the marker was attached when the stop began');
  now+=2*HOUR;restarted(f,()=>now);      // 재시작 1: 수동 확인만 남은 목표는 사용자 확인 대기로 돌아온다
  assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.equal(f.engine.run(r.id).restartRecovery,null);
  await f.engine.tick();assert.equal(f.engine.run(r.id).pausedMs,2*HOUR);assert.equal(f.engine.run(r.id).pausedAt,null);
  now+=3*24*HOUR;f.engine.closed=false;f.engine.draining=false;await f.engine.shutdown('wait');restarted(f,()=>now);      // 재시작 2
  const run=f.engine.run(r.id);assert.equal(run.status,'awaiting_user');assert.equal(run.pausedMs,2*HOUR);assert.equal(run.pausedAt??null,null);
  assert.equal(f.engine.elapsed(run),5000+3*24*HOUR,'the days of waiting for the user count');
});

test('a blocker outcome closes the excluded interval: blocked waiting counts like waiting for the user',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now});const r=await stoppedRun(f);
  now+=10000;f.engine.change(r.id,'pause');now+=HOUR;
  const run=f.engine.run(r.id);run.blockedOutcome={reason:'blocked by environment'};f.engine.setOutcome(run,{allowFollowup:false});
  assert.equal(run.status,'blocked');assert.equal(run.pausedAt,null);assert.equal(run.pausedMs,HOUR);
});

test('restart refuses changed identity and never reopens or creates a replacement session',async t=>{
  const f=await fixture(t);const {run}=await interruptedApp(f);f.store.recover();
  f.engine.adapters.inspectExisting=async()=>({nativeId:'wrong',state:'idle'});
  f.engine.adapters.createApp=async()=>assert.fail('must not open an app');
  await f.engine.tick();await Promise.all(f.engine.restartChecks.values());
  assert.equal(f.engine.run(run.id).status,'paused');assert.match(f.engine.run(run.id).reason,/에이전트/);assert.equal(f.calls.length,0);
});

test('restart resumes an unsent queued request once but preserves an explicit user pause',async t=>{
  const f=await fixture(t);const s=f.engine.session(f.session.id);Object.assign(s,{interface:'app',nativeId:id()});f.store.put('sessions',s);
  f.engine.adapters.inspectExisting=async s=>({nativeId:s.nativeId,state:'idle'});
  await writeFile(path.join(f.cwd,'proof.txt'),'ready');const r=await f.create();f.engine.change(r.id,'resume');f.engine.enqueue(f.engine.run(r.id),s.id,'work');
  f.store.recover();await settleRecovery(f);assert.equal(f.calls.length,1);assert.equal(f.engine.run(r.id).status,'completed');
  const next=await f.create();f.engine.change(next.id,'resume');f.engine.change(next.id,'pause');f.store.recover();await settleRecovery(f);
  assert.equal(f.engine.run(next.id).status,'paused');assert.equal(f.calls.length,1);
});

test('shutdown observation abort survives restart and the same reply is recovered',async t=>{
  const entered=deferred();const f=await fixture(t,{deliver:async(s,d,{signal})=>{entered.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return {status:'uncertain',reason:'observation stopped'};}});
  const s=f.engine.session(f.session.id);Object.assign(s,{interface:'app',nativeId:id()});f.store.put('sessions',s);
  f.engine.adapters.inspectExisting=async s=>({nativeId:s.nativeId,state:'idle'});
  f.engine.adapters.recoverReply=async s=>({status:'succeeded',nativeId:s.nativeId,remoteTurnId:'original',result:'done'});
  await writeFile(path.join(f.cwd,'proof.txt'),'done');const r=await f.create();f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  await f.engine.shutdown('abort');assert.ok(f.engine.run(r.id).restartRecovery);f.store.recover();f.engine.closed=false;f.engine.draining=false;
  await settleRecovery(f);assert.equal(f.engine.run(r.id).status,'completed');assert.equal(f.calls.length,1);
});

test('provider permission wait is visible and resolves on the same delivery without resending',async t=>{
  const gate=deferred(),entered=deferred();let event;
  const f=await fixture(t,{deliver:async(s,d,{onEvent})=>{event=onEvent;onEvent({kind:'permission',pending:true});entered.resolve();await gate.promise;return {status:'succeeded',nativeId:s.nativeId||id(),result:'done'};}});
  await writeFile(path.join(f.cwd,'proof.txt'),'done');const r=await f.create();f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  assert.equal(f.engine.session(f.session.id).state,'approval_required');assert.equal(f.engine.run(r.id).waitingOn.sessionId,f.session.id);
  event({kind:'permission',pending:false});assert.equal(f.engine.run(r.id).waitingOn,null);assert.equal(f.engine.session(f.session.id).state,'working');
  gate.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));assert.equal(f.engine.run(r.id).status,'completed');assert.equal(f.calls.length,1);
});

test('an observation failure already collecting replies before restart resumes but a user hold does not',async t=>{
  const f=await fixture(t);const {run,delivery}=await interruptedApp(f);await writeFile(path.join(f.cwd,'proof.txt'),'done');
  f.engine.finish(delivery.id,{status:'uncertain',reason:'server observation stopped'});
  f.engine.adapters.recoverReply=async s=>({status:'succeeded',nativeId:s.nativeId,remoteTurnId:'original',result:'done'});
  assert.equal(f.engine.run(run.id).status,'blocked');f.store.recover();await settleRecovery(f);assert.equal(f.engine.run(run.id).status,'completed');assert.equal(f.calls.length,0);
});

test('restart during coordinator decision reads its original reply and never resends the decision',async t=>{
  const f=await fixture(t);const s=f.engine.session(f.session.id);Object.assign(s,{interface:'app',nativeId:id()});f.store.put('sessions',s);
  const r=await f.create({decisionFlow:true,criteria:[{id:'human',type:'manual',label:'approval'}]});
  const current=f.engine.run(r.id);current.status='awaiting_user';current.startedAt=Date.now();current.iteration=1;current.messages=2;current.lastDeliveryId='work';
  const d=f.engine.enqueue(current,s.id,'decision');d.status='claimed';d.attempts=[{id:id()}];current.decisionNotice={deliveryId:d.id,status:'pending'};f.store.put('deliveries',d);f.store.put('runs',current);
  f.engine.adapters.inspectExisting=async s=>({nativeId:s.nativeId,state:'idle'});
  f.engine.adapters.recoverReply=async s=>({status:'succeeded',nativeId:s.nativeId,remoteTurnId:'decision-turn',result:JSON.stringify({criteria:[],decision:{action:'ask_user',summary:'Choose',reason:'Review OK',options:[{label:'yes',impact:'finish'}],recommendation:'yes',nextAction:'finish'}})});
  f.store.recover();await settleRecovery(f);assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.equal(f.engine.run(r.id).decisionNotice.status,'ready');assert.equal(f.calls.length,0);assert.equal(f.store.get('deliveries',d.id).attempts.length,1);
});

test('decision instructions require an actual coordinator question and preserve delegated decisions',async t=>{
  const f=await fixture(t);const r=await f.create({decisionFlow:true,criteria:[{type:'manual',label:'decision'}]});
  const prompt=f.engine.prompt(r,'decision');assert.match(prompt,/request_user_input_async/);assert.match(prompt,/JSON만 반환하지/);assert.ok(prompt.includes(r.id));assert.match(prompt,/위임된 범위에서 approve\/revise/);assert.match(prompt,/웹 기록 전에는 승인으로 처리하거나 다음 작업을 시작하지/);
});

test('blocked actor receives independent review and decision without retry or false completion', async t => {
  const f = await fixture(t, { deliver: async (s,d) => ({status:'succeeded',nativeId:s.nativeId || id(),result:JSON.stringify(d.kind === 'work' ? {blocked:true,summary:'Device identity unavailable; no retry',criteria:[{id:'c1',passed:false,reason:'Guard stopped execution'}]} : d.kind === 'review' ? {criteria:[{id:'c2',passed:true,reason:'Failure independently verified'}],feedback:'Preserve failure; no retry'} : {decision:{action:'approve',summary:'Failure reviewed',reason:'Device identity missing',options:[{label:'Hold',impact:'No execution'}],recommendation:'Hold',nextAction:'New scope requires decision'},criteria:[{id:'c3',passed:true,reason:'delegated'}]})}) });
  const reviewer = await f.engine.createSession({provider:'claude',cwd:f.cwd});
  const r = await f.create({reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,reviewPolicy:'completion',criteria:[{id:'c1',label:'Compute',type:'actor'},{id:'c2',label:'Review',type:'reviewer'},{id:'c3',label:'Decision',type:'manual'}]});
  f.engine.change(r.id,'resume');
  await f.cycle(); assert.equal(f.engine.run(r.id).status,'waiting_review');
  await f.cycle(); assert.equal(f.engine.run(r.id).status,'awaiting_user');
  await f.cycle();
  assert.deepEqual(f.calls.map(c=>c.delivery.kind),['work','review','decision']);
  assert.equal(f.engine.run(r.id).criteria[0].status,'failed');
  assert.equal(f.engine.run(r.id).criteria[2].status,'pending');
  f.engine.manual(r.id,'c3',false,'Do not retry this run',undefined,undefined,undefined,null,{by:'quiet-lead'});      // 총괄이 대신한 수정 요청은 막힘 보고를 풀지 않는다(사람의 수정 요청은 명시적 재개, 결함 74)
  await f.cycle(); assert.equal(f.calls.length,3);
  assert.equal(f.engine.run(r.id).status,'blocked');
});

test('an active or interrupted original app turn stays observational after restart and never creates a replacement request',async t=>{
 for(const state of ['working','idle']){
  const f=await fixture(t);const {run,delivery}=await interruptedApp(f);const nativeId=f.engine.session(f.session.id).nativeId;
  f.engine.adapters.inspectExisting=async s=>({nativeId:s.nativeId,state});
  let reads=0;f.engine.adapters.recoverReply=async(s,d)=>{reads++;assert.equal(s.nativeId,nativeId);assert.equal(d.id,delivery.id);throw Error(state==='working'?'original turn still active':'original turn interrupted; side effects unknown');};
  f.store.recover();await settleRecovery(f);await f.cycle();
  assert.equal(f.calls.length,0);assert.equal(f.store.all('deliveries').length,1);assert.equal(f.store.get('deliveries',delivery.id).status,'uncertain');assert.equal(f.engine.run(run.id).messages,1);assert.equal(f.engine.run(run.id).iteration,1);assert.ok(reads>=1);assert.equal(f.engine.session(f.session.id).nativeId,nativeId);
 }
});

test('restart keeps a persisted approval wait and never answers or replaces the original delivery',async t=>{
 const f=await fixture(t);const {run,delivery}=await interruptedApp(f),current=f.engine.run(run.id);
 current.waitingOn={deliveryId:delivery.id,sessionId:f.session.id,reason:'approval required',at:Date.now()};f.store.put('runs',current);f.store.recover();
 f.engine.adapters.inspectExisting=async()=>{throw Error('approval required; waiting for the human');};
 f.engine.adapters.recoverReply=async()=>{throw Error('must not bypass the permission check');};
 await f.engine.tick();await Promise.all(f.engine.restartChecks.values());await f.cycle();
 assert.equal(f.engine.run(run.id).status,'paused');assert.equal(f.engine.run(run.id).waitingOn.deliveryId,delivery.id);assert.equal(f.calls.length,0);assert.equal(f.store.all('deliveries').length,1);assert.equal(f.store.get('deliveries',delivery.id).status,'uncertain');
});

test('connection test creates a real observed UUID then resumes it without requiring a goal',async t=>{
  let observed=id(),token;const f=await fixture(t,{deliver:async(s,d)=>{if(!s.nativeId)token=d.body.match(/ROUNDTABLE_[a-f0-9-]+/)[0];else assert.equal(s.nativeId,observed);return{status:'succeeded',nativeId:observed,result:token,authSource:'test'};}});
  f.engine.adapters.diagnose=async()=>({canTest:true,checks:[],modelCalls:0});f.engine.testSession(f.session.id);assert.equal(f.engine.session(f.session.id).nativeId,null);assert.equal(f.engine.session(f.session.id).state,'working');await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const s=f.engine.session(f.session.id);assert.equal(s.connectionTest.status,'succeeded');assert.equal(s.nativeId,observed);assert.equal(s.connectionTest.modelCalls,2);assert.equal(s.state,'idle');assert.equal(f.calls.length,2);assert.equal(f.store.all('runs').length,0);assert.ok(f.calls.every(c=>c.session.mode==='read-only'));
});

test('blocked preflight sends no model request and exposes the exact independent checks',async t=>{
  const f=await fixture(t);f.engine.adapters.diagnose=async()=>({canTest:false,checks:[{id:'trust',status:'blocked',detail:'folder untrusted'},{id:'login',status:'unknown',detail:'login unknown'}]});f.engine.testSession(f.session.id);await Promise.all([...f.engine.running.values()].map(j=>j.promise));const s=f.engine.session(f.session.id);assert.equal(f.calls.length,0);assert.equal(s.nativeId,null);assert.equal(s.connectionTest.status,'blocked');assert.equal(s.connectionTest.modelCalls,0);assert.equal(s.state,'disconnected');assert.equal(s.connectionTest.reason,'folder untrusted');
});

test('connection lane excludes concurrent tests, mailbox, active goals, and no replay after uncertainty/restart',async t=>{
  const gate=deferred();const f=await fixture(t,{deliver:async()=>{await gate.promise;return{status:'uncertain',reason:'timeout'};}});f.engine.adapters.diagnose=async()=>({canTest:true,checks:[]});f.engine.testSession(f.session.id);assert.throws(()=>f.engine.testSession(f.session.id),/실행 중/);gate.resolve();await Promise.all([...f.engine.running.values()].map(j=>j.promise));assert.equal(f.engine.session(f.session.id).connectionTest.status,'uncertain');f.store.recover();await f.engine.reconnect(f.session.id);assert.throws(()=>f.engine.testSession(f.session.id),/불확실/);await assert.rejects(()=>f.create(),/불확실/);assert.equal(f.calls.length,1);
  const m=await f.engine.mailboxSession({provider:'claude',cwd:f.cwd});assert.throws(()=>f.engine.testSession(m.session.id),/수동 등록/);
  const another=await f.engine.createSession({provider:'codex',cwd:f.cwd});await f.engine.createRun({sessionId:another.id,goal:'reserved',criteria:[{type:'manual',label:'confirm'}]});assert.throws(()=>f.engine.testSession(another.id),/진행 중인 목표/);
});

test('connection tests never message app sessions and keep the app execution route string intact',async t=>{
  const f=await fixture(t);f.engine.adapters.diagnose=async()=>({canTest:true,checks:[]});
  const app={...f.engine.session(f.session.id),id:id(),instance:id(),interface:'app',connection:'desktop',nativeId:id(),state:'idle'};f.store.put('sessions',app);
  assert.throws(()=>f.engine.testSession(app.id),/CLI 세션 전용/);
  assert.equal(f.engine.session(app.id).connection,'desktop');assert.equal(f.engine.session(app.id).connectionTest,undefined);assert.equal(f.calls.length,0);
});

test('graceful shutdown captures current connection response without starting a resume request',async t=>{
  const gate=deferred();let token;const f=await fixture(t,{deliver:async(s,d)=>{token=d.body.match(/ROUNDTABLE_[a-f0-9-]+/)[0];await gate.promise;return{status:'succeeded',nativeId:id(),result:token};}});f.engine.adapters.diagnose=async()=>({canTest:true,checks:[]});f.engine.testSession(f.session.id);await new Promise(r=>setImmediate(r));f.engine.beginShutdown('wait');gate.resolve();await f.engine.shutdown('wait');assert.equal(f.calls.length,1);assert.equal(f.engine.session(f.session.id).connectionTest.status,'blocked');assert.match(f.engine.session(f.session.id).connectionTest.reason,/종료/);
});

test('recover holds an in-flight connection test and preserves its observed ID',async t=>{
  const f=await fixture(t);const s=f.engine.session(f.session.id);s.nativeId=id();s.connectionTest={status:'running',modelCalls:1};f.store.put('sessions',s);f.store.recover();const recovered=f.engine.session(s.id);assert.equal(recovered.nativeId,s.nativeId);assert.equal(recovered.connectionTest.status,'uncertain');assert.equal(recovered.state,'disconnected');
});

test('connection test rejects another session identity and never binds that UUID',async t=>{
  const existingId=id();const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:existingId,result:d.body.match(/ROUNDTABLE_[a-f0-9-]+/)[0]})});f.engine.adapters.diagnose=async()=>({canTest:true,checks:[]});const other=await f.engine.createSession({provider:'codex',cwd:f.cwd});other.nativeId=existingId;f.store.put('sessions',other);f.engine.testSession(f.session.id);await Promise.all([...f.engine.running.values()].map(j=>j.promise));const s=f.engine.session(f.session.id);assert.equal(s.nativeId,null);assert.equal(s.connectionTest.status,'uncertain');assert.equal(f.calls.length,1);
});

test('connection elapsed bound stops a second request after slow first response',async t=>{
  let now=0;const f=await fixture(t,{now:()=>now,deliver:async(s,d)=>{now=120001;return{status:'succeeded',nativeId:id(),result:d.body.match(/ROUNDTABLE_[a-f0-9-]+/)[0]};}});f.engine.adapters.diagnose=async()=>({canTest:true,checks:[]});f.engine.testSession(f.session.id);await Promise.all([...f.engine.running.values()].map(j=>j.promise));assert.equal(f.calls.length,1);assert.equal(f.engine.session(f.session.id).connectionTest.status,'blocked');assert.match(f.engine.session(f.session.id).connectionTest.reason,/시간 상한/);
});

test('a stale Codex app context marks the session disconnected with the refresh guidance, once, and reconnect clears it',async t=>{
  const f=await fixture(t),stale='Codex 앱 연결 정보가 오래됐습니다. 앱 실행 컨텍스트에서 `roundtable context refresh`를 실행하세요.';
  const app=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  Object.assign(app,{interface:'app',transport:'managed',connection:'desktop',nativeId:id(),state:'idle'});
  f.store.put('sessions',app);
  f.engine.adapters.inspectExisting=async()=>{throw Object.assign(new Error(stale),{staleAppContext:true});};
  await assert.rejects(()=>f.engine.reconnect(app.id),/roundtable context refresh/);
  let s=f.engine.session(app.id);assert.equal(s.state,'disconnected');assert.equal(s.connectionIssue.message,stale);
  await assert.rejects(()=>f.engine.reconnect(app.id),/roundtable context refresh/);
  assert.equal(f.store.events(0,500).filter(e=>e.kind==='session.app_context_stale').length,1);
  f.engine.adapters.inspectExisting=async s=>({nativeId:s.nativeId,state:'idle'});
  s=await f.engine.reconnect(app.id);assert.equal(s.state,'idle');assert.equal(s.connectionIssue,undefined);
});

test('a work delivery that ends on a stale app context leaves the session disconnected with the guidance',async t=>{
  const stale='Codex 앱 연결 정보가 오래됐습니다. 앱 실행 컨텍스트에서 `roundtable context refresh`를 실행하세요.';
  const f=await fixture(t,{deliver:async()=>({status:'not_sent',reason:stale,staleAppContext:true})});

test('a work delivery that ends on a missing Codex executable marks the session app-missing (a notice without a button)',async t=>{
  const text='Codex 실행 파일을 찾지 못했습니다. Codex 앱 설치와 PATH를 확인하세요.';
  const f=await fixture(t,{deliver:async()=>({status:'not_sent',reason:text,appMissing:true})});
  const r=await f.create();
  f.engine.change(r.id,'resume');
  await f.cycle();
  const s=f.engine.session(f.session.id);assert.equal(s.state,'disconnected');assert.equal(s.connectionIssue.code,'app-missing');
  const item=f.engine.decisions().items.find(x=>x.kind==='appcontext'&&x.sessionId===f.session.id);
  assert.equal(item.title,'Codex 실행 파일 없음');assert.deepEqual(item.options,[]);
});

test('a work delivery that ends on a service-restart fault marks the session service-restart (refresh cannot fix it)',async t=>{
  const text='서비스 재시작 필요: 이 서비스가 시작될 때의 셸 연결(WSL interop 등)이 끊겨 앱 연결 정보를 새로 줘도 고쳐지지 않습니다. 서비스를 다시 시작하세요.';
  const f=await fixture(t,{deliver:async()=>({status:'not_sent',reason:text,serviceRestart:true})});
  const r=await f.create();
  f.engine.change(r.id,'resume');
  await f.cycle();
  const s=f.engine.session(f.session.id);assert.equal(s.state,'disconnected');
  assert.equal(s.connectionIssue.code,'service-restart');assert.equal(s.connectionIssue.message,text);
  const item=f.engine.decisions().items.find(x=>x.kind==='appcontext'&&x.sessionId===f.session.id);
  assert.equal(item.title,'서비스 재시작 필요');assert.deepEqual(item.options,[]);
});
  const r=await f.create();
  f.engine.change(r.id,'resume');
  await f.cycle();
  const s=f.engine.session(f.session.id);assert.equal(s.state,'disconnected');assert.equal(s.connectionIssue.message,stale);
  const run=f.engine.run(r.id);assert.equal(run.status,'blocked');assert.match(run.reason,/roundtable context refresh/);
});

test('no-progress collaboration invokes one independent review and one coordinator before one bounded follow-up',async t=>{
  let works=0;
  const f=await fixture(t,{deliver:async(s,d,opts)=>{
    opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:++works>=3,reason:works>=3?'후속 근거':'독립 검토 대기'}],blocked:false})};
    if(d.kind==='review')return {status:'succeeded',result:JSON.stringify({criteria:[],feedback:'독립 리뷰 근거'})};
    return {status:'succeeded',result:JSON.stringify({criteria:[],decision:{action:'revise',summary:'후속 확인',reason:'독립 리뷰에 따른 범위 내 보완',recommendation:'후속',nextAction:'현재 범위 확인',options:[{label:'확인',impact:'보완'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  const reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);
  f.engine.change(r.id,'resume');for(let n=0;n<8;n++)await f.cycle();
  const current=f.engine.run(r.id);assert.deepEqual(f.calls.map(x=>x.delivery.kind),['work','work','review','decision','work']);
  assert.equal(current.noProgressReview.stage,'done');assert.equal(current.criteria[0].status,'passed');assert.equal(current.criteria[1].status,'pending');
  assert.match(f.calls[4].delivery.body,/독립 리뷰 근거/);assert.equal(f.calls[2].session.mode,'read-only');assert.equal(f.calls[3].session.mode,'read-only');assert.notEqual(current.status,'completed');
});

test('recovery failure stays blocked and does not offer manual approval; version revision archives recovery',async t=>{
  let works=0;const f=await fixture(t,{deliver:async(s,d,opts)=>{
    opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}],blocked:false})};
    if(d.kind==='review')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'review',passed:false,reason:'결과 불충분'}],feedback:'독립 리뷰 실패: 확인 근거 부족'})};
    return {status:'succeeded',result:JSON.stringify({criteria:[],decision:{action:'revise',summary:'보완',reason:'리뷰 실패',recommendation:'보완',nextAction:'기존 범위에서 검증',options:[{label:'확인',impact:'유지'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}), reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'review',type:'reviewer',label:'독립 검토'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');
  for(let n=0;n<8;n++)await f.cycle();const result=f.engine.run(r.id);
  assert.deepEqual(f.calls.map(c=>c.delivery.kind),['work','work','review','decision','work']);assert.equal(result.status,'blocked');
  assert.match(result.reason,/미충족/);assert.match(f.calls.find(c=>c.delivery.kind==='decision').delivery.body,/독립 리뷰 실패/);
  assert.equal(f.engine.decisions({}).items.some(item=>item.runId===r.id&&item.kind==='confirm'),false);
  await f.engine.revise(r.id,{goal:'명시적으로 수정된 목표',criteria:result.criteria,keepCriteria:true});
  const revised=f.engine.run(r.id);assert.equal(revised.noProgressReview,undefined);assert.equal(revised.history.at(-1).noProgressReview.stage,'done');
});

test('old blocked run offers explicit recovery idempotently and retains the no-progress count',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'검토 필요'}]})})});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:false,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const initial=f.engine.run(r.id);initial.requiresReservation=true;initial.reservationSkipped=true;f.store.put('runs',initial);f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  const blocked=f.engine.run(r.id);assert.equal(blocked.status,'blocked');blocked.decisionFlow=true;f.store.put('runs',blocked);
  const item=f.engine.decisions({}).items.find(x=>x.runId===r.id&&x.kind==='blocked');assert.ok(item.options.some(x=>x.id==='review_recovery'));
  await f.engine.answerDecision({id:item.id,option:'review_recovery'},{});await f.engine.answerDecision({id:item.id,option:'review_recovery'},{});
  assert.equal(f.store.where('deliveries','runId',r.id).filter(d=>d.kind==='review').length,1);assert.equal(f.engine.run(r.id).noProgress,2);
});

test('recovery rejects changed evidence and holds queued review across restart without redelivery',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})})});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  let current=f.engine.run(r.id);assert.equal(current.noProgressReview.stage,'review');assert.equal(f.store.get('deliveries',current.noProgressReview.reviewId).status,'queued');
  assert.equal(f.engine.noProgressBinding(current),true);
  f.engine.addRunTime(r.id,{expectedVersion:current.version,expectedDuration:current.limits.durationMs});current=f.engine.run(r.id);
  assert.equal(f.engine.noProgressBinding(current),true,'valid binding follows a time-only change');
  const original=current.criteria[0].label;current.criteria[0].label='조건 변경';assert.equal(f.engine.noProgressBinding(current),false);current.criteria[0].label=original;
  const source=f.store.get('deliveries',current.noProgressReview.workId);source.result+=' changed';f.store.put('deliveries',source);assert.equal(f.engine.noProgressBinding(current),false);
  const badHash=current.noProgressReview.scopeHash;
  f.engine.addRunTime(r.id,{expectedVersion:current.version,expectedDuration:current.limits.durationMs});current=f.engine.run(r.id);
  assert.equal(current.noProgressReview.scopeHash,badHash);assert.equal(f.engine.noProgressBinding(current),false,'stale evidence must not be rebound');
  f.store.recover();const held=f.store.get('deliveries',current.noProgressReview.reviewId);assert.equal(held.status,'held');assert.equal(f.engine.run(r.id).status,'paused');
  assert.equal(f.store.where('deliveries','runId',r.id).filter(d=>d.kind==='review').length,1);
});

test('manual recovery reuses only an evaluated review bound to the latest work',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})})});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:false,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const first=f.engine.run(r.id);first.requiresReservation=true;first.reservationSkipped=true;f.store.put('runs',first);f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  const blocked=f.engine.run(r.id);blocked.decisionFlow=true;blocked.reviewedIteration=blocked.iteration;blocked.reviewFeedback='기존 독립 검토: 부족';f.store.put('runs',blocked);
  const existing={id:id(),runId:r.id,version:blocked.version,sessionId:reviewer.id,instance:reviewer.instance,kind:'review',status:'succeeded',evaluated:true,inReplyTo:blocked.lastDeliveryId,result:'기존 독립 검토: 부족',createdAt:Date.now()};f.store.put('deliveries',existing);
  const started=f.engine.startNoProgressReview(r.id);assert.equal(started.noProgressReview.reviewId,existing.id);assert.equal(started.noProgressReview.stage,'decision');
  assert.equal(f.store.where('deliveries','runId',r.id).filter(d=>d.kind==='review').length,1);assert.ok(started.noProgressReview.decisionId);
  assert.match(f.store.get('deliveries',started.noProgressReview.decisionId).body,/기존 독립 검토: 부족/);
});

test('explicit recovery refuses uncertain deliveries and does not reset budget or enqueue',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})})});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:false,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const first=f.engine.run(r.id);first.requiresReservation=true;first.reservationSkipped=true;f.store.put('runs',first);f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  const blocked=f.engine.run(r.id);blocked.decisionFlow=true;f.store.put('runs',blocked);const fake={id:id(),runId:r.id,version:blocked.version,sessionId:worker.id,kind:'work',status:'uncertain'};f.store.put('deliveries',fake);
  assert.throws(()=>f.engine.startNoProgressReview(r.id),/미처리 전달/);assert.equal(f.engine.run(r.id).noProgress,2);
  assert.equal(f.store.where('deliveries','runId',r.id).filter(d=>d.kind==='review').length,0);
});

test('paused recovery review is not recreated after the queued review is cancelled',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})})});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  const before=f.engine.run(r.id);const reviewId=before.noProgressReview.reviewId;f.engine.change(r.id,'pause');
  const paused=f.engine.run(r.id);assert.equal(paused.status,'paused');assert.equal(f.store.get('deliveries',reviewId).status,'cancelled');
  f.engine.change(r.id,'resume');for(let n=0;n<3;n++)await f.cycle();
  assert.equal(f.store.where('deliveries','runId',r.id).filter(d=>d.kind==='review').length,1);
  assert.equal(f.calls.filter(c=>c.delivery.kind==='review').length,0);assert.equal(f.engine.run(r.id).status,'blocked');
});

for(const targetStage of ['decision','followup']) test(`paused recovery ${targetStage} never creates a replacement delivery`,async t=>{
  const f=await fixture(t,{deliver:async(s,d,opts)=>{opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})};
    if(d.kind==='review')return {status:'succeeded',result:JSON.stringify({criteria:[],feedback:'독립 리뷰'})};
    return {status:'succeeded',result:JSON.stringify({criteria:[],decision:{action:'revise',summary:'보완',reason:'검토',recommendation:'보완',nextAction:'확인',options:[{label:'확인',impact:'없음'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');
  for(let n=0;n<(targetStage==='decision'?3:4);n++)await f.cycle();
  let current=f.engine.run(r.id);assert.equal(current.noProgressReview.stage,targetStage);
  if(targetStage==='followup')f.store.transaction(()=>{const d=f.engine.enqueue(current,worker.id,'work');current.status='waiting_result';f.store.put('runs',current);assert.equal(current.noProgressReview.followupId,d.id);});
  const kind=targetStage==='decision'?'decision':'work',count=f.store.where('deliveries','runId',r.id).filter(d=>d.kind===kind).length;
  f.engine.change(r.id,'pause');f.engine.change(r.id,'resume');for(let n=0;n<3;n++)await f.cycle();
  assert.equal(f.store.where('deliveries','runId',r.id).filter(d=>d.kind===kind).length,count);assert.equal(f.engine.run(r.id).status,'blocked');
});

for(const outcome of ['not_sent','uncertain']) test(`recovery ${outcome} remains distinct and is never re-enqueued`,async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})})});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  const current=f.engine.run(r.id),d=f.store.get('deliveries',current.noProgressReview.reviewId);d.status=outcome;f.store.put('deliveries',d);current.status='ready';f.store.put('runs',current);
  await f.cycle();const after=f.engine.run(r.id);assert.equal(after.status,'blocked');assert.match(after.reason,outcome==='uncertain'?/불확실/:/보내지 못했습니다/);
  assert.equal(f.store.get('deliveries',d.id).status,outcome);assert.equal(f.store.where('deliveries','runId',r.id).filter(x=>x.kind==='review').length,1);
});

for(const reviewOutcome of ['not_sent','uncertain']) test(`diagnostic review ${reviewOutcome} ${reviewOutcome==='not_sent'?'asks coordinator once without follow-up':'does not ask or resend'}`,async t=>{
  const f=await fixture(t,{deliver:async(s,d,opts)=>{opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})};
    if(d.kind==='review')return {status:reviewOutcome,reason:'독립 리뷰 전송 결과'};
    return {status:'succeeded',result:JSON.stringify({criteria:[],decision:{action:'revise',summary:'복구',reason:'리뷰 불가',recommendation:'확인',nextAction:'검토',options:[{label:'확인',impact:'없음'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');for(let n=0;n<8;n++)await f.cycle();
  assert.deepEqual(f.calls.map(x=>x.delivery.kind),reviewOutcome==='not_sent'?['work','work','review','decision']:['work','work','review']);
  assert.equal(f.store.where('deliveries','runId',r.id).find(d=>d.kind==='review').status,reviewOutcome);
  if(reviewOutcome==='not_sent')assert.match(f.calls.at(-1).delivery.body,/독립 리뷰를 완료하지 못했습니다/);
});

for(const reviewPass of [true,false]) test(`follow-up artifact gets new independent review, verdict ${reviewPass}`,async t=>{
  let works=0,reviews=0;const f=await fixture(t,{deliver:async(s,d,opts)=>{opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:++works>=3,reason:'근거'}]})};
    if(d.kind==='review')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'review',passed:++reviews===2 && reviewPass,reason:'독립 판정'}],feedback:'독립 리뷰'})};
    return {status:'succeeded',result:JSON.stringify({criteria:[],decision:{action:'revise',summary:'복구',reason:'확인',recommendation:'보완',nextAction:'확인',options:[{label:'확인',impact:'없음'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'review',type:'reviewer',label:'독립 리뷰'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');for(let n=0;n<9;n++)await f.cycle();
  assert.deepEqual(f.calls.map(x=>x.delivery.kind),['work','work','review','decision','work','review']);const done=f.engine.run(r.id);
  assert.equal(done.status,reviewPass?'awaiting_user':'blocked');assert.equal(done.criteria.find(c=>c.id==='review').status,reviewPass?'passed':'failed');
  assert.equal(done.criteria.find(c=>c.id==='confirm').status,'pending');assert.equal(done.noProgressReview.stage,'done');
});


test('recovery state projection exposes only stage and status',()=>{
  const out=runSummary({id:'r',criteria:[],noProgressReview:{stage:'review',reviewStatus:'succeeded',reviewVerdict:'failed',workHash:'secret-hash',sessions:{secret:'fingerprint'}}});
  assert.deepEqual(out.noProgressReview,{stage:'review',reviewStatus:'succeeded',reviewVerdict:'failed'});
});

test('successful recovery without a manual criterion completes through ordinary verification',async t=>{
  let work=0;const f=await fixture(t,{deliver:async(s,d,opts)=>{opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:++work===3,reason:'근거'}]})};
    if(d.kind==='review')return {status:'succeeded',result:JSON.stringify({criteria:[],feedback:'리뷰'})};
    return {status:'succeeded',result:JSON.stringify({criteria:[],decision:{action:'revise',summary:'보완',reason:'필요',recommendation:'보완',nextAction:'보완',options:[{label:'확인',impact:'없음'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'}]});
  const run=f.engine.run(r.id);run.criteria=run.criteria.filter(c=>c.type!=='manual');run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');for(let n=0;n<8;n++)await f.cycle();
  assert.equal(f.engine.run(r.id).status,'completed');assert.equal(f.engine.run(r.id).noProgressReview.stage,'done');
});

for(const action of ['ask_user','invalid','review_failure']) test(`recovery ${action} does not offer manual approval for failed nonmanual criteria`,async t=>{
  const f=await fixture(t,{deliver:async(s,d,opts)=>{opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})};
    if(d.kind==='review')return action==='review_failure'?{status:'not_sent',reason:'리뷰 미발송'}:{status:'succeeded',result:JSON.stringify({criteria:[],feedback:'리뷰'})};
    return {status:'succeeded',result:action==='invalid'?'잘못된 형식':JSON.stringify({criteria:[],decision:{action:action==='review_failure'?'revise':'ask_user',summary:'확인',reason:'근거',recommendation:'사용자 판단',nextAction:'확인',options:[{label:'확인',impact:'없음'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');for(let n=0;n<7;n++)await f.cycle();
  assert.equal(f.engine.run(r.id).status,'blocked');assert.equal(f.engine.decisions({}).items.some(i=>i.runId===r.id && i.kind==='confirm'),false);
  assert.deepEqual(f.calls.map(x=>x.delivery.kind),['work','work','review','decision']);
});

for(const state of ['queued','running']) test(`restart holds recovery ${state} without automatic redispatch`,async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}]})})});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  const before=f.engine.run(r.id),review=f.store.get('deliveries',before.noProgressReview.reviewId);review.status=state;f.store.put('deliveries',review);
  f.store.recover();const after=f.engine.run(r.id),recovered=f.store.get('deliveries',review.id);
  assert.equal(recovered.status,state==='queued'?'held':'uncertain');assert.equal(after.status,state==='queued'?'paused':'blocked');
  assert.equal(after.restartRecovery,null);assert.match(after.reason,state==='queued'?/보류/:/불확실/);
  assert.equal(f.store.where('deliveries','runId',r.id).filter(d=>d.kind==='review').length,1);
});

for (const mode of ['delegated','ask_user','approve','undelegated','revoked','limit','stale_review','sent_without_delegation']) test(`no-progress decision respects delegation and structured action: ${mode}`, async t=>{
  let works=0, f;
  f=await fixture(t,{deliver:async(s,d,opts)=>{
    opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:++works>=3,reason:'근거'}]})};
    if(d.kind==='review')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'review',passed:false,reason:'문제 발견'}],feedback:'기존 범위에서 오류 수정 후 재검토'})};
    const body=d.body;
    assert.match(body,/action.*revise\|ask_user/);
    assert.doesNotMatch(body,/action.*approve|approve를 선택/);
    assert.match(body,/권한·범위·조건·한도/);
    assert.match(body,mode==='undelegated'?/총괄에게 위임하지 않았습니다/:/수정 여부를 다시 묻지 말고 revise/);
    if(mode==='revoked'){const run=f.engine.run(d.runId);run.delegateDecisions=false;f.store.put('runs',run);}
    if(mode==='limit'){const run=f.engine.run(d.runId);run.messages=run.limits.messages;f.store.put('runs',run);}
    if(mode==='stale_review'){const run=f.engine.run(d.runId),review=f.store.get('deliveries',run.noProgressReview.reviewId);review.result+=' changed';f.store.put('deliveries',review);}
    if(mode==='sent_without_delegation'){const sent=f.store.get('deliveries',d.id);sent.delegatedAtSend=false;f.store.put('deliveries',sent);}
    const action=mode==='ask_user'?'ask_user':mode==='approve'?'approve':'revise';
    return {status:'succeeded',result:JSON.stringify({criteria:[{id:'confirm',passed:true,reason:'승인 시도'}],decision:{action,nextActionKind:'provide_evidence',summary:'복구 판단',reason:mode==='ask_user'?'배포 승인 필요':'리뷰 문제 보완',recommendation:mode==='ask_user'?'기존 범위 보완 sk-abcdef1234567890':'기존 범위 보완',nextAction:'오류 수정 후 독립 검토',options:[{label:'확인',impact:'기존 범위'}]}})};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:mode!=='undelegated',criteria:[{id:'task',type:'actor',label:'작업'},{id:'review',type:'reviewer',label:'리뷰'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');
  for(let n=0;n<3;n++)await f.cycle();
  const items=f.engine.decisions({}).items.filter(item=>item.runId===r.id);
  assert.equal(items.some(item=>item.kind==='confirm'),false,'recovery decision is not an ordinary manual approval');
  for(let n=0;n<7;n++)await f.cycle();
  const current=f.engine.run(r.id),calls=f.calls.map(c=>c.delivery.kind);
  assert.equal(calls.filter(k=>k==='work').length,mode==='delegated'?3:2);
  assert.equal(current.criteria.find(c=>c.id==='confirm').status,'pending');
  if(mode==='ask_user'){const bound=f.store.get('deliveries',current.noProgressReview.decisionId);assert.equal(bound.inReplyTo,current.noProgressReview.workId);assert.equal(bound.inReplyTo,current.lastDeliveryId);assert.equal(current.decisionNotice.nextActionKind,'provide_evidence');assert.equal(current.noProgressReview.stage,'done');assert.match(current.decisionNotice.reason,/배포 승인 필요/);const card=f.engine.decisions({}).items.find(item=>item.runId===r.id && item.kind==='blocked');assert.match(card.detail,/배포 승인 필요/);assert.equal(card.summary,'복구 판단');assert.match(card.recommendation,/기존 범위 보완/);assert.doesNotMatch(JSON.stringify(card),/sk-abcdef1234567890/);assert.deepEqual(card.alternatives,[{label:'확인',impact:'기존 범위'}]);assert.equal(card.nextAction,'오류 수정 후 독립 검토');}
  if(mode==='approve')assert.equal(current.decisionNotice.status,'invalid');
  if(mode==='delegated'){assert.equal(calls.filter(k=>k==='review').length,2);assert.equal(calls.filter(k=>k==='decision').length,1);}
});

for (const outcome of ['not_sent','uncertain']) test(`no-progress coordinator ${outcome} never starts or retries follow-up`, async t=>{
  let work=0;
  const f=await fixture(t,{deliver:async(s,d,opts)=>{opts.beforeDispatch?.();
    if(d.kind==='work')return {status:'succeeded',result:JSON.stringify({criteria:[{id:'task',passed:false,reason:'미충족'}],text:String(++work)})};
    if(d.kind==='review')return {status:'succeeded',result:JSON.stringify({criteria:[],feedback:'범위 내 수정'})};
    return {status:outcome,reason:'판단 결과 미확인'};
  }});
  const worker=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),reviewer=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({workerId:worker.id,reviewerId:reviewer.id,decisionFlow:true,delegateDecisions:true,criteria:[{id:'task',type:'actor',label:'작업'},{id:'confirm',type:'manual',label:'확인'}]});
  const run=f.engine.run(r.id);run.requiresReservation=true;run.reservationSkipped=true;f.store.put('runs',run);f.engine.change(r.id,'resume');
  for(let n=0;n<8;n++)await f.cycle();
  assert.deepEqual(f.calls.map(c=>c.delivery.kind),['work','work','review','decision']);
  assert.equal(f.store.where('deliveries','runId',r.id).find(d=>d.kind==='decision').status,outcome);
  assert.equal(f.engine.run(r.id).criteria.find(c=>c.id==='confirm').status,'pending');
  const card=f.engine.decisions({}).items.find(item=>item.runId===r.id && item.kind==='decision');
  assert.match(card.summary,/복구 판단을 확인/);assert.match(card.detail,/판단 결과 미확인/);
});





// 결함 40: 리뷰가 도구 거절로 refused가 되면 읽기 도구만 쓰라는 안내를 붙여 한 번 다시 보낸다.
test('review refused by a tool denial is resent once with the read-tools-only note; a second answer completes the goal',async t=>{
  let reviews=0;
  const f=await fixture(t,{deliver:async(s,d)=>{
    if(d.kind==='review'){reviews++;if(reviews===1)return{status:'refused',nativeId:s.nativeId||id(),result:'',denials:[{tool:'Bash',target:'ls'}],providerFailed:false,reason:'승인이 필요한 도구가 거절됐습니다. CLI의 권한 설정을 확인하세요.'};
      return{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[{id:'c2',passed:true,reason:'Verified review'}],feedback:'ok'}),_body:d.body};}
    return{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[{id:'c1',passed:true,reason:'Actor assessment'}]})};}});
  const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
  const r=await f.create({reviewerId:reviewer.id,criteria:[{type:'actor',label:'Actor criterion'},{type:'reviewer',label:'Review criterion'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.cycle();
  assert.equal(reviews,2,'resent once');
  assert.match(f.calls.filter(c=>c.delivery.kind==='review').at(-1).delivery.body,/읽기 도구\(Read·Grep·Glob\)만/);
  assert.equal(f.engine.run(r.id).status,'completed');
});

test('review refused by a tool denial twice: one resend only, reason says the review could not answer because of the tool denial',async t=>{
  let reviews=0;
  const f=await fixture(t,{deliver:async(s,d)=>{
    if(d.kind==='review'){reviews++;return{status:'refused',nativeId:s.nativeId||id(),result:'',denials:[{tool:'Bash',target:'ls'}],providerFailed:false,reason:'승인이 필요한 도구가 거절됐습니다. CLI의 권한 설정을 확인하세요.'};}
    return{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[{id:'c1',passed:true,reason:'Actor assessment'}]})};}});
  const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
  const r=await f.create({reviewerId:reviewer.id,criteria:[{type:'actor',label:'Actor criterion'},{type:'reviewer',label:'Review criterion'}]});
  f.engine.change(r.id,'resume');await f.cycle();await f.cycle();await f.cycle();
  assert.equal(reviews,2);
  const run=f.engine.run(r.id);assert.match(run.reason,/리뷰가 도구 거절로 답하지 못했습니다/);
});

test('quiet mode: review refused by tool denials twice with a finished work result becomes a provisional-style wait (review criterion turns into a user check), not blocked',async t=>{
  const { quietReady, forceQuiet } = await import('./helpers/quiet-v2.js');
  let reviews=0;
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-q ')));
  const store=new Store(),adapters=new CliAdapters();
  adapters.deliver=async(s,d)=>{
    if(d.kind==='review'){reviews++;return{status:'refused',nativeId:s.nativeId||id(),result:'',denials:[{tool:'Bash',target:'ls'}],providerFailed:false,reason:'승인이 필요한 도구가 거절됐습니다. CLI의 권한 설정을 확인하세요.'};}
    return{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[{id:'c1',passed:true,reason:'Actor assessment'}]})};};
  const engine=new Engine(store,{adapters});t.after(async()=>{await engine.shutdown();store.close();});
  const project=engine.createProject({name:'Q'});
  const seats=await quietReady(engine,store,project.id,{cwd,folder:cwd});
  forceQuiet(store,project.id);
  const r=await engine.createRun({projectId:project.id,sessionId:seats.worker.id,reviewerId:seats.reviewer.id,decisionFlow:false,goal:'일',criteria:[{type:'actor',label:'Actor criterion'},{type:'reviewer',label:'Review criterion'}]});
  engine.change(r.id,'resume');
  for(let i=0;i<4;i++){await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise));}
  const run=engine.run(r.id);
  assert.equal(reviews,2);assert.equal(run.status,'awaiting_user');
  const c=run.criteria.find(x=>x.label.startsWith('Review criterion'));assert.equal(c.type,'manual');assert.equal(c.origin.kind,'review_unavailable');assert.match(c.label,/리뷰 없음/);
});

// 결함 42: 재시작 직후 아직 쓰지 않은 세션(restartRecovered)은 다시 시도·재개에서 자동으로 되살아난다. 진짜 끊김은 여전히 재연결을 요구한다.
test('resume after a restart revives restartRecovered sessions; a real disconnect still asks to reconnect first',async t=>{
  const f=await fixture(t);
  const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
  const r=await f.create({reviewerId:reviewer.id,criteria:[{type:'actor',label:'A'},{type:'reviewer',label:'R'}]});
  f.engine.change(r.id,'pause');
  const mark=(id,extra)=>{const s=f.store.get('sessions',id);Object.assign(s,{state:'disconnected'},extra);f.store.put('sessions',s);};
  mark(reviewer.id,{connectionIssue:{code:'X',message:'끊김',at:1}});
  assert.throws(()=>f.engine.change(r.id,'resume'),/리뷰 에이전트를 먼저 재연결/,'a real disconnect');
  const s=f.store.get('sessions',reviewer.id);delete s.connectionIssue;s.restartRecovered=true;f.store.put('sessions',s);
  mark(f.session.id,{restartRecovered:true});
  f.engine.change(r.id,'resume');
  assert.ok(['prepared','idle'].includes(f.engine.session(reviewer.id).state));assert.ok(['prepared','idle'].includes(f.engine.session(f.session.id).state));
  assert.equal(f.engine.session(reviewer.id).restartRecovered,undefined);
});

// 결함 43: 재시작 표식 세션은 어떤 전달 종류든 보내기 직전에 되살아나고, 앱 쪽 일시 상태의 실패는 autopilot 연속 실패 수에 들어가지 않는다.
test('enqueue of any delivery kind revives a restartRecovered session; transient app failures do not count toward autopilot failures',async t=>{
  const f=await fixture(t);
  const r=await f.create({criteria:[{type:'actor',label:'A'}]});
  f.engine.change(r.id,'pause');
  const s=f.store.get('sessions',f.session.id);Object.assign(s,{state:'disconnected',restartRecovered:true});f.store.put('sessions',s);
  assert.doesNotThrow(()=>f.engine.enqueue(f.engine.run(r.id),f.session.id,'decision'));
  assert.ok(['prepared','idle'].includes(f.engine.session(f.session.id).state));
  const project=f.engine.createProject({name:'AP'});const p=f.store.get('projects',project.id);p.autopilot={steps:0,failures:0,log:[],stopped:null,mode:'auto',generation:1};f.store.put('projects',p);
  for(let i=0;i<4;i++)f.engine.autopilotFail(project.id,new Error('에이전트가 수신 가능 상태가 아닙니다.'));
  assert.equal(f.store.get('projects',project.id).autopilot.failures,0);assert.equal(f.store.get('projects',project.id).autopilot.stopped,null);
  for(let i=0;i<4;i++)f.engine.autopilotFail(project.id,new Error('진짜 실패'));
  assert.ok(f.store.get('projects',project.id).autopilot.stopped,'real failures still stop it');
});
