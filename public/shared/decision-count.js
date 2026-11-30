// 「결정 대기 N건」 숫자 한 곳: 서버의 결정함 counts.here(info 제외, 방해금지 잠금 quietLock 제외, 이 기기에서 답할 수 있는 것)와 같은 규칙이다. 홈 띠와 아래 상태줄이 모두 이 함수를 쓴다.
export const countsAsHereDecision = d => Boolean(d) && !d.info && !d.quietLock && Boolean(d.here);
export const hereDecisionCount = items => (Array.isArray(items) ? items : []).filter(countsAsHereDecision).length;
