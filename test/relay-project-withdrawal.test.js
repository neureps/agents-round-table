import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { id,hash,secret } from '../src/core/util.js';
import { storedProjectId } from '../src/devices/observation.js';
import { operationDigest } from '../src/relay/operation-digest.js';
import { RelayHub } from '../src/relay/coordinator.js';

test('fresh project omission hides only that project, cancels its reviews and never revives its pending answer',t=>{
  const store=new Store();t.after(()=>store.close());
  const sourceNodeId=id(),hubNodeId=id(),joinRequestId=id(),a=id(),b=id();let projects=[a,b],stale=false,failed=false;
  const host={state:()=>({devices:[{nodeId:sourceNodeId,peerId:sourceNodeId,joinRequestId}]})};
  const observer={node:{nodeId:hubNodeId},status:()=>({peers:[{id:sourceNodeId,name:'peer',receivedAt:1000,stale,
    lastError:failed?'offline':null,snapshot:{projects:projects.map(projectId=>({id:storedProjectId(projectId)}))}}]})};
  const hub=new RelayHub({store,host,observer,resourceHost:{runtime:{},selected:()=>true},now:()=>1000});
  function setup(projectId){
    const grantId=id(),token=secret(),decisionId=hash(id()),decisionVersion=hash(id()),runId=id(),criterionId='manual';
    hub.credentials.register({sourceNodeId,projectId,grantId,grantRevision:1,joinRequestId,expiresAt:5000,tokenHash:hash(token)});
    const principal=hub.authenticate(token),item={id:decisionId,kind:'confirm',version:1,decisionDigest:hash(id()),response:'review',
      summary:'결과와 근거를 확인하세요.',runId,criterionId,decisionVersion};
    const publish=seq=>{const content={sourceNodeId,projectId,at:1000,completeness:'full',items:[item],withdrawn:[],seq};
      return hub.handle(principal,{action:'publish',publication:{...content,digest:operationDigest(content)}});};
    publish(1);
    const review=hub.requestReview({sourceNodeId,projectId,grantId,grantRevision:1,decisionId});
    const row=hub.reviews.get(review.requestId);row.state='ready';row.packet={stamp:secret(),result:`private-${projectId}`};
    const input={operationId:id(),sourceNodeId,hubNodeId,projectId,grantId,grantRevision:1,joinRequestId,decisionId,
      decisionDigest:item.decisionDigest,decisionVersion,runId,criterionId,packetHash:hash(id()),reviewStamp:secret(),
      action:'reject',seen:'delivery',detail:'test correction'};
    hub.queue.enqueue(input);
    return {principal,review,input,publish};
  }
  const aa=setup(a),bb=setup(b);
  const pendingA={...aa.input,operationId:id(),decisionVersion:hash('second version'),detail:'other correction'};
  hub.queue.enqueue(pendingA);assert.equal(hub.queue.pull(aa.principal).operationId,aa.input.operationId);
  assert.equal(hub.reviewState(aa.review.requestId).packet.result,`private-${a}`);
  assert.equal(hub.reviewState(bb.review.requestId).packet.result,`private-${b}`);
  projects=[b];stale=true;assert.equal(hub.list().length,2,'stale observation retains the last known rows');
  assert.equal(store.get('meta',`decision-operation:${aa.input.operationId}`).status,'claimed');
  assert.equal(store.get('meta',`decision-operation:${pendingA.operationId}`).status,'queued');
  stale=false;failed=true;assert.equal(hub.list().length,2,'a failed refresh is not a fresh revocation');
  failed=false;assert.deepEqual(hub.list().map(p=>p.projectId),[b]);
  assert.throws(()=>hub.reviewState(aa.review.requestId),e=>e.status===404);
  assert.throws(()=>hub.answerReview({requestId:aa.review.requestId,packetHash:hash('x'),action:'approve',confirmed:true}),e=>e.status===409);
  assert.equal(store.get('meta',`decision-operation:${aa.input.operationId}`).status,'uncertain');
  assert.equal(store.get('meta',`decision-operation:${pendingA.operationId}`).status,'invalidated');
  assert.equal(store.get('meta',`decision-operation:${aa.input.operationId}`).detail,undefined);
  assert.equal(store.get('meta',`decision-operation:${pendingA.operationId}`).detail,undefined);
  assert.equal(hub.reviewState(bb.review.requestId).packet.result,`private-${b}`);
  assert.equal(hub.queue.pull(bb.principal).operationId,bb.input.operationId);
  projects=[a,b];aa.publish(2);assert.equal(hub.list().length,2);
  assert.equal(hub.queue.pull(aa.principal),null,'an old response never revives after sharing resumes');
  assert.throws(()=>hub.reviewState(aa.review.requestId),e=>e.status===404);
});
