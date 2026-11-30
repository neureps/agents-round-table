import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { id,hash,secret } from '../src/core/util.js';
import { PeerObserver,storedProjectId } from '../src/devices/observation.js';
import { DecisionGrants } from '../src/relay/grants.js';
import { RelayCoordinator } from '../src/relay/coordinator.js';
import { ReviewCache } from '../src/relay/review-cache.js';
import { SourceOperations } from '../src/relay/source-operations.js';
import { DecisionQueue } from '../src/relay/queue.js';

test('explicit source share off/on revokes only that grant in the same transaction and cannot revive an old answer',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-share-policy-')),file=path.join(dir,'fixture.sqlite');
  let store=new Store(file);t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const sourceNodeId=id(),hubNodeId=id(),otherHub=id(),projectA=id(),projectB=id(),joinRequestId=id(),now=1000;
  store.put('meta',{id:'node',nodeId:sourceNodeId,name:'source'});
  for(const projectId of [projectA,projectB])store.put('projects',{id:projectId,name:'project'});
  const observer=new PeerObserver(store,{now:()=>now});t.after(()=>observer.close());
  const connection={nodeId:hubNodeId,name:'hub',url:'https://127.0.0.1:4320',fingerprint:'a'.repeat(64),key:'a'.repeat(40)};
  observer.connect({...connection,shareAll:true});observer.connect({...connection,nodeId:otherHub,shareAll:true});
  const peer=store.get('peers',hubNodeId);peer.receivedAt=900;store.put('peers',peer);
  const grants=new DecisionGrants(store,{now:()=>now,joined:()=>true,shared:()=>true}),create=(hub,projectId)=>grants.create({hubNodeId:hub,
    projectId,joinRequestId,scopes:['result:review','result:confirm'],expiresAt:5000});
  const ga=create(hubNodeId,projectA),gb=create(hubNodeId,projectB),gc=create(otherHub,projectA),cache=new ReviewCache({now:()=>now});
  cache.entries.set('a',{grantId:ga.id});cache.entries.set('b',{grantId:gb.id});let effects=0;
  const join={stateEpoch:0,stateWrites:0,read:async()=>({phase:'joined',hostNodeId:hubNodeId,joinRequestId,observation:'connected'})};
  const authority={config:()=>({enabled:true,hostNodeId:hubNodeId}),removedByHost:false,unreachableSince:()=>null};
  const coordinator=new RelayCoordinator({join,observer,authority,grants,reviewCache:cache,engine:{manual:()=>{effects++;}},now:()=>now});
  observer.onSharePolicyChange=(...args)=>coordinator.sharePolicyChanged(...args);
  const binding={sourceNodeId,hubNodeId,projectId:projectA,grantId:ga.id,grantRevision:1,joinRequestId,publicAudience:false};
  const snapshot=await coordinator.preflight(binding),detail='',hubStore=new Store(),queue=new DecisionQueue(hubStore,{authorize:()=>true});
  t.after(()=>hubStore.close());const operationId=id();
  queue.enqueue({...binding,operationId,runId:id(),criterionId:'c',seen:id(),action:'approve',detail,
    decisionId:'pending',decisionDigest:hash('decision'),decisionVersion:hash('version'),packetHash:hash('packet'),reviewStamp:secret()});
  observer.connect({...connection,sharedProjects:[storedProjectId(projectB)]});
  assert.equal(grants.get(ga.id).revokedAt,now);assert.equal(grants.get(gb.id).revokedAt,null);assert.equal(grants.get(gc.id).revokedAt,null);
  assert.equal(cache.entries.has('a'),false);assert.equal(cache.entries.has('b'),true);
  observer.connect({...connection,shareAll:true});
  assert.equal(coordinator.current(snapshot),false,'the old consent cannot return after resharing');
  const reconnected=store.get('peers',hubNodeId);reconnected.receivedAt=900;store.put('peers',reconnected);
  store.close();store=new Store(file);
  const reopenedGrants=new DecisionGrants(store,{joined:()=>true,shared:()=>true}),reopenedObserver=new PeerObserver(store,{now:()=>now});
  t.after(()=>reopenedObserver.close());
  const resumed=new RelayCoordinator({join,observer:reopenedObserver,authority,grants:reopenedGrants,reviewCache:cache,
    engine:{manual:()=>{effects++;}},now:()=>now});
  assert.equal(resumed.connectionCurrent(snapshot),true,'the observation itself is restored');assert.equal(resumed.current(snapshot),false);
  const bSnapshot=await resumed.preflight({...binding,projectId:projectB,grantId:gb.id});assert.equal(resumed.current(bSnapshot),true);
  const pending=queue.pull({sourceNodeId,projectId:projectA,grantId:ga.id,grantRevision:1}),operations=new SourceOperations(store);
  assert.equal(pending.operationId,operationId);operations.claim(operationId,pending.payloadHash);
  assert.equal(operations.execute(operationId,pending.payloadHash,{coordinator:resumed,snapshot,reviewCache:cache,engine:resumed.engine,
    payload:pending.payload,detail:pending.detail}).status,'rejected');
  assert.equal(effects,0);assert.equal(reopenedGrants.get(ga.id).revokedAt,now);
  assert.equal(new SourceOperations(store).claim(operationId,pending.payloadHash).status,'rejected');
  assert.equal(reopenedGrants.get(gb.id).revokedAt,null);
});

test('share policy callbacks run synchronously with the peer write and roll back on failure',t=>{
  const store=new Store();t.after(()=>store.close());const peerId=id(),projectId=id(),observer=new PeerObserver(store);
  t.after(()=>observer.close());store.put('peers',{id:peerId,enabled:true,shareAll:true,sharedProjects:[]});
  store.put('projects',{id:projectId,name:'P'});const grants=new DecisionGrants(store,{joined:()=>true,shared:()=>true});
  const grant=grants.create({hubNodeId:peerId,projectId,joinRequestId:id(),scopes:['result:review','result:confirm']});
  for(const callback of [()=>{grants.revoke(grant.id);throw Error('fail');},()=>{grants.revoke(grant.id);return Promise.resolve();}]){
    observer.onSharePolicyChange=callback;assert.throws(()=>observer.setShareAll(peerId,false));
    assert.equal(store.get('peers',peerId).shareAll,true);
    assert.equal(grants.get(grant.id).revokedAt,null);
  }
  observer.onSharePolicyChange=null;assert.equal(observer.setShareAll(peerId,false),true);
});

test('grant and peer revoke paths also report raw before/after policies',t=>{
  const store=new Store();t.after(()=>store.close());const observer=new PeerObserver(store),peerId=id(),projectId=id(),seen=[];
  t.after(()=>observer.close());store.put('projects',{id:projectId,name:'P'});
  store.put('peers',{id:peerId,enabled:true,shareAll:false,sharedProjects:[storedProjectId(projectId)]});
  observer.onSharePolicyChange=(...args)=>seen.push(args);
  observer.grant({nodeId:peerId,name:'peer',sharedProjects:[]});
  assert.deepEqual(seen[0][1].sharedProjects,[storedProjectId(projectId)]);assert.deepEqual(seen[0][2].sharedProjects,[]);
  observer.revoke(peerId);assert.equal(seen[1][1].enabled,true);assert.equal(seen[1][2].enabled,false);
});

test('share-all transmission caps never revoke a source grant',t=>{
  const store=new Store();t.after(()=>store.close());const hubNodeId=id(),projectIds=Array.from({length:101},()=>id());
  for(const projectId of projectIds)store.put('projects',{id:projectId,name:'P'});
  const observer=new PeerObserver(store);t.after(()=>observer.close());
  const connection={nodeId:hubNodeId,name:'hub',url:'https://127.0.0.1:4320',fingerprint:'a'.repeat(64),key:'a'.repeat(40),shareAll:true};
  observer.connect(connection);
  const grants=new DecisionGrants(store,{joined:()=>true,shared:()=>true}),grant=grants.create({hubNodeId,projectId:projectIds[100],
    joinRequestId:id(),scopes:['result:review','result:confirm']});
  const coordinator=new RelayCoordinator({join:{},observer,authority:{},grants});
  observer.onSharePolicyChange=(...args)=>coordinator.sharePolicyChanged(...args);
  assert.equal(observer.snapshotFor(store.get('peers',hubNodeId)).projects.length,100);
  observer.connect(connection);assert.equal(grants.get(grant.id).revokedAt,null);
});

test('an explicit grant list replaces previous share-all and ends only the removed project consent',async t=>{
  const store=new Store();t.after(()=>store.close());const hubNodeId=id(),sourceNodeId=id(),projectA=id(),projectB=id(),joinRequestId=id(),now=1000;
  store.put('meta',{id:'node',nodeId:sourceNodeId,name:'source'});
  for(const projectId of [projectA,projectB])store.put('projects',{id:projectId,name:'P'});
  const observer=new PeerObserver(store,{now:()=>now});t.after(()=>observer.close());
  observer.connect({nodeId:hubNodeId,name:'hub',url:'https://127.0.0.1:4320',fingerprint:'a'.repeat(64),key:'a'.repeat(40),shareAll:true});
  const peer=store.get('peers',hubNodeId);peer.receivedAt=900;store.put('peers',peer);
  const grants=new DecisionGrants(store,{now:()=>now,joined:()=>true,shared:()=>true});
  const make=projectId=>grants.create({hubNodeId,projectId,joinRequestId,scopes:['result:review','result:confirm'],expiresAt:5000});
  const ga=make(projectA),gb=make(projectB),cache=new ReviewCache({now:()=>now});let effects=0;
  const join={stateEpoch:0,stateWrites:0,read:async()=>({phase:'joined',hostNodeId:hubNodeId,joinRequestId,observation:'connected'})};
  const authority={config:()=>({enabled:true,hostNodeId:hubNodeId}),removedByHost:false,unreachableSince:()=>null};
  const coordinator=new RelayCoordinator({join,observer,authority,grants,reviewCache:cache,engine:{manual:()=>{effects++;}},now:()=>now});
  observer.onSharePolicyChange=(...args)=>coordinator.sharePolicyChanged(...args);
  const binding={sourceNodeId,hubNodeId,projectId:projectA,grantId:ga.id,grantRevision:1,joinRequestId,publicAudience:false};
  const old=await coordinator.preflight(binding);
  const hubStore=new Store(),queue=new DecisionQueue(hubStore,{authorize:()=>true});t.after(()=>hubStore.close());
  queue.enqueue({...binding,operationId:id(),runId:id(),criterionId:'c',seen:id(),action:'approve',detail:'',decisionId:'old',
    decisionDigest:hash('decision'),decisionVersion:hash('version'),packetHash:hash('packet'),reviewStamp:secret()});
  observer.grant({nodeId:hubNodeId,name:'hub',sharedProjects:[storedProjectId(projectB)]});
  const saved=store.get('peers',hubNodeId);assert.equal(saved.shareAll,false);
  assert.deepEqual(observer.snapshotFor(saved).projects.map(p=>p.id),[storedProjectId(projectB)]);
  assert.equal(grants.get(ga.id).revokedAt,now);assert.equal(grants.get(gb.id).revokedAt,null);
  saved.receivedAt=900;store.put('peers',saved);
  assert.equal(coordinator.current(old),false);assert.equal(coordinator.current(await coordinator.preflight({...binding,projectId:projectB,grantId:gb.id})),true);
  const pending=queue.pull({sourceNodeId,projectId:projectA,grantId:ga.id,grantRevision:1}),operations=new SourceOperations(store);
  operations.claim(pending.operationId,pending.payloadHash);
  assert.equal(operations.execute(pending.operationId,pending.payloadHash,{coordinator,snapshot:old,reviewCache:cache,engine:coordinator.engine,
    payload:pending.payload,detail:pending.detail}).status,'rejected');
  assert.equal(effects,0);
});
