// 고를 값이 없을 때의 기본 공급자(2026-11-30 사용자 결정): 쓸 수 있으면 Claude, 아니면 감지 목록의 첫째. 서버와 화면이 같은 한 곳을 쓴다.
export const PREFERRED_PROVIDER = 'claude';
export const preferredProvider = usable => (usable.includes(PREFERRED_PROVIDER) ? PREFERRED_PROVIDER : usable[0] ?? null);
