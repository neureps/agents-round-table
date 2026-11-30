import {quietEnabled,quietRunning} from './quiet-v2.js';
import {quietApprove} from './quiet/tool-decision.js';
// Provider approval requests (Codex 관리 세션의 승격 요청) are checked against the current mode at request time.
// 방해금지 running이면 사람을 기다리지 않고 정책 판정 순서(반드시 멈출 일 → 폴더 안 → 명시 grant → 거절, goals/quiet-policy.js)로 바로 답한다.
// Codex 승인 요청은 모두 샌드박스 밖 실행 승격이므로 안전·테스트 목록만으로는 수락하지 않는다(escalation). argv 배열은 그대로 판정한다.
// 방해금지가 켜져 있지만 running이 아니면(idle·멈춤) 모두 거절한다. 꺼져 있으면 일반 승인 대기열이다.
export function quietApprovalQueue(engine,runId) {
 return {
  request(input) {
   const run=engine.store.get('runs',runId),project=run?.projectId && engine.store.get('projects',run.projectId);
   if(quietRunning(project)) {
    const params=input.params||{},file=input.method==='item/fileChange/requestApproval';
    const tool=file?'fileChange':'commandExecution';
    const toolInput=file?{paths:[params.grantRoot].filter(Boolean),reason:params.reason}:{command:params.command,cwd:params.cwd};
    const answer=quietApprove(engine,run,{tool,input:toolInput,deliveryId:input.deliveryId,escalation:true}).then(decision=>decision.allow?'accept':'decline').catch(()=> 'decline');
    return {id:null,answer};
   }
   if(quietEnabled(project)) {
    engine.store.event?.('approval.quiet_declined',{runId,deliveryId:input.deliveryId,method:input.method},engine.now?.());
    return {id:null,answer:Promise.resolve('decline')};
   }
   return engine.approvals.request(input);
  },
  declineDelivery(id,reason) {return engine.approvals.declineDelivery(id,reason);}
 };
}
