import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { id } from '../src/core/util.js';
import { RelayCoordinator,currentHostJoin } from '../src/relay/coordinator.js';
import { JoinClient } from '../src/devices/join.js';
import { PeerObserver,storedProjectId } from '../src/devices/observation.js';
import { Store } from '../src/core/store.js';
import { DecisionGrants } from '../src/relay/grants.js';

test('resolved join snapshot is invalidated before effect by write, share, revocation, offline or epoch changes',async()=>{
  let now=1000,connected=true,shared=true,revoked=false;
  const binding={sourceNodeId:id(),hubNodeId:id(),projectId:id(),grantId:id(),grantRevision:1,joinRequestId:id(),publicAudience:false};
  const join={stateEpoch:0,stateWrites:0,read:async()=>({phase:'joined',hostNodeId:binding.hubNodeId,joinRequestId:binding.joinRequestId,observation:'connected'})};
  const authority={config:()=>({enabled:connected,hostNodeId:binding.hubNodeId}),removedByHost:false,unreachableSince:()=>null};
  const observer={node:{nodeId:binding.sourceNodeId},status:()=>({peers:[{id:binding.hubNodeId,receivedAt:900,stale:false,lastError:null,sharedProjects:shared?[storedProjectId(binding.projectId)]:[]}]})};
  const grants={store:{get:()=>({})},get:()=>({hubNodeId:binding.hubNodeId,projectId:binding.projectId,joinRequestId:binding.joinRequestId,
    revision:1,revokedAt:revoked?1000:null,expiresAt:5000,scopes:['result:review','result:confirm'],publicAudience:false})};
  const coordinator=new RelayCoordinator({join,observer,authority,grants,now:()=>now});
  const snapshot=await coordinator.preflight(binding);assert.equal(coordinator.current(snapshot),true);
  join.stateWrites=1;assert.equal(coordinator.current(snapshot),false);join.stateWrites=0;
  shared=false;assert.equal(coordinator.current(snapshot),false);shared=true;
  revoked=true;assert.equal(coordinator.current(snapshot),false);revoked=false;
  connected=false;assert.equal(coordinator.current(snapshot),false);connected=true;
  assert.equal(coordinator.current({...snapshot,binding:{...binding,publicAudience:true}}),false);
  now=5000;assert.equal(coordinator.current(snapshot),false);now=1000;
  join.stateEpoch++;assert.equal(coordinator.current(snapshot),false);
  join.read=async()=>{join.stateEpoch++;return {phase:'joined',hostNodeId:binding.hubNodeId,joinRequestId:binding.joinRequestId,observation:'connected'};};
  await assert.rejects(coordinator.preflight(binding));
});
test('actual PeerObserver project sharing resolves stored project IDs and revocation is immediate',async t=>{
  const store=new Store();t.after(()=>store.close());const sourceNodeId=id(),hubNodeId=id(),projectId=id(),joinRequestId=id();
  store.put('meta',{id:'node',nodeId:sourceNodeId,name:'source'});store.put('projects',{id:projectId,name:'project'});
  store.put('peers',{id:hubNodeId,name:'hub',enabled:true,shareAll:true,sharedProjects:[],receivedAt:900,lastError:null});
  const observer=new PeerObserver(store,{now:()=>1000});t.after(()=>observer.close());
  const binding={sourceNodeId,hubNodeId,projectId,joinRequestId,grantId:id(),grantRevision:1,publicAudience:false};
  const join={stateEpoch:0,stateWrites:0,read:async()=>({phase:'joined',hostNodeId:hubNodeId,joinRequestId,observation:'connected'})};
  const authority={config:()=>({enabled:true,hostNodeId:hubNodeId}),removedByHost:false,unreachableSince:()=>null};
  const grants={store,get:()=>({hubNodeId,projectId,joinRequestId,revision:1,revokedAt:null,expiresAt:5000,scopes:['result:review','result:confirm']})};
  const coordinator=new RelayCoordinator({join,observer,authority,grants,now:()=>1000}),snapshot=await coordinator.preflight(binding);
  assert.equal(coordinator.current(snapshot),true);observer.setShareAll(hubNodeId,false);
  assert.equal(coordinator.current(snapshot),false);
});
test('host bootstrap requires the same joined request and active observed peer',()=>{
  const sourceNodeId=id(),joinRequestId=id();let devices=[{nodeId:sourceNodeId,peerId:sourceNodeId,joinRequestId}],enabled=true;
  const host={state:()=>({devices})},resourceHost={runtime:{},selected:()=>true};
  const observer={status:()=>({peers:enabled?[{id:sourceNodeId,receivedAt:100,stale:false,lastError:null}]:[]})};
  const services={host,observer,resourceHost},binding={sourceNodeId,joinRequestId};
  assert.equal(currentHostJoin(services,binding),true);
  devices=[{nodeId:sourceNodeId,peerId:sourceNodeId}];assert.equal(currentHostJoin(services,binding),false);
  devices=[{nodeId:sourceNodeId,peerId:sourceNodeId,joinRequestId:id()}];assert.equal(currentHostJoin(services,binding),false);
  devices=[{nodeId:sourceNodeId,peerId:sourceNodeId,joinRequestId}];enabled=false;assert.equal(currentHostJoin(services,binding),false);
});
test('explicit source consent creates a private token only while the real peer shares that project',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'relay-consent-')),store=new Store();
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const sourceNodeId=id(),hubNodeId=id(),projectId=id(),joinRequestId=id();
  store.put('meta',{id:'node',nodeId:sourceNodeId,name:'source'});store.put('projects',{id:projectId,name:'project'});
  store.put('peers',{id:hubNodeId,name:'hub',enabled:true,shareAll:true,sharedProjects:[],receivedAt:900,lastError:null});
  const observer=new PeerObserver(store,{now:()=>1000});t.after(()=>observer.close());
  const join={stateEpoch:0,stateWrites:0,read:async()=>({phase:'joined',hostNodeId:hubNodeId,joinRequestId,observation:'connected'})};
  const authority={config:()=>({enabled:true,hostNodeId:hubNodeId}),removedByHost:false,unreachableSince:()=>null};
  const grants=new DecisionGrants(store,{now:()=>1000,joined:()=>true,shared:()=>true});
  const c=new RelayCoordinator({join,observer,authority,grants,dataDir:dir,now:()=>1000});
  assert.equal((await c.setup(projectId)).hubNodeId,hubNodeId);
  await assert.rejects(c.createConsent({projectId,expectedHubNodeId:id(),expectedJoinRequestId:joinRequestId,scopes:['result:review','result:confirm']}),e=>e.status===409);
  await assert.rejects(c.createConsent({projectId,expectedHubNodeId:hubNodeId,expectedJoinRequestId:id(),scopes:['result:review','result:confirm']}),e=>e.status===409);
  const grant=await c.createConsent({projectId,expectedHubNodeId:hubNodeId,expectedJoinRequestId:joinRequestId,scopes:['result:review','result:confirm']});
  assert.equal(grant.publicAudience,false);assert.equal((await stat(path.join(dir,'relay-tokens',`${grant.id}.1.json`))).mode&0o777,0o600);
  const snapshot=await c.preflight({sourceNodeId,hubNodeId,projectId,joinRequestId,grantId:grant.id,grantRevision:1,publicAudience:false});
  assert.equal(c.current(snapshot),true);await c.revokeConsent(grant.id);assert.equal(c.current(snapshot),false);
  observer.setShareAll(hubNodeId,false);
  await assert.rejects(c.createConsent({projectId,expectedHubNodeId:hubNodeId,expectedJoinRequestId:joinRequestId,scopes:['result:review','result:confirm']}));
});
test('join state writes and removal invalidate resolved epochs before asynchronous file changes',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'relay-join-epoch-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const join=new JoinClient({store:{},authority:{},dataDir:dir});
  const initial=join.stateEpoch,writing=join.write(join.file,{phase:'idle'});
  assert.equal(join.stateWrites,1);assert.ok(join.stateEpoch>initial);
  await writing;assert.equal(join.stateWrites,0);const written=join.stateEpoch;
  const clearing=join.clearJoinFiles();assert.equal(join.stateWrites,1);assert.ok(join.stateEpoch>written);
  await clearing;assert.equal(join.stateWrites,0);
});
test('relay scheduler drains before shutdown and starts no new poll after stopping',async()=>{
  let release,started;const entered=new Promise(resolve=>{started=resolve;}),blocked=new Promise(resolve=>{release=resolve;});
  const coordinator=new RelayCoordinator({join:{},observer:{},authority:{},grants:{store:{all:()=>[
    {kind:'decision-grant',grantId:id(),revokedAt:null,expiresAt:Date.now()+10000}]}},reviewCache:{clear(){}}});
  let polls=0;coordinator.publishConsent=async()=>{started();await blocked;};coordinator.pollConsent=async()=>{polls++;return {pending:false};};
  coordinator.start({});await entered;const stopping=coordinator.stop();release();await stopping;
  assert.equal(polls,0);assert.equal(coordinator.timer,null);
});
test('consent card is not applicable only for confirmed idle join with no manageable grant',async()=>{
  const projectId=id();let phase='idle',rows=[];
  const join={stateEpoch:0,stateWrites:0,read:async()=>({phase})};
  const grants={store:{get:()=>({}),all:()=>rows}};
  const coordinator=new RelayCoordinator({join,observer:{},authority:{},grants,now:()=>1000});
  assert.equal(await coordinator.cardApplicability(projectId),'not_applicable');
  rows=[{kind:'decision-grant',projectId,revokedAt:null,expiresAt:5000}];
  assert.equal(await coordinator.cardApplicability(projectId),'applicable');
  rows=[];for(const current of ['joined','waiting','expired','failed']){phase=current;assert.equal(await coordinator.cardApplicability(projectId),'applicable');}
  phase='idle';join.read=async()=>{join.stateEpoch++;return {phase:'idle'};};
  await assert.rejects(coordinator.cardApplicability(projectId),e=>e.status===409);
  join.read=async()=>{throw Error('read failed');};await assert.rejects(coordinator.cardApplicability(projectId),/read failed/);
});
