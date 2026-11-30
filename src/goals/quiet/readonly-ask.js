// 읽기 전용 질문의 형식 재요청 한 벌: 보내고, 회신이 JSON 형식·필드에 맞지 않으면 직전 문제를 알려 같은 질문을 다시 보낸다.
// 재요청 횟수와 안내 문구는 호출처마다 지금 값을 인자로 넘긴다(대신 결정 루프, 가드의 남은 일 확인).
import { parseJson } from '../../core/text.js';

// send(body) → {aborted?, status, text?, reason?, uncertain?}. accept(value) → {value} 또는 {error}.
// 돌려주는 값: {value} | {aborted} | {busy} | {notSucceeded, sent}(보내지 못했거나 불확실) | {exhausted, note}(재요청을 다 썼다).
export async function askWithFormatRetries(send, { prompt, retries, suffix, accept, english = false }) {
  let note = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    const head = english ? '[Format fix request] Problem with the previous reply:' : '[형식 수정 요청] 직전 응답의 문제:';
    const sent = await send(note ? `${prompt}\n\n${head} ${note}\n${suffix}` : prompt);
    if (sent.aborted) return { aborted: true };
    if (sent.status === 'busy') return { busy: true };
    if (sent.status !== 'succeeded') return { notSucceeded: true, sent };
    const checked = accept(parseJson(sent.text));
    if (checked.value) return { value: checked.value };
    note = checked.error;
  }
  return { exhausted: true, note };
}
