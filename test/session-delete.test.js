import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile, readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {Engine} from '../src/engine.js';
import {Store} from '../src/core/store.js';
import {CliAdapters} from '../src/agents/adapters.js';
import {id} from '../src/core/util.js';
import {startServer} from '../src/web/server.js';
import {displaySessions} from '../public/views/render-agent-list.js';
import {agentChips} from '../public/views/render-status.js';
async function fixture(t, input={}) {
  const root=await mkdtemp(path.join(os.tmpdir(),'rt-delete-agent-')),folder=path.join(root,'work');await mkdir(folder);
  const store=new Store(),adapters=new CliAdapters(),engine=new Engine(store,{adapters});engine.dataDir=path.join(root,'data');
  adapters.createApp=async session=>{session.nativeId=id();session.state='idle';};
  adapters.recoverCreatedSession=async()=>{throw Error('unexpected provider recovery');};
  const session=await engine.createSession({provider:'codex',cwd:folder,mode:'workspace-write',name:'삭제 대상 예시',...input});
  const preview=()=>engine.sessionDeletionCheck(session.id);
  const remove=(found=preview())=>engine.deleteSession(session.id,{instance:found.instance,name:found.name,confirm:true});
  t.after(async()=>{await engine.shutdown();store.close();await rm(root,{recursive:true,force:true});});
  return{root,folder,store,engine,session,preview,remove};
}
for(const status of ['paused','blocked','limit_reached','awaiting_user','ready','monitoring','waiting_review']) {
  test(`live or resumable ${status} goal protects each assigned session`,async t=>{
    const w=await fixture(t),p=w.engine.createProject({name:'참조 프로젝트'});
    for(const role of ['sessionId','workerId','reviewerId','coordinatorId']) {
      w.store.put('runs',{id:'reference',projectId:p.id,status,[role]:w.session.id});
      assert.equal(w.preview().canDelete,false,role);assert.throws(()=>w.remove(),e=>e.status===409);
    }
    w.store.purge('runs','reference');
  });
}
test('completed/cancelled history and provider files remain readable while active registration and credentials are removed',async t=>{
  const w=await fixture(t),file=path.join(w.folder,'original.txt');await writeFile(file,'provider work stays');
  const p=w.engine.createProject({name:'지난 작업'});
  p.completion={status:'verified',ledgerDigest:'verified-ledger'};
  p.continuation={items:[{id:'criterion',status:'verified',runId:'old',runVersion:1}]};w.store.put('projects',p);
  w.store.put('sessions',{...w.session,createdFor:p.id,role:'worker',model:'test-model'});
  w.store.put('runs',{id:'old',projectId:p.id,status:'completed',sessionId:w.session.id,version:1,criteria:[]});
  w.store.put('deliveries',{id:'old-delivery',runId:'old',sessionId:w.session.id,kind:'work',status:'succeeded',result:'original proof',
    model:'requested-model',role:'worker',createdAt:2,finishedAt:3});
  w.store.event('session.created',{sessionId:w.session.id},1);
  const beforeActivity=w.engine.projectActivity(p.id).items;
  const fileHash=()=>readFile(file).then(bytes=>createHash('sha256').update(bytes).digest('hex'));
  const beforeHash=await fileHash();
  const beforeProject=structuredClone(w.store.get('projects',p.id)),beforeDelivery=structuredClone(w.store.get('deliveries','old-delivery'));
  w.store.put('invites',{id:'unused-invite',sessionId:w.session.id,used:false});
  assert.equal(w.preview().canDelete,true);w.remove();
  assert.equal(w.store.get('sessions',w.session.id),null);assert.equal(w.store.get('invites','unused-invite').revoked,true);
  assert.equal(w.store.get('runs','old').status,'completed');assert.equal(w.store.get('deliveries','old-delivery').result,'original proof');
  assert.deepEqual(w.store.get('projects',p.id),beforeProject);assert.deepEqual(w.store.get('deliveries','old-delivery'),beforeDelivery);
  const afterActivity=w.engine.projectActivity(p.id).items;
  for(const item of beforeActivity) assert.deepEqual(afterActivity.find(candidate=>candidate.id===item.id),item);
  assert.equal(await fileHash(),beforeHash);
  assert.ok(beforeActivity.some(item=>item.text===`세션 만듦 · ${w.session.name}`));
  assert.ok(beforeActivity.some(item=>item.text===`요청 보냄 · 작업 · ${w.session.name}`));
  assert.equal(await readFile(file,'utf8'),'provider work stays');assert.throws(()=>w.engine.session(w.session.id),e=>e.status===404);
  const archived=w.engine.archivedSessions();assert.equal(archived[0].name,w.session.name);assert.equal(archived[0].credentialHash,undefined);
  assert.equal(archived[0].role,'worker');assert.equal(archived[0].model,'test-model');
  assert.equal(agentChips({id:'old',sessionId:w.session.id},{sessions:displaySessions({sessions:[],archivedSessions:archived})})[0].name,w.session.name);
});
for(const status of ['queued','waiting_for_binding','claimed','running','uncertain']) {
  test(`delivery ${status} blocks registration removal`,async t=>{
    const w=await fixture(t);w.store.put('deliveries',{id:'d',runId:'historical',sessionId:w.session.id,status});
    assert.equal(w.preview().canDelete,false);assert.throws(()=>w.remove(),e=>e.status===409);
    w.store.purge('deliveries','d');
  });
}
test('uncertain connection test, terminal ownership and busy guards remain protective even with no open goal',async t=>{
  const w=await fixture(t);
  for(const state of ['terminal','unknown','working','approval_required']) {
    w.store.put('sessions',{...w.session,state});assert.equal(w.preview().canDelete,false);
  }
  w.store.put('sessions',{...w.session,state:'disconnected',connectionTest:{status:'uncertain'}});
  assert.equal(w.preview().canDelete,false);
  w.store.put('sessions',w.session);w.engine.editingSessions.add(w.session.id);assert.equal(w.preview().canDelete,false);w.engine.editingSessions.clear();
});
test('intake lead, current project roles, retryable role changes and held native hardware prevent deletion',async t=>{
  const w=await fixture(t),p=w.engine.createProject({name:'현재 구성'});
  p.intake={status:'waiting',lead:{sessionId:w.session.id}};w.store.put('projects',p);assert.equal(w.preview().canDelete,false);
  delete p.intake;p.roles={workerSessionId:w.session.id};w.store.put('projects',p);assert.equal(w.preview().canDelete,false);
  delete p.roles;p.roleChange={status:'failed',request:{worker:{sessionId:w.session.id}}};w.store.put('projects',p);assert.equal(w.preview().canDelete,false);
  delete p.roleChange;w.store.put('projects',p);
  w.session.nativeId=id();w.store.put('sessions',w.session);
  w.engine.resources={scheduler:{snapshot:()=>({reservations:[{status:'uncertain',sessionId:w.session.nativeId}]})}};
  assert.equal(w.preview().canDelete,false);w.engine.resources=null;
});
test('POST rechecks fresh references and exact registration/name instead of trusting a stale preview',async t=>{
  const w=await fixture(t),first=w.preview();
  w.store.put('runs',{id:'new',status:'paused',sessionId:w.session.id});assert.throws(()=>w.remove(first),e=>e.status===409);
  assert.ok(w.store.get('sessions',w.session.id));assert.equal(w.engine.archivedSessions().length,0);w.store.purge('runs','new');
  w.store.put('sessions',{...w.session,instance:id()});assert.throws(()=>w.remove(first),e=>e.status===409);
  w.store.put('sessions',{...w.session,name:'다른 이름'});assert.throws(()=>w.remove(first),e=>e.status===409);
});
test('removed creation receipts and direct-native recovery cannot resurrect a registration or invoke the provider',async t=>{
  const creationId=id(),w=await fixture(t,{interface:'app',connection:'app-server',creationId});
  const found=w.preview();w.remove(found);
  assert.equal(w.store.get('meta',`session-creation:${creationId}`).status,'removed');
  await assert.rejects(w.engine.recoverSessionCreation({creationId}),e=>e.status===409&&/삭제/.test(e.message));
  await assert.rejects(w.engine.createSession({provider:'codex',interface:'app',connection:'app-server',cwd:w.folder,name:w.session.name,creationId}),e=>e.status===409);
  await assert.rejects(w.engine.recoverSessionCreation({nativeId:w.session.nativeId,cwd:w.folder,name:w.session.name}),e=>e.status===409&&/삭제/.test(e.message));
  assert.equal(w.store.all('sessions').length,0);
});
test('recovery rechecks a tombstone after its asynchronous provider inspection',async t=>{
  const w=await fixture(t),nativeId=id();let entered,release;
  const started=new Promise(r=>{entered=r;}),gate=new Promise(r=>{release=r;});
  w.engine.adapters.recoverCreatedSession=async()=>{entered();await gate;};
  const recovering=w.engine.recoverSessionCreation({nativeId,cwd:w.folder,name:'과거 생성'});await started;
  const {hash}=await import('../src/core/util.js');
  w.store.put('meta',{id:'session-history:removed',kind:'session-history',session:{id:'removed',name:'지운 등록'},removedAt:Date.now(),nativeHash:hash(`codex\0${nativeId}`)});
  release();await assert.rejects(recovering,e=>e.status===409);assert.equal(w.store.all('sessions').length,1);
});
test('HTTP requires auth, preview and confirmation; deletion removes only fixture registration and historical snapshot is returned',async t=>{
  const w=await fixture(t),web=await startServer({store:w.store,engine:w.engine,port:0,adminToken:'fixture-admin'});t.after(()=>web.close());
  const route=`${web.origin}/api/sessions/${w.session.id}`,headers={Authorization:'Bearer fixture-admin','Content-Type':'application/json'};
  assert.equal((await fetch(route+'/delete-check')).status,401);
  assert.equal((await fetch(route+'/delete',{method:'POST',headers,body:'{}'})).status,409);
  const found=await(await fetch(route+'/delete-check',{headers})).json();
  assert.equal((await fetch(route+'/delete',{method:'POST',headers,body:JSON.stringify({instance:found.instance,name:found.name,confirm:true})})).status,200);
  const state=await(await fetch(web.origin+'/api/state',{headers})).json();assert.equal(state.sessions.length,0);assert.equal(state.archivedSessions[0].name,w.session.name);
});


test('delayed reconnect cannot put a deleted registration back after inspectApp returns',async t=>{
  const w=await fixture(t,{interface:'app',connection:'app-server'});let enter,release;
  const entered=new Promise(r=>{enter=r;}),gate=new Promise(r=>{release=r;});
  w.engine.inspectApp=async()=>{enter();await gate;return{state:'idle'};};
  const reconnect=w.engine.reconnect(w.session.id);await entered;
  w.remove();release();await assert.rejects(reconnect,e=>[404,409].includes(e.status));
  assert.equal(w.store.get('sessions',w.session.id),null);assert.equal(w.engine.archivedSessions().length,1);
});
