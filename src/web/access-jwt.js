// WO-9a: Cloudflare Access(Zero Trust)가 서명한 로그인 토큰(JWT)의 검증. 외부 패키지 없이 node:crypto만 쓴다.
// 이 모듈은 설정 값 검사, JWKS(공개 키 목록) 가져오기·캐시, 토큰 검증만 한다. 세션·쿠키·회수는 서버(9b)가 맡는다.
// JWKS 가져오기는 이 서버의 유일한 바깥 HTTPS 요청이다: 주소는 팀 도메인으로 고정, 5초 타임아웃, 64KiB 상한, 리다이렉트를 따라가지 않는다.
import https from 'node:https';
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { msgError } from '../core/util.js';
import { m, isMsg } from '../../public/i18n/index.js';

export const ACCESS_SESSION_MAX = 30 * 86400, ACCESS_SESSION_DEFAULT = 30 * 86400;
export const CLOCK_SKEW_SECONDS = 60;
const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const AUD = /^[a-f0-9]{16,128}$/;
const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_TOKEN = 8192, MAX_EMAILS = 50, MAX_AUDS = 3;

// 검증 실패. reason은 진단용 종류(서명·aud·만료 등)이고 응답에는 내보내지 않는다(서버는 "로그인이 필요합니다."만 답한다).
export class AccessDenied extends Error {
  constructor(reason) {
    const msg = m('srvother.jwt.loginRequired');
    super(String(msg));
    this.msg = msg;
    this.reason = reason;
    this.status = 401;
  }
}
const deny = reason => { throw new AccessDenied(reason); };

// auth/access.json의 내용을 검사해 정규화한다. 잘못되면 이유를 담은 Error를 던진다(호출하는 쪽이 공개 접속을 닫는다).
export function parseAccessConfig(input) {
  const fail = message => { throw msgError(message); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(m('srvother.jwt.configObject'));
  const allowed = new Set(['version', 'enabled', 'teamDomain', 'aud', 'emails', 'sessionSeconds']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail(m('srvother.jwt.unknownKey', key.slice(0, 40)));
  if (input.version !== 1) fail(m('srvother.jwt.version'));
  if (typeof input.enabled !== 'boolean') fail(m('srvother.common.enabledBool'));
  const rawDomain = typeof input.teamDomain === 'string' ? input.teamDomain.trim() : '';
  const teamDomain = /^[\x20-\x7e]*$/.test(rawDomain) ? rawDomain.toLowerCase() : '';      // 소문자로 바꾸기 전에 ASCII만(U+212A 같은 글자가 ASCII로 접히지 않게)
  if (!TEAM_DOMAIN.test(teamDomain)) fail(m('srvother.jwt.teamDomain'));
  const auds = (Array.isArray(input.aud) ? input.aud : [input.aud]).map(value => (typeof value === 'string' ? value.trim().toLowerCase() : ''));
  if (!auds.length || auds.length > MAX_AUDS || !auds.every(value => AUD.test(value))) fail(m('srvother.jwt.aud', MAX_AUDS));
  if (!Array.isArray(input.emails) || !input.emails.length || input.emails.length > MAX_EMAILS) fail(m('srvother.jwt.emails', MAX_EMAILS));
  const emails = input.emails.map(value => (typeof value === 'string' ? value.trim().toLowerCase() : ''));
  emails.forEach((email, index) => { if (!EMAIL.test(email)) fail(m('srvother.jwt.emailFormat', index + 1)); });
  if (new Set(emails).size !== emails.length) fail(m('srvother.jwt.emailDuplicate'));
  const sessionSeconds = input.sessionSeconds === undefined ? ACCESS_SESSION_DEFAULT : input.sessionSeconds;
  if (!Number.isInteger(sessionSeconds) || sessionSeconds < 60 || sessionSeconds > ACCESS_SESSION_MAX)
    fail(m('srvother.jwt.sessionSeconds', ACCESS_SESSION_MAX));
  return { version: 1, enabled: input.enabled, teamDomain, aud: [...new Set(auds)], emails, sessionSeconds };
}

export const jwksUrl = teamDomain => `https://${teamDomain}/cdn-cgi/access/certs`;

// JSON 하나를 가져온다. 상태 200·JSON 형식만 받고 리다이렉트는 따라가지 않으며 크기·시간을 제한한다.
export function fetchJson(url, { timeoutMs = 5000, maxBytes = 65536, request = https.request } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const req = request(url, { method: 'GET', headers: { accept: 'application/json' } }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        req.destroy();
        return done(msgError(m('srvother.jwt.jwksStatus', res.statusCode)));
      }
      if (!/^application\/json\s*(;|$)/i.test(String(res.headers['content-type'] || '').trim())) {      // 'application/json' 뒤는 끝이거나 ';'(charset 등)여야 한다
        res.resume();
        req.destroy();
        return done(msgError(m('srvother.jwt.jwksNotJson')));
      }
      const parts = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          done(msgError(m('srvother.jwt.jwksTooLarge')));
          return;
        }
        parts.push(chunk);
      });
      res.on('end', () => {
        try {
          done(null, JSON.parse(Buffer.concat(parts).toString('utf8')));
        } catch {
          done(msgError(m('srvother.jwt.jwksUnreadable')));
        }
      });
      res.on('error', error => done(error));
    });
    const timer = setTimeout(() => {
      req.destroy();
      done(msgError(m('srvother.jwt.jwksTimeout')));
    }, timeoutMs);
    req.on('error', error => done(error));
    req.end();
  });
}

// 공개 키 목록의 캐시. 1시간마다 새로 가져오고, 모르는 kid가 오면 분당 한 번까지 다시 가져온다(키 회전).
// 가져오기에 실패하면 마지막 성공 캐시를 계속 쓰고, 캐시가 아예 없으면 실패(fail-closed)한다.
export class AccessKeys {
  constructor({ teamDomain, fetch = fetchJson, now = Date.now, ttlMs = 3600000, retryMs = 60000, noCacheRetryMs = 10000, maxStaleMs = 7 * 86400000,
    url = jwksUrl(teamDomain) }) {
    Object.assign(this, { fetch, now, ttlMs, retryMs, url, noCacheRetryMs, maxStaleMs });
    this.keys = null;
    this.fetchedAt = 0;
    this.attemptedAt = -Infinity;
    this.lastError = null;
    this.lastErrorMsg = null;
    this.loading = null;
  }
  status() {
    const age = this.keys ? this.now() - this.fetchedAt : null;
    return {
      cachedAt: this.keys ? this.fetchedAt : null, keys: this.keys?.size || 0, ok: Boolean(this.keys) && !this.lastError, error: this.lastError, ...(this.lastError && this.lastErrorMsg ? { errorMsg: this.lastErrorMsg } : {}),
      stale: age !== null && age >= this.ttlMs, expired: age !== null && age >= this.maxStaleMs
    };
  }
  async load() {
    if (this.loading) return this.loading;
    this.attemptedAt = this.now();
    this.loading = (async () => {
      try {
        const body = await this.fetch(this.url);
        const keys = new Map();
        for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
          if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.kid || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue;
          if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue;
          if (jwk.use !== undefined && jwk.use !== 'sig') continue;
          try {
            const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
            const details = key.asymmetricKeyDetails || {};
            if ((details.modulusLength || 0) < 2048 || details.modulusLength > 8192) continue;
            if (!(details.publicExponent >= 65537n && details.publicExponent < 2n ** 64n)) continue;      // 너무 작거나 비정상적인 공개 지수는 쓰지 않는다
            keys.set(jwk.kid, key);
          } catch { /* 읽을 수 없는 키는 건너뛴다 */ }
        }
        if (!keys.size) throw msgError(m('srvother.jwt.jwksNoKeys'));
        this.keys = keys;
        this.fetchedAt = this.now();
        this.lastError = null;
        this.lastErrorMsg = null;
      } catch (error) {
        this.lastError = String(error?.message || error).slice(0, 200);
        this.lastErrorMsg = isMsg(error?.msg) ? error.msg : null;
        throw error;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }
  async key(kid) {
    if (this.loading) await this.loading.catch(() => {});      // 가져오는 중이면 그 결과를 함께 쓴다
    const now = this.now(), expired = Boolean(this.keys) && now - this.fetchedAt >= this.maxStaleMs;
    // 쓸 수 있는 캐시가 없거나(처음·7일 넘음) 이미 거절 중이면 복구를 10초 간격으로, 쓸 수 있는 캐시가 있으면 60초 간격으로 다시 가져온다.
    const canRetry = now - this.attemptedAt >= (this.keys && !expired ? this.retryMs : this.noCacheRetryMs);
    const stale = !this.keys || now - this.fetchedAt >= this.ttlMs;
    if (stale && canRetry) await this.load().catch(() => {});
    let key = this.keys?.get(kid);
    if (!key && this.keys && this.now() - this.attemptedAt >= this.retryMs) {
      await this.load().catch(() => {});
      key = this.keys?.get(kid);
    }
    if (!this.keys) deny('jwks');
    if (this.now() - this.fetchedAt >= this.maxStaleMs) deny('jwks-stale');      // 조회가 오래 실패한 캐시는 쓰지 않는다
    if (!key) deny('kid');
    return key;
  }
}

const base64url = /^[A-Za-z0-9_-]+$/;
function decodePart(part, reason) {
  if (!base64url.test(part)) deny(reason);
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) deny(reason);
    return value;
  } catch (error) {
    if (error instanceof AccessDenied) throw error;
    return deny(reason);
  }
}

// 토큰 하나를 검증하고 { email, exp, iat }을 돌려준다. 실패하면 AccessDenied(reason)를 던진다.
export async function verifyAccessJwt(token, { config, keys, now = Date.now }) {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN) deny('format');
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(part => part.length)) deny('format');
  const header = decodePart(parts[0], 'format'), claims = decodePart(parts[1], 'format');
  if (header.alg !== 'RS256') deny('alg');
  if (typeof header.kid !== 'string' || !header.kid || header.kid.length > 200) deny('kid');
  if (!base64url.test(parts[2])) deny('format');
  const key = await keys.key(header.kid);
  const signed = verifySignature('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
  if (!signed) deny('signature');
  if (claims.iss !== `https://${config.teamDomain}`) deny('iss');
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.some(value => typeof value === 'string' && config.aud.includes(value.toLowerCase()))) deny('aud');
  const seconds = Math.floor(now() / 1000);
  if (!Number.isFinite(claims.exp) || seconds > claims.exp + CLOCK_SKEW_SECONDS || claims.exp > seconds + 365 * 86400) deny('exp');
  if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || seconds < claims.nbf - CLOCK_SKEW_SECONDS)) deny('nbf');
  if (claims.iat !== undefined && (!Number.isFinite(claims.iat) || claims.iat > seconds + CLOCK_SKEW_SECONDS)) deny('iat');
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!email) deny('email');
  if (!config.emails.includes(email)) deny('email');
  return { email, exp: claims.exp, iat: claims.iat ?? null };
}
