// 요청 크기 예산(구조 개선 8번): 프롬프트의 길이 제한과 「오래된 것 접기」를 한 곳에 둔다. 이 단계에서는 남은 일 확인 요청(nextPrompt)만 옮겼고, 출력은 옛 코드와 바이트 단위로 같다(동치 시험이 지킨다).
// 규칙(결함 34·38 계열): 최근 N개는 상세, 오래된 것은 제목·상태만, 끝난 장부 항목은 짧게, 열린 항목은 설명을 남긴다. 같은 입력이면 같은 출력이다(결정론).
import { check } from '../core/util.js';

// 값을 n자로 줄이고 넘으면 …을 붙인다.
export const clip = (value, n) => { const t = String(value ?? '');return t.length > n ? `${t.slice(0, n)}…` : t; };
// 앞 n자만(줄임표 없이). 값이 없으면 빈 문자열: `(value || '').slice(0, n)`과 같다.
export const cap = (value, n) => String(value ?? '').slice(0, n);
// 생성 시각(createdAt) 순으로 가장 최근 count개의 id 집합.
export const newestIds = (items, count, at = item => item.createdAt || 0) => new Set([...items].sort((a, b) => at(a) - at(b)).slice(-count).map(item => item.id));
// 최근 목록은 detail로, 나머지는 folded로 바꾼다(순서는 그대로).
export const foldOld = (items, recent, detail, folded) => items.map(item => (recent.has(item.id) ? detail(item) : folded(item)));
// 줄(문자열) 또는 { key, text, shrink? } 섹션을 \n으로 이어 붙인다. 합이 max를 넘으면 shrink가 있는 섹션을 뒤에서부터 줄여 보고(shrink(text) → 더 짧은 text), 그래도 넘으면 message로 409를 낸다.
// 줄인 섹션이 있으면 맨 끝에 한 줄로 알린다(어느 섹션을 줄였는지). 예산 안이면 줄이지 않고 입력 그대로다.
export function fit(sections, { max, message }) {
  const parts = sections.map(s => (typeof s === 'string' ? { text: s } : { ...s }));
  const size = () => parts.reduce((n, p) => n + p.text.length, 0) + Math.max(0, parts.length - 1);
  const shrunk = [];
  if (size() > max) for (let i = parts.length - 1; i >= 0 && size() > max; i--) {
    if (!parts[i].shrink) continue;
    const shorter = parts[i].shrink(parts[i].text);
    if (shorter.length < parts[i].text.length) { parts[i].text = shorter;shrunk.push(parts[i].key || String(i)); }
  }
  if (shrunk.length) parts.push({ text: `(요청이 길어 다음 부분을 줄였습니다: ${shrunk.join(', ')})` });
  const body = parts.map(p => p.text).join('\n');
  check(body.length <= max, message, 409);
  return body;
}
