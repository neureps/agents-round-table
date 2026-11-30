// 에이전트가 받는 글과 답의 언어(docs/I18N.md 5절). 영어 프로젝트는 지시문 전체를 영어로 만들고(projectText·storedText), 보내는 요청 끝에 답 언어 한 덩어리를 붙인다.
// 한국어(또는 언어가 없는 옛) 프로젝트의 지시문은 한 글자도 바뀌지 않는다(test/reply-language.test.js, scripts/dev/prompt-render.mjs).
// 답을 읽는 코드(요약 세 줄, 보고 항목, 「Details:」)는 두 언어의 표지를 함께 받는다.
import { render } from '../../public/i18n/index.js';
export const ENGLISH_REPLY_RULE = '\n\n[Reply language: English]\nWrite every text the user reads (replies, summaries, titles, question text, option labels, reasons, reports and notes) in plain English, even where quoted records are in another language.\n'
  + 'Call the app “Roundtable” and the roles Coordinator, Worker and Reviewer.\n'
  + 'Keep JSON keys, ids, commands, file paths and any fixed value the instructions list literally exactly as listed.';
export const projectLanguage = value => (value === 'en' ? 'en' : null);
// 앱이 만드는 에이전트 이름의 역할 말. 영어 프로젝트만 영어이고, 이 이름으로 판정하지 않는다(출처는 createdFor로 본다).
const SEATS = { lead: ['총괄', 'Coordinator'], review: ['리뷰', 'Reviewer'], chat: ['대화 전용 총괄', 'chat Coordinator'], recovered: ['복구', 'recovered'] };
export const seatName = (project, seat) => SEATS[seat][projectLanguage(project?.language) ? 1 : 0];
// 앱이 저장하는 제목에 덧붙이는 말(새 행부터). 영어 프로젝트만 영어다.
export const projectText = (project, korean, english) => (projectLanguage(project?.language) ? english : korean);
export const inEnglish = project => projectLanguage(project?.language) === 'en';
// 저장된 문장(row[field])을 지시문에 넣을 때: 영어 프로젝트이고 문장이 row[field + 'Msg']를 한국어로 푼 것과 같으면 영어로 푼다. 그 밖(에이전트·사용자가 쓴 글, 옛 행)은 저장된 그대로다.
export function storedText(project, row, field) {
  const value = row?.[field], msg = row?.[`${field}Msg`];
  if (!inEnglish(project)) return value;
  return msg && render(msg, 'ko') === value ? render(msg, 'en') : fixedEnglish(value);
}
// 키 없이 한국어로 저장하는 앱의 고정 문장(남은 일 장부의 이유: 저장 값은 판정·해시에 걸려 있어 바꾸지 않고 보낼 때만 영어로).
const FIXED = new Map([
  ['시작 당시 사양·자료와 현재 완료 요구가 달라 재확인이 필요합니다.', 'The specification and material at the start differ from the current completion requirements, so this needs another check.'],
  ['건너뛴 항목은 완료가 아닙니다.', 'A skipped item is not complete.'],
  ['계획에서 뺀 후보입니다.', 'A candidate removed from the plan.'],
  ['아직 검증된 실행 근거가 없습니다.', 'There is no verified run evidence yet.'],
  ['계획 밖 목표로 모든 조건을 근거와 함께 완료했습니다.', 'A goal outside the plan completed every condition with evidence.'],
  ['이전 검증 이후 완료 계약이 바뀌었습니다. 현재 범위를 다시 확인하세요.', 'The completion contract changed after the earlier verification. Check the current scope again.'],
  ['현재 후보 목록에서 빠졌습니다. 완료나 범위 제외로 자동 처리하지 않습니다.', 'It dropped out of the current candidate list. It is not marked complete or out of scope automatically.'],
  ['같은 내용의 일이 이미 끝나 자동으로 정리했습니다.', 'The same work was already finished, so it was cleared automatically.'],
  ['방해금지 정책에 없는 접근입니다. 결정함에서 허용하면 다시 시작합니다.', 'This access is not in the Quiet Mode policy. Allow it in the Decision Inbox and the goal starts again.'],
]);
const FIXED_PATTERNS = [[/^실행 상태: (\S+)$/, m => `Run status: ${m[1]}`],
  [/^방해금지 정책에 없는 접근: (.*)\. 결정함에서 허용하면 다시 시작합니다\.$/s, m => `Access not in the Quiet Mode policy: ${m[1]}. Allow it in the Decision Inbox and the goal starts again.`],
  [/^뒤의 목표\(([0-9a-f]{1,8})\)가 (같은 목표 문장을|같은 결과 파일을) 완료·검증했습니다(?:: (.*))?$/s, m => `A later goal (${m[1]}) completed and verified ${m[2] === '같은 목표 문장을' ? 'the same goal text' : 'the same result files'}${m[3] ? `: ${m[3]}` : ''}`]];
export function fixedEnglish(value) {
  if (typeof value !== 'string') return value;
  if (FIXED.has(value)) return FIXED.get(value);
  for (const [pattern, english] of FIXED_PATTERNS) { const found = pattern.exec(value);if (found) return english(found); }
  return value;
}
const projectOf = (store, delivery) => {
  const id = delivery?.projectId ?? (delivery?.runId ? store.get('runs', delivery.runId)?.projectId : null);
  return id ? store.get('projects', id) : null;
};
export function withReplyLanguage(store, delivery) {
  if (projectLanguage(projectOf(store, delivery)?.language) !== 'en') return delivery;
  const body = delivery.body;
  if (typeof body !== 'string' || body.endsWith(ENGLISH_REPLY_RULE)) return delivery;
  return { ...delivery, body: body + ENGLISH_REPLY_RULE };
}
