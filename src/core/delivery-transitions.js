// 전달(deliveries.status) 전이 표(구조 개선 1번). 전체 시험이 실제로 밟은 전이를 그대로 옮긴 것이다(RT_RECORD_DELIVERY_TRANSITIONS=<파일>로 모은다).
//   · 표에 없는 전이가 일어나도 운영에서는 막지 않는다(동작 보존). 시험은 RT_STRICT_TRANSITIONS=1로 돌려 표에 없는 전이가 나오면 실패하게 한다.
//   · 「none」은 처음 저장(상태 없음). 같은 상태로의 쓰기는 전이로 세지 않는다.
//   · 아래 ODD는 표에는 있지만 정상 흐름으로 보기 어려운 전이다. 구조 개선에서 건드릴 때 먼저 확인할 목록이며, 지금은 동작을 바꾸지 않는다.
export const DELIVERY_TRANSITIONS = Object.freeze({
  abandoned: ['succeeded', 'uncertain'],
  cancelled: ['queued'],
  claimed: ['cancelled', 'not_sent', 'refused', 'running', 'succeeded', 'uncertain'],
  failed: ['not_sent', 'succeeded'],
  none: ['abandoned', 'cancelled', 'claimed', 'not_sent', 'queued', 'refused', 'running', 'succeeded', 'uncertain', 'waiting_for_binding'],
  not_sent: ['refused'],
  queued: ['cancelled', 'claimed', 'held', 'not_sent', 'running', 'succeeded', 'uncertain', 'waiting_for_binding'],
  refused: ['running', 'succeeded'],
  running: ['abandoned', 'cancelled', 'not_sent', 'refused', 'succeeded', 'uncertain'],
  succeeded: ['abandoned', 'failed', 'queued', 'refused', 'running'],
  uncertain: ['abandoned', 'cancelled', 'not_sent', 'queued', 'running', 'succeeded', 'waiting_for_binding'],
  waiting_for_binding: ['cancelled', 'held'],
});
export const ODD_DELIVERY_TRANSITIONS = Object.freeze(['abandoned->succeeded', 'abandoned->uncertain', 'cancelled->queued', 'failed->not_sent', 'failed->succeeded', 'not_sent->refused', 'refused->running', 'refused->succeeded', 'succeeded->abandoned', 'succeeded->failed', 'succeeded->queued', 'succeeded->refused', 'succeeded->running', 'uncertain->queued', 'uncertain->running']);
export const deliveryTransitionAllowed = (from, to) => from === to || (DELIVERY_TRANSITIONS[from ?? 'none'] || []).includes(to ?? 'none');
