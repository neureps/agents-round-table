// 서버 응답의 「<필드>Msg」(문장의 키와 값, docs/I18N.md 3절)를 화면 언어의 문장으로 바꾼다. 응답을 받는 한곳(shared/api.js)에서만 하므로 화면 코드는 문자열 필드를 그대로 읽는다.
// 한국어 화면은 손대지 않는다. 키를 한국어로 풀었을 때 옆 문자열과 같을 때만 바꾸고, 원문은 「<필드>Ko」에 남긴다(서버 문장을 읽어 판정하는 화면 코드용).
// 배열 문장은 「<필드>Msgs」(같은 길이의 키 배열, 키가 없는 칸은 null)다. errorMsg는 error를 바꾼다.
import { currentLocale, localized } from '../i18n/index.js';
import { defaultCriterionLabel, defaultNoteText } from './default-criteria.js';

function walk(node) {
  if (Array.isArray(node)) { for (const item of node) walk(item); return; }
  if (!node || typeof node !== 'object') return;
  if (typeof node.label === 'string') {      // 완료 조건의 기본 이름(키 없이 저장된 값)
    const label = defaultCriterionLabel(node.criterionId ?? node.id, node.label);
    if (label) { node.labelKo = node.label; node.label = label; }
  }
  const note = defaultNoteText(node.detail);
  if (note) { node.detailKo = node.detail; node.detail = note; }
  for (const [key, value] of Object.entries(node)) {
    if (key.endsWith('Msg') && value && typeof value === 'object') {
      const field = key.slice(0, -3);
      if (typeof node[field] === 'string') {
        const shown = localized(node[field], value);
        if (shown !== node[field]) { node[`${field}Ko`] = node[field]; node[field] = shown; }
      }
    } else if (key.endsWith('Msgs') && Array.isArray(value)) {
      const field = key.slice(0, -4), list = node[field];
      if (Array.isArray(list) && list.length === value.length) {
        const shown = list.map((text, i) => (typeof text === 'string' && value[i] ? localized(text, value[i]) : text));
        if (shown.some((text, i) => text !== list[i])) { node[`${field}Ko`] = list; node[field] = shown; }
      }
    } else walk(value);
  }
}
export function localizeResponse(result) {
  if (currentLocale() !== 'ko') walk(result);
  return result;
}
