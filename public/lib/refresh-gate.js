// 화면 갱신 문(구조 개선 6번): 탭이 가려져 있으면(document.hidden) 서버 이벤트가 와도 요약을 다시 읽지 않고 「밀린 갱신 있음」만 표시한다.
// 다시 보이면 밀린 갱신이 있을 때 한 번만 읽는다. 주기 갱신(10초)도 같은 문을 쓴다.
export function createRefreshGate({ isHidden, run }) {
  let pending = false;
  return {
    // 지금 갱신해도 되는가: 가려져 있으면 false이고 밀린 갱신으로 기록한다
    allow() { if (isHidden()) { pending = true;return false; } return true; },
    // 다시 보였다: 밀린 것이 있으면 한 번 읽는다
    visible() { if (!isHidden() && pending) { pending = false;return run(); } return null; },
    get pending() { return pending; }
  };
}
