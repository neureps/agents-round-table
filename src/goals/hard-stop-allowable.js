// 「이번 한 번 허용」을 줄 수 있는 멈춤인가(순수 판정: 이어하기 목록과 허용 처리가 함께 쓴다). 비밀·자격과 과금 전환, 이미 실행된 일(사후 감지)은 아니다.
const NEVER = new Set(['secret', 'billing']);
export const HELD_PLAN_NOTE = '먼저 「사용자 확인이 필요해 멈춤」 카드에서 허용하거나 빼기를 정하세요. 정하기 전에는 새 목표를 시작하지 않습니다.';
export const allowableStop = stop => Boolean(stop && !NEVER.has(stop.id) && (stop.judged || (stop.phase === 'pre' && stop.key)));
