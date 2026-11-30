// WO-8b: 새 버전 확인과 서버 로그 보기(읽기 전용). 이 기기 앞(로컬)의 요청만 — 공개 주소에서는 server.js 차단 목록에서도 막힌다.
import { check } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';
import { checkUpdate, tailLog } from '../maintenance.js';

export async function maintenanceRoutes(ctx) {
  const { req, res, url, local, maintenance, json } = ctx;
  if (!url.pathname.startsWith('/api/maintenance/')) return false;
  check(req.method === 'GET', m('srvother.http.methodNotAllowed'), 405);
  check(local && maintenance, m('srvother.http.runOnHost'), 403);
  if (url.pathname === '/api/maintenance/update-check') {
    json(res, 200, await checkUpdate({ root: maintenance.root }));
    return true;
  }
  if (url.pathname === '/api/maintenance/logs') {
    const lines = Number(url.searchParams.get('lines') || 200);
    const log = await tailLog(maintenance.logFile, { lines });
    const hintMsg = log.exists ? null : log.refused ? m('srvother.log.symlink') : m('srvother.log.missing');
    json(res, 200, { ...log, hint: hintMsg && String(hintMsg), ...(hintMsg ? { hintMsg } : {}) });
    return true;
  }
  return false;
}
