import test from 'node:test';
import assert from 'node:assert/strict';
import { id,hash } from '../src/core/util.js';
import { buildReviewPacket,validReviewPacket } from '../src/relay/review-packet.js';
import { criteria } from '../src/goals/verifiers.js';
import { detailIntegrity,validDetailIntegrity } from '../src/goals/detail-integrity.js';
import { operationDigest } from '../src/relay/operation-digest.js';

function fixture(){
  const projectId=id(),runId=id(),deliveryId=id(),criterionId=id();
  const result='완전한 작업 결과',turnId=id();
  const e={source:'actor',passed:true,detail:'완료한 근거',deliveryId,version:2};
  e.detailIntegrity=detailIntegrity({...e,criterionId,kind:'report'});
  return {binding:{sourceNodeId:id(),hubNodeId:id(),projectId,grantId:id(),grantRevision:1,joinRequestId:id(),publicAudience:false},
    run:{id:runId,projectId,version:2,iteration:1,goal:'목표',status:'awaiting_user',lastDeliveryId:deliveryId,
      criteria:[{id:criterionId,type:'manual',label:'검토 조건',status:'pending',evidence:[e]}]},
    delivery:{id:deliveryId,runId,version:2,status:'succeeded',result,remoteTurnId:turnId,
      resultIntegrity:{schemaVersion:1,provider:'codex',transport:'managed-app-server',deliveryId,turnId,terminal:'turn/completed',
        bodyHash:hash(result),utf8Bytes:Buffer.byteLength(result),charLength:result.length}},criterionId,now:1000,authorize:()=>true};
}
test('review packet carries the complete body and evidence and binds changes to a digest',()=>{
  const f=fixture(),packet=buildReviewPacket(f);assert.equal(packet.result,f.delivery.result);
  assert.deepEqual(packet.criterion.evidence,f.run.criteria[0].evidence);assert.equal(packet.expiresAt,301000);
  f.run.criteria[0].evidence[0].passed=false;
  f.run.criteria[0].evidence[0].detailIntegrity=detailIntegrity({...f.run.criteria[0].evidence[0],criterionId:f.criterionId,kind:'report'});
  const next=buildReviewPacket(f);
  assert.notEqual(packet.sourceHash,next.sourceHash);assert.equal(packet.criterion.evidence[0].passed,true);
});
test('reason proof binds source, verdict, criterion, delivery, version and complete UTF-8 content',()=>{
  const f=fixture(),e=f.run.criteria[0].evidence[0];assert.equal(validDetailIntegrity(e,f.criterionId),true);
  for(const change of [{source:'reviewer'},{passed:false},{deliveryId:id()},{version:3},{detail:'바뀐 근거'}])
    assert.equal(validDetailIntegrity({...e,...change},f.criterionId),false);
  assert.equal(validDetailIntegrity(e,id()),false);
  const packet=buildReviewPacket(f),changed=structuredClone(packet);
  changed.criteria[0].evidence[0].detail='위치 [/Volumes/example/file.txt]';
  changed.criterion=structuredClone(changed.criteria[0]);delete changed.packetHash;changed.packetHash=operationDigest(changed);
  assert.equal(validReviewPacket(changed,{now:1000}),false,'hub rejects a rehashed unsafe or tampered evidence DTO');
  const note={source:'manual',criterionId:f.criterionId,passed:true,deliveryId:f.delivery.id,version:2,detail:'사용자가 결과를 확인하고 승인했습니다.',kind:'default'};
  assert.equal(detailIntegrity(note).kind,'default');assert.equal(detailIntegrity({...note,detail:'다른 문구'}),null);
});
test('real verifier criteria or output that cannot fit the allowlist stay on the source',()=>{
  const f=fixture(),manual=criteria([{id:f.criterionId,type:'manual',label:'검토'}])[0];
  for(const definition of [
    {type:'file',label:'파일',path:'proof.txt'},
    {type:'command',label:'명령',command:'node',args:['test.js']},
    {type:'numeric',label:'수치',command:'node',args:[],target:42,operator:'>='}
  ]){
    f.run.criteria=[manual,...criteria([definition]).map(c=>({...c,id:id()}))];
    assert.throws(()=>buildReviewPacket(f),/완료 조건의 전체/);
  }
  f.run.criteria=[manual];manual.evidence.push({id:1,source:'actor',at:1,version:2,passed:true,detail:'원문 판정'});
  assert.throws(()=>buildReviewPacket(f),/검증 근거의 전체/);
});
test('unproved, truncated, secret-bearing, private-path or oversized results remain source only',()=>{
  const f=fixture();assert.throws(()=>buildReviewPacket({...f,delivery:{...f.delivery,resultIntegrity:undefined}}));
  assert.throws(()=>buildReviewPacket({...f,delivery:{...f.delivery,resultIntegrity:{...f.delivery.resultIntegrity,utf8Bytes:1}}}));
  assert.throws(()=>buildReviewPacket({...f,authorize:()=>false}));
  const withBody=result=>({...f,delivery:{...f.delivery,result,resultIntegrity:{...f.delivery.resultIntegrity,
    bodyHash:hash(result),utf8Bytes:Buffer.byteLength(result),charLength:result.length}}});
  assert.throws(()=>buildReviewPacket(withBody('x'.repeat(48000))));
  assert.throws(()=>buildReviewPacket(withBody('token=abc123')),/공유할 수 없는/);
  assert.throws(()=>buildReviewPacket(withBody('위치 /Users/owner/private.txt')),/공유할 수 없는/);
  assert.throws(()=>buildReviewPacket(withBody('위치 C:\\Users\\owner\\file.txt')),/공유할 수 없는/);
  assert.throws(()=>buildReviewPacket(withBody('file:///Users/owner/file')),/공유할 수 없는/);
  assert.throws(()=>buildReviewPacket(withBody('위치 /Volumes/example/file.txt')),/공유할 수 없는/);
  for(const text of ['위치 [/Volumes/example/file.txt]','경로 (%2FVolumes%2Fexample%2Ffile.txt)',
    '파일 file:///Volumes/example/file.txt','경로【/Volumes/example/file.txt】'])
    assert.throws(()=>buildReviewPacket(withBody(text)),/공유할 수 없는/);
  assert.throws(()=>buildReviewPacket(withBody('file:%2f%2f%2fUsers%2fowner%2ffile')),/공유할 수 없는/);
  const original=f.run.criteria[0].evidence[0].detail;f.run.criteria[0].evidence[0].detail='검증 원문';assert.throws(()=>buildReviewPacket(f));f.run.criteria[0].evidence[0].detail=original;
  f.run.criteria[0].path='private.txt';assert.throws(()=>buildReviewPacket(f));delete f.run.criteria[0].path;
  assert.throws(()=>buildReviewPacket(withBody('가'.repeat(22000))));
  assert.throws(()=>buildReviewPacket({...f,delivery:{...f.delivery,version:1}}));
});
