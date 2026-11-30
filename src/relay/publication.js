import { hash, check, uuid } from '../core/util.js';
import { isAllowedNow } from './sync-authorization.js';
import { manualDecisionVersion } from './manual-gate.js';
import { m } from '../../public/i18n/index.js';
const MAX_ITEMS=30, MAX_PREVIOUS=200;

// Caller must first validate source-owned consent and current project sharing.
// A truncated window never turns a still-live item into an explicit withdrawal.
export function decisionPublication({sourceNodeId,projectId,items,runs,deliveries=[],eligible=()=>false,previousIds=[],now=Date.now()}) {
  check(uuid(sourceNodeId)&&uuid(projectId)&&Array.isArray(items)&&Array.isArray(runs),m('srvdevices.relay.checkTarget'));
  check(Array.isArray(previousIds)&&previousIds.length<=MAX_PREVIOUS&&previousIds.every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)),
    m('srvdevices.relay.checkPrevious'));
  const byRun=new Map(runs.map(run=>[run.id,run]));
  const byDelivery=new Map(deliveries.map(delivery=>[delivery.id,delivery]));
  const matching=items.filter(item=>{
    const run=item.runId?byRun.get(item.runId):null;
    return item.here===true && typeof item.id==='string' && item.id.length<=500
      && (item.runId ? Boolean(run && run.projectId===projectId) : item.projectId===projectId);
  });
  const live=new Set(matching.map(item=>hash(item.id)));
  const selected=matching.slice(0,MAX_ITEMS).map(item=>{
    const run=item.runId?byRun.get(item.runId):null;
    const version=Number.isSafeInteger(run?.version)?run.version:null;
    const delivery=run?.lastDeliveryId?byDelivery.get(run.lastDeliveryId):null;
    let decisionVersion=null;try{if(run&&delivery)decisionVersion=manualDecisionVersion(run,delivery);}catch{}
    const decisionDigest=hash(JSON.stringify([sourceNodeId,projectId,item.id,item.kind,version,item.criterionId ?? null,
      run?.lastDeliveryId ?? null,decisionVersion,item.goalDigest ?? null,item.planDigest ?? null]));
    const canReview=item.kind==='confirm'&&uuid(run?.id)&&typeof item.criterionId==='string'
      &&/^[A-Za-z0-9_-]{1,40}$/.test(item.criterionId)&&decisionVersion&&isAllowedNow(eligible(item,run,delivery));
    return {id:hash(item.id),kind:item.kind==='confirm'?'confirm':'unsupported',version,decisionDigest,
      ...(canReview?{runId:run.id,criterionId:item.criterionId,decisionVersion}:{}),
      response:canReview?'review':'source-only',summary:canReview?'결과와 근거를 확인하세요.':'원격 확인을 지원하지 않는 자료입니다. 소유 기기에서 확인하세요.'};
  });
  return {sourceNodeId,projectId,at:now,completeness:matching.length>MAX_ITEMS?'partial':'full',items:selected,
    withdrawn:previousIds.filter(value=>!live.has(value))};
}
