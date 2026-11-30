import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, chmod, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { hash } from '../src/core/util.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { ExternalAccess, parseOrigin, verifyPassword, shellQuote, tunnelLabel, tunnelName, MAX_ORIGINS } from '../src/web/external-access.js';

// WO-6a: 화면에서 쓰는 외부 접속 설정(공개 주소 목록·사용자·비밀번호·준비 파일)의 서버 쪽. 모든 파일은 임시 폴더에 둔다(운영 auth 폴더는 건드리지 않는다).
const A = 'table.example.com', B = 'second.example.org', PASSWORD = 'correct horse battery staple', SECRET = 'zz-secret-marker-9137-zz';
async function workspace(t, { publicJson, loginJson } = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-ext-settings-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auth = path.join(dir, 'auth');
  await mkdir(auth, { mode: 0o700 });
  await chmod(auth, 0o700);
  const put = async (name, value) => {
    const file = path.join(auth, name);
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    await chmod(file, 0o600);
  };
  if (publicJson) await put('public.json', publicJson);
  if (loginJson) await put('login.json', loginJson);
  return { dir, auth, put, publicFile: path.join(auth, 'public.json'), loginFile: path.join(auth, 'login.json') };
}
function call(web, { method = 'GET', path: target = '/', host, headers = {}, body }) {
  const port = Number(new URL(web.origin).port);
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: target, method, headers: { Host: host || `127.0.0.1:${port}`,
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
async function boot(t, options = {}) {
  const w = await workspace(t, options);
  const store = new Store(), engine = new Engine(store, { adapters: new CliAdapters() });
  options.seed?.(store);
  const external = await new ExternalAccess({ store, dataDir: w.dir, ...(options.verify ? { verify: options.verify } : {}) }).init();
  const diagnostics = [];
  const web = await startServer({ store, engine, port: 0, defaultCwd: w.dir, external, onDiagnostic: d => diagnostics.push(d) });
  t.after(async () => {
    external.close();
    await engine.shutdown();
    await web.close();
    store.close();
  });
  const admin = { Authorization: `Bearer ${web.adminToken}` };
  const api = (method, target, body) => call(web, { method, path: target, headers: admin, body });
  const publicLogin = (host, username = 'owner', password = PASSWORD) => call(web, { method: 'POST', path: '/api/login', host,
    headers: { Origin: `https://${host}`, 'CF-Connecting-IP': '203.0.113.7' }, body: { username, password } });
  const publicCall = (host, session, method, target, body) => call(web, { method, path: target, host,
    headers: { Cookie: session.headers['set-cookie'][0].split(';')[0], Origin: `https://${host}`, 'X-CSRF-Token': session.json.csrf }, body });
  return { ...w, store, engine, external, web, diagnostics, api, publicLogin, publicCall };
}

test('public.json accepts a list of up to five https hosts and still the single publicOrigin; anything else is refused with a fixed message', async t => {
  assert.deepEqual(parseOrigin(`HTTPS://${A.toUpperCase()}/`), { origin: `https://${A}`, host: A });
  assert.throws(() => parseOrigin('https://한글'), /xn--/, 'the refusal points to the punycode form');
  assert.equal(parseOrigin('https://한글.example').host, 'xn--bj0bj06e.example', 'a Korean domain is stored the way browsers send it');
  for (const bad of ['http://table.example.com', 'https://192.168.0.5', 'https://localhost', 'https://table.example.com:8443', 'https://table.example.com/x',
    'https://table.example.com/?q=1', 'https://u:p@table.example.com', 'table.example.com', '', null, 5, 'https://nodot']) {
    assert.throws(() => parseOrigin(bad), /https:\/\/도메인 형식/, String(bad));
  }
  const load = async publicJson => {
    const w = await workspace(t, { publicJson });
    const store = new Store(), ext = await new ExternalAccess({ store, dataDir: w.dir }).init();
    t.after(() => { ext.close(); store.close(); });
    return ext;
  };
  const single = await load({ publicOrigin: `https://${A}` });
  assert.deepEqual(
    [single.public.state, single.public.origins, single.isPublicHost(A), single.originOf(A.toUpperCase())],
    ['ready', [`https://${A}`], true, `https://${A}`],
    'the old form is a list of one'
  );
  const two = await load({ publicOrigin: `https://${A}`, publicOrigins: [`https://${A}`, `https://${B}`], sessionDays: 7 });
  assert.deepEqual(
    [two.public.hosts, two.isPublicHost(B), two.originOf(B), two.originOf('evil.example'), two.sessionSeconds],
    [[A, B], true, `https://${B}`, null, 7 * 86400]
  );
  const six = Array.from({ length: MAX_ORIGINS + 1 }, (_, i) => `https://h${i}.example.com`);
  const dup = [`https://${A}`, `https://${A.toUpperCase()}`];
  for (const bad of [{ publicOrigins: six }, { publicOrigins: [] }, { publicOrigins: dup }, { publicOrigins: 'https://x.example.com' },
    { publicOrigin: `https://${B}`, publicOrigins: [`https://${A}`] }, { publicOrigin: `https://${A}`, enabled: 'yes' },
    { publicOrigin: `https://${A}`, extra: 1 }]) {
    const ext = await load(bad);
    assert.equal(ext.public.state, 'error', JSON.stringify(bad));
    assert.equal(ext.isPublicHost(A), false);
  }
  const unnamed = await load({ publicOrigins: [`https://${A}`, `https://${B}`] });
  assert.equal(unnamed.public.origin, `https://${A}`, 'publicOrigin may be left out; the first host is the main one');
});

test('savePublic writes both keys with the first host as publicOrigin, 0600, atomically, and refuses bad input without touching the file', async t => {
  const s = await boot(t);
  const result = await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`, `https://${B}`], sessionDays: 14 });
  assert.equal(result.status, 200);
  assert.deepEqual([result.json.state, result.json.origins, result.json.sessionDays, result.json.off],
    ['no-login', [`https://${A}`, `https://${B}`], 14, false]);
  const saved = JSON.parse(await readFile(s.publicFile, 'utf8'));
  assert.deepEqual(saved, { publicOrigin: `https://${A}`, publicOrigins: [`https://${A}`, `https://${B}`], sessionDays: 14 });
  assert.equal((await stat(s.publicFile)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(s.auth)).sort(), ['public.json'], 'no temporary file is left behind');
  const before = await readFile(s.publicFile, 'utf8');
  for (const body of [{ publicOrigins: [] }, { publicOrigins: [`http://${A}`] }, { publicOrigins: [`https://${A}`, `https://${A}`] },
    { publicOrigins: [`https://${A}`], sessionDays: 0 },
    { publicOrigins: [`https://${A}`], sessionDays: 400 }, { publicOrigins: [`https://${A}`], enabled: 'no' }, { publicOrigins: 'x' }, {}]) {
    const bad = await s.api('PUT', '/api/external/public', body);
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  assert.equal(await readFile(s.publicFile, 'utf8'), before, 'nothing changed');
  // enabled false keeps everything and only adds the flag; leaving it out keeps the current state; true removes the flag
  await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`], enabled: false });
  assert.equal(JSON.parse(await readFile(s.publicFile, 'utf8')).enabled, false);
  const both = await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`, `https://${B}`] });
  assert.equal(both.json.state, 'off', 'stays off when not mentioned');
  assert.equal((await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`], enabled: true })).json.off, false);
  assert.equal('enabled' in JSON.parse(await readFile(s.publicFile, 'utf8')), false);
});

test('users are added, changed and removed from the screen; passwords are hashed at once; length, duplicate and 20-user rules hold', async t => {
  const s = await boot(t);
  await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`] });
  assert.equal((await s.api('POST', '/api/external/users', { username: 'owner', password: 'short-pw' })).status, 400);
  assert.equal((await s.api('POST', '/api/external/users', { username: '', password: PASSWORD })).status, 400);
  assert.equal((await s.api('POST', '/api/external/users', { username: 'owner', password: PASSWORD })).status, 201);
  const file = await readFile(s.loginFile, 'utf8');
  assert.equal(file.includes(PASSWORD), false);
  assert.match(JSON.parse(file).users[0].passwordHash, /^scrypt\$/);
  assert.equal((await stat(s.loginFile)).mode & 0o777, 0o600);
  const dup = await s.api('POST', '/api/external/users', { username: 'OWNER', password: PASSWORD });
  assert.equal(dup.status, 409);
  const status = await s.api('GET', '/api/external');
  assert.deepEqual([status.json.state, status.json.login.users, status.json.login.names], ['on', 1, ['owner']]);
  assert.equal((await s.publicLogin(A)).status, 200, 'the new user can log in from outside');
  for (let i = 1; i < 20; i++) assert.equal((await s.api('POST', '/api/external/users', { username: `user${i}`, password: PASSWORD })).status, 201);
  assert.equal((await s.api('POST', '/api/external/users', { username: 'one-too-many', password: PASSWORD })).status, 409);
  assert.equal((await s.api('DELETE', '/api/external/users/user5', {})).status, 200);
  assert.equal((await s.api('DELETE', '/api/external/users/nobody', {})).status, 404);
  assert.equal((await s.api('POST', '/api/external/users/nobody/password', { password: PASSWORD })).status, 404);
  assert.equal((await s.api('POST', '/api/external/users/owner/password', { password: 'short-pw' })).status, 400);
  assert.equal((await s.api('POST', '/api/external/users/%E0%A4%A/password', { password: PASSWORD })).status, 400, 'a broken escape is a normal 400');
});

test('changing a password ends that user\'s outside sessions only; removing a user does too; the local session is not affected', async t => {
  const s = await boot(t);
  await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`] });
  await s.api('POST', '/api/external/users', { username: 'owner', password: PASSWORD });
  await s.api('POST', '/api/external/users', { username: 'guest', password: `${PASSWORD} two` });
  const owner = await s.publicLogin(A), guest = await s.publicLogin(A, 'guest', `${PASSWORD} two`);
  const local = await call(s.web, { method: 'POST', path: '/api/login', headers: { Origin: s.web.origin }, body: { username: 'owner', password: PASSWORD } });
  const alive = session => s.publicCall(A, session, 'GET', '/api/auth').then(r => r.status);
  assert.deepEqual([await alive(owner), await alive(guest)], [200, 200]);
  assert.equal((await s.api('POST', '/api/external/users/owner/password', { password: 'a brand new passphrase 3' })).status, 200);
  assert.deepEqual([await alive(owner), await alive(guest)], [401, 200], 'only the changed user is signed out');
  const kept = await call(s.web, { path: '/api/auth', headers: { Cookie: local.headers['set-cookie'][0].split(';')[0] } });
  assert.equal(kept.status, 200, 'a local session is not an outside session');
  assert.equal((await s.publicLogin(A, 'owner', PASSWORD)).status, 401, 'the old password no longer works');
  assert.equal((await s.publicLogin(A, 'owner', 'a brand new passphrase 3')).status, 200);
  assert.equal((await s.api('DELETE', '/api/external/users/guest', {})).status, 200);
  assert.equal(await alive(guest), 401, 'a removed user is signed out');
});

test('removing the last user needs a confirmation and turns outside login off; turning access off keeps the files and refuses the public Host', async t => {
  const s = await boot(t, { publicJson: { publicOrigin: `https://${A}` } });
  await s.api('POST', '/api/external/users', { username: 'owner', password: PASSWORD });
  const first = await s.api('DELETE', '/api/external/users/owner', {});
  assert.equal(first.status, 409);
  assert.equal(first.json.confirm, 'last-user');
  assert.match(first.json.error, /외부 로그인이 꺼집니다/);
  assert.equal((await s.api('GET', '/api/external')).json.login.users, 1, 'nothing was removed');
  assert.equal((await s.api('DELETE', '/api/external/users/owner', { confirm: 'yes' })).status, 409, 'only true confirms');
  assert.equal((await s.api('DELETE', '/api/external/users/owner', { confirm: true })).status, 200);
  const status = (await s.api('GET', '/api/external')).json;
  assert.deepEqual([status.state, status.login.ready, status.login.users, status.enabled], ['no-login', false, 0, true]);
  assert.equal((await call(s.web, { path: '/api/login/status', host: A })).json.enabled, false);
  // 끄기: 파일은 지우지 않고 공개 Host 요청은 지금처럼 403
  await s.api('POST', '/api/external/users', { username: 'owner', password: PASSWORD });
  assert.equal((await s.api('GET', '/api/external')).json.state, 'on');
  await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`], enabled: false });
  assert.equal((await s.api('GET', '/api/external')).json.state, 'off');
  assert.equal((await call(s.web, { path: '/api/login/status', host: A })).status, 403);
  assert.equal((await s.publicLogin(A)).status, 403);
  assert.equal(JSON.parse(await readFile(s.loginFile, 'utf8')).users.length, 1, 'the user file is kept');
  assert.equal((await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`], enabled: true })).json.state, 'on');
  assert.equal((await s.publicLogin(A)).status, 200);
});

test('several public hosts: each Host is checked against its own Origin, login/status names the https address only for a listed Host', async t => {
  const s = await boot(t, { publicJson: { publicOrigins: [`https://${A}`, `https://${B}`] },
    loginJson: { version: 1, users: [{ username: 'owner', password: PASSWORD }] } });
  for (const host of [A, B]) {
    const status = await call(s.web, { path: '/api/login/status', host });
    assert.deepEqual(status.json, { enabled: true, public: true, secureUrl: `https://${host}` });
    assert.equal((await s.publicLogin(host)).status, 200, host);
  }
  const crossed = await call(s.web, { method: 'POST', path: '/api/login', host: B, headers: { Origin: `https://${A}` },
    body: { username: 'owner', password: PASSWORD } });
  assert.equal(crossed.status, 403, 'Host B with Origin A');
  assert.equal((await call(s.web, { path: '/api/login/status', host: 'evil.example' })).status, 403, 'an unlisted Host is refused outright');
  assert.deepEqual((await call(s.web, { path: '/api/login/status' })).json, { enabled: true, public: false }, 'the local origin gets no address');
  const forwarded = await call(s.web, { path: '/api/login/status', headers: { 'X-Forwarded-Host': A } });
  assert.equal(forwarded.json.secureUrl, undefined, 'forwarded headers never name an address');
});

test('every settings write is refused from the public origin even with a login and CSRF token, and changes nothing', async t => {
  const s = await boot(t, { publicJson: { publicOrigin: `https://${A}` }, loginJson: { version: 1, users: [{ username: 'owner', password: PASSWORD }] } });
  const session = await s.publicLogin(A);
  assert.equal(session.status, 200);
  const files = async () => [await readFile(s.publicFile, 'utf8'), await readFile(s.loginFile, 'utf8')];
  const before = await files();
  const writes = [['PUT', '/api/external/public', { publicOrigins: [`https://${B}`] }], ['POST', '/api/external/users', { username: 'x', password: PASSWORD }],
    ['POST', '/api/external/users/owner/password', { password: 'another long passphrase' }], ['DELETE', '/api/external/users/owner', { confirm: true }],
    ['POST', '/api/external/prepare', {}]];
  for (const [method, target, body] of writes) {
    const res = await s.publicCall(A, session, method, target, body);
    assert.equal(res.status, 403, `${method} ${target}`);
    assert.match(res.json.error, /^외부 접속에서는 사용할 수 없습니다\. 주관 기기에서 직접 실행하세요\.$/, 'refused by the public block list before the route runs');
  }
  assert.deepEqual(await files(), before);
  assert.equal(await s.publicCall(A, session, 'GET', '/api/external').then(r => r.status), 200, 'the read-only diagnosis is still available');
  const diagnosis = (await s.publicCall(A, session, 'GET', '/api/external')).json;
  assert.equal(diagnosis.publicFile, null);
  assert.deepEqual(diagnosis.login.names, [], 'user names are shown only in front of the device');
  assert.equal((await readdir(s.dir)).includes('external-access'), false, 'no example files were created');
  // local, but not the administrator: a browser session needs its CSRF token like any other write
  const local = await call(s.web, { method: 'POST', path: '/api/login', headers: { Origin: s.web.origin }, body: { username: 'owner', password: PASSWORD } });
  const cookie = local.headers['set-cookie'][0].split(';')[0];
  const add = (headers, name = 'x') => call(s.web, { method: 'POST', path: '/api/external/users', headers, body: { username: name, password: PASSWORD } });
  assert.equal((await add({ Cookie: cookie, Origin: s.web.origin })).status, 403, 'no CSRF token');
  assert.equal((await add({ Cookie: cookie, Origin: s.web.origin, 'X-CSRF-Token': local.json.csrf })).status, 201);
});

test('passwords and file contents never reach responses, events, history, diagnostics or error messages', async t => {
  const s = await boot(t);
  const seen = [];
  const note = res => { seen.push(res.text); return res; };
  note(await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`] }));
  note(await s.api('POST', '/api/external/users', { username: 'owner', password: SECRET }));
  note(await s.api('POST', '/api/external/users', { username: 'owner', password: SECRET }));
  note(await s.api('POST', '/api/external/users', { username: 'x', password: SECRET.slice(0, 8) }));
  note(await s.api('POST', '/api/external/users/owner/password', { password: `${SECRET}-2` }));
  note(await s.api('POST', '/api/external/users/nobody/password', { password: `${SECRET}-3` }));
  note(await s.api('GET', '/api/external'));
  const bad = await s.api('POST', '/api/external/users', { username: 'q', password: `${SECRET}-4`, junk: SECRET });
  seen.push(bad.text);
  // a broken login.json whose text contains the secret: JSON.parse messages quote the text, the settings API must not
  await s.put('login.json', `{"version":1,"users":[{"username":"owner","password":"${SECRET}"`);
  const afterBreak = [await s.api('POST', '/api/external/users', { username: 'late', password: PASSWORD }),
    await s.api('POST', '/api/external/users/owner/password', { password: PASSWORD }),
    await s.api('DELETE', '/api/external/users/owner', { confirm: true }), await s.api('GET', '/api/external')];
  for (const res of afterBreak) seen.push(res.text);
  // the same with a file whose first characters are the secret: JSON.parse then quotes them in its message
  await s.put('login.json', `${SECRET} is not json`);
  const afterGarbage = [await s.api('POST', '/api/external/users', { username: 'late', password: PASSWORD }),
    await s.api('DELETE', '/api/external/users/owner', { confirm: true })];
  for (const res of afterGarbage) {
    seen.push(res.text);
    assert.equal(res.status, 409);
  }
  await s.external.refresh();
  const wire = JSON.stringify([seen, s.store.events(0, 1000), s.store.get('meta', 'login-history'), s.diagnostics]);
  assert.equal(wire.includes(SECRET), false, 'no password or file text anywhere');
  assert.equal(wire.includes(SECRET.slice(0, 9)), false, 'not even the quoted start of a file (JSON.parse messages carry it)');
  assert.equal(wire.includes(PASSWORD), false);
  const events = s.store.events(0, 1000).map(e => e.kind).filter(kind => kind.startsWith('external.'));
  const wanted = ['external.public_changed', 'external.user_added', 'external.password_changed', 'external.user_added'];
  assert.deepEqual(events, wanted, 'only successful changes are recorded (the duplicate, short and unknown ones are not)');
  const added = s.store.events(0, 1000).find(e => e.kind === 'external.user_added');
  assert.deepEqual(added.data, { users: 1 }, 'a count only: user names do not reach the public event stream');
  assert.equal(JSON.stringify(s.store.events(0, 1000)).includes('owner'), false);
});

test('prepare lists every host in the example config and returns copyable commands; it never overwrites and never runs anything', async t => {
  const s = await boot(t);
  assert.equal((await s.api('POST', '/api/external/prepare', {})).status, 409, 'an address is needed first');
  await s.api('PUT', '/api/external/public', { publicOrigins: [`https://${A}`, `https://${B}`] });
  const first = await s.api('POST', '/api/external/prepare', {});
  assert.equal(first.status, 200);
  assert.equal(first.json.written.length, 2);
  const [create, routeA, routeB] = first.json.commands;
  const name = tunnelName(s.dir);
  assert.match(name, /^roundtable-[0-9a-f]{8}$/, 'an isolated folder gets its own tunnel name, never the operating one');
  assert.deepEqual([create, routeA, routeB], [`cloudflared tunnel create ${name}`, `cloudflared tunnel route dns ${name} '${A}'`,
    `cloudflared tunnel route dns ${name} '${B}'`]);
  assert.equal(first.json.tunnel, name);
  assert.match(first.json.commands[3], /^cloudflared --config '.*roundtable\.yml' tunnel run$/);
  const yml = await readFile(first.json.config, 'utf8');
  const port = new URL(s.web.origin).port;
  for (const host of [A, B]) assert.match(yml, new RegExp(`- hostname: ${host.replaceAll('.', '\\.')}\\n    service: http://127\\.0\\.0\\.1:${port}`));
  assert.equal((yml.match(/- hostname:/g) || []).length, 2);
  assert.match(yml, /- service: http_status:404\n$/);
  await writeFile(first.json.config, 'edited by the user', { mode: 0o600 });
  const again = await s.api('POST', '/api/external/prepare', {});
  assert.equal(again.json.written.length, 0);
  assert.equal(again.json.skipped.length, 2);
  assert.equal(await readFile(first.json.config, 'utf8'), 'edited by the user', 'the user\'s edit is kept');
});

test('an outside session saved by an older version (no user name) is ended on any password change, to be safe', async t => {
  const token = 'legacy-session-token';
  const s = await boot(t, { publicJson: { publicOrigin: `https://${A}` }, loginJson: { version: 1, users: [{ username: 'owner', password: PASSWORD }] },
    seed: store => store.put('meta', { id: 'browser-sessions', sessions: [[hash(token), { csrf: 'c', public: true, expiresAt: Date.now() + 3600000 }]] }) });
  const probe = () => call(s.web, { path: '/api/auth', host: A, headers: { Cookie: `roundtable=${token}` } }).then(r => r.status);
  assert.equal(await probe(), 200);
  assert.equal((await s.api('POST', '/api/external/users/owner/password', { password: 'a brand new passphrase 4' })).status, 200);
  assert.equal(await probe(), 401);
});

test('a login that is waiting for the password check fails when the password is changed or the user is removed in the meantime', async t => {
  const hold = { gate: null, entered: null };
  const users = [{ username: 'owner', password: PASSWORD }, { username: 'guest', password: `${PASSWORD} two` }];
  const s = await boot(t, { publicJson: { publicOrigin: `https://${A}` }, loginJson: { version: 1, users },
    verify: async (password, record) => {
      hold.entered?.();
      await hold.gate;
      return verifyPassword(password, record);
    } });
  const racing = async (name, password, change) => {
    let release;
    hold.gate = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { hold.entered = resolve; });
    const login = s.publicLogin(A, name, password);
    await entered;
    hold.entered = null;
    await change();
    release();
    return login;
  };
  const changed = await racing('owner', PASSWORD, () => s.api('POST', '/api/external/users/owner/password', { password: 'a brand new passphrase 5' }));
  assert.equal(changed.status, 401, 'the old password no longer opens a session');
  assert.equal(changed.headers['set-cookie'], undefined);
  assert.equal(changed.json.error, '아이디 또는 비밀번호가 올바르지 않습니다.', 'the same wording as any failed login');
  const removed = await racing('guest', `${PASSWORD} two`, () => s.api('DELETE', '/api/external/users/guest', { confirm: true }));
  assert.equal(removed.status, 401);
  assert.equal(removed.headers['set-cookie'], undefined);
  hold.gate = Promise.resolve();
  assert.equal((await s.publicLogin(A, 'owner', 'a brand new passphrase 5')).status, 200, 'without a change in between the login works');
});

test('an outside session whose user generation is older than the current one is removed on its next request', async t => {
  const token = 'old-generation-token';
  const s = await boot(t, { publicJson: { publicOrigin: `https://${A}` }, loginJson: { version: 1, users: [{ username: 'owner', password: PASSWORD }] },
    seed: store => {
      store.put('meta', { id: 'login-generations', users: { owner: 2 } });
      const make = generation => ({ csrf: 'c', public: true, username: 'owner', generation, expiresAt: Date.now() + 3600000 });
      store.put('meta', { id: 'browser-sessions', sessions: [[hash(token), make(1)], [hash('current'), make(2)]] });
    } });
  const probe = value => call(s.web, { path: '/api/auth', host: A, headers: { Cookie: `roundtable=${value}` } }).then(r => r.status);
  assert.deepEqual([await probe(token), await probe('current')], [401, 200]);
  assert.equal(s.store.get('meta', 'browser-sessions').sessions.length, 1, 'the old one was deleted, not just refused');
  await s.api('POST', '/api/external/users/owner/password', { password: 'a brand new passphrase 6' });
  assert.equal(s.external.generationOf('OWNER'), 3, 'a change raises the generation (saved, case-insensitive)');
});

// 복사용 명령은 사용자가 그대로 붙여 넣는다: 데이터 폴더 이름에 공백·작은따옴표·$( )·;·백틱이 있어도 한 인자로 남아야 한다.
// 시험은 명령을 실행하지 않는다: bash -n으로 문법만 보고, 맨 앞의 cloudflared를 printf로 바꿔 인자가 정확히 같은지만 비교한다.
test('copyable commands quote every path and value: spaces, quotes, $( ), semicolons and backticks stay one argument', async t => {
  assert.equal(shellQuote('a b'), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  const names = ['Application Support', "it's here", 'dollar $(echo pwned) paren', 'semi;echo pwned;', 'tick `echo pwned` end',
    'mix \'; $(echo pwned) `x` "q"'];
  for (const name of names) {
    const w = await workspace(t, { publicJson: { publicOrigins: [`https://${A}`, `https://${B}`] } });
    const dataDir = path.join(w.dir, 'Library', name);
    await mkdir(path.join(dataDir, 'auth'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(dataDir, 'auth', 'public.json'), JSON.stringify({ publicOrigins: [`https://${A}`, `https://${B}`] }), { mode: 0o600 });
    const store = new Store(), external = await new ExternalAccess({ store, dataDir }).init();
    t.after(() => { external.close(); store.close(); });
    const { commands, config } = await external.prepareFiles({ port: 4317 });
    assert.equal(config, path.join(dataDir, 'external-access', 'roundtable.yml'));
    const named = tunnelName(dataDir), route = host => ['tunnel', 'route', 'dns', named, host];
    const expected = [['tunnel', 'create', named], route(A), route(B), ['--config', config, 'tunnel', 'run']];
    assert.equal(commands.length, expected.length);
    commands.forEach((command, i) => {
      assert.equal(spawnSync('bash', ['-n', '-c', command]).status, 0, `valid shell: ${command}`);
      const probe = spawnSync('bash', ['-c', command.replace(/^cloudflared/, "printf '%s\\n'")], { encoding: 'utf8' });
      assert.equal(probe.stdout, `${expected[i].join('\n')}\n`, `${name}: ${command}`);
      assert.equal(probe.stderr, '', 'nothing else ran');
    });
  }
});

test('the tunnel name is the operating one only for the operating data folder; label, tunnel name, example file comments and commands all agree', async t => {
  const operating = path.join(os.tmpdir(), 'rt-operating-tunnel');
  assert.equal(tunnelName(operating, operating), 'roundtable');
  assert.equal(tunnelLabel(operating, operating), 'com.roundtable.cloudflared');
  const folder = path.join(os.tmpdir(), 'rt-isolated-tunnel'), suffix = tunnelLabel(folder, operating).split('.').at(-1);
  assert.equal(tunnelName(folder, operating), `roundtable-${suffix}`, 'the same eight characters as the label');
  assert.notEqual(tunnelName(folder, operating), tunnelName(path.join(os.tmpdir(), 'rt-isolated-other'), operating));
  // the files and commands of one prepare run say one name
  const s = await boot(t, { publicJson: { publicOrigins: [`https://${A}`] } });
  const result = await s.api('POST', '/api/external/prepare', {});
  const name = tunnelName(s.dir), yml = await readFile(result.json.config, 'utf8');
  assert.match(yml, new RegExp(`#   cloudflared tunnel create ${name}\\n#   cloudflared tunnel route dns ${name} ${A.replaceAll('.', '\\.')}\\n`),
    'the example file comments');
  assert.equal(/cloudflared tunnel (create|route dns) roundtable(\s|$)/.test(yml + result.json.commands.join('\n')), false,
    'the operating tunnel name appears nowhere');
  assert.ok(result.json.commands.slice(0, 2).every(c => c.includes(name)));
  assert.equal(result.json.tunnel, name);
  assert.equal(result.json.label, tunnelLabel(s.dir));
  assert.equal(path.basename(result.json.plist), `${result.json.label}.plist`);
  assert.equal(name.split('-').at(-1), result.json.label.split('.').at(-1));
});

test('the docs name the isolated tunnel the way the code does', async () => {
  const external = await readFile(new URL('../docs/EXTERNAL_ACCESS.md', import.meta.url),
    'utf8'), phase = await readFile(new URL('../docs/PHASE2.md', import.meta.url), 'utf8').catch(() => null);      // 개발 기록 문서는 공개본에 없다
  for (const [name, text] of [['EXTERNAL_ACCESS', external], ...(phase === null ? [] : [['PHASE2', phase]])]) {
    assert.match(text, /roundtable-<8자리>/, `${name} names the isolated tunnel pattern`);
    assert.match(text, /com\.roundtable\.cloudflared/, `${name} names the label`);
  }
  assert.match(external, /운영 이름 `roundtable`로 `route dns`를 하면 점검 호스트가 운영 터널에 붙으니/);
});
