// 에이전트 회신 맨 위의 요약 3줄(「결론: …」「다음 할 일: …」「상태: …」)을 읽는다(순수 함수). 없으면 null이고, 화면은 회신 앞부분에서 자동 발췌한다.
// 요청 프롬프트(prompts.js의 SUMMARY_RULE)가 이 형식을 부탁한다. 요약은 보여 주기용이다: 완료 판정·승인·권한에 영향을 주지 않는다.
import { maskSecrets } from '../core/diagnostics.js';
import { jsonReply } from '../core/util.js';
import { projectText } from '../core/reply-language.js';
// 줄은 1000자까지만 본다(긴 줄에서 정규식이 느려지지 않게). 코드 블록(```)·인용(>) 안의 줄과 제어·방향 제어 문자는 무시·제거한다(모델·첨부가 쓴 글이 요약처럼 보이지 않게).
const LINE = /^[\s*_`#-]*(결론|다음\s*할\s*일|상태|Conclusion|Next(?:\s+step)?|Status)[\s*_`]*[:：]\s*(.+)$/i;
// 값의 양 끝에서 짝이 없는 강조 기호만 지운다(「**결론:** …」의 남은 별표, 줄 전체를 감싼 기호). 인라인 코드(`x`)·굵게(**x**)처럼 짝이 맞는 것은 그대로 둔다.
const MARKS = ['**', '__', '`', '*', '_'];
function trimUnpaired(value) {
  let text = value.trim();
  const unpaired = mark => (text.split(mark).length - 1) % 2 === 1;
  for (let changed = true; changed;) {
    changed = false;
    for (const mark of MARKS) {
      if (!unpaired(mark)) continue;
      if (text.startsWith(mark)) { text = text.slice(mark.length).trim();changed = true;break; }
      if (text.endsWith(mark)) { text = text.slice(0, -mark.length).trim();changed = true;break; }
    }
  }
  return /^[*_`\s]*$/.test(text) ? '' : text;
}
const KEY = { 결론: 'conclusion', '다음할일': 'next', 상태: 'state', conclusion: 'conclusion', next: 'next', nextstep: 'next', status: 'state' };
const STATES = { 완료: '완료', 막힘: '막힘', '부분 완료': '부분 완료', '부분완료': '부분 완료', done: '완료', blocked: '막힘', 'partly done': '부분 완료', 'partially done': '부분 완료' };
const HIDDEN = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]`,
  'g');
export function parseReplySummary(text) {
  // 결함 131: 답 전체가 JSON이고 요약 세 줄을 summary 칸에 넣어 보낸 경우(줄바꿈은 JSON 안에 있다)에도 읽는다. 답 맨 위의 줄이 있으면 그것이 먼저다.
  return summaryLines(text) ?? summaryLines(jsonSummary(text));
}
const jsonSummary = text => { const summary = jsonReply(text)?.summary;return typeof summary === 'string' ? summary : ''; };
function summaryLines(text) {
  const out = { conclusion: null, next: null, state: null };
  let fenced = false;
  for (const raw of String(text ?? '').split('\n').slice(0, 14)) {
    const line = raw.slice(0, 1000);
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || /^\s*>/.test(line)) continue;
    const found = LINE.exec(line);
    if (!found) continue;
    const key = KEY[found[1].replace(/\s+/g, '').toLowerCase()];
    const value = trimUnpaired(found[2].replace(HIDDEN, ''));
    if (out[key] === null && value) out[key] = maskSecrets(value.slice(0, 400));      // 요약은 화면·알림에 그대로 나가므로 비밀 값을 가린다
  }
  if (out.state) out.state = STATES[out.state.replace(/[.。\s]+$/g, '').toLowerCase()] ?? out.state.slice(0, 20);
  return out.conclusion || out.next || out.state ? out : null;
}
export const SUMMARY_RULE = '\n[응답 형식] 응답 맨 위에 요약 세 줄을 쓰세요. 1) 「결론: …」 실제 수행과 구체적인 결과, 남은 한계를 한 문장으로 쓰고 파일 경로만 적지 마세요. 2) 「다음 할 일: …」 사용자가 할 일인지 에이전트가 할 일인지 구분하고 승인·결정이 필요하면 무엇을 정해야 하는지. '
  + '3) 「상태: 완료」 또는 「상태: 막힘」 또는 「상태: 부분 완료」. 그 아래에 상세를 쓰세요. JSON으로 답해야 하면 JSON은 ```json 코드 블록 하나로 쓰세요.';
export const SUMMARY_RULE_EN = '\n[Reply format] Start the reply with three summary lines. 1) "Conclusion: …" one sentence on what you actually did, the concrete result and what is left; do not just list file paths. 2) "Next: …" say whether the next step is for the user or for an agent, and if approval or a decision is needed, what has to be decided. '
  + '3) "Status: Done", "Status: Blocked" or "Status: Partly done". Put the details below. If you must answer in JSON, put the JSON in a single ```json code block. The three lines come first, as plain lines above the code block, even when the rest of the answer is JSON; a summary field inside the JSON does not replace them.';
export const summaryRule = project => projectText(project, SUMMARY_RULE, SUMMARY_RULE_EN);
