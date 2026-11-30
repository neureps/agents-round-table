import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { cleanupCompleted } from '../src/goals/lifecycle/cleanup.js';
import { finalizeCompletion } from '../src/goals/lifecycle/checkpoint.js';

test('cleanup removes only proven exclusive registrations and remains idempotent',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  const s={id:'owned',instance:'instance',name:'fixture',provider:'codex',state:'idle',transport:'managed',interface:'cli',createdForRunId:'run',ownership:'exclusive'};
  store.put('sessions',s);store.put('sessions',{...s,id:'shared',instance:'shared-instance',ownership:'shared'});
  store.put('runs',{id:'run',version:1,status:'completed',sessionId:s.id,criteria:[],projectId:null});
  store.put('meta',{id:'goal-start:req',kind:'goal-start',runId:'run',status:'bound',roles:{agent:{ownership:'exclusive',instance:s.instance,binding:{sessionId:s.id,instance:s.instance}}}});
  store.transaction(()=>finalizeCompletion(engine,'run',1));cleanupCompleted(engine);
  assert.equal(store.get('sessions',s.id),null);assert.ok(store.get('sessions','shared'));assert.equal(store.get('meta','goal-cleanup:run:1').status,'done');
  assert.equal(engine.archivedSessions().find(x=>x.id===s.id).instance,s.instance);cleanupCompleted(engine);
  assert.equal(engine.archivedSessions().filter(x=>x.id===s.id).length,1);
});

test('cleanup retains registrations referenced by another goal',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  const s={id:'owned',instance:'i',name:'fixture',provider:'codex',state:'idle',transport:'managed',interface:'cli',createdForRunId:'r',ownership:'exclusive'};
  store.put('sessions',s);store.put('runs',{id:'r',version:1,status:'completed',sessionId:s.id,criteria:[],projectId:null});
  store.put('runs',{id:'other',version:1,status:'completed',sessionId:s.id,criteria:[],projectId:null});
  store.put('meta',{id:'goal-start:req',kind:'goal-start',runId:'r',status:'bound',roles:{agent:{ownership:'exclusive',instance:s.instance,binding:{sessionId:s.id,instance:s.instance}}}});
  store.transaction(()=>finalizeCompletion(engine,'r',1));cleanupCompleted(engine);
  assert.ok(store.get('sessions',s.id));assert.equal(store.get('meta','goal-cleanup:r:1').status,'pending');
});

test('cleanup holds pending approval and hardware reservations and rolls back a partial deletion',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  const s={id:'owned',instance:'i',name:'fixture',provider:'codex',state:'idle',transport:'managed',interface:'cli',createdForRunId:'r',ownership:'exclusive'};
  store.put('sessions',s);store.put('runs',{id:'r',version:1,status:'completed',sessionId:s.id,criteria:[],projectId:null});
  store.put('meta',{id:'goal-start:req',kind:'goal-start',runId:'r',status:'bound',roles:{agent:{ownership:'exclusive',instance:s.instance,binding:{sessionId:s.id,instance:s.instance}}}});
  store.transaction(()=>finalizeCompletion(engine,'r',1));
  const pending=engine.approvals.request({runId:'r',sessionId:s.id,deliveryId:'d',method:'item/commandExecution/requestApproval'});
  cleanupCompleted(engine);assert.ok(store.get('sessions',s.id));assert.match(store.get('meta','goal-cleanup:r:1').results[s.id].reason,/승인/);
  {const before=store.get('meta','goal-cleanup:r:1').updatedAt;cleanupCompleted(engine);assert.equal(store.get('meta','goal-cleanup:r:1').updatedAt,before,'a held item is not re-read or rewritten on every tick');}
  engine.approvals.answer(pending.id,'decline');await pending.answer;
  const expire=()=>{const row=store.get('meta','goal-cleanup:r:1');for(const r of Object.values(row.results||{}))r.at=0;store.put('meta',row);};      // 보류는 5분 뒤에 다시 본다: 시험은 시간이 지난 것으로 만든다
  expire();engine.resources={scheduler:{snapshot:()=>({reservations:[{status:'running',sessionId:s.id}]})}};
  cleanupCompleted(engine);assert.ok(store.get('sessions',s.id));assert.match(store.get('meta','goal-cleanup:r:1').results[s.id].reason,/예약/);
  expire();engine.resources=null;store.put('invites',{id:'invite',sessionId:s.id,used:false});
  const put=store.put.bind(store);store.put=(table,row)=>{if(table==='invites')throw Error('injected');return put(table,row);};
  cleanupCompleted(engine);store.put=put;
  assert.ok(store.get('sessions',s.id));assert.equal(store.get('meta','session-history:owned'),null);assert.equal(store.get('invites','invite').used,false);
  expire();cleanupCompleted(engine);assert.equal(store.get('sessions',s.id),null);assert.equal(store.get('meta','goal-cleanup:r:1').results[s.id].status,'removed');
});
