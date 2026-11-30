// 처리한 항목의 키: 같은 id로 내용만 바뀌는 항목(두 번째 계획 확인·다음 목표 후보)을 다시 처리하게 digest를 붙인다.
export const quietLoopKey = item => `${item.id}${item.planDigest ? `@${String(item.planDigest).slice(0, 16)}` : item.goalDigest ? `@${String(item.goalDigest).slice(0, 16)}` : ''}`;
