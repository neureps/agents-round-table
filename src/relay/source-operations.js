import { check, hash, uuid } from '../core/util.js';
import { isAllowedNow } from './sync-authorization.js';
import { operationDigest } from './operation-digest.js';
import { guardedManual } from './manual-gate.js';
import { reviewSourceDigest } from './review-packet.js';
import { m } from '../../public/i18n/index.js';

const key=id=>`decision-source-operation:${id}`;
const receipt=row=>({operationId:row.operationId,status:row.status});

// A durable claim is written before execution. The in-memory lease exists only
// in the process that made the claim; a restart never reconstructs it.
export class SourceOperations {
  constructor(store,{now=Date.now}={}) {this.store=store;this.now=now;this.leases=new Set();}
  claim(operationId,payloadHash) {
    check(uuid(operationId)&&/^[a-f0-9]{64}$/.test(payloadHash),m('srvdevices.relay.checkRequest'));
    const result=this.store.transaction(()=>{
      const prior=this.store.get('meta',key(operationId));
      if(prior){check(prior.payloadHash===payloadHash,m('srvdevices.relay.idContentMismatch'),409);return {row:prior,fresh:false};}
      const row={id:key(operationId),kind:'decision-source-operation',operationId,payloadHash,status:'claimed',claimedAt:this.now()};
      this.store.put('meta',row);return {row,fresh:true};
    });
    if(result.fresh)this.leases.add(operationId);
    return {...receipt(result.row),fresh:result.fresh};
  }
  // engine.manual is the existing synchronous, database-only owner-side gate.
  // This method is not a general callback runner or a model/tool dispatcher.
  execute(operationId,payloadHash,{coordinator,snapshot,reviewCache,engine,payload,detail}) {
    check(payload&&operationDigest(payload)===payloadHash&&typeof detail==='string'&&hash(detail)===payload.detailHash
      &&uuid(payload.runId)&&typeof payload.criterionId==='string'&&['approve','reject'].includes(payload.action)
      &&typeof payload.seen==='string',m('srvdevices.relay.contentDiffers'),409);
    check(this.leases.delete(operationId),m('srvdevices.relay.needOutcomeCheck'),409);
    let knownNoEffect=false;
    try {
      return this.store.transaction(()=>{
        const row=this.store.get('meta',key(operationId));
        check(row&&row.payloadHash===payloadHash&&row.status==='claimed',m('srvdevices.relay.checkRequestState'),409);
        const b=snapshot?.binding,keys=['sourceNodeId','hubNodeId','projectId','grantId','grantRevision','joinRequestId','publicAudience'];
        if(!b||!keys.every(k=>b[k]===payload[k])||!isAllowedNow(coordinator.currentDecision(snapshot,payload))){
          reviewCache.close(payload.reviewStamp);
          row.status='rejected';row.finishedAt=this.now();this.store.put('meta',row);return receipt(row);
        }
        const run=this.store.get('runs',payload.runId),delivery=this.store.get('deliveries',payload.seen);
        if(!run||!delivery||!reviewCache.consume(payload,reviewSourceDigest(b,run,delivery))){
          row.status='rejected';row.finishedAt=this.now();this.store.put('meta',row);return receipt(row);
        }
        let result;
        try {result=guardedManual(engine,{runId:payload.runId,criterionId:payload.criterionId,passed:payload.action==='approve',detail,
          expectedDeliveryId:payload.seen,expectedDecisionVersion:payload.decisionVersion});}
        catch(error){if(error.status===409)knownNoEffect=true;throw error;}
        if(result&&typeof result.then==='function') {
          Promise.resolve(result).catch(()=>{});
          throw new Error('응답 처리는 동기 트랜잭션이어야 합니다.');
        }
        row.status='applied';row.finishedAt=this.now();this.store.put('meta',row);return receipt(row);
      });
    } catch(error) {
      this.store.transaction(()=>{
        const row=this.store.get('meta',key(operationId));
        if(row&&row.payloadHash===payloadHash&&row.status==='claimed'){
          row.status=knownNoEffect?'rejected':'uncertain';row.finishedAt=this.now();this.store.put('meta',row);
        }
      });
      throw error;
    }
  }
  recover() {
    return this.store.transaction(()=>{
      let count=0;
      for(const row of this.store.all('meta'))if(row.kind==='decision-source-operation'&&row.status==='claimed'&&!this.leases.has(row.operationId)){
        row.status='uncertain';row.finishedAt=this.now();this.store.put('meta',row);count++;
      }
      return count;
    });
  }
  status(operationId,payloadHash) {
    const row=this.store.get('meta',key(operationId));
    check(row&&row.payloadHash===payloadHash,m('srvdevices.relay.replyNotFound'),404);
    return receipt(row);
  }
}
