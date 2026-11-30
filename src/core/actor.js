// 요청 주체 한 곳: 요청이 어느 통로로 왔는지(channel: 'local' 이 기기 / 'public' 외부 주소), 이 기기 안인지(local), 관리 토큰인지(admin), 보여 줄 내용을 줄여야 하는지(redact).
// 도메인(goals/*)은 외부 주소 여부(옛 publicReq 불리언)를 받지 않고 이 값을 읽는다. 기록에 적는 값(by)은 channel 그대로다('public' | 'local').
// 주의: 「외부 주소가 아님」(channel === 'local')과 「이 기기 앞 루프백 요청」(local)은 다르다. 옛 publicReq 확인은 앞의 것이었으므로 도메인의 차단은 channel로 한다.
import { check } from './util.js';

// verified: 외부 주소 요청 중 Cloudflare Access 서명 토큰을 검증해 만든 앱 세션(via 'access')으로 온 것. 본인이 확인된 요청이라는 뜻이고 redact(보여 줄 내용을 줄임)는 그대로다. 외부 주소가 아니면 false.
export const actorOf = ({ publicReq = false, local = false, admin = false, verified = false } = {}) => Object.freeze({ channel: publicReq ? 'public' : 'local', local: !publicReq && Boolean(local),
  admin: !publicReq && Boolean(admin), redact: Boolean(publicReq), verified: Boolean(publicReq && verified) });
// 요청이 아닌 곳(시험, 중계, 푸시 서비스)이 쓰는 주체
export const LOCAL_ACTOR = actorOf({ local: true, admin: true });
export const PUBLIC_ACTOR = actorOf({ publicReq: true });
// 도메인 함수의 옵션에서 요청 주체를 읽는다. 주체가 없으면(내부 호출) 로컬이다.
export const actorFrom = (options = {}) => options.actor ?? LOCAL_ACTOR;
// 이 기기 앞(루프백, 공개 주소 아님)에서 온 요청만 통과한다.
export const requireLocal = (actor, message, status = 403) => check(actor.local, message, status);
