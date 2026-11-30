import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { AccessDenied, AccessKeys, fetchJson, parseAccessConfig, verifyAccessJwt } from '../src/web/access-jwt.js';

// WO-9a: Cloudflare Access JWT 검증. 가짜 JWKS 서버(로컬 HTTP)와 node:crypto로 만든 RSA 키·JWT만 쓴다(실제 Cloudflare 접속 없음).
const TEAM = 'fixture-team.cloudflareaccess.com', AUD = 'a'.repeat(64), EMAIL = 'owner@example.com';
const NOW = 1_800_000_000_000;
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
function keypair(kid) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  return { kid, privateKey, jwk: { kty: 'RSA', alg: 'RS256', use: 'sig', kid, n: jwk.n, e: jwk.e } };
}
function token(pair, claims = {}, header = {}, { tamper = false } = {}) {
  const seconds = Math.floor(NOW / 1000);
  const head = b64({ alg: 'RS256', kid: pair.kid, typ: 'JWT', ...header });
  const body = b64({ iss: `https://${TEAM}`, aud: [AUD], email: EMAIL, iat: seconds - 10, nbf: seconds - 10, exp: seconds + 3600, ...claims });
  const signature = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), pair.privateKey).toString('base64url');
  return `${head}.${body}.${tamper ? (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1) : signature}`;
}
const config = parseAccessConfig({ version: 1, enabled: true, teamDomain: TEAM, aud: AUD, emails: [EMAIL, 'second@example.com'] });

// 가짜 JWKS 서버: 응답 방식을 시험이 바꾼다.
async function jwksServer(t, initial) {
  const state = { keys: initial, hits: 0, mode: 'ok', body: null };
  const server = http.createServer((req, res) => {
    state.hits++;
    // 실패 방식마다 본문은 '쓸 수 있는 올바른 키 목록'이다: 상태·형식·크기 검사가 없으면 성공해 버리므로 각 검사를 따로 잡는다.
    const good = JSON.stringify({ keys: state.keys.map(pair => pair.jwk) });
    if (state.mode === 'redirect') {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere', 'Content-Type': 'application/json' });
      res.end(good);
      return;
    }
    if (state.mode === 'status') { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(good); return; }
    if (state.mode === 'html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(good); return; }
    if (state.mode === 'hang') return;
    if (state.mode === 'prefix') { res.writeHead(200, { 'Content-Type': 'application/jsonx' }); res.end(good); return; }
    if (state.mode === 'wrongtype') { res.writeHead(200, { 'Content-Type': 'text/x-json' }); res.end(good); return; }
    if (state.mode === 'charset') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(good); return; }
    if (state.mode === 'huge') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: state.keys.map(pair => pair.jwk), pad: 'x'.repeat(200000) }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(state.body ?? good);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  state.url = `http://127.0.0.1:${server.address().port}/cdn-cgi/access/certs`;
  return state;
}
function keysFor(state, clock = { now: NOW }, extra = {}) {
  const fetch = url => fetchJson(url, { request: http.request, ...extra });
  return { keys: new AccessKeys({ teamDomain: TEAM, now: () => clock.now, url: state.url, fetch }), clock };
}
const verify = (value, k, options = {}) => verifyAccessJwt(value, { config, keys: k.keys, now: () => k.clock.now, ...options });
const denied = async (promise, reason) => {
  await assert.rejects(promise, error => error instanceof AccessDenied && error.status === 401 && error.message === '로그인이 필요합니다.' && error.reason === reason,
    `expected a denial for ${reason}`);
};

test('config: the file is checked strictly and normalised (team domain, AUD tags, emails, session length)', () => {
  const ok = parseAccessConfig({ version: 1, enabled: false, teamDomain: ` ${TEAM.toUpperCase()} `, aud: [AUD.toUpperCase(), 'b'.repeat(32)],
    emails: [' Owner@Example.com '] });
  assert.deepEqual([ok.teamDomain, ok.aud.length, ok.emails, ok.sessionSeconds, ok.enabled], [TEAM, 2, [EMAIL], 30 * 86400, false]);
  const base = { version: 1, enabled: true, teamDomain: TEAM, aud: AUD, emails: [EMAIL] };
  for (const [label, patch] of [['unknown key', { extra: 1 }], ['version', { version: 2 }], ['enabled type', { enabled: 'yes' }],
    ['team domain host', { teamDomain: 'evil.example.com' }], ['team domain path', { teamDomain: `${TEAM}/x` }],
    ['team domain scheme', { teamDomain: `https://${TEAM}` }],
    ['aud not hex', { aud: 'zz'.repeat(20) }], ['aud empty', { aud: [] }], ['too many aud', { aud: [AUD, AUD, AUD, AUD] }], ['no emails', { emails: [] }],
    ['wildcard', { emails: ['*@example.com'] }], ['domain only', { emails: ['@example.com'] }], ['duplicate email', { emails: [EMAIL, EMAIL.toUpperCase()] }],
    ['not an email', { emails: ['nobody'] }], ['session too long', { sessionSeconds: 30 * 86400 + 1 }], ['session too short', { sessionSeconds: 59 }],
    ['session type', { sessionSeconds: '3600' }]]) {
    assert.throws(() => parseAccessConfig({ ...base, ...patch }), Error, label);
  }
  assert.throws(() => parseAccessConfig(null));
  assert.throws(() => parseAccessConfig([]));
  assert.equal(parseAccessConfig({ ...base, sessionSeconds: 60 }).sessionSeconds, 60);
  assert.equal(parseAccessConfig({ ...base, sessionSeconds: 30 * 86400 }).sessionSeconds, 30 * 86400);
});

test('a valid token passes and gives the lowercase email; the audience may be a string or one of several', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state);
  assert.equal((await verify(token(pair), k)).email, EMAIL);
  assert.equal((await verify(token(pair, { aud: AUD }), k)).email, EMAIL, 'a plain string audience');
  assert.equal((await verify(token(pair, { aud: ['other', AUD] }), k)).email, EMAIL, 'one of several audiences');
  assert.equal((await verify(token(pair, { email: 'Second@Example.com' }), k)).email, 'second@example.com', 'case is folded');
  assert.equal(state.hits, 1, 'the key list was fetched once and cached');
});

test('every refusal is a plain 401 with a private reason (expiry, audience, issuer, signature, algorithm tricks, format)', async t => {
  const pair = keypair('k1'), other = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state), seconds = Math.floor(NOW / 1000);
  await denied(verify(token(pair, { exp: seconds - 61 }), k), 'exp');
  await denied(verify(token(pair, { exp: 'soon' }), k), 'exp');
  await denied(verify(token(pair, { exp: undefined }), k), 'exp');
  await denied(verify(token(pair, { nbf: seconds + 61 }), k), 'nbf');
  await denied(verify(token(pair, { iat: seconds + 61 }), k), 'iat');
  await denied(verify(token(pair, { aud: ['c'.repeat(64)] }), k), 'aud');
  await denied(verify(token(pair, { aud: undefined }), k), 'aud');
  await denied(verify(token(pair, { iss: 'https://evil.cloudflareaccess.com' }), k), 'iss');
  await denied(verify(token(pair, { iss: `http://${TEAM}` }), k), 'iss');
  await denied(verify(token(pair, {}, {}, { tamper: true }), k), 'signature');
  await denied(verify(token(other), k), 'signature');            // 같은 kid, 다른 키로 서명
  await denied(verify(token(pair, {}, { alg: 'none' }), k), 'alg');
  await denied(verify(token(pair, {}, { alg: 'RS512' }), k), 'alg');
  await denied(verify(token(pair, {}, { kid: undefined }), k), 'kid');
  const head = b64({ alg: 'HS256', kid: 'k1' }), body = b64({ iss: `https://${TEAM}`, aud: [AUD], email: EMAIL, exp: seconds + 3600 });
  await denied(verify(`${head}.${body}.${createHmac('sha256', 'x').update(`${head}.${body}`).digest('base64url')}`, k), 'alg');
  for (const bad of [undefined, null, '', 'a.b', 'a.b.c.d', '..', `${b64('x')}.${b64('y')}.sig`, 'x'.repeat(8193), `${b64('[]')}.${b64('{}')}.zz`, 'a b.c.d']) {
    await denied(verify(bad, k), 'format');
  }
});

test('the clock skew is ±60 seconds at the boundary', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state), seconds = Math.floor(NOW / 1000);
  assert.equal((await verify(token(pair, { exp: seconds - 60 }), k)).email, EMAIL, 'expired 60 s ago is still accepted');
  await denied(verify(token(pair, { exp: seconds - 61 }), k), 'exp');
  assert.equal((await verify(token(pair, { nbf: seconds + 60, iat: seconds + 60 }), k)).email, EMAIL, 'valid in 60 s is accepted');
  await denied(verify(token(pair, { nbf: seconds + 61, iat: seconds }), k), 'nbf');
});

test('only an allowed e-mail passes; a token without an e-mail (a service token) never does', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state);
  await denied(verify(token(pair, { email: 'stranger@example.com' }), k), 'email');
  await denied(verify(token(pair, { email: undefined }), k), 'email');
  await denied(verify(token(pair, { email: '' }), k), 'email');
  await denied(verify(token(pair, { email: 42 }), k), 'email');
  await denied(verify(token(pair, { email: undefined, common_name: 'service' }), k), 'email');
  await denied(verify(token(pair, { email: 'owner@example.com.evil.test' }), k), 'email');
});

test('keys: rotation is followed with at most one refetch per minute, and the key list refreshes after an hour', async t => {
  const first = keypair('k1'), second = keypair('k2'), state = await jwksServer(t, [first]), k = keysFor(state);
  assert.equal((await verify(token(first), k)).email, EMAIL);
  assert.equal(state.hits, 1);
  state.keys = [first, second];
  await denied(verify(token(second), k), 'kid');      // 방금 가져왔으니 1분 안에는 다시 가져오지 않는다
  assert.equal(state.hits, 1, 'no refetch inside the minute');
  k.clock.now += 61_000;
  const later = Math.floor(k.clock.now / 1000);
  assert.equal((await verify(token(second, { exp: later + 3600, nbf: later - 10 }), k)).email, EMAIL, 'after a minute the unknown kid triggers one refetch');
  assert.equal(state.hits, 2);
  await denied(verify(token(keypair('k9'), { exp: Math.floor(k.clock.now / 1000) + 3600 }), k), 'kid');
  assert.equal(state.hits, 2, 'an unknown kid right after a refetch does not hammer the server');
  state.keys = [second];
  k.clock.now += 3_600_000;
  assert.equal((await verify(token(second, { exp: Math.floor(k.clock.now / 1000) + 3600, nbf: Math.floor(k.clock.now / 1000) - 10 }), k)).email, EMAIL);
  assert.equal(state.hits, 3, 'the cache expired after an hour and was refreshed');
  await denied(verify(token(first, { exp: Math.floor(k.clock.now / 1000) + 3600, nbf: Math.floor(k.clock.now / 1000) - 10 }), k), 'kid');
});

test('JWKS failure: the last good cache keeps working, without a cache everything is refused (fail closed)', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state);
  state.mode = 'status';
  await denied(verify(token(pair), k), 'jwks');
  assert.equal(k.keys.status().ok, false);
  assert.match(k.keys.status().error, /500/);
  state.mode = 'ok';
  k.clock.now += 61_000;
  const fresh = (extra = {}) => token(pair, { exp: Math.floor(k.clock.now / 1000) + 3600, nbf: Math.floor(k.clock.now / 1000) - 10, ...extra });
  assert.equal((await verify(fresh(), k)).email, EMAIL, 'recovers when the server answers again');
  state.mode = 'status';
  k.clock.now += 3_600_000 + 61_000;
  assert.equal((await verify(fresh(), k)).email, EMAIL, 'a stale cache is still used while the refresh fails');
  assert.equal(k.keys.status().ok, false, 'and the failure is visible to local diagnostics');
  assert.equal(k.keys.status().keys, 1);
});

test('JWKS fetching is bounded: redirects are not followed, a non-JSON or oversized answer, a hang and an empty key list are failures', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]);
  for (const mode of ['redirect', 'status', 'html', 'huge']) {
    state.mode = mode;
    const k = keysFor(state);
    await denied(verify(token(pair), k), 'jwks');
    assert.equal(k.keys.status().keys, 0, mode);
  }
  state.mode = 'hang';
  const slow = keysFor(state, { now: NOW }, { timeoutMs: 150 }), began = Date.now();
  await denied(verify(token(pair), slow), 'jwks');
  assert.ok(Date.now() - began < 3000, 'the request gave up after the timeout');
  assert.match(slow.keys.status().error, /시간 초과/);
  state.mode = 'ok';
  state.body = JSON.stringify({ keys: [] });
  await denied(verify(token(pair), keysFor(state)), 'jwks');
  state.body = JSON.stringify({ keys: [{ kty: 'EC', kid: 'k1', crv: 'P-256', x: 'a', y: 'b' }, { kty: 'RSA', kid: 'k1', n: 'AQAB', e: 'AQAB' }] });
  await denied(verify(token(pair), keysFor(state)), 'jwks');
});

test('a key shorter than 2048 bits and a key marked for another algorithm are never used', async t => {
  const small = (() => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const jwk = publicKey.export({ format: 'jwk' });
    return { kid: 'small', privateKey, jwk: { kty: 'RSA', alg: 'RS256', use: 'sig', kid: 'small', n: jwk.n, e: jwk.e } };
  })();
  const state = await jwksServer(t, [small]);
  await denied(verify(token(small), keysFor(state)), 'jwks');
  const pair = keypair('k1');
  state.keys = [{ ...pair, jwk: { ...pair.jwk, alg: 'RS512' } }];
  await denied(verify(token(pair), keysFor(state)), 'jwks');
  state.keys = [{ ...pair, jwk: { ...pair.jwk, use: 'enc' } }];
  await denied(verify(token(pair), keysFor(state)), 'jwks');
});

test('concurrent requests share one key-list fetch', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state);
  const results = await Promise.all(Array.from({ length: 8 }, () => verify(token(pair), k)));
  assert.equal(results.length, 8);
  assert.equal(state.hits, 1);
});

test('without a cache a failing key list is retried at most every ten seconds, not once per request', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]);
  state.mode = 'status';
  const k = keysFor(state);
  for (let i = 0; i < 10; i++) await denied(verify(token(pair), k), 'jwks');
  assert.equal(state.hits, 1, 'ten requests inside ten seconds made one outbound fetch');
  await Promise.all(Array.from({ length: 5 }, () => verify(token(pair), k).catch(() => null)));
  assert.equal(state.hits, 1, 'concurrent requests do not add fetches either');
  k.clock.now += 10_000;
  await denied(verify(token(pair), k), 'jwks');
  assert.equal(state.hits, 2, 'after ten seconds one more attempt is made');
  state.mode = 'ok';
  k.clock.now += 10_000;
  const later = Math.floor(k.clock.now / 1000);
  assert.equal((await verify(token(pair, { exp: later + 3600, nbf: later - 10 }), k)).email, EMAIL, 'and it recovers when the server answers');
});

test('a cache that could not be refreshed for seven days is no longer trusted (fail closed) and diagnostics say so', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state);
  assert.equal((await verify(token(pair), k)).email, EMAIL);
  state.mode = 'status';
  const at = days => {
    k.clock.now = NOW + days * 86_400_000;
    const seconds = Math.floor(k.clock.now / 1000);
    return token(pair, { exp: seconds + 3600, nbf: seconds - 10, iat: seconds - 10 });
  };
  assert.equal((await verify(at(6.9), k)).email, EMAIL, 'a cache just under seven days old still works while fetching fails');
  assert.deepEqual([k.keys.status().stale, k.keys.status().expired], [true, false]);
  await denied(verify(at(7.1), k), 'jwks-stale');
  assert.deepEqual([k.keys.status().stale, k.keys.status().expired, k.keys.status().cachedAt], [true, true, NOW]);
  state.mode = 'ok';
  assert.equal((await verify(at(7.2), k)).email, EMAIL, 'a successful fetch ends the lockout');
  assert.equal(k.keys.status().expired, false);
});

test('config: the team domain must be plain ASCII before it is lower-cased (no look-alike letters)', () => {
  const base = { version: 1, enabled: true, aud: AUD, emails: [EMAIL] };
  for (const domain of ['team\u212A.cloudflareaccess.com', 'tｅam.cloudflareaccess.com', 'team.cloudflareaccess.com\u212A', 'tëam.cloudflareaccess.com']) {
    assert.throws(() => parseAccessConfig({ ...base, teamDomain: domain }), Error, domain);
  }
  assert.equal(parseAccessConfig({ ...base, teamDomain: TEAM.toUpperCase() }).teamDomain, TEAM);
});

test('the key list must be application/json (a charset suffix is fine, text/x-json is not)', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]);
  state.mode = 'charset';
  assert.equal((await verify(token(pair), keysFor(state))).email, EMAIL);
  state.mode = 'wrongtype';
  await denied(verify(token(pair), keysFor(state)), 'jwks');
});

test('keys with a tiny public exponent or an absurd size are never used', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]);
  state.keys = [{ ...pair, jwk: { ...pair.jwk, e: 'Aw' } }];      // e = 3
  await denied(verify(token(pair), keysFor(state)), 'jwks');
  state.keys = [{ ...pair, jwk: { ...pair.jwk, e: Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 1]).toString('base64url') } }];      // e = 2^64 + 1
  await denied(verify(token(pair), keysFor(state)), 'jwks');
  const huge = Buffer.concat([Buffer.from([0x80]), Buffer.alloc(1100, 0xab), Buffer.from([0x01])]).toString('base64url');      // ~8.8k bits
  state.keys = [{ ...pair, jwk: { ...pair.jwk, n: huge } }];
  await denied(verify(token(pair), keysFor(state)), 'jwks');
});

test('a token that expires more than a year from now is refused even when everything else is right', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state), seconds = Math.floor(NOW / 1000);
  assert.equal((await verify(token(pair, { exp: seconds + 364 * 86400 }), k)).email, EMAIL);
  await denied(verify(token(pair, { exp: seconds + 366 * 86400 }), k), 'exp');
});

test('a content type that only starts with application/json (application/jsonx) is refused; a parameter after a semicolon is fine', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]);
  state.mode = 'prefix';
  await denied(verify(token(pair), keysFor(state)), 'jwks');
  state.mode = 'charset';
  assert.equal((await verify(token(pair), keysFor(state))).email, EMAIL);
});

test('once the cache is too old to trust, recovery is attempted every ten seconds, not every sixty', async t => {
  const pair = keypair('k1'), state = await jwksServer(t, [pair]), k = keysFor(state);
  assert.equal((await verify(token(pair), k)).email, EMAIL);
  state.mode = 'status';
  const at = ms => {
    k.clock.now = NOW + ms;
    const seconds = Math.floor(k.clock.now / 1000);
    return token(pair, { exp: seconds + 3600, nbf: seconds - 10, iat: seconds - 10 });
  };
  const week = 8 * 86_400_000;
  await denied(verify(at(week), k), 'jwks-stale');
  const hits = state.hits;
  await denied(verify(at(week + 5_000), k), 'jwks-stale');
  assert.equal(state.hits, hits, 'five seconds later: no new fetch');
  state.mode = 'ok';
  assert.equal((await verify(at(week + 10_000), k)).email, EMAIL, 'ten seconds later the server is asked again and the lockout ends');
  assert.equal(state.hits, hits + 1);
});
