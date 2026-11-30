import https from 'node:https';
import tls from 'node:tls';
import { hash, check, Fault, msgError, errorPart } from './util.js';
import { m } from '../../public/i18n/index.js';

// 사설 TLS 통신 한 벌. 기기 사이의 모든 연결(관측 교환, 예약 서버, 합류)이 이 모듈의 클라이언트와 서버를 쓴다.
// 클라이언트: 인증서 지문이 고정값과 같을 때까지 HTTP 헤더와 자격(token)을 한 바이트도 보내지 않는다.
// 서버: 사설 주소의 연결만 받고, 브라우저 요청(Origin·Cookie)을 거절하고, 본문 상한과 JSON 오류 응답을 한 곳에서 처리한다.

// LAN·Tailscale(100.64/10)·loopback IPv4만 사설로 본다. 공인 주소와 DNS 이름은 허용하지 않는다.
export function lanAddress(host) {
  if (host === 'localhost') return true;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  const parts = host.split('.').map(Number);
  return parts.length === 4
    && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
    && (
      parts[0] === 10
        || parts[0] === 127
        || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
        || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
        || (parts[0] === 192 && parts[1] === 168)
        || (parts[0] === 169 && parts[1] === 254)
    );
}
const plainAddress = address => String(address || '').replace(/^::ffff:/, '');
const hexFingerprint = value => String(value || '').toLowerCase().replace(/[^a-f0-9]/g, '');

function privateOrigin(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new Fault(m('srvother.tls.badAddress'));
  }
  check(
    target.protocol === 'https:'
      && lanAddress(target.hostname)
      && !target.username
      && !target.password
      && target.pathname === '/'
      && !target.search
      && !target.hash,
    m('srvother.tls.privateOrigin')
  );
  return target;
}

// 연결 직후 인증서를 확인한 뒤에야 소켓을 넘긴다. 확인이 끝날 때까지 Node는 요청을 보내지 않는다.
function pinnedAgent(pin) {
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (options, callback) => {
    const socket = tls.connect({ ...options, rejectUnauthorized: false });
    let done = false;
    const finish = (error, value) => {
      if (!done) {
        done = true;
        callback(error, value);
      }
    };
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate(), remote = plainAddress(socket.remoteAddress);
      const valid = cert.valid_from && Date.parse(cert.valid_from) <= Date.now() && Date.parse(cert.valid_to) > Date.now();
      if (!cert.raw || hash(cert.raw) !== pin || !(lanAddress(remote) || remote === '::1') || !valid) {
        const error = new Fault(m('srvother.tls.pinMismatch'), 409);
        socket.destroy(error);
        finish(error);
      } else finish(null, socket);
    });
    socket.once('error', error => finish(error));
    socket.setTimeout(8000, () => socket.destroy(msgError(m('srvother.tls.connectTimeout'))));
  };
  return agent;
}

// target: {url(origin), fingerprint(64 hex), token?}, 성공(200)이면 JSON을, 아니면 Fault를 던진다.
// 상대가 거절한 오류는 error.remote === true이고 error.status가 응답 코드다(지문 불일치와 연결 실패는 아니다).
export async function pinnedRequest({ url, fingerprint, token = null },
{ method = 'POST', path = '/', body, maxBodyBytes = 16384, maxResponseBytes = 262144, timeoutMs = 10000 } = {}) {
  const target = privateOrigin(url), pin = hexFingerprint(fingerprint);
  check(/^[a-f0-9]{64}$/.test(pin), m('srvother.tls.pinLength'));
  check(token === null || (typeof token === 'string' && token.length >= 32), m('srvother.tls.credential'));
  check(typeof path === 'string' && path.startsWith('/') && !path.startsWith('//'), m('srvother.tls.requestPath'));
  const payload = body === undefined ? null : JSON.stringify(body);
  check(payload === null || Buffer.byteLength(payload) <= maxBodyBytes, m('srvother.http.requestTooLarge'), 413);
  const agent = pinnedAgent(pin);
  const unreachable = error => error instanceof Fault ? error : new Fault(m('srvother.tls.unreachable', error.code || errorPart(error)), 502);
  return new Promise((resolve, reject) => {
    const headers = {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
    };
    const request = https.request(new URL(path, target), { method, agent, headers }, response => {
      let size = 0;
      const parts = [];
      response.on('data', part => {
        size += part.length;
        if (size > maxResponseBytes) response.destroy(msgError(m('srvother.tls.responseTooLarge')));
        else parts.push(part);
      });
      response.on('error', error => reject(unreachable(error)));
      response.on('end', () => {
        let result = null;
        try {
          result = JSON.parse(Buffer.concat(parts).toString());
        } catch { /* 본문이 JSON이 아닐 수 있다 */ }
        if (response.statusCode === 200) {
          if (result === null) reject(new Fault(m('srvother.tls.badResponse'), 502));
          else resolve(result);
          return;
        }
        reject(Object.assign(
          new Fault(typeof result?.error === 'string' ? result.error.slice(0, 300) : m('srvother.tls.refused', response.statusCode), response.statusCode),
          { remote: true }
        ));
      });
    });
    const deadline = setTimeout(() => request.destroy(msgError(m('srvother.tls.requestTimeout'))), timeoutMs);
    request.on('close', () => {
      clearTimeout(deadline);
      agent.destroy();
    });
    request.on('error', error => reject(unreachable(error)));
    request.end(payload ?? undefined);
  });
}

// 지문을 모를 때: 연결만 맺고 인증서 지문을 읽어 보여 준다(어떤 요청도 보내지 않는다). 사용자가 확인한 뒤에만 참가한다.
export async function probeFingerprint(url, { timeoutMs = 8000, signal = null } = {}) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new Fault(m('srvother.tls.badAddress'));
  }
  check(target.protocol === 'https:' && lanAddress(target.hostname), m('srvother.tls.privateAddress'));
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: target.hostname, port: Number(target.port) || 443, rejectUnauthorized: false, timeout: timeoutMs });
    socket.once(
      'secureConnect',
      () => {
        const cert = socket.getPeerCertificate(), raw = cert.raw;
        socket.destroy();
        raw ? resolve({ fingerprint: hash(raw), validTo: cert.valid_to }) : reject(msgError(m('srvother.tls.noCertificate')));
      }
    );
    socket.once('error', error => reject(new Fault(m('srvother.tls.unreachable', error.code || errorPart(error)), 502)));
    signal?.addEventListener('abort', () => {
      socket.destroy();      // 호출한 쪽이 더는 결과를 기다리지 않는다
      reject(new Fault(m('srvother.tls.cancelled'), 499));
    }, { once: true });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Fault(m('srvother.tls.peerTimeout'), 504));
    });
  });
}

// 사설 TLS 서버. handler({ req, res, remote, readJson })가 값을 돌려주면 200 JSON으로 응답하고, undefined면 handler가 직접 응답한 것이다.
// Fault는 상태 코드와 메시지로 응답하고, 그 밖의 오류는 fallbackStatus와 fallbackMessage로만 응답한다(내부 오류 내용은 내보내지 않는다).
export async function privateTlsServer({ cert, key, host, port, maxBodyBytes = 16384, handler, rejectBrowsers = true, allowRemote = lanAddress,
fallbackStatus = 400, fallbackMessage = '요청을 처리하지 못했습니다.' }) {
  const sockets = new Set();
  const reply = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  const server = https.createServer({ cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10000 }, async (req, res) => {
    try {
      const remote = plainAddress(req.socket.remoteAddress);
      check(allowRemote(remote), m('srvother.tls.sameNetwork'), 403);
      if (rejectBrowsers) check(!req.headers.origin && !req.headers.cookie, m('srvother.tls.noBrowser'), 403);
      const bodyLimit = typeof maxBodyBytes === 'function' ? maxBodyBytes(req) : maxBodyBytes;
      check(Number.isSafeInteger(bodyLimit) && bodyLimit > 0, m('srvother.tls.limitConfig'), 500);
      const readJson = async () => {
        check(req.headers['content-type']?.split(';')[0] === 'application/json', m('srvother.tls.jsonRequired'), 415);
        let size = 0;
        const parts = [];
        for await (const part of req) {
          size += part.length;
          check(size <= bodyLimit, m('srvother.tls.bodyTooLarge'), 413);
          parts.push(part);
        }
        let input;
        try {
          input = JSON.parse(Buffer.concat(parts).toString());
        } catch {
          throw new Fault(m('srvother.tls.jsonFormat'));
        }
        check(input && typeof input === 'object' && !Array.isArray(input), m('srvother.tls.jsonObject'));
        return input;
      };
      const result = await handler({ req, res, remote, readJson });
      if (result !== undefined && !res.headersSent) reply(res, 200, result);
    } catch (error) {
      if (!res.headersSent) reply(res, error.status || fallbackStatus, { error: error.status ? error.message : fallbackMessage });
      else res.end();
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, sockets, port: server.address().port, reply,
    // 열린 소켓까지 모두 닫는다.
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      server.close(() => {
        sockets.clear();
        resolve();
      });
    }) };
}
