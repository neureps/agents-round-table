import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

for(const kind of ['work','decision']) test(`${kind} completion checkpoint observes final writes and failure rolls back`,async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  const session=await engine.createSession({provider:'codex',cwd:'/tmp',mode:'workspace-write'});
  const run=await engine.createRun({sessionId:session.id,goal:'fixture',decisionFlow:false,delegateDecisions:kind==='decision',
    criteria:[{id:'c',label:'확인',type:kind==='decision'?'manual':'actor'}]});
  Object.assign(run,{status:'evaluating',startedAt:engine.now(),lastDeliveryId:'d',pendingEvaluation:'d'});store.put('runs',run);
  const decision={action:'approve',summary:'승인',reason:'근거',recommendation:'승인',nextAction:'완료',options:[{label:'승인',impact:'완료'}]};
  const delivery={id:'d',runId:run.id,sessionId:session.id,version:run.version,kind,status:'succeeded',evaluated:false,delegatedAtSend:true,
    result:JSON.stringify({criteria:[{id:'c',passed:true,reason:'근거'}],...(kind==='decision'?{decision}:{})})};store.put('deliveries',delivery);
  const put=store.put.bind(store);store.put=(table,row)=>{if(table==='meta'&&row.kind==='goal-checkpoint')throw Error('checkpoint injected');return put(table,row);};
  await assert.rejects(engine.evaluate('d'),/checkpoint injected/);store.put=put;
  assert.equal(store.get('runs',run.id).status,'evaluating');assert.equal(store.get('deliveries','d').evaluated,false);
  await engine.evaluate('d');const saved=store.get('meta',`goal-checkpoint:${run.id}:1`);
  assert.equal(saved.snapshot.run.status,'completed');assert.equal(saved.snapshot.run.pendingEvaluation,null);
  assert.equal(saved.snapshot.deliveries.find(d=>d.id==='d').evaluated,true);
});
