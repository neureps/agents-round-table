import { check, hash, text, uuid } from '../core/util.js';
import { operationDigest } from './operation-digest.js';
import { activeManualReport } from '../goals/manual-report.js';
import { REASON } from '../core/reason-codes.js';
import { m } from '../../public/i18n/index.js';

// Version the full material used by the decision, not just a single criterion.
// The raw result/evidence remain in the source store; only their digest is sent.
export function manualDecisionVersion(run,delivery) {
  check(run&&delivery&&delivery.id===run.lastDeliveryId&&delivery.runId===run.id&&delivery.version===run.version,
    m('srvdevices.relay.checkResult'),409);
  return operationDigest({runId:run.id,projectId:run.projectId,version:run.version,iteration:run.iteration,
    goal:run.goal,status:run.status,criteria:run.criteria,deliveryId:delivery.id,deliveryStatus:delivery.status,result:delivery.result,
    ...(activeManualReport(run) ? { report: activeManualReport(run) } : {})});
}
const key=(runId,criterionId,version)=>`decision-manual-receipt:${hash(JSON.stringify([runId,criterionId,version]))}`;
export function manualRequiresGate(store,projectId,now=Date.now()) {
  return Boolean(projectId&&store.all('meta').some(row=>row.kind==='decision-grant'&&row.projectId===projectId
    &&row.revokedAt===null&&row.expiresAt>now&&row.scopes?.includes('result:review')&&row.scopes.includes('result:confirm')));
}
export function manualReceipt(store,{runId,criterionId,expectedDecisionVersion,expectedDeliveryId,passed,detail}) {
  if(!uuid(runId)||typeof criterionId!=='string'||!/^[a-f0-9]{64}$/.test(expectedDecisionVersion||'')||typeof passed!=='boolean')return null;
  const prior=store.get('meta',key(runId,criterionId,expectedDecisionVersion));if(!prior)return null;
  const note=passed&&!(typeof detail==='string'&&detail.trim())?REASON.manualApproved:text(detail,m('srvdevices.label.evidence'),4000);
  check(prior.deliveryId===expectedDeliveryId&&prior.passed===passed&&prior.noteHash===hash(note),
    m('srvdevices.relay.judgmentChanged'),409);
  return prior;
}

// Only relay-enabled projects should opt into this gate; existing local APIs
// are unchanged until their caller explicitly routes them through it.
export function guardedManual(engine,{runId,criterionId,passed,detail,expectedDeliveryId,expectedDecisionVersion,expectedReportHash,expectedArtifactHash,artifactToken,by=null}) {
  check(uuid(runId)&&typeof criterionId==='string'&&criterionId.length>0&&typeof passed==='boolean'
    &&typeof expectedDeliveryId==='string'&&expectedDeliveryId.length>0&&/^[a-f0-9]{64}$/.test(expectedDecisionVersion),
    m('srvdevices.relay.needVersion'),409);
  const note=passed&&!(typeof detail==='string'&&detail.trim())?REASON.manualApproved:text(detail,m('srvdevices.label.evidence'),4000);
  const noteHash=hash(note),receiptId=key(runId,criterionId,expectedDecisionVersion);
  return engine.store.transaction(()=>{
    const prior=engine.store.get('meta',receiptId);
    if(prior){
      check(prior.deliveryId===expectedDeliveryId&&prior.passed===passed&&prior.noteHash===noteHash,
        m('srvdevices.relay.judgmentChanged'),409);
      return engine.run(runId);
    }
    const run=engine.run(runId),delivery=engine.store.get('deliveries',expectedDeliveryId);
    check(run.lastDeliveryId===expectedDeliveryId&&manualDecisionVersion(run,delivery)===expectedDecisionVersion,
      m('srvdevices.relay.judgmentChanged'),409);
    const result=engine.manual(runId,criterionId,passed,detail,expectedDeliveryId,expectedReportHash,expectedArtifactHash,artifactToken,{by});
    engine.store.put('meta',{id:receiptId,kind:'decision-manual-receipt',runId,criterionId,deliveryId:expectedDeliveryId,
      decisionVersion:expectedDecisionVersion,passed,noteHash});
    return result;
  });
}
