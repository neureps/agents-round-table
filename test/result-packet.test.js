import test from 'node:test';
import assert from 'node:assert/strict';
import { resultPacket } from '../src/goals/result-packet.js';
import { report } from '../src/core/util.js';

test('packet is an attributed claim and does not alter independent criteria parsing',()=>{
  const text=JSON.stringify({criteria:[{id:'c',passed:true}],resultPacket:{changes:['updated'],verification:['not run'],references:['file:readme']}});
  const packet=resultPacket(text,{deliveryId:'d',sessionId:'s',version:3});
  assert.equal(packet.kind,'model_claim');assert.equal(packet.source.deliveryId,'d');assert.match(packet.source.bodyHash,/^[a-f0-9]{64}$/);
  assert.deepEqual(report(text).criteria,[{id:'c',passed:true}]);
});
test('malformed or oversized optional packet is ignored without losing ordinary criteria',()=>{
  for(const packet of [{changes:'not array'},{changes:['x'.repeat(401)]},{approve:true},{changes:['x'],other:'y'}]){
    const text=JSON.stringify({criteria:[{id:'x',passed:false}],resultPacket:packet});
    assert.equal(resultPacket(text),null);assert.equal(report(text).criteria[0].passed,false);
  }
  assert.equal(resultPacket('x'.repeat(48001)),null);
});

test('packet masks secrets and binds the server supplied source rather than a claimed source',()=>{
  const body=JSON.stringify({criteria:[],resultPacket:{changes:['token=sk-proj-abcdefghijklmnopqrstuvwxyz123456'],references:['example']}});
  const packet=resultPacket(body,{deliveryId:'real',sessionId:'s',runId:'r',version:1});
  assert.equal(packet.source.runId,'r');assert.equal(packet.source.deliveryId,'real');assert.ok(!JSON.stringify(packet.claim).includes('abcdefghijklmnopqrstuvwxyz'));
  const forged=JSON.stringify({criteria:[],resultPacket:{changes:['ok'],source:{deliveryId:'fake'}}});assert.equal(resultPacket(forged),null);
});
