// 앱이 붙이는 기본 완료 조건 이름(저장값은 한국어, 영어 프로젝트의 새 목표는 영어). 옛 행과 한국어 프로젝트를 영어 화면에서 볼 때도 같은 표로 바꿔 보인다.
// 글자가 앱의 기본 이름과 정확히 같을 때만 바꾼다.
const FIXED = {
  '담당 에이전트가 지정한 할 일의 수행 결과와 근거를 보고한다': 'The responsible agent reports the result of the assigned work with evidence',
  '사용자가 결과를 확인하고 완료로 정한다': 'You check the result and mark it complete',
  '총괄의 외부 리뷰 검토 결과를 확인하고 완료 여부를 결정한다': 'Check the Coordinator’s assessment of the external review and decide whether the work is complete',
};
// 앱이 근거 칸에 넣는 기본 문장(저장값은 한국어): 영어 화면에서만 바꿔 보인다.
const NOTES = { '사용자가 결과를 확인하고 승인했습니다.': 'You checked the result and approved it.' };
export const defaultNoteText = note => (typeof note === 'string' && Object.hasOwn(NOTES, note) ? NOTES[note] : null);
const PREFIXED = [['테스트 명령 통과: ', 'Check command passes: ', /^check$/], ['파일 검증: ', 'File check: ', /^artifact_\d+$/]];
export function defaultCriterionLabel(id, label) {
  if (typeof label !== 'string') return null;
  if (Object.hasOwn(FIXED, label)) return FIXED[label];
  const found = PREFIXED.find(([korean, , ids]) => ids.test(String(id ?? '')) && label.startsWith(korean));
  return found ? found[1] + label.slice(found[0].length) : null;
}
