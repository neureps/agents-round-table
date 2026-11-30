// 예약 서버(주관 기기)와 관측 연결(listener·권한·이름) 설정 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import { check } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';

export async function networkRoutes(ctx) {
  const { req, res, url, engine, observer, resourceHost, json, body } = ctx;
  if (url.pathname === '/api/resources/listener' && req.method === 'POST') {
    check(resourceHost && !engine.draining, m('srvother.route.reservationServerUnavailable'), 409);
    json(res, 200, await resourceHost.configure(await body(req)));
    return true;
  }
  if (url.pathname === '/api/resources/config' && req.method === 'POST') {
    check(engine.resources && !engine.draining, m('srvother.route.hostSettingsUnavailable'), 409);
    const input = await body(req), options = { force: input.force === true };
    json(res, 200, resourceHost ? await resourceHost.configureAuthority(input, options) : engine.resources.configure(input, options));
    return true;
  }
  if (url.pathname === '/api/network/paths' && req.method === 'GET') {
    // 인증서·개인 키 파일의 경로만 돌려준다(내용은 읽지 않는다). 공개 주소에서는 막혀 있고 기기 앞 화면에서만 쓴다.
    const pair = config => ({ certPath: config?.certPath || null, keyPath: config?.keyPath || null });
    json(res, 200, { observation: pair(observer?.listenerConfig), reservation: pair(resourceHost?.config) });
    return true;
  }
  const peerAction = url.pathname.match(/^\/api\/peers\/(connect|grant|listen|rename)$/);
  if (peerAction && req.method === 'POST') {
    check(observer && !engine.draining, m('srvother.route.observationUnavailable'), 409);
    const input = await body(req);
    const result = peerAction[1] === 'listen'
      ? await observer.configureListener(input.enabled === undefined ? { enabled: true, ...input } : input)
      : peerAction[1] === 'rename'
      ? observer.rename(input.name)
      : observer[peerAction[1]](input);
    json(res, 200, result);
    return true;
  }
  const revokePeer = url.pathname.match(/^\/api\/peers\/([^/]+)\/revoke$/);
  if (revokePeer && req.method === 'POST') {
    check(observer,m('srvother.route.noObservation'),404);
    await body(req);
    observer.revoke(revokePeer[1]);
    json(res,200,{revoked:true});
    return true;
  }
  return false;
}
