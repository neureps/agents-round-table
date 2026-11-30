import test from 'node:test';
import assert from 'node:assert/strict';
import { id, hash } from '../src/core/util.js';
import { decisionPublication } from '../src/relay/publication.js';

test('partial publication preserves omitted live decisions and withdraws only confirmed absent ids',()=>{
  const sourceNodeId=id(),projectId=id(),other=id(),runId=id();
  const runs=[{id:runId,projectId,version:1,lastDeliveryId:id()},{id:'other',projectId:other,version:1}];
  const items=Array.from({length:31},(_,i)=>({id:`confirm-${i}`,kind:'confirm',runId,here:true,title:'secret=private /secret/path'}));
  items.push({id:'other-secret',kind:'approval',projectId,runId:'other',here:true,title:'DO NOT LEAK'});
  const previousIds=[hash('confirm-30'),hash('already-gone')];
  const out=decisionPublication({sourceNodeId,projectId,items,runs,previousIds,now:1});
  assert.equal(out.completeness,'partial');assert.equal(out.items.length,30);
  assert.deepEqual(out.withdrawn,[hash('already-gone')]);
  assert.ok(out.items.every(x=>x.response==='source-only'));
  assert.doesNotMatch(JSON.stringify(out),/private|secret|\/secret\/path|other-secret|DO NOT LEAK/);
  assert.equal(decisionPublication({sourceNodeId,projectId,items:[],runs,previousIds:[hash('old')]}).completeness,'full');
});
