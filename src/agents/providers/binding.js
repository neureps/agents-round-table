// 회신을 요청에 묶는 공통 규칙: 모든 공급자가 같은 표지를 쓴다.
// 요청 본문 끝에 표지를 쓰라는 안내를 붙이고, 회신은 "최종 응답의 첫 줄이 이 요청의 표지로 시작하는 완료 메시지"만 인정한다.
// 표지에 delivery ID가 들어 있어 같은 본문의 과거 요청이나 다른 요청의 응답은 이 요청의 결과가 될 수 없다(본문 일치로 찾지 않는다).
// 표지를 식별하지 못하면 성공으로 보지 않고 불확실로 둔다.
import { ENGLISH_REPLY_RULE } from '../../core/reply-language.js';
export const deliveryMarker = delivery => `[Roundtable delivery: ${delivery.id}]`;
// 영어 프로젝트의 요청인가: 세션에 언어가 있거나, 요청 끝에 답 언어 덩어리가 붙어 있다(뒤에 「[Retry]」 안내가 덧붙을 수 있다). 한국어 프로젝트의 요청에는 없다.
export const englishRequest = (session, delivery = null) => {
  const body = String(delivery?.body || '');
  return session?.language === 'en' || body.endsWith(ENGLISH_REPLY_RULE) || body.includes(`${ENGLISH_REPLY_RULE}\n\n[`);
};
export const markerInstruction = (delivery, session = null) => englishRequest(session, delivery)
  ? `So that your reply can be matched to this request, write ${deliveryMarker(delivery)} exactly as the first line of your final answer, then write the requested answer from the next line.`
  : `회신 식별을 위해 최종 응답의 첫 줄에 ${deliveryMarker(delivery)}를 그대로 쓰고, 다음 줄부터 요청된 응답을 작성하세요.`;
// 첫 번째 비어 있지 않은 줄이 이 요청의 표지와 정확히 같을 때만 그 줄 다음부터를 본문으로 돌려주고, 아니면 null이다.
// 모델이 표지를 꾸며 쓰는 일(굵게 **, 기울임 _, 코드 `, 인용 >, 앞뒤 공백)은 벗겨서 인정한다. 표지가 둘째 줄 이후나 본문 중간에 있거나
// 다른 요청의 표지이거나 표지 뒤에 글자가 더 붙은 줄이면 인정하지 않는다(위조·오인 방지).
export function boundReply(text, delivery) {
  if (typeof text !== 'string') return null;
  const marker = deliveryMarker(delivery), lines = text.split('\n'), at = lines.findIndex(line => line.trim() !== '');
  if (at < 0) return null;
  const bare = lines[at].trim().replace(/^[\s>*_`]+/, '').replace(/[\s*_`]+$/, '');
  return bare === marker ? lines.slice(at + 1).join('\n').trim() : null;
}
