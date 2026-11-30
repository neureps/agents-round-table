import { check, hash, uuid } from '../core/util.js';
import { isAllowedNow } from './sync-authorization.js';
import { operationDigest } from './operation-digest.js';
import { m } from '../../public/i18n/index.js';

const prefix='decision-operation:';
const receipt = row => ({ operationId:row.operationId,status:row.status });

// Hub-owned durable queue. The caller must authenticate the local user or pinned source before entering here.
export class DecisionQueue {
  constructor(store,{now=Date.now,authorize}) {this.store=store;this.now=now;this.authorize=authorize;}
  enqueue({operationId,sourceNodeId,hubNodeId,projectId,grantId,grantRevision,joinRequestId,decisionId,decisionDigest,decisionVersion,runId,criterionId,packetHash,reviewStamp,action,seen,detail='',publicAudience=false}) {
    check([operationId,sourceNodeId,hubNodeId,projectId,grantId,joinRequestId,runId].every(uuid),m('srvdevices.relay.checkIds'));
    check(Number.isSafeInteger(grantRevision)&&grantRevision>0&&typeof decisionId==='string'&&decisionId.length>0&&decisionId.length<=500
      && /^[a-f0-9]{64}$/.test(decisionDigest)&&['approve','reject'].includes(action)&&typeof seen==='string'&&seen.length>0&&seen.length<=200
      &&typeof criterionId==='string'&&criterionId.length>0&&criterionId.length<=200&&/^[a-f0-9]{64}$/.test(packetHash)&&/^[a-f0-9]{64}$/.test(decisionVersion)
      &&typeof reviewStamp==='string'&&/^[A-Za-z0-9_-]{43}$/.test(reviewStamp)
      &&typeof detail==='string'&&detail.length<=4000&&(action==='approve'||Boolean(detail.trim()))
      && typeof publicAudience==='boolean',
      m('srvdevices.relay.checkContent'));
    const note=detail.trim();
    const payload={sourceNodeId,hubNodeId,projectId,grantId,grantRevision,joinRequestId,decisionId,decisionDigest,decisionVersion,runId,criterionId,packetHash,reviewStamp,action,seen,detailHash:hash(note),publicAudience};
    const payloadHash=operationDigest(payload),key=prefix+operationId;
    const result=this.store.transaction(()=>{
      check(isAllowedNow(this.authorize(payload)),m('srvdevices.relay.denied'),403);
      const previous=this.store.get('meta',key);
      if(previous){check(previous.payloadHash===payloadHash,m('srvdevices.relay.otherAnswer'),409);return receipt(previous);}
      const prior=this.store.all('meta').find(row=>row.kind==='decision-operation'&&row.payload.sourceNodeId===sourceNodeId
        &&row.payload.projectId===projectId&&row.payload.grantId===grantId&&row.payload.grantRevision===grantRevision
        &&row.payload.joinRequestId===joinRequestId&&row.payload.runId===runId&&row.payload.criterionId===criterionId
        &&row.payload.decisionVersion===decisionVersion
        &&(!['rejected','invalidated'].includes(row.status)||row.payload.reviewStamp===reviewStamp));
      if(prior){check(prior.payload.action===action&&prior.payload.detailHash===payload.detailHash&&prior.payload.seen===seen,
        m('srvdevices.relay.alreadyAnswered'),409);return receipt(prior);}
      const active=this.store.all('meta').filter(row=>row.kind==='decision-operation'&&row.payload.sourceNodeId===sourceNodeId
        &&['queued','claimed'].includes(row.status)).length;
      check(active<10,m('srvdevices.relay.queueLimit'),429);
      const row={id:key,kind:'decision-operation',operationId,payloadHash,payload,detail:note,status:'queued',createdAt:this.now()};
      this.store.put('meta',row);return receipt(row);
    });
    return result;
  }
  pull(principal) {
    check(principal&&[principal.sourceNodeId,principal.projectId,principal.grantId].every(uuid)
      &&Number.isSafeInteger(principal.grantRevision)&&principal.grantRevision>0,m('srvdevices.relay.checkCredential'),403);
    return this.store.transaction(()=>{
      for(const row of this.store.all('meta').filter(item=>item.kind==='decision-operation'&&['queued','claimed'].includes(item.status)
        &&item.payload.sourceNodeId===principal.sourceNodeId&&item.payload.projectId===principal.projectId
        &&item.payload.grantId===principal.grantId&&item.payload.grantRevision===principal.grantRevision)) {
        try {check(isAllowedNow(this.authorize(row.payload)),m('srvdevices.relay.denied'),403);} catch {
          row.status=row.status==='queued'?'invalidated':'uncertain';row.finishedAt=this.now();delete row.detail;this.store.put('meta',row);continue;
        }
        const detail=row.detail;
        if(typeof detail!=='string'||hash(detail)!==row.payload.detailHash){row.status='uncertain';row.finishedAt=this.now();delete row.detail;this.store.put('meta',row);continue;}
        if(row.status==='queued'){row.status='claimed';row.claimedAt=this.now();this.store.put('meta',row);}
        return {operationId:row.operationId,payloadHash:row.payloadHash,payload:row.payload,detail};
      }
      return null;
    });
  }
  finish(principal,operationId,payloadHash,status) {
    check(principal&&[principal.sourceNodeId,principal.projectId,principal.grantId].every(uuid)
      &&Number.isSafeInteger(principal.grantRevision)&&principal.grantRevision>0,m('srvdevices.relay.checkCredential'),403);
    check(['applied','rejected','uncertain'].includes(status),m('srvdevices.relay.checkProcessState'));
    return this.store.transaction(()=>{
      const row=this.store.get('meta',prefix+operationId);
      check(row&&row.payload.sourceNodeId===principal.sourceNodeId&&row.payload.projectId===principal.projectId
        &&row.payload.grantId===principal.grantId&&row.payload.grantRevision===principal.grantRevision
        &&row.payloadHash===payloadHash,m('srvdevices.relay.requestNotFound'),404);
      if(row.status===status)return receipt(row);
      check(row.status==='claimed'||(row.status==='uncertain'&&['applied','rejected'].includes(status)),
        m('srvdevices.relay.handled'),409);
      row.status=status;row.finishedAt=this.now();delete row.detail;this.store.put('meta',row);return receipt(row);
    });
  }
  uncertain(principal,eligible=()=>true) {
    return this.store.all('meta').filter(row=>row.kind==='decision-operation'&&row.status==='uncertain'
      &&row.payload.sourceNodeId===principal.sourceNodeId&&row.payload.projectId===principal.projectId
      &&row.payload.grantId===principal.grantId&&row.payload.grantRevision===principal.grantRevision)
      .find(row=>isAllowedNow(this.authorize(row.payload))&&eligible(row)) || null;
  }
  invalidateGrant(principal) {
    return this.store.transaction(()=>{
      let count=0;
      for(const row of this.store.all('meta'))if(row.kind==='decision-operation'&&['queued','claimed'].includes(row.status)
        &&row.payload.sourceNodeId===principal.sourceNodeId&&row.payload.projectId===principal.projectId
        &&row.payload.grantId===principal.grantId&&row.payload.grantRevision===principal.grantRevision){
        row.status=row.status==='queued'?'invalidated':'uncertain';row.finishedAt=this.now();delete row.detail;this.store.put('meta',row);count++;
      }
      return count;
    });
  }
  recover() {
    return this.store.transaction(()=>{
      let count=0;for(const row of this.store.all('meta'))if(row.kind==='decision-operation'&&row.status==='claimed'){
        row.status='uncertain';row.finishedAt=this.now();delete row.detail;this.store.put('meta',row);count++;
      }return count;
    });
  }
}
