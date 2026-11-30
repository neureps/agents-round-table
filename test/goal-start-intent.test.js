import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { beginStart,prepareRole,commitStart } from '../src/goals/lifecycle/start-intent.js';
import { id } from '../src/core/util.js';

test('persistent start intent recovers prepared role and atomically binds its run',async t=>{
  const store=new Store();t.after(()=>store.close());const requestId=id(),args={requestId,requestDigest:'digest',projectId:'p',template:{lead:'codex'},now:1};
  const intent=beginStart(store,args),engine={store,now:()=>2,prepareSession:async x=>({...x,id:id(),instance:id(),interface:'cli',state:'prepared'})};
  const role={provider:'codex',cwd:'/tmp',mode:'workspace-write',model:'m',effort:'low',name:'test',sessionRole:'actor'};
  const first=await prepareRole(engine,intent,'agent',role),again=await prepareRole(engine,beginStart(store,args),'agent',role);
  assert.equal(first.session.id,again.session.id);assert.equal(store.all('sessions').length,1);
  assert.equal(first.session.createdForRunId,intent.runId);assert.equal(first.session.ownership,'exclusive');
  assert.throws(()=>store.transaction(()=>{store.put('runs',{id:intent.runId});commitStart(store,intent,{id:intent.runId});throw Error('rollback');}),/rollback/);
  assert.equal(store.get('runs',intent.runId),null);assert.equal(store.get('meta',`quick-goal:${requestId}`),null);
  store.transaction(()=>{store.put('runs',{id:intent.runId});commitStart(store,intent,{id:intent.runId});});
  assert.equal(store.get('meta',`quick-goal:${requestId}`).runId,intent.runId);assert.equal(store.get('meta',intent.id).status,'bound');
  assert.throws(()=>beginStart(store,{...args,requestDigest:'different'}),/내용이 다릅니다/);
});

test('shared bindings survive rolled-back intent while changed template or session is refused',async t=>{
  const store=new Store();t.after(()=>store.close());const args={requestId:id(),requestDigest:'same',projectId:'p',template:{lead:'codex'},now:1};
  const intent=beginStart(store,args),shared={id:id(),instance:id(),provider:'codex',cwd:'/tmp',mode:'workspace-write',model:'m',effort:'low',
    role:'actor',interface:'cli',transport:'managed'};store.put('sessions',shared);
  const engine={store,now:()=>2},input={existing:shared,provider:'codex',cwd:'/tmp',mode:'workspace-write',model:'m',effort:'low',name:'old',sessionRole:'actor'};
  await prepareRole(engine,intent,'agent',input);const saved=store.get('meta',intent.id);
  assert.notEqual(saved.roles.agent.sessionId,shared.id);assert.equal(saved.roles.agent.binding.sessionId,shared.id);
  store.put('meta',{...saved,status:'rolled_back'});assert.throws(()=>beginStart(store,{...args,template:{lead:'other'}}),/역할 구성이 바뀌었습니다/);
  const retry=beginStart(store,args);assert.equal((await prepareRole(engine,retry,'agent',input)).session.id,shared.id);
  store.put('sessions',{...shared,model:'changed'});await assert.rejects(prepareRole(engine,retry,'agent',input),/설정이 바뀌었습니다/);
});
