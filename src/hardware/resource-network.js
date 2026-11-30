import { hash, check, Fault } from '../core/util.js';
import { lanAddress, pinnedRequest, privateTlsServer } from '../core/tls.js';
import { m } from '../../public/i18n/index.js';
// 참여 기기가 보낼 수 있는 약속 기반 통보. 확인 실패(unconfirmed)는 주관 기기의 확인 기한이 정한다.
const REMOTE_HONOR_EVENTS = ['started', 'finish_reported', 'confirm_asked', 'confirmed', 'still_running'];

// A device credential (sessionId `device:<nodeId>`) may only identify itself, read the snapshot, register the hardware its
// owner chose to share and report usage. It can never reserve, start, finish, cancel or extend anything.
// 기기 자격이 더 할 수 있는 일은 자기 기기의 에이전트용 예약 자격을 요청하는 것(agent-credential)뿐이다.
export const DEVICE_ACTIONS = new Set(['identity', 'snapshot', 'register', 'observe', 'agent-credential']);
// 기기 자격으로 발급된 에이전트 자격(issued)은 기기 동작을 할 수 없다. 두 동작 집합은 서로 겹치지 않는다.
const DEVICE_ONLY = new Set(['register', 'observe', 'agent-credential']);
export const isDevice = actor => typeof actor?.sessionId === 'string' && actor.sessionId.startsWith('device:');

export async function startResourceServer({ scheduler, host = '127.0.0.1', port = 0, cert, key, credentials = [], hubId = null, shared = null,
issuer = null, onRequest = null, decisionRelay = null }) {
  check(lanAddress(host) || host === '0.0.0.0', m('srvdevices.network.bindPrivate'));
  check(hubId === null || (typeof hubId === 'string' && hubId.length > 0 && hubId.length <= 200), m('srvdevices.network.hubId'));
  const principals = new Map();
  for (const credential of credentials) {
    check(/^[a-f0-9]{64}$/.test(credential.tokenHash) && !principals.has(credential.tokenHash), m('srvdevices.network.distinctHashes'));
    scheduler.agent(credential.actor);
    principals.set(credential.tokenHash, { ...credential.actor, issued: credential.issued === true });
  }
  const tlsServer = await privateTlsServer({ cert, key, host, port,
  maxBodyBytes: req => decisionRelay && req.method === 'POST' && req.url === '/v1/decision-relay' ? 131072 : 16384,
  fallbackStatus: 500, fallbackMessage: '예약 요청 처리 실패',
  handler: async ({ req, readJson }) => {
    if (decisionRelay?.bootstrap && req.method === 'POST' && req.url === '/v1/decision-relay/bootstrap') {
      const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      const tokenHash=token && hash(token),principal=tokenHash && principals.get(tokenHash);
      check(principal && !principal.issued && principal.sessionId===`device:${principal.nodeId}`,
        m('srvdevices.network.deviceCredential'),401);
      const body=await readJson();
      // Removal while reading a request must invalidate the identity before the handler runs.
      check(principals.get(tokenHash)===principal,m('srvdevices.network.deviceCredential'),401);
      check(typeof body?.tokenHash==='string' && !principals.has(body.tokenHash),m('srvdevices.network.responseCredential'),403);
      return decisionRelay.bootstrap({nodeId:principal.nodeId},body);
    }
    if (decisionRelay && req.method === 'POST' && req.url === '/v1/decision-relay') {
      const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      check(token && !principals.has(hash(token)), m('srvdevices.network.responseAuth'), 401);
      const principal = await decisionRelay.authenticate(token);
      check(principal, m('srvdevices.network.responseAuth'), 401);
      const body=await readJson();
      if(decisionRelay.principalActive)check(decisionRelay.principalActive(principal)===true,m('srvdevices.network.responseAuth'),401);
      return decisionRelay.handle(principal, body);
    }
    check(req.method === 'POST' && req.url === '/v1/resources', m('srvdevices.path.notFound'), 404);
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const principal = token && principals.get(hash(token));
    check(principal, m('srvdevices.network.agentAuth'), 401);
    const actor = { kind: principal.kind, nodeId: principal.nodeId, sessionId: principal.sessionId };      // 스케줄러에는 고정 항목만 넘긴다
    onRequest?.(actor);      // 인증된 요청이 올 때마다 호스트가 그 기기의 마지막 통신 시각을 적는다
    const input = await readJson();
    let result;
    check(!isDevice(actor) || DEVICE_ACTIONS.has(input.action), m('srvdevices.network.deviceActions'), 403);
    check(!principal.issued || !DEVICE_ONLY.has(input.action), m('srvdevices.network.agentNoDevice'), 403);
    switch (input.action) {
      case 'identity': result = { hubId, actor: { kind: actor.kind, nodeId: actor.nodeId, sessionId: actor.sessionId } };
        break;
      // now: 주관 기기의 시각(참여 기기가 시계 차이를 보정한다)
      case 'snapshot': {
        const snapshot = scheduler.snapshot();      // 내보낸 기기의 하드웨어 기록은 참여 기기에 보내지 않는다
        result = { ...snapshot, resources: snapshot.resources.filter(r => !r.removedAt), now: (scheduler.now || Date.now)() };
        break;
      }
      case 'register': result = isDevice(actor)
        ? (check(shared, m('srvdevices.network.noShared'), 403), shared.registerShared(actor, input.resource))
        : scheduler.register(actor, input.resource);
      break;
      // 요청 본문의 nodeId는 보지 않는다. 대상 기기는 인증된 기기 자격이 정하고 nativeId는 UUID여야 한다.
      case 'agent-credential': check(isDevice(actor) && issuer, m('srvdevices.network.deviceRequests'), 403);
        result = await issuer(actor, input.nativeId);
        break;
      case 'observe': check(isDevice(actor) && shared, m('srvdevices.network.deviceReports'), 403);
      result = { flagged: shared.observe(actor.nodeId, input.usage).length };
      break;
      case 'reserve': result = scheduler.reserve(actor, input.reservation);
        break;
      case 'start': result = scheduler.start(actor, input.reservationId, input.executionId);
        break;
      case 'finish': result = scheduler.finish(actor, input.reservationId, input.completion);
        break;
      case 'cancel': result = scheduler.cancel(actor, input.reservationId);
        break;
      case 'extend': result = scheduler.extend(actor, input.reservationId, input.estimatedEndAt);
        break;
      case 'online': result = scheduler.setOnline(actor, input.resourceId, input.online);
        break;
      // Start/finish/confirmation notices of a promise-based reservation, from the agent that holds it.
      case 'honor': check(REMOTE_HONOR_EVENTS.includes(input.event), m('srvdevices.network.hostOnlyNotice'), 403);
      result = scheduler.honorEvent(actor, input.reservationId, input.event, input.data || {});
      break;
      default: throw new Fault(m('srvdevices.network.badAction'));
    }
    return result;
  } });
  const timer = setInterval(() => scheduler.tick(), 1000);
  timer.unref();
  return { port: tlsServer.port,
    // Device credentials can be added or removed while the server runs (a join approval must not restart it).
    addCredential(credential) {
      check(/^[a-f0-9]{64}$/.test(credential.tokenHash) && !principals.has(credential.tokenHash), m('srvdevices.network.distinctHashes'));
      scheduler.agent(credential.actor);
      principals.set(credential.tokenHash, { ...credential.actor, issued: credential.issued === true });
    },
    removeCredential(tokenHash) { principals.delete(tokenHash); },
    removeNode(nodeId) { for (const [tokenHash, actor] of principals) if (actor.nodeId === nodeId) principals.delete(tokenHash); },
    close: () => {
      clearInterval(timer);
      return tlsServer.close();
    } };
}

// 예약 서버 요청 한 번. 인증서 지문이 고정값과 같을 때까지 자격(token)을 보내지 않는다(core/tls.js).
export function resourceRequest({ url, fingerprint, token }, input) {
  check(typeof token === 'string' && token.length >= 32, m('srvdevices.network.needAgentCredential'));
  return pinnedRequest({ url, fingerprint, token }, { path: '/v1/resources', body: input, maxBodyBytes: 16384, maxResponseBytes: 4 * 1024 * 1024 });
}
