// Web Push 프로토콜 조각(의존성 없음, node:crypto만): RFC 8291 aes128gcm 암호화, VAPID(RFC 8292) ES256 JWT, 구독 주소 검증, 전송.
// 이 모듈은 상태를 갖지 않는다. 저장·정책은 service.js가 맡는다.
import crypto from 'node:crypto';
import { Fault } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

export const b64 = value => Buffer.from(value).toString('base64url');
export const unb64 = value => Buffer.from(String(value), 'base64url');

// 푸시 서비스 허용 목록(WO-4 (c)): 브라우저 공급자의 공식 푸시 서버뿐이다. https, 기본 포트, 사용자 정보 없음.
const ALLOWED = [
  /^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)+push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /^([a-z0-9-]+\.)+notify\.windows\.com$/
];
export const MAX_ENDPOINT = 1024, MAX_PLAINTEXT = 4079;      // 저장하는 주소의 길이 상한(정규화 뒤 ASCII), RFC 8291의 한 레코드(4096바이트)에 들어가는 평문 상한
export function endpointUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Fault(m('srvdevices.webpush.checkAddress'));
  }
  const host = url.hostname.toLowerCase();
  // 길이와 문자는 정규화된 href로 본다(입력의 퍼센트 인코딩이 저장 크기를 늘리지 못하게).
  const fine = url.protocol === 'https:' && !url.username && !url.password && (url.port === '' || url.port === '443')
    && url.href.length <= MAX_ENDPOINT && /^[\x21-\x7e]+$/.test(url.href) && ALLOWED.some(pattern => pattern.test(host));
  if (!fine) throw new Fault(m('srvdevices.webpush.unsupported'));
  return url;
}

// 구독 키: p256dh는 압축 안 된 P-256 점 65바이트(0x04로 시작), auth는 16바이트 비밀.
export function subscriptionKeys(keys) {
  const p256dh = unb64(keys?.p256dh), auth = unb64(keys?.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new Fault(m('srvdevices.webpush.checkKey'));
  try {
    const probe = crypto.createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(p256dh);      // 곡선 위의 점인지 확인(아니면 던진다)
  } catch {
    throw new Fault(m('srvdevices.webpush.checkKey'));
  }
  return { p256dh: b64(p256dh), auth: b64(auth) };
}

// RFC 8291 §3.4 aes128gcm. ephemeral·salt를 주면 결정적이다(시험 벡터용).
export function encryptPayload({ plaintext, p256dh, auth, ephemeral = null, salt = crypto.randomBytes(16) }) {
  const uaPublic = unb64(p256dh), authSecret = unb64(auth);
  if (Buffer.byteLength(plaintext) > MAX_PLAINTEXT) throw new Fault(m('srvdevices.webpush.tooLong'));
  const ecdh = crypto.createECDH('prime256v1');
  if (ephemeral) ecdh.setPrivateKey(unb64(ephemeral));
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const key = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.concat([salt, Buffer.from([0, 0, 0x10, 0, asPublic.length]), asPublic]);
  return Buffer.concat([header, body]);
}

// VAPID 키: ES256(P-256). 공개키는 압축 안 된 65바이트의 base64url이다.
export function generateVapid() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey: privateKey.export({ format: 'jwk' }), publicKey: b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)])) };
}
export function vapidHeader({ privateKey, publicKey }, endpoint, subject, now = Date.now()) {
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject };
  const part = value => b64(JSON.stringify(value));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const key = crypto.createPrivateKey({ key: privateKey, format: 'jwk' });
  const signature = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64(signature)}, k=${publicKey}`;
}

// 푸시 서비스에 한 건을 보낸다. 리다이렉트는 따르지 않고(주소를 바꿔 다른 곳으로 보내지 못하게) 10초 안에 끝낸다.
// 반환: { status } — 404·410이면 구독이 끝난 것이다. 응답 본문·주소는 돌려주지 않는다.
export async function sendPush({ subscription, payload, vapid, subject, ttl = 3600, now = Date.now(), fetchImpl = fetch }) {
  const url = endpointUrl(subscription.endpoint);
  const body = encryptPayload({ plaintext: JSON.stringify(payload), p256dh: subscription.p256dh, auth: subscription.auth });
  try {
    const response = await fetchImpl(url.href, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), body,
      headers: { Authorization: vapidHeader(vapid, url.href, subject, now), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
        TTL: String(ttl), Urgency: 'high' }
    });
    response.body?.cancel().catch(() => {});      // 응답 본문은 읽지 않고 닫는다
    return { status: response.status };
  } catch {
    return { status: 0 };      // 네트워크 오류·시간 초과: 구독은 그대로 두고 다음에 다시 시도한다
  }
}

// 푸시 서비스에 알리는 서버 연락처(VAPID sub): mailto: 주소 또는 https 주소만 쓴다. 그 밖의 값은 없는 것으로 본다.
export function vapidSubject(value) {
  const text = String(value ?? '').trim();
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && text.length <= 200) return text;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && !url.username && !url.password && text.length <= 200 ? url.origin : null;
  } catch {
    return null;
  }
}
