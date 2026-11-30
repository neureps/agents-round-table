// 남은 조건이 사용자의 결과 확인뿐인 목표(검사는 모두 통과)를 방해금지 총괄이 다룰 때(2026-11-29: 고를 수 있는 것이 승인·수정뿐이라 매번 작은 수정을 보내 끝없이 돌았다).
// 총괄은 「사용자에게 맡기고 기다림」(wait)을 고를 수 있고, 수정을 두 번 보낸 뒤에는 앱이 묻지 않고 사용자에게 맡긴다.
export const PASSED_REVISION_LIMIT = 2;
export const confirmOnly = (item, run) => {
  if (!['confirm', 'decision'].includes(item?.kind) || run?.status !== 'awaiting_user') return false;
  const criteria = run.criteria || [], open = criteria.filter(c => c.status !== 'passed');
  return open.length > 0 && open.every(c => c.type === 'manual') && criteria.some(c => c.type !== 'manual');
};
