import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { id,hash } from '../src/core/util.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { SourceOperations } from '../src/relay/source-operations.js';
import { operationDigest } from '../src/relay/operation-digest.js';
import { buildReviewPacket } from '../src/relay/review-packet.js';
import { ReviewCache } from '../src/relay/review-cache.js';
import { guardedManual,manualDecisionVersion } from '../src/relay/manual-gate.js';

test('real engine: competing local and remote decisions apply once, retries recover receipts, and newly viewed versions can be revised',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'rt-source-gate-')),store=new Store(),adapters=new CliAdapters();let calls=0;
  adapters.deliver=async()=>{calls++;return {status:'succeeded',nativeId:id(),result:'작업 완료'};};
  const engine=new Engine(store,{adapters}),ops=new SourceOperations(store),project=engine.createProject({name:'P'});
  t.after(async()=>{await engine.shutdown();store.close();await rm(cwd,{recursive:true,force:true});});
  for(const localFirst of [true,false]){
    const session=await engine.createSession({provider:'codex',cwd,mode:'workspace-write'});
    const run=await engine.createRun({sessionId:session.id,projectId:project.id,decisionFlow:false,goal:'검토',criteria:[{type:'manual',label:'확인'}]});
    engine.change(run.id,'resume');await engine.tick();await Promise.all([...engine.running.values()].map(job=>job.promise));
    const current=engine.run(run.id),criterionId=current.criteria[0].id,delivery=store.get('deliveries',current.lastDeliveryId);
    // Synthetic fixture proof; adapter-to-DB integrity is covered separately.
    delivery.remoteTurnId=id();delivery.resultIntegrity={schemaVersion:1,provider:'codex',transport:'managed-app-server',deliveryId:delivery.id,
      turnId:delivery.remoteTurnId,terminal:'turn/completed',bodyHash:hash(delivery.result),
      utf8Bytes:Buffer.byteLength(delivery.result),charLength:delivery.result.length};store.put('deliveries',delivery);
    const binding={sourceNodeId:id(),hubNodeId:id(),projectId:project.id,grantId:id(),grantRevision:1,joinRequestId:id(),publicAudience:false};
    const packet=buildReviewPacket({binding,run:current,delivery,criterionId,authorize:()=>true});
    const reviewCache=new ReviewCache();reviewCache.issue(packet);const snapshot={binding},coordinator={currentDecision:()=>true};
    const operationId=id(),detail='수정 요청',payload={...binding,runId:run.id,criterionId,seen:delivery.id,action:'reject',
      detailHash:hash(detail),decisionVersion:packet.decisionVersion,packetHash:packet.packetHash,reviewStamp:packet.stamp};
    const payloadHash=operationDigest(payload),request={coordinator,snapshot,reviewCache,engine,payload,detail};
    ops.claim(operationId,payloadHash);const beforeCalls=calls;
    const local={runId:run.id,criterionId,passed:true,detail:'',expectedDeliveryId:delivery.id,expectedDecisionVersion:packet.decisionVersion};
    if(localFirst){
      guardedManual(engine,local);
      assert.equal(engine.run(run.id).criteria[0].evidence.at(-1).detailIntegrity.kind,'default');
      assert.equal(ops.execute(operationId,payloadHash,request).status,'rejected');
      assert.equal(guardedManual(engine,local).id,run.id,'same viewed version retries its receipt after completion');
      assert.equal(guardedManual(engine,{...local,detail:'사용자가 결과를 확인하고 승인했습니다.'}).id,run.id,'the same normalized note returns the prior receipt');
      assert.equal(engine.run(run.id).criteria[0].evidence.length,1);
    }else{
      assert.equal(ops.execute(operationId,payloadHash,request).status,'applied');
      assert.throws(()=>guardedManual(engine,local),e=>e.status===409);
      const newer=engine.run(run.id),newerVersion=manualDecisionVersion(newer,delivery);
      guardedManual(engine,{...local,detail:'사용자가 결과를 확인하고 승인했습니다.',expectedDecisionVersion:newerVersion});
      assert.equal(engine.run(run.id).criteria[0].evidence.at(-1).detailIntegrity.kind,'provided');
    }
    assert.equal(engine.run(run.id).criteria[0].evidence.filter(e=>e.source==='manual').length,localFirst?1:2);
    assert.equal(calls,beforeCalls);
    assert.deepEqual(new SourceOperations(store).claim(operationId,payloadHash),{operationId,status:localFirst?'rejected':'applied',fresh:false});
  }
});

test('a crashed source claim is uncertain and cannot be executed after restart',t=>{
  const store=new Store();t.after(()=>store.close());const ops=new SourceOperations(store),operationId=id(),payloadHash=hash('request');
  assert.equal(ops.claim(operationId,payloadHash).fresh,true);
  const restarted=new SourceOperations(store);assert.equal(restarted.recover(),1);
  assert.deepEqual(restarted.status(operationId,payloadHash),{operationId,status:'uncertain'});
  assert.equal(restarted.claim(operationId,payloadHash).fresh,false);
  assert.throws(()=>restarted.claim(operationId,hash('changed')),e=>e.status===409);
});

test('revocation after review prevents any engine effect and drops cached review metadata',t=>{
  const store=new Store();t.after(()=>store.close());const ops=new SourceOperations(store),operationId=id(),detail='';let calls=0,closed=false;
  const binding={sourceNodeId:id(),hubNodeId:id(),projectId:id(),grantId:id(),grantRevision:1,joinRequestId:id(),publicAudience:false};
  const payload={...binding,runId:id(),criterionId:'c1',seen:id(),action:'approve',detailHash:hash(detail)};
  const payloadHash=operationDigest(payload);ops.claim(operationId,payloadHash);
  const coordinator={currentDecision:()=>false},reviewCache={close:()=>{closed=true;}},engine={manual:()=>{calls++;}};
  assert.equal(ops.execute(operationId,payloadHash,{coordinator,snapshot:{binding},reviewCache,engine,payload,detail}).status,'rejected');
  assert.equal(calls,0);assert.equal(closed,true);
});
