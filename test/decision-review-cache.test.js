import test from 'node:test';
import assert from 'node:assert/strict';
import { id,hash } from '../src/core/util.js';
import { buildReviewPacket,reviewSourceDigest } from '../src/relay/review-packet.js';
import { ReviewCache } from '../src/relay/review-cache.js';

test('review cache retains no body and requires matching source, grant, audience, current evidence and unexpired stamp',()=>{
  let now=1000;const projectId=id(),runId=id(),deliveryId=id(),criterionId=id();
  const binding={sourceNodeId:id(),hubNodeId:id(),projectId,grantId:id(),grantRevision:1,joinRequestId:id(),publicAudience:false};
  const run={id:runId,projectId,version:1,iteration:1,goal:'목표',status:'awaiting_user',lastDeliveryId:deliveryId,
    criteria:[{id:criterionId,type:'manual',label:'조건',status:'pending',evidence:[]}]};
  const result='결과 전문',turnId=id(),delivery={id:deliveryId,runId,version:1,status:'succeeded',result,remoteTurnId:turnId,
    resultIntegrity:{schemaVersion:1,provider:'codex',transport:'managed-app-server',deliveryId,turnId,terminal:'turn/completed',
      bodyHash:hash(result),utf8Bytes:Buffer.byteLength(result),charLength:result.length}};
  const packet=buildReviewPacket({binding,run,delivery,criterionId,now,authorize:()=>true});
  const cache=new ReviewCache({now:()=>now});cache.issue(packet);
  const payload={...binding,runId,criterionId,seen:deliveryId,reviewStamp:packet.stamp,packetHash:packet.packetHash,decisionVersion:packet.decisionVersion};
  assert.equal(JSON.stringify([...cache.entries.values()]).includes(delivery.result),false);
  assert.equal(cache.consume({...payload,projectId:id()},packet.sourceHash),false);
  assert.equal(cache.consume({...payload,publicAudience:true},packet.sourceHash),false);
  run.criteria[0].status='failed';assert.equal(cache.consume(payload,reviewSourceDigest(binding,run,delivery)),false);
  run.criteria[0].status='pending';assert.equal(cache.consume(payload,reviewSourceDigest(binding,run,delivery)),false);
  cache.issue(packet);assert.equal(cache.consume(payload,reviewSourceDigest(binding,run,delivery)),true);
  assert.equal(cache.consume(payload,packet.sourceHash),false);
  cache.issue(packet);now=packet.expiresAt;assert.equal(cache.consume(payload,packet.sourceHash),false);
});
