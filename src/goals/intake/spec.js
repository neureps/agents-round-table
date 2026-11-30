// 접수 사양의 순수한 규칙(저장소·엔진을 모른다): 작업 방식 표와 빠른 시작 프리셋. intake.js와 spec-goal.js가 같이 쓰므로 둘의 순환을 끊는다.
export const WORK_MODES = Object.freeze({ '혼자': 'solo', '실행 + 리뷰': 'review', '총괄 + 실행 + 리뷰': 'lead' });
// 영어 프로젝트의 지시문에 쓰는 작업 방식 이름. 저장하는 값은 그대로 한국어 고정값이고, 읽는 쪽(workModeKey)이 두 언어를 모두 받는다.
export const WORK_MODES_EN = Object.freeze({ '혼자': 'Solo', '실행 + 리뷰': 'Worker + Reviewer', '총괄 + 실행 + 리뷰': 'Coordinator + Worker + Reviewer' });
const PAIR_EN = { '총괄 + 실행 (2명)': 'Coordinator + Worker (2 agents)' };
export const workModeEnglish = value => WORK_MODES_EN[value] ?? PAIR_EN[value] ?? value;
const plain = value => String(value ?? '').toLowerCase().replace(/\s+/g, '');
// 작업 방식 답(한국어 고정값 또는 영어 이름)의 저장 값. 모르는 값이면 null.
export const workModeKey = value => (Object.hasOwn(WORK_MODES, value) ? value : Object.keys(WORK_MODES_EN).find(key => plain(WORK_MODES_EN[key]) === plain(value)) ?? null);
// 사양의 작업 방식(자유 문장)을 빠른 시작 프리셋으로: "총괄"이 있으면 lead, "리뷰"가 있으면 review, 아니면 solo.
export function presetOf(workMode) {
  if (/2명|pair|2 agents/.test(String(workMode))) return { id: 'pair', label: '총괄 + 실행 (2명)' };
  const id = WORK_MODES[workModeKey(workMode)] || 'solo';
  return { id, label: Object.keys(WORK_MODES).find(label => WORK_MODES[label] === id) };
}
