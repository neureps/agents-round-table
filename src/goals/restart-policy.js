import { transition } from './run-state.js';
import { ONE_SHOT_KINDS } from './one-shot.js';
import { stoppedByRestart } from '../core/reason-codes.js';
import { m, setMsg } from '../../public/i18n/index.js';
// Pure goal restart policies; time and ID generation are injected by the Store facade.
const QUICK_META_TTL_MS = 7 * 24 * 3600 * 1000;
export const expiredQuickGoalIds = (meta, now) => meta
  .filter(row => row.id.startsWith('quick-goal:') && (row.createdAt || 0) < now - QUICK_META_TTL_MS).map(row => row.id);
export function recoveredDelivery(original) {
  const delivery = structuredClone(original);
  if (['claimed', 'running'].includes(delivery.status)) {
    delivery.status = ONE_SHOT_KINDS.includes(delivery.kind) ? 'abandoned' : 'uncertain';
    setMsg(delivery, 'reason', m('srverrors.restart.interrupted'));
  } else if (delivery.noProgressRecovery && ['queued','waiting_for_binding'].includes(delivery.status)) {
    delivery.status = 'held'; setMsg(delivery, 'reason', m('srverrors.restart.recoveryHeld'));
  } else if (delivery.kind === 'user_chat' && delivery.status === 'waiting_for_binding') {
    delivery.status = 'held'; setMsg(delivery, 'reason', m('srverrors.restart.chatHeld'));
  } else if (delivery.status === 'queued') delivery.status = delivery.kind === 'user_chat' ? 'held' : 'waiting_for_binding';
  else return null;
  return delivery;
}
// 서버가 다시 시작한 뒤 앱 연결을 스스로 확인해 이어 갈 수 있는 세션은 기존 관리 앱 에이전트뿐이다(adapters.inspectExisting과 같은 조건). 그 밖(CLI)은 사람이 「지금 재개」를 눌러야 한다.
export const autoRecoverable = session => Boolean(session && session.interface === 'app' && session.transport === 'managed' && session.nativeId);
export const MANUAL_RESTART_MSG = m('srverrors.restart.manual');
export const MANUAL_RESTART_REASON = String(MANUAL_RESTART_MSG);
// Preserve each persisted transition so journal change records keep their existing semantics.
export function recoveredRunChanges(original, { deliveries, now, id }) {
  const run = structuredClone(original), changes = [], save = () => changes.push(structuredClone(run));
  // 재시작 뒤에는 진행 중이던 연결 테스트도 없다: "연결 테스트 중" 표시와 대기 횟수를 지운다(실패 표시는 그대로 둔다).
  if (run.connectionCheck === 'running' || run.connectionWaits || run.connectionWaitReason) {
    if (run.connectionCheck === 'running') run.connectionCheck = null;
    run.connectionWaits = 0;
    run.connectionWaitReason = null;
    save();
  }
  const unfinishedDecision = run.status === 'awaiting_user'
    && deliveries.some(d => d.runId === run.id && ['uncertain', 'waiting_for_binding'].includes(d.status));
  const collectingReply = run.status === 'blocked'
    && deliveries.some(d => d.runId === run.id && d.version === run.version && d.status === 'uncertain' && d.reason === run.reason);
  const working = ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring'].includes(run.status);
  if (working || unfinishedDecision || collectingReply) {
    run.restartRecovery ||= { id: id(), status: run.status, at: now };
  }
  if (run.restartRecovery && !['completed', 'cancelled', 'limit_reached'].includes(run.status)) {
    // 정지·복구 대기 시간은 목표 시간 상한에서 뺀다. 작업 중이던 목표는 지금부터, 정지 때 표식이 남은 목표(막힘·사용자 결정 대기·복구 대기)는 표식 시각부터다.
    if (run.startedAt !== null) run.pausedAt ??= working ? now : run.restartRecovery.at;
    transition(run, 'paused');
    setMsg(run, 'reason', m('srverrors.restart.autoCheck'));
    save();
  }
  if (['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring'].includes(run.status)) {
    if (run.startedAt !== null) run.pausedAt ??= now;
    transition(run, 'paused');
    setMsg(run, 'reason', m('srverrors.restart.checkResume'));
    save();
  }
  // Older servers paused even a finished run waiting only for human sign-off.
  // Restore that quiet state, without waking a model or overriding a user pause.
  if (run.status === 'paused'
    && stoppedByRestart(run.reason)
    && run.lastDeliveryId
    && !run.reviewPending
    && run.criteria.some(c => c.type === 'manual' && c.status === 'pending')
    && run.criteria.every(c => c.status === 'passed' || (c.type === 'manual' && c.status === 'pending'))
    && !deliveries.some(d => d.runId === run.id && ['claimed',
      'running', 'queued', 'uncertain', 'waiting_for_binding'].includes(d.status))) {
    transition(run, 'awaiting_user');
    run.restartRecovery = null;      // 복구 대기가 아니라 사용자 확인 대기다: 낡은 표식이 다음 재시작에서 정지 구간으로 읽히지 않게 한다
    setMsg(run, 'reason', m('srverrors.restart.waitCheck'));
    save();
  }
  // 이전 버전에서 멈춘 목표(사용자 일시정지 등)는 업그레이드한 시점부터 제외한다.
  if (run.status === 'paused' && run.startedAt !== null && !run.pausedAt) {
    run.pausedAt = now;
    save();
  }
  const rec=run.noProgressReview;
  if(rec && ['review','decision','followup','final_review'].includes(rec.stage)) {
    const key=rec.stage==='review'?rec.reviewId:rec.stage==='decision'?rec.decisionId:rec.stage==='followup'?rec.followupId:rec.finalReviewId;
    const delivery=deliveries.find(d=>d.id===key && d.noProgressRecovery);
    if(delivery && ['held','uncertain'].includes(delivery.status)) {
      run.restartRecovery=null;transition(run, delivery.status==='held'?'paused':'blocked');
      if(delivery.status==='held' && run.startedAt !== null) run.pausedAt ??= now;
      setMsg(run, 'reason', delivery.status==='held' ? m('srverrors.restart.recoveryDeliveryHeld')
        : m('srverrors.recovery.uncertain'));
      save();
    }
  }
  return changes;
}
