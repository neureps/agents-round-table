import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { id } from '../src/core/util.js';
import { ResourceExecutor, virtualNoLoadExecutor } from '../src/hardware/resource-executor.js';

const inventory=async()=>({resources:[{localId:'virtual-cpu',kind:'cpu',name:'Virtual no-load slot',details:{cores:1}}],observations:{gpuInventory:'unavailable'}});
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};}
async function fixture(t,options={}){
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-admission-'))),store=new Store(),calls=[];
  let now=1000;const resources=new TaskResourceController({store,nodeId:'local-test-node',inventory:options.inventory||inventory,now:()=>now,...(options.executorSetup?options.executorSetup(store):{})});await resources.initialize();
  resources.configure({enabled:true,hostNodeId:'local-test-node'});
  // 공유 하드웨어가 하나도 등록돼 있지 않으면 계획 단계를 건너뛴다(WO-7a). 이 시험은 계획·예약 흐름을 보므로 이 기기의 슬롯을 공유로 등록해 둔다.
  if(!options.noShare)resources.sharedHardware.share(resources.scheduler.snapshot().resources[0].id,true,'test');
  const adapters=new CliAdapters();adapters.createApp=async s=>Object.assign(s,{nativeId:id(),state:'idle',appHostId:'local'});
  adapters.deliver=async(s,d)=>{
    calls.push({session:s,delivery:d});
    if(d.kind==='resource_plan')return{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[],resourcePlan:{scope:'managed-turn',resourceIds:[resources.scheduler.snapshot().resources[0].id],purpose:'Virtual managed request test',startAt:now,durationMs:1000}})};
    const snapshot=resources.scheduler.snapshot();
    if(!options.noShare){assert.ok(d.resourceGate);
      assert.ok(d.resourceGate.reservationIds.every(k=>snapshot.reservations.some(r=>r.id===k&&r.status==='running'&&r.executionId===d.id)));}
    if(options.deliver)return options.deliver(s,d);
    return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'No-load managed request completed'}]})};
  };
  const engine=new Engine(store,{adapters,resources,now:()=>now});
  const session=await engine.createSession({provider:'codex',cwd,mode:'read-only'});
  t.after(async()=>{await engine.shutdown();store.close();await rm(cwd,{recursive:true,force:true});});
  const cycle=async()=>{await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise));};
  const create=(s=session,extra={})=>engine.createRun({workMode:'general',sessionId:s.id,goal:'Virtual test',description:'Report the requested marker without running tools or a hardware job.',...extra});
  return{cwd,store,engine,resources,adapters,session,calls,cycle,create,advance:n=>{now+=n;}};
}

test('general task plans as its actual agent, reserves before dispatch, verifies and releases with a managed-request verification record',async t=>{
  const f=await fixture(t),run=await f.create();f.engine.change(run.id,'resume');
  await f.cycle();assert.equal(f.calls.length,1);assert.equal(f.calls[0].delivery.kind,'resource_plan');assert.equal(f.calls[0].session.mode,'read-only');
  let reservation=f.resources.scheduler.snapshot().reservations[0];assert.equal(reservation.status,'reserved');assert.equal(reservation.sessionId,f.engine.session(f.session.id).nativeId);
  assert.equal(f.engine.run(run.id).iteration,0);
  await f.cycle();assert.equal(f.calls.length,2);assert.equal(f.calls[1].delivery.kind,'work');assert.match(f.calls[1].delivery.body,/Report the requested marker/);
  reservation=f.resources.scheduler.snapshot().reservations[0];assert.equal(reservation.status,'completed');assert.match(reservation.evidence,/managed-turn only/);
  assert.equal(f.engine.run(run.id).status,'completed');assert.equal(f.engine.run(run.id).iteration,1);
  for(let i=0;i<10;i++)await f.cycle();assert.equal(f.calls.length,2);
});

test('two real engine lanes conflict without model polling; overrun holds and finish hands off exactly once',async t=>{
  const first=deferred(),entered=deferred(),f=await fixture(t,{deliver:async(s,d)=>{if(d.runId===firstRun.id){entered.resolve();await first.promise;}return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'Virtual completion'}]})};}});
  const secondSession=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'});
  const firstRun=await f.create(),secondRun=await f.create(secondSession);
  f.engine.change(firstRun.id,'resume');await f.cycle();
  f.engine.change(secondRun.id,'resume');await f.engine.tick();
  await f.engine.running.get(secondSession.id).promise;await entered.promise;
  let reservations=f.resources.scheduler.snapshot().reservations;assert.deepEqual(reservations.map(r=>r.status),['running','queued']);
  f.advance(2000);for(let i=0;i<5;i++)await f.engine.tick();
  reservations=f.resources.scheduler.snapshot().reservations;assert.deepEqual(reservations.map(r=>r.status),['running','queued']);assert.equal(f.calls.length,3);
  first.resolve();await f.engine.running.get(f.session.id).promise;
  assert.equal(f.resources.scheduler.snapshot().reservations[1].status,'reserved');await f.cycle();
  assert.equal(f.engine.run(secondRun.id).status,'completed');assert.equal(f.calls.length,4);
  assert.equal(f.store.events(0,1000).filter(e=>e.kind==='resource.started').length,2);
});

test('cancelling a reservation between queue and claim prevents the adapter call and creates no partial start',async t=>{
  const f=await fixture(t),run=await f.create();f.engine.change(run.id,'resume');await f.cycle();
  const current=f.engine.run(run.id),session=f.engine.session(f.session.id),delivery=f.engine.enqueue(current,session.id,'work');
  current.status='waiting_result';f.store.put('runs',current);
  const reservation=f.resources.scheduler.snapshot().reservations[0];f.resources.scheduler.cancel(f.resources.actor(session),reservation.id);
  await f.engine.dispatch(delivery.id,new AbortController().signal);
  assert.equal(f.calls.length,1);assert.equal(f.store.get('deliveries',delivery.id).status,'not_sent');assert.equal(f.engine.run(run.id).status,'blocked');
  assert.equal(f.store.events(0,1000).filter(e=>e.kind==='resource.started').length,0);
});

test('uncertain execution retains the running claim past its estimate and cannot create a replacement request',async t=>{
  const f=await fixture(t,{deliver:async()=>({status:'uncertain',reason:'Lost acknowledgement after dispatch'})}),run=await f.create();
  f.engine.change(run.id,'resume');await f.cycle();await f.cycle();assert.equal(f.engine.run(run.id).status,'blocked');
  f.advance(5000);for(let i=0;i<10;i++)await f.engine.tick();
  assert.equal(f.calls.length,2);assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'running');
  assert.throws(()=>f.engine.change(run.id,'resume'),/불확실/);
});

test('a user pause retains the completed response and its validation reservation; resume makes no second agent call',async t=>{
  const gate=deferred(),entered=deferred(),f=await fixture(t,{deliver:async(s)=>{entered.resolve();await gate.promise;return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'Virtual completion'}]})};}}),run=await f.create();
  f.engine.change(run.id,'resume');await f.cycle();await f.engine.tick();await entered.promise;f.engine.change(run.id,'pause');gate.resolve();await f.engine.running.get(f.session.id).promise;
  assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'running');assert.equal(f.engine.run(run.id).status,'paused');
  f.engine.change(run.id,'resume');await f.cycle();assert.equal(f.calls.length,2);assert.equal(f.engine.run(run.id).status,'completed');assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'completed');
});

test('remote hub selection cannot silently schedule locally; GPU planning cannot pretend a model reply proves job completion',async t=>{
  const f=await fixture(t);f.resources.configure({enabled:true,hostNodeId:'other-test-node'});
  const run=await f.create();assert.throws(()=>f.engine.change(run.id,'resume'),/주관 기기/);assert.equal(f.resources.status().phase,'remote-credentials-required');assert.equal(f.calls.length,0);
  f.resources.configure({enabled:true,hostNodeId:'local-test-node'});
  const gpu=f.resources.scheduler.register({kind:'agent',nodeId:'local-test-node',sessionId:'inventory-test'},{localId:'virtual-gpu',kind:'gpu',name:'Virtual GPU metadata',details:{}});
  f.adapters.deliver=async(s,d)=>({status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[],actor:{kind:'agent',nodeId:'spoofed',sessionId:'spoofed'},resourcePlan:{scope:'managed-turn',resourceIds:[gpu.id],purpose:'GPU request',startAt:1000,durationMs:1000}})});
  f.engine.change(run.id,'resume');await f.cycle();assert.equal(f.engine.run(run.id).status,'blocked');assert.match(f.engine.run(run.id).reason,/전용 실행 연결/);assert.equal(f.resources.scheduler.snapshot().reservations.length,0);
});

test('collaboration routes worker and reviewer through their own agent reservations without coordinator direct-send bypass',async t=>{
  const f=await fixture(t,{deliver:async(s,d)=>({status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:d.kind==='review'?'review':'work',passed:true,reason:'Virtual evidence'}],feedback:'Reviewed'})})});
  const coordinator=await f.engine.createSession({provider:'codex',interface:'app',connection:'desktop',cwd:f.cwd,role:'coordinator'});
  const worker=await f.engine.createSession({provider:'codex',interface:'app',connection:'desktop',cwd:f.cwd,role:'actor'});
  const reviewer=await f.engine.createSession({provider:'claude',interface:'app',cwd:f.cwd,role:'reviewer'});
  const run=await f.create(coordinator,{workMode:'collaboration',workerId:worker.id,reviewerId:reviewer.id,decisionFlow:false,criteria:[{id:'work',type:'actor',label:'Worker result'},{id:'review',type:'reviewer',label:'Independent review'}]});
  f.engine.change(run.id,'resume');for(let i=0;i<4;i++)await f.cycle();
  assert.equal(f.engine.run(run.id).status,'completed');assert.deepEqual(f.calls.map(c=>c.session.id),[worker.id,worker.id,reviewer.id,reviewer.id]);
  assert.ok(!f.calls[1].delivery.body.includes('[총괄 운영]'));assert.deepEqual(f.resources.scheduler.snapshot().reservations.map(r=>r.sessionId),[worker.nativeId,reviewer.nativeId]);
});

test('skipped plan step keeps the executor path: every work goes to the worker, with no coordinator text, also after a rejection (M1)',async t=>{
  let reviews=0;
  const f=await fixture(t,{noShare:true,deliver:async(s,d)=>{
    if(d.kind==='review'){reviews++;
      const passed=reviews>1;
      const verdict={criteria:[{id:'review',passed,reason:passed?'Now fine':'Rejected once'}],feedback:passed?'Reviewed':'Please redo it'};
      return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify(verdict)};}
    return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'work',passed:true,reason:'Virtual evidence'}]})};
  }});
  const coordinator=await f.engine.createSession({provider:'codex',interface:'app',connection:'desktop',cwd:f.cwd,role:'coordinator'});
  const worker=await f.engine.createSession({provider:'codex',interface:'app',connection:'desktop',cwd:f.cwd,role:'actor'});
  const reviewer=await f.engine.createSession({provider:'claude',interface:'app',cwd:f.cwd,role:'reviewer'});
  const criteria=[{id:'work',type:'actor',label:'Worker result'},{id:'review',type:'reviewer',label:'Independent review'}];
  const run=await f.create(coordinator,{workMode:'collaboration',workerId:worker.id,reviewerId:reviewer.id,decisionFlow:false,criteria});
  f.engine.change(run.id,'resume');for(let i=0;i<8;i++)await f.cycle();
  const current=f.engine.run(run.id);
  assert.equal(current.requiresReservation,true,'the executor path flag is not switched off');
  assert.equal(current.reservationSkipped,true,'the reservation steps are skipped by their own flag');
  assert.deepEqual(f.calls.map(c=>c.delivery.kind),['work','review','work','review'],'no plan request, one rejection, two works');
  assert.deepEqual(f.calls.map(c=>c.session.id),[worker.id,reviewer.id,worker.id,reviewer.id],'both works went to the worker, never to the coordinator');
  for(const call of f.calls.filter(c=>c.delivery.kind==='work'))
    assert.ok(!call.delivery.body.includes('[총괄 운영]'),'the executor does not receive the coordinator delegation text');
  assert.equal(f.resources.scheduler.snapshot().reservations.length,0);
  assert.equal(f.store.events(0,2000).filter(e=>e.kind==='run.resource_plan_skipped').length,1,'decided once at the start');
  assert.equal(current.status,'completed');
});

test('a registered shared hardware that was removed does not count: the plan step is skipped (S3)',async t=>{
  const f=await fixture(t,{noShare:true});
  const cpu=f.resources.scheduler.snapshot().resources[0];
  f.resources.sharedHardware.share(cpu.id,true,'test');
  assert.equal(f.resources.sharedRegistered(),1);
  f.resources.scheduler.change(state=>{const r=state.resources.find(x=>x.id===cpu.id);r.removedAt=Date.now();});
  assert.equal(f.resources.sharedRegistered(),0,'a removed record is not registered');
  const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();
  assert.equal(f.calls[0].delivery.kind,'work','the first request is the work, not a plan');
  assert.equal(f.engine.run(run.id).reservationSkipped,true);
});

test('an internal error before sending closes the delivery visibly as not sent, with the cause, and the model is not asked (R1)',async t=>{
  const f=await fixture(t),run=await f.create();
  f.engine.change(run.id,'resume');await f.cycle();      // the plan request and the plan
  const real=f.engine.dispatch.bind(f.engine);let boom=0;
  f.engine.dispatch=async(key,signal)=>{boom++;throw new ReferenceError('boom before send');};
  const callsBefore=f.calls.length;
  await f.cycle();
  const delivery=f.store.all('deliveries').find(d=>d.kind==='work');
  assert.ok(delivery,'a work delivery was queued');
  assert.equal(delivery.status,'not_sent','closed as not sent, not left queued');
  assert.match(delivery.reason,/보내기 전에 내부 오류가 났습니다.*boom before send/);
  assert.equal(f.calls.length,callsBefore,'the model was not asked');
  const current=f.engine.run(run.id);
  assert.equal(current.status,'blocked');assert.match(current.reason,/boom before send/);
  const error=f.store.events(0,2000).filter(e=>e.kind==='worker.error').at(-1);
  assert.deepEqual([error.data.stage,error.data.reason],['before-send','boom before send']);
  for(let i=0;i<4;i++)await f.cycle();
  assert.equal(boom,1,'the same failure does not repeat every tick');
  assert.ok(f.engine.decisions().items.some(x=>x.kind==='blocked'&&x.runId===run.id),'the decision box shows why');
  f.engine.dispatch=real;
});

test('a reserving goal still reaches the adapter exactly once per request (the dispatch name clash of R1 stays fixed)',async t=>{
  const f=await fixture(t),run=await f.create();
  f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  assert.deepEqual(f.calls.map(c=>c.delivery.kind),['resource_plan','work'],'one plan request, one work request');
  assert.equal(f.engine.run(run.id).status,'completed');
});

test('server restart reconciles the original uncertain execution and native reply without another send or start',async t=>{
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-resource-recovery-'))),filename=path.join(cwd,'private.sqlite');
  let sends=0;let store=new Store(filename),resources=new TaskResourceController({store,nodeId:'recovery-node',inventory});await resources.initialize();resources.configure({enabled:true,hostNodeId:'recovery-node'});
  resources.sharedHardware.share(resources.scheduler.snapshot().resources[0].id,true,'test');
  const adapters=new CliAdapters();adapters.createApp=async s=>Object.assign(s,{nativeId:id(),state:'idle'});
  adapters.deliver=async(s,d)=>{sends++;return d.kind==='resource_plan'?{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[],resourcePlan:{scope:'managed-turn',resourceIds:[resources.scheduler.snapshot().resources[0].id],purpose:'Virtual restart test',startAt:Date.now(),durationMs:1000}})}:{status:'uncertain',nativeId:s.nativeId,remoteTurnId:'original-virtual-turn',reason:'Transport lost after start'};};
  let engine=new Engine(store,{adapters,resources});
  const session=await engine.createSession({provider:'codex',interface:'app',connection:'app-server',cwd,creationId:id()});
  const run=await engine.createRun({workMode:'general',sessionId:session.id,goal:'Restart test',description:'No tools or workloads; report the fixed marker.'});engine.change(run.id,'resume');
  for(let i=0;i<2;i++){await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise));}
  const original=store.all('deliveries').find(d=>d.kind==='work');assert.equal(original.status,'uncertain');assert.equal(resources.scheduler.snapshot().reservations[0].status,'running');
  await engine.shutdown();store.close();
  store=new Store(filename);store.recover();resources=new TaskResourceController({store,nodeId:'recovery-node',inventory});await resources.initialize();
  assert.equal(resources.scheduler.snapshot().reservations[0].status,'uncertain');
  const restored=new CliAdapters();restored.deliver=async()=>{throw new Error('Recovery must not send');};
  restored.inspectExisting=async s=>({nativeId:s.nativeId,state:'idle'});
  restored.recoverReply=async s=>({status:'succeeded',nativeId:s.nativeId,remoteTurnId:'original-virtual-turn',result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'Original no-load native turn is completed'}]})});
  engine=new Engine(store,{adapters:restored,resources});
  t.after(async()=>{await engine.shutdown();store.close();await rm(cwd,{recursive:true,force:true});});
  for(let i=0;i<6;i++){await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise).concat([...engine.restartChecks.values()],[...engine.replyChecks.values()]));}
  assert.equal(sends,2);assert.equal(store.all('deliveries').length,2);assert.equal(engine.run(run.id).status,'completed');assert.equal(engine.session(session.id).nativeId,session.nativeId);
  assert.equal(resources.scheduler.snapshot().reservations[0].status,'completed');assert.equal(store.events(0,1000).filter(e=>e.kind==='resource.started').length,1);
});

test('reverse-order multi-resource plans acquire a common order and cannot deadlock two managed tasks',async t=>{
  const gate=deferred(),entered=deferred();let firstId;
  const f=await fixture(t,{deliver:async(s,d)=>{if(d.runId===firstId){entered.resolve();await gate.promise;}return{status:'succeeded',nativeId:s.nativeId,result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'Virtual bundle finished'}]})};}});
  f.resources.scheduler.register({kind:'agent',nodeId:'local-test-node',sessionId:'inventory-test'},{localId:'virtual-memory',kind:'memory',name:'Virtual memory metadata',details:{memoryBytes:1024}});
  const original=f.adapters.deliver;
  f.adapters.deliver=async(s,d)=>d.kind==='resource_plan'?{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[],resourcePlan:{scope:'managed-turn',resourceIds:f.resources.scheduler.snapshot().resources.map(r=>r.id).sort().reverse(),purpose:'Virtual ordered bundle',startAt:1000,durationMs:1000}})}:original(s,d);
  const second=await f.engine.createSession({provider:'claude',cwd:f.cwd,mode:'read-only'}),a=await f.create(),b=await f.create(second);firstId=a.id;
  f.engine.change(a.id,'resume');await f.cycle();f.engine.change(b.id,'resume');await f.engine.tick();await f.engine.running.get(second.id).promise;await entered.promise;
  let reservations=f.resources.scheduler.snapshot().reservations;
  assert.equal(reservations.filter(r=>r.taskId===a.id&&r.status==='running').length,2);
  assert.equal(reservations.filter(r=>r.taskId===b.id).length,1);assert.equal(reservations.find(r=>r.taskId===b.id).status,'queued');
  const bundle=f.engine.run(a.id).resourcePlan;assert.deepEqual(bundle.resourceIds,[...bundle.resourceIds].sort());
  gate.resolve();await f.engine.running.get(f.session.id).promise;await f.cycle();
  assert.equal(f.engine.run(b.id).status,'completed');assert.equal(f.resources.scheduler.snapshot().reservations.filter(r=>r.status==='completed').length,4);
});


const virtualGPUInventory=async()=>({resources:[{localId:'virtual-gpu',kind:'gpu',name:'Virtual GPU metadata; no device access',details:{}}],observations:{gpuInventory:'unavailable'}});
function virtualGPUPlan(f,input={}){
  const original=f.adapters.deliver;
  f.adapters.deliver=async(s,d)=>d.kind==='resource_plan'?{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[],resourcePlan:{scope:'managed-job',resourceIds:[f.resources.scheduler.snapshot().resources[0].id],purpose:'No-load dedicated executor gate test',startAt:1000,durationMs:1000,execution:{executorId:'virtual-no-load',resourceId:f.resources.scheduler.snapshot().resources[0].id,input}}})}:original(s,d);
}

test('virtual GPU task runs only the explicitly bound no-load executor and releases after its independent verification plus task checks',async t=>{
  let executions=0;
  const f=await fixture(t,{inventory:virtualGPUInventory,executorSetup:store=>{const backend=virtualNoLoadExecutor(store);return{executor:new ResourceExecutor(store,{registry:new Map([['virtual-no-load',{...backend,execute:async record=>{executions++;await backend.execute(record);}}]])}),executorBindings:[{id:'virtual-no-load',name:'Virtual no-load test',resourceLocalIds:['virtual-gpu']}]};}});
  virtualGPUPlan(f);const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  const work=f.store.all('deliveries').find(d=>d.kind==='work'),record=f.resources.executor.get(work.id);
  assert.equal(record.state,'completed');assert.equal(record.verification.executionId,work.id);assert.match(record.verification.evidence,/no hardware work performed/);
  assert.equal(f.engine.run(run.id).status,'completed');assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'completed');assert.match(work.sentBody,/Virtual no-load operation completed/);
  for(let i=0;i<10;i++)await f.cycle();assert.equal(executions,1);assert.equal(f.store.all('deliveries').length,2);
});

test('a model command cannot enter the no-load executor; validation failure sends no work request',async t=>{
  let executions=0;
  const f=await fixture(t,{inventory:virtualGPUInventory,executorSetup:store=>{const backend=virtualNoLoadExecutor(store);return{executor:new ResourceExecutor(store,{registry:new Map([['virtual-no-load',{...backend,execute:async r=>{executions++;await backend.execute(r);}}]])}),executorBindings:[{id:'virtual-no-load',name:'Virtual no-load test',resourceLocalIds:['virtual-gpu']}]};}});
  virtualGPUPlan(f,{command:'untrusted-model-command'});const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  const work=f.store.all('deliveries').find(d=>d.kind==='work');assert.equal(work.status,'not_sent');assert.equal(work.modelDispatchIntentAt,undefined);assert.equal(f.resources.executor.get(work.id),null);assert.equal(executions,0);
  assert.equal(f.engine.run(run.id).status,'blocked');assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'failed');
});

test('an unknown dedicated job keeps its claim without a model request, time-based release, or executor replay',async t=>{
  let executions=0;
  const f=await fixture(t,{inventory:virtualGPUInventory,executorSetup:store=>({executor:new ResourceExecutor(store,{registry:new Map([['virtual-no-load',{validate:input=>input,execute:async()=>{executions++;},inspect:async record=>({executionId:record.executionId,state:'unknown'})}]])}),executorBindings:[{id:'virtual-no-load',name:'Virtual uncertain test',resourceLocalIds:['virtual-gpu']}]})});
  virtualGPUPlan(f);const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  const work=f.store.all('deliveries').find(d=>d.kind==='work');assert.equal(work.status,'uncertain');assert.equal(work.modelDispatchIntentAt,undefined);assert.equal(f.resources.executor.get(work.id).state,'uncertain');
  f.advance(5000);for(let i=0;i<10;i++)await f.engine.tick();assert.equal(executions,1);assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'running');assert.equal(f.engine.run(run.id).status,'blocked');
});

for(const held of ['continue','pause','stop'])test(`dedicated job recovery ${held} verifies the existing execution, preserves user intent and never repeats the job`,async t=>{
  let ended=false,executions=0;
  const f=await fixture(t,{inventory:virtualGPUInventory,executorSetup:store=>({executor:new ResourceExecutor(store,{registry:new Map([['virtual-no-load',{validate:input=>input,execute:async()=>{executions++;},inspect:async record=>({executionId:record.executionId,state:ended?'completed':'unknown',...(ended?{evidence:'Independent virtual no-load completion record'}:{})})}]])}),executorBindings:[{id:'virtual-no-load',name:'Virtual recovery test',resourceLocalIds:['virtual-gpu']}]})});
  virtualGPUPlan(f);const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  const work=f.store.all('deliveries').find(d=>d.kind==='work');assert.equal(work.status,'uncertain');assert.equal(work.modelDispatchIntentAt,undefined);
  if(held!=='continue')f.engine.change(run.id,held);
  ended=true;f.advance(16000);await f.engine.tick();await Promise.all([...f.engine.replyChecks.values()]);
  if(held==='pause'){assert.equal(f.engine.run(run.id).status,'paused');assert.equal(f.store.get('deliveries',work.id).status,'waiting_for_binding');assert.equal(f.calls.filter(c=>c.delivery.kind==='work').length,0);f.engine.change(run.id,'resume');}
  await f.cycle();assert.equal(executions,1);
  const current=f.store.get('deliveries',work.id);
  if(held==='stop'){assert.equal(f.engine.run(run.id).status,'cancelled');assert.equal(current.modelDispatchIntentAt,undefined);assert.equal(f.calls.filter(c=>c.delivery.kind==='work').length,0);assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'failed');}
  else{assert.equal(f.engine.run(run.id).status,'completed');assert.equal(f.calls.filter(c=>c.delivery.kind==='work').length,1);assert.equal(current.attempts.length,1);assert.equal(f.engine.run(run.id).messages,2);assert.equal(f.engine.run(run.id).iteration,1);assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'completed');}
});

test('a maximum-length dedicated verification remains preserved while the reservation summary stays within its bound',async t=>{
  const evidence='v'.repeat(2000);
  const f=await fixture(t,{inventory:virtualGPUInventory,executorSetup:store=>({executor:new ResourceExecutor(store,{registry:new Map([['virtual-no-load',{validate:input=>input,execute:async()=>{},inspect:async record=>({executionId:record.executionId,state:'completed',evidence})}]])}),executorBindings:[{id:'virtual-no-load',name:'Bounded virtual test',resourceLocalIds:['virtual-gpu']}]})});
  virtualGPUPlan(f);const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  const work=f.store.all('deliveries').find(d=>d.kind==='work');assert.equal(f.engine.run(run.id).status,'completed');assert.equal(f.resources.executor.get(work.id).verification.evidence,evidence);assert.equal(f.resources.scheduler.snapshot().reservations[0].evidence.length,2000);
});

for(const result of [false,undefined,{shouldStart:false},'throw'])test(`remote admission ${String(result)} cannot cross the managed execution entry`,async t=>{
  const f=await fixture(t);f.resources.authorize=async()=>{if(result==='throw')throw new Error('Lost remote acknowledgement');return result;};
  const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  const work=f.store.all('deliveries').find(d=>d.kind==='work');assert.equal(work.status,'uncertain');assert.equal(work.modelDispatchIntentAt,undefined);assert.equal(f.calls.filter(c=>c.delivery.kind==='work').length,0);
  assert.equal(f.engine.run(run.id).status,'blocked');assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'running');
  for(let i=0;i<5;i++)await f.engine.tick();assert.equal(f.store.all('deliveries').length,2);
});

for(const action of ['pause','stop'])test(`user ${action} during remote admission prevents the first model dispatch`,async t=>{
  const gate=deferred(),entered=deferred(),f=await fixture(t);f.resources.authorize=async()=>{entered.resolve();await gate.promise;return true;};
  const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.engine.tick();await entered.promise;f.engine.change(run.id,action);gate.resolve();await f.engine.running.get(f.session.id).promise;
  const work=f.store.all('deliveries').find(d=>d.kind==='work');assert.equal(work.status,'not_sent');assert.equal(work.modelDispatchIntentAt,undefined);assert.equal(f.calls.filter(c=>c.delivery.kind==='work').length,0);
  assert.equal(f.engine.run(run.id).status,action==='stop'?'cancelled':'paused');assert.equal(f.resources.scheduler.snapshot().reservations[0].status,'failed');
});

test('failed authority pump preserves passive original native reply collection and does not wake another model',async t=>{
  const f=await fixture(t,{deliver:async s=>({status:'uncertain',nativeId:s.nativeId,remoteTurnId:'original-pump-test-turn',reason:'Observation disconnected'})});
  const app=await f.engine.createSession({provider:'codex',interface:'app',connection:'app-server',cwd:f.cwd});
  const run=await f.create(app);f.engine.change(run.id,'resume');await f.cycle();await f.cycle();
  f.resources.pump=async()=>{throw new Error('Authority temporarily unavailable');};
  f.adapters.recoverReply=async s=>({status:'succeeded',nativeId:s.nativeId,remoteTurnId:'original-pump-test-turn',result:JSON.stringify({criteria:[{id:'task',passed:true,reason:'Same completed native result'}]})});
  await f.engine.tick();await Promise.all([...f.engine.replyChecks.values()]);await f.cycle();
  assert.equal(f.engine.run(run.id).status,'completed');assert.equal(f.calls.length,2);assert.equal(f.store.all('deliveries').length,2);assert.equal(f.store.events(0,1000).filter(e=>e.kind==='resource.authority_waiting').length,1);
});

test('cross-node sharing is limited to explicitly bound virtual no-load metadata, never another device hardware',async t=>{
  const f=await fixture(t,{executorSetup:store=>({executor:new ResourceExecutor(store,{registry:new Map([['shared-virtual',virtualNoLoadExecutor(store)]])}),executorBindings:[{id:'shared-virtual',name:'Shared no-load fixture',resourceLocalIds:['shared-slot'],resourceNodeIds:['shared-test-hub'],sharedNoLoad:true}]})});
  const shared=f.resources.scheduler.register({kind:'agent',nodeId:'shared-test-hub',sessionId:'inventory-test'},{localId:'shared-slot',kind:'gpu',name:'Shared virtual no-load metadata',details:{backend:'virtual-no-load'}});
  const original=f.adapters.deliver;
  f.adapters.deliver=async(s,d)=>d.kind==='resource_plan'?{status:'succeeded',nativeId:s.nativeId||id(),result:JSON.stringify({criteria:[],resourcePlan:{scope:'managed-job',resourceIds:[shared.id],purpose:'Shared no-load ownership test',startAt:1000,durationMs:1000,execution:{executorId:'shared-virtual',resourceId:shared.id,input:{}}}})}:original(s,d);
  const run=await f.create();f.engine.change(run.id,'resume');await f.cycle();await f.cycle();assert.equal(f.engine.run(run.id).status,'completed');
  const foreign=f.resources.scheduler.register({kind:'agent',nodeId:'unapproved-node',sessionId:'inventory-test'},{localId:'shared-slot',kind:'gpu',name:'Foreign device metadata',details:{backend:'virtual-no-load'}});
  const physical=f.resources.scheduler.register({kind:'agent',nodeId:'shared-test-hub',sessionId:'inventory-test'},{localId:'physical-slot',kind:'gpu',name:'Physical device metadata',details:{backend:'cuda'}});
  const binding=f.resources.executorBindings.get('shared-virtual');assert.equal(f.resources.bindingAllows(foreign,binding),false);assert.equal(f.resources.bindingAllows({...physical,localId:'shared-slot'},binding),false);
});
