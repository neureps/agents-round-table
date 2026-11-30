import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { lanAddress, pinnedRequest, probeFingerprint, privateTlsServer } from '../src/core/tls.js';
import { hash, Fault } from '../src/core/util.js';

async function material(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-tls-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const certPath = path.join(dir, 'cert.pem'), keyPath = path.join(dir, 'key.pem');
  assert.equal(spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=tls-test', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'pipe' }).status, 0);
  const cert = await readFile(certPath), key = await readFile(keyPath);
  return { cert, key, fingerprint: hash(new X509Certificate(cert).raw) };
}
async function serve(t, options = {}) {
  const m = await material(t), seen = [];
  const server = await privateTlsServer({ cert: m.cert, key: m.key, host: '127.0.0.1', port: 0, ...options, handler: ctx => { seen.push({ method: ctx.req.method, url: ctx.req.url, auth: ctx.req.headers.authorization || null }); return options.handler ? options.handler(ctx) : { ok: true, echo: ctx.req.url }; } });
  t.after(() => server.close());
  return { ...m, server, seen, url: `https://127.0.0.1:${server.port}` };
}
// 브라우저 요청이나 잘못된 본문을 흉내 내는 원시 요청(지문 고정 없이)
const raw = (s, { method = 'POST', path: target = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = https.request({ host: '127.0.0.1', port: s.server.port, path: target, method, headers, rejectUnauthorized: false }, res => { const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => { const text = Buffer.concat(parts).toString(); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, json, text }); }); });
  req.on('error', reject); req.end(body);
});

test('private addresses: LAN, Tailscale and loopback IPv4 only', () => {
  for (const host of ['10.0.0.1', '127.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.2', '100.64.0.1', '100.127.255.254', '169.254.1.1', 'localhost']) assert.equal(lanAddress(host), true, host);
  for (const host of ['8.8.8.8', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.0.1', '100.64..1', '1.2.3.256', 'example.com', '::1', '']) assert.equal(lanAddress(host), false, host);
});

test('the pinned client sends nothing — not even the credential — until the certificate matches, and a matching one gets the JSON back', async t => {
  const s = await serve(t), token = 'T'.repeat(40);
  await assert.rejects(pinnedRequest({ url: s.url, fingerprint: 'a'.repeat(64), token }, { path: '/x' }), error => error instanceof Fault && error.status === 409 && /지문/.test(error.message) && /TLS/.test(error.message) && !error.remote);
  assert.equal(s.seen.length, 0, 'the server never saw a request with the wrong pin');
  const ok = await pinnedRequest({ url: s.url, fingerprint: s.fingerprint.toUpperCase(), token }, { path: '/v1/x', body: { a: 1 } });
  assert.deepEqual(ok, { ok: true, echo: '/v1/x' });assert.deepEqual(s.seen, [{ method: 'POST', url: '/v1/x', auth: `Bearer ${token}` }]);
  const get = await pinnedRequest({ url: s.url, fingerprint: s.fingerprint }, { method: 'GET', path: '/plain' });assert.equal(get.echo, '/plain');assert.equal(s.seen.at(-1).auth, null, 'no Authorization header without a token');
});

test('the pinned client validates the target and the request before connecting', async t => {
  const s = await serve(t), good = { url: s.url, fingerprint: s.fingerprint };
  const bad = [
    [{ ...good, url: s.url.replace('https', 'http') }, /https/],
    [{ ...good, url: 'https://8.8.8.8' }, /사설/],
    [{ ...good, url: 'https://example.com' }, /사설/],
    [{ ...good, url: `${s.url}/path` }, /경로/],
    [{ ...good, url: `${s.url}/?a=1` }, /경로/],
    [{ ...good, url: s.url.replace('https://', 'https://user:pw@') }, /인증 정보/],
    [{ ...good, url: 'not a url' }, /형식/],
    [{ ...good, fingerprint: 'abc' }, /64자리/],
    [{ ...good, token: 'short' }, /자격/]
  ];
  for (const [target, message] of bad) await assert.rejects(pinnedRequest(target, { path: '/x' }), message, JSON.stringify(target).slice(0, 60));
  for (const p of ['x', '//evil/x', '']) await assert.rejects(pinnedRequest(good, { path: p }), /경로/, p);
  await assert.rejects(pinnedRequest(good, { path: '/x', body: { big: 'x'.repeat(100) }, maxBodyBytes: 50 }), error => error.status === 413);
  assert.equal(s.seen.length, 0, 'none of these reached the server');
});

test('rejections from the peer carry remote:true and its status; unreachable and oversized replies are clear errors', async t => {
  const s = await serve(t, { handler: ({ req }) => { if (req.url === '/deny') throw new Fault('권한이 없습니다.', 403); if (req.url === '/boom') throw new Error('internal secret detail'); if (req.url === '/big') return { blob: 'x'.repeat(5000) }; return { ok: true }; } });
  const target = { url: s.url, fingerprint: s.fingerprint };
  await assert.rejects(pinnedRequest(target, { path: '/deny' }), error => error.remote === true && error.status === 403 && error.message === '권한이 없습니다.');
  await assert.rejects(pinnedRequest(target, { path: '/boom' }), error => error.remote === true && error.status === 400 && !/secret/.test(error.message), 'internal error text never leaves the server');
  await assert.rejects(pinnedRequest(target, { path: '/big', maxResponseBytes: 1000 }), error => error.status === 502 && !error.remote);
  const closed = await serve(t);await closed.server.close();
  await assert.rejects(pinnedRequest({ url: closed.url, fingerprint: closed.fingerprint }, { path: '/x' }), error => error.status === 502 && /연결하지 못했습니다/.test(error.message));
});

test('the private server refuses browsers, wrong content types, oversized bodies and bad JSON, answers with Cache-Control: no-store and never leaks internals', async t => {
  const s = await serve(t, { maxBodyBytes: 100, fallbackStatus: 500, fallbackMessage: '요청 처리 실패', handler: async ({ req, readJson }) => { if (req.url === '/echo') return await readJson(); if (req.url === '/boom') throw new Error('stack detail'); if (req.url === '/manual') { req.socket.destroy(); return undefined; } return { ok: true }; } });
  const json = { 'Content-Type': 'application/json' };
  const ok = await raw(s, { path: '/echo', headers: json, body: '{"a":1}' });assert.equal(ok.status, 200);assert.deepEqual(ok.json, { a: 1 });assert.equal(ok.headers['cache-control'], 'no-store');assert.equal(ok.headers['content-type'], 'application/json');
  assert.equal((await raw(s, { path: '/echo', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: '{}' })).status, 200, 'a charset suffix is fine');
  assert.equal((await raw(s, { path: '/echo', headers: { ...json, Origin: 'https://evil.example' }, body: '{}' })).status, 403, 'browser Origin');
  assert.equal((await raw(s, { path: '/echo', headers: { ...json, Cookie: 'a=b' }, body: '{}' })).status, 403, 'browser Cookie');
  assert.equal((await raw(s, { path: '/echo', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await raw(s, { path: '/echo', headers: json, body: JSON.stringify({ pad: 'x'.repeat(200) }) })).status, 413);
  for (const bad of ['{nope', '[1,2]', '"text"', 'null']) assert.equal((await raw(s, { path: '/echo', headers: json, body: bad })).status, 400, bad);
  const boom = await raw(s, { path: '/boom' });assert.equal(boom.status, 500);assert.deepEqual(boom.json, { error: '요청 처리 실패' });assert.doesNotMatch(boom.text, /stack/);
  assert.equal((await raw(s, { path: '/fine', method: 'GET' })).status, 200, 'handlers decide the methods and paths');
});

test('closing the private server destroys open keep-alive sockets and stops listening', async t => {
  const s = await serve(t), agent = new https.Agent({ keepAlive: true, rejectUnauthorized: false });t.after(() => agent.destroy());
  await new Promise((resolve, reject) => https.get({ host: '127.0.0.1', port: s.server.port, path: '/', agent }, res => { res.resume(); res.on('end', resolve); }).on('error', reject));
  assert.ok(s.server.sockets.size >= 1, 'a keep-alive connection is open');
  await s.server.close();assert.equal(s.server.sockets.size, 0);
  await assert.rejects(new Promise((resolve, reject) => https.get({ host: '127.0.0.1', port: s.server.port, path: '/', rejectUnauthorized: false }, resolve).on('error', reject)), error => error.code === 'ECONNREFUSED');
});

test('probeFingerprint reads the fingerprint without sending a request and refuses public addresses', async t => {
  const s = await serve(t);
  const found = await probeFingerprint(s.url);assert.equal(found.fingerprint, s.fingerprint);assert.ok(found.validTo);assert.equal(s.seen.length, 0, 'no HTTP request was sent');
  await assert.rejects(probeFingerprint('https://8.8.8.8:443'), /사설/);await assert.rejects(probeFingerprint('http://127.0.0.1:1'), /https/);await assert.rejects(probeFingerprint('nope'), /형식/);
});

test('the remote-address rule runs before any handler: a refused address gets 403 and the handler never runs', async t => {
  // 이 기기에서는 사설이 아닌 원격 주소를 만들 수 없어서 판정 함수를 바꿔 같은 규칙 경로를 시험한다(기본값은 lanAddress).
  const s = await serve(t, { allowRemote: remote => remote !== '127.0.0.1', handler: () => ({ ok: true }) });
  const refused = await raw(s, { path: '/x', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(refused.status, 403);assert.equal(s.seen.length, 0, 'the handler did not run');
  const usual = await serve(t);assert.equal((await raw(usual, { path: '/x', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 200, 'loopback passes the default rule');
});
