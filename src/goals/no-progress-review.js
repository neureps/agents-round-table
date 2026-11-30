import {runTimeReached,messagesReached} from './quiet-v2.js';
// Bounded recovery for a collaboration goal whose work results are collected but make no verified progress.
import { check, hash, report } from '../core/util.js';
import { reserving } from './states.js';
import {artifactBytes} from './artifact-bytes.js';
import { transition } from './run-state.js';
import { isManagedCli, isSupportedProvider } from '../agents/providers/index.js';
import { isNoProgressStop } from '../core/reason-codes.js';
import { m, setMsg } from '../../public/i18n/index.js';
// 복구에 묶는 「같은 담당」: 세션 id와 설정. 등록 세대(instance)는 넣지 않는다. 관리형 CLI 세션은 쉬는 동안 끊겼다가 전달할 때 다시 연결되며
// 그때마다 세대가 바뀌므로, 넣으면 재연결을 담당 교체로 본다(2026-11-29 운영: 쉬던 총괄에게 결정 안내를 보내지 못했다). 다른 세션·공급자·모델·작업 폴더·권한은 지금처럼 다른 담당이다.
const agentFields = s => [s.id,s.provider,s.cwd,s.mode,s.transport,s.interface,s.connection,s.authMode,s.model,s.effort,s.appHostId,s.hostId,s.nodeId];
export function sessionFingerprint(s) {
  return hash(JSON.stringify(['v2',...agentFields(s)]));
}
// 세대를 넣어 적어 둔 예전 기록: 세대가 그대로일 때만 맞는다.
const legacyFingerprint = s => { const [key,...rest] = agentFields(s);return hash(JSON.stringify([key,s.instance,...rest])); };
const sameAgent = (s, saved) => sessionFingerprint(s) === saved || legacyFingerprint(s) === saved;

export function recoveryCriteriaHash(run) {
  return hash(JSON.stringify((run.criteria || []).map(({status,evidence,...definition}) => definition)));
}
export function scopeHash(run) {return hash(JSON.stringify([run.projectId,run.goal,run.description,run.cwd,run.limits,run.reviewPolicy,run.delegateDecisions,run.askApprovals]));}
function proofHash(run,workId) {
  return hash(JSON.stringify((run.criteria || []).map(c => ({id:c.id,evidence:(c.evidence || []).filter(e=>e.deliveryId===workId)}))));
}
export function recoveryCandidate(run, delivery, sessions, {afterProgress=false,reviewFailure=false}={}) {
  const worker=run.requiresReservation && run.workerId ? run.workerId : run.sessionId, lead=run.coordinatorId || run.sessionId, reviewer=run.reviewerId;
  return Boolean(worker && lead && reviewer && new Set([worker,lead,reviewer]).size===3 && run.decisionFlow
    && !run.blockedOutcome && (reviewFailure || (afterProgress ? run.noProgress===0 : run.noProgress >= run.limits.noProgress)) && !run.noProgressReview
    && delivery?.id===run.lastDeliveryId && delivery.runId===run.id && delivery.version===run.version
    && delivery.sessionId===worker && delivery.kind==='work' && delivery.status==='succeeded'
    && typeof delivery.result==='string' && delivery.result.trim() && !reserving(run)
    && [worker,lead,reviewer].every(id=>{const s=sessions.get(id);return isManagedCli(s) && s.instance && s.cwd===run.cwd && isSupportedProvider(s.provider);}));
}
export const noProgressReview = {
  noProgressBinding(run, {allowNewWork=false}={}) {
    const rec=run.noProgressReview;if(!rec || rec.version!==run.version || rec.criteriaHash!==recoveryCriteriaHash(run) || rec.scopeHash!==scopeHash(run))return false;
    if(this.workSession(run)!==rec.workerId || this.decisionSession(run)!==rec.leadId || run.reviewerId!==rec.reviewerId)return false;
    const source=this.store.get('deliveries',rec.workId);
    if(!source || source.status!=='succeeded' || source.runId!==run.id || source.version!==run.version || hash(source.result || '')!==rec.workHash || proofHash(run,rec.workId)!==rec.proofHash)return false;
    if(!allowNewWork && run.lastDeliveryId!==rec.workId)return false;
    if(['decision','followup','final_review'].includes(rec.stage)) {
      const review=this.store.get('deliveries',rec.reviewId);
      if(!review || !['succeeded','not_sent','refused','failed','declined'].includes(review.status) || review.status!==rec.reviewStatus || !review.evaluated || review.inReplyTo!==rec.workId || hash(review.result || '')!==rec.reviewHash || hash(review.reason || '')!==rec.reviewReasonHash)return false;
    }
    if(['decision','followup'].includes(rec.stage) && hash(run.reviewFeedback || '')!==rec.feedbackHash)return false;
    if(['followup','final_review'].includes(rec.stage)) {
      const decision=this.store.get('deliveries',rec.decisionId);
      if(!decision || decision.status!=='succeeded' || !decision.evaluated || hash(decision.result || '')!==rec.decisionHash)return false;
    }
    if(rec.stage==='final_review') {
      const followup=this.store.get('deliveries',rec.followupId);
      if(!followup || followup.status!=='succeeded' || followup.evaluated!==true || followup.runId!==run.id || followup.version!==run.version
        || run.lastDeliveryId!==followup.id || hash(followup.result || '')!==rec.followupHash || proofHash(run,followup.id)!==rec.followupProofHash)return false;
    }
    return Object.entries(rec.sessions).every(([id,fingerprint])=>{const s=this.store.get('sessions',id);return s && sameAgent(s,fingerprint);});
  },
  noProgressBindFollowup(run,delivery) {
    const rec=run.noProgressReview;rec.followupHash=hash(delivery.result || '');rec.followupProofHash=proofHash(run,delivery.id);
  },
  beginNoProgressReview(run, work, {explicit=false,afterProgress=false,reviewFailure=false,expectedReviewId=null}={}) {
    const sessions=new Map(this.store.all('sessions').map(s=>[s.id,s]));
    check(recoveryCandidate(run,work,sessions,{afterProgress,reviewFailure}) && (!explicit || (run.status==='blocked' && work.evaluated===true
      && isNoProgressStop(run.reason))), m('srvcards.recovery.noEvidence'),409);
    const capacity=afterProgress ? (messagesReached(this,run) || runTimeReached(this,run)) : this.capacity(run);
    check(!this.draining && !this.holdingNew && !run.projectPause && !capacity, m('srvcards.recovery.pauseOrLimit'),409);
    check(!this.store.where('deliveries','runId',run.id).some(d=>['queued','claimed','running','uncertain','waiting_for_binding'].includes(d.status)), m('srvcards.recovery.pending'),409);
    const lead=this.decisionSession(run),worker=this.workSession(run),reviewer=run.reviewerId;
    const binding={version:run.version,iteration:run.iteration,leadId:lead,workerId:worker,reviewerId:reviewer,workId:work.id,workHash:hash(work.result),proofHash:proofHash(run,work.id),criteriaHash:recoveryCriteriaHash(run),scopeHash:scopeHash(run),sessions:Object.fromEntries([lead,worker,reviewer].map(id=>[id,sessionFingerprint(sessions.get(id))])),stage:'review',explicit,...(reviewFailure?{reviewFailure:true}:{})};
    run.noProgressReview=binding;
    const prior=run.reviewedIteration === run.iteration ? this.store.where('deliveries','runId',run.id).find(d=>(!expectedReviewId || d.id===expectedReviewId) && d.kind==='review'
      && d.version===run.version && d.sessionId===reviewer && d.inReplyTo===work.id
      && d.status==='succeeded' && d.evaluated===true && typeof d.result==='string' && d.result.trim()
      && String(report(d.result,{allowEvidenceFences:true}).feedback || d.result).slice(0,12000) === run.reviewFeedback) : null;
    check(!expectedReviewId || prior?.id===expectedReviewId,m('srvcards.recovery.reviewChanged'),409);
    if(prior) {binding.reviewId=prior.id;this.noProgressAfterReview(run,prior);}
    else {const delivery=this.enqueue(run,reviewer,'review');binding.reviewId=delivery.id;
      run.reviewPending=true;transition(run, 'waiting_review');setMsg(run,'reason',m('srvcards.recovery.checking'));}
    this.store.put('runs',run);this.store.event('run.no_progress_review_started',{runId:run.id,deliveryId:binding.reviewId,version:run.version},this.now());
    return run;
  },
  startNoProgressReview(runId) {
    return this.store.transaction(()=>{const run=this.run(runId);if(run.noProgressReview?.explicit && run.noProgressReview.version===run.version)return run;
      return this.beginNoProgressReview(run,this.store.get('deliveries',run.lastDeliveryId),{explicit:true});});
  },
  noProgressAfterReview(run,delivery) {
    const rec=run.noProgressReview;
    if(!rec || rec.stage!=='review' || rec.reviewId!==delivery.id || !this.noProgressBinding(run))return false;
    rec.reviewStatus=delivery.status;rec.reviewVerdict=run.criteria.some(c=>c.type==='reviewer' && c.status==='failed')?'failed':run.criteria.some(c=>c.type==='reviewer' && c.status==='passed')?'passed':'unclassified';rec.reviewHash=hash(delivery.result || '');rec.reviewReasonHash=hash(delivery.reason || '');rec.feedbackHash=hash(run.reviewFeedback || '');rec.stage='decision';run.reviewPending=false;
    if(this.draining || this.holdingNew || run.projectPause || this.capacity(run)) {rec.stage='stopped';transition(run, 'blocked');setMsg(run,'reason',m('srvcards.recovery.blockedByLimit'));return true;}
    transition(run, 'awaiting_user');this.requestDecision(run);rec.decisionId=run.decisionNotice?.deliveryId || null;
    if(!rec.decisionId){rec.stage='stopped';transition(run, 'blocked');setMsg(run,'reason',m('srvcards.recovery.noAsk'));}
    return true;
  }
};
