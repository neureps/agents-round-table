// 외부 접속 진단과 잠금 해제 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import { check, Fault } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';

export async function externalRoutes(ctx) {
  const { req, res, url, store, external, local, json, body } = ctx;
  if (url.pathname === '/api/external' && req.method === 'GET') {
    json(
      res,
      200,
      external
        ? await external.status({ local })
        : { enabled: false, configError: null, login: { state: 'absent', ready: false, users: 0 }, locks: { ips: 0, users: 0 }, recent: [], cloudflared: null }
    );
    return true;
  }
  if (url.pathname === '/api/login/unlock' && req.method === 'POST') {
    check(local && external, m('srvother.http.runOnHost'), 403);
    await body(req);
    external.unlock();
    json(res, 200, { unlocked: true });
    return true;
  }
  // 설정 쓰기(WO-6a): 이 기기 앞(로컬)의 관리자 요청만. 공개 주소에서는 server.js의 차단 목록에서도 막힌다.
  if (url.pathname.startsWith('/api/external/')) {
    check(local && external, m('srvother.http.runOnHost'), 403);
    const user = url.pathname.match(/^\/api\/external\/users\/([^/]+)(\/password)?$/);
    if (url.pathname === '/api/external/public' && req.method === 'PUT') {
      json(res, 200, await external.savePublic(await body(req)));
      return true;
    }
    if (url.pathname === '/api/external/users' && req.method === 'POST') {
      const input = await body(req);
      json(res, 201, await external.addUser(input.username, input.password));
      return true;
    }
    if (user && user[2] && req.method === 'POST') {
      json(res, 200, await external.changePassword(decodeName(user[1]), (await body(req)).password));
      return true;
    }
    if (user && !user[2] && req.method === 'DELETE') {
      json(res, 200, await external.deleteUser(decodeName(user[1]), { confirm: (await body(req)).confirm === true }));
      return true;
    }
    if (url.pathname === '/api/external/access' && req.method === 'PUT') {
      json(res, 200, await external.saveAccess(await body(req)));
      return true;
    }
    if (url.pathname === '/api/external/access/check' && req.method === 'POST') {
      await body(req);
      json(res, 200, await external.checkAccess());
      return true;
    }
    if (url.pathname === '/api/external/prepare' && req.method === 'POST') {
      await body(req);
      const result = await external.prepareFiles({ port: req.socket.localPort });
      store.event('external.prepared', { written: result.written.length, skipped: result.skipped.length }, Date.now());
      json(res, 200, result);
      return true;
    }
  }
  return false;
}
function decodeName(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Fault(m('srvother.ext.username'));
  }
}
