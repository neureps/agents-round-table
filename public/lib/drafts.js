// 입력 중인 값을 두는 곳(F7): 범위(scope)와 이름으로 찾는다. 같은 값을 여러 곳에 따로 두지 않는다.
// 로그인이 바뀌면 clear()로 모두 지운다(core.js). 브라우저를 새로 고쳐도 남아야 하는 접수 설정 초안은 views/setup-role-draft.js가
// sessionStorage에 따로 저장하고, 여기에는 이번 화면이 들고 있는 값만 둔다.
const scopes = new Map();
const bucket = scope => { let map = scopes.get(scope); if (!map) scopes.set(scope, map = new Map()); return map; };
export const drafts = {
  get: (scope, name) => scopes.get(scope)?.get(name),
  has: (scope, name) => Boolean(scopes.get(scope)?.has(name)),
  set(scope, name, value) { bucket(scope).set(name, value); return value; },
  delete(scope, name) { scopes.get(scope)?.delete(name); },
  // 범위 전체를 {이름: 값}으로 읽는다(그리는 쪽에 한꺼번에 넘길 때)
  all: scope => Object.fromEntries(scopes.get(scope) || []),
  // 범위 안의 이름 목록(오래된 것부터). 개수를 제한하는 쪽이 쓴다
  names: scope => [...(scopes.get(scope)?.keys() || [])],
  // scope를 주면 그 범위만, 안 주면 모두 지운다
  clear(scope) { if (scope === undefined) scopes.clear(); else scopes.delete(scope); }
};
export const SETUP_ROLES = 'setup-roles', SETUP_VALUES = 'setup-values', PLAN_DRAFTS = 'plan-drafts';      // PLAN_DRAFTS: 결정 카드별 계획 후보 초안(digest가 같을 때만 쓴다)
