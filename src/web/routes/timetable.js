// 공유 하드웨어 시간표와 공유 설정 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import { check, Fault } from '../../core/util.js';
import { Timetable } from '../../hardware/timetable.js';
import { saveSettings, hardwareStatus, settings as timetableSettings } from '../../hardware/shared-hardware.js';
import { m } from '../../../public/i18n/index.js';

export async function timetableRoutes(ctx) {
  const { req, res, url, store, engine, observer, json, body } = ctx;
  // 시간표: 읽기는 주관 기기와 참여 기기 모두(참여 기기는 받은 사본을 보기 전용으로), 쓰기는 주관 기기만.
  if (url.pathname.startsWith('/api/timetable') || url.pathname === '/api/shared-hardware') {
    const resources = engine.resources;
    check(resources, m('srvother.route.timetableUnavailable'), 409);
    const host = resources.config().enabled && resources.config().hostNodeId === resources.nodeId;
    const writer = () => {
      check(host, m('srvother.route.timetableHostOnly'), 403);
      return resources;
    };
    // 참여 기기는 주관 기기의 시각 기준
    const now = Date.now() + (resources.scheduler.clockOffset?.() || 0), staleMs = timetableSettings(store).staleMs;
    if (url.pathname === '/api/timetable' && req.method === 'GET') {
      const view = Timetable.view(resources.scheduler.snapshot(), now, { staleMs });
      json(
        res,
        200,
        {
          ...view,
          role: host ? 'host' : 'participant',
          readOnly: !host,
          settings: timetableSettings(store),
          hardware: view.hardware.map(h => ({ ...h, status: hardwareStatus({ online: h.online, lastSeenAt: h.lastSeenAt }, now, staleMs) }))
        }
      );
      return true;
    }
    if (url.pathname === '/api/timetable/blocks' && req.method === 'POST') {
      json(res, 201, writer().timetable.create(await body(req), observer?.node?.name || '이 기기'));
      return true;
    }
    const blockAction = url.pathname.match(/^\/api\/timetable\/blocks\/([^/]+)\/(cancel|release)$/);
    if (blockAction && req.method === 'POST') {
      await body(req);
      json(res, 200, writer().timetable[blockAction[2]](blockAction[1]));
      return true;
    }
    const reservationRelease = url.pathname.match(/^\/api\/timetable\/reservations\/([^/]+)\/release$/);
    if (reservationRelease && req.method === 'POST') {
      await body(req);
      json(res, 200, writer().timetable.releaseReservation(reservationRelease[1]));
      return true;
    }
    if (url.pathname === '/api/timetable/baseline' && req.method === 'POST') {
      const input = await body(req);
      json(res, 200, { reset: writer().sharedHardware.resetBaseline(input.resourceId) });
      return true;
    }
    if (url.pathname === '/api/timetable/settings' && req.method === 'POST') {
      writer();
      json(res, 200, saveSettings(store, await body(req)));
      return true;
    }
    if (url.pathname === '/api/shared-hardware' && req.method === 'GET') {
      json(
        res,
        200,
        {
          role: host ? 'host' : 'participant',
          hardware: resources.sharedHardware.list(),
          candidates: resources.scheduler.snapshot().resources.filter(r => !r.removedAt).map(r => ({
            id: r.id,
            nodeId: r.nodeId,
            localId: r.localId,
            kind: r.kind,
            name: r.name,
            shared: r.shared === true
          }))
        }
      );
      return true;
    }
    if (url.pathname === '/api/shared-hardware' && req.method === 'POST') {
      const input = await body(req);
      json(res, 200, writer().sharedHardware.share(input.resourceId, input.shared, observer?.node?.name || '이 기기'));
      return true;
    }
    throw new Fault(m('srvother.http.noApi'), 404);
  }
  return false;
}
