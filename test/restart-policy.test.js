import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { attachJournal } from '../src/journal/journal.js';
import { recoveredSession } from '../src/agents/restart-policy.js';
import { expiredQuickGoalIds, recoveredDelivery, recoveredRunChanges } from '../src/goals/restart-policy.js';
const base = {id:'run',version:1,status:'waiting_result',startedAt:10,pausedAt:null,pausedMs:20,criteria:[],lastDeliveryId:'delivery'};
const last = (run,deliveries=[],now=100) => recoveredRunChanges(run,{deliveries,now,id:()=> 'recovery-id'}).at(-1) || run;
test('delivery recovery holds uncertain work, abandons auxiliary requests and never produces queued retransmission',()=>{
  for(const status of ['claimed','running'])for(const kind of ['work','review','decision','handoff_summary','intake_suggest','intake','intake_goals','autopilot_next']){
    const original={id:'d',kind,status},snapshot=structuredClone(original),result=recoveredDelivery(original);
    assert.equal(result.status,['work','review','decision'].includes(kind)?'uncertain':'abandoned');
    assert.match(result.reason,/자동 재전송하지 않습니다/);assert.deepEqual(original,snapshot);
  }
  assert.equal(recoveredDelivery({id:'q',status:'queued'}).status,'waiting_for_binding');
  for(const status of ['waiting_for_binding','uncertain','succeeded','failed','abandoned','not_sent','cancelled'])assert.equal(recoveredDelivery({status}),null);
});
test('session recovery is pure, keeps terminal ownership and separates zero-call vs uncertain connection tests',()=>{
  for(const state of ['idle','running','terminal'])for(const modelCalls of [0,1]){
    const original={id:'s',state,instance:'old',credentialHash:'PRIVATE',connectionTest:{status:'running',modelCalls}};
    const snapshot=structuredClone(original),result=recoveredSession(original,{id:()=> 'new-instance'});
    assert.equal(result.instance,'new-instance');assert.equal(result.credentialHash,null);assert.equal(result.state,state==='terminal'?'terminal':'disconnected');
    assert.equal(result.connectionTest.status,modelCalls?'uncertain':'blocked');assert.equal(result.connectionTest.interrupted,true);assert.deepEqual(original,snapshot);
  }
});
test('run recovery preserves pause duration, injected recovery IDs and manual approval migration semantics',()=>{
  for(const status of ['ready','waiting_result','evaluating','waiting_review','monitoring']){
    const run={...base,status},snapshot=structuredClone(run),result=last(run);
    assert.equal(result.status,'paused');assert.equal(result.pausedAt,100);assert.equal(result.pausedMs,20);
    assert.deepEqual(result.restartRecovery,{id:'recovery-id',status,at:100});assert.deepEqual(run,snapshot);
    const repeated=last(result,[],200);assert.equal(repeated.pausedAt,100);assert.deepEqual(repeated.restartRecovery,result.restartRecovery);
  }
  const existing={...base,status:'paused',pausedAt:40,restartRecovery:{id:'old-marker',at:30,status:'waiting_result'}};
  assert.equal(last(existing,[],200).pausedAt,40);assert.equal(last(existing,[],200).restartRecovery.id,'old-marker');
  const manual={...base,status:'paused',reason:'서버 재시작: 이전 버전',criteria:[{type:'manual',status:'pending'},{type:'file',status:'passed'}]};
  assert.equal(last(manual).status,'awaiting_user');assert.equal(last(manual).restartRecovery,null);
  assert.equal(last({...manual,reason:'사용자 일시정지'}).status,'paused');
  assert.equal(last({...manual,reviewPending:true}).status,'paused');
  assert.equal(last(manual,[{runId:'run',status:'uncertain'}]).status,'paused');
  assert.equal(last({...manual,startedAt:null}).pausedAt,null);
  assert.equal(last({...base,status:'completed'}).status,'completed');assert.equal(last({...base,status:'limit_reached'}).status,'limit_reached');
  assert.equal(last({...base,status:'awaiting_user'},[{runId:'run',status:'uncertain'}]).status,'paused');
  assert.equal(last({...base,status:'awaiting_user'}).status,'awaiting_user');
  const reason='same reason';assert.equal(last({...base,status:'blocked',reason},[{runId:'run',version:1,status:'uncertain',reason}]).status,'paused');
});
test('quick-goal expiry keeps the same seven-day strict cutoff and other metadata',()=>{
  const now=8*86400000,cutoff=86400000;
  assert.deepEqual(expiredQuickGoalIds([{id:'quick-goal:old',createdAt:cutoff-1},{id:'quick-goal:edge',createdAt:cutoff},
    {id:'quick-goal:new',createdAt:now},{id:'other',createdAt:0}],now),['quick-goal:old']);
});
test('recovery facade is atomic with journal changes and repeated real restarts preserve pause accounting',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-restart-')),file=path.join(dir,'state.sqlite');let store=new Store(file);attachJournal(store);
  t.after(async()=>{await attachJournal(store).flush();store.close();await rm(dir,{recursive:true,force:true});});
  store.put('projects',{id:'project',name:'fixture'});
  store.put('sessions',{id:'s1',state:'idle',instance:'old',credentialHash:'secret'});
  store.put('sessions',{id:'s2',state:'terminal',instance:'old',credentialHash:'secret'});
  store.put('runs',{...base,projectId:'project'});
  store.put('deliveries',{id:'delivery',runId:'run',projectId:'project',sessionId:'s1',kind:'work',status:'running'});
  store.put('meta',{id:'quick-goal:expired',createdAt:0});
  const snapshot=()=>Object.fromEntries(['runs','sessions','deliveries','meta','journal','journal_history'].map(table=>[table,store.all(table)]));
  const before=snapshot(),eventCount=store.sequence();let calls=0,commits=0;store.on('committed',()=>{commits++;});
  assert.throws(()=>store.recover(8*86400000,{id:()=>{if(++calls===2)throw Error('fixture ID failure');return 'first-instance';}}),/fixture ID failure/);
  assert.deepEqual(snapshot(),before);assert.equal(store.sequence(),eventCount);assert.equal(store.depth,0);assert.equal(commits,0);
  calls=0;store.recover(8*86400000,{id:()=> 'new-'+(++calls)});assert.equal(commits,1);
  assert.equal(store.get('deliveries','delivery').status,'uncertain');assert.equal(store.get('sessions','s2').state,'terminal');
  const first=store.get('runs','run');assert.equal(first.status,'paused');assert.equal(first.pausedAt,8*86400000);assert.equal(store.get('meta','quick-goal:expired'),null);
  await attachJournal(store).flush();store.close();store=new Store(file);attachJournal(store);store.recover(9*86400000,{id:()=> 'next-instance'});
  const second=store.get('runs','run');assert.equal(second.pausedAt,first.pausedAt);assert.equal(second.pausedMs,first.pausedMs);
  assert.deepEqual(second.restartRecovery,first.restartRecovery);assert.equal(store.get('deliveries','delivery').status,'uncertain');
  assert.equal(store.get('sessions','s1').instance,'next-instance');assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,4);
});
