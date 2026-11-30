// 완료 조건·목표 글에 자동 시험이 들어 있는가, 있으면 어떤 시험 명령이 어울리는가(2026-11-29: 완료 조건에 자동 시험이 있는데 검증 명령이 비어 직접 확인만 남았다).
// 명령은 앱이 넣지 않는다: 계획 카드에 후보로 보이고 사용자가 눌러야 목표에 들어간다. 후보는 앱이 검증 명령으로 받는 것(spec-goal.js)만이다:
// python -m unittest 같은 인터프리터 실행은 일부러 받지 않으므로 파이썬에는 pytest를 권한다(pytest는 unittest 시험도 돌린다).
const TESTS = /자동 ?(?:시험|테스트)|(?:단위 ?)?(?:시험|테스트)(?:가|를|이|도)? ?(?:모두 )?(?:통과|실행|작성|추가)|\bunit ?tests?\b|\bautomated tests?\b|\btests? (?:must |should |all )?pass(?:es|ing)?\b|\b(?:npm test|pytest|unittest)\b/i;
export const testsMentioned = (...texts) => texts.some(text => TESTS.test(String(text || '')));
export function testCommandCandidates(text) {
  const words = String(text || '');
  if (/파이썬|\bpython3?\b|\.py\b|pytest|unittest/i.test(words)) return ['pytest -q'];
  if (/\bnode(?:\.js)?\b|\bnpm\b|자바스크립트|타입스크립트|\bjavascript\b|\btypescript\b|웹 ?페이지|\.(?:js|ts)\b/i.test(words)) return ['npm test'];
  return ['npm test', 'pytest -q'];
}
