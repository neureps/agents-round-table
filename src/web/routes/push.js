// 푸시 알림 경로: 상태, 구독, 구독 해제, 테스트 알림. 구독은 외부 주소(https)에서만 만들 수 있다.
// 응답에는 구독 주소·키가 나오지 않는다(개수와 서버의 공개 키뿐).
import { check } from '../../core/util.js';
import { require as requirePermission } from '../../core/permissions.js';
import { m } from '../../../public/i18n/index.js';

export async function pushRoutes(ctx) {
  const { req, res, url, push, publicReq, actor, json, body } = ctx;
  if (!url.pathname.startsWith('/api/push/')) return false;
  if (url.pathname === '/api/push/status' && req.method === 'GET') {
    const canSubscribe = Boolean(push?.ready()) && publicReq;
    json(res, 200, { available: Boolean(push?.ready()), canSubscribe, count: push ? push.count() : 0, publicKey: canSubscribe ? push.publicKey() : null,
      error: push?.error ?? null, errorText: push?.errorText() ?? null });
    return true;
  }
  check(push, m('srvother.route.pushUnavailable'), 409);
  if (url.pathname === '/api/push/subscribe' && req.method === 'POST') {
    requirePermission(actor, 'pushSubscribe');
    json(res, 200, await push.subscribe(await body(req)));
    return true;
  }
  if (url.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
    json(res, 200, await push.unsubscribe((await body(req)).endpoint));
    return true;
  }
  if (url.pathname === '/api/push/test' && req.method === 'POST') {
    await body(req);
    check(push.count() > 0, m('srvother.route.noPushDevice'), 409);
    json(res, 200, await push.test());
    return true;
  }
  return false;
}
