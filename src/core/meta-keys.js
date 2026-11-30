// meta 표의 종류 등록부: 어떤 종류가 있고, 누가 쓰고, 프로젝트·목표에 딸린 것인지, 프로젝트를 지울 때 함께 지우는지.
// 지금 지우는 종류는 그대로 두고(deleteWithProject: true인 것만) 지우는 방법(purge)을 한 곳에 둔다. 지우지 않는 종류는 deleteWithProject: false로 적어 두었다(빠진 종류는 REFACTOR-PLAN D10).
// 열쇠(id) 접두사만 있고 kind 필드가 없는 오래된 행은 prefix로 적는다.
export const META_KINDS = Object.freeze([
  // ---------- 프로젝트를 지울 때 함께 지우는 것 ----------
  { kind: 'decision-record', owner: 'goals/decision-ledger.js', project: true, deleteWithProject: true, purge: 'purgeDecisionMeta' },
  { kind: 'decision-access', owner: 'goals/access-grants.js', project: true, deleteWithProject: true, purge: 'purgeDecisionMeta' },
  { kind: 'decision-sequence', owner: 'goals/decision-ledger.js', project: true, deleteWithProject: true, purge: 'purgeDecisionMeta' },
  { kind: 'title-backfill', prefix: 'title-backfill:', owner: 'goals/title-backfill.js', project: true, deleteWithProject: true, purge: 'purgeDecisionMeta' },
  { kind: 'card-cleanup', prefix: 'card-cleanup:', owner: 'goals/card-cleanup.js', project: true, deleteWithProject: true, purge: 'purgeDecisionMeta' },
  { kind: 'outside-read-path', owner: 'goals/outside-files.js', project: true, deleteWithProject: true, purge: 'purgeOutsidePath' },
  { kind: 'attach-path', owner: 'goals/attachments.js', project: true, deleteWithProject: true, purge: 'purgeOutsidePath' },
  { kind: 'conversation-message', prefix: 'project-chat:', owner: 'goals/chat/send.js', project: true, deleteWithProject: true, purge: 'purgeProjectChatMeta' },
  // ---------- 목표를 지울 때 함께 지우는 것(프로젝트가 아니라 목표에 딸림) ----------
  { kind: 'manual-report', owner: 'goals/manual-report.js', project: false, run: true, deleteWithRun: true, purge: 'purgeManualReport' },
  // ---------- 지운 뒤 남기는 것 ----------
  { kind: 'decision-tombstone', prefix: 'decision-delete:', owner: 'goals/project-delete.js', project: true, deleteWithProject: false, purge: 'purgeDecisionTombstone' },
  // ---------- 지금은 프로젝트를 지워도 남는 것(D10) ----------
  { kind: 'quiet-decision', owner: 'goals/quiet-decisions.js', project: true, deleteWithProject: false },
  { kind: 'quiet-summary', prefix: 'quiet-summary:', owner: 'goals/quiet-decisions.js', project: true, deleteWithProject: false },
  { kind: 'quiet-hwnote', prefix: 'quiet-hwnote:', owner: 'goals/quiet/guards/limits.js', project: true, deleteWithProject: false },
  { kind: 'goal-handoff', owner: 'goals/lifecycle/handoff.js', project: true, deleteWithProject: false },
  { kind: 'goal-handoff-pending', prefix: 'goal-handoff-pending:', owner: 'goals/lifecycle/checkpoint.js', project: true, deleteWithProject: false },
  { kind: 'goal-cleanup', prefix: 'goal-cleanup:', owner: 'goals/lifecycle/checkpoint.js', project: true, deleteWithProject: false },
  { kind: 'goal-checkpoint', prefix: 'goal-checkpoint:', owner: 'goals/lifecycle/checkpoint.js', project: true, deleteWithProject: false },
  { kind: 'goal-role-owned', prefix: 'goal-role-owned:', owner: 'goals/role-change/request.js', project: false, run: true, deleteWithProject: false },
  { kind: 'goal-handoff-summary-version', owner: 'web/routes/journal.js', project: true, deleteWithProject: false },
  { kind: 'goal-handoff-summary-pointer', owner: 'web/routes/journal.js', project: true, deleteWithProject: false },
  { kind: 'session-history', prefix: 'session-history:', owner: 'agents/session-delete.js', project: false, deleteWithProject: false },
  { kind: 'decision-publication', owner: 'relay/coordinator.js', project: true, deleteWithProject: false },
  { kind: 'decision-manual-receipt', owner: 'relay/manual-gate.js', project: false, run: true, deleteWithProject: false },
  { prefix: 'quick-goal:', owner: 'goals/lifecycle/start-intent.js', project: false, run: true, deleteWithProject: false },
  { prefix: 'r2-intake-intent:', owner: 'goals/intake.js', project: true, deleteWithProject: false },
  { prefix: 'goal-start:', owner: 'goals/lifecycle/start-intent.js', project: false, run: true, deleteWithProject: false }
]);

const byPurge = name => META_KINDS.filter(entry => entry.purge === name).flatMap(entry => (entry.kind ? [entry.kind] : []));
// store.js의 purge* 메서드가 확인하는 종류 목록(한 곳에서 나온다).
export const DECISION_META_KINDS = Object.freeze(byPurge('purgeDecisionMeta'));
export const OUTSIDE_PATH_KINDS = Object.freeze(byPurge('purgeOutsidePath'));
// 프로젝트를 지울 때 함께 지우는 종류(purge 메서드 이름별로 묶음): { purgeDecisionMeta: [...], purgeOutsidePath: [...] }. 대화 기록(purgeProjectChatMeta)은 접두사·옛 전달 ID 규칙이 따로라 호출하는 쪽이 그대로 처리한다.
export function projectDeletePlan() {
  const plan = {};
  for (const entry of META_KINDS) if (entry.deleteWithProject && entry.kind && entry.purge !== 'purgeProjectChatMeta') (plan[entry.purge] ||= []).push(entry.kind);
  return plan;
}
