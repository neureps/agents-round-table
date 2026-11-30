import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { secret, hash, check, Fault, id, uuid, text } from '../core/util.js';
import { diagnosticMessage, maskMessage } from '../core/diagnostics.js';
import net from 'node:net';
import { isLoopback } from './external-access.js';
import { refreshDesktopContext } from '../agents/providers/codex-desktop.js';
import { journalOf } from '../journal/journal.js';
import { externalRoutes } from './routes/external.js';
import { stateRoutes } from './routes/state.js';
import { systemRoutes } from './routes/system.js';
import { networkRoutes } from './routes/network.js';
import { sessionRoutes } from './routes/sessions.js';
import { journalRoutes } from './routes/journal.js';
import { decisionRoutes } from './routes/decisions.js';
import { pushRoutes } from './routes/push.js';
import { goalRoutes } from './routes/goals.js';
import { joinRoutes } from './routes/join.js';
import { relayRoutes } from './routes/relay.js';
import { timetableRoutes } from './routes/timetable.js';
import { maintenanceRoutes } from './routes/maintenance.js';
import { memoryOwnerRoutes, memoryConnectorRoutes } from './routes/memory.js';
import { repoRootOf } from './maintenance.js';
import { dataPaths } from '../core/paths.js';
import { accessKey } from './access-state.js';
import { AccessDenied } from './access-jwt.js';
import { publicJson } from './public-state.js';
import { actorOf, requireLocal } from './actor.js';
import { isMailbox } from '../agents/providers/index.js';
import { createRequestTiming } from './request-timing.js';
import { m, setMsg } from '../../public/i18n/index.js';
import { isInternalMsg } from '../../public/i18n/index.js';
const routes = [
  externalRoutes, stateRoutes, systemRoutes, networkRoutes, sessionRoutes, journalRoutes, decisionRoutes, pushRoutes, goalRoutes, joinRoutes,
  timetableRoutes, maintenanceRoutes, memoryOwnerRoutes, relayRoutes
];

// Requests that arrive through the public origin may not touch the server's life, local paths or listener configuration:
// those are changed only in front of the device. Mailbox helper endpoints are local processes and never public either.
// 신뢰를 새로 만드는 일(connect·grant·listen·server)은 모두 막고, 제거·폐기(기기 내보내기, 에이전트·관측 자격 폐기)는 모두 허용한다.
// 사용자 결정(P10): 휴대폰 등 공개 주소에서도 결정 답변, 반납 확인, 참가 승인·거절, 다시 연결은 허용한다. 막는 범주는 아래 목록뿐이다.
const PUBLIC_BLOCKED = [
  /^\/api\/shutdown$/,
  /^\/api\/projects\/intake$/,      // 접수는 작업 폴더 경로를 받는다: 이 기기 앞에서만(질문에 답하기·사양 확정은 결정함으로 공개 주소에서도 된다)
  /^\/api\/runtime-context$/,
  /^\/api\/resources\/listener$/,
  /^\/api\/network\/paths$/,
  /^\/api\/peers\/listen$/,
  /^\/api\/sessions\/[^/]+\/terminal$/,      // 이 Mac에서 터미널 창을 여는 일은 기기 앞에서만(돌려받기 /terminal/release는 공개 허용)
  /^\/api\/folders$/,
  /^\/api\/register$/,
  /^\/api\/helper(\/|$)/,
  /^\/api\/join\/(server|probe|start|host-setup|candidates|discover)$/,
  /^\/api\/peers\/(connect|grant|rename)$/,
  /^\/api\/resources\/config$/,
  /^\/api\/diagnose$/,
  /^\/api\/maintenance\//,   // 새 버전 확인·서버 로그 보기: 이 기기 앞에서만
  /^\/api\/external\/./      // 외부 접속 설정 쓰기(공개 주소·사용자·비밀번호·준비 파일): 이 기기 앞에서만. GET /api/external 진단은 허용
];
const plainAddress = address => String(address || '').replace(/^::ffff:/, '');
export function localSessionRequest({ headers, remoteAddress, origin, publicReq }) {
  const forwarded = Object.keys(headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-')
    || name.startsWith('cf-') || ['x-real-ip','true-client-ip','via'].includes(name));
  const fetchSite = headers['sec-fetch-site'], fetchDest = headers['sec-fetch-dest'];
  return !publicReq && isLoopback(plainAddress(remoteAddress)) && headers.host === new URL(origin).host && headers.origin === origin
    && !forwarded && (!fetchSite || ['same-origin','none'].includes(fetchSite))
    && (!fetchDest || fetchDest === 'empty');
}
const publicRoot = fileURLToPath(new URL('../../public/', import.meta.url));
// 화면 파일은 public/ 아래의 소문자·숫자·하이픈 이름의 .js/.css/.webmanifest/.png와 index.html만 준다(상위 경로 제외).
const assetTypes = { '.js': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
async function readAsset(pathname) {
  if (pathname === '/') return { file: 'index.html', type: 'text/html' };
  const match = pathname.match(/^\/((?:[a-z0-9-]+\/)*[a-z0-9-]+)(\.js|\.css|\.webmanifest|\.png)$/);
  if (!match) return null;
  return { file: match[1] + match[2], type: assetTypes[match[2]] };
}
const securityHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; "
    + "base-uri 'none'; form-action 'self'",
  'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY'
};
function json(res, status, body) {
  res.writeHead(status, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
// 바뀌지 않았으면 본문 없이 304: 응답 내용의 해시를 ETag로 주고, 같은 값을 If-None-Match로 보내면 본문을 생략한다(목표 대화처럼 크고 자주 읽는 조회용).
function jsonTagged(req, res, value) {
  const text = JSON.stringify(value), tag = `"${hash(text)}"`;
  if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ...securityHeaders, ETag: tag });res.end();return; }
  res.writeHead(200, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8', ETag: tag });
  res.end(text);
}
async function body(req, maxBytes = 256000) {      // maxBytes: 첨부 업로드 경로만 올린다(1.5MB)
  check(req.headers['content-type']?.split(';')[0] === 'application/json', m('srvother.http.jsonContentType'), 415);
  let bytes = 0, parts = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    check(bytes <= maxBytes, m('srvother.http.requestTooLarge'), 413);
    parts.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString());
    check(value && typeof value === 'object' && !Array.isArray(value), m('srvother.http.jsonObject'));
    return value;
  }
  catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault(m('srvother.http.jsonBody'));
  }
}
function cleanSession(s, store) {
  const { credentialHash, ...rest } = s;
  // 연결 테스트 체크포인트의 확인 토큰·연결 정보 값은 화면에 보내지 않는다(남은 단계 번호만).
  if (rest.connectionTest?.checkpoint) {
    const { nextTurn, newSession } = rest.connectionTest.checkpoint;
    rest.connectionTest = { ...rest.connectionTest, checkpoint: { nextTurn, newSession } };
  }
  // Existing persisted IDs can use the documented local-chat link without moving them.
  if (rest.connection === 'app-server' && uuid(rest.nativeId)) rest.appUrl = `codex://threads/${rest.nativeId}`;
  if (isMailbox(s)) {
    const invite = store.all('invites').filter(i => i.sessionId === s.id && i.instance === s.instance && !i.used).at(-1);
    rest.registration = {
      status: invite ? invite.expiresAt > Date.now() ? 'waiting' : 'expired' : credentialHash ? 'registered' : 'needs_invite',
      expiresAt: invite?.expiresAt || null
    };
  }
  return rest;
}

export async function startServer({ store, engine, observer, resourceHost, join = null, devices = null, external = null, push = null, relay = null, port = 4317,
adminToken = secret(), dataDir = null, updateRoot = null, onShutdown = async () => {}, defaultCwd = process.cwd(), refreshRuntime = refreshDesktopContext,
onDiagnostic = value => console.error(JSON.stringify(value)) }) {
  await journalOf(store).startup();      // 기존 목표·발송을 저널에 가져오고 남은 이력 파일을 모두 내보낸다
  const browserLifetime = 365 * 24 * 60 * 60;
  const browserSessions = new Map((store.get('meta', 'browser-sessions')?.sessions || []).filter(([, value]) => value.expiresAt > Date.now()));
  const links = new Map(), streams = new Set();
  // 로그 보기는 데이터 폴더를 알 때만(테스트·임베드 서버는 끈다). 코드 위치는 이 파일 기준 저장소 루트다.
  const maintenance = dataDir ? { root: updateRoot || repoRootOf(fileURLToPath(import.meta.url)), logFile: dataPaths(dataDir).serverLog } : null;
  function saveBrowsers() {
    for (const [key, value] of browserSessions) if (value.expiresAt <= Date.now()) browserSessions.delete(key);
    store.put('meta', { id: 'browser-sessions', sessions: [...browserSessions] });
  }
  // 사용자의 비밀번호 변경·삭제 때 그 사용자의 공개 접속 세션을 끊는다. 사용자 이름이 없는 이전 공개 세션은 안전하게 함께 끊는다.
  if (external) external.onRevoke = name => {
    const lower = String(name).toLowerCase();
    for (const [key, value] of browserSessions) if (value.public === true && (!value.username || value.username === lower)) browserSessions.delete(key);
    saveBrowsers();
    for (const res of streams) if (res.rtKey && !browserSessions.has(res.rtKey)) res.end();      // 끊긴 세션이 열어 둔 이벤트 스트림도 닫는다
  };
  // 모드가 바뀌면(Access 켜짐↔꺼짐) 이전 모드로 만든 공개 세션을 모두 끊는다.
  if (external) external.onRevokeMode = mode => {
    for (const [key, value] of browserSessions) if (value.public === true && (value.via === 'access') === (mode === 'access')) browserSessions.delete(key);
    saveBrowsers();
    for (const res of streams) if (res.rtKey && !browserSessions.has(res.rtKey)) res.end();
  };
  // 공개 세션이 더는 유효하지 않은가: 사용자의 세대가 달라졌거나, 자격 파일·Access 설정이 깨져 있거나, 세션을 만든 모드가 지금 모드와 다르다.
  const sessionRevoked = session => Boolean(session?.public && external
    && ((session.username && external.generationOf(session.username) !== (session.generation || 0)) || external.cred.state === 'error'
      || external.publicClosed() || (session.via === 'access') !== external.accessEnabled()
      || (session.modeGeneration || 0) !== external.access.modeGeneration()));
  const lifetimeOf = session => session.public ? (external?.sessionSeconds || 30 * 86400) : browserLifetime;
  function rememberBrowser(res, token, session, secure = false, cookieName = 'roundtable') {
    if (session.via === 'access') {      // Access 세션은 늘리지 않는다: Access 쪽 세션이 끝나면 edge가 막으므로 앱 세션도 정해진 시각에 끝난다
      const left = Math.max(1, Math.floor((session.expiresAt - Date.now()) / 1000));
      res.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${left}${secure ? '; Secure' : ''}`);
      return;
    }
    const life = lifetimeOf(session);
    if (session.expiresAt - Date.now() < (life - 86400) * 1000) {
      session.expiresAt = Date.now() + life * 1000;
      saveBrowsers();
    }
    res.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${life}${secure ? '; Secure' : ''}`);
  }
  let origin, stopped = false;
  function makeLink() {
    for (const [key, value] of links) if (value < Date.now()) links.delete(key);
    const token = secret();
    links.set(token, Date.now() + 5 * 60000);
    return `${origin}/#bootstrap=${token}`;
  }
  const timing = createRequestTiming(store, { now: () => Date.now() });      // 요청별 소요 시간(내용 없음, 10분 창마다 이벤트 한 건)
  const timingFlush = setInterval(() => timing.flush(), 10 * 60_000);timingFlush.unref?.();
  const server = http.createServer(async (req, res) => {
    const requestId = id();
    {      // 소요 시간과 응답 바이트만 센다. 이벤트 스트림(오래 열려 있음)은 뺀다
      const started = performance.now();let bytes = 0;const write = res.write.bind(res), end = res.end.bind(res);
      const count = chunk => { if (chunk == null || typeof chunk === 'function') return 0;return typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length || 0; };
      res.write = (chunk, ...rest) => { bytes += count(chunk);return write(chunk, ...rest); };
      res.end = (chunk, ...rest) => { bytes += count(chunk);return end(chunk, ...rest); };
      res.on('close', () => { try { const p = new URL(req.url, 'http://x').pathname;if (p !== '/api/events') timing.record(req.method, p, res.statusCode, performance.now() - started, bytes); } catch { /* 계측 실패는 무시 */ } });
    }
    try {
      // The public host is allowed only when auth/public.json names it. Public-ness comes from the Host header alone (never from
      // X-Forwarded-* or CF-Connecting-IP), and Host and Origin must agree.
      const publicReq = external?.isPublicHost(req.headers.host) === true, expectedOrigin = publicReq ? external.originOf(req.headers.host) : origin;
      check(req.headers.host === new URL(origin).host || publicReq, m('srvother.http.hostNotAllowed'), 403);
      check(!req.headers.origin || req.headers.origin === expectedOrigin, m('srvother.http.originNotAllowed'), 403);
      if (publicReq) {
        const writeHead = res.writeHead.bind(res);
        // no includeSubDomains, no preload
        res.writeHead = (...args) => {
          res.setHeader('Strict-Transport-Security', 'max-age=31536000');
          return writeHead(...args);
        };
      }
      const url = new URL(req.url, origin);
      check(!(publicReq && PUBLIC_BLOCKED.some(pattern => pattern.test(url.pathname))), m('srvother.http.publicBlocked'), 403);
      const asset = req.method === 'GET' ? await readAsset(url.pathname) : null;
      const content = asset
        ? await readFile(path.join(publicRoot, asset.file)).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        })
        : null;
      if (content) {
        res.writeHead(200, { ...securityHeaders, 'Content-Type': asset.type.startsWith('image/') ? asset.type : `${asset.type}; charset=utf-8` });
        res.end(content);
        return;
      }
      check(url.pathname.startsWith('/api/'), m('srvother.http.noPath'), 404);
      if (url.pathname === '/api/bootstrap' && req.method === 'POST') {
        check(req.headers.origin === origin, m('srvother.http.sameScreen'), 403);
        const input = await body(req), expiry = links.get(input.token);
        check(expiry && expiry > Date.now(), m('srvother.http.linkExpired'), 401);
        links.delete(input.token);
        const token = secret(), csrf = secret(), session = { csrf, expiresAt: Date.now() + browserLifetime * 1000 };
        browserSessions.set(hash(token), session);
        saveBrowsers();
        rememberBrowser(res, token, session);
        json(res, 200, { csrf, draftScope:hash(`setup-draft:${csrf}`) });
        return;
      }
      const remote = plainAddress(req.socket.remoteAddress), local = !publicReq && isLoopback(remote);
      // A direct local browser may create only a local session. Proxies, including
      // a local cloudflared peer, must never be treated as local browser identity.
      if (url.pathname === '/api/local-session' && req.method === 'POST') {
        check(localSessionRequest({ headers:req.headers, remoteAddress:req.socket.remoteAddress, origin, publicReq }), m('srvother.http.connectLocally'), 403);
        const localPort = new URL(origin).port;
        const localKeys = [];
        for (const [key, value] of browserSessions) if (value.via === 'local' && value.port === localPort) localKeys.push(key);
        while (localKeys.length >= 8) browserSessions.delete(localKeys.shift());
        const token = secret(), csrf = secret(), session = { csrf, public: false, via: 'local', port: localPort, expiresAt: Date.now() + browserLifetime * 1000 };
        browserSessions.set(hash(token), session);
        saveBrowsers();
        rememberBrowser(res, token, session, false, `roundtable-local-${localPort}`);
        json(res, 200, { csrf, draftScope:hash(`setup-draft:${csrf}`) });
        return;
      }
      // Password login: off entirely unless auth/public.json exists; the unauthenticated answers never explain why.
      if (url.pathname === '/api/login/status' && req.method === 'GET') {
        if (external) await external.refresh();
        // 공개 주소에서 Access가 켜져 있으면 비밀번호 로그인은 없다(화면은 Access로 들어간다). 설정이 깨졌으면 아무것도 열지 않는다.
        const passwordOpen = Boolean(external && external.loginReady() && !(publicReq && (external.accessEnabled() || external.publicClosed())));
        json(res, 200, {
          enabled: passwordOpen, public: publicReq,
          ...(publicReq && external?.accessEnabled() ? { access: true } : {}),
          ...(publicReq ? { secureUrl: external.originOf(req.headers.host) } : {})      // 목록에 있는 Host일 때만 https 주소를 알려 준다
        });
        return;
      }
      // Cloudflare Access 로그인: edge가 붙인 서명된 토큰을 검증해 기존 브라우저 세션으로 바꾼다(본문 없음). 공개 주소에서만, Access가 켜져 있을 때만.
      if (url.pathname === '/api/access/login' && req.method === 'POST') {
        check(external && publicReq, m('srvother.ext.off'), 404);
        await external.refresh();
        check(external.accessEnabled(), m('srvother.ext.off'), 404);
        check(req.headers.origin === expectedOrigin, m('srvother.http.sameScreen'), 403);
        const cookieToken = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith('CF_Authorization='))?.slice(17);
        const headerToken = req.headers['cf-access-jwt-assertion'];
        const before = external.generationsSnapshot();      // 검증(키 목록 조회가 최대 5초) 전의 세대
        const who = await external.verifyAccess(headerToken || cookieToken);
        const key = accessKey(who.email), token = secret(), csrf = secret();
        // 검증하는 동안 허용 목록에서 빠졌거나 모드·세대가 바뀌었다면 세션을 만들지 않는다(비밀번호 로그인이 검증 전에 세대를 잡는 것과 같다).
        await external.refresh();
        const revoked = !external.access.stillAllowed(who.email) || external.generationOf(key) !== (before[key] || 0);
        if (revoked) {
          external.access.denyCount('revoked');
          throw new AccessDenied('revoked');
        }
        // 같은 토큰으로 다시 들어오면(쿠키를 지웠거나 다른 탭) 새 세션을 만들고 그 토큰의 옛 세션은 바꿔 끼운다: 토큰당 살아 있는 세션은 하나이고 잠기지 않는다.
        for (const [key, value] of browserSessions) if (value.via === 'access' && value.tokenHash === who.tokenHash) browserSessions.delete(key);
        const session = {
          csrf,
          public: true,
          via: 'access',
          username: key,
          generation: external.generationOf(key),
          modeGeneration: external.access.modeGeneration(),
          tokenHash: who.tokenHash,
          expiresAt: Math.min(Date.now() + external.access.sessionSeconds() * 1000, who.exp * 1000)
        };
        browserSessions.set(hash(token), session);
        saveBrowsers();
        for (const res of streams) if (res.rtKey && !browserSessions.has(res.rtKey)) res.end();      // 바뀐 옛 세션이 열어 둔 스트림도 닫는다
        external.recordAccessLogin(headerToken ? 'header' : 'cookie');
        rememberBrowser(res, token, session, true);
        json(res, 200, { csrf, draftScope:hash(`setup-draft:${csrf}`) });
        return;
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        check(external, m('srvother.ext.off'), 404);
        check(!(publicReq && (external.accessEnabled() || external.publicClosed())), m('srvother.ext.off'), 404);      // 꺼진 기능과 같은 답
        check(req.headers.origin === expectedOrigin, m('srvother.http.sameScreen'), 403);
        const input = await body(req), cloudflareIp = req.headers['cf-connecting-ip'];
        const who = await external.login({
          username: input.username,
          password: input.password,
          ip: publicReq && net.isIP(cloudflareIp) ? cloudflareIp : remote,
          publicRequest: publicReq,
          local
        });
        const token = secret(), csrf = secret(), session = {
          csrf,
          public: publicReq,
          username: who.username.toLowerCase(),
          generation: who.generation,
          modeGeneration: external.access.modeGeneration(),
          expiresAt: Date.now() + (publicReq ? external.sessionSeconds : browserLifetime) * 1000
        };
        browserSessions.set(hash(token), session);
        saveBrowsers();
        rememberBrowser(res, token, session, publicReq);
        json(res, 200, { csrf, draftScope:hash(`setup-draft:${csrf}`) });
        return;
      }
      if (url.pathname === '/api/register' && req.method === 'POST') {
        json(res, 200, await engine.register(await body(req)));
        return;
      }
      const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if (url.pathname.startsWith('/api/memory/')) {
        if(publicReq) {
          let fresh=true;
          try { await external.refresh(); } catch { fresh=false; }
          check(fresh&&external.isPublicHost(req.headers.host)&&!external.publicClosed()&&external.loginReady(), 'connector_public_closed', 403);
          // v1 does not implement machine edge assertions. Never turn a project bearer into an Access bypass.
          check(!external.accessEnabled(), 'connector_access_mode_unsupported', 403);
        }
        await memoryConnectorRoutes({req,res,url,engine,bearer,json,body}); return;
      }
      check(!bearer?.startsWith('rtm1_'), 'invalid_connector_route', 401);
      // Claude CLI 승인 MCP 서버의 요청(WO-12): 이 기기 안(127.0.0.1)에서, 전달마다 만든 토큰으로만 받는다. 세션 쿠키·CSRF와 별개 경로다.
      if (url.pathname === '/api/agent-approvals' && req.method === 'POST') {
        requireLocal(actorOf({ publicReq, local }), m('srvother.http.thisDeviceOnly'));
        check(bearer, m('srvother.http.approvalCredential'), 401);
        const pending = await engine.requestAgentApproval(bearer, await body(req));
        res.on('close', () => engine.approvals.giveUp(pending.id));      // MCP 서버가 끊기면 요청도 거절로 닫는다
        json(res, 200, await pending.answer);
        return;
      }
      if (url.pathname.startsWith('/api/helper/')) {
        check(bearer, m('srvother.http.sessionCredential'), 401);
        if (url.pathname === '/api/helper/read' && req.method === 'GET') {
          json(res, 200, { deliveries: engine.mailboxRead(bearer) });
          return;
        }
        if (url.pathname === '/api/helper/reply' && req.method === 'POST') {
          const input = await body(req);
          json(res, 200, await engine.mailboxReply(bearer, input.deliveryId, input.body));
          return;
        }
        throw new Fault(m('srvother.http.noHelperPath'), 404);
      }
      // 공개 세션은 요청마다 자격 파일의 서명을 싸게 비교한다(바뀌었으면 읽고 회수한 뒤 인증). 파일 감시가 없거나 늦어도 회수가 지연되지 않는다.
      if (external && publicReq) await external.refresh().catch(() => {});
      const cookies = new Map((req.headers.cookie || '').split(';').map(part => part.trim()).filter(Boolean).map(part => {
        const at = part.indexOf('='); return at < 0 ? [part,''] : [part.slice(0,at),part.slice(at+1)];
      }));
      const portName = `roundtable-local-${new URL(origin).port}`;
      const legacyCookie = cookies.get('roundtable'), localCookie = !publicReq ? cookies.get(portName) : null;
      const findSession = token => token ? browserSessions.get(hash(token)) : null;
      const fresh = session => session && session.expiresAt > Date.now();
      const localSession = findSession(localCookie), legacySession = findSession(legacyCookie);
      const validLocal = fresh(localSession) && localSession.public === false && localSession.via === 'local' && localSession.port === new URL(origin).port;
      const validLegacy = fresh(legacySession) && (publicReq ? legacySession.public === true : legacySession.public !== true && legacySession.via !== 'local');
      let cookieName = validLocal ? portName : 'roundtable';
      let cookie = validLocal ? localCookie : validLegacy ? legacyCookie : null;
      let session = validLocal ? localSession : validLegacy ? legacySession : null;
      // 비밀번호 변경·삭제로 세대가 올라간 사용자의 옛 공개 세션은 지운다(검증 도중에 만들어진 세션 포함).
      if (session?.public && session.username && external && external.generationOf(session.username) !== (session.generation || 0)) {
        browserSessions.delete(hash(cookie));
        saveBrowsers();
        session = null;
      }
      // 자격 파일이 깨져 있는 동안은 공개 세션을 열어 두지 않는다(fail-closed). 이유는 로컬 화면의 외부 접속 진단에만 나온다.
      if (session?.public && external && sessionRevoked(session)) {      // 세대·파일 상태·모드가 맞지 않는 공개 세션은 거절하고 지운다(나중에 상태가 돌아와도 되살아나지 않게)
        browserSessions.delete(hash(cookie));
        saveBrowsers();
        session = null;
      }
      const admin = !publicReq && bearer === adminToken;      // the administrator bearer is a local secret and is never accepted from the public origin
      check(
        admin || (session && session.expiresAt > Date.now() && (!publicReq || session.public === true)),
        publicReq ? m('srvother.jwt.loginRequired') : m('srvother.http.loginOpen'),
        401
      );
      if (!['GET', 'HEAD'].includes(req.method) && !admin) {
        check(req.headers.origin === expectedOrigin && req.headers['x-csrf-token'] === session.csrf, m('srvother.http.csrf'), 403);
      }
      if (!admin) rememberBrowser(res, cookie, session, publicReq, cookieName);
      if (url.pathname === '/api/auth' && req.method === 'GET') {
        json(res, 200, { csrf: session?.csrf || null, draftScope:session?.csrf ? hash(`setup-draft:${session.csrf}`) : null });
        return;
      }
      if (url.pathname === '/api/link' && req.method === 'POST') {
        json(res, 200, { url: makeLink() });
        return;
      }
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        const cleared = [];
        if (publicReq) {
          if (cookie) browserSessions.delete(hash(cookie));
          cleared.push('roundtable');
        } else {
          if (validLocal) { browserSessions.delete(hash(localCookie)); cleared.push(portName); }
          if (validLegacy) { browserSessions.delete(hash(legacyCookie)); cleared.push('roundtable'); }
        }
        saveBrowsers();
        if (cleared.length) res.setHeader('Set-Cookie', cleared.map(name => `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${publicReq ? '; Secure' : ''}`));
        json(res, 200, {});
        return;
      }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        // 동시에 열 수 있는 이벤트 스트림은 전체 64개, 한 브라우저 세션(출처)당 8개까지다(넘으면 다시 시도하게 한다).
        const mine = [...streams].filter(open => open.rtKey === (admin ? null : hash(cookie))).length;
        if (streams.size >= 64 || mine >= 8) {
          json(res, 429, setMsg({}, 'error', m('srvother.http.tooManyStreams')));
          return;
        }
        res.writeHead(200, { ...securityHeaders, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write('retry: 2000\n\n');
        streams.add(res);
        res.rtKey = admin ? null : hash(cookie);      // 이 스트림을 연 브라우저 세션(관리자 토큰이면 없음)
        let last = Math.max(0, Number(req.headers['last-event-id'] || url.searchParams.get('after')) || 0);
        const authorized = () => admin || (browserSessions.has(hash(cookie)) && session.expiresAt > Date.now() && !sessionRevoked(session));
        const send = event => {
          if (!authorized()) {
            res.end();
            return;
          }
          if (event.seq > last) {
            last = event.seq;
            const shown = publicReq ? publicJson(event, folder => engine.folderToken(folder)) : event;      // 공개 스트림도 경로·스레드 id를 줄인다
            res.write(`id: ${event.seq}\ndata: ${JSON.stringify(shown)}\n\n`);
          }
        };
        // Replayed events are hints: the browser always refreshes the authoritative snapshot.
        for (const event of store.events(last, 500)) send(event);
        store.on('event', send);
        // 현황창의 실시간 대화(WO-16): 저장하지 않는 신호(id 줄 없음)이고 본문이 없다 — 전달 id·목표 id·세션 id·항목 번호뿐이다.
        // 본문은 이어받기 API(GET /api/deliveries/:id/stream?after=)에서만 받고, 공개 걸러내기는 거기 한 곳에서 한다. 전달마다 250ms 동안 신호를 하나로 합친다.
        const waiting = new Map();
        let flushTimer = null;
        const flush = () => {
          flushTimer = null;
          const signals = [...waiting.values()];
          waiting.clear();
          if (!authorized()) return;
          for (const signal of signals) res.write(`data: ${JSON.stringify(signal)}\n\n`);
        };
        const sendStream = signal => {
          waiting.set(signal.deliveryId, signal);
          if (!flushTimer) {
            flushTimer = setTimeout(flush, 250);
            flushTimer.unref?.();
          }
        };
        store.on('stream', sendStream);
        const ping = setInterval(async () => {
          if (session?.public && external) await external.refresh().catch(() => {});      // 감시 없이도 열린 스트림이 회수를 알아챈다
          if (!authorized()) {
            res.end();
            return;
          }
          res.write(': heartbeat\n\n');
        }, 15000);
        ping.unref();
        req.on('close', () => {
          clearInterval(ping);
          store.off('event', send);
          store.off('stream', sendStream);
          clearTimeout(flushTimer);
          streams.delete(res);
        });
        return;
      }
      const ctx = {
        req,
        res,
        url,
        store,
        engine,
        observer,
        resourceHost,
        relay,
        join,
        devices,
        external,
        push,
        maintenance,
        onDiagnostic,
        admin,
        local,
        publicReq,
        actor: actorOf({ publicReq, local, admin, verified: publicReq && session?.via === 'access' && !sessionRevoked(session) }),      // 요청 주체(web/actor.js): 새 경로는 publicReq 대신 이것을 읽는다
        defaultCwd,
        refreshRuntime,
        onShutdown,
        json: publicReq ? (res, status, value) => json(res, status, publicJson(value, folder => engine.folderToken(folder))) : json,
        jsonTagged: (res, value) => jsonTagged(req, res, publicReq ? publicJson(value, folder => engine.folderToken(folder)) : value),
        body,
        cleanSession
      };
      for (const route of routes) if (await route(ctx)) return;
      throw new Fault(m('srvother.http.noApi'), 404);
    } catch (error) {
      const diagnostic = { requestId,
        ...(['app-server', 'desktop', 'remote-control'].includes(error.connection) ? { connection: error.connection } : {}),
        ...(typeof error.stage === 'string' && /^[\w/-]{1,80}$/.test(error.stage) ? { stage: error.stage } : {}),
        ...(uuid(error.nativeId) ? { nativeId: error.nativeId } : {}), ...(uuid(error.creationId) ? { creationId: error.creationId } : {}) };
      if (!error.status || error.status >= 500 || error.stage || isInternalMsg(error.msg))      // 개발자용 단언문은 화면에 한 문장으로만 보이므로 기록에 남긴다
        onDiagnostic({ event: 'request.failed', ...diagnostic, message: diagnosticMessage(error.message) });
      if (!res.headersSent)
        json(res, error.status || 500, { error: error.status ? diagnosticMessage(error.message) : String(m('srvother.http.serverFailed')),
          ...(!error.status ? { errorMsg: m('srvother.http.serverFailed') } : error.msg ? { errorMsg: maskMessage(error.msg) } : {}), ...diagnostic, ...(error instanceof Fault && error.status && error.data ? error.data : {}) });
      else res.end();
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await engine.sweepApprovalFiles();
  } catch (error) {
    onDiagnostic({ event: 'approvals.sweep_failed', message: diagnosticMessage(error.message) });      // 남은 연결 파일은 다음 시작 때 다시 쓸어 낸다. 서버는 뜬다
  }
  try {
    engine.backfillSessionOrigins();      // 지난 버전의 접수 총괄 세션에 출처를 한 번 붙인다(이름 규칙+접수 참조가 모두 맞을 때만)
  } catch (error) {
    onDiagnostic({ event: 'backfill.failed', message: diagnosticMessage(error.message) });      // 실패해도 서버는 뜬다(표식이 없으니 다음 시작 때 다시 한다)
  }
  engine.approvalEndpoint = `${origin}/api/agent-approvals`;      // Claude CLI 승인 MCP 서버가 묻는 곳(로컬 전용, 어디에도 기록하지 않는다)
  return { server, origin, adminToken, makeLink, close: async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timingFlush);timing.flush();
    engine.approvalEndpoint = null;
    for (const res of streams) res.end();
    server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
  } };
}
