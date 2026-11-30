import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, writeFile, mkdtemp, rm, realpath, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { ExternalAccess, setUser, removeUser, hashPassword } from '../src/web/external-access.js';
import { startServer } from '../src/web/server.js';

// F1(리뷰 2026-10-19): CLI·수동 파일 편집·서버가 꺼진 동안의 자격 변경도 옛 공개 쿠키와 열린 이벤트 스트림을 회수한다.
// 재현 스크립트 repro-auth-revocation.mjs를 기대값을 뒤집어 옮겼다. 모든 파일은 임시 폴더에 둔다(운영 폴더는 건드리지 않는다).
const HOST = 'review.example.com', OLD = 'review-old-password', NEW = 'review-new-password';
async function setup(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-auth-revoke-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'auth'), { mode: 0o700 });
  await writeFile(path.join(dir, 'auth', 'public.json'), JSON.stringify({ publicOrigin: `https://${HOST}` }), { mode: 0o600 });
  await setUser(dir, 'fixture-user', OLD);
  const store = new Store(), live = [];
  const start = async () => {
    const engine = new Engine(store, { adapters: { probes: {}, close() {} } });
    const external = await new ExternalAccess({ store, dataDir: dir }).init();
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
  return { dir, store, start, stop };
}
const request = (web, endpoint, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request(web.origin + endpoint, { method, headers: { Host: HOST, Origin: `https://${HOST}`, ...headers } }, res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => resolve({ status: res.statusCode, setCookie: res.headers['set-cookie']?.[0] || null, text: Buffer.concat(parts).toString() }));
  });
  req.on('error', reject);
  req.end(body);
});
const login = async (web, password, username = 'fixture-user') => {
  const result = await request(web, '/api/login',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
  return { status: result.status, cookie: result.setCookie?.split(';')[0] || null };
};
const state = (web, cookie) => request(web, '/api/state', { headers: { Cookie: cookie } }).then(result => result.status);
// 공개 주소로 이벤트 스트림을 연다. closed는 서버가 스트림을 끝내면 이행된다.
function openStream(web, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request(web.origin + '/api/events', { headers: { Host: HOST, Origin: `https://${HOST}`, Cookie: cookie } }, res => {
      const closed = new Promise(done => { res.on('end', () => done('ended')); res.on('close', () => done('ended')); });
      res.once('data', () => resolve({ status: res.statusCode, closed, abort: () => req.destroy() }));
    });
    req.on('error', reject);
    req.end();
  });
}
const within = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('open'), ms))]);

test('F1: a password changed with the CLI function revokes the old cookie and the open event stream; the new password logs in', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD);
  assert.equal(old.status, 200);
  assert.equal(await state(web, old.cookie), 200);
  const stream = await openStream(web, old.cookie);
  assert.equal(stream.status, 200);
  await setUser(w.dir, 'fixture-user', NEW);
  await external.refresh();
  assert.equal(await state(web, old.cookie), 401, 'the old cookie no longer works');
  assert.equal(await within(stream.closed, 2000), 'ended', 'the stream the old session had open is closed');
  assert.equal((await login(web, OLD)).status, 401);
  const fresh = await login(web, NEW);
  assert.equal(fresh.status, 200);
  assert.equal(await state(web, fresh.cookie), 200, 'the new password gives a working session');
});

test('F1: removing the user with the CLI function revokes the cookie, and recreating the user does not bring it back', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD);
  await removeUser(w.dir, 'fixture-user');
  await external.refresh();
  assert.equal(external.loginReady(), false);
  assert.equal(await state(web, old.cookie), 401);
  await setUser(w.dir, 'fixture-user', OLD);      // 같은 이름, 같은 비밀번호로 다시 만든다
  await external.refresh();
  assert.equal(await state(web, old.cookie), 401, 'a recreated user starts from a newer generation');
  const fresh = await login(web, OLD);
  assert.equal(fresh.status, 200);
  assert.equal(await state(web, fresh.cookie), 200);
});

test('F1: editing login.json by hand is the same path (a new hash revokes, an untouched user keeps the session)', async t => {
  const w = await setup(t), { external, web } = await w.start();
  await setUser(w.dir, 'second-user', 'second-user-password');
  await external.refresh();
  const first = await login(web, OLD), second = await login(web, 'second-user-password', 'second-user');
  assert.equal(await state(web, first.cookie), 200);
  assert.equal(await state(web, second.cookie), 200);
  const file = path.join(w.dir, 'auth', 'login.json'), data = JSON.parse(await readFile(file, 'utf8'));
  data.users.find(u => u.username === 'fixture-user').passwordHash = await hashPassword(NEW);
  await writeFile(file, JSON.stringify(data), { mode: 0o600 });
  await external.refresh();
  assert.equal(await state(web, first.cookie), 401, 'the edited user is revoked');
  assert.equal(await state(web, second.cookie), 200, 'the other user is not affected');
});

test('F1: a change made while the server is stopped still revokes the cookie after the restart (generations and fingerprints persist)', async t => {
  const w = await setup(t), first = await w.start();
  const old = await login(first.web, OLD);
  assert.equal(await state(first.web, old.cookie), 200);
  await w.stop(first);
  await setUser(w.dir, 'fixture-user', NEW);      // 서버가 꺼져 있어 아무 프로세스도 알아채지 못한다
  const second = await w.start();
  assert.equal(await state(second.web, old.cookie), 401, 'the old cookie does not survive the restart');
  const fresh = await login(second.web, NEW);
  assert.equal(await state(second.web, fresh.cookie), 200);
  await w.stop(second);
  const third = await w.start();
  assert.equal(await state(third.web, fresh.cookie), 200, 'a restart without a change keeps the session');
});

test('F1: the screen path still revokes, and a change counts once (no double generation bump)', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD);
  await external.changePassword('fixture-user', NEW);
  assert.equal(external.generationOf('fixture-user'), 1);
  assert.equal(await state(web, old.cookie), 401);
  const fresh = await login(web, NEW);
  assert.equal(await state(web, fresh.cookie), 200);
  await external.deleteUser('fixture-user', { confirm: true });
  assert.equal(external.generationOf('fixture-user'), 2);
  assert.equal(await state(web, fresh.cookie), 401);
});

// ---- WSL 리뷰 후속: 감시 없이도·폴더가 늦게 생겨도·파일이 깨져도 회수는 지연되지 않는다 ---------------------------------------------------
async function bare(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-auth-bare-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(), engine = new Engine(store, { adapters: { probes: {}, close() {} } });
  const external = await new ExternalAccess({ store, dataDir: dir }).init();
  const web = await startServer({ store, engine, external, port: 0, onDiagnostic() {} });
  t.after(async () => {
    await web.close();
    external.close();
    await engine.shutdown();
    store.close();
  });
  return { dir, store, external, web, engine };
}
const loginFile = dir => path.join(dir, 'auth', 'login.json');

test('F1: an auth folder that appears after the server started gets its watcher late, and a CLI change is noticed even with no watcher at all', async t => {
  const w = await bare(t);
  assert.equal(w.external.watcher, null, 'no folder yet, so no watcher');
  await w.external.savePublic({ publicOrigins: [`https://${HOST}`] });      // 폴더를 처음 만드는 화면 경로
  await w.external.addUser('fixture-user', OLD);
  assert.ok(w.external.watcher, 'the watcher was attached once the folder existed');
  const old = await login(w.web, OLD);
  assert.equal(await state(w.web, old.cookie), 200);
  w.external.watcher.close();      // 이제 모든 파일 감시를 없앤다
  w.external.watcher = null;
  w.external.watchAuth = () => {};
  await setUser(w.dir, 'fixture-user', NEW);
  assert.equal(await state(w.web, old.cookie), 401, 'the very next ordinary request notices the change');
  assert.equal((await login(w.web, NEW)).status, 200);
});

test('F1: an open event stream closes when its user\'s generation moves, even without the revoke hook', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD);
  const stream = await openStream(web, old.cookie);
  external.bumpGeneration('fixture-user');
  w.store.event('test.ping', {}, Date.now());
  assert.equal(await within(stream.closed, 2000), 'ended');
});

test('F1: while login.json is broken public sessions are refused (fail closed) and deleted, a fresh login works once it is fixed', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD), file = loginFile(w.dir), good = await readFile(file, 'utf8');
  const stream = await openStream(web, old.cookie);
  await writeFile(file, '{ not json', { mode: 0o600 });
  assert.equal(await state(web, old.cookie), 401, 'refused while the credential file is broken');
  assert.equal(external.cred.state, 'error');
  w.store.event('test.ping', {}, Date.now());
  assert.equal(await within(stream.closed, 2000), 'ended', 'the open stream is closed too');
  await writeFile(file, good, { mode: 0o600 });
  assert.equal(await state(web, old.cookie), 401, 'a refused session was deleted: the repair does not bring it back');
  assert.equal((await login(web, OLD)).status, 200, 'a fresh login works again');
});

test('F1: a failed record of the revocation is retried on the next request and stays closed meanwhile', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD), put = w.store.put.bind(w.store);
  let failures = 1;
  w.store.put = (kind, doc, ...rest) => {
    if (kind === 'meta' && doc?.id === 'login-generations' && failures-- > 0) throw new Error('disk full');
    return put(kind, doc, ...rest);
  };
  await setUser(w.dir, 'fixture-user', NEW);
  assert.equal(await state(web, old.cookie), 401, 'closed while the record could not be written');
  assert.equal(await state(web, old.cookie), 401, 'and still closed after the retry recorded the revocation');
  assert.equal(external.generationOf('fixture-user'), 1);
  const fresh = await login(web, NEW);
  assert.equal(await state(web, fresh.cookie), 200);
});

test('F1: the screen path revokes by itself when the reload cannot', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD);
  const reload = external.refresh;
  external.refresh = async () => { throw new Error('reload failed'); };
  await external.changePassword('fixture-user', NEW);
  assert.equal(external.generationOf('fixture-user'), 1, 'the fallback raised the generation once');
  assert.equal(await state(web, old.cookie), 401);
  external.refresh = reload;
  await external.refresh();
  assert.equal(external.generationOf('fixture-user'), 1, 'a later reload does not count the same change again');
});

test('F1: a watcher that reports an error is dropped and attached again by the next refresh', async t => {
  const w = await bare(t);
  await w.external.savePublic({ publicOrigins: [`https://${HOST}`] });
  const first = w.external.watcher;
  assert.ok(first);
  first.emit('error', new Error('watch failed'));
  assert.equal(w.external.watcher, null, 'the broken watcher is dropped');
  await w.external.refresh();
  assert.ok(w.external.watcher && w.external.watcher !== first, 'and a new one is attached');
});

test('F1: on Linux the file watcher can run the reload right after the write; the screen path still counts one change once', async t => {
  const w = await setup(t), { external, web } = await w.start();
  const old = await login(web, OLD), write = external.writeUsers.bind(external);
  external.writeUsers = async users => {
    await write(users);
    await external.refresh();      // 감시 콜백이 revokeAfterWrite보다 먼저 reload를 끝내는 순서를 모사한다
  };
  await external.changePassword('fixture-user', NEW);
  assert.equal(external.generationOf('fixture-user'), 1, 'one password change is one generation');
  assert.equal(await state(web, old.cookie), 401);
  const fresh = await login(web, NEW);
  await external.deleteUser('fixture-user', { confirm: true });
  assert.equal(external.generationOf('fixture-user'), 2, 'one removal is one more generation');
  assert.equal(await state(web, fresh.cookie), 401);
});

test('F1: without any watcher the screen path also counts one change once (the reload inside the call does the recording)', async t => {
  const w = await setup(t), { external, web } = await w.start();
  external.watcher?.close();
  external.watcher = null;
  external.watchAuth = async () => {};
  const old = await login(web, OLD);
  await external.changePassword('fixture-user', NEW);
  assert.equal(external.generationOf('fixture-user'), 1);
  assert.equal(await state(web, old.cookie), 401);
  await external.deleteUser('fixture-user', { confirm: true });
  assert.equal(external.generationOf('fixture-user'), 2);
});

test('F1: a watcher on a folder that was removed or replaced is closed and attached again by the next refresh', async t => {
  const w = await bare(t);
  await w.external.savePublic({ publicOrigins: [`https://${HOST}`] });
  const first = w.external.watcher;
  assert.ok(first);
  w.external.watchedIno = -1;      // 폴더가 다른 inode로 바뀐 것을 모사한다(지웠다 다시 만들면 Linux에서 옛 감시는 오류 없이 남는다)
  await w.external.refresh();
  assert.ok(w.external.watcher && w.external.watcher !== first, 'replaced folder: a new watcher');
  const second = w.external.watcher;
  await rm(path.join(w.dir, 'auth'), { recursive: true, force: true });
  await w.external.refresh();
  assert.equal(w.external.watcher, null, 'removed folder: the old watcher is closed');
  assert.notEqual(second, null);
  await mkdir(path.join(w.dir, 'auth'), { mode: 0o700 });
  await w.external.refresh();
  assert.ok(w.external.watcher && w.external.watcher !== second, 'and a new one is attached once the folder is back');
});
