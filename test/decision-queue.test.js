import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { id, hash, secret } from '../src/core/util.js';
import { DecisionQueue } from '../src/relay/queue.js';
const principal=x=>({sourceNodeId:x.sourceNodeId,projectId:x.projectId,grantId:x.grantId,grantRevision:x.grantRevision});

function fixture(t) {
  const store=new Store();t.after(()=>store.close());let permitted=true;
  const queue=new DecisionQueue(store,{authorize:()=>permitted});
  const input={operationId:id(),sourceNodeId:id(),hubNodeId:id(),projectId:id(),grantId:id(),grantRevision:1,joinRequestId:id(),decisionId:'confirm:1',
    decisionDigest:hash('decision'),decisionVersion:hash('version'),runId:id(),criterionId:'c1',packetHash:hash('packet'),reviewStamp:secret(),action:'approve',seen:'delivery-id'};
  return {store,queue,input,revoke:()=>{permitted=false;}};
}
test('queue deduplicates matching operations, rejects changed payload and returns only a minimal receipt',t=>{
  const {queue,input}=fixture(t),first=queue.enqueue(input);
  assert.deepEqual(first,{operationId:input.operationId,status:'queued'});
  assert.deepEqual(queue.enqueue(input),first);
  assert.throws(()=>queue.enqueue({...input,action:'reject',detail:'수정 요청'}),e=>e.status===409);
  const wrong={...principal(input),projectId:id()};assert.equal(queue.pull(wrong),null);
  assert.equal(queue.pull({...principal(input),grantId:id()}),null);
  assert.equal(queue.pull({...principal(input),grantRevision:2}),null);
  const claim=queue.pull(principal(input));assert.equal(claim.operationId,input.operationId);
  assert.deepEqual(queue.pull(principal(input)),claim); // A lost pull response can be retried safely by the same source.
  for(const bad of [wrong,{...principal(input),grantId:id()},{...principal(input),grantRevision:2}])
    assert.throws(()=>queue.finish(bad,input.operationId,claim.payloadHash,'applied'),e=>e.status===404);
  assert.deepEqual(queue.finish(principal(input),input.operationId,claim.payloadHash,'applied'),{operationId:input.operationId,status:'applied'});
  assert.equal(queue.enqueue(input).status,'applied');
  assert.deepEqual(queue.enqueue({...input,operationId:id(),packetHash:hash('fresh packet'),reviewStamp:secret()}),{operationId:input.operationId,status:'applied'});
  assert.throws(()=>queue.enqueue({...input,operationId:id(),action:'reject',detail:'다른 응답'}),e=>e.status===409);
});
test('pending correction detail survives restart and terminal receipts retain only the hash',t=>{
  const {store,queue,input}=fixture(t),request={...input,action:'reject',detail:'  레이아웃을 수정하세요  '};
  assert.equal(queue.enqueue(request).status,'queued');
  assert.equal(store.get('meta','decision-operation:'+input.operationId).detail,request.detail.trim());
  const restarted=new DecisionQueue(store,{authorize:()=>true});
  const claim=restarted.pull(principal(input));assert.equal(claim.detail,request.detail.trim());
  assert.equal(restarted.finish(principal(input),input.operationId,claim.payloadHash,'applied').status,'applied');
  assert.equal(JSON.stringify(store.all('meta')).includes(request.detail.trim()),false);
  assert.throws(()=>queue.enqueue({...request,operationId:id(),detail:'a'.repeat(4001)}));
});
test('grant withdrawal removes notes and invalidates queued or marks claimed uncertain',t=>{
  const {store,queue,input}=fixture(t),one={...input,action:'reject',detail:'첫 수정'};
  queue.enqueue(one);const two={...one,operationId:id(),decisionVersion:hash('next version'),detail:'둘째 수정'};queue.enqueue(two);
  assert.equal(queue.pull(principal(input)).operationId,one.operationId);
  assert.equal(queue.invalidateGrant(principal(input)),2);
  assert.equal(store.get('meta','decision-operation:'+one.operationId).status,'uncertain');
  assert.equal(store.get('meta','decision-operation:'+two.operationId).status,'invalidated');
  const saved=JSON.stringify(store.all('meta'));assert.equal(saved.includes('첫 수정'),false);assert.equal(saved.includes('둘째 수정'),false);
});
test('queued work is invalidated on revoked consent and claimed work becomes uncertain on restart',t=>{
  const a=fixture(t);a.queue.enqueue(a.input);a.revoke();assert.equal(a.queue.pull(principal(a.input)),null);
  assert.equal(a.store.get('meta','decision-operation:'+a.input.operationId).status,'invalidated');
  const b=fixture(t);b.queue.enqueue(b.input);const claim=b.queue.pull(principal(b.input));
  assert.equal(b.queue.recover(),1);assert.equal(b.queue.pull(principal(b.input)),null);
  assert.equal(b.queue.enqueue(b.input).status,'uncertain');
  assert.equal(b.queue.uncertain(principal(b.input)).operationId,b.input.operationId);
  assert.equal(b.queue.finish(principal(b.input),b.input.operationId,claim.payloadHash,'applied').status,'applied');
});
test('false or async authorization never queues or claims an operation',t=>{
  const {store,queue,input}=fixture(t);
  for(const value of [false,Promise.resolve(false),new Promise(()=>{}),Promise.reject(Error('async failure'))]) {
    queue.authorize=()=>value;
    assert.throws(()=>queue.enqueue(input),e=>e.status===403);
    assert.equal(store.get('meta','decision-operation:'+input.operationId),null);
  }
  queue.authorize=()=>true;queue.enqueue(input);
  queue.authorize=()=>Promise.resolve(true);
  assert.equal(queue.pull(principal(input)),null);
  assert.equal(store.get('meta','decision-operation:'+input.operationId).status,'invalidated');
});
test('a fresh review can retry a known no-effect rejection; uncertain and applied cannot run twice',t=>{
  const {queue,input}=fixture(t);queue.enqueue(input);const first=queue.pull(principal(input));
  queue.finish(principal(input),input.operationId,first.payloadHash,'rejected');
  assert.equal(queue.enqueue(input).status,'rejected');
  const retry={...input,operationId:id(),reviewStamp:secret(),packetHash:hash('fresh')};
  assert.equal(queue.enqueue(retry).status,'queued');const second=queue.pull(principal(input));
  queue.finish(principal(input),retry.operationId,second.payloadHash,'applied');
  assert.equal(queue.enqueue({...retry,operationId:id(),reviewStamp:secret()}).operationId,retry.operationId);
  const other=fixture(t),work=other.input;other.queue.enqueue(work);const claimed=other.queue.pull(principal(work));
  other.queue.finish(principal(work),work.operationId,claimed.payloadHash,'uncertain');
  assert.equal(other.queue.enqueue({...work,operationId:id(),reviewStamp:secret()}).status,'uncertain');
});
test('a fresh stamp retries a never-pulled invalidation, but a claimed authorization failure is uncertain',t=>{
  const a=fixture(t);a.queue.enqueue(a.input);a.revoke();assert.equal(a.queue.pull(principal(a.input)),null);
  a.queue.authorize=()=>true;assert.equal(a.queue.enqueue(a.input).status,'invalidated');
  assert.equal(a.queue.enqueue({...a.input,operationId:id()}).status,'invalidated','the old stamp cannot start a new operation');
  const fresh={...a.input,operationId:id(),reviewStamp:secret(),packetHash:hash('new packet')};
  assert.equal(a.queue.enqueue(fresh).status,'queued');
  const b=fixture(t);b.queue.enqueue({...b.input,action:'reject',detail:'private note'});b.queue.pull(principal(b.input));b.revoke();
  assert.equal(b.queue.pull(principal(b.input)),null);const row=b.store.get('meta','decision-operation:'+b.input.operationId);
  assert.equal(row.status,'uncertain');assert.equal(row.detail,undefined);
  b.queue.authorize=()=>true;assert.equal(b.queue.enqueue({...b.input,operationId:id(),reviewStamp:secret(),action:'reject',detail:'private note'}).status,'uncertain');
});
test('ten active answers are shared across projects and grants of one source, without blocking retries or other sources',t=>{
  const {store,queue,input}=fixture(t),requests=[];
  for(let n=0;n<10;n++){
    const request={...input,operationId:id(),projectId:n%2?input.projectId:id(),grantId:n%2?input.grantId:id(),
      decisionVersion:hash(`v${n}`),runId:id()};requests.push(request);assert.equal(queue.enqueue(request).status,'queued');
  }
  const first=requests[0],claimed=queue.pull(principal(first));assert.equal(claimed.operationId,first.operationId);
  const extra={...input,operationId:id(),projectId:id(),grantId:id(),runId:id(),decisionVersion:hash('overflow')};
  assert.throws(()=>queue.enqueue(extra),e=>e.status===429);assert.equal(store.get('meta','decision-operation:'+extra.operationId),null);
  assert.equal(queue.enqueue(first).status,'claimed');
  assert.equal(queue.enqueue({...first,operationId:id(),reviewStamp:secret(),packetHash:hash('other packet')}).operationId,first.operationId);
  assert.equal(queue.enqueue({...extra,operationId:id(),sourceNodeId:id()}).status,'queued');
  queue.finish(principal(first),first.operationId,claimed.payloadHash,'rejected');
  assert.equal(queue.enqueue(extra).status,'queued');
});
