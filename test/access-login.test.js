import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { spawnSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { ExternalAccess, setUser, setAccess, addAccessEmail, removeAccessEmail, enableAccess, enableAccessChecked, readAccessStatus,
  checkAccessKeys } from '../src/web/external-access.js';
import { fetchJson } from '../src/web/access-jwt.js';
import { startServer } from '../src/web/server.js';

// WO-9b: Cloudflare Access 로그인의 서버 통합. 가짜 로컬 JWKS 서버와 node:crypto로 만든 RSA 키·JWT만 쓴다(실제 Cloudflare 접속 없음).
const HOST = 'review.example.com', TEAM = 'fixture-team.cloudflareaccess.com', AUD = 'c'.repeat(64);
const OWNER = 'owner@example.com', GUEST = 'guest@example.com', PASSWORD = 'review-old-password';
const pair = (() => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, jwk: { kty: 'RSA', alg: 'RS256', use: 'sig', kid: 'k1', n: jwk.n, e: jwk.e } };
})();
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(claims = {}) {
  const seconds = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const body = b64({ iss: `https://${TEAM}`, aud: [AUD], email: OWNER, iat: seconds - 10, nbf: seconds - 10, exp: seconds + 3600, ...claims });
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), pair.privateKey).toString('base64url')}`;
}
const accessConfig = (patch = {}) => ({ version: 1, enabled: true, teamDomain: TEAM, aud: AUD, emails: [OWNER, GUEST], ...patch });

async function world(t, { access = accessConfig(), password = true } = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-access-login-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'auth'), { mode: 0o700 });
  await writeFile(path.join(dir, 'auth', 'public.json'), JSON.stringify({ publicOrigin: `https://${HOST}` }), { mode: 0o600 });
  if (password) await setUser(dir, 'fixture-user', PASSWORD);
  const accessFile = path.join(dir, 'auth', 'access.json');
  const writeAccess = value => writeFile(accessFile, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  if (access) await writeAccess(access);
  const jwks = http.createServer(async (req, res) => {
    if (jwks.hold) await jwks.hold;      // 시험이 키 목록 응답을 붙들어 둔다(검증 중에 일어나는 변화를 만들려고)
    if (jwks.down) { res.writeHead(500); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ keys: [pair.jwk] }));
  });
  await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { jwks.closeAllConnections?.(); jwks.close(resolve); }));
  const accessFetch = () => fetchJson(`http://127.0.0.1:${jwks.address().port}/certs`, { request: http.request });
  const store = new Store(), live = [];
  const start = async () => {
    const engine = new Engine(store, { adapters: { probes: {}, close() {} } });
    const external = await new ExternalAccess({ store, dataDir: dir, accessFetch }).init();
    const web = await startServer({ store, engine, external, port: 0, onDiagnostic() {} });
    const item = { engine, external, web };
    live.push(item);
    return item;
  };
  const stop = async item => {
    await item.web.close();
    item.external.close();
    await item.engine.shutdown();
    live.splice(live.indexOf(item), 1);
  };
  t.after(async () => {
    for (const item of [...live]) await stop(item);
    store.close();
  });
  return { dir, store, start, stop, writeAccess, jwks };
}
function request(web, endpoint, { method = 'GET', headers = {}, body, host = HOST, origin = `https://${HOST}` } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(web.origin + endpoint, { method, headers: { Host: host, ...(origin ? { Origin: origin } : {}), ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* 본문이 JSON이 아니다 */ }
        resolve({ status: res.statusCode, setCookie: res.headers['set-cookie']?.[0] || null, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const accessLogin = (web, token, { headers = {}, ...extra } = {}) => request(web, '/api/access/login',
  { method: 'POST', headers: { ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...headers }, ...extra });
const cookieOf = result => result.setCookie?.split(';')[0] || null;
const state = (web, cookie) => request(web, '/api/state', { headers: { Cookie: cookie } }).then(result => result.status);
const passwordLogin = web => request(web, '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'fixture-user', password: PASSWORD }) });
function openStream(web, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request(web.origin + '/api/events', { headers: { Host: HOST, Origin: `https://${HOST}`, Cookie: cookie } }, res => {
      const closed = new Promise(done => { res.on('end', () => done('ended')); res.on('close', () => done('ended')); });
      res.once('data', () => resolve({ status: res.statusCode, closed }));
    });
    req.on('error', reject);
    req.end();
  });
}
const within = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('open'), ms))]);

test('with no access.json nothing changes: password login is open, the Access endpoint does not exist', async t => {
  const w = await world(t, { access: null }), { web, external } = await w.start();
  assert.equal(external.accessEnabled(), false);
  assert.equal((await request(web, '/api/login/status')).json.enabled, true);
  const missing = await accessLogin(web, jwt());
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, '외부 접속이 꺼져 있습니다.', 'the same answer as any other switched-off external feature');
  const login = await passwordLogin(web);
  assert.equal(login.status, 200);
  assert.equal(await state(web, cookieOf(login)), 200);
});

test('a valid Access token becomes a browser session: cookie, CSRF token, fixed expiry, access: user name, normal API use', async t => {
  const w = await world(t), { web, external } = await w.start();
  const status = await request(web, '/api/login/status');
  assert.deepEqual([status.json.enabled, status.json.access, status.json.public], [false, true, true], 'the screen is told to use Access, not a password form');
  const login = await accessLogin(web, jwt());
  assert.equal(login.status, 200);
  assert.ok(login.json.csrf);
  assert.match(login.setCookie, /^roundtable=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure/);
  const cookie = cookieOf(login);
  assert.equal(await state(web, cookie), 200);
  const stored = w.store.get('meta', 'browser-sessions').sessions.map(([, session]) => session).find(session => session.via === 'access');
  assert.deepEqual([stored.public, stored.username, stored.generation], [true, `access:${OWNER}`, 0]);
  assert.ok(stored.expiresAt <= Date.now() + 3600 * 1000 + 5000, 'the one-hour token is shorter than the 30-day setting, so it sets the end');
  assert.equal(external.generationOf(`access:${OWNER}`), 0);
  const later = await request(web, '/api/state', { headers: { Cookie: cookie } });
  assert.equal(later.setCookie === null || /Max-Age=\d+/.test(later.setCookie), true);
});

test('the session never outlives the token, and an Access session is not extended while in use', async t => {
  const w = await world(t), { web } = await w.start();
  const soon = Math.floor(Date.now() / 1000) + 300;
  const login = await accessLogin(web, jwt({ exp: soon }));
  assert.equal(login.status, 200);
  const session = w.store.get('meta', 'browser-sessions').sessions.map(([, value]) => value).find(value => value.via === 'access');
  assert.ok(session.expiresAt <= soon * 1000, 'the session ends with the token');
  assert.ok(Number(/Max-Age=(\d+)/.exec(login.setCookie)[1]) <= 300);
  const before = session.expiresAt;
  await state(web, cookieOf(login));
  const after = w.store.get('meta', 'browser-sessions').sessions.map(([, value]) => value).find(value => value.via === 'access');
  assert.equal(after.expiresAt, before, 'use does not extend an Access session');
});

test('every bad token is the same plain 401: no header, expired, wrong audience, wrong signature, e-mail not allowed, no e-mail', async t => {
  const w = await world(t), { web, external } = await w.start();
  const parts = jwt().split('.'), tampered = [parts[0], parts[1], (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1)].join('.');
  const seconds = Math.floor(Date.now() / 1000);
  for (const [label, token] of [['no header', null], ['expired', jwt({ exp: seconds - 3600 })], ['audience', jwt({ aud: ['d'.repeat(64)] })],
    ['signature', tampered], ['stranger', jwt({ email: 'stranger@example.com' })], ['no email', jwt({ email: undefined })]]) {
    const result = await accessLogin(web, token);
    assert.equal(result.status, 401, label);
    assert.equal(result.json.error, '로그인이 필요합니다.', label);
    assert.equal(result.setCookie, null, label);
  }
  const counts = external.access.status({ local: true }).denials;
  assert.ok(counts.exp && counts.aud && counts.signature && counts.email && counts.format, `reasons are counted privately: ${JSON.stringify(counts)}`);
  assert.equal(JSON.stringify(external.access.status({ local: false })), '{"enabled":true}', 'a public status shows nothing but on/off');
});

test('the token can also come in the CF_Authorization cookie, the header wins, and the origin must be the public one', async t => {
  const w = await world(t), { web } = await w.start();
  const viaCookie = await accessLogin(web, null, { headers: { Cookie: `CF_Authorization=${jwt()}` } });
  assert.equal(viaCookie.status, 200);
  const conflict = await accessLogin(web, jwt({ email: 'stranger@example.com' }), { headers: { Cookie: `CF_Authorization=${jwt()}` } });
  assert.equal(conflict.status, 401, 'the header is used first, and it is not allowed');
  assert.equal((await accessLogin(web, jwt(), { origin: 'https://other.example.org' })).status, 403);
  assert.equal((await accessLogin(web, jwt(), { origin: null })).status, 403);
  const localHost = new URL(web.origin).host;
  const local = await request(web, '/api/access/login', { method: 'POST', host: localHost, origin: web.origin, headers: { 'Cf-Access-Jwt-Assertion': jwt() } });
  assert.equal(local.status, 404, 'the local origin has no Access login');
});

test('with Access on, the public password login is gone (404) while the local origin keeps its way in', async t => {
  const w = await world(t), { web } = await w.start();
  const gone = await passwordLogin(web);
  assert.equal(gone.status, 404);
  assert.equal(gone.json.error, '외부 접속이 꺼져 있습니다.', 'the answer of a feature that is switched off');
  const local = await request(web, '/api/login/status', { host: new URL(web.origin).host, origin: web.origin });
  assert.deepEqual([local.json.enabled, local.json.public, local.json.access], [true, false, undefined]);
  const localLogin = await request(web, '/api/login', { method: 'POST', host: new URL(web.origin).host, origin: web.origin,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'fixture-user', password: PASSWORD }) });
  assert.equal(localLogin.status, 200, 'the local password login is untouched');
});

test('taking an e-mail off the list ends its sessions and open streams at once; the other e-mail keeps working', async t => {
  const w = await world(t), { web, external } = await w.start();
  const owner = await accessLogin(web, jwt({ email: OWNER })), guest = await accessLogin(web, jwt({ email: GUEST }));
  const stream = await openStream(web, cookieOf(guest));
  assert.equal(await state(web, cookieOf(guest)), 200);
  await w.writeAccess(accessConfig({ emails: [OWNER] }));
  assert.equal(await state(web, cookieOf(guest)), 401, 'the removed e-mail is out');
  assert.equal(await within(stream.closed, 2000), 'ended', 'and its open stream is closed');
  assert.equal(await state(web, cookieOf(owner)), 200, 'the other e-mail is not affected');
  assert.equal(external.generationOf(`access:${GUEST}`), 1);
  await w.writeAccess(accessConfig({ emails: [OWNER, GUEST] }));
  assert.equal(await state(web, cookieOf(guest)), 401, 'adding the e-mail back does not revive the old session');
  assert.equal((await accessLogin(web, jwt({ email: GUEST }))).status, 200, 'it can log in again');
});

test('a change made while the server is stopped still revokes after the restart', async t => {
  const w = await world(t), first = await w.start();
  const guest = await accessLogin(first.web, jwt({ email: GUEST }));
  assert.equal(await state(first.web, cookieOf(guest)), 200);
  await w.stop(first);
  await w.writeAccess(accessConfig({ emails: [OWNER] }));
  const second = await w.start();
  assert.equal(await state(second.web, cookieOf(guest)), 401);
  assert.equal(second.external.generationOf(`access:${GUEST}`), 1);
});

test('switching the mode ends the sessions of the other mode, also when switching back', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) }), { web } = await w.start();
  const password = await passwordLogin(web);
  assert.equal(password.status, 200, 'Access is configured but off: the password login is open');
  assert.equal(await state(web, cookieOf(password)), 200);
  await w.writeAccess(accessConfig());
  assert.equal(await state(web, cookieOf(password)), 401, 'turning Access on ends the password sessions');
  const viaAccess = await accessLogin(web, jwt());
  assert.equal(await state(web, cookieOf(viaAccess)), 200);
  await w.writeAccess(accessConfig({ enabled: false }));
  assert.equal(await state(web, cookieOf(viaAccess)), 401, 'turning it off ends the Access sessions');
  assert.equal((await passwordLogin(web)).status, 200, 'and the password login is back');
  await w.writeAccess(accessConfig());
  assert.equal(await state(web, cookieOf(viaAccess)), 401, 'the old Access session does not revive when Access is turned on again');
});

test('a broken access.json closes the public side completely, deletes the refused sessions, and the local origin stays usable', async t => {
  const w = await world(t), { web, external } = await w.start();
  const session = await accessLogin(web, jwt());
  const good = await readFile(path.join(w.dir, 'auth', 'access.json'), 'utf8');
  for (const broken of ['{ not json', JSON.stringify(accessConfig({ emails: [] })), JSON.stringify({ ...accessConfig(), extra: 1 })]) {
    await w.writeAccess(broken);
    assert.equal(await state(web, cookieOf(session)), 401, 'an open session is refused');
    assert.equal((await accessLogin(web, jwt())).status, 404, 'no Access login while the file is broken');
    assert.equal((await passwordLogin(web)).status, 404, 'and no password login either (fail closed)');
    assert.equal((await request(web, '/api/login/status')).json.enabled, false);
    assert.equal(external.access.status({ local: true }).state, 'error');
    const localState = await request(web, '/api/login/status', { host: new URL(web.origin).host, origin: web.origin });
    assert.equal(localState.json.enabled, true, 'the local origin is unaffected');
  }
  await w.writeAccess(good);
  assert.equal(await state(web, cookieOf(session)), 401, 'a refused session was deleted: repairing the file does not bring it back');
  assert.equal((await accessLogin(web, jwt())).status, 200, 'a fresh Access login works again');
});

test('when the key list cannot be fetched Access login is refused, and the failure shows only in local diagnostics', async t => {
  const w = await world(t), { web, external } = await w.start();
  w.jwks.down = true;
  const refused = await accessLogin(web, jwt());
  assert.equal(refused.status, 401);
  assert.equal(refused.json.error, '로그인이 필요합니다.');
  const local = external.access.status({ local: true });
  assert.equal(local.jwks.ok, false);
  assert.match(local.jwks.error, /500/);
  w.jwks.down = false;
});

test('the settings card sees the Access state locally (domain, e-mails, key list) and the public sees only on/off', async t => {
  const w = await world(t), { web } = await w.start();
  await accessLogin(web, jwt());
  const admin = { Authorization: `Bearer ${web.adminToken}` };
  const local = await request(web, '/api/external', { host: new URL(web.origin).host, origin: web.origin, headers: admin });
  assert.equal(local.status, 200);
  assert.deepEqual([local.json.access.state, local.json.access.teamDomain, local.json.access.emails], ['ready', TEAM, [OWNER, GUEST]]);
  assert.equal(local.json.access.jwks.ok, true);
  assert.equal(local.text.includes(AUD), false, 'the AUD tag is not echoed');
  const cookie = cookieOf(await accessLogin(web, jwt()));
  const pub = await request(web, '/api/external', { headers: { Cookie: cookie } });
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.json.access, { enabled: true });
});

test('a Store failure while recording a mode change keeps the public side closed and retries on the next request', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) }), { web } = await w.start();
  const password = await passwordLogin(web), put = w.store.put.bind(w.store);
  let failures = 1;
  w.store.put = (kind, doc, ...rest) => {
    if (kind === 'meta' && doc?.id === 'access-state' && failures-- > 0) throw new Error('disk full');
    return put(kind, doc, ...rest);
  };
  await w.writeAccess(accessConfig());
  assert.equal(await state(web, cookieOf(password)), 401, 'closed while the record could not be written');
  assert.equal(await state(web, cookieOf(password)), 401, 'and the retry recorded the flip: the password session is gone for good');
  assert.equal((await accessLogin(web, jwt())).status, 200);
});

test('a session of the other mode is also refused at request time when the hook that deletes it is not there', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) }), { web, external } = await w.start();
  const password = await passwordLogin(web);
  external.onRevokeMode = null;      // 세션을 지우는 훅이 없어도 요청 때 모드가 맞지 않으면 거절한다(이중 방어)
  await w.writeAccess(accessConfig());
  assert.equal(await state(web, cookieOf(password)), 401, 'a password session is refused once Access is on');
  const viaAccess = await accessLogin(web, jwt());
  assert.equal(await state(web, cookieOf(viaAccess)), 200);
  await w.writeAccess(accessConfig({ enabled: false }));
  assert.equal(await state(web, cookieOf(viaAccess)), 401, 'an Access session is refused once Access is off');
});

test('an open event stream of an Access session closes when access.json breaks', async t => {
  const w = await world(t), { web } = await w.start();
  const session = await accessLogin(web, jwt());
  const stream = await openStream(web, cookieOf(session));
  await w.writeAccess('{ not json');
  await state(web, cookieOf(session));      // 요청 하나가 파일 변화를 알아챈다
  w.store.event('test.ping', {}, Date.now());
  assert.equal(await within(stream.closed, 2000), 'ended');
});

test('a person taken off the list while the key list is being fetched gets no session', async t => {
  const w = await world(t), { web } = await w.start();
  let release;
  w.jwks.hold = new Promise(resolve => { release = resolve; });
  const pending = accessLogin(web, jwt({ email: GUEST }));
  await new Promise(resolve => setTimeout(resolve, 150));
  await w.writeAccess(accessConfig({ emails: [OWNER] }));      // 검증(키 목록 조회) 중에 허용 목록에서 뺀다
  w.jwks.hold = null;
  release();
  const result = await pending;
  assert.equal(result.status, 401);
  assert.equal(result.setCookie, null, 'no cookie was issued');
  assert.equal(w.store.get('meta', 'browser-sessions')?.sessions?.some(([, session]) => session.via === 'access') || false, false, 'and no session was stored');
});

test('a password session made before Access was switched on stays dead through a restart and a later switch-off (mode generation)', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) }), first = await w.start();
  const password = cookieOf(await passwordLogin(first.web));
  assert.equal(await state(first.web, password), 200);
  await w.stop(first);
  await w.writeAccess(accessConfig());      // 서버가 꺼진 동안 Access가 켜졌다
  const second = await w.start();
  assert.equal(await state(second.web, password), 401, 'refused after the restart');
  await w.writeAccess(accessConfig({ enabled: false }));
  assert.equal(await state(second.web, password), 401, 'and not revived when Access is switched off again');
  assert.equal((await passwordLogin(second.web)).status, 200, 'a fresh password login works');
  await w.stop(second);
  const third = await w.start();
  assert.equal(await state(third.web, password), 401, 'still dead after another restart');
});

test('a password session nobody used while Access was on is not revived when Access is switched off', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) }), first = await w.start();
  const password = cookieOf(await passwordLogin(first.web));
  await w.stop(first);
  await w.writeAccess(accessConfig());      // 꺼진 동안 켜졌다
  const second = await w.start();
  await w.writeAccess(accessConfig({ enabled: false }));      // 그 쿠키로 요청이 한 번도 오기 전에 다시 꺼진다
  assert.equal(await state(second.web, password), 401, 'the mode generation, not the request-time deletion, keeps it dead');
});

test('with a broken access.json an open public password session is refused too, and it is gone after the repair', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) }), { web } = await w.start();
  const password = cookieOf(await passwordLogin(web));
  assert.equal(await state(web, password), 200);
  const good = await readFile(path.join(w.dir, 'auth', 'access.json'), 'utf8');
  await w.writeAccess('{ not json');
  assert.equal(await state(web, password), 401);
  await w.writeAccess(good);
  assert.equal(await state(web, password), 401, 'repairing the file does not bring the refused session back');
  assert.equal((await passwordLogin(web)).status, 200);
});

test('signing in again with the same token replaces the older session: one live session per token, and nobody is locked out', async t => {
  const w = await world(t), { web } = await w.start();
  const token = jwt(), cookies = [];
  for (let i = 0; i < 8; i++) {
    const login = await accessLogin(web, token);
    assert.equal(login.status, 200, `sign-in ${i + 1} with the same token still works (cleared cookie, second tab)`);
    cookies.push(cookieOf(login));
  }
  assert.equal(await state(web, cookies.at(-1)), 200, 'the newest session works');
  for (const old of cookies.slice(0, -1)) assert.equal(await state(web, old), 401, 'an older session of the same token is gone');
  const sessions = w.store.get('meta', 'browser-sessions').sessions.map(([, session]) => session).filter(session => session.via === 'access');
  assert.equal(sessions.length, 1, 'one stored session per token');
  const other = await accessLogin(web, jwt({ exp: Math.floor(Date.now() / 1000) + 7200 }));
  assert.equal(await state(web, cookieOf(other)), 200, 'another token has its own session');
  assert.equal(await state(web, cookies.at(-1)), 200, 'and does not replace the first one');
});

test('the open stream of a replaced session is closed', async t => {
  const w = await world(t), { web } = await w.start();
  const token = jwt(), first = await accessLogin(web, token);
  const stream = await openStream(web, cookieOf(first));
  await accessLogin(web, token);
  assert.equal(await within(stream.closed, 2000), 'ended');
});

test('the access_login event records where the token came from and nothing about the token or the person', async t => {
  const w = await world(t), { web } = await w.start();
  await accessLogin(web, jwt());
  await accessLogin(web, null, { headers: { Cookie: `CF_Authorization=${jwt({ exp: Math.floor(Date.now() / 1000) + 7200 })}` } });
  const events = w.store.events(0, 5000).filter(event => event.kind === 'external.access_login');
  assert.deepEqual(events.map(event => event.data), [{ source: 'header' }, { source: 'cookie' }]);
  assert.equal(JSON.stringify(events).includes(OWNER), false);
});

// ---- 설정 쓰기(화면 API·CLI·함수) ------------------------------------------------------------------------------------------------------------
const localCall = (web, endpoint, { method = 'GET', body } = {}) => {
  const payload = body === undefined ? null : JSON.stringify(body);
  return request(web, endpoint, { method, host: new URL(web.origin).host, origin: web.origin, body: payload || undefined,
    headers: { Authorization: `Bearer ${web.adminToken}`,
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) } });
};

test('settings API: the screen creates the file (0600, normalised, no AUD echoed), checks the keys and turns Access on only when they load', async t => {
  const w = await world(t, { access: null }), { web, external } = await w.start();
  const file = path.join(w.dir, 'auth', 'access.json');
  const input = { teamDomain: TEAM.toUpperCase(), aud: AUD, emails: [` ${OWNER.toUpperCase()} `, GUEST], sessionSeconds: 3600 };
  const saved = await localCall(web, '/api/external/access', { method: 'PUT', body: input });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const written = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual([written.version, written.enabled, written.teamDomain, written.emails, written.sessionSeconds, written.aud],
    [1, false, TEAM, [OWNER, GUEST], 3600, [AUD]]);
  assert.equal(saved.text.includes(AUD), false, 'the AUD tag is never echoed');
  assert.equal(saved.json.access.state, 'off');
  assert.equal(saved.json.access.audSet, true);
  assert.equal((await localCall(web, '/api/external/access/check', { method: 'POST', body: {} })).json.ok, true);
  w.jwks.down = true;
  const check = await localCall(web, '/api/external/access/check', { method: 'POST', body: {} });
  assert.deepEqual([check.json.ok, check.json.keys], [false, 1], 'the live cache is kept, the failure is reported');
  assert.match(check.json.error, /500/);
  const refused = await localCall(web, '/api/external/access', { method: 'PUT', body: { enabled: true } });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /키 목록을 가져오지 못해 Access를 켜지 않았습니다/);
  assert.equal(external.accessEnabled(), false);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).enabled, false, 'the file was not switched on');
  w.jwks.down = false;
  const on = await localCall(web, '/api/external/access', { method: 'PUT', body: { enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(on.json.access.state, 'ready');
  assert.equal((await accessLogin(web, jwt())).status, 200);
  assert.equal((await passwordLogin(web)).status, 404, 'the public password login is gone once Access is on');
});

test('settings API: bad input is refused with a reason and changes nothing; unknown keys and public requests are refused', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) }), { web } = await w.start();
  const file = path.join(w.dir, 'auth', 'access.json'), before = await readFile(file, 'utf8');
  for (const body of [{ teamDomain: 'evil.example.com' }, { aud: 'nothex' }, { emails: [] }, { emails: ['*@example.com'] }, { sessionSeconds: 99999999 },
    { extra: 1 }, { enabled: 'yes' }]) {
    const result = await localCall(web, '/api/external/access', { method: 'PUT', body });
    assert.equal(result.status, 400, JSON.stringify(body));
  }
  assert.equal(await readFile(file, 'utf8'), before, 'nothing was written');
  const session = cookieOf(await passwordLogin(web));
  const outside = await request(web, '/api/external/access',
    { method: 'PUT', headers: { Cookie: session, 'Content-Type': 'application/json' }, body: '{"enabled":true}' });
  assert.equal(outside.status, 403, 'a public request cannot change Access');
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal((await request(web, '/api/external/access/check', { method: 'POST', headers: { Cookie: session }, body: '{}' })).status, 403);
});

test('settings functions: add and remove e-mails (the last one stays), enable and disable, a broken file is not overwritten', async t => {
  const w = await world(t, { access: null });
  await assert.rejects(addAccessEmail(w.dir, OWNER), error => error.status === 409);
  await setAccess(w.dir, { teamDomain: TEAM, aud: AUD, emails: [OWNER] });
  assert.deepEqual((await addAccessEmail(w.dir, 'Third@Example.com')).emails, [OWNER, 'third@example.com']);
  await assert.rejects(addAccessEmail(w.dir, OWNER), error => error.status === 400);
  await assert.rejects(removeAccessEmail(w.dir, 'nobody@example.com'), error => error.status === 404);
  assert.deepEqual((await removeAccessEmail(w.dir, 'THIRD@example.com')).emails, [OWNER]);
  await assert.rejects(removeAccessEmail(w.dir, OWNER), error => error.status === 409 && /마지막 이메일/.test(error.message));
  assert.equal((await enableAccess(w.dir, true)).enabled, true);
  assert.equal((await enableAccess(w.dir, false)).enabled, false);
  await w.writeAccess('{ not json');
  await assert.rejects(setAccess(w.dir, { enabled: false }), error => error.status === 409 && /JSON 형식/.test(error.message));
  assert.equal(await readFile(path.join(w.dir, 'auth', 'access.json'), 'utf8'), '{ not json', 'a broken file is left for the owner to fix');
});

test('settings function: the key-list check reports success or the failure without touching anything', async t => {
  const w = await world(t);
  const fetch = () => fetchJson(`http://127.0.0.1:${w.jwks.address().port}/certs`, { request: http.request });
  assert.deepEqual(await checkAccessKeys(w.dir, { fetch }), { ok: true, keys: 1, error: null });
  w.jwks.down = true;
  const failed = await checkAccessKeys(w.dir, { fetch });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /500/);
  const empty = await world(t, { access: null });
  await assert.rejects(checkAccessKeys(empty.dir, { fetch }), error => error.status === 409);
});

test('the CLI sets, lists and switches Access in the data folder only, and never prints the AUD tag', async t => {
  const w = await world(t, { access: null });
  const repo = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const env = Object.fromEntries(Object.entries({ ...process.env, ROUNDTABLE_DATA_DIR: w.dir, ROUNDTABLE_ENV_FILE: path.join(w.dir, 'none.env') })
    .filter(([key]) => !/^(CODEX_|ROUNDTABLE_(PORT|NODE))/.test(key)));
  const run = (...args) => spawnSync(process.execPath, ['src/cli.js', 'auth', 'access', ...args], { cwd: repo, encoding: 'utf8', timeout: 30000, env });
  const set = run('set', '--team-domain', TEAM, '--aud', AUD, '--email', OWNER, '--email', GUEST, '--session-seconds', '7200');
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout.includes(AUD), false);
  assert.deepEqual([JSON.parse(set.stdout).emails, JSON.parse(set.stdout).sessionSeconds, JSON.parse(set.stdout).enabled], [[OWNER, GUEST], 7200, false]);
  assert.equal(JSON.parse(run('add-email', 'third@example.com').stdout).emails.length, 3);
  assert.equal(JSON.parse(run('remove-email', 'third@example.com').stdout).emails.length, 2);
  assert.equal(JSON.parse(run('enable', '--skip-check').stdout).enabled, true);
  const show = run('show');
  assert.equal(show.status, 0, show.stderr);
  assert.equal(show.stdout.includes(AUD), false, 'show does not print the AUD tag');
  assert.deepEqual([JSON.parse(show.stdout).state, JSON.parse(show.stdout).teamDomain, JSON.parse(show.stdout).audSet], ['ready', TEAM, true]);
  assert.equal(JSON.parse(run('disable').stdout).enabled, false);
  // show는 읽기 전용이다: 평문 비밀번호가 든 login.json이 있어도 해시로 바꾸지 않고 파일 내용을 그대로 둔다.
  const loginFile = path.join(w.dir, 'auth', 'login.json'), plain = JSON.stringify({ version: 1, users: [{ username: 'owner', password: 'plain-secret-1' }] });
  await writeFile(loginFile, plain, { mode: 0o600 });
  const digest = async () => createHash('sha256').update(await readFile(loginFile)).digest('hex');
  const before = await digest();
  assert.equal(run('show').status, 0);
  assert.equal(await digest(), before, 'show leaves a plaintext login.json untouched');
  assert.equal(await readFile(loginFile, 'utf8'), plain);
  const bad = run('set', '--team-domain', 'evil.example.com');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /teamDomain/);
  assert.equal(run('nonsense').status, 1);
  assert.match(run('nonsense').stderr, /사용법: auth access/);
});

test('the access_login event is written only after a session was issued (a refused sign-in leaves none)', async t => {
  const w = await world(t), { web } = await w.start();
  const events = () => w.store.events(0, 5000).filter(event => event.kind === 'external.access_login').length;
  let release;
  w.jwks.hold = new Promise(resolve => { release = resolve; });      // 키 목록이 아직 없으니 이 검증은 조회를 기다린다
  const pending = accessLogin(web, jwt({ email: GUEST }));
  await new Promise(resolve => setTimeout(resolve, 150));
  await w.writeAccess(accessConfig({ emails: [OWNER] }));
  w.jwks.hold = null;
  release();
  assert.equal((await pending).status, 401);
  assert.equal(events(), 0, 'a sign-in refused after verifying leaves no event');
  assert.equal((await accessLogin(web, jwt({ email: 'stranger@example.com' }))).status, 401);
  assert.equal(events(), 0, 'nor does one refused by the verification');
  assert.equal((await accessLogin(web, jwt())).status, 200);
  assert.equal(events(), 1);
});

// 검증하는 동안의 변화는 서로 다른 두 검사가 따로 잡아야 한다(하나가 다른 하나를 가리지 않도록 각각 따로 시험한다).
async function heldSignIn(t, change) {
  const w = await world(t), { web, external } = await w.start();
  let release;
  w.jwks.hold = new Promise(resolve => { release = resolve; });
  const pending = accessLogin(web, jwt({ email: GUEST }));
  await new Promise(resolve => setTimeout(resolve, 150));
  await change(w, external);
  w.jwks.hold = null;
  release();
  return { w, external, result: await pending };
}

test('revocation check 1 (generation only): taken off and put back during the fetch, still allowed, yet the old sign-in is refused', async t => {
  const { w, external, result } = await heldSignIn(t, async (w, external) => {
    await w.writeAccess(accessConfig({ emails: [OWNER] }));
    await external.refresh();
    await w.writeAccess(accessConfig({ emails: [OWNER, GUEST] }));
    await external.refresh();
  });
  assert.equal(external.access.stillAllowed(GUEST), true, 'the e-mail is on the list again');
  assert.equal(external.generationOf(`access:${GUEST}`), 1, 'its generation moved');
  assert.equal(result.status, 401, 'only the generation check can refuse this one');
  assert.equal(result.setCookie, null);
  assert.equal(w.store.get('meta', 'browser-sessions')?.sessions?.some(([, session]) => session.via === 'access') || false, false);
});

test('revocation check 2 (allowed list only): the e-mail is off the list at the end but its generation did not move, the sign-in is refused', async t => {
  const { external, result } = await heldSignIn(t, async (w, external) => {
    // 검증이 끝난 뒤의 재확인에서 목록에서만 빠져 있다: 파일·세대는 그대로(reconcile이 아직 돌지 않은 순간을 모사한다)
    external.refresh = async () => { external.access.config.emails = [OWNER]; };
  });
  assert.equal(external.generationOf(`access:${GUEST}`), 0, 'no generation change');
  assert.equal(result.status, 401, 'only the allowed-list check can refuse this one');
});

test('enabling goes through the checked path everywhere: a failed key fetch is a 409 and nothing is switched on', async t => {
  const w = await world(t, { access: accessConfig({ enabled: false }) });
  const fail = () => Promise.reject(new Error('JWKS 응답 상태 500'));
  await assert.rejects(enableAccessChecked(w.dir, { fetch: fail }),
    error => error.status === 409 && /키 목록을 가져오지 못해 켜지 않았습니다: JWKS 응답 상태 500/.test(error.message));
  assert.equal(JSON.parse(await readFile(path.join(w.dir, 'auth', 'access.json'), 'utf8')).enabled, false, 'the file was not switched on');
  const ok = () => fetchJson(`http://127.0.0.1:${w.jwks.address().port}/certs`, { request: http.request });
  assert.equal((await enableAccessChecked(w.dir, { fetch: ok })).enabled, true);
});

test('saving a changed team domain or AUD while Access is on needs a successful key fetch; unrelated changes do not', async t => {
  const w = await world(t), { web, external } = await w.start();
  const file = path.join(w.dir, 'auth', 'access.json');
  w.jwks.down = true;
  const before = await readFile(file, 'utf8');
  const domain = await localCall(web, '/api/external/access', { method: 'PUT', body: { teamDomain: 'other-team.cloudflareaccess.com' } });
  assert.equal(domain.status, 409, 'a new team domain with no key list would lock the public side');
  const aud = await localCall(web, '/api/external/access', { method: 'PUT', body: { aud: 'a1'.repeat(32) } });
  assert.equal(aud.status, 409, 'a new AUD tag is checked the same way');
  assert.equal(await readFile(file, 'utf8'), before, 'nothing was saved');
  assert.equal(external.accessEnabled(), true);
  const emails = await localCall(web, '/api/external/access', { method: 'PUT', body: { emails: [OWNER] } });
  assert.equal(emails.status, 200, 'the list of people is unrelated to the key list');
  assert.equal((await localCall(web, '/api/external/access', { method: 'PUT', body: { sessionSeconds: 7200 } })).status, 200);
  w.jwks.down = false;
  const moved = await localCall(web, '/api/external/access', { method: 'PUT', body: { teamDomain: 'other-team.cloudflareaccess.com' } });
  assert.equal(moved.status, 200, 'with a reachable key list the change is saved');
  assert.equal(moved.json.access.teamDomain, 'other-team.cloudflareaccess.com');
});

test('the CLI status is read-only: it reads access.json and writes nothing, not even a plaintext password conversion', async t => {
  const w = await world(t, { access: accessConfig(), password: false });
  const login = path.join(w.dir, 'auth', 'login.json');
  await writeFile(login, JSON.stringify({ version: 1, users: [{ username: 'someone', password: 'plaintext-password-12' }] }), { mode: 0o600 });
  const before = await readFile(login, 'utf8');
  const status = await readAccessStatus(w.dir);
  assert.deepEqual([status.state, status.teamDomain, status.emails, status.audSet], ['ready', TEAM, [OWNER, GUEST], true]);
  assert.equal(JSON.stringify(status).includes(AUD), false);
  assert.equal(await readFile(login, 'utf8'), before, 'the plaintext login file was left alone');
  await w.writeAccess('{ not json');
  assert.equal((await readAccessStatus(w.dir)).state, 'error');
  await rm(path.join(w.dir, 'auth', 'access.json'));
  assert.equal((await readAccessStatus(w.dir)).state, 'absent');
});

test('public Access and port-bound local sessions remain separate when both cookies are present',async t=>{
  const w=await world(t),{web}=await w.start(), publicLogin=await accessLogin(web,jwt());
  assert.equal(publicLogin.status,200);
  const publicCookie=cookieOf(publicLogin), localHost=new URL(web.origin).host;
  const localLogin=await request(web,'/api/local-session',{method:'POST',host:localHost,origin:web.origin});
  assert.equal(localLogin.status,200);const localCookie=cookieOf(localLogin),jar=`${publicCookie}; ${localCookie}`;
  const publicAuth=await request(web,'/api/auth',{headers:{Cookie:jar}});
  assert.equal(publicAuth.status,200);assert.equal(publicAuth.json.csrf,publicLogin.json.csrf);
  assert.equal((await request(web,'/api/auth',{headers:{Cookie:localCookie}})).status,401,'public host ignores local cookie');
  const localAuth=await request(web,'/api/auth',{host:localHost,origin:web.origin,headers:{Cookie:jar}});
  assert.equal(localAuth.status,200);assert.equal(localAuth.json.csrf,localLogin.json.csrf);
  const logout=await request(web,'/api/logout',{method:'POST',host:localHost,origin:web.origin,headers:{Cookie:jar,'X-CSRF-Token':localLogin.json.csrf}});
  assert.equal(logout.status,200);assert.match(logout.setCookie,/^roundtable-local-\d+=/);
  assert.equal((await request(web,'/api/auth',{headers:{Cookie:publicCookie}})).status,200,'local logout does not revoke public access');
  const next=await request(web,'/api/local-session',{method:'POST',host:localHost,origin:web.origin});
  const nextCookie=cookieOf(next);
  const publicLogout=await request(web,'/api/logout',{method:'POST',headers:{Cookie:`${publicCookie}; ${nextCookie}`,'X-CSRF-Token':publicLogin.json.csrf}});
  assert.equal(publicLogout.status,200);assert.match(publicLogout.setCookie,/^roundtable=/);
  assert.equal((await request(web,'/api/auth',{host:localHost,origin:web.origin,headers:{Cookie:nextCookie}})).status,200,'public logout does not revoke local access');
});

test('execution detail on the public address: an Access-verified session sees tool names, commands and masked output like the local screen, an unverified public session (password login) still gets only markers', async t => {
  const w = await world(t), { web, engine } = await w.start();
  const project = engine.startIntakeSetup({ requirement: '실행 상세 표시 점검' });
  w.store.put('sessions', { id: 's1', name: 'lead', provider: 'codex', role: 'coordinator', mode: 'read-only', state: 'idle', transport: 'managed', interface: 'cli', cwd: '/tmp/x', instance: 'i', createdAt: 1 });
  const delivery = { id: 'd-detail-1', runId: null, projectId: project.id, sessionId: 's1', version: 0, kind: 'intake', status: 'running', createdAt: 1, body: 'x', attempts: [] };
  w.store.put('deliveries', delivery);
  engine.recordStream(delivery.id, { type: 'text', text: '작업 중' });
  engine.recordStream(delivery.id, { type: 'tool', tool: 'Bash', target: 'cat notes.txt' });
  engine.recordStream(delivery.id, { type: 'tool_result', text: '출력-본문 sk-abcdef1234567890' });
  const stream = cookie => request(web, `/api/deliveries/${delivery.id}/stream?after=0`, { headers: { Cookie: cookie } });
  const verified = await stream(cookieOf(await accessLogin(web, jwt())));
  assert.equal(verified.status, 200, verified.text);
  assert.deepEqual(verified.json.entries.map(e => e.entry.type), ['text', 'tool', 'tool_result']);
  assert.equal(verified.json.entries[1].entry.tool, 'Bash');
  assert.equal(verified.json.entries[1].entry.target, 'cat notes.txt', 'tool name and command reach the verified owner');
  assert.match(verified.json.entries[2].entry.text, /출력-본문/, 'the output reaches the verified owner');
  assert.equal(/sk-abcdef1234567890/.test(verified.text), false, 'stored masking still applies');
  const chatOf = cookie => request(web, `/api/projects/${project.id}/chat?role=all`, { headers: { Cookie: cookie } });
  const verifiedChat = await chatOf(cookieOf(await accessLogin(web, jwt())));
  assert.equal(verifiedChat.status, 200, verifiedChat.text);
  const chatTool = verifiedChat.json.deliveries.flatMap(d => d.entries).map(e => e.entry).find(e => e?.type === 'tool');
  assert.equal(chatTool?.target, 'cat notes.txt', 'the conversation view follows the same rule as the stream route');
  // 비밀번호 로그인(Access 확인이 아님)의 공개 세션: Access가 꺼진 서버에서만 가능하므로 별도 서버로 확인한다.
  const plain = await world(t, { access: null }), p = await plain.start();
  const pw = await passwordLogin(p.web);
  p.engine.startIntakeSetup({ requirement: '비밀번호 공개 세션' });
  plain.store.put('sessions', { id: 's1', name: 'lead', provider: 'codex', role: 'coordinator', mode: 'read-only', state: 'idle', transport: 'managed', interface: 'cli', cwd: '/tmp/x', instance: 'i', createdAt: 1 });
  plain.store.put('deliveries', { ...delivery, projectId: plain.store.all('projects')[0].id });
  p.engine.recordStream(delivery.id, { type: 'tool', tool: 'Bash', target: 'cat notes.txt' });
  p.engine.recordStream(delivery.id, { type: 'tool_result', text: '출력-본문' });
  const hidden = await request(p.web, `/api/deliveries/${delivery.id}/stream?after=0`, { headers: { Cookie: cookieOf(pw) } });
  assert.equal(hidden.status, 200, hidden.text);
  assert.deepEqual(hidden.json.entries.map(e => e.entry), [{ type: 'tool', hidden: true }, { type: 'tool_result', hidden: true }], 'markers only, as before');
});
