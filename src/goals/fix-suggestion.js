export const BOUNDED_FIX = '독립 리뷰를 반영해 현재 범위 안에서 한 번 보완하고 다시 검토해 주세요.';
// 영어 프로젝트의 제안·표지(같은 뜻). 읽는 쪽은 두 언어를 모두 알아본다.
export const BOUNDED_FIX_EN = 'Apply the independent review, make one fix within the current scope and have it reviewed again.';
export const isBoundedFix = value => value === BOUNDED_FIX || value === BOUNDED_FIX_EN;
const blocks=[`[수정 지시] ${BOUNDED_FIX}`,`[Fix instruction] ${BOUNDED_FIX_EN}`];
const hasBlock=value=>typeof value==='string' && value.split('\n\n').some(part=>blocks.includes(part.trim()));
export function boundedFixUsed(run) {
  return Boolean(run.boundedFixState?.used === true || [run,...(run.history || [])].some(row=>hasBlock(row.goal)||hasBlock(row.description)));
}
export function currentRecoveryQuestion(run,delivery) {
  const n=run.decisionNotice,rec=run.noProgressReview;
  return Boolean(rec?.stage==='done' && n?.status==='ready' && n.deliveryId && n.deliveryId===rec.decisionId
    && delivery?.id===n.deliveryId && delivery.runId===run.id && delivery.version===run.version
    && delivery.kind==='decision' && delivery.status==='succeeded' && delivery.evaluated===true
    && rec.workId && delivery.inReplyTo===rec.workId && run.lastDeliveryId===rec.workId);
}
