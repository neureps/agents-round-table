import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { beginStart,prepareRole,commitStart } from '../src/goals/lifecycle/start-intent.js';
import { finalizeCompletion } from '../src/goals/lifecycle/checkpoint.js';
import { materializePendingHandoffs } from '../src/goals/lifecycle/handoff.js';
import { cleanupCompleted } from '../src/goals/lifecycle/cleanup.js';

test('file SQLite restart resumes role preparation, binding, completion pending and cleanup without duplicates',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'rt-lifecycle-restart-'))),file=path.join(root,'roundtable.sqlite');
  let store,engine;const open=({recover=false}={})=>{store=new Store(file);if(recover)store.recover();engine=new Engine(store);engine.journal.directory=null;};
  const close=()=>{engine.closed=true;engine.memory.close();store.close();};
  t.after(async()=>{if(!engine.closed)close();await rm(root,{recursive:true,force:true});});
  open();store.put('projects',{id:'p',name:'fixture',intake:{spec:{outcome:'사양'},questions:[]}});
  const args={requestId:id(),requestDigest:'fixture',projectId:'p',template:{lead:'codex'},now:Date.now()};
  let intent=beginStart(store,args);const spec={provider:'codex',cwd:root,mode:'workspace-write',model:null,effort:null,name:'fixture',sessionRole:'actor'};
  const original=(await prepareRole(engine,intent,'agent',spec)).session;close();
  open({recover:true});intent=beginStart(store,args);const restored=(await prepareRole(engine,intent,'agent',spec)).session;
  assert.equal(restored.id,original.id);assert.notEqual(restored.instance,original.instance);assert.equal(restored.state,'prepared');assert.equal(store.all('sessions').length,1);
  const run={id:intent.runId,projectId:'p',version:1,status:'paused',startedAt:null,sessionId:restored.id,goal:'목표',criteria:[]};
  store.transaction(()=>{store.put('runs',run);commitStart(store,intent,run);});close();
  open({recover:true});assert.equal(store.get('meta',`quick-goal:${args.requestId}`).runId,run.id);assert.equal(store.all('runs').length,1);
  store.transaction(()=>{const completed=store.get('runs',run.id);completed.status='completed';store.put('runs',completed);finalizeCompletion(engine,run.id,1);
    store.put('runs',{id:'second',projectId:'p',version:1,status:'completed',sessionId:'other',goal:'다른 목표',criteria:[]});finalizeCompletion(engine,'second',1);});close();
  open({recover:true});assert.equal(store.get('meta',`goal-handoff-pending:${run.id}:1`).status,'pending');
  await materializePendingHandoffs(engine);assert.equal(store.get('meta','goal-handoff-pending:second:1').status,'done');
  cleanupCompleted(engine);assert.equal(store.get('sessions',restored.id),null);
  assert.equal(store.get('meta',`goal-cleanup:${run.id}:1`).status,'done');close();
  open({recover:true});await materializePendingHandoffs(engine);cleanupCompleted(engine);
  assert.equal(engine.archivedSessions().filter(s=>s.id===restored.id).length,1);assert.equal(store.all('runs').length,2);
  assert.equal(store.get('meta',`goal-handoff-pending:${run.id}:1`).status,'done');close();
});

test('tampered prepared ownership never regains ready state after repeated recovery',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'rt-lifecycle-tamper-'))),file=path.join(root,'main.sqlite');
  let store=new Store(file),engine=new Engine(store);engine.journal.directory=null;
  const args={requestId:id(),requestDigest:'fixture',projectId:'p',template:null,now:Date.now()},intent=beginStart(store,args);
  const spec={provider:'codex',cwd:root,mode:'workspace-write',model:null,effort:null,name:'fixture',sessionRole:'actor'};
  const session=(await prepareRole(engine,intent,'agent',spec)).session;
  store.put('sessions',{...session,model:'tampered'});engine.closed=true;engine.memory.close();store.close();
  store=new Store(file);store.recover();let after=store.get('sessions',session.id);assert.equal(after.state,'disconnected');
  assert.equal(store.get('meta',intent.id).roles.agent.binding.instance,session.instance);
  store.put('sessions',{...after,model:null});store.close();store=new Store(file);store.recover();after=store.get('sessions',session.id);
  assert.equal(after.state,'disconnected');assert.equal(store.get('meta',intent.id).roles.agent.binding.instance,session.instance);
  store.close();await rm(root,{recursive:true,force:true});
});

test('recovery failure rolls back both instance and ownership chain',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'rt-lifecycle-rollback-'))),store=new Store(),engine=new Engine(store);
  t.after(async()=>{await engine.shutdown();store.close();await rm(root,{recursive:true,force:true});});
  const intent=beginStart(store,{requestId:id(),requestDigest:'fixture',projectId:'p',template:null,now:Date.now()});
  const session=(await prepareRole(engine,intent,'agent',{provider:'codex',cwd:root,mode:'workspace-write',model:null,effort:null,name:'fixture',sessionRole:'actor'})).session;
  const put=store.put.bind(store);store.put=(table,row)=>{if(table==='meta'&&row.id===intent.id&&row.roles.agent.instanceHistory)throw Error('injected');return put(table,row);};
  assert.throws(()=>store.recover(),/injected/);store.put=put;
  assert.equal(store.get('sessions',session.id).instance,session.instance);assert.equal(store.get('meta',intent.id).roles.agent.binding.instance,session.instance);
});
