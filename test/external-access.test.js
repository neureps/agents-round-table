import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, symlink, chmod, rm, realpath, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { ExternalAccess, tunnelLabel, hashPassword, verifyPassword, parseHash, setUser, removeUser, SCRYPT } from '../src/web/external-access.js';
import { renderLoginForm, renderExternal } from '../public/views/render-login.js';

const PUBLIC = 'table.example.com', PASSWORD = 'correct horse battery staple', SHORT = 'short-pw';
async function workspace(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-external-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auth = path.join(dir, 'auth');
  await mkdir(auth, { mode: 0o700 }); await chmod(auth, 0o700);
  const write = async (name, value, mode = 0o600) => { const file = path.join(auth, name); await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), { mode }); await chmod(file, mode); return file; };
  return { dir, auth, write, loginFile: path.join(auth, 'login.json'), publicFile: path.join(auth, 'public.json') };
}
const plainLogin = (extra = {}) => ({ version: 1, users: [{ username: 'owner', password: PASSWORD, ...extra }] });
async function access(t, w, options = {}) {
  const store = options.store || new Store(); let clock = options.clock || { t: Date.now() };
  const ext = await new ExternalAccess({ store, dataDir: w.dir, now: () => clock.t, run: options.run }).init();
  t.after(() => { ext.close(); if (!options.store) store.close(); });
  return { ext, store, clock };
}

test('scrypt hashes use the documented format, a random 16-byte salt, and a constant-time check that rejects tampering', async () => {
  const a = await hashPassword(PASSWORD), b = await hashPassword(PASSWORD);
  assert.match(a, /^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);assert.notEqual(a, b, 'a new salt every time');assert.ok(parseHash(a).salt.length >= 16);assert.deepEqual([SCRYPT.N, SCRYPT.r, SCRYPT.p], [2 ** 15, 8, 1]);
  assert.equal(await verifyPassword(PASSWORD, a), true);assert.equal(await verifyPassword(`${PASSWORD}!`, a), false);assert.equal(await verifyPassword(PASSWORD, a.replace(/.$/, c => c === 'A' ? 'B' : 'A')), false);
  for (const bad of ['', 'plain', 'scrypt$1$1$1$AA$AA', 'scrypt$32768$8$1$AAAA$AAAA', 'bcrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAA==', null]) assert.equal(await verifyPassword(PASSWORD, bad), false, String(bad));
  assert.equal(a.includes(PASSWORD), false);
  const salt = Buffer.alloc(16, 1).toString('base64'), hash32 = Buffer.alloc(32, 2).toString('base64');
  assert.ok(parseHash(`scrypt$65536$8$1$${salt}$${hash32}`), '128*N*r = 64MiB is within the memory limit');
  assert.equal(parseHash(`scrypt$131072$16$1$${salt}$${hash32}`), null, '128*N*r = 256MiB exceeds the 128MiB limit');
  assert.equal(parseHash(`scrypt$131072$8$1$${salt}$${hash32}`)?.N, 131072, '128MiB exactly is still allowed');
  assert.equal(await verifyPassword(PASSWORD, `scrypt$131072$16$1$${salt}$${hash32}`), false, 'an oversize record is a failed login, never an exception');
});

test('a plaintext password is replaced by a hash at startup: 0600 kept, atomic, no plaintext left, and a second read changes nothing', async t => {
  const w = await workspace(t), file = await w.write('login.json', plainLogin()), before = await stat(file);
  await w.write('public.json', { publicOrigin: `https://${PUBLIC}` });
  const { ext, store } = await access(t, w);
  const after = await stat(file), text = await readFile(file, 'utf8'), data = JSON.parse(text);
  assert.equal(after.mode & 0o777, 0o600);assert.equal(text.includes(PASSWORD), false, 'no plaintext remains');assert.equal('password' in data.users[0], false);
  assert.equal(data.version, 1);assert.deepEqual(Object.keys(data.users[0]).sort(), ['createdAt', 'passwordHash', 'username']);assert.match(data.users[0].passwordHash, /^scrypt\$/);
  assert.deepEqual((await readdir(w.auth)).sort(), ['login.json', 'public.json'], 'no temporary file is left behind');
  assert.notEqual(after.ino, before.ino, 'replaced by rename, not rewritten in place');
  const status = await ext.status({ local: true, probe: false });
  assert.equal(status.login.ready, true);assert.equal(status.login.hashed, true);assert.equal(status.login.users, 1);assert.equal(status.login.convertedNow, 1);assert.equal(status.login.plaintextRemains, false);
  assert.equal(JSON.stringify(status).includes(PASSWORD), false);assert.equal(JSON.stringify(store.get('meta', 'login-history') || {}).includes(PASSWORD), false);
  const mtime = (await stat(file)).mtimeMs;await ext.refresh();assert.equal((await stat(file)).mtimeMs, mtime, 'nothing is rewritten when nothing changed');
  // Changing the password later: write the plaintext field again, it is converted at the next read.
  const edited = JSON.parse(await readFile(file, 'utf8'));edited.users[0].password = 'a brand new passphrase 2';await writeFile(file, JSON.stringify(edited), { mode: 0o600 });await utimes(file, new Date(), new Date(Date.now() + 5000));
  await ext.refresh();
  const next = JSON.parse(await readFile(file, 'utf8'));assert.equal('password' in next.users[0], false);assert.notEqual(next.users[0].passwordHash, data.users[0].passwordHash);
  assert.equal((await ext.login({ username: 'owner', password: 'a brand new passphrase 2', ip: '203.0.113.9', publicRequest: true, local: false })).username, 'owner');
  await assert.rejects(ext.login({ username: 'owner', password: PASSWORD, ip: '203.0.113.9', publicRequest: true, local: false }), /올바르지 않/, 'the old password no longer works');
});

test('unsafe or invalid credential files switch only the login off, say why, never print the plaintext and never chmod or rewrite', async t => {
  const cases = [
    ['mode 0644', async w => { const f = await w.write('login.json', plainLogin(), 0o644); return f; }, /0600[\s\S]*확인하지 못했습니다/, false],
    ['short password', async w => w.write('login.json', plainLogin({ password: SHORT })), /너무 짧습니다/, true],
    ['duplicate user names', async w => w.write('login.json', { version: 1, users: [{ username: 'Owner', password: PASSWORD }, { username: 'owner', password: PASSWORD }] }), /중복/, true],
    ['malformed JSON', async w => w.write('login.json', `{"users":[{"username":"owner","password":"${PASSWORD}"`), /JSON/, true],
    ['wrong version', async w => w.write('login.json', { version: 2, users: [{ username: 'owner', password: PASSWORD }] }), /형식/, true],
    ['too large', async w => w.write('login.json', JSON.stringify({ version: 1, users: [{ username: 'owner', password: PASSWORD }], padding: 'x'.repeat(70000) })), /너무 큽니다/, false],
    ['no password nor hash', async w => w.write('login.json', { version: 1, users: [{ username: 'owner' }] }), /passwordHash/, false],
  ];
  for (const [label, make, reason, plaintext] of cases) {
    const w = await workspace(t);await w.write('public.json', { publicOrigin: `https://${PUBLIC}` });const file = await make(w), original = await readFile(file, 'utf8'), mode = (await stat(file)).mode & 0o777;
    const { ext } = await access(t, w), status = await ext.status({ local: true, probe: false });
    assert.equal(status.login.ready, false, label);assert.match(status.login.reason, reason, label);assert.equal(status.login.plaintextRemains, plaintext, label);
    assert.equal(await readFile(file, 'utf8'), original, `${label}: the file is untouched`);assert.equal((await stat(file)).mode & 0o777, mode, `${label}: no automatic chmod`);
    assert.equal(JSON.stringify(status).includes(PASSWORD), false, `${label}: no plaintext in the status`);
    await assert.rejects(ext.login({ username: 'owner', password: PASSWORD, ip: '203.0.113.1', publicRequest: true, local: false }), /사용할 수 없습니다/, label);
    assert.equal((await ext.status({ local: true, probe: false })).enabled, true, `${label}: the rest of the feature (and the server) keeps working`);
  }
  const w = await workspace(t);await w.write('public.json', { publicOrigin: `https://${PUBLIC}` });
  const target = await w.write('real.json', plainLogin());await symlink(target, w.loginFile);
  const { ext } = await access(t, w);assert.match((await ext.status({ probe: false })).login.reason, /심볼릭 링크/);assert.equal((await readFile(target, 'utf8')).includes(PASSWORD), true, 'a symlink target is never rewritten');
  const open = await workspace(t);await chmod(open.auth, 0o755);await open.write('public.json', { publicOrigin: `https://${PUBLIC}` });await open.write('login.json', plainLogin());
  assert.equal((await (await access(t, open)).ext.status({ probe: false })).enabled, false, 'a group-readable auth folder disables the whole feature');
});

test('auth/public.json: absent means the whole feature is off; only a valid https domain origin is accepted', async t => {
  const none = await workspace(t);
  const off = (await access(t, none)).ext;assert.equal(off.enabled(), false);assert.equal(off.isPublicHost(PUBLIC), false);
  await assert.rejects(off.login({ username: 'a', password: 'b', ip: '1.1.1.1', publicRequest: false, local: false }), /꺼져/);
  for (const bad of ['http://table.example.com', 'https://192.168.0.5', 'https://localhost', 'https://table.example.com/app', 'https://user:pw@table.example.com', 'https://table.example.com/?a=1', 'table.example.com', 'https://nodot']) {
    const w = await workspace(t);await w.write('public.json', { publicOrigin: bad });
    const bad1 = (await access(t, w)).ext;assert.equal(bad1.enabled(), false, bad);assert.ok((await bad1.status({ probe: false })).configError, bad);
  }
  const w = await workspace(t);await w.write('public.json', { publicOrigin: 'https://Table.Example.com', sessionDays: 7 });
  const ok = (await access(t, w)).ext;assert.equal(ok.publicOrigin, 'https://table.example.com');assert.equal(ok.sessionSeconds, 7 * 86400);assert.equal(ok.isPublicHost('TABLE.example.com'), true);assert.equal(ok.isPublicHost('evil.example'), false);
  const defaults = await workspace(t);await defaults.write('public.json', { publicOrigin: `https://${PUBLIC}` });assert.equal((await access(t, defaults)).ext.sessionSeconds, 30 * 86400);
  const loose = await workspace(t);await loose.write('public.json', { publicOrigin: `https://${PUBLIC}` }, 0o644);assert.match((await (await access(t, loose)).ext.status({ probe: false })).configError, /0600/);
  const days = await workspace(t);await days.write('public.json', { publicOrigin: `https://${PUBLIC}`, sessionDays: 9999 });assert.equal((await access(t, days)).ext.enabled(), false);
});

// ---- the server, driven with a forged Host header (what cloudflared sends) --------------------------------------
function call(web, { method = 'GET', path: target = '/', host, headers = {}, body }) {
  const port = Number(new URL(web.origin).port);
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: target, method, headers: { Host: host || `127.0.0.1:${port}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, res => {
      const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => { const text = Buffer.concat(parts).toString(); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on('error', reject); req.end(payload);
  });
}
async function server(t, { login = plainLogin(), clock, join } = {}) {
  const w = await workspace(t);await w.write('public.json', { publicOrigin: `https://${PUBLIC}` });if (login) await w.write('login.json', login);
  const store = new Store(), engine = new Engine(store, { adapters: new CliAdapters() }), a = await access(t, w, { store, clock });
  const web = await startServer({ store, engine, port: 0, defaultCwd: w.dir, external: a.ext, onDiagnostic: () => {}, ...(join ? { join } : {}) });
  t.after(async () => { await engine.shutdown(); await web.close(); store.close(); });
  const local = Number(new URL(web.origin).port);
  const publicLogin = (extra = {}, ip = '203.0.113.7') => call(web, { method: 'POST', path: '/api/login', host: PUBLIC, headers: { Origin: `https://${PUBLIC}`, 'CF-Connecting-IP': ip }, body: { username: 'owner', password: PASSWORD, ...extra } });
  const localLogin = (extra = {}) => call(web, { method: 'POST', path: '/api/login', headers: { Origin: web.origin }, body: { username: 'owner', password: PASSWORD, ...extra } });
  return { ...w, store, engine, web, ext: a.ext, clock: a.clock, local, publicLogin, localLogin };
}
const cookieOf = res => res.headers['set-cookie'][0].split(';')[0];

test('public host login: the Host decides, the cookie is Secure/HttpOnly/SameSite=Strict for 30 days, HSTS has no includeSubDomains, CSRF and Origin are enforced', async t => {
  const s = await server(t);
  assert.equal((await call(s.web, { path: '/api/login/status', host: 'evil.example' })).status, 403, 'unknown Host');
  assert.equal((await call(s.web, { path: '/api/login/status', host: PUBLIC, headers: { 'X-Forwarded-Host': PUBLIC } })).status, 200);
  assert.equal((await call(s.web, { path: '/api/login/status', headers: { 'X-Forwarded-Host': PUBLIC, 'CF-Connecting-IP': '1.2.3.4' } })).json.public, false, 'forwarded headers never make a request public');
  const status = await call(s.web, { path: '/api/login/status', host: PUBLIC });
  assert.deepEqual(status.json, { enabled: true, public: true, secureUrl: `https://${PUBLIC}` });
  assert.match(status.headers['strict-transport-security'], /^max-age=\d+$/);
  assert.doesNotMatch(status.headers['strict-transport-security'], /includeSubDomains|preload/);
  assert.equal((await call(s.web, { path: '/api/login/status' })).headers['strict-transport-security'], undefined, 'no HSTS on the local origin');
  assert.match((await call(s.web, { path: '/', host: PUBLIC })).headers['strict-transport-security'], /max-age/, 'also on the page itself');
  assert.equal((await call(s.web, { path: '/api/state', host: PUBLIC })).status, 401);assert.match((await call(s.web, { path: '/api/state', host: PUBLIC })).headers['strict-transport-security'], /max-age/, 'also on errors');
  const noOrigin = await call(s.web, { method: 'POST', path: '/api/login', host: PUBLIC, body: { username: 'owner', password: PASSWORD } });assert.equal(noOrigin.status, 403);
  const wrongOrigin = await call(s.web, { method: 'POST', path: '/api/login', host: PUBLIC, headers: { Origin: 'https://evil.example' }, body: { username: 'owner', password: PASSWORD } });assert.equal(wrongOrigin.status, 403);
  const mismatch = await call(s.web, { method: 'POST', path: '/api/login', host: PUBLIC, headers: { Origin: s.web.origin }, body: { username: 'owner', password: PASSWORD } });assert.equal(mismatch.status, 403, 'a local Origin on the public Host is refused');
  const ok = await s.publicLogin();assert.equal(ok.status, 200);assert.ok(ok.json.csrf);
  const cookie = ok.headers['set-cookie'][0];
  assert.match(cookie, /^roundtable=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000; Secure$/);
  const authed = await call(s.web, { path: '/api/auth', host: PUBLIC, headers: { Cookie: cookieOf(ok) } });assert.equal(authed.status, 200);assert.equal(authed.json.csrf, ok.json.csrf);assert.match(authed.headers['set-cookie'][0], /Secure/);
  assert.equal((await call(s.web, { method: 'POST', path: '/api/projects', host: PUBLIC, headers: { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}` }, body: { name: 'x' } })).status, 403, 'missing CSRF token');
  const created = await call(s.web, { method: 'POST', path: '/api/projects', host: PUBLIC, headers: { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': ok.json.csrf }, body: { name: 'from outside' } });assert.equal(created.status, 201);
  assert.equal((await call(s.web, { method: 'POST', path: '/api/projects', host: PUBLIC, headers: { Cookie: cookieOf(ok), Origin: 'https://evil.example', 'X-CSRF-Token': ok.json.csrf }, body: { name: 'x' } })).status, 403);
  const localSession = await s.localLogin();
  assert.equal((await call(s.web, { path: '/api/auth', host: PUBLIC, headers: { Cookie: cookieOf(localSession) } })).status, 401, 'a local session is useless on the public host');
  const out = await call(s.web, { method: 'POST', path: '/api/logout', host: PUBLIC, headers: { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': ok.json.csrf }, body: {} });assert.match(out.headers['set-cookie'][0], /Max-Age=0; Secure/);
  assert.equal((await call(s.web, { path: '/api/auth', host: PUBLIC, headers: { Cookie: cookieOf(ok) } })).status, 401, 'logged out');
  const state = s.store.get('meta', 'browser-sessions').sessions;assert.equal(state.length, 1, 'only the local session is left');
  assert.equal((await call(s.web, { path: '/api/state', host: PUBLIC, headers: { Authorization: `Bearer ${s.web.adminToken}` } })).status, 401, 'the administrator bearer is not accepted from the public origin');
  assert.equal((await call(s.web, { path: '/api/state', headers: { Authorization: `Bearer ${s.web.adminToken}` } })).status, 200, '…but still works locally');
});

test('the public origin refuses server life, local paths and listener settings even when logged in; the same calls stay available locally', async t => {
  const s = await server(t), ok = await s.publicLogin(), headers = { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': ok.json.csrf };
  const blocked = [['POST', '/api/shutdown'], ['POST', '/api/runtime-context'], ['POST', '/api/resources/listener'], ['POST', '/api/peers/listen'],
  ['GET', '/api/network/paths'], ['GET', '/api/folders'], ['POST', '/api/register'], ['GET', '/api/helper/read'], ['POST', '/api/join/server'],
  ['POST', '/api/join/probe'], ['POST', '/api/join/start'],
  ['POST', '/api/join/host-setup'], ['GET', '/api/join/candidates'], ['POST', '/api/join/discover'], ['POST', '/api/peers/connect'], ['POST',
      '/api/peers/grant'], ['POST', '/api/peers/rename'], ['POST', '/api/resources/config'], ['POST', '/api/diagnose']];
  for (const [method, target] of blocked) {
    const res = await call(s.web, { method, path: target, host: PUBLIC, headers, body: method === 'POST' ? {} : undefined });
    assert.equal(res.status, 403, `${method} ${target}`);assert.match(res.json.error, /주관 기기에서 직접 실행하세요/);
  }
  assert.equal(s.engine.draining, false, 'nothing was shut down');
  assert.equal((await call(s.web, { path: '/api/folders', headers: { Authorization: `Bearer ${s.web.adminToken}` } })).status, 200, 'local folders still work');
  for (const [method, target, body] of [['GET', '/api/state'], ['GET', '/api/join'], ['GET', '/api/timetable'], ['GET', '/api/external']]) assert.equal((await call(s.web, { method, path: target, host: PUBLIC, headers })).status === 403, false, `${target} is allowed`);
  // 공개 주소는 차단 목록 방식이다. 아래는 허용 경로의 대표 예이고(문서 표의 모든 줄이 아니다), 참가 승인·결정 답변·반납 확인은 사용자 결정으로 허용한다(P10).
  for (
    const [method, target] of [
      ['POST', '/api/join/open'],
      ['POST', '/api/join/requests/x/approve'],
      ['POST', '/api/join/requests/x/reject'],
      ['POST', '/api/join/devices/x/remove'],
      ['POST', '/api/join/removed/x/invite'],
      ['POST', '/api/join/removed/x/forget'],
      ['POST', '/api/devices/x/remove'],
      ['POST', '/api/join/reconnect'],
      ['POST', '/api/join/reset'],
      ['POST', '/api/peers/abc/revoke'],
      ['POST', '/api/join/devices/x/agents/abcd1234/revoke'],
      ['POST', '/api/join/close'],
      ['POST', '/api/sessions/attach'],
      ['POST', '/api/sessions'],
      ['POST', '/api/sessions/x/mode'],
      ['POST', '/api/session-creations/recover'],
      ['POST', '/api/timetable/reservations/x/release'],
      ['POST', '/api/timetable/blocks/x/release'],
      ['POST', '/api/runs/x/manual'],
      ['POST', '/api/runs/x/revise'],
      ['POST', '/api/deliveries/x/reconcile'],
      ['GET', '/api/decisions'],
      ['POST', '/api/decisions/answer'],
      ['POST', '/api/runs/x/extend'],
      ['POST', '/api/runs/x/approvals']
    ]
  )
    assert.notEqual((await call(s.web, { method, path: target, host: PUBLIC, headers, body: {} })).status, 403, `${method} ${target} stays allowed`);
});

test('the public origin may detect and create agents but never receives the local executable path', async t => {
  const s = await server(t), ok = await s.publicLogin(), headers = { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': ok.json.csrf };
  const checks = [{ id: 'installed', status: 'ready', detail: '1.0' }, { id: 'cwd', status: 'ready' }, { id: 'login', status: 'ready' }];
  s.engine.adapters.diagnose = async () => ({ checks });
  const local = await call(s.web, { path: '/api/agents/detect', headers: { Authorization: `Bearer ${s.web.adminToken}` } });
  const remote = await call(s.web, { path: '/api/agents/detect?refresh=1', host: PUBLIC, headers });
  assert.equal(remote.status, 200);
  assert.ok(remote.json.agents.length === 3 && remote.json.agents.every(a => a.path === null), 'no local path over the public host');
  assert.equal(local.status, 200);
  const made = await call(s.web, { method: 'POST', path: '/api/agents/quick', host: PUBLIC, headers, body: { provider: 'codex' } });
  assert.equal(made.status, 201, 'creating an agent is allowed from outside like the other session calls');
  const body = { provider: 'codex', cwd: '/etc', folder: '/tmp' };
  const forced = await call(s.web, { method: 'POST', path: '/api/agents/quick', host: PUBLIC, headers, body });
  assert.equal(forced.status, 201);
  // 공개 응답은 경로 대신 폴더 id와 이름이다(공개 JSON 정제). 요청 본문의 폴더는 무시되고 서버가 고른 최근 폴더가 쓰인다.
  const picked = await realpath(s.dir);
  assert.equal(forced.json.cwd, s.engine.folderToken(picked), 'a folder in the request body is ignored: the server picks its own recent folder');
  assert.equal(forced.json.cwdName, path.basename(picked));
  assert.equal(JSON.stringify(forced.json).includes(picked), false, 'and the path itself is not in the answer');
  assert.equal(forced.json.cwd, made.json.cwd);
});

test('failed logins look identical for unknown users and wrong passwords, never name the user, lock by IP and by user, and the local screen is not locked out', async t => {
  const s = await server(t);
  const wrong = await s.publicLogin({ password: 'wrong password!!' }, '198.51.100.1'), unknown = await s.publicLogin({ username: 'nobody', password: 'wrong password!!' }, '198.51.100.2');
  assert.equal(wrong.status, 401);assert.equal(unknown.status, 401);assert.equal(wrong.json.error, unknown.json.error, 'same message');assert.equal(wrong.headers['set-cookie'], undefined);
  assert.doesNotMatch(wrong.text, /owner|nobody|존재|없는 사용자/);
  const ip = '198.51.100.9';
  for (let i = 0; i < 4; i++) assert.equal((await s.publicLogin({ password: `wrong password ${i}` }, ip)).status, 401);
  assert.equal((await s.publicLogin({ password: 'wrong password 4' }, ip)).status, 401, 'the fifth failure locks');
  const locked = await s.publicLogin({}, ip);assert.equal(locked.status, 429, 'even the right password is refused while locked');assert.match(locked.json.error, /15분/);
  assert.equal((await s.publicLogin({}, '198.51.100.10')).status, 200, 'another address is not locked by the IP rule');
  // a user lock across many addresses
  const s2 = await server(t);
  for (let i = 0; i < 10; i++) assert.equal((await s2.publicLogin({ password: `nope ${i}` }, `203.0.113.${i + 20}`)).status, 401);
  assert.equal((await s2.publicLogin({}, '203.0.113.99')).status, 429, 'ten failures for the user lock the user from every address');
  assert.equal((await s2.localLogin()).status, 200, 'the local screen ignores locks');
  assert.equal((await call(s2.web, { method: 'POST', path: '/api/login/unlock', host: PUBLIC, headers: { Cookie: cookieOf(await s2.localLogin()), Origin: `https://${PUBLIC}` }, body: {} })).status, 401);
  const owner = await s2.localLogin(), h = { Cookie: cookieOf(owner), Origin: s2.web.origin, 'X-CSRF-Token': owner.json.csrf };
  assert.equal((await call(s2.web, { method: 'GET', path: '/api/external', headers: h })).json.locks.users, 1);
  const shape = ['access', 'cloudflared', 'configError', 'enabled', 'locks', 'login', 'loginFile', 'off', 'origins', 'publicFile', 'publicOrigin', 'recent',
    'sessionDays', 'state'];
  const diagnosis = (await call(s2.web, { method: 'GET', path: '/api/external', headers: h })).json;
  assert.deepEqual(Object.keys(diagnosis).sort(), shape, 'API shape: /api/external with the module');
  const publicSession = await s.publicLogin({}, '198.51.100.11');
  assert.equal((await call(s.web, { method: 'POST', path: '/api/login/unlock', host: PUBLIC, headers: { Cookie: cookieOf(publicSession), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': publicSession.json.csrf }, body: {} })).status, 403, 'unlock only from the device itself');
  assert.equal((await call(s2.web, { method: 'POST', path: '/api/login/unlock', headers: h, body: {} })).status, 200);
  assert.equal((await s2.publicLogin({}, '203.0.113.99')).status, 200, 'unlocked');
  const dump = JSON.stringify([s.store.events(0, 1000), s.store.get('meta', 'login-history'), s.store.get('meta', 'login-guard')]);
  assert.equal(dump.includes(PASSWORD), false);assert.equal(dump.includes('wrong password'), false);assert.equal(/"owner"|nobody/.test(dump), false, 'no user names in events or history');
  assert.match(dump, /198\.51\.x\.x/);assert.equal(dump.includes('198.51.100.9'), false, 'only an address prefix is recorded');
});

test('password checks run at most two at a time with eight waiting; the rest get 429 at once, and parallel failures are counted before verification', async t => {
  const w = await workspace(t);await w.write('public.json', { publicOrigin: `https://${PUBLIC}` });await w.write('login.json', plainLogin());
  let running = 0, peak = 0, calls = 0, open; const gate = new Promise(resolve => { open = resolve; });
  const store = new Store();t.after(() => store.close());
  const ext = await new ExternalAccess({ store, dataDir: w.dir, verify: async (password, record) => { calls++; running++; peak = Math.max(peak, running); await gate; running--; return verifyPassword(password, record); } }).init();
  t.after(() => ext.close());
  const attempt = (n, password = 'wrong password!!') => ext.login({ username: `user${n}`, password, ip: `203.0.${n}.9`, publicRequest: true, local: false }).then(() => 200, error => error.status);
  const batch = Array.from({ length: 20 }, (_, n) => attempt(n));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(calls, 2, 'only two checks run at once');assert.equal(peak, 2);
  open();const statuses = await Promise.all(batch);
  assert.equal(calls, 10, 'two running plus eight waiting; nothing beyond that reaches scrypt');
  assert.equal(statuses.filter(s => s === 401).length, 10);assert.equal(statuses.filter(s => s === 429).length, 10);assert.equal(peak, 2);
  const guard = store.get('meta', 'login-guard');assert.equal(Object.keys(guard.ips).length, 10, 'rejected overflow requests are not counted against their address');
  assert.equal(Object.keys(guard.users).length, 10, 'and neither are their user names');
  // Same address in parallel: the failures are counted up front, so the sixth request is locked before it can reach scrypt.
  const w2 = await workspace(t);await w2.write('public.json', { publicOrigin: `https://${PUBLIC}` });await w2.write('login.json', plainLogin());
  let calls2 = 0;const store2 = new Store();t.after(() => store2.close());
  const ext2 = await new ExternalAccess({ store: store2, dataDir: w2.dir, verify: async (p, r) => { calls2++; await new Promise(resolve => setTimeout(resolve, 20)); return verifyPassword(p, r); } }).init();t.after(() => ext2.close());
  const same = await Promise.all(Array.from({ length: 12 }, () => ext2.login({ username: 'owner', password: 'wrong password!!', ip: '198.51.100.77', publicRequest: true, local: false }).then(() => 200, error => error.status)));
  assert.equal(calls2, 5, 'only five checks started for one address');assert.equal(same.filter(s => s === 429).length, 7);
  const ok = await ext2.login({ username: 'owner', password: PASSWORD, ip: '198.51.100.78', publicRequest: true, local: false });assert.equal(ok.username, 'owner');
  const clean = await workspace(t);await clean.write('public.json', { publicOrigin: `https://${PUBLIC}` });await clean.write('login.json', plainLogin());
  const extra = (await access(t, clean)).ext;for (let i = 0; i < 3; i++) await extra.login({ username: 'owner', password: 'wrong password!!', ip: '192.0.2.1', publicRequest: true, local: false }).catch(() => {});
  await extra.login({ username: 'owner', password: PASSWORD, ip: '192.0.2.1', publicRequest: true, local: false });
  assert.deepEqual(extra.guard().ips, {}, 'a success clears the counts that were added up front');
});

test('locks survive a restart; the window expires on its own; the guard is stored hashed', async t => {
  const clock = { t: Date.now() }, s = await server(t, { clock });
  for (let i = 0; i < 5; i++) await s.publicLogin({ password: `nope ${i}` }, '192.0.2.50');
  assert.equal((await s.publicLogin({}, '192.0.2.50')).status, 429);
  const restarted = (await access(t, { dir: s.dir }, { store: s.store, clock })).ext;
  await assert.rejects(restarted.login({ username: 'owner', password: PASSWORD, ip: '192.0.2.50', publicRequest: true, local: false }), /15분/, 'still locked after a restart');
  assert.equal(JSON.stringify(s.store.get('meta', 'login-guard')).includes('192.0.2.50'), false);
  clock.t += 16 * 60000;
  assert.equal((await restarted.login({ username: 'owner', password: PASSWORD, ip: '192.0.2.50', publicRequest: true, local: false })).username, 'owner', 'unlocked after the window');
});

test('without a login file the password login is off, the one-time link login still works, and without public.json nothing external exists', async t => {
  const s = await server(t, { login: null });
  assert.deepEqual((await call(s.web, { path: '/api/login/status', host: PUBLIC })).json, { enabled: false, public: true, secureUrl: `https://${PUBLIC}` });
  const refused = await s.publicLogin();assert.equal(refused.status, 503);assert.doesNotMatch(refused.text, /login\.json|파일|권한/, 'the unauthenticated answer never explains why');
  const link = new URL(s.web.makeLink()).hash.slice(1).split('=')[1];
  const boot = await call(s.web, { method: 'POST', path: '/api/bootstrap', headers: { Origin: s.web.origin }, body: { token: link } });assert.equal(boot.status, 200);assert.doesNotMatch(boot.headers['set-cookie'][0], /Secure/, 'the local cookie is not Secure');assert.match(boot.headers['set-cookie'][0], /Max-Age=31536000/);
  const w = await workspace(t), store = new Store(), engine = new Engine(store, { adapters: new CliAdapters() }), ext = (await access(t, w, { store })).ext;
  const web = await startServer({ store, engine, port: 0, defaultCwd: w.dir, external: ext, onDiagnostic: () => {} });
  t.after(async () => { await engine.shutdown(); await web.close(); store.close(); });
  assert.equal((await call(web, { path: '/api/login/status', host: PUBLIC })).status, 403, 'the public host is not even allowed');
  assert.equal((await call(web, { method: 'POST', path: '/api/login', headers: { Origin: web.origin }, body: { username: 'a', password: 'b' } })).status, 404, 'no public.json: the login API is off');
  const bare = await startServer({ store, engine, port: 0, defaultCwd: w.dir, onDiagnostic: () => {} });
  t.after(() => bare.close());
  assert.equal((await call(bare, { method: 'POST', path: '/api/login', headers: { Origin: bare.origin }, body: {} })).status, 404, 'no external module, no login API');
  assert.equal((await call(bare, { path: '/api/login/status' })).json.enabled, false);
});

test('diagnostics: public origin, user count and hashed state, locks and recent attempts with address prefixes; paths only locally; cloudflared check is read-only', async t => {
  const processes = ['/opt/homebrew/bin/cloudflared --config /Users/x/other.yml tunnel run', 'cloudflared --config /data/external-access/roundtable.yml tunnel run', '/usr/bin/vim roundtable.yml'];
  const w = await workspace(t);await w.write('public.json', { publicOrigin: `https://${PUBLIC}` });await w.write('login.json', plainLogin());
  const calls = [], { ext } = await access(t, w, { run: async (cmd, args) => { calls.push([cmd, args]); return { stdout: processes.join('\n') }; } });
  await assert.rejects(ext.login({ username: 'owner', password: 'wrong password!!', ip: '203.0.113.7', publicRequest: true, local: false }));
  await ext.login({ username: 'owner', password: PASSWORD, ip: '2001:db8:1::5', publicRequest: true, local: false });
  const local = await ext.status({ local: true }), remote = await ext.status({ local: false });
  assert.deepEqual(calls, [['ps', ['-axo', 'command=']], ['ps', ['-axo', 'command=']]], 'only a process listing is read');
  assert.equal(local.cloudflared.roundtableTunnel, true);assert.equal(local.loginFile, w.loginFile);assert.equal(remote.loginFile, null);assert.equal(remote.publicFile, null);
  assert.deepEqual(local.recent.map(x => [x.ok, x.ip, x.public]), [[true, '2001:db8::/32', true], [false, '203.0.x.x', true]]);
  assert.equal(JSON.stringify(local).includes('/Users/x/other.yml'), false, 'other tunnels are not reported');
  const other = (await access(t, w, { run: async () => ({ stdout: processes[0] }) })).ext;assert.equal((await other.cloudflared()).roundtableTunnel, false);
  const broken = (await access(t, w, { run: async () => { throw new Error('ps failed'); } })).ext;assert.deepEqual(await broken.cloudflared(), { checked: false, roundtableTunnel: false });
});

test('cloudflared example files are created in the data folder only, with placeholders, and never overwrite what the user edited', async t => {
  const w = await workspace(t);await w.write('public.json', { publicOrigin: `https://${PUBLIC}` });
  const { ext } = await access(t, w), result = await ext.prepareFiles({ port: 4317 });
  const yml = await readFile(path.join(result.directory, 'roundtable.yml'),
    'utf8'), plist = await readFile(path.join(result.directory, `${tunnelLabel(w.dir)}.plist`), 'utf8');
  assert.equal(result.directory, path.join(w.dir, 'external-access'));assert.equal((await stat(result.directory)).mode & 0o777, 0o700);
  assert.match(yml, /tunnel: <tunnel-id>/);assert.match(yml, /hostname: table\.example\.com/);assert.match(yml, /service: http:\/\/127\.0\.0\.1:4317/);assert.match(yml, /httpHostHeader: table\.example\.com/);assert.match(yml, /service: http_status:404/);
  assert.match(plist, new RegExp(`<string>${tunnelLabel(w.dir).replaceAll('.', '\\.')}</string>`));
    assert.notEqual(tunnelLabel(w.dir), 'com.roundtable.cloudflared', 'an isolated folder never gets the operating label');
      assert.equal(result.label, tunnelLabel(w.dir));
        const config = path.join(result.directory, 'roundtable.yml').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(plist, new RegExp(`<string>--config</string><string>${config}</string><string>tunnel</string><string>run</string>`));
        assert.match(plist, /Example only/);
  assert.equal(yml.includes(PASSWORD), false);
  await writeFile(path.join(result.directory, 'roundtable.yml'), 'edited by the user');
  const again = await ext.prepareFiles();assert.equal(again.written.length, 0);assert.equal(again.skipped.length, 2);assert.equal(await readFile(path.join(result.directory, 'roundtable.yml'), 'utf8'), 'edited by the user');
  const off = await workspace(t);await assert.rejects((await access(t, off)).ext.prepareFiles(), /public\.json/);
});

test('the optional CLI helpers write hashed users atomically and keep the others', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-setuser-')));t.after(() => rm(dir, { recursive: true, force: true }));
  await setUser(dir, 'first', PASSWORD);await setUser(dir, 'second', `${PASSWORD} two`);
  const file = path.join(dir, 'auth', 'login.json'), data = JSON.parse(await readFile(file, 'utf8'));
  assert.equal((await stat(file)).mode & 0o777, 0o600);assert.equal((await stat(path.join(dir, 'auth'))).mode & 0o777, 0o700);assert.deepEqual(data.users.map(u => u.username), ['first', 'second']);assert.equal(JSON.stringify(data).includes(PASSWORD), false);
  await setUser(dir, 'First', 'replaced passphrase 99');assert.equal(JSON.parse(await readFile(file, 'utf8')).users.length, 2, 'the same name replaces, case-insensitively');
  await assert.rejects(setUser(dir, 'x', SHORT), /12자/);
  assert.deepEqual(await removeUser(dir, 'second'), { users: 1 });await assert.rejects(removeUser(dir, 'nobody'), /없습니다/);
});

test('the login form and the external-access card render safely, without secrets, and show local-only controls only locally', () => {
  const form = renderLoginForm({ enabled: true });
  assert.match(form, /autocomplete="username"/);assert.match(form, /autocomplete="current-password"/);assert.match(form, /type="password"/);assert.equal(/\sstyle\s*=/.test(form), false);
  assert.match(renderLoginForm({ enabled: false, publicHost: true }), /지금 로그인할 수 없습니다/);assert.doesNotMatch(renderLoginForm({ enabled: false, publicHost: true }), /login\.json|0600|권한|파일/, 'no reason is given to an unauthenticated visitor');
  const status = {
    enabled: true,
    publicOrigin: 'https://table.example.com',
    sessionDays: 30,
    loginFile: '/Users/x/auth/login.json',
    login: { state: 'ready', ready: true, users: 2, hashed: true, convertedNow: 1 },
    locks: { ips: 1, users: 0 },
    cloudflared: { checked: true, roundtableTunnel: true },
    recent: [
      { at: Date.parse('2026-10-16T14:00:00+09:00'), ok: false, ip: '203.0.x.x', public: true, reason: 'locked' },
      { at: Date.parse('2026-10-16T13:00:00+09:00'), ok: true, ip: '127.0.x.x', public: false }
    ]
  };
  const local = renderExternal(status, { local: true }), remote = renderExternal({ ...status, loginFile: null }, { local: false });
  assert.match(local, /https:\/\/table\.example\.com/);assert.match(local, /사용자 2명, 해시 저장됨/);assert.match(local, /이번에 평문 1명을 해시로 바꿨습니다/);assert.match(local, /잠금 중/);assert.match(local, /data-external-action="unlock"/);assert.match(local, /login\.json/);
  assert.match(local, /roundtable 터널 실행 중/);assert.match(local, /잠겨 거절/);assert.match(local, /203\.0\.x\.x/);
  assert.equal(/data-external-action|login\.json/.test(remote), false);assert.match(remote, /주관 기기 앞/);
  assert.match(renderExternal({ enabled: true, publicOrigin: 'https://t.example.com', sessionDays: 30, login: { state: 'error', ready: false, users: 0, reason: '파일 권한은 0600이어야 합니다.', plaintextRemains: true }, locks: { ips: 0, users: 0 }, recent: [] }, { local: true }), /로그인 꺼짐[\s\S]*0600[\s\S]*평문 비밀번호가 파일에 남아 있습니다/);
  assert.match(renderExternal({ enabled: false, login: {}, locks: {} }, { local: true }), /꺼짐[\s\S]*auth\/public\.json/);
  assert.doesNotMatch(renderExternal({ enabled: true, publicOrigin: '<img onerror=1>', sessionDays: 1, login: { ready: true, users: 1, hashed: true }, locks: { ips: 0, users: 0 }, recent: [] }, { local: true }), /<img/);
});

test('P10: from the public origin a removed device can be invited again and forgotten; approval stays a code-checked decision', async t => {
  const asked = [];
  const invite = async nodeId => {
    asked.push(['invite', nodeId]);
    return { open: true, invited: { nodeId, name: 'WSL PC' } };
  };
  const join = { host: { status: () => ({ requests: [], devices: [] }), invite,
    forgetRemoved: nodeId => { asked.push(['forget', nodeId]); return { removed: [] }; } }, client: { status: async () => ({ phase: 'idle' }) } };
  const s = await server(t, { join }), ok = await s.publicLogin();
  const headers = { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': ok.json.csrf };
  const invited = await call(s.web, { method: 'POST', path: '/api/join/removed/3f2c9a10-0000-4000-8000-000000000001/invite', host: PUBLIC, headers, body: {} });
  assert.equal(invited.status, 200, invited.text);
  assert.equal(invited.json.invited.name, 'WSL PC');
  const forget = await call(s.web, { method: 'POST', path: '/api/join/removed/3f2c9a10-0000-4000-8000-000000000001/forget', host: PUBLIC, headers, body: {} });
  assert.equal(forget.status, 200);
  assert.deepEqual(asked.map(a => a[0]), ['invite', 'forget']);
  const anonymous = await call(s.web, { method: 'POST', path: '/api/join/removed/x/invite', host: PUBLIC, body: {} });
  assert.equal(anonymous.status, 401, 'without a login nothing is answered');
});

test('the LaunchAgent label of the example plist is the operating one only for the operating data folder, and unique per other folder', () => {
  const operating = path.join(os.tmpdir(), 'rt-operating-folder');
  assert.equal(tunnelLabel(operating, operating), 'com.roundtable.cloudflared');
  assert.equal(tunnelLabel(`${operating}/`, operating), 'com.roundtable.cloudflared', 'the same folder written another way');
  const a = tunnelLabel(path.join(os.tmpdir(), 'rt-isolated-a'), operating), b = tunnelLabel(path.join(os.tmpdir(), 'rt-isolated-b'), operating);
  assert.match(a, /^com\.roundtable\.cloudflared\.[0-9a-f]{8}$/);
  assert.notEqual(a, b);
  assert.equal(a, tunnelLabel(path.join(os.tmpdir(), 'rt-isolated-a'), operating), 'deterministic for the same folder');
  assert.notEqual(a, 'com.roundtable.cloudflared');
});

test('autopilot actions and the budget decision work on the public address and are recorded as public, whatever the body says', async t => {
  const s = await server(t), ok = await s.publicLogin(), headers = { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': ok.json.csrf };
  const project = s.engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
  const saved = s.store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', folder: '/tmp/x', lead: { provider: 'claude', model: 'opus', sessionId: 'none' }, firstGoals: [],
    goalChoices: [] });
  saved.roles = { preset: 'solo' };
  saved.autopilot = { mode: 'auto', steps: 0, failures: 0, log: [], stopped: null, budget: null };
  s.store.put('projects', saved);
  const stop = await call(s.web, { method: 'POST', path: `/api/projects/${project.id}/autopilot`, host: PUBLIC, headers, body: { action: 'stop',
    by: 'local' } });
  assert.equal(stop.status, 200, stop.text);
  assert.equal(s.store.get('projects', project.id).autopilot.log.at(-1).by, 'public', 'a body field never sets who did it');
  const blocked = s.store.get('projects', project.id);
  blocked.autopilot.stopped = { at: 1, reason: '예산(자동 목표 3개)에 도달했습니다.', hint: 'h', budget: true };
  s.store.put('projects', blocked);
  const list = await call(s.web, { path: '/api/decisions', host: PUBLIC, headers });
  const item = list.json.items.find(i => i.kind === 'autocontinue');
  assert.ok(item, 'the continue question is on the public list too');
  const answered = await call(s.web, { method: 'POST', path: '/api/decisions/answer', host: PUBLIC, headers, body: { id: item.id, option: 'continue' } });
  assert.equal(answered.status, 200, answered.text);
  const done = s.store.get('projects', project.id).autopilot;
  assert.equal(done.stopped, null);
  assert.equal(done.log.at(-1).by, 'public');
  assert.equal((await call(s.web, { method: 'POST', path: `/api/projects/${project.id}/autopilot`, host: PUBLIC, headers,
    body: { action: 'budget' } })).status, 400);
});

test('on the public address the conversation route and the event signal never carry tool calls, outputs or any content', async t => {
  const s = await server(t), ok = await s.publicLogin(), headers = { Cookie: cookieOf(ok), Origin: `https://${PUBLIC}`, 'X-CSRF-Token': ok.json.csrf };
  const project = s.engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
  s.store.put('sessions', { id: 's1', name: 'lead', provider: 'codex', role: 'coordinator', mode: 'read-only', state: 'idle', transport: 'managed',
    interface: 'cli', cwd: '/tmp/x', instance: 'i',
    createdAt: 1 });
  const delivery = { id: 'd-public-1', runId: null, projectId: project.id, sessionId: 's1', version: 0, kind: 'intake', status: 'running', createdAt: 1,
    body: 'x', attempts: [] };
  s.store.put('deliveries', delivery);
  const port = Number(new URL(s.web.origin).port), seen = [];
  const stream = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET', headers: { Host: PUBLIC, ...headers,
    Accept: 'text/event-stream' } }, res => {
    res.on('data', chunk => seen.push(chunk.toString()));
  });
  stream.on('error', () => {});
  stream.end();
  t.after(() => stream.destroy());
  await new Promise(resolve => setTimeout(resolve, 300));
  s.engine.recordStream(delivery.id, { type: 'text', text: '공개에도 보이는 글' });
  s.engine.recordStream(delivery.id, { type: 'tool', tool: 'Bash', target: 'cat /Users/x/.ssh/비밀파일' });
  s.engine.recordStream(delivery.id, { type: 'tool_result', text: '출력-비밀-본문', code: 0 });
  s.engine.recordStream(delivery.id, { type: 'approval', text: '승인 대기: Bash' });
  await new Promise(resolve => setTimeout(resolve, 600));
  const signals = seen.join('');
  assert.match(signals, /"deliveryId":"d-public-1"/, 'the signal arrived on the public stream');
  assert.equal(/공개에도|Bash|비밀|출력/.test(signals), false, 'the signal has no content at all');
  const got = await call(s.web, { path: `/api/deliveries/${delivery.id}/stream?after=0`, host: PUBLIC, headers });
  assert.equal(got.status, 200, got.text);
  assert.deepEqual(got.json.entries.map(e => e.entry), [{ type: 'text', text: '공개에도 보이는 글' }, { type: 'tool', hidden: true },
    { type: 'tool_result', hidden: true },
    { type: 'approval', text: '승인 대기: Bash' }]);
  assert.equal(/비밀파일|출력-비밀|\.ssh/.test(got.text), false, 'no tool input or output in the public body');
  const local = await call(s.web, { path: `/api/deliveries/${delivery.id}/stream?after=0`, headers: { Authorization: `Bearer ${s.web.adminToken}` } });
  assert.equal(local.json.entries[1].entry.target.includes('비밀파일'), true, 'the local view still has the command line');
  for (const pieces of [['sk-abcdef', '1234567890'], ['sk-', 'abcdef1234', '567890']]) {
    const split = { ...delivery, id: `d-public-split-${pieces.length}` };
    s.store.put('deliveries', split);
    const adapters = new CliAdapters(), requestedId = '5b0c1a64-8d0d-4f2b-9f2e-000000000001';
    adapters.authenticate = async () => ({ ok: true });
    adapters.runner = async (_command, _args, options) => {
      options.onLine(JSON.stringify({ type: 'init', session_id: requestedId }));
      for (const content of pieces) options.onLine(JSON.stringify({ type: 'message', role: 'assistant', content }));
      options.onLine(JSON.stringify({ type: 'result', status: 'success' }));
      return { spawned: true, code: 0, stdout: '', stderr: '' };
    };
    const result = await adapters.deliver({ provider: 'gemini', interface: 'cli', transport: 'managed', cwd: s.dir,
      mode: 'read-only', requestedId, authMode: 'subscription' }, split, { onEvent: event => {
      if (event.kind === 'stream') s.engine.recordStream(split.id, event.entry);
    } });
    assert.equal(result.status, 'succeeded');
    const shown = await call(s.web, { path: `/api/deliveries/${split.id}/stream?after=0`, host: PUBLIC, headers });
    assert.equal(shown.status, 200);
    assert.deepEqual(shown.json.entries.map(e => e.entry), [{ type: 'text', text: '[redacted]' }]);
    const saved = JSON.stringify(s.store.streamSince(split.id));
    for (const piece of pieces) {
      assert.equal(shown.text.includes(piece), false, 'no secret fragment in the public HTTP response');
      assert.equal(saved.includes(piece), false, 'no secret fragment in the stream database');
    }
  }
  assert.equal((await call(s.web, { path: '/api/deliveries/missing/stream', host: PUBLIC, headers })).status, 404);
});
