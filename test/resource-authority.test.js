import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { Store } from '../src/core/store.js';
import { ResourceScheduler } from '../src/hardware/resources.js';
import { ResourceAuthority } from '../src/hardware/resource-authority.js';
import { ResourceExecutor, virtualNoLoadExecutor } from '../src/hardware/resource-executor.js';
import { startResourceServer, resourceRequest } from '../src/hardware/resource-network.js';
import { SharedHardware } from '../src/hardware/shared-hardware.js';
import { hash, secret } from '../src/core/util.js';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'resource-authority-'));
  assert.equal(spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',`${dir}/key`,'-out',`${dir}/cert`,'-days','1','-subj','/CN=test'],{stdio:'pipe'}).status,0);
  const cert=fs.readFileSync(`${dir}/cert`), key=fs.readFileSync(`${dir}/key`), hubStore=new Store(), hub=new ResourceScheduler(hubStore);
  const tokens={a:secret(),b:secret()};
  const web=await startResourceServer({scheduler:hub,cert,key,hubId:'hub',credentials:Object.entries(tokens).map(([sessionId,token])=>({tokenHash:hash(token),actor:{kind:'agent',nodeId:'worker',sessionId}}))});
  const resource=hub.register({kind:'agent',nodeId:'worker',sessionId:'a'},{localId:'virtual',kind:'gpu',name:'Virtual no-load'});
  const manifestPath=`${dir}/resource-agent-connections.json`;
  const manifest={version:1,hubId:'hub',url:`https://127.0.0.1:${web.port}`,fingerprint:hash(new X509Certificate(cert).raw),agents:{}};
  for(const [nativeId,token] of Object.entries(tokens)) {
    const credentialFile=`${dir}/${nativeId}.json`;manifest.agents[nativeId]={credentialFile};
    fs.writeFileSync(credentialFile,JSON.stringify({kind:'resource-agent',nodeId:'worker',nativeId,hubId:'hub',token}),{mode:0o600});
  }
  fs.writeFileSync(manifestPath,JSON.stringify(manifest),{mode:0o600});
  const stores=[];
  async function controller(filename=':memory:',request=resourceRequest) {
    const store=new Store(filename);stores.push(store);
    for (const nativeId of ['a','b']) store.put('sessions',{id:`s-${nativeId}`,nativeId,transport:'managed'});
    const executor=new ResourceExecutor(store);executor.registry.set('virtual',virtualNoLoadExecutor(store));
    const c=new ResourceAuthority({store,nodeId:'worker',manifestPath,request,inventory:async()=>({resources:[]}),executor,executorBindings:[{id:'virtual',name:'Virtual',resourceLocalIds:['virtual']}]});
    await c.initialize(); if(!c.config().enabled)c.configure({enabled:true,hostNodeId:'hub'}); await c.pump();return c;
  }
  function plan(c,nativeId,suffix) {
    const session={id:`s-${nativeId}`,nativeId,transport:'managed',name:nativeId};
    const run={id:`run-${suffix}`,version:1,goal:'test'}, delivery={id:`plan-${suffix}`,plannedKind:'work',result:JSON.stringify({criteria:[],resourcePlan:{scope:'managed-job',resourceIds:[resource.id],purpose:'no load',startAt:0,durationMs:10000,execution:{executorId:'virtual',resourceId:resource.id,input:{}}}})};
    c.accept(run,delivery,session);return {run,session,delivery:{id:`work-${suffix}`,kind:'work',body:'test'}};
  }
  t.after(async()=>{await web.close(); for(const s of stores)try{s.close();}catch{} hubStore.close();fs.rmSync(dir,{recursive:true,force:true});});
  return{dir,hub,hubStore,tokens,resource,manifest,manifestPath,controller,plan};
}

test('TLS two-agent conflict, trusted virtual execution, durable completion and handoff',async t=>{
  const f=await fixture(t), c=await f.controller(), a=f.plan(c,'a','a'), b=f.plan(c,'b','b');
  assert.equal(c.scheduler.snapshot().reservations.length,0); // intents are not grants
  await c.pump(); assert.equal(c.stage(a.run,a.session,'work'),'ready');assert.equal(c.stage(b.run,b.session,'work'),'waiting');
  c.claim(a.run,a.delivery,a.session); assert.equal(f.hub.snapshot().reservations[0].status,'reserved');
  assert.equal(await c.authorize(a.delivery,a.session),true);assert.equal(await c.authorize(a.delivery,a.session),false);
  assert.equal((await c.execute(a.delivery,a.session)).status,'completed');
  a.delivery.status='succeeded';a.delivery.evaluated=true;c.complete(a.delivery,a.session);
  assert.equal(f.hub.snapshot().reservations[0].status,'running');await c.pump();
  assert.equal(c.stage(b.run,b.session,'work'),'ready');c.claim(b.run,b.delivery,b.session);assert.equal(await c.authorize(b.delivery,b.session),true);
  assert.equal((await c.execute(b.delivery,b.session)).status,'completed');
  b.delivery.status='succeeded';b.delivery.evaluated=true;c.complete(b.delivery,b.session);await c.pump();await c.pump();
  assert.deepEqual(f.hub.snapshot().reservations.map(r=>r.status),['completed','completed']);
  assert.equal(f.hubStore.events(0,100).filter(e=>e.kind==='resource.started').length,2);
});

test('lost start acknowledgement and SQLite reopen never reissue start or run backend',async t=>{
  const f=await fixture(t);let starts=0;
  const request=async(connection,input)=>{const result=await resourceRequest(connection,input);if(input.action==='start'){starts++;throw new Error('lost ack');}return result;};
  const filename=`${f.dir}/worker.sqlite`,c=await f.controller(filename,request),a=f.plan(c,'a','lost');
  await c.pump();c.claim(a.run,a.delivery,a.session);assert.equal(await c.authorize(a.delivery,a.session),false);
  assert.equal(await c.authorize(a.delivery,a.session),false);assert.equal(c.executor.get(a.delivery.id),null);c.store.close();
  const reopened=await f.controller(filename,request);assert.equal(await reopened.authorize(a.delivery,a.session),false);
  await assert.rejects(reopened.execute(a.delivery,a.session));assert.equal(starts,1);assert.equal(f.hub.snapshot().reservations[0].status,'running');
});

test('private credentials, native identity, server principal and TLS pin reject without execution',async t=>{
  const f=await fixture(t),c=await f.controller();
  fs.chmodSync(f.manifestPath,0o644);await c.pump();assert.equal(c.ready(),false);fs.chmodSync(f.manifestPath,0o600);await c.pump();
  assert.throws(()=>f.plan(c,'missing','missing'));
  const credential=f.manifest.agents.a.credentialFile, original=fs.readFileSync(credential,'utf8'), swapped=JSON.parse(original);swapped.token=f.tokens.b;fs.writeFileSync(credential,JSON.stringify(swapped));
  f.plan(c,'a','wrong-principal');await c.pump();assert.equal(c.ready(),false);assert.equal(c.state().outbox[0].status,'pending');
  assert.equal(f.hub.snapshot().reservations.length,0);assert.equal(f.hubStore.events(0,100).filter(e=>e.kind==='resource.started').length,0);
  fs.writeFileSync(credential,original);fs.writeFileSync(f.manifestPath,JSON.stringify({...f.manifest,fingerprint:'0'.repeat(64)}));await c.pump();assert.equal(c.ready(),false);
  assert.ok(!JSON.stringify(c.store.all('meta')).includes(f.tokens.a));assert.ok(!JSON.stringify(c.status()).includes(f.tokens.b));
});

test('completion acknowledgement loss retries same durable finish without duplicate execution',async t=>{
  const f=await fixture(t);let lost=false;
  const c=await f.controller(':memory:',async(conn,input)=>{const result=await resourceRequest(conn,input);if(input.action==='finish'&&!lost){lost=true;throw new Error('lost');}return result;}),a=f.plan(c,'a','finish');
  await c.pump();c.claim(a.run,a.delivery,a.session);assert.equal(await c.authorize(a.delivery,a.session),true);await c.execute(a.delivery,a.session);
  a.delivery.status='succeeded';a.delivery.evaluated=true;c.complete(a.delivery,a.session);await c.pump();assert.equal(c.ready(),false);await c.pump();
  assert.equal(c.state().outbox.filter(o=>o.status!=='done').length,0);assert.equal(f.hubStore.events(0,100).filter(e=>e.kind==='resource.finished').length,1);
});

test('cancel while reserve ack missing preserves intent and eventually cancels the same reservation',async t=>{
  const f=await fixture(t);let lost=false;
  const c=await f.controller(':memory:',async(conn,input)=>{const result=await resourceRequest(conn,input);if(input.action==='reserve'&&!lost){lost=true;throw new Error('lost');}return result;}),a=f.plan(c,'a','cancel');
  await c.pump();c.cancel(a.run);await c.pump();await c.pump();assert.equal(f.hub.snapshot().reservations.length,1);assert.equal(f.hub.snapshot().reservations[0].status,'cancelled');
});

test('offline or expired cache blocks admission without creating a local authority grant',async t=>{
  const f=await fixture(t),c=await f.controller(),a=f.plan(c,'a','offline');await c.pump();
  c.freshAt=c.now()-c.cacheMaxAgeMs-1;assert.throws(()=>c.stage(a.run,a.session,'work'));assert.equal(c.localScheduler.snapshot().reservations.length,0);
  c.request=async()=>{throw new Error('offline');};await c.pump();assert.equal(c.ready(),false);assert.throws(()=>c.claim(a.run,a.delivery,a.session));
});

test('restart after durable claim holds before sending any remote start',async t=>{
  const f=await fixture(t),filename=`${f.dir}/intent.sqlite`,c=await f.controller(filename),a=f.plan(c,'a','intent');
  await c.pump();c.claim(a.run,a.delivery,a.session);c.store.close();const reopened=await f.controller(filename);
  assert.equal(await reopened.authorize(a.delivery,a.session),false);assert.equal(f.hub.snapshot().reservations[0].status,'reserved');
  assert.equal(f.hubStore.events(0,100).filter(e=>e.kind==='resource.started').length,0);
});

test('server authority identity mismatch prevents every reservation write',async t=>{
  const f=await fixture(t),c=await f.controller();
  c.store.put('meta',{id:'task-resource-config',enabled:true,hostNodeId:'wrong-hub'});
  const cred=f.manifest.agents.a.credentialFile, data=JSON.parse(fs.readFileSync(cred,'utf8'));data.hubId='wrong-hub';fs.writeFileSync(cred,JSON.stringify(data));
  fs.writeFileSync(f.manifestPath,JSON.stringify({...f.manifest,hubId:'wrong-hub'}));
  await c.pump();assert.equal(c.ready(),false);assert.equal(f.hub.snapshot().reservations.length,0);
});

test('close only flushes durable releases, never pending reserve or start',async t=>{
  const f=await fixture(t),calls=[],c=await f.controller(':memory:',(conn,input)=>{calls.push(input.action);return resourceRequest(conn,input);}),a=f.plan(c,'a','close');
  await c.pump();c.claim(a.run,a.delivery,a.session);assert.equal(await c.authorize(a.delivery,a.session),true);await c.execute(a.delivery,a.session);
  a.delivery.status='succeeded';a.delivery.evaluated=true;c.complete(a.delivery,a.session);
  f.plan(c,'b','must-not-reserve');calls.length=0;await c.close();
  assert.ok(calls.includes('finish'));assert.ok(calls.every(action=>['identity','finish','cancel'].includes(action)));
  assert.equal(f.hub.snapshot().reservations.length,1);assert.equal(f.hub.snapshot().reservations[0].status,'completed');
  assert.equal(await c.authorize(a.delivery,a.session),false);await c.pump();assert.equal(f.hub.snapshot().reservations.length,1);
});

test('participant inventory registration requires an authenticated actual managed principal',async t=>{
  const f=await fixture(t),c=await f.controller();c.inventoryResult={resources:[{localId:'observed-cpu',kind:'cpu',name:'Observed fixture CPU'}]};
  await c.pump();assert.ok(f.hub.snapshot().resources.some(r=>r.localId==='observed-cpu'&&r.nodeId==='worker'));
  const file=f.manifest.agents.a.credentialFile,data=JSON.parse(fs.readFileSync(file,'utf8'));data.token=f.tokens.b;fs.writeFileSync(file,JSON.stringify(data));
  c.inventoryResult={resources:[{localId:'must-not-register',kind:'gpu',name:'No execution'}]};await c.pump();assert.ok(!f.hub.snapshot().resources.some(r=>r.localId==='must-not-register'));
});

test('restart permits only persisted dispatched successful reply verification, no remote restart',async t=>{
  const f=await fixture(t),filename=`${f.dir}/reply.sqlite`,c=await f.controller(filename),a=f.plan(c,'a','reply');
  await c.pump();c.claim(a.run,a.delivery,a.session);assert.equal(await c.authorize(a.delivery,a.session),true);await c.execute(a.delivery,a.session);
  a.delivery.status='succeeded';a.delivery.evaluated=true;a.delivery.modelDispatchIntentAt=Date.now();c.store.put('deliveries',a.delivery);c.store.close();
  const reopened=await f.controller(filename);
  assert.throws(()=>reopened.assertActive(a.delivery,a.session));
  assert.doesNotThrow(()=>reopened.assertActive(a.delivery,a.session,{requireJobCompletion:true}));
  const noIntent={...a.delivery,modelDispatchIntentAt:undefined};assert.throws(()=>reopened.assertActive(noIntent,a.session,{requireJobCompletion:true}));
  assert.equal(await reopened.authorize(a.delivery,a.session),false);reopened.complete(a.delivery,a.session);
  assert.equal(reopened.stage(a.run,a.session,'work'),'waiting');await reopened.pump();
  assert.equal(f.hub.snapshot().reservations[0].status,'completed');assert.equal(f.hubStore.events(0,100).filter(e=>e.kind==='resource.started').length,1);
  assert.equal(reopened.stage(a.run,a.session,'work'),'plan');
});

test('remote promise-based reservation: notices travel through the outbox, the hub alone decides, and the next agent is promoted only after the confirmation',async t=>{
  const f=await fixture(t);f.hub.change(state=>{state.resources[0].shared=true;});
  const c=await f.controller();
  const make=(nativeId,suffix)=>{
    const session={id:`s-${nativeId}`,nativeId,transport:'managed',name:nativeId},run={id:`run-${suffix}`,version:1,goal:'honor'};
    const delivery={id:`plan-${suffix}`,plannedKind:'work',result:JSON.stringify({criteria:[],resourcePlan:{scope:'honor',resourceIds:[f.resource.id],purpose:'train',startAt:0,durationMs:600000}})};
    c.accept(run,delivery,session);return {run,session,delivery:{id:`work-${suffix}`,kind:'work',body:'x'}};
  };
  const a=make('a','a'),b=make('b','b');await c.pump();
  assert.equal(c.stage(a.run,a.session,'work'),'ready');assert.equal(c.stage(b.run,b.session,'work'),'waiting');
  c.claim(a.run,a.delivery,a.session);assert.equal(await c.authorize(a.delivery,a.session),true);
  const key=a.run.resourcePlan.reservationIds[0],actor=c.actor(a.session),hub=()=>f.hub.snapshot().reservations.find(r=>r.id===key);
  assert.equal(hub().status,'running');assert.equal(hub().mode,'honor');assert.equal(hub().honor.state,'granted');
  const notify=async(event,data={})=>{c.scheduler.honorEvent(actor,key,event,{at:Date.now(),...data});await c.pump();};
  await notify('started');assert.equal(hub().honor.state,'in_use');
  await notify('finish_reported');assert.equal(hub().honor.state,'finishing');
  f.hub.tick();assert.equal(f.hub.snapshot().reservations.find(r=>r.id!==key).status,'queued','still held while finishing');
  c.scheduler.honorEvent(actor,key,'confirmed',{at:Date.now()});await c.pump();
  assert.equal(hub().status,'running','a confirmation before any question is not accepted');assert.equal(hub().honor.state,'finishing');
  assert.equal(c.state().outbox.filter(o=>o.status!=='done').length,0,'a refused notice is closed as failed and does not block the queue');
  assert.match(c.state().outbox.find(o=>o.input.event==='confirmed').failed,/질의/);
  await assert.rejects(resourceRequest({url:f.manifest.url,fingerprint:f.manifest.fingerprint,token:f.tokens.a,},{action:'honor',reservationId:key,event:'confirmed'}),/질의/,'the host itself refuses a confirmation without a question');
  await assert.rejects(resourceRequest({url:f.manifest.url,fingerprint:f.manifest.fingerprint,token:f.tokens.a},{action:'honor',reservationId:key,event:'unconfirmed'}),/주관 기기에서만/,'a remote device cannot declare unconfirmed');
  assert.deepEqual(c.scheduler.honorEvent(actor,key,'unconfirmed'),{id:key,skipped:true},'the participant leaves that to the host deadline');
  const pending=()=>c.state().outbox.filter(o=>o.status!=='done'&&o.input.action==='honor');
  c.scheduler.honorEvent(actor,key,'confirm_asked',{at:1,askId:'ask-remote-0001'});c.scheduler.honorEvent(actor,key,'confirm_asked',{at:2,delivery:'other',askId:'ask-remote-0001'});assert.equal(pending().length,1,'the same pending notice is not queued twice');
  await c.pump();assert.equal(pending().length,0);assert.equal(hub().honor.confirmAsks,1,'one question is counted once');assert.equal(hub().honor.lastAskId,'ask-remote-0001','the participant\'s question ID reached the host');
  for(const event of ['confirmed','still_running'])for(const askId of [undefined,'ask-stale-9999'])await assert.rejects(resourceRequest({url:f.manifest.url,fingerprint:f.manifest.fingerprint,token:f.tokens.a},{action:'honor',reservationId:key,event,data:askId?{askId}:{}}),/질의/,`${event} with ${askId}: the host refuses another question's ID`);
  assert.equal(hub().honor.state,'finishing','nothing changed');
  await notify('confirmed',{askId:'ask-stale-9999'});assert.equal(hub().honor.state,'finishing','a stale ID through the outbox is refused and closed as failed');assert.equal(pending().length,0);
  await assert.rejects(resourceRequest({url:f.manifest.url,fingerprint:f.manifest.fingerprint,token:f.tokens.b},{action:'honor',reservationId:key,event:'confirmed'}),/소유/,'another agent cannot confirm it');
  assert.equal(hub().status,'running');
  await notify('confirmed',{askId:'ask-remote-0001'});
  assert.equal(hub().status,'completed');assert.equal(hub().honor.releasedBy,'agent');
  const next=f.hub.snapshot().reservations.find(r=>r.id!==key);assert.equal(next.status,'reserved');assert.equal(next.handoff.fromReservationId,key);
  await c.pump();assert.equal(c.stage(b.run,b.session,'work'),'ready');assert.match(c.honorNotice(b.run),/반납 확인됐습니다\. 지금 시작할 수 있습니다/);
});

test('a participant lists shared hardware from the hub snapshot while its own local scheduler stays empty',async t=>{
  const f=await fixture(t), hubHardware=new SharedHardware(f.hub,{store:f.hubStore});
  hubHardware.share(f.resource.id,true,'hub');
  const c=await f.controller();
  assert.equal(c.remote(),true);
  assert.deepEqual(c.localScheduler.snapshot().resources,[],'the participant never registered the hub resource locally');
  const listed=c.sharedHardware.list();
  assert.deepEqual(listed.map(r=>({id:r.id,localId:r.localId,shared:r.shared,status:r.status})),
    hubHardware.list().map(r=>({id:r.id,localId:r.localId,shared:r.shared,status:r.status})));
  assert.equal(listed.length,1);
});

test('a participant whose clock is two hours ahead still judges the hub hardware online from the hub clock, using the recorded offset',async t=>{
  const f=await fixture(t), hubHardware=new SharedHardware(f.hub,{store:f.hubStore});
  hubHardware.share(f.resource.id,true,'hub');
  const store=new Store(),executor=new ResourceExecutor(store);executor.registry.set('virtual',virtualNoLoadExecutor(store));
  for (const nativeId of ['a','b']) store.put('sessions',{id:`s-${nativeId}`,nativeId,transport:'managed'});
  const ahead=()=>Date.now()+2*3600000;
  const c=new ResourceAuthority({
    store,
    nodeId:'worker',
    manifestPath:f.manifestPath,
    request:resourceRequest,
    now:ahead,
    inventory:async()=>({resources:[]}),
    executor,
    executorBindings:[{id:'virtual',name:'Virtual',resourceLocalIds:['virtual']}]
  });
  t.after(()=>store.close());
  await c.initialize(); c.configure({enabled:true,hostNodeId:'hub'}); await c.pump();
  const offset=c.scheduler.clockOffset();
  assert.ok(Math.abs(offset+2*3600000)<5000,`the offset is the hub time minus the participant time (${offset})`);
  assert.equal(c.sharedHardware.list()[0].status,'online','judged by the hub clock, not by the participant clock');
  assert.equal(hubHardware.list()[0].status,'online');
});
