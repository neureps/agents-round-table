// 대화·현황창의 승인 행 배지(결함 127): 「승인 대기」 행은 답이 정해지면 배지도 그 결과가 된다. 같은 전달의 대기 행과 결과 행은 올라온 순서대로 짝짓는다.
export const APPROVAL_STATES = Object.freeze(['waiting', 'allowed', 'denied', 'timeout']);
// 옛 행(state 없음)은 저장한 문장의 키로 읽는다.
const BY_KEY = { 'srvcards.stream.approvalWaiting': 'waiting', 'srvcards.stream.approved': 'allowed', 'srvcards.stream.rejected': 'denied', 'srvcards.stream.denied': 'denied', 'srvcards.stream.timedOut': 'timeout' };
const stateOf = entry => (APPROVAL_STATES.includes(entry?.state) ? entry.state : BY_KEY[entry?.textMsg?.k] ?? 'waiting');
// rows: 한 전달의 항목({ entry } 또는 항목 자체). 돌려주는 값: 승인 항목 → 보일 상태.
export function approvalStates(rows = []) {
  const out = new Map(), waiting = [];
  for (const row of rows) {
    const entry = row?.entry || row;
    if (entry?.type !== 'approval') continue;
    const state = stateOf(entry);
    out.set(entry, state);
    if (state === 'waiting') waiting.push(entry);
    else if (waiting.length) out.set(waiting.shift(), state);
  }
  return out;
}
