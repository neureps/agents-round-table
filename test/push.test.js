import test from 'node:test';
import { decisionItems, lateStartWaits } from '../src/goals/decisions.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, stat, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { PUSH_ERRORS, PushService } from '../src/push/service.js';
import {
  MAX_ENDPOINT, b64, encryptPayload, endpointUrl, generateVapid, sendPush, subscriptionKeys, unb64, vapidHeader, vapidSubject
} from '../src/push/webpush.js';
import { pushRoutes } from '../src/web/routes/push.js';
import { startServer } from '../src/web/server.js';
import { KIND_PHRASE } from '../src/goals/decisions.js';
import zlib from 'node:zlib';
import { ICONS, png, raw } from '../scripts/dev/make-icons.mjs';
import { IOS_GUIDE, pushState, renderPushCard, sameKey } from '../public/views/render-push.js';
import { openJournaledStore } from '../src/journal/journal.js';
import { dataPaths } from '../src/core/paths.js';
import { PUBLIC_ACTOR, LOCAL_ACTOR } from '../src/core/actor.js';

const GOOD = 'https://fcm.googleapis.com/fcm/send/abc123';
// 받는 쪽(브라우저)의 키 한 벌과, 받는 쪽에서 하는 복호화(RFC 8291)를 흉내 낸다. 보낸 암호문을 실제로 풀어 내용을 확인한다.
function browser() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) } };
}
function decrypt(body, receiver) {
  const salt = body.subarray(0, 16), idLength = body[20], asPublic = body.subarray(21, 21 + idLength), cipher = body.subarray(21 + idLength);
  const shared = receiver.ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver.ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, receiver.auth, info, 32));
  const key = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(cipher.subarray(cipher.length - 16));
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, cipher.length - 16)), decipher.final()]);
  assert.equal(plain.at(-1), 2, 'last record delimiter');
  return JSON.parse(plain.subarray(0, -1).toString());
}

test('the encryption matches the RFC 8291 example byte for byte', () => {
  const out = encryptPayload({ plaintext: 'When I grow up, I want to be a watermelon',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg', ephemeral: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', salt: unb64('DGv6ra1nlYgDCS1FRnbzlw') });
  const expected = [
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWA',
    'mS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
  ].join('');
  assert.equal(b64(out), expected);
});

test('a random browser key can decrypt what is sent, and nobody else can', () => {
  const receiver = browser(), other = browser();
  const body = encryptPayload({ plaintext: JSON.stringify({ hello: '안녕' }), ...receiver.keys });
  assert.deepEqual(decrypt(body, receiver), { hello: '안녕' });
  assert.throws(() => decrypt(body, other));
});

test('only the browsers\' own push servers are accepted: https, default port, no user info', () => {
  for (const ok of [GOOD, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/Qx',
    'https://wns2-par02p.notify.windows.com/w/?token=x',
    'https://a.b.push.services.mozilla.com/x', 'https://fcm.googleapis.com:443/fcm/send/x']) assert.equal(endpointUrl(ok).protocol, 'https:', ok);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com/x',
    'https://user:pw@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x', 'https://push.services.mozilla.com/x', 'https://evilpush.apple.com/x', 'https://127.0.0.1/x', 'https://localhost/x',
    'https://notify.windows.com/x', 'ftp://fcm.googleapis.com/x', 'not a url', '',
      `https://fcm.googleapis.com/${'a'.repeat(2000)}`]) assert.throws(() => endpointUrl(bad), error => error.status === 400, bad);
});

test('subscription keys must be a real P-256 point and a 16-byte secret', () => {
  const receiver = browser();
  assert.deepEqual(subscriptionKeys(receiver.keys), receiver.keys);
  for (const keys of [{}, { p256dh: receiver.keys.p256dh }, { p256dh: 'AAAA', auth: receiver.keys.auth }, { p256dh: receiver.keys.p256dh, auth: 'AAAA' },
    { p256dh: b64(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)])), auth: receiver.keys.auth }, { p256dh: b64(Buffer.concat([Buffer.from([2]),
      Buffer.alloc(64)])), auth: receiver.keys.auth }])
    assert.throws(() => subscriptionKeys(keys), error => error.status === 400, JSON.stringify(keys).slice(0, 60));
});

test('the VAPID header verifies with the public key and names the push server, the contact and a short expiry', () => {
  const vapid = generateVapid(), now = 1.7e12, header = vapidHeader(vapid, 'https://fcm.googleapis.com/fcm/send/x', 'https://table.example.com', now);
  const [, jwt, key] = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(key, vapid.publicKey);
  assert.equal(unb64(vapid.publicKey).length, 65);
  const [head, claims, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(unb64(head)), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(unb64(claims)), { aud: 'https://fcm.googleapis.com', exp: Math.floor(now / 1000) + 12 * 3600, sub: 'https://table.example.com' });
  const publicKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64(unb64(vapid.publicKey).subarray(1, 33)),
    y: b64(unb64(vapid.publicKey).subarray(33)) }, format: 'jwk' });
  assert.equal(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, unb64(signature)), true);
});

async function fixture(t, { fetchImpl, subject = () => 'https://table.example.com', files = null } = {}) {
  const dataDir = files ?? await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-push-')));
  const store = new Store(), adapters = new CliAdapters();
  adapters.deliver = async session => ({ status: 'succeeded', nativeId: session.nativeId, result: 'done' });
  const engine = new Engine(store, { adapters });
  const session = await engine.createSession({ provider: 'codex', cwd: dataDir, mode: 'workspace-write' });
  const sent = [];
  const fake = fetchImpl ?? (async () => ({ status: 201 }));
  const push = await new PushService({ dataDir, store, engine, subject, fetchImpl: async (url, options) => { sent.push({ url, options }); return fake(url,
    options); } }).init();
  t.after(async () => { push.close(); await engine.shutdown(); store.close(); });
  const receivers = [];
  const add = async (host = 'fcm.googleapis.com', tail = receivers.length) => {
    const receiver = browser();
    receivers.push(receiver);
    await push.subscribe({ endpoint: `https://${host}/fcm/send/device-${tail}`, keys: receiver.keys });
    return receiver;
  };
  const blocked = async (goal = '비밀 목표 문장') => {
    const run = await engine.createRun({ sessionId: session.id, decisionFlow: false, goal, criteria: [{ label: 'human', type: 'manual' }] });
    const current = store.get('runs', run.id);
    Object.assign(current, { status: 'blocked', reason: '비밀 사유 /private/path', startedAt: 1 });
    store.put('runs', current);
    return current;
  };
  return { dataDir, store, engine, session, push, sent, add, blocked, receivers };
}

test('judging does not push; the actual human decision pushes once',async t=>{
  const f=await fixture(t),receiver=await f.add();
  const run=await f.engine.createRun({sessionId:f.session.id,decisionFlow:true,goal:'fixture',criteria:[{label:'human',type:'manual'}]});
  Object.assign(run,{status:'awaiting_user',startedAt:1,decisionNotice:{id:'notice',status:'pending',deliveryId:'judging'}});f.store.put('runs',run);
  const delivery={id:'judging',runId:run.id,sessionId:f.session.id,version:run.version,kind:'decision'};
  for(const status of ['queued','claimed','running','succeeded']) {
    f.store.put('deliveries',{...delivery,status,evaluated:false});const result=await f.push.check();
    assert.equal(result.fresh,0,status);assert.equal(f.sent.length,0);
  }
  f.store.put('deliveries',{...delivery,status:'succeeded',evaluated:true});run.decisionNotice.status='ready';f.store.put('runs',run);
  assert.equal((await f.push.check()).fresh,1);assert.equal(f.sent.length,1);
  assert.equal(decrypt(f.sent[0].options.body,receiver).count,1);
  assert.equal((await f.push.check()).fresh,0);assert.equal(f.sent.length,1);
});

test('the VAPID key and the subscriptions live in 0600 files under auth/ (0700) and survive a restart', async t => {
  const f = await fixture(t);
  await f.add();
  const vapidFile = path.join(f.dataDir, 'auth', 'vapid.json'), subsFile = path.join(f.dataDir, 'auth', 'push-subscriptions.json');
  for (const file of [vapidFile, subsFile]) assert.equal((await stat(file)).mode & 0o777, 0o600, file);
  assert.equal((await stat(path.join(f.dataDir, 'auth'))).mode & 0o777, 0o700);
  const again = await new PushService({ dataDir: f.dataDir, store: f.store, engine: f.engine, subject: () => null }).init();
  assert.equal(again.count(), 1, 'the subscription came back from disk');
  assert.equal(again.publicKey(), f.push.publicKey(), 'the key pair is kept, not regenerated');
  assert.deepEqual((await readdir(path.join(f.dataDir, 'auth'))).filter(name => name.endsWith('.tmp')), [], 'atomic writes leave no temporary file');
});

test('subscribing twice with one address keeps one entry; the 21st device is refused; unsubscribing removes it', async t => {
  const f = await fixture(t);
  const receiver = await f.add('fcm.googleapis.com', 'same');
  await f.push.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/device-same', keys: receiver.keys });
  assert.equal(f.push.count(), 1);
  for (let i = 0; i < 19; i++) await f.add('fcm.googleapis.com', `n${i}`);
  await assert.rejects(f.add('fcm.googleapis.com', 'extra'), error => error.status === 409);
  assert.equal((await f.push.unsubscribe('https://fcm.googleapis.com/fcm/send/device-same')).count, 19);
  assert.equal((await f.push.unsubscribe('https://never-subscribed.example/x')).count, 19, 'unknown address changes nothing');
});

test('a new decision sends one push with the kind phrase and the count only; the same decision never sends twice', async t => {
  const f = await fixture(t), receiver = await f.add();
  await f.blocked('비밀 목표 문장');
  const first = await f.push.check();
  assert.deepEqual([first.sent, first.fresh], [1, 1]);
  assert.equal(f.sent.length, 1);
  const message = decrypt(Buffer.from(f.sent[0].options.body), receiver);
  assert.match(message.focus, /^[0-9a-f]{16}$/, 'an opaque token for opening the card, not the decision id');
  assert.equal(JSON.stringify(message).includes(f.store.all('runs')[0].id), false, 'the decision id (which holds the run id) is not in the payload');
  const { focus, ...shown } = message;
  assert.deepEqual(shown, { title: '원탁의 AI', body: `${KIND_PHRASE.blocked} (대기 1건)`, count: 1, tag: 'roundtable-decisions' });
  const everything = JSON.stringify([f.sent[0].url, f.sent[0].options.headers, message]);
  assert.doesNotMatch(everything, /비밀|private|Small|목표 문장/, 'no goal text, reason or path reaches the push service or the payload');
  assert.equal((await f.push.check()).fresh, 0);
  assert.equal(f.sent.length, 1, 'no repeat');
  assert.equal(f.sent[0].options.redirect, 'error', 'redirects are never followed');
  assert.ok(f.sent[0].options.signal instanceof AbortSignal, 'every send has a time limit');
  assert.match(f.sent[0].options.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  assert.equal(f.sent[0].options.headers['Content-Encoding'], 'aes128gcm');
});

test('once a decision is answered and a different one appears, the person is told again; kinds are listed without repeats', async t => {
  const f = await fixture(t), receiver = await f.add();
  const run = await f.blocked();
  await f.push.check();
  f.engine.change(run.id, 'stop');
  assert.equal((await f.push.check()).fresh, 0, 'a resolved decision only leaves the list');
  const next = await f.engine.createRun({ sessionId: f.session.id, decisionFlow: false, goal: 'Second', criteria: [{ label: 'human', type: 'manual' }] });
  const current = f.store.get('runs', next.id);
  Object.assign(current, { status: 'limit_reached', reason: 'x', startedAt: 1, iteration: 10 });
  f.store.put('runs', current);
  assert.equal((await f.push.check()).fresh, 1);
  assert.equal(decrypt(Buffer.from(f.sent.at(-1).options.body), receiver).body, `${KIND_PHRASE.limit} (대기 1건)`);
});

test('checking an unchanged list never rewrites the notified record', async t => {
  const f = await fixture(t);
  await f.blocked();
  await f.push.check();
  const puts = [], put = f.store.put.bind(f.store);
  f.store.put = (table, value) => (puts.push(`${table}:${value.id}`), put(table, value));
  await f.push.check();
  await f.push.check();
  assert.deepEqual(puts.filter(x => x.startsWith('meta:push-notified')), []);
});

test('an item that leaves the list and later comes back with the same id is announced again', async t => {
  const f = await fixture(t);
  await f.add();
  const item = { id: 'release:r1', kind: 'release', here: true, notify: true, info: false };
  assert.equal((await f.push.notify({ items: [item] })).fresh, 1);
  assert.equal((await f.push.notify({ items: [item] })).fresh, 0);
  assert.equal((await f.push.notify({ items: [] })).fresh, 0);
  assert.equal((await f.push.notify({ items: [item] })).fresh, 1, 'it was gone from the list in between');
  assert.equal(f.sent.length, 2);
});

test('read-only items, information items and quiet kinds never trigger a push', async t => {
  const f = await fixture(t);
  await f.add();
  const done = await f.engine.createRun({ sessionId: f.session.id, decisionFlow: false, goal: 'Done', criteria: [{ label: 'human', type: 'manual' }] });
  const run = f.store.get('runs', done.id);
  Object.assign(run, { status: 'completed', startedAt: 1 });
  f.store.put('runs', run);
  const observer = { status: () => ({ peers: [{ id: 'p', name: 'WSL', snapshot: { projects: [{ runs: [{ id: 'r', goal: 'x', status: 'blocked',
    version: 1 }] }] } }] }) };
  f.push.services = () => ({ observer });
  assert.equal((await f.push.check()).fresh, 0);
  assert.equal(f.sent.length, 0);
});

test('a push service that says the subscription is gone (404, 410) removes it; other failures only count, and 8 in a row remove it', async t => {
  let status = 410;
  const f = await fixture(t, { fetchImpl: async () => ({ status }) });
  await f.add('fcm.googleapis.com', 'a');
  await f.blocked();
  assert.deepEqual(await f.push.check().then(r => [r.sent, r.removed]), [0, 1]);
  assert.equal(f.push.count(), 0);
  status = 500;
  await f.add('fcm.googleapis.com', 'b');
  for (let i = 0; i < 7; i++) assert.equal((await f.push.deliver({ title: 't', body: 'b', count: 1 })).removed, 0, `failure ${i + 1} keeps the subscription`);
  assert.equal((await f.push.deliver({ title: 't', body: 'b', count: 1 })).removed, 1, 'the 8th failure in a row removes it');
  status = 0;
  await f.add('fcm.googleapis.com', 'c');
  for (let i = 0; i < 3; i++) await f.push.deliver({ title: 't', body: 'b', count: 1 });
  assert.equal(f.push.count(), 1, 'network errors never drop a subscription quickly');
  status = 201;
  await f.push.deliver({ title: 't', body: 'b', count: 1 });
  assert.equal(f.push.subscriptions[0].failures, 0, 'a success resets the failure count');
});

test('at most two sends run at the same time', async t => {
  let active = 0, peak = 0;
  const f = await fixture(t, { fetchImpl: async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
    return { status: 201 };
  } });
  for (let i = 0; i < 7; i++) await f.add('fcm.googleapis.com', `d${i}`);
  assert.equal((await f.push.deliver({ title: 't', body: 'b', count: 1 })).sent, 7);
  assert.equal(peak, 2);
});

test('without a public address (no contact for the push service) nothing is sent and nothing breaks', async t => {
  const f = await fixture(t, { subject: () => null });
  await f.add();
  await f.blocked();
  assert.deepEqual(await f.push.check().then(r => [r.sent, r.removed, r.failed]), [0, 0, 0]);
  assert.equal(f.sent.length, 0);
});

test('the test push says nothing about goals and is refused when no device receives', async t => {
  const f = await fixture(t), receiver = await f.add();
  await f.blocked();
  assert.equal((await f.push.test()).sent, 1);
  const message = decrypt(Buffer.from(f.sent[0].options.body), receiver);
  assert.deepEqual([message.tag, message.count], ['roundtable-test', 0]);
  assert.doesNotMatch(JSON.stringify(message), /비밀/);
});

// 구독 주소·키·비밀키가 어떤 바깥 표면에도 나오지 않는다: 상태 응답, 푸시 상태 응답, 결정 목록, 사건, 저널 내보내기, 진단 출력, 서버 로그.
test('subscription addresses, keys and the VAPID private key never appear in responses, events, journal files, diagnostics or logs', async t => {
  const f = await fixture(t), receiver = await f.add('fcm.googleapis.com', 'secretdevice');
  const diagnostics = [];
  const web = await startServer({ store: f.store, engine: f.engine, push: f.push, port: 0, defaultCwd: f.dataDir,
    onDiagnostic: value => diagnostics.push(value) });
  t.after(() => web.close());
  const call = async (endpoint, body) => (await fetch(`${web.origin}/api${endpoint}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${web.adminToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) })).text();
  await f.blocked();
  await f.push.check();
  await f.push.test();
  const surfaces = [await call('/state'), await call('/push/status'), await call('/decisions'), JSON.stringify(f.store.events(0, 1000)),
    JSON.stringify(diagnostics),
    await call('/push/subscribe', { endpoint: GOOD.replace('https', 'http'), keys: receiver.keys }), await call('/push/test', {})];
  const privateJwk = JSON.stringify(f.push.vapid.privateKey), secrets = ['secretdevice', receiver.keys.p256dh, receiver.keys.auth, f.push.vapid.privateKey.d,
    privateJwk];
  for (const surface of surfaces) for (const secret of secrets) assert.equal(surface.includes(secret), false,
    `${secret.slice(0, 12)} leaked in ${surface.slice(0, 60)}`);
  const journalFolder = path.join(f.dataDir, 'journal-history');
  for (const name of await readdir(journalFolder).catch(() => [])) {
    const body = await readFile(path.join(journalFolder, name), 'utf8');
    for (const secret of secrets) assert.equal(body.includes(secret), false, `journal file ${name}`);
  }
  const sql = JSON.stringify(f.store.db.prepare('SELECT * FROM meta').all());
  for (const secret of secrets) assert.equal(sql.includes(secret), false, 'the database never holds subscriptions or keys');
  assert.equal(JSON.parse(surfaces[1]).publicKey, null, 'even the public key is only given to the external address');
});

test('the routes: status for the local address, subscribe only from the external address, test needs a subscribed device', async t => {
  const f = await fixture(t), receiver = browser();
  const run = async (method, pathname, { publicReq = false, input = {}, push = f.push } = {}) => {
    let out = null;
    const ctx = { req: { method }, res: {}, url: new URL(`http://x${pathname}`), push, publicReq, actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR, json: (res, status, body) => { out = { status, body }; },
      body: async () => input };
    try {
      assert.equal(await pushRoutes(ctx), true);
    } catch (error) {
      return { status: error.status, error: error.message };
    }
    return out;
  };
  assert.deepEqual((await run('GET', '/api/push/status')).body, { available: true, canSubscribe: false, count: 0, publicKey: null, error: null,
    errorText: null });
  assert.equal((await run('GET', '/api/push/status', { push: null })).body.available, false);
  assert.equal((await run('POST', '/api/push/subscribe', { input: { endpoint: GOOD, keys: receiver.keys } })).status, 403,
    'the local address cannot subscribe');
  assert.equal(f.push.count(), 0);
  const ok = await run('POST', '/api/push/subscribe', { publicReq: true, input: { endpoint: GOOD, keys: receiver.keys } });
  assert.deepEqual([ok.status, ok.body], [200, { count: 1 }]);
  assert.equal((await run('POST', '/api/push/subscribe', { publicReq: true, input: { endpoint: 'https://evil.example/x', keys: receiver.keys } })).status, 400);
  assert.equal((await run('GET', '/api/push/status', { publicReq: true })).body.publicKey, f.push.publicKey());
  assert.equal((await run('POST', '/api/push/test')).body.sent, 1);
  assert.equal((await run('POST', '/api/push/unsubscribe', { input: { endpoint: GOOD } })).body.count, 0);
  assert.equal((await run('POST', '/api/push/test')).status, 409, 'no device: refused with a next action');
  assert.equal((await run('POST', '/api/push/subscribe', { push: null, publicReq: true })).status, 409);
  assert.equal(await pushRoutes({ url: new URL('http://x/api/other'), req: { method: 'GET' } }), false);
});

test('the manifest, the service worker and the icons are served as static files without widening the CSP', async t => {
  const f = await fixture(t);
  const web = await startServer({ store: f.store, engine: f.engine, push: f.push, port: 0, defaultCwd: f.dataDir, onDiagnostic: () => {} });
  t.after(() => web.close());
  const get = pathname => fetch(`${web.origin}${pathname}`);
  const manifest = await get('/manifest.webmanifest');
  assert.deepEqual([manifest.status, manifest.headers.get('content-type')], [200, 'application/manifest+json; charset=utf-8']);
  const parsed = await manifest.json();
  assert.deepEqual([parsed.display, parsed.start_url, parsed.icons.length], ['standalone', '/', 3]);
  for (const icon of parsed.icons) {const image=await get(icon.src);assert.equal(image.status,200,icon.src);assert.equal(image.headers.get('content-type'),'image/png');}
  assert.equal(parsed.scope,'/');
  const html=await (await get('/')).text();assert.match(html,/href="\/apple-touch-icon-v2\.png"/);
  for(const name of ['apple-touch-icon-v2.png','apple-touch-icon.png','icon-192.png','icon-512.png','icon-maskable-512.png']) {
    const image=await get(`/${name}`);assert.equal(image.status,200,name);assert.equal(image.headers.get('content-type'),'image/png');
  }
  const worker = await get('/sw.js');
  assert.deepEqual([worker.status, worker.headers.get('content-type')], [200, 'text/javascript; charset=utf-8']);
  assert.match(await worker.text(), /addEventListener\('push'/);
  const image = await get('/icon-192.png');
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual([...Buffer.from(await image.arrayBuffer()).subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal((await get('/sw.map')).status, 404, 'other file types stay unserved');
  assert.equal((await get('/../package.json')).status, 404);
  assert.equal(worker.headers.get('content-security-policy'),
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'the CSP is unchanged (worker-src and manifest-src fall back to \'self\')');
});

// PNG 파일의 IDAT를 풀어 원본 픽셀 줄을 얻는다(압축 바이트는 Node의 zlib 버전마다 달라질 수 있어 픽셀로 비교한다).
function pixelsOf(file) {
  const parts = [];
  let size = null;
  for (let at = 8; at < file.length;) {
    const length = file.readUInt32BE(at), type = file.toString('ascii', at + 4, at + 8);
    if (type === 'IHDR') size = [file.readUInt32BE(at + 8), file.readUInt32BE(at + 12)];
    if (type === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return { size, rows: zlib.inflateSync(Buffer.concat(parts)) };
}
test('the committed icon files hold exactly the pixels the generator makes, at the right sizes', async () => {
  for (const [name, size, scale] of ICONS) {
    const file = await readFile(new URL(`../public/${name}`, import.meta.url)), decoded = pixelsOf(file);
    assert.deepEqual(decoded.size, [size, size], name);
    assert.deepEqual(decoded.rows, raw(size, scale), `${name} pixels`);
    const at=(x,y)=>[...decoded.rows.subarray(y*(size*3+1)+1+x*3,y*(size*3+1)+4+x*3)];
    assert.deepEqual(at(0,0),[0x35,0x25,0x19],`${name} background`);
    assert.deepEqual(at(Math.floor(size/2),Math.floor(size/2)),[0xdf,0xae,0x68],`${name} mark`);
  }
  assert.deepEqual(raw(192), raw(192), 'deterministic');
  assert.deepEqual(pixelsOf(png(192)).rows, raw(192), 'the generated file decodes to its own pixels');
});

test('the notification card explains why it cannot be turned on, shows the iOS home-screen guide, and offers the buttons only when it can work', () => {
  const status = { available: true, canSubscribe: true, count: 0, publicKey: 'k' };
  const env = { supported: true, secure: true, ios: false, standalone: false, permission: 'default', subscribed: false };
  assert.match(pushState({ available: false }, env).line, /이 서버에서는 푸시 알림을 쓸 수 없습니다/);
  assert.match(pushState({ ...status, canSubscribe: false }, env).line, /외부 주소\(https\)에서 켭니다/);
  assert.equal(pushState(status, { ...env, ios: true }).line, IOS_GUIDE());
  assert.deepEqual(pushState(status, { ...env, ios: true }).actions, []);
  assert.deepEqual(pushState(status, { ...env, ios: true, standalone: true }).actions.map(a => a[0]), ['push-on']);
  assert.match(pushState(status, { ...env, supported: false }).line, /지원하지 않거나/);
  assert.match(pushState(status, { ...env, permission: 'denied' }).line, /브라우저 설정에서 알림을 허용/);
  assert.deepEqual(pushState({ ...status, count: 2 }, { ...env, subscribed: true }).actions.map(a => a[0]), ['push-test', 'push-off']);
  assert.match(renderPushCard(status, env), /id="push-on"/);
  assert.doesNotMatch(renderPushCard({ ...status, count: '<b>' }, { ...env, subscribed: true }), /<b>/, 'text is escaped');
});

// ---- WSL ③ 보안 리뷰 후속 -------------------------------------------------------------------------------------------------------
test('review M1: length and characters are judged on the normalized address, so percent-encoding cannot inflate what is stored', () => {
  const long = `https://fcm.googleapis.com/${'é'.repeat(300)}`;      // 입력은 짧지만 정규화하면 퍼센트 인코딩으로 늘어난다
  assert.ok(long.length < 2000);
  assert.ok(new URL(long).href.length > MAX_ENDPOINT);
  assert.throws(() => endpointUrl(long), error => error.status === 400);
  assert.equal(endpointUrl(`https://fcm.googleapis.com/fcm/send/${'a'.repeat(900)}`).href.length <= MAX_ENDPOINT, true);
  assert.throws(() => endpointUrl(`https://fcm.googleapis.com/${'a'.repeat(1100)}`), error => error.status === 400);
  for (const bad of ['https://api.push.apple.com/x', 'https://a.web.push.apple.com/x', 'https://push.apple.com/x']) assert.throws(() => endpointUrl(bad),
    error => error.status === 400, bad);
  assert.equal(endpointUrl('https://web.push.apple.com/Qx').hostname, 'web.push.apple.com');
});

test('review M1: a subscription file over 64 KiB is read, entries are re-checked, broken ones dropped with one diagnostic, the server starts', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-push-big-'))), files = dataPaths(dir), receiver = browser();
  await mkdir(files.authDir, { mode: 0o700 });
  const good = { id: 'g1', endpoint: GOOD, ...receiver.keys, createdAt: 1, failures: 0 };
  const junk = Array.from({ length: 5 }, (_, i) => ({ id: `j${i}`, endpoint: `https://fcm.googleapis.com/${'%C3%A9'.repeat(4000)}${i}`, ...receiver.keys }));
  await writeFile(files.pushSubscriptions, JSON.stringify({ version: 1, subscriptions: [...junk, good, { id: 'x', endpoint: 'http://evil.example/x',
    ...receiver.keys }, null] }), { mode: 0o600 });
  assert.ok((await stat(files.pushSubscriptions)).size > 64 * 1024, 'bigger than the old read limit');
  const diagnostics = [];
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  const push = await new PushService({ dataDir: dir, store, engine, onDiagnostic: value => diagnostics.push(value) }).init();
  assert.equal(push.ready(), true);
  assert.deepEqual(push.subscriptions.map(s => s.endpoint), [GOOD]);
  assert.deepEqual(diagnostics, [{ event: 'push.subscriptions_dropped', count: 7 }], 'one line, a count only');
  assert.ok((await stat(files.pushSubscriptions)).size < 4096, 'the cleaned file was written back');
  const again = await new PushService({ dataDir: dir, store, engine }).init();
  assert.equal(again.count(), 1);
});

test('review M1: a damaged key file or loose permissions turn push off with a reason (no throw) and the status route reports it', async t => {
  const build = async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-push-bad-'))), store = new Store(), engine = new Engine(store);
    t.after(async () => { await engine.shutdown(); store.close(); });
    return { dir, files: dataPaths(dir), store, engine };
  };
  const SECRET = 'LEAKME-PRIVATE-KEY-PART';
  const cases = {
    'damaged vapid.json': ['format', async ({ files }) => {
      await mkdir(files.authDir, { mode: 0o700 });
      await writeFile(files.vapid, `{"privateKey":{"d":"${SECRET}"`, { mode: 0o600 });      // 개인키 조각이 든 깨진 JSON
    }],
    'vapid.json readable by others': ['permission', async ({ files, dir }) => {
      const good = await new PushService({ dataDir: dir, store: new Store(), engine: null }).init();
      assert.equal(good.ready(), true);
      await chmod(files.vapid, 0o644);
    }],
    'vapid.json with no permission at all (0000)': ['permission', async ({ files, dir }) => {
      await new PushService({ dataDir: dir, store: new Store(), engine: null }).init();
      await chmod(files.vapid, 0o000);
    }],
    'vapid.json is a folder': ['key-unreadable', async ({ files }) => { await mkdir(files.vapid, { recursive: true, mode: 0o700 }); }],
    'auth folder open to others': ['permission', async ({ files }) => { await mkdir(files.authDir, { mode: 0o755 }); await chmod(files.authDir, 0o755); }],
    'wrong shape of the subscription file': ['subscriptions', async ({ files }) => {
      await mkdir(files.authDir, { mode: 0o700 });
      await writeFile(files.pushSubscriptions, `{"version":2,"x":"${SECRET}"}`, { mode: 0o600 });
    }],
    'subscription file readable by others': ['permission', async ({ files }) => {
      await mkdir(files.authDir, { mode: 0o700 });
      await writeFile(files.pushSubscriptions, '{"version":1,"subscriptions":[]}', { mode: 0o644 });
      await chmod(files.pushSubscriptions, 0o644);
    }]
  };
  for (const [name, [code, prepare]] of Object.entries(cases)) {
    const f = await build(), diagnostics = [];
    await prepare(f);
    const push = await new PushService({ dataDir: f.dir, store: f.store, engine: f.engine, onDiagnostic: value => diagnostics.push(value) }).init();
    assert.deepEqual([push.ready(), push.count(), push.publicKey()], [false, 0, null], name);
    assert.equal(push.error, code, name);
    assert.deepEqual(diagnostics.map(d => [d.event, d.code]), [['push.disabled', code]], name);
    assert.equal(await push.check(), null, 'nothing is checked or sent');
    push.start();
    assert.equal(push.timer ?? null, null, 'no timer is started');
    await assert.rejects(push.subscribe({ endpoint: GOOD, keys: browser().keys }), error => error.status === 409 && /푸시 알림을 쓸 수 없습니다/.test(error.message),
      name);
    assert.equal((await push.deliver({ title: 't', body: 'b', count: 1 })).sent, 0);
    const web = await startServer({ store: f.store, engine: f.engine, push, port: 0, defaultCwd: f.dir, onDiagnostic: () => {} });
    const status = await (await fetch(`${web.origin}/api/push/status`, { headers: { Authorization: `Bearer ${web.adminToken}` } })).json();
    await web.close();
    assert.deepEqual([status.available, status.canSubscribe, status.publicKey, status.error, status.errorText], [false, false, null, code, PUSH_ERRORS[code]],
      name);
    assert.deepEqual(Object.keys(status).sort(), ['available', 'canSubscribe', 'count', 'error', 'errorText', 'publicKey'], 'nothing else in the response');
    const everything = JSON.stringify([status, diagnostics]);
    assert.equal(everything.includes(f.dir), false, `${name}: no absolute path in the response or the diagnostics`);
    assert.equal(/\/(?:Users|home|private|var|tmp)\//.test(JSON.stringify(status)), false, 'no path at all in the response');
    assert.equal(everything.includes(SECRET), false, `${name}: no key fragment in the response or the diagnostics`);
    assert.match(pushState(status, { supported: true, secure: true }).line, /푸시 알림을 쓸 수 없습니다: .+서버를 다시 시작하세요/, 'the card shows the cause');
    await chmod(f.files.vapid, 0o600).catch(() => {});
  }
});

test('review S1: a browser subscription made with another server key is recognised by a pure comparison', () => {
  const server = generateVapid().publicKey, other = generateVapid().publicKey;
  assert.equal(sameKey(unb64(server), server), true);
  const bytes = unb64(server);
  assert.equal(sameKey(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + 65), server), true, 'an ArrayBuffer as the browser returns it');
  assert.equal(sameKey(unb64(other), server), false);
  assert.equal(sameKey(null, server), false);
  assert.equal(sameKey(unb64(server), null), false);
});

test('review S2: the test push has a 30 second cool-down, and all sends share two slots whatever the number of requests', async t => {
  let active = 0, peak = 0, clock = 1e12;
  const f = await fixture(t, { fetchImpl: async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    return { status: 201 };
  } });
  f.push.now = () => clock;
  for (let i = 0; i < 4; i++) await f.add('fcm.googleapis.com', `s${i}`);
  assert.equal((await f.push.test()).sent, 4);
  await assert.rejects(f.push.test(), error => error.status === 429 && /초 뒤에 다시 보낼 수 있습니다/.test(error.message));
  clock += 29000;
  await assert.rejects(f.push.test(), error => error.status === 429);
  clock += 1500;
  assert.equal((await f.push.test()).sent, 4, 'after 30 seconds it works again');
  peak = 0;
  await Promise.all([f.push.deliver({ title: 't', body: 'a', count: 1 }), f.push.deliver({ title: 't', body: 'b', count: 1 }), f.push.deliver({ title: 't',
    body: 'c', count: 1 })]);
  assert.equal(peak, 2, 'three overlapping deliveries still use two sends at a time');
});

test('review S3: overlapping saves are written one after another, so an unsubscribed device never comes back', async t => {
  const f = await fixture(t), file = path.join(f.dataDir, 'auth', 'push-subscriptions.json'), real = f.push.write;
  const keep = await f.add('fcm.googleapis.com', 'keep'), drop = await f.add('fcm.googleapis.com', 'drop');
  assert.ok(keep && drop);
  let calls = 0;
  f.push.write = async (target, value, options) => {
    if (calls++ === 0) await new Promise(resolve => setTimeout(resolve, 40));      // 첫 저장이 늦게 끝나도 나중 저장을 덮어쓰지 못해야 한다
    return real(target, value, options);
  };
  const first = f.push.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/device-new', keys: browser().keys });
  await new Promise(resolve => setTimeout(resolve, 5));      // 첫 저장이 시작된 뒤에 해제가 들어온다
  const second = f.push.unsubscribe('https://fcm.googleapis.com/fcm/send/device-drop');
  await Promise.all([first, second]);
  const saved = JSON.parse(await readFile(file, 'utf8')).subscriptions.map(s => s.endpoint).sort();
  assert.deepEqual(saved, ['https://fcm.googleapis.com/fcm/send/device-keep', 'https://fcm.googleapis.com/fcm/send/device-new']);
  assert.deepEqual(f.push.subscriptions.map(s => s.endpoint).sort(), saved, 'memory and disk agree');
});

test('review minor: unsubscribe normalizes, a long pending list is not re-announced, the record follows the send attempt', async t => {
  const f = await fixture(t);
  await f.add('fcm.googleapis.com', 'norm');
  assert.equal((await f.push.unsubscribe('HTTPS://FCM.GOOGLEAPIS.COM:443/fcm/send/device-norm')).count, 0, 'host case and default port are normalized');
  await f.add();
  const items = Array.from({ length: 600 }, (_, i) => ({ id: `confirm:r${i}`, kind: 'confirm', here: true, notify: true, info: false }));
  const before = () => f.store.get('meta', 'push-notified')?.ids?.length ?? 0;
  let seen = null;
  f.sent.length = 0;
  const original = f.push.fetchImpl;
  f.push.fetchImpl = async (url, options) => { seen = before(); return original(url, options); };
  assert.equal((await f.push.notify({ items })).fresh, 600);
  assert.equal(seen, 0, 'the record is still empty while the push is being sent');
  assert.equal(before(), 600, 'all pending ids are kept, not only the last 500');
  assert.equal((await f.push.notify({ items })).fresh, 0, 'nothing is announced a second time');
  assert.equal(f.sent.length, 1);
});

test('review minor: the plaintext limit, the closed response body and the contact address rules', async () => {
  const receiver = browser();
  assert.doesNotThrow(() => encryptPayload({ plaintext: 'a'.repeat(4079), ...receiver.keys }));
  assert.throws(() => encryptPayload({ plaintext: 'a'.repeat(4080), ...receiver.keys }), error => error.status === 400);
  assert.throws(() => encryptPayload({ plaintext: '한'.repeat(1360), ...receiver.keys }), error => error.status === 400, 'bytes, not characters');
  let cancelled = 0;
  const vapid = generateVapid();
  const out = await sendPush({ subscription: { endpoint: GOOD, ...receiver.keys }, payload: { a: 1 }, vapid, subject: 'https://table.example.com',
    fetchImpl: async () => ({ status: 201, body: { cancel: async () => { cancelled++; } } }) });
  assert.deepEqual([out.status, cancelled], [201, 1]);
  for (const ok of ['mailto:ops@example.com', 'https://table.example.com', 'https://table.example.com/path?x=1']) assert.ok(vapidSubject(ok), ok);
  assert.equal(vapidSubject('https://table.example.com/path?x=1'), 'https://table.example.com', 'only the origin is sent');
  for (const bad of ['http://table.example.com', 'ftp://x', 'mailto:nobody', 'ops@example.com', '', null, undefined,
    `https://${'a'.repeat(300)}.example.com`]) assert.equal(vapidSubject(bad), null, String(bad));
});

test('review minor: secrets are absent from every file of a real data folder (file database, real journal folder, error paths)', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-push-leak-'))), files = dataPaths(dir);
  const diagnostics = [], store = openJournaledStore(files.database), adapters = new CliAdapters();
  adapters.deliver = async session => ({ status: 'succeeded', nativeId: session.nativeId, result: 'done' });
  const engine = new Engine(store, { adapters });
  const session = await engine.createSession({ provider: 'codex', cwd: dir, mode: 'workspace-write' });
  let status = 201;
  const push = await new PushService({ dataDir: dir, store, engine, subject: () => 'https://table.example.com', fetchImpl: async () => ({ status }),
    onDiagnostic: value => diagnostics.push(value) }).init();
  const receiver = browser(), endpoint = 'https://fcm.googleapis.com/fcm/send/leakcheck-device-9f8e7d6c';
  await push.subscribe({ endpoint, keys: receiver.keys });
  const run = await engine.createRun({ sessionId: session.id, decisionFlow: false, goal: 'Leak check', criteria: [{ label: 'human', type: 'manual' }] });
  Object.assign(run, { status: 'blocked', reason: 'x', startedAt: 1 });
  store.put('runs', run);
  await push.check();
  status = 500;
  await push.test();      // 실패 경로(연속 실패 기록)도 지난다
  await push.unsubscribe('https://fcm.googleapis.com/fcm/send/unknown');
  await engine.journal.flush();
  const secrets = [endpoint, 'leakcheck-device', receiver.keys.p256dh, receiver.keys.auth, push.vapid.privateKey.d, push.vapid.privateKey.x];
  push.close();
  await engine.shutdown();
  store.close();
  const walk = async folder => (await Promise.all((await readdir(folder, { withFileTypes: true })).map(entry => entry.isDirectory()
    ? walk(path.join(folder, entry.name)) : [path.join(folder, entry.name)]))).flat();
  const all = await walk(dir), own = new Set([files.vapid, files.pushSubscriptions]);
  assert.ok(all.some(file => file.includes('journal-history')) || all.some(file => file === files.database), 'real files exist to scan');
  for (const file of all.filter(name => !own.has(name))) {
    const bytes = await readFile(file);
    for (const secret of secrets) if (secret) assert.equal(bytes.includes(Buffer.from(secret)), false,
      `${path.relative(dir, file)} contains ${String(secret).slice(0, 14)}`);
  }
  for (const secret of secrets) assert.equal(JSON.stringify(diagnostics).includes(secret), false, 'diagnostics');
  assert.ok((await readFile(files.pushSubscriptions, 'utf8')).includes('leakcheck-device'), 'the subscription itself is in its own 0600 file');
});

test('review S1\': the local diagnostic keeps only a data-folder-relative path or a JSON position, never raw file text', async t => {
  const f = await fixture(t);
  const detail = error => f.push.safeDetail(error);
  assert.equal(detail(new Error(`EACCES: permission denied, open '${f.dataDir}/auth/vapid.json'`)),
    "EACCES: permission denied, open '<데이터 폴더>/auth/vapid.json'");
  assert.equal(detail(new Error("ENOENT: no such file '/etc/other/place.json' and '/Users/someone/x'")), "ENOENT: no such file '<경로>' and '<경로>'");
  assert.equal(detail(new SyntaxError(`Unexpected token 'x', "{"d":"SECRETPART" is not valid JSON`)), 'JSON 형식 오류');
  assert.equal(detail(new SyntaxError('Expected \',\' or \'}\' after property value in JSON at position 31 (line 2 column 9)')), 'JSON 형식 오류(줄 2, 칸 9)');
  assert.ok(detail(new Error('x'.repeat(1000))).length <= 200);
});

test('review minor: a waiting send inherits the slot, so the active count never dips while somebody waits', async t => {
  const f = await fixture(t);
  const seen = [];
  let value = 0;
  Object.defineProperty(f.push, 'active', { get: () => value, set: v => { seen.push(v); value = v; }, configurable: true });
  const gates = [0, 1, 2, 3].map(() => Promise.withResolvers());
  const started = [];
  const jobs = gates.map((gate, index) => f.push.slot(async () => { started.push(index); await gate.promise; }));
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(started, [0, 1], 'two run, two wait');
  seen.length = 0;
  gates[0].resolve();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(started, [0, 1, 2], 'the first waiter took over the freed slot');
  assert.equal(seen.includes(1), false, 'active never dropped to 1 while two were waiting to run');
  gates[1].resolve();
  gates[2].resolve();
  gates[3].resolve();
  await Promise.all(jobs);
  assert.equal(value, 0, 'everything is released at the end');
});

test('review: the push link token is a keyed hash of the decision id that only the server can resolve against the current list', async t => {
  const f = await fixture(t), items = [{ id: 'confirm:r1:v1:i0:c' }, { id: 'limit:r2:v1:i3:x0' }];
  const token = f.push.focusToken(items[0].id);
  assert.match(token, /^[0-9a-f]{16}$/);
  assert.equal(token, f.push.focusToken(items[0].id), 'stable');
  assert.notEqual(token, f.push.focusToken(items[1].id));
  assert.equal(token.includes('r1'), false);
  assert.equal(f.push.resolveFocus(token, items), items[0].id);
  assert.equal(f.push.resolveFocus(token, [items[1]]), null, 'an already answered decision resolves to nothing');
  for (const bad of ['', 'zz', token.toUpperCase(), `${token}0`, null, undefined, 12345]) assert.equal(f.push.resolveFocus(bad, items), null, String(bad));
  const other = await fixture(t);
  assert.notEqual(other.push.focusToken(items[0].id), token, 'another server secret gives another token');
});

test('review: an old vapid.json without the link secret keeps its keys and gains the secret; the route resolves ?focus= through the push service', async t => {
  const f = await fixture(t), file = path.join(f.dataDir, 'auth', 'vapid.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.match(stored.focusSecret, /^[0-9a-f]{64}$/);
  const { focusSecret, ...old } = stored;
  await writeFile(file, JSON.stringify(old), { mode: 0o600 });
  const again = await new PushService({ dataDir: f.dataDir, store: f.store, engine: f.engine }).init();
  assert.equal(again.ready(), true);
  assert.equal(again.publicKey(), stored.publicKey, 'the key pair is kept');
  assert.match(JSON.parse(await readFile(file, 'utf8')).focusSecret, /^[0-9a-f]{64}$/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await f.blocked();
  const web = await startServer({ store: f.store, engine: f.engine, push: f.push, port: 0, defaultCwd: f.dataDir, onDiagnostic: () => {} });
  t.after(() => web.close());
  const get = async query => (await fetch(`${web.origin}/api/decisions${query}`, { headers: { Authorization: `Bearer ${web.adminToken}` } })).json();
  const list = await get('');
  assert.equal('focus' in list, false, 'no focus field unless asked');
  const item = list.items.find(x => x.kind === 'blocked');
  assert.equal((await get(`?focus=${f.push.focusToken(item.id)}`)).focus, item.id);
  assert.equal((await get('?focus=0123456789abcdef')).focus, null);
  assert.equal((await get('?focus=<script>')).focus, null);
  assert.equal(JSON.stringify(await get('')).includes(f.push.vapid.focusSecret), false, 'the secret never leaves');
});

test('a start question of a plan is announced once even when another reservation of the plan becomes its representative', async t => {
  const f = await fixture(t);
  await f.add();
  const rows = (...ids) => ids.map(id => ({ id, taskId: 'goal-1', requestId: `plan-1:${id}`, resourceId: id, mode: 'honor', status: 'reserved',
    honor: { startQuery: { kind: 'start' } } }));
  const list = (...ids) => ({ items: decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, now: 1,
    lateStarts: lateStartWaits({ resources: ids.map(id => ({ id, name: id })), reservations: rows(...ids) }) }).items });
  assert.equal((await f.push.notify(list('r1', 'r2'))).fresh, 1, 'one announcement for the plan');
  assert.equal((await f.push.notify(list('r2'))).fresh, 0, 'r1 left, r2 represents the plan: same item, no second push');
  assert.equal((await f.push.notify(list('r2', 'r1'))).fresh, 0, 'and the order does not matter');
});



test('quiet toggled while a push waits for a slot suppresses that project, keeps global items, and OFF restores it',async t=>{
 const f=await fixture(t);const receiver=await f.add();const quiet={id:'q',kind:'approval',here:true,notify:true},global={id:'g',kind:'certificate',here:true,notify:true};let on=false;
 f.engine.decisions=()=>({items:on?[global]:[quiet,global]});f.push.active=2;
 const sending=f.push.check();await new Promise(resolve=>setImmediate(resolve));assert.equal(f.push.waiting.length,1);
 on=true;f.push.waiting.shift()();const result=await sending;assert.equal(result.sent,1);assert.equal(result.fresh,1);
 const payload=decrypt(Buffer.from(f.sent[0].options.body),receiver);assert.match(payload.body,/인증서/);assert.doesNotMatch(payload.body,/허가/);
 assert.deepEqual(f.store.get('meta','push-notified').ids,['g']);
 on=false;f.push.active=0;assert.equal((await f.push.check()).fresh,1);assert.deepEqual(new Set(f.store.get('meta','push-notified').ids),new Set(['q','g']));
});
test('quiet toggled while every push waits cancels without recording a send',async t=>{
 const f=await fixture(t);await f.add();const quiet={id:'q',kind:'approval',here:true,notify:true};let on=false;
 f.engine.decisions=()=>({items:on?[]:[quiet]});f.push.active=2;const sending=f.push.check();await new Promise(resolve=>setImmediate(resolve));
 on=true;f.push.waiting.shift()();const result=await sending;assert.equal(result.sent,0);assert.equal(result.fresh,0);assert.equal(f.sent.length,0);assert.deepEqual(f.store.get('meta','push-notified')?.ids || [],[]);
});

test('C6: an item held for the night (in an open chat bundle) is not announced until the hold ends, then it is announced once', async t => {
  const f = await fixture(t);
  await f.add();
  const item = { id: 'decision:held', kind: 'release', here: true, notify: true, info: false };
  let held = true;
  f.push.engine.chatBundleHeld = id => held && id === item.id;
  assert.equal((await f.push.notify({ items: [item] })).fresh, 0, 'held at night');
  held = false;
  assert.equal((await f.push.notify({ items: [item] })).fresh, 1, 'announced after the hold');
  assert.equal((await f.push.notify({ items: [item] })).fresh, 0);
});
