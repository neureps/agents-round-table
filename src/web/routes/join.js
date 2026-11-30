// 참여 기기 합류 경로(주관 기기의 승인과 참여 기기의 참가).
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import { check, Fault } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';
import { probeFingerprint } from '../../core/tls.js';

export async function joinRoutes(ctx) {
  const { req, res, url, engine, join, devices, json, body } = ctx;
  // 기기 목록 하나(합류한 참여 기기, 관측, 에이전트 자격)와 기기 제거(모든 자격·공유 하드웨어·관측을 함께 폐기)
  if (url.pathname === '/api/devices' && req.method === 'GET') {
    check(devices, m('srvother.route.devicesUnavailable'), 409);
    json(res, 200, { devices: await devices.list() });
    return true;
  }
  const deviceRemoval = url.pathname.match(/^\/api\/devices\/([^/]+)\/remove$/);
  if (deviceRemoval && req.method === 'POST') {
    check(devices && !engine.draining, m('srvother.route.devicesUnavailable'), 409);
    const input = await body(req);
    json(res, 200, { devices: await devices.remove(deviceRemoval[1], { force: input.force === true }) });
    return true;
  }
  // 합류: 주관 기기는 참가 받기와 승인, 참여 기기는 참가 요청과 확인. 비밀(자격·개인키·토큰)은 어떤 응답에도 나오지 않는다.
  if (url.pathname.startsWith('/api/join')) {
    check(join, m('srvother.route.joinUnavailable'), 409);
    check(!engine.draining, m('srvother.route.draining'), 409);
    if (url.pathname === '/api/join' && req.method === 'GET') {
      json(res, 200, { host: join.host.status(), client: await join.client.status() });
      return true;
    }
    const input = req.method === 'POST' ? await body(req) : {};
    if (url.pathname === '/api/join/discover' && req.method === 'POST') {
      json(res, 200, await join.client.discover());
      return true;
    }
    if (url.pathname === '/api/join/candidates' && req.method === 'GET') {
      json(res, 200, await join.host.candidates());
      return true;
    }
    if (url.pathname === '/api/join/host-setup' && req.method === 'POST') {
      json(res, 200, await join.host.setupHost(input));
      return true;
    }
    if (url.pathname === '/api/join/server' && req.method === 'POST') {
      json(res, 200, await join.host.setupServer(input));
      return true;
    }
    if (url.pathname === '/api/join/open' && req.method === 'POST') {
      json(res, 200, await join.host.open(input));
      return true;
    }
    if (url.pathname === '/api/join/close' && req.method === 'POST') {
      json(res, 200, await join.host.close());
      return true;
    }
    const decide = url.pathname.match(/^\/api\/join\/requests\/([^/]+)\/(approve|reject)$/);
    if (decide && req.method === 'POST') {
      json(res, 200, decide[2] === 'approve' ? await join.host.approve(decide[1]) : join.host.reject(decide[1]));
      return true;
    }
    const removal = url.pathname.match(/^\/api\/join\/devices\/([^/]+)\/remove$/);
    if (removal && req.method === 'POST') {
      json(res, 200, await join.host.remove(removal[1], { force: input.force === true }));
      return true;
    }
    const invite = url.pathname.match(/^\/api\/join\/removed\/([^/]+)\/(invite|forget)$/);
    if (invite && req.method === 'POST') {
      json(res, 200, invite[2] === 'invite' ? await join.host.invite(invite[1]) : join.host.forgetRemoved(invite[1]));
      return true;
    }
    const agentRevoke = url.pathname.match(/^\/api\/join\/devices\/([^/]+)\/agents\/([^/]+)\/revoke$/);
    if (agentRevoke && req.method === 'POST') {
      json(res, 200, await join.host.revokeAgent(agentRevoke[1], agentRevoke[2]));
      return true;
    }
    if (url.pathname === '/api/join/probe' && req.method === 'POST') {
      check(typeof input.url === 'string', m('srvother.route.hostUrl'));
      json(res, 200, await probeFingerprint(input.url));
      return true;
    }
    if (url.pathname === '/api/join/start' && req.method === 'POST') {
      json(res, 200, await join.client.start(input));
      return true;
    }
    if (url.pathname === '/api/join/poll' && req.method === 'POST') {
      json(res, 200, await join.client.poll());
      return true;
    }
    if (url.pathname === '/api/join/reconnect' && req.method === 'POST') {
      json(res, 200, await join.client.retryNow());      // 1분 틱과 겹치지 않고, 성공하면 센 실패 횟수와 백오프를 지운다
      return true;
    }
    if (url.pathname === '/api/join/reset' && req.method === 'POST') {
      json(res, 200, await join.client.reset({ force: input.force === true }));
      return true;
    }
    throw new Fault(m('srvother.http.noApi'), 404);
  }
  return false;
}
