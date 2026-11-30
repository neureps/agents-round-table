// 비어 있는 역할 자리가 고장인가(화면의 좌석 카드와 방해금지를 켜기 전 확인이 같이 쓴다, 결함 129).
export const ENDED_GOALS = Object.freeze(['completed', 'cancelled', 'skipped']);
// 끝난 목표만 있고 진행·대기 목표가 없다: 끝난 목표의 에이전트는 정리하며 놓아주므로 비어 있는 실행·리뷰 자리는 잘못이 아니다.
export const goalsFinished = runs => (runs || []).length > 0 && runs.every(r => ENDED_GOALS.includes(r.status));
