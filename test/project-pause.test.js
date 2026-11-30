import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, copyFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { id } from '../src/core/util.js';

function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};}
const jobs=engine=>Promise.all([...engine.running.values()].map(j=>j.promise));

async function fixture(t,{deliver,verifier,clock}={}){
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-pause-')));
  const store=new Store(),calls=[],adapters=new CliAdapters();
  adapters.deliver=async(s,d,opts)=>{calls.push({session:s,delivery:d});return deliver?deliver(s,d,opts):{status:'succeeded',nativeId:s.nativeId||id(),result:'partial'};};
  const engine=new Engine(store,{adapters,verifier,now:clock?()=>clock.t:undefined});
  const session=await engine.createSession({provider:'codex',cwd,mode:'workspace-write'});
  const project=engine.createProject({name:'Pause project'});
  t.after(async()=>{await engine.shutdown();store.close();await rm(cwd,{recursive:true,force:true});});
  const create=(options={})=>engine.createRun({sessionId:session.id,projectId:project.id,decisionFlow:false,goal:'Small local task',criteria:[{label:'proof',type:'file',path:'proof.txt'}],...options});
  const cycle=async()=>{await engine.tick();await jobs(engine);};
  return{cwd,store,engine,session,project,calls,create,cycle};
}

test('pause lets the claimed turn finish and be verified, sends nothing new, then holds with a checkpoint',async t=>{
  const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());
  const f=await fixture(t,{deliver:async s=>{entered.resolve();await gate.promise;return{status:'succeeded',nativeId:s.nativeId||id(),result:'first part done. token=abc123SECRETVALUE'};}});
  const r=await f.create();f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  const outcome=f.engine.pauseProject(f.project.id);
  assert.deepEqual(outcome.results.map(x=>x.outcome),['pausing']);assert.equal(f.engine.run(r.id).status,'pausing');
  assert.equal(f.engine.run(r.id).projectPause.priorStatus,'waiting_result');
  assert.ok(f.engine.pauseView()[r.id].inflight.length>=1);
  // Nothing new while it finishes: not through tick, not through an explicit enqueue.
  await f.engine.tick();await f.engine.tick();assert.equal(f.calls.length,1);
  assert.throws(()=>f.store.transaction(()=>f.engine.enqueue(f.engine.run(r.id),f.session.id,'work','x','y')),/일시정지/);
  assert.throws(()=>f.engine.resumeProject(f.project.id),/마무리/);
  assert.throws(()=>f.engine.change(r.id,'resume'),/마무리/);
  gate.resolve();await jobs(f.engine);
  assert.equal(f.engine.run(r.id).status,'pausing');await f.engine.tick();
  const run=f.engine.run(r.id);assert.equal(run.status,'paused');assert.equal(f.calls.length,1);assert.equal(f.store.all('deliveries').length,1);
  assert.equal(run.criteria[0].evidence.length,1,'verification of the arrived result is recorded');
  const cp=run.pauseCheckpoint,member=cp.sessions[0];
  assert.equal(cp.pauseId,run.projectPause.id);assert.equal(member.sessionId,f.session.id);assert.equal(member.lastDelivery.kind,'work');assert.equal(member.finishedDuringPause.length,1);
  assert.equal(cp.goal.iteration,1);assert.equal(cp.goal.passed,0);assert.equal(cp.goal.total,1);assert.deepEqual(cp.goal.remaining,['proof']);
  assert.doesNotMatch(JSON.stringify(cp),/abc123SECRETVALUE/);assert.equal(cp.sessions.length,1);
  assert.ok(f.store.events(0,1000).some(e=>e.kind==='project.paused'&&e.data.runId===r.id));
  for(let i=0;i<5;i++)await f.cycle();assert.equal(f.calls.length,1);
  const resumed=f.engine.resumeProject(f.project.id);assert.deepEqual(resumed.results.map(x=>x.outcome),['resumed']);
  assert.equal(f.engine.run(r.id).projectPause,null);assert.equal(f.engine.run(r.id).pauseHistory.length,1);assert.ok(f.engine.run(r.id).pauseCheckpoint);
  await f.cycle();assert.equal(f.calls.length,2);
});

test('without in-flight work the goal pauses at once and queued requests, nudges and auto-continue stay silent',async t=>{
  const clock={t:Date.now()},f=await fixture(t,{clock});
  const r=await f.create({nudge:{enabled:true,mode:'idle',intervalMinutes:1,expiryMinutes:600}});
  f.engine.change(r.id,'resume');
  f.store.transaction(()=>{f.engine.enqueue(f.engine.run(r.id),f.session.id,'work','queued-1','body');});
  const outcome=f.engine.pauseProject(f.project.id);assert.deepEqual(outcome.results.map(x=>x.outcome),['paused']);
  assert.equal(f.store.get('deliveries','queued-1').status,'cancelled');
  for(let i=0;i<4;i++){clock.t+=61000;await f.cycle();}
  assert.equal(f.calls.length,0);assert.equal(f.engine.run(r.id).status,'paused');
});

test('a goal that completes while pausing is completed; one that needs a review only records it and waits',async t=>{
  let cwd;
  const f=await fixture(t,{deliver:async s=>{await writeFile(path.join(cwd,'proof.txt'),'ok');return{status:'succeeded',nativeId:s.nativeId||id(),result:'done'};}});cwd=f.cwd;
  const gateless=await f.create();f.engine.change(gateless.id,'resume');
  // Hold the delivery inside the adapter to give pauseProject an in-flight turn.
  const gate=deferred(),entered=deferred(),original=f.engine.adapters.deliver;t.after(()=>gate.resolve());
  f.engine.adapters.deliver=async(...args)=>{entered.resolve();await gate.promise;return original(...args);};
  await f.engine.tick();await entered.promise;f.engine.pauseProject(f.project.id);gate.resolve();await jobs(f.engine);
  assert.equal(f.engine.run(gateless.id).status,'completed');assert.equal(f.calls.length,1);
  assert.equal(f.engine.run(gateless.id).criteria[0].status,'passed');
});

test('review that would be sent after completion is held with the verification saved, then requested after resume',async t=>{
  let cwd;
  const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());
  const f=await fixture(t,{deliver:async(s,d)=>{if(d.kind==='review')return{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[],feedback:'looks good'})};entered.resolve();await gate.promise;await writeFile(path.join(cwd,'proof.txt'),'ok');return{status:'succeeded',nativeId:s.nativeId||id(),result:'done'};}});cwd=f.cwd;
  const reviewer=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only',role:'reviewer'});
  const r=await f.create({reviewerId:reviewer.id,reviewPolicy:'completion'});f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  f.engine.pauseProject(f.project.id);gate.resolve();await jobs(f.engine);await f.engine.tick();
  let run=f.engine.run(r.id);assert.equal(run.status,'paused');assert.equal(run.reviewPending,true);assert.equal(f.calls.filter(c=>c.delivery.kind==='review').length,0);
  assert.equal(run.criteria[0].status,'passed');assert.equal(run.pauseCheckpoint.goal.reviewPending,true);assert.equal(f.calls.length,1);
  f.engine.resumeProject(f.project.id);await f.cycle();
  assert.equal(f.calls.filter(c=>c.delivery.kind==='review').length,1);assert.equal(f.calls.filter(c=>c.delivery.kind==='work').length,1);
});

test('only goals paused by the project are resumed; individual pauses, blocked and finished goals are untouched',async t=>{
  const f=await fixture(t);
  const second=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'}),third=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  const a=await f.create(),b=await f.create({sessionId:second.id,goal:'Second goal'}),c=await f.create({sessionId:third.id,goal:'Third goal'});
  f.engine.change(a.id,'resume');f.engine.change(c.id,'resume');   // a and c run, b stays individually paused
  const outcome=f.engine.pauseProject(f.project.id);
  const by=Object.fromEntries(outcome.results.map(x=>[x.runId,x]));
  assert.equal(by[a.id].outcome,'paused');assert.equal(by[c.id].outcome,'paused');assert.equal(by[b.id].outcome,'skipped');assert.match(by[b.id].reason,/개별/);
  assert.equal(f.engine.run(b.id).projectPause??null,null);
  const a1=f.engine.run(a.id),c1=f.engine.run(c.id);assert.equal(a1.projectPause.id,c1.projectPause.id);
  f.engine.change(c.id,'resume');   // explicit resume of one goal takes it out of the project pause
  assert.equal(f.engine.run(c.id).projectPause,null);
  const resumed=f.engine.resumeProject(f.project.id);assert.deepEqual(resumed.results.map(x=>x.runId),[a.id]);
  assert.equal(f.engine.run(b.id).status,'paused');assert.equal(f.engine.run(b.id).projectPause??null,null);
  assert.throws(()=>f.engine.resumeProject(f.project.id),/재개할/);
  assert.throws(()=>f.engine.pauseProject('missing'),/프로젝트/);
});

test('user-decision wait is restored as a quiet wait without sending anything',async t=>{
  const f=await fixture(t);
  const r=await f.create({criteria:[{label:'sign-off',type:'manual'}]});f.engine.change(r.id,'resume');await f.cycle();
  assert.equal(f.engine.run(r.id).status,'awaiting_user');assert.equal(f.calls.length,1);
  f.engine.pauseProject(f.project.id);assert.equal(f.engine.run(r.id).status,'paused');assert.equal(f.engine.run(r.id).projectPause.resumeAs,'awaiting_user');
  f.engine.resumeProject(f.project.id);assert.equal(f.engine.run(r.id).status,'awaiting_user');
  for(let i=0;i<3;i++)await f.cycle();assert.equal(f.calls.length,1);
});

test('a saved but unverified result resumes at evaluation without another model request',async t=>{
  let cwd;
  const f=await fixture(t,{deliver:async s=>{await writeFile(path.join(cwd,'proof.txt'),'ok');return{status:'succeeded',nativeId:s.nativeId||id(),result:'saved'};}});cwd=f.cwd;
  const r=await f.create();f.engine.change(r.id,'resume');
  // Persist a successful reply without running evaluation, as after a crash between the two phases.
  await writeFile(path.join(cwd,'proof.txt'),'ok');
  const delivery=f.engine.enqueue(f.engine.run(r.id),f.engine.workSession(f.engine.run(r.id)),'work');
  f.engine.finish(delivery.id,{status:'succeeded',nativeId:id(),result:'saved'});
  const run=f.engine.run(r.id);run.pendingEvaluation=delivery.id;f.store.put('runs',run);
  f.engine.pauseProject(f.project.id);assert.equal(f.engine.run(r.id).status,'paused');
  f.engine.resumeProject(f.project.id);assert.equal(f.engine.run(r.id).status,'evaluating');
  await f.cycle();assert.equal(f.engine.run(r.id).status,'completed');assert.equal(f.calls.length,0);
});

test('time spent in a project pause is excluded from the time limit and extends the nudge window',async t=>{
  const clock={t:Date.now()},f=await fixture(t,{clock});
  const r=await f.create({maxMinutes:1,nudge:{enabled:false,mode:'idle',intervalMinutes:15,expiryMinutes:120}});
  f.engine.change(r.id,'resume');await f.cycle();assert.equal(f.engine.run(r.id).status,'ready');
  clock.t+=20000;f.engine.pauseProject(f.project.id);
  const before=f.engine.run(r.id).nudge,expires=before.expiresAt,due=before.nextDue;
  clock.t+=3*3600000;                                    // far longer than the one-minute limit
  f.engine.resumeProject(f.project.id);
  let run=f.engine.run(r.id);assert.equal(run.pausedMs,3*3600000);assert.equal(run.nudge.expiresAt,expires+3*3600000);assert.equal(run.nudge.nextDue,due+3*3600000);
  assert.notEqual(run.status,'limit_reached');await f.engine.tick();assert.notEqual(f.engine.run(r.id).status,'limit_reached');
  clock.t+=30000;await f.engine.tick();assert.notEqual(f.engine.run(r.id).status,'limit_reached');   // 20s + 30s of real work
  clock.t+=40000;await f.engine.tick();assert.equal(f.engine.run(r.id).status,'limit_reached');       // 90s of real work
  assert.equal(f.engine.run(r.id).reason,'시간 상한에 도달했습니다.');
});

test('an individual pause is excluded from the time limit like a project pause',async t=>{
  const clock={t:Date.now()},f=await fixture(t,{clock});
  const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');await f.cycle();
  clock.t+=20000;f.engine.change(r.id,'pause');clock.t+=3*3600000;f.engine.change(r.id,'resume');
  const run=f.engine.run(r.id);assert.equal(run.pausedMs,3*3600000);assert.equal(f.engine.elapsed(run),20000);assert.equal(run.projectPause??null,null);
});

test('pausing and the pause marker survive a restart; nothing resumes or sends on its own',async t=>{
  const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-pause-db-'))),file=path.join(dir,'a.sqlite'),crash=path.join(dir,'crash.sqlite');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());const store=new Store(file),adapters=new CliAdapters();let calls=0;
  adapters.deliver=async s=>{calls++;entered.resolve();await gate.promise;return{status:'succeeded',nativeId:s.nativeId||id(),result:'late'};};
  const engine=new Engine(store,{adapters});
  const session=await engine.createSession({provider:'codex',cwd:dir,mode:'workspace-write'}),project=engine.createProject({name:'P'});
  const run=await engine.createRun({sessionId:session.id,projectId:project.id,decisionFlow:false,goal:'g',criteria:[{label:'proof',type:'file',path:'proof.txt'}]});
  engine.change(run.id,'resume');await engine.tick();await entered.promise;engine.pauseProject(project.id);assert.equal(engine.run(run.id).status,'pausing');
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');await copyFile(file,crash);   // the process "dies" while the turn is still running
  gate.resolve();await engine.shutdown();store.close();
  const restored=new Store(crash);restored.recover();
  const adapters2=new CliAdapters();adapters2.deliver=async()=>{calls++;return{status:'succeeded',nativeId:id(),result:'x'};};
  const engine2=new Engine(restored,{adapters:adapters2});
  assert.equal(engine2.run(run.id).status,'pausing');assert.ok(engine2.run(run.id).projectPause);
  const before=calls;for(let i=0;i<4;i++){await engine2.tick();await jobs(engine2);}
  const settled=engine2.run(run.id);assert.equal(settled.status,'paused');assert.ok(settled.pauseCheckpoint);assert.equal(calls,before);assert.equal(settled.restartRecovery??null,null);
  // The interrupted request is uncertain, so the resume is reported as held, never resent.
  const held=engine2.resumeProject(project.id);assert.equal(held.results[0].outcome,'held');assert.match(held.results[0].reason,/불확실/);
  assert.equal(engine2.run(run.id).status,'paused');assert.equal(calls,before);
  await engine2.shutdown();restored.close();
});

test('graceful shutdown settles a pausing goal; its marker is not treated as a restart recovery',async t=>{
  const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());const f=await fixture(t,{deliver:async s=>{entered.resolve();await gate.promise;return{status:'succeeded',nativeId:s.nativeId||id(),result:'late'};}});
  const r=await f.create();f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;f.engine.pauseProject(f.project.id);
  f.engine.beginShutdown('wait');gate.resolve();await f.engine.shutdown('wait');
  const run=f.engine.run(r.id);assert.equal(run.status,'paused');assert.ok(run.projectPause);assert.ok(run.pauseCheckpoint);assert.equal(run.restartRecovery??null,null);
});

test('a program stop during the project-pause wrap-up is excluded from the time limit',async t=>{
  const clock={t:Date.now()},gate=deferred(),entered=deferred();t.after(()=>gate.resolve());
  const f=await fixture(t,{clock,deliver:async s=>{entered.resolve();await gate.promise;return{status:'succeeded',nativeId:s.nativeId||id(),result:'late'};}});
  const r=await f.create({maxMinutes:1});f.engine.change(r.id,'resume');await f.engine.tick();await entered.promise;
  clock.t+=10000;f.engine.pauseProject(f.project.id);assert.equal(f.engine.run(r.id).status,'pausing');assert.equal(f.engine.run(r.id).pausedAt??null,null);
  clock.t+=5000;f.engine.beginShutdown('wait');const stopped=clock.t;
  assert.equal(f.engine.run(r.id).status,'pausing');assert.equal(f.engine.run(r.id).pausedAt,stopped);
  gate.resolve();await f.engine.shutdown('wait');assert.equal(f.engine.run(r.id).status,'paused');assert.equal(f.engine.run(r.id).pausedAt,stopped,'settling does not reopen it');
  clock.t+=2*3600000;f.store.recover(clock.t);f.engine.closed=false;f.engine.draining=false;
  const s=f.engine.session(f.session.id);s.state='idle';f.store.put('sessions',s);
  f.engine.resumeProject(f.project.id);const run=f.engine.run(r.id);
  assert.notEqual(run.status,'limit_reached');assert.equal(run.pausedMs,2*3600000);assert.equal(run.pausedAt,null);assert.equal(f.engine.elapsed(run),15000);
});

// ---- reservations ---------------------------------------------------------------
async function reservationFixture(t,options={}){
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-pause-res-'))),store=new Store(),calls=[];
  let now=1000;
  const resources=new TaskResourceController({store,nodeId:'local-test-node',now:()=>now,inventory:async()=>({resources:[{localId:'virtual-cpu',kind:'cpu',name:'Virtual slot',details:{cores:1}}],observations:{gpuInventory:'unavailable'}})});
  await resources.initialize();resources.configure({enabled:true,hostNodeId:'local-test-node'});
  resources.sharedHardware.share(resources.scheduler.snapshot().resources[0].id,true,'test');      // 공유 하드웨어가 없으면 계획 단계를 건너뛴다(WO-7a)
  const adapters=new CliAdapters();adapters.createApp=async s=>Object.assign(s,{nativeId:id(),state:'idle',appHostId:'local'});
  adapters.deliver=async(s,d)=>{
    calls.push({session:s,delivery:d});
    if(d.kind==='resource_plan')return{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[],resourcePlan:{scope:'managed-turn',resourceIds:[resources.scheduler.snapshot().resources[0].id],purpose:'Virtual managed request test',startAt:now,durationMs:1000}})};
    if(options.deliver)return options.deliver(s,d);
    return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'No-load managed request completed'}]})};
  };
  const engine=new Engine(store,{adapters,resources,now:()=>now});
  const project=engine.createProject({name:'Reservations'});
  t.after(async()=>{await engine.shutdown();store.close();await rm(cwd,{recursive:true,force:true});});
  const session=await engine.createSession({provider:'codex',cwd,mode:'read-only'});
  const create=(s=session,extra={})=>engine.createRun({workMode:'general',sessionId:s.id,projectId:project.id,goal:'Virtual test',description:'Report the requested marker without running tools or a hardware job.',...extra});
  const cycle=async()=>{await engine.tick();await jobs(engine);};
  return{cwd,store,engine,resources,adapters,session,project,calls,create,cycle,advance:n=>{now+=n;}};
}

test('an approved but unstarted reservation is released on pause and the saved plan is re-reserved after resume without another plan request',async t=>{
  const f=await reservationFixture(t),run=await f.create();f.engine.change(run.id,'resume');await f.cycle();
  assert.equal(f.calls.length,1);assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'reserved');
  const planDelivery=f.engine.run(run.id).resourcePlan.deliveryId;
  f.engine.pauseProject(f.project.id);
  let state=f.engine.run(run.id);assert.equal(state.status,'paused');
  assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'cancelled');
  assert.equal(state.resourcePlan.deliveryId,planDelivery);assert.equal(state.resourcePlan.generation,1);assert.deepEqual(state.resourcePlan.reservationIds,[]);
  assert.equal(state.resourcePlan.history[0].reservationIds.length,1);
  assert.deepEqual(state.pauseCheckpoint.goal.reservations.map(x=>x.release),['released']);
  assert.equal(f.engine.pauseView()[run.id].release[0].release,'released');
  for(let i=0;i<3;i++)await f.cycle();assert.equal(f.calls.length,1);
  f.engine.resumeProject(f.project.id);await f.cycle();await f.cycle();
  assert.equal(f.calls.filter(c=>c.delivery.kind==='resource_plan').length,1,'plan is reused');assert.equal(f.calls.filter(c=>c.delivery.kind==='work').length,1);
  assert.equal(f.engine.run(run.id).status,'completed');
  const rows=f.resources.scheduler.snapshot().reservations;assert.deepEqual(rows.map(r=>r.status),['cancelled','completed']);
});

test('time spent waiting for a shared hardware reservation still counts against the time limit',async t=>{
  const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());
  const f=await reservationFixture(t,{deliver:async(s,d)=>{if(d.runId===first.id){entered.resolve();await gate.promise;}return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'done'}]})};}});
  const other=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
  const first=await f.create(),second=await f.create(other,{maxMinutes:1});
  f.engine.change(first.id,'resume');await f.cycle();f.engine.change(second.id,'resume');await f.engine.tick();await f.engine.running.get(other.id).promise;await entered.promise;
  assert.deepEqual(f.resources.scheduler.snapshot().reservations.map(r=>r.status),['running','queued']);
  const before=f.engine.elapsed(f.engine.run(second.id));f.advance(90000);
  const waiting=f.engine.run(second.id);assert.equal(waiting.pausedAt??null,null);assert.equal(f.engine.elapsed(waiting),before+90000);
});

test('a queued reservation behind a running lane is released on pause and does not take the slot afterwards',async t=>{
  const gate=deferred(),entered=deferred();t.after(()=>gate.resolve());
  const f=await reservationFixture(t,{deliver:async(s,d)=>{if(d.runId===first.id){entered.resolve();await gate.promise;}return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'done'}]})};}});
  const other=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
  const first=await f.create(),second=await f.create(other);
  f.engine.change(first.id,'resume');await f.cycle();f.engine.change(second.id,'resume');await f.engine.tick();await f.engine.running.get(other.id).promise;await entered.promise;
  assert.deepEqual(f.resources.scheduler.snapshot().reservations.map(r=>r.status),['running','queued']);
  f.engine.pauseProject(f.project.id);   // pauses both: the running lane keeps going, the queued one is released
  assert.equal(f.engine.run(second.id).status,'paused');assert.equal(f.engine.run(first.id).status,'pausing');
  assert.deepEqual(f.resources.scheduler.snapshot().reservations.map(r=>r.status),['running','cancelled']);
  gate.resolve();await jobs(f.engine);await f.engine.tick();
  assert.equal(f.engine.run(first.id).status,'completed');assert.equal(f.engine.run(second.id).status,'paused');
  assert.deepEqual(f.resources.scheduler.snapshot().reservations.map(r=>r.status),['completed','cancelled']);
  f.engine.resumeProject(f.project.id);for(let i=0;i<3;i++)await f.cycle();
  assert.equal(f.engine.run(second.id).status,'completed');
});
