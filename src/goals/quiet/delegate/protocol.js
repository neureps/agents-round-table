// 대신 결정 루프의 회신 규칙: 총괄 안과 리뷰 의견의 모양 검증(validateLead·validateReview, 반대할 때는 대안 필수), 적용 실패 분류, 안 비교(essence).
import { id } from '../../../core/util.js';
import { cleanLine, parseJson } from '../../../core/text.js';
import { normalizeNeeds } from '../needs.js';
// 접근 부족으로 목표를 건너뛸 때 지금 권한으로 할 수 있는 하위 작업 제안(최대 3개): 앱이 새 목표 후보로 올린다.
export const splitOf = value => (Array.isArray(value) ? value : []).filter(v => v && typeof v === 'object' && typeof v.title === 'string' && v.title.trim()).slice(0, 3)
  .map(v => ({ title: cleanLine(v.title, 120), description: cleanLine(typeof v.description === 'string' ? v.description : '', 2000) }));

export const LEAD_KIND = 'quiet_lead', REVIEW_KIND = 'quiet_review';
// 적용 실패가 일시적인가(에이전트 바쁨, 진행 중이거나 불확실한 전달, 점유 상태 변경): 그렇다면 항목을 열어 두지 않고 다음 tick에 다시 시도한다. 검증 오류·반드시 멈출 일 같은 영구 실패는 기록하고 넘긴다.
export { isTransientApplyError } from '../../../core/failure.js';      // 정의는 core/failure.js(실패 분류 한 곳)
export const DENY = ['deny', 'decline', 'decline_all', 'reject', 'refuse'];
// ---------- 응답 파싱·검증 ----------
export { parseJson };      // 테스트가 여기서 가져온다(정의는 core/text.js)
export const hardStopOf = value => {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'object' || !['fixed', 'mustAsk'].includes(value.source) || typeof value.why !== 'string' || !value.why.trim()) return { ok: false };
  return { ok: true, value: { source: value.source, id: value.id !== undefined ? cleanLine(value.id, 80) : null, why: cleanLine(value.why, 600) } };
};
// narrowTo: 보류하면서 「먼저 이것만 진행」할 계획 후보의 번호(index)나 제목 배열. 없거나 잘못된 모양이면 빈 배열이다(키워드로 짐작하지 않는다).
export const narrowOf = value => (Array.isArray(value) ? value : []).filter(v => (typeof v === 'number' && Number.isInteger(v) && v >= 0) || (typeof v === 'string' && v.trim())).slice(0, 12).map(v => (typeof v === 'string' ? cleanLine(v, 160) : v));
export function validateLead(value, { options, questions, english = false }) {
  const say = (korean, other) => (english ? other : korean);      // 오류 문장은 형식 수정 요청으로 에이전트에게 돌아간다
  if (!value) return { error: say('JSON 객체가 아닙니다.', 'The reply is not a JSON object.') };
  const hard = hardStopOf(value.hardStop);
  if (!hard.ok) return { error: say('hardStop은 null 또는 {source:"fixed|mustAsk",why}여야 합니다.', 'hardStop must be null or {source:"fixed|mustAsk",why}.') };
  if (typeof value.rationale !== 'string' || !value.rationale.trim()) return { error: say('rationale(근거)이 비어 있습니다.', 'rationale (the reason) is empty.') };
  const followUp = value.followUp === undefined ? 'none' : value.followUp;
  if (!['none', 'confirm'].includes(followUp)) return { error: say('followUp은 none 또는 confirm입니다.', 'followUp must be none or confirm.') };
  const base = { rationale: cleanLine(value.rationale, 2000), hardStop: hard.value, followUp, narrowTo: narrowOf(value.narrowTo), needs: normalizeNeeds(value.needs, { english }), splitTo: splitOf(value.splitTo) };
  if (hard.value) return { value: { ...base, choice: null, answers: [] } };
  if (questions) {
    if (!Array.isArray(value.answers)) return { error: say('answers 배열이 필요합니다.', 'An answers array is required.') };
    const ids = new Set(questions.map(q => q.id)), seen = new Set(), answers = [];
    for (const a of value.answers) {
      if (!a || !ids.has(a.id) || typeof a.answer !== 'string' || !a.answer.trim() || seen.has(a.id)) return { error: say('질문 id와 비어 있지 않은 answer가 필요합니다.', 'Each answer needs a question id and a non-empty answer.') };
      seen.add(a.id);answers.push({ id: a.id, answer: a.answer.trim().slice(0, 2000) });
    }
    if (seen.size !== ids.size) return { error: say('모든 질문에 답해야 합니다.', 'Every question must be answered.') };
    return { value: { ...base, choice: null, answers } };
  }
  const option = options.find(o => o.id === value.choice);
  if (!option) return { error: say(`choice는 ${options.map(o => o.id).join('|')} 중 하나여야 합니다.`, `choice must be one of ${options.map(o => o.id).join('|')}.`) };
  if (option.text === 'required' && !(typeof value.answer === 'string' && value.answer.trim())) return { error: say(`${option.id} 선택은 answer(글)가 필요합니다.`, `The choice ${option.id} needs answer (text).`) };
  return { value: { ...base, choice: option.id, answer: typeof value.answer === 'string' ? value.answer.trim().slice(0, 2000) : undefined, answers: [] } };
}
export function validateReview(value, { english = false } = {}) {
  const say = (korean, other) => (english ? other : korean);
  if (!value) return { error: say('JSON 객체가 아닙니다.', 'The reply is not a JSON object.') };
  if (!['pass', 'fail'].includes(value.verdict)) return { error: say('verdict는 pass 또는 fail입니다.', 'verdict must be pass or fail.') };
  const hard = hardStopOf(value.hardStopConcern);
  if (!hard.ok) return { error: say('hardStopConcern은 null 또는 {source,why}여야 합니다.', 'hardStopConcern must be null or {source,why}.') };
  const alternatives = (Array.isArray(value.alternatives) ? value.alternatives : []).map(a => cleanLine(typeof a === 'string' ? a : JSON.stringify(a), 400)).filter(Boolean).slice(0, 5);
  if (value.verdict === 'fail' && !hard.value && !alternatives.length) return { error: say('반대할 때는 반드시 구체적 대안(alternatives)을 제시해야 합니다.', 'When you object, you must give a concrete alternative (alternatives).') };
  return { value: { verdict: value.verdict, alternatives, hardStopConcern: hard.value, notes: cleanLine(value.notes, 1000), narrowTo: narrowOf(value.narrowTo), askUserBundle: value.askUserBundle === true } };
}
export const essence = p => JSON.stringify([p.choice ?? null, p.answer ?? null, [...(p.answers || [])].sort((a, b) => String(a.id).localeCompare(String(b.id))).map(a => [a.id, a.answer])]);
export const publicProposal = p => ({ choice: p.choice, answer: p.answer, answers: p.answers?.length ? p.answers : undefined, rationale: p.rationale, followUp: p.followUp, narrowTo: p.narrowTo?.length ? p.narrowTo : undefined, needs: p.needs?.length ? p.needs : undefined, splitTo: p.splitTo?.length ? p.splitTo : undefined });
