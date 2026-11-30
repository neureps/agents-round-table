import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { KIND_PHRASE, decisionItems } from '../src/goals/decisions.js';
import { candidateAddresses } from '../src/core/addresses.js';
import { generateSelfSigned } from '../src/core/certs.js';
import { dataPaths } from '../src/core/paths.js';
import { probeFingerprint } from '../src/core/tls.js';
import { ensureHostCertificate, reconcileHostFiles } from '../src/devices/host-certificate.js';
import { JoinHost } from '../src/devices/join.js';
import { ResourceAuthority } from '../src/hardware/resource-authority.js';
import { ResourceHost } from '../src/hardware/resource-host.js';
import { PeerObserver } from '../src/devices/observation.js';
import { tailscaleStatus } from '../src/devices/tailscale.js';
import { renderHost } from '../public/views/render-devices.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

const iface = (address, extra = {}) => ({ address, family: 'IPv4', internal: false, ...extra });

test('address candidates: private IPv4 only, Tailscale before LAN, loopback/link-local/public/IPv6 never, duplicates once', () => {
  const found = candidateAddresses({
    lo0: [iface('127.0.0.1', { internal: true })], en0: [iface('192.168.0.7'), { address: 'fe80::1', family: 'IPv6', internal: false }, iface('169.254.3.4'),
      iface('8.8.8.8')],
    utun4: [iface('100.101.102.103')], eth1: [iface('10.0.0.5'), iface('192.168.0.7')], docker: [iface('172.17.0.1'), iface('172.32.0.1')], bad: null,
      odd: [null, {}]
  }, { own: ['100.101.102.103'] });
  assert.deepEqual(found.map(c => [c.address, c.kind]), [['100.101.102.103', 'tailscale'], ['10.0.0.5', 'lan'], ['172.17.0.1', 'lan'], ['192.168.0.7', 'lan']]);
  assert.deepEqual(candidateAddresses({}), []);
  assert.equal(candidateAddresses({ x: [iface('100.63.0.1'), iface('100.128.0.1')] }).length, 0, 'only 100.64.0.0/10 counts as Tailscale-private');
  assert.ok(Array.isArray(candidateAddresses()), 'the real interfaces work too');
});

test('the generated certificate is a well-formed self-signed X.509 with the given addresses, a random positive serial and a P-256 key', () => {
  const made = generateSelfSigned({ commonName: 'Roundtable test', addresses: ['192.168.0.5', '100.64.0.10', 'host.example'], now: Date.UTC(2026, 9, 17) });
  const cert = new crypto.X509Certificate(made.certPem);
  assert.equal(cert.subject, 'CN=Roundtable test');
  assert.equal(cert.issuer, cert.subject, 'self-signed');
  assert.equal(cert.subjectAltName, 'IP Address:192.168.0.5, IP Address:100.64.0.10, DNS:host.example');
  assert.equal(cert.ca, false);
  assert.equal(cert.raw.includes(Buffer.from([0x55, 0x1d, 0x13])), true, 'the basicConstraints extension (CA:false) is really in the certificate');
  assert.equal(cert.raw.includes(Buffer.from([0x55, 0x1d, 0x0f])), true, 'and so is keyUsage');
  assert.deepEqual(cert.keyUsage, ['1.3.6.1.5.5.7.3.1']);
  assert.equal(cert.verify(cert.publicKey), true, 'the signature is valid');
  assert.equal(cert.publicKey.asymmetricKeyType, 'ec');
  assert.equal(cert.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.equal(cert.checkIP('192.168.0.5'), '192.168.0.5');
  assert.equal(cert.checkIP('192.168.0.6'), undefined);
  assert.equal(cert.checkHost('host.example'), 'host.example');
  assert.equal(cert.fingerprint256.replace(/:/g, '').toLowerCase(), made.fingerprint);
  assert.equal(Math.round((made.notAfter - Date.UTC(2026, 9, 17)) / 86400000), 825);
  assert.equal(Date.parse(cert.validFrom) < Date.UTC(2026, 9, 17), true, 'valid from slightly before now (clock skew)');
  assert.match(cert.serialNumber, /^[0-9A-F]{32}$/, 'a 16-byte serial');
  assert.equal(parseInt(cert.serialNumber.slice(0, 2), 16) < 0x80 && parseInt(cert.serialNumber.slice(0, 2), 16) > 0, true, 'positive and not zero-led');
  assert.equal(cert.checkPrivateKey(crypto.createPrivateKey(made.keyPem)), true);
  const other = generateSelfSigned({ addresses: ['192.168.0.5'] });
  assert.notEqual(new crypto.X509Certificate(other.certPem).serialNumber, cert.serialNumber, 'serials are random');
  assert.notEqual(other.fingerprint, made.fingerprint);
  assert.match(made.keyPem, /^-----BEGIN PRIVATE KEY-----\n/);
});

test('long validity and large lengths are encoded correctly (GeneralizedTime past 2049, multi-byte DER lengths)', () => {
  const far = generateSelfSigned({ addresses: ['10.0.0.1'], days: 3650, now: Date.UTC(2045, 0, 1) });
  assert.equal(new crypto.X509Certificate(far.certPem).validTo.includes('2054') || new crypto.X509Certificate(far.certPem).validTo.includes('2055'), true);
  const many = generateSelfSigned({ addresses: ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5', '10.0.0.6', '10.0.0.7',
    'a-fairly-long-host-name.example.org'] });
  assert.equal(new crypto.X509Certificate(many.certPem).subjectAltName.split(', ').length, 8);
});

test('the generator refuses empty, too many, malformed or out-of-range input', () => {
  for (const input of [{}, { addresses: [] }, { addresses: ['1.1.1.1', '1.1.1.2', '1.1.1.3', '1.1.1.4', '1.1.1.5', '1.1.1.6', '1.1.1.7', '1.1.1.8',
    '1.1.1.9'] },
    { addresses: ['not an address!'] }, { addresses: ['-bad.example'] }, { addresses: ['10.0.0.1'], days: 0 }, { addresses: ['10.0.0.1'], days: 4000 },
      { addresses: ['10.0.0.1'], days: 1.5 }]) {
    assert.throws(() => generateSelfSigned(input), error => error.status === 400, JSON.stringify(input));
  }
});

test('a real TLS handshake works with the generated certificate: verified by the certificate itself, and the pinned fingerprint matches', async t => {
  const made = generateSelfSigned({ addresses: ['127.0.0.1'] });
  const server = https.createServer({ cert: made.certPem, key: made.keyPem }, (req, res) => res.end('hello'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const body = await new Promise((resolve, reject) => https.get({ host: '127.0.0.1', port, ca: made.certPem }, res => { let text = ''; res.on('data',
    c => text += c); res.on('end', () => resolve(text)); }).on('error', reject));
  assert.equal(body, 'hello', 'the node client trusts it by IP SAN');
  assert.equal((await probeFingerprint(`https://127.0.0.1:${port}`)).fingerprint, made.fingerprint,
    'the app\'s own fingerprint probe sees the same fingerprint');
  const wrong = generateSelfSigned({ addresses: ['127.0.0.1'] });
  await assert.rejects(new Promise((resolve, reject) => https.get({ host: '127.0.0.1', port, ca: wrong.certPem }, resolve).on('error', reject)),
    'another certificate does not verify it');
});

async function fixture(t, { clock = { t: Date.now() }, defaultPorts = false } = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-host-setup-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(), nodeId = crypto.randomUUID();
  const authority = new ResourceAuthority({ store, nodeId, manifestPath: path.join(dir, 'resource-agent-connections.json'),
    inventory: async () => ({ resources: [], observations: {} }) });
  await authority.initialize();
  const resourceHost = new ResourceHost({ authority, dataDir: dir });
  store.put('meta', { id: 'node', nodeId, name: 'Mac host' });
  const observer = new PeerObserver(store, { dataDir: dir });
  const host = new JoinHost({ store, authority, resourceHost, observer, now: () => clock.t });
  // 기본 포트(4320·4318)로 실제로 듣지 않는다: 같은 기기의 다른 시험·실행 중인 앱과 부딪쳐 간헐 실패가 된다. 시험이 정한 포트가 없으면 빈 포트(0)를 쓴다.
  const realSetup = host.setupServer.bind(host);
  // defaultPorts: 기본값 자체를 기록하는 시험(가짜 서버라 실제로 듣지 않는다)
  if (!defaultPorts) host.setupServer = value => realSetup({ ...value, port: value?.port ?? 0, observationPort: value?.observationPort ?? 0 });
  t.after(async () => { await host.close(); await observer.close(); await resourceHost.close(); await authority.close(); store.close(); });
  return { dir, files: dataPaths(dir), store, host, resourceHost, observer, clock };
}
const loopback = { lo: [iface('127.0.0.1')] };      // 시험에서만 루프백을 후보로 쓴다(실제 루프백은 internal 표시로 거른다)

test('certificate preparation: files in certs/ with 0700 and 0600, reused for the same address, renewed for another address, near expiry or a mismatched key',
  async t => {
  const { dir, files } = await fixture(t);
  const first = await ensureHostCertificate({ dataDir: dir, address: '127.0.0.1' });
  assert.equal(first.regenerated, true);
  assert.equal((await stat(files.certsDir)).mode & 0o777, 0o700);
  assert.equal((await stat(files.hostKey)).mode & 0o777, 0o600);
  assert.equal((await stat(files.hostCert)).mode & 0o777, 0o600);
  const again = await ensureHostCertificate({ dataDir: dir, address: '127.0.0.1' });
  assert.deepEqual([again.regenerated, again.fingerprint], [false, first.fingerprint], 'same address: the same certificate');
  const moved = await ensureHostCertificate({ dataDir: dir, address: '100.64.0.9' });
  assert.deepEqual([moved.regenerated, moved.fingerprint !== first.fingerprint, moved.previousFingerprint], [true, true, first.fingerprint],
    'another address: a new certificate');
  const late = await ensureHostCertificate({ dataDir: dir, address: '100.64.0.9', now: Date.now() + 800 * 86400000 });
  assert.equal(late.regenerated, true, 'less than 30 days left: renewed');
  assert.equal((await ensureHostCertificate({ dataDir: dir, address: '100.64.0.9' })).regenerated, true, 'a certificate that is not valid yet is replaced');
  assert.equal((await ensureHostCertificate({ dataDir: dir, address: '100.64.0.9' })).regenerated, false, 'now a good certificate again');
  const other = generateSelfSigned({ addresses: ['100.64.0.9'] });
  await writeFile(files.hostKey, other.keyPem, { mode: 0o600 });      // 인증서와 맞지 않는 키
  assert.equal((await ensureHostCertificate({ dataDir: dir, address: '100.64.0.9' })).regenerated, true,
    'a key that does not belong to the certificate is replaced');
  assert.equal((await ensureHostCertificate({ dataDir: dir, address: '100.64.0.9' })).regenerated, false, 'the replaced pair is good');
  const before = await readFile(files.hostKey, 'utf8');
  await chmod(files.hostKey, 0o644);
  await assert.rejects(ensureHostCertificate({ dataDir: dir, address: '100.64.0.9' }), error => error.status === 409 && /소유자와 권한/.test(error.message),
    'a key readable by others is an error, never silently replaced (the fingerprint must not change behind the user\'s back)');
  assert.equal(await readFile(files.hostKey, 'utf8'), before, 'the file was left alone');
});

test('one click turns a device into a host: address chosen, certificate made, reservation server and observation listener on, safe to press again', async t => {
  const f = await fixture(t), put = { calls: [] };
  const original = f.host.setupServer.bind(f.host);
  f.host.setupServer = async input => { put.calls.push(input); return original({ ...input, port: 0, observationPort: 0 }); };
  const first = await f.host.setupHost({}, { interfaces: loopback });
  assert.equal(first.prepared, true);
  assert.deepEqual([first.address, first.regenerated, first.fingerprintChanged], ['127.0.0.1', true, false]);
  const cert = new crypto.X509Certificate(await readFile(f.files.hostCert));
  assert.equal(first.fingerprint, cert.fingerprint256.replace(/:/g, '').toLowerCase(), 'the screen shows the fingerprint of the certificate that was made');
  assert.equal(put.calls.length, 1);
  assert.deepEqual([put.calls[0].host, put.calls[0].certPath, put.calls[0].keyPath], ['127.0.0.1', f.files.hostCertNext, f.files.hostKeyNext],
    'the servers start on the temporary names first');
  assert.deepEqual([f.resourceHost.config.certPath, f.resourceHost.config.keyPath], [f.files.hostCert, f.files.hostKey],
    'and are moved to the final names afterwards');
  assert.equal(f.observer.listener !== null && f.observer.listener !== undefined, true, 'the observation listener is on with the same certificate');
  const again = await f.host.setupHost({}, { interfaces: loopback });
  assert.deepEqual([again.regenerated, put.calls.length, again.fingerprint], [false, 1, first.fingerprint], 'pressing again changes nothing');
  assert.equal(f.store.events().filter(e => e.kind === 'join.host.setup').length, 2);
});

test('one click refuses an address that is not one of this device\'s, and says what to do when there is no private address', async t => {
  const f = await fixture(t);
  await assert.rejects(f.host.setupHost({ address: '10.9.9.9' }, { interfaces: loopback }), error => error.status === 400 && /주소 목록에 없는/.test(error.message));
  await assert.rejects(f.host.setupHost({ address: 5 }, { interfaces: loopback }), error => error.status === 400);
  await assert.rejects(f.host.setupHost({}, { interfaces: { lo0: [iface('127.0.0.1', { internal: true })] } }), error => error.status === 409
    && /Tailscale이나 같은 LAN/.test(error.message));
  assert.equal(f.host.ready(), false, 'nothing was started');
  await assert.rejects(stat(f.files.hostKey), 'no key was written either');
});

test('choosing another address renews the certificate and says the fingerprint changed, so joined devices know to reconnect', async t => {
  const f = await fixture(t), started = [];
  f.host.setupServer = async input => { started.push(input.host); };      // 두 번째 주소는 이 기기에서 열 수 없으므로 서버 시작은 흉내만 낸다(인증서 판단은 진짜)
  const both = { a: [iface('10.1.1.1')], b: [iface('10.1.1.2')] };
  const first = await f.host.setupHost({ address: '10.1.1.1' }, { interfaces: both });
  const second = await f.host.setupHost({ address: '10.1.1.2' }, { interfaces: both });
  assert.deepEqual([second.address, second.regenerated, second.fingerprintChanged, second.fingerprint !== first.fingerprint], ['10.1.1.2', true, true, true]);
  assert.deepEqual(started, ['10.1.1.1', '10.1.1.2']);
  assert.equal(new crypto.X509Certificate(await readFile(f.files.hostCert)).checkIP('10.1.1.2'), '10.1.1.2', 'the new certificate names the new address');
  assert.deepEqual((await f.host.candidates({ interfaces: both })).candidates.map(c => c.address), ['10.1.1.1', '10.1.1.2']);
});

test('the host panel offers the one-click button first, lists several addresses as choices, and keeps the manual form under advanced settings', () => {
  const host = { prepared: false, open: false, requests: [], devices: [], hostNodeId: 'n', hostName: 'Mac' };
  const one = renderHost(host, undefined, Date.now(), [], { candidates: [{ address: '100.64.0.9', kind: 'tailscale', interface: 'utun4' }], current: null });
  assert.match(one, /data-join-action="host-setup"[^>]*>이 기기를 주관 기기로</);
  assert.match(one, /100\.64\.0\.9/);
  assert.equal(/type="radio"/.test(one), false, 'one address: no choice to make');
  assert.ok(one.indexOf('host-setup') < one.indexOf('join-server-form'), 'the one-click button comes before the advanced form');
  assert.match(one, /id="join-server-form"/, 'the manual form is still there');
  const many = renderHost(host, undefined, Date.now(), [], { candidates: [{ address: '100.64.0.9', kind: 'tailscale', interface: 'utun4' },
    { address: '192.168.0.7', kind: 'lan', interface: 'en0' }], current: null });
  assert.equal((many.match(/name="host-address"/g) || []).length, 2);
  assert.match(many, /value="100\.64\.0\.9" checked/, 'the default (Tailscale) is preselected');
  const none = renderHost(host, undefined, Date.now(), [], { candidates: [], current: null });
  assert.match(none, /Tailscale이나 같은 LAN/);
  assert.equal(none.includes('data-join-action="host-setup"'), false, 'no button without an address');
  const ready = renderHost({ ...host, prepared: true, fingerprint: 'ab'.repeat(32), resourceUrl: 'https://100.64.0.9:4320' }, undefined, Date.now(), [],
    { candidates: [], current: '100.64.0.9' });
  assert.equal(ready.includes('data-join-action="host-setup"'), false, 'once prepared the setup button is gone');
});

const norm = value => String(value || '').toLowerCase().replace(/[^a-f0-9]/g, '');
// 인증서를 이 주소에는 쓸 수 없는(다른 주소의) 인증서로 바꿔 둔다: 다음 원클릭은 이전 지문이 있는 채로 새로 만들어야 한다.
const tamper = (f, address = '10.9.9.9') => writeFile(f.files.hostCert, generateSelfSigned({ addresses: [address] }).certPem, { mode: 0o600 });
const quick = async (f, input = {}, options = {}) => {
  const original = f.host.setupServer.bind(f.host);
  f.host.setupServer = value => original({ ...value, port: 0, observationPort: 0 });
  try {
    return await f.host.setupHost(input, { interfaces: loopback, ...options });
  } finally {
    f.host.setupServer = original;
  }
};

test('review M: the observation listener follows the reservation server when the certificate is replaced, and is left alone when nothing changed', async t => {
  const f = await fixture(t);
  const first = await quick(f);
  const listener = () => ({ info: f.observer.listenerInfo, fingerprint: norm(f.observer.listenerInfo.fingerprint) });
  assert.equal(listener().fingerprint, first.fingerprint);
  const server = f.observer.listener;
  await quick(f);
  assert.equal(f.observer.listener, server, 'same address and certificate: the listener was not touched');
  await rm(f.files.hostCert);      // 인증서가 사라져 새로 만들어진다(같은 주소, 같은 경로, 다른 지문)
  const second = await quick(f);
  assert.notEqual(second.fingerprint, first.fingerprint);
  assert.equal(listener().fingerprint, second.fingerprint, 'the listener serves the new certificate');
  assert.equal(norm(f.resourceHost.fingerprint), second.fingerprint, 'and so does the reservation server');
  assert.equal(listener().info.host, f.resourceHost.config.host);
});

test('review M: setupServer reconfigures the listener when the address, the files or the fingerprint differ (checked with a recording observer)', async t => {
  const f = await fixture(t, { defaultPorts: true });
  const calls = [];
  const certPath = '/c.pem', keyPath = '/k.pem';
  f.resourceHost.configure = async () => ({});
  f.resourceHost.configureAuthority = async () => ({});
  Object.defineProperty(f.resourceHost, 'fingerprint', { value: 'ab'.repeat(32), configurable: true });
  const observer = { status: () => ({ listener: null, peers: [] }), node: { name: 'x' }, listener: {}, listenerInfo: { host: '10.0.0.1',
    fingerprint: 'AB:'.repeat(31) + 'AB' }, listenerConfig: { certPath, keyPath }, configureListener: async input => { calls.push(input); } };
  f.host.observer = observer;
  await f.host.setupServer({ host: '10.0.0.1', certPath, keyPath });
  assert.equal(calls.length, 0, 'everything equal: untouched');
  await f.host.setupServer({ host: '10.0.0.2', certPath, keyPath });
  await f.host.setupServer({ host: '10.0.0.1', certPath: '/other.pem', keyPath });
  observer.listenerInfo.fingerprint = 'cd'.repeat(32);
  await f.host.setupServer({ host: '10.0.0.1', certPath, keyPath });
  observer.listener = null;
  await f.host.setupServer({ host: '10.0.0.1', certPath, keyPath });
  assert.equal(calls.length, 4, 'a different address, certificate file, fingerprint or a stopped listener each reconfigure it');
  assert.deepEqual(calls[0], { enabled: true, certPath, keyPath, host: '10.0.0.2', port: 4318 });
});

test('review S1: when the servers cannot start, the new certificate and key are rolled back to the old files (or removed when there were none)', async t => {
  const f = await fixture(t);
  const busy = net.createServer();
  await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve));
  t.after(() => busy.close());
  const port = busy.address().port;
  await assert.rejects(f.host.setupHost({ port }, { interfaces: loopback }));
  await assert.rejects(stat(f.files.hostKey), 'no key file is left behind');
  await assert.rejects(stat(f.files.hostCert), 'no certificate file is left behind');
  assert.equal(f.host.ready(), false);
  const first = await quick(f);
  const keep = [await readFile(f.files.hostCert, 'utf8'), await readFile(f.files.hostKey, 'utf8')];
  await writeFile(f.files.hostCert, generateSelfSigned({ addresses: ['10.9.9.9'] }).certPem, { mode: 0o600 });      // 이 주소에는 쓸 수 없는 인증서로 바꿔 둔다
  const tampered = await readFile(f.files.hostCert, 'utf8');
  await f.host.close();
  await assert.rejects(f.host.setupHost({ port }, { interfaces: loopback }), 'the busy port fails the second run too');
  assert.equal(await readFile(f.files.hostCert, 'utf8'), tampered, 'the old certificate file is back');
  assert.equal(await readFile(f.files.hostKey, 'utf8'), keep[1], 'and the old key');
  assert.ok(first.fingerprint && keep[0]);
  assert.equal((await stat(f.files.hostKey)).mode & 0o777, 0o600);
});

test('review S2: a new fingerprint with joined devices needs a second press; the token is single use, tied to the address and expires', async t => {
  const f = await fixture(t);
  await quick(f);
  const state = f.host.state();
  state.devices.push({ nodeId: crypto.randomUUID(), name: 'WSL PC', shared: [], joinedAt: Date.now() });
  state.devices.push({ nodeId: crypto.randomUUID(), name: 'Phone', shared: [], joinedAt: Date.now() });
  f.host.save(state);
  await tamper(f);
  const before = f.store.events().filter(e => e.kind === 'join.host.setup').length;
  const refused = await quick(f).catch(error => error);
  assert.equal(refused.status, 409);
  assert.match(refused.message, /합류한 기기 2대는 다시 연결해야 합니다\. 계속하려면 다시 누르세요\./);
  assert.match(refused.data.confirm, /^[\w-]{20,}$/);
  assert.equal(refused.data.devices, 2);
  assert.equal(f.store.events().filter(e => e.kind === 'join.host.setup').length, before, 'nothing was changed by the first press');
  await assert.rejects(quick(f, { confirm: 'wrong-token' }), error => error.status === 409 && error.data.confirm !== refused.data.confirm,
    'a wrong token starts over');
  f.clock.t += 3 * 60000;
  await assert.rejects(quick(f, { confirm: refused.data.confirm }), error => error.status === 409, 'an old token has expired');
  const again = await quick(f).catch(error => error);
  const done = await quick(f, { confirm: again.data.confirm });
  assert.deepEqual([done.regenerated, done.fingerprintChanged], [true, true]);
  const event = f.store.events().filter(e => e.kind === 'join.host.setup').at(-1).data;
  assert.deepEqual([event.previous?.length, event.fingerprint.length, event.regenerated], [16, 16, true],
    'the event records the first 16 characters of the old and new fingerprints');
  await tamper(f);
  await assert.rejects(quick(f, { confirm: again.data.confirm }), error => error.status === 409, 'a used token cannot be reused');
  const forced = await quick(f, {}, { force: true });
  assert.equal(forced.regenerated, true, 'an internal forced renewal (the decision-list button) needs no second press');
});

test('with no joined devices a new certificate needs no confirmation, and reusing one never asks', async t => {
  const f = await fixture(t);
  assert.equal((await quick(f)).regenerated, true);
  await tamper(f);
  assert.equal((await quick(f)).regenerated, true, 'nobody joined: no question');
  const state = f.host.state();
  state.devices.push({ nodeId: crypto.randomUUID(), name: 'WSL PC', shared: [], joinedAt: Date.now() });
  f.host.save(state);
  assert.equal((await quick(f)).regenerated, false, 'the same certificate is reused without asking even with joined devices');
});

test('a certificate close to expiry becomes a decision-list item whose button renews it (and a healthy one does not)', async t => {
  const f = await fixture(t);
  await quick(f);
  assert.equal(f.host.certificateStatus().soon, false);
  const items = list => decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, certificate: list }).items;
  assert.deepEqual(items(f.host.certificateStatus()), []);
  f.clock.t += 800 * 86400000;
  const status = f.host.certificateStatus();
  assert.equal(status.soon, true);
  const [item] = items({ ...status, notAfter: Date.now() + 5 * 86400000, devices: 2 });
  assert.deepEqual([item.kind, item.options.map(o => o.id), item.here, item.notify], ['certificate', ['renew'], true, true]);
  assert.match(item.detail, /5일 안에 만료됩니다.*합류한 기기 2대는 다시 연결해야 합니다/);
  assert.equal(KIND_PHRASE.certificate, '주관 기기 인증서가 곧 만료됩니다');
  assert.equal(/\d|192|127/.test(KIND_PHRASE.certificate), false, 'the notification text holds no address or number');
  const engineStore = new Store(), engine = new Engine(engineStore);
  t.after(async () => { await engine.shutdown(); engineStore.close(); });
  let renewed = null;
  const fixedEnd = Date.now() + 86400000;      // 같은 값이어야 항목 id가 두 번 읽어도 같다
  const join = { host: { certificateStatus: () => ({ ...status, notAfter: fixedEnd, devices: 0 }),
    setupHost: async (...args) => { renewed = args; return {}; }, status: () => ({ requests: [] }) } };
  const listed = engine.decisions({ join }).items.find(x => x.kind === 'certificate');
  assert.ok(listed);
  await engine.answerDecision({ id: listed.id, option: 'renew' }, { join });
  assert.deepEqual(renewed, [{ address: status.address }, { force: true }], 'the button is the confirmation');
});

test('DER details: keyUsage is the minimal BIT STRING 03 02 07 80, names are length limited, openssl (when installed) reads the certificate', async () => {
  const made = generateSelfSigned({ addresses: ['10.0.0.1'] }), cert = new crypto.X509Certificate(made.certPem);
  assert.equal(cert.raw.includes(Buffer.from([0x03, 0x02, 0x07, 0x80])), true, 'digitalSignature only, seven unused bits');
  assert.equal(cert.raw.includes(Buffer.from([0x03, 0x02, 0x00, 0x80])), false, 'not the non-DER form with zero unused bits');
  assert.throws(() => generateSelfSigned({ addresses: ['10.0.0.1'], commonName: 'x'.repeat(65) }), error => error.status === 400);
  assert.throws(() => generateSelfSigned({ addresses: ['10.0.0.1'], commonName: '' }), error => error.status === 400);
  const probe = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (probe.status !== 0) return;      // openssl이 없으면 건너뛴다
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-openssl-')), file = path.join(dir, 'c.pem');
  await writeFile(file, made.certPem);
  const text = spawnSync('openssl', ['x509', '-in', file, '-noout', '-text'], { encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Digital Signature/);
  assert.match(text.stdout, /CA:FALSE/);
  assert.match(text.stdout, /IP Address:10\.0\.0\.1/);
  assert.match(text.stdout, /ecdsa-with-SHA256/);
  const strict = spawnSync('openssl', ['verify', '-x509_strict', '-CAfile', file, file], { encoding: 'utf8' });
  if (/-x509_strict|unknown option/.test(strict.stderr) && strict.status !== 0 && /unknown|usage/i.test(strict.stderr)) return;
  assert.match(strict.stdout + strict.stderr, /OK|self.signed|error 18|error 20|error 2\b/i, 'openssl strict mode parses it without a structure error');
  await rm(dir, { recursive: true, force: true });
});

test('address kinds: only addresses `tailscale status` confirms are Tailscale (first); other 100.64/10 addresses are cgnat and rank with LAN',
  () => {
  const nets = { eth0: [iface('100.70.0.1')], utun3: [iface('100.102.0.3')], tailscale0: [iface('100.101.0.2')], en0: [iface('192.168.0.9')] };
  assert.deepEqual(candidateAddresses(nets, { own: ['100.101.0.2'] }).map(c => [c.address, c.kind]), [['100.101.0.2', 'tailscale'], ['100.70.0.1', 'cgnat'],
    ['100.102.0.3', 'cgnat'], ['192.168.0.9', 'lan']]);
  assert.equal(candidateAddresses(nets).every(c => c.kind !== 'tailscale'), true, 'without the CLI nothing is called Tailscale');
  assert.deepEqual(candidateAddresses({ a: [iface('192.168.0.9')], b: [iface('100.70.0.1')], c: [iface('10.0.0.2')] }).map(c => c.address),
    ['10.0.0.2', '100.70.0.1', '192.168.0.9'], 'cgnat and lan share a rank: address order decides');
});

test('a confirmation token only works for the address it was issued for', async t => {
  const f = await fixture(t);
  f.host.setupServer = async () => {};      // 주소를 실제로 열지 않고 확인 절차만 시험한다
  const all = { a: [iface('10.1.1.1')], b: [iface('10.1.1.2')], c: [iface('10.1.1.3')] };
  await f.host.setupHost({ address: '10.1.1.1' }, { interfaces: all });
  const state = f.host.state();
  state.devices.push({ nodeId: crypto.randomUUID(), name: 'WSL PC', shared: [], joinedAt: Date.now() });
  f.host.save(state);
  const forSecond = await f.host.setupHost({ address: '10.1.1.2' }, { interfaces: all }).catch(error => error);
  assert.equal(forSecond.status, 409);
  const stolen = await f.host.setupHost({ address: '10.1.1.3', confirm: forSecond.data.confirm }, { interfaces: all }).catch(error => error);
  assert.equal(stolen.status, 409, 'the token for .2 does not confirm .3');
  assert.notEqual(stolen.data.confirm, forSecond.data.confirm, 'a fresh token is issued for .3');
  const done = await f.host.setupHost({ address: '10.1.1.2', confirm: forSecond.data.confirm }, { interfaces: all });
  assert.equal(done.address, '10.1.1.2', 'the token still works for its own address');
});

const twoServers = async (t, { busyObserver = false, busyReservation = false } = {}) => {
  const f = await fixture(t), listen = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => resolve(s)); });
  f.clock.t = Date.now() - 800 * 86400000;      // 처음 인증서는 만료가 곧인 것으로 만들어 두고, 다음 누름에서 새로 만들어지게 한다(옛 파일은 지금도 유효해 되돌릴 수 있다)
  const first = await quick(f);
  f.clock.t = Date.now();
  const state = { cert: await readFile(f.files.hostCert, 'utf8'), key: await readFile(f.files.hostKey, 'utf8'), first,
    reservation: norm(f.resourceHost.fingerprint), observer: norm(f.observer.listenerInfo.fingerprint) };
  const busy = await listen();
  t.after(() => busy.close());
  return { f, state, port: busy.address().port, busyObserver, busyReservation };
};
const snapshotOf = async (f, state) => ({ reservation: norm(f.resourceHost.fingerprint), observer: norm(f.observer.listenerInfo.fingerprint),
  key: await readFile(f.files.hostKey, 'utf8'), temp: await stat(f.files.hostCertNext).then(() => true, () => false),
  tempKey: await stat(f.files.hostKeyNext).then(() => true, () => false), state });

test('review M1: a running server and a busy port: reservation, observer and disk all stay old, no temp files remain', async t => {
  const { f, state, port } = await twoServers(t);
  await assert.rejects(f.host.setupHost({ port }, { interfaces: loopback }));
  assert.equal(norm(f.resourceHost.fingerprint), state.first.fingerprint, 'reservation server still serves the old certificate');
  assert.equal(norm(f.observer.listenerInfo.fingerprint), state.first.fingerprint, 'so does the observation listener');
  assert.equal(await readFile(f.files.hostKey, 'utf8'), state.key, 'old key on disk');
  await assert.rejects(stat(f.files.hostCertNext));
  await assert.rejects(stat(f.files.hostKeyNext));
  assert.equal(f.resourceHost.config.certPath, f.files.hostCert);
});

test('review M2: the reservation server succeeds but the observer port is busy: all three stay old', async t => {
  const { f, state, port } = await twoServers(t);
  const original = f.observer.configureListener.bind(f.observer);
  f.observer.configureListener = async input => {
    if (input.enabled && input.certPath === f.files.hostCertNext) throw new Error('observation port busy');
    return original(input);
  };
  void port;
  await assert.rejects(f.host.setupHost({}, { interfaces: loopback }), /observation port busy/);
  assert.equal(norm(f.resourceHost.fingerprint), state.first.fingerprint, 'the reservation server was put back on the old certificate');
  assert.equal(norm(f.observer.listenerInfo.fingerprint), state.first.fingerprint);
  assert.equal(await readFile(f.files.hostKey, 'utf8'), state.key);
  await assert.rejects(stat(f.files.hostCertNext));
  await assert.rejects(stat(f.files.hostKeyNext));
  assert.deepEqual([f.resourceHost.config.certPath, f.observer.listenerConfig.certPath], [f.files.hostCert, f.files.hostCert]);
});

test('a successful replacement renames to the final names and both saved configs point at them', async t => {
  const { f, state } = await twoServers(t);
  const done = await f.host.setupHost({}, { interfaces: loopback });
  assert.notEqual(done.fingerprint, state.first.fingerprint);
  assert.deepEqual([f.resourceHost.config.certPath, f.resourceHost.config.keyPath], [f.files.hostCert, f.files.hostKey]);
  assert.deepEqual([f.observer.listenerConfig.certPath, f.observer.listenerConfig.keyPath], [f.files.hostCert, f.files.hostKey]);
  assert.equal(norm(f.observer.listenerInfo.fingerprint), done.fingerprint);
  await assert.rejects(stat(f.files.hostCertNext));
  assert.equal(new crypto.X509Certificate(await readFile(f.files.hostCert)).fingerprint256.replace(/:/g, '').toLowerCase(), done.fingerprint);
  assert.equal((await stat(f.files.hostKey)).mode & 0o777, 0o600);
});

test('a rollback that fails is reported: event, one diagnostic line and an honest message', async t => {
  const f = await fixture(t), lines = [];
  f.host.onDiagnostic = value => lines.push(value);
  f.clock.t = Date.now() - 800 * 86400000;
  await quick(f);
  f.clock.t = Date.now();
  const configure = f.resourceHost.configure.bind(f.resourceHost);
  f.observer.configureListener = async () => { throw new Error('observation port busy password=hunter2secret'); };
  f.resourceHost.configure = async input => {
    if (input.certPath === f.files.hostCert) throw new Error('cannot restore password=hunter2secret');      // 되돌리는 호출만 실패한다
    return configure(input);
  };
  await assert.rejects(f.host.setupHost({}, { interfaces: loopback }), error => /되돌리지 못했습니다\. 서버를 다시 시작하세요\./.test(error.message));
  assert.equal(f.store.events().filter(e => e.kind === 'join.host.rollback_failed').length, 1);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'join.host.rollback_failed');
  assert.equal(JSON.stringify(lines[0]).includes('hunter2secret'), false, 'the diagnostic line carries no secret value from the error text');
  assert.match(lines[0].message, /cannot restore/);
});

test('review M3: a public request cannot renew the certificate (403, setupHost not called), the card shows guidance only; the host itself can', async t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  let called = 0;
  const end = Date.now() + 5 * 86400000;      // 항목 id가 읽을 때마다 같아야 한다
  const join = { host: { certificateStatus: () => ({ soon: true, notAfter: end, address: '127.0.0.1', devices: 0 }),
    setupHost: async () => { called++; return {}; }, status: () => ({ requests: [] }) } };
  const pub = engine.decisions({ join, actor: PUBLIC_ACTOR }).items.find(i => i.kind === 'certificate');
  assert.deepEqual([pub.here, pub.options.length, pub.where], [false, 0, '주관 기기']);
  const local = engine.decisions({ join }).items.find(i => i.kind === 'certificate');
  assert.deepEqual([local.here, local.options.length], [true, 1]);
  await assert.rejects(engine.answerDecision({ id: pub.id, option: 'renew' }, { join, actor: PUBLIC_ACTOR }),
    error => error.status === 403 && /이 기기 앞에서 하세요/.test(error.message));
  assert.equal(called, 0);
  await engine.answerDecision({ id: local.id, option: 'renew' }, { join });
  assert.equal(called, 1, 'from the host itself the button works');
});

test('confirmation is asked whenever joined devices exist and the certificate must be regenerated, even when the old file is broken or missing', async t => {
  const f = await fixture(t);
  await quick(f);
  const state = f.host.state();
  state.devices.push({ nodeId: crypto.randomUUID(), name: 'WSL PC', shared: [], joinedAt: Date.now() });
  f.host.save(state);
  await writeFile(f.files.hostCert, 'not a certificate', { mode: 0o600 });
  assert.equal((await quick(f).catch(error => error)).status, 409, 'broken file');
  await rm(f.files.hostCert);
  assert.equal((await quick(f).catch(error => error)).status, 409, 'missing file');
});

test('one confirmation entry per address: asking again replaces the earlier token', async t => {
  const f = await fixture(t);
  f.host.setupServer = async () => {};
  const a = f.host.issueConfirm('10.1.1.1'), b = f.host.issueConfirm('10.1.1.1');
  assert.notEqual(a, b);
  assert.equal(f.host.confirms.size, 1);
  assert.equal(f.host.confirms.get('10.1.1.1').token, b);
});

test('the decision card counts remaining days from the injected clock', () => {
  const now = Date.UTC(2030, 0, 1), card = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, now,
    certificate: { soon: true, notAfter: now + 3 * 86400000, address: '10.0.0.1', devices: 0 } }).items[0];
  assert.match(card.detail, /3일 안에 만료/);
});

test('tailscale status: only own and online peer 100.64/10 addresses are kept (no names), missing CLI or bad output is silent, arguments are read-only', async () => {
  const json = JSON.stringify({ Self: { HostName: 'secret-name', TailscaleIPs: ['100.101.0.2', 'fd7a::1', '8.8.8.8'] },
    Peer: { a: { HostName: 'peer', Online: true, TailscaleIPs: ['100.101.0.3', '100.101.0.2'] }, b: { Online: false, TailscaleIPs: ['100.101.0.4'] } } });
  let seen = null;
  const found = await tailscaleStatus({ find: async () => '/bin/tailscale', run: async (file, args) => { seen = args; return json; } });
  assert.deepEqual(found, { own: ['100.101.0.2'], peers: ['100.101.0.3'] });
  assert.deepEqual(seen, ['status', '--json']);
  assert.equal(JSON.stringify(found).includes('secret-name'), false);
  const empty = { own: [], peers: [] };
  assert.deepEqual(await tailscaleStatus({ find: async () => null, run: async () => json }), empty);
  assert.deepEqual(await tailscaleStatus({ find: async () => '/bin/tailscale', run: async () => 'not json' }), empty);
  assert.deepEqual(await tailscaleStatus({ find: async () => '/bin/tailscale', run: async () => null }), empty);
  assert.deepEqual(await tailscaleStatus({ find: async () => { throw new Error('x'); } }), empty);
});

test('review minor: a failure after the files were renamed (first setup) leaves no key or certificate; with an old pair the old pair is back', async t => {
  const f = await fixture(t);
  f.observer.adoptListenerPaths = async () => { throw new Error('save failed'); };
  await assert.rejects(f.host.setupHost({}, { interfaces: loopback }), /save failed/);
  await assert.rejects(stat(f.files.hostKey), 'no key left in the final place');
  await assert.rejects(stat(f.files.hostCert), 'no certificate left either');
  assert.equal(f.host.ready(), false, 'the servers are off again');
  delete f.observer.adoptListenerPaths;
  const first = await quick(f);
  const keep = [await readFile(f.files.hostCert, 'utf8'), await readFile(f.files.hostKey, 'utf8')];
  await tamper(f);      // 이 주소에 맞지 않는 인증서 → 새로 만든다
  const old = [await readFile(f.files.hostCert, 'utf8'), await readFile(f.files.hostKey, 'utf8')];
  f.observer.adoptListenerPaths = async () => { throw new Error('save failed'); };
  await assert.rejects(f.host.setupHost({}, { interfaces: loopback }), /save failed/);
  assert.deepEqual([await readFile(f.files.hostCert, 'utf8'), await readFile(f.files.hostKey, 'utf8')], old, 'the old pair is back');
  assert.ok(first.fingerprint && keep.length === 2);
});

test('review minor: adoptListenerPaths refuses while a configuration is in progress', async t => {
  const f = await fixture(t);
  await quick(f);
  f.observer.configuring = true;
  await assert.rejects(f.observer.adoptListenerPaths({ certPath: '/c', keyPath: '/k' }), error => error.status === 409);
  f.observer.configuring = false;
  await f.observer.adoptListenerPaths({ certPath: f.files.hostCert, keyPath: f.files.hostKey });
  assert.equal(f.observer.configuring, false, 'the guard is released afterwards');
});

const mkdirCerts = f => import('node:fs/promises').then(fs => fs.mkdir(f.files.certsDir, { recursive: true, mode: 0o700 }));
const nextFiles = async f => {
  const made = generateSelfSigned({ addresses: ['127.0.0.1'] });
  await writeFile(f.files.hostKeyNext, made.keyPem, { mode: 0o600 });
  await writeFile(f.files.hostCertNext, made.certPem, { mode: 0o600 });
  return made;
};
const pointAtNext = async f => {
  const config = JSON.stringify({ enabled: true, host: '127.0.0.1', port: 0, certPath: f.files.hostCertNext, keyPath: f.files.hostKeyNext });
  await writeFile(f.files.resourceServer, config, { mode: 0o600 });
  await writeFile(f.files.observationListener, config, { mode: 0o600 });
};
const reconciled = f => f.store.events().filter(e => e.kind === 'join.host.reconciled').map(e => e.data);

test('boot reconcile (i): configs point at the temporary names and the pair is there: it is committed and both configs use the final names', async t => {
  const f = await fixture(t);
  await mkdirCerts(f);
  const made = await nextFiles(f);
  await pointAtNext(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), 'committed');
  assert.equal(await readFile(f.files.hostKey, 'utf8'), made.keyPem);
  await assert.rejects(stat(f.files.hostCertNext));
  for (const file of [f.files.resourceServer, f.files.observationListener]) {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual([saved.certPath, saved.keyPath, saved.host], [f.files.hostCert, f.files.hostKey, '127.0.0.1']);
  }
  assert.deepEqual(reconciled(f), [{ action: 'committed' }]);
});

test('boot reconcile (i, end to end): after a crash between starting on the temporary names and committing, the next start serves normally', async t => {
  const f = await fixture(t);
  await quick(f);
  const made = await nextFiles(f);
  for (const file of [f.files.resourceServer, f.files.observationListener]) {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...saved, certPath: f.files.hostCertNext, keyPath: f.files.hostKeyNext }), { mode: 0o600 });
  }
  await f.host.close();
  await f.observer.close();
  await f.resourceHost.close();
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), 'committed');
  const host = new ResourceHost({ authority: f.resourceHost.authority, dataDir: f.dir });
  t.after(() => host.close());
  const status = await host.restore();
  assert.notEqual(status.phase, 'error', 'the reservation server opens from the final names');
  assert.equal(host.fingerprint !== undefined && host.config.certPath === f.files.hostCert, true);
  assert.equal(await readFile(f.files.hostKey, 'utf8'), made.keyPem);
});

test('boot reconcile (a): the key was renamed but the certificate was not: the new certificate is committed and the final pair matches', async t => {
  const f = await fixture(t);
  await mkdirCerts(f);
  const made = generateSelfSigned({ addresses: ['127.0.0.1'] }), oldCert = generateSelfSigned({ addresses: ['127.0.0.1'] }).certPem;
  await writeFile(f.files.hostKey, made.keyPem, { mode: 0o600 });      // 정식 키는 새것
  await writeFile(f.files.hostCert, oldCert, { mode: 0o600 });      // 정식 인증서는 옛것
  await writeFile(f.files.hostCertNext, made.certPem, { mode: 0o600 });      // .next 인증서는 새것
  await pointAtNext(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), 'committed');
  assert.equal(await readFile(f.files.hostCert, 'utf8'), made.certPem);
  assert.equal(new crypto.X509Certificate(made.certPem).checkPrivateKey(crypto.createPrivateKey(await readFile(f.files.hostKey, 'utf8'))), true);
  await assert.rejects(stat(f.files.hostCertNext));
  assert.equal(JSON.parse(await readFile(f.files.resourceServer, 'utf8')).certPath, f.files.hostCert);
  assert.deepEqual(reconciled(f), [{ action: 'committed' }]);
});

test('boot reconcile (b): configs point at the temporary names but the files were already renamed: the configs are adopted', async t => {
  const f = await fixture(t);
  await mkdirCerts(f);
  const made = generateSelfSigned({ addresses: ['127.0.0.1'] });
  await writeFile(f.files.hostKey, made.keyPem, { mode: 0o600 });
  await writeFile(f.files.hostCert, made.certPem, { mode: 0o600 });
  await pointAtNext(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), 'adopted');
  assert.equal(JSON.parse(await readFile(f.files.observationListener, 'utf8')).keyPath, f.files.hostKey);
  assert.equal(await readFile(f.files.hostCert, 'utf8'), made.certPem, 'the final pair is untouched');
  assert.deepEqual(reconciled(f), [{ action: 'adopted' }]);
});

test('boot reconcile (c): no matching pair anywhere: paths go back to the final names, leftovers are removed and one diagnostic line is written', async t => {
  const f = await fixture(t), lines = [];
  await mkdirCerts(f);
  await writeFile(f.files.hostKey, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });
  await writeFile(f.files.hostCert, generateSelfSigned({ addresses: ['127.0.0.1'] }).certPem, { mode: 0o600 });      // 짝이 맞지 않는 정식 쌍
  await writeFile(f.files.hostKeyNext, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });      // 짝이 맞지 않는 .next
  await writeFile(f.files.hostCertNext, generateSelfSigned({ addresses: ['127.0.0.1'] }).certPem, { mode: 0o600 });
  await pointAtNext(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store, onDiagnostic: value => lines.push(value) }), 'broken');
  await assert.rejects(stat(f.files.hostKeyNext));
  await assert.rejects(stat(f.files.hostCertNext));
  assert.equal(JSON.parse(await readFile(f.files.resourceServer, 'utf8')).certPath, f.files.hostCert);
  assert.deepEqual([lines.length, lines[0].event], [1, 'join.host.reconcile_broken']);
  assert.equal(JSON.stringify(lines).includes(f.dir), false, 'no path in the diagnostic');
  assert.deepEqual(reconciled(f), [{ action: 'broken' }]);
  await rm(f.files.hostKey);
  await rm(f.files.hostCert);
  await pointAtNext(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), 'broken', 'nothing at all is broken too');
});

test('boot reconcile (iii): orphan temporary files are removed, and nothing at all means no event', async t => {
  const f = await fixture(t);
  await mkdirCerts(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), null);
  await nextFiles(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), 'cleaned');
  await assert.rejects(stat(f.files.hostCertNext));
  await assert.rejects(stat(f.files.hostKeyNext));
  assert.deepEqual(reconciled(f), [{ action: 'cleaned' }]);
});

test('tailscale status is cached for 30 seconds (also when it failed) and read again only when forced or expired', async t => {
  const f = await fixture(t);
  let reads = 0;
  f.host.readTailscale = async () => { reads++; return reads === 1 ? { own: [], peers: [] } : { own: ['100.101.0.2'], peers: [] }; };
  await f.host.candidates({ interfaces: loopback });
  await f.host.candidates({ interfaces: loopback });
  assert.equal(reads, 1, 'the empty (failed) result is cached too');
  f.clock.t += 31000;
  assert.deepEqual((await f.host.tailscale()).own, ['100.101.0.2']);
  assert.equal(reads, 2);
  await f.host.tailscale({ fresh: true });
  assert.equal(reads, 3);
  await f.host.setupHost({}, { interfaces: loopback });
  assert.equal(reads, 3, 'a normal one-click press reuses the cached result');
  await f.host.setupHost({}, { interfaces: loopback, force: true });
  assert.equal(reads, 4, 'a forced renewal reads it again');
});

test('the server start cleans leftover temporary certificate files before restoring the servers', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-boot-')));
  const files = dataPaths(dir);
  await (await import('node:fs/promises')).mkdir(files.certsDir, { recursive: true, mode: 0o700 });
  const made = generateSelfSigned({ addresses: ['127.0.0.1'] });
  await writeFile(files.hostKeyNext, made.keyPem, { mode: 0o600 });
  await writeFile(files.hostCertNext, made.certPem, { mode: 0o600 });
  const env = { ...process.env, ROUNDTABLE_DATA_DIR: dir, ROUNDTABLE_PORT: '0' };
  delete env.CODEX_APP_TOOLS_PIPE_PATH; delete env.CODEX_THREAD_ID; delete env.CODEX_SESSION_ID;
  const child = spawn(process.execPath, ['src/cli.js', 'serve', '--no-open'], { env, stdio: 'ignore' });
  // 정리는 한곳에서 순서대로: 서버를 끝내고 끝난 것을 확인한 뒤 폴더를 지운다(먼저 지우면 서버가 쓰는 중이라 실패하고, 남은 서버가 시험 실행을 붙든다).
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve)), force = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.kill('SIGTERM');
      await exited;clearTimeout(force);
    }
    await rm(dir, { recursive: true, force: true });
  });
  // 서버는 임시 키를 지운 다음 임시 인증서를 지운다(두 번의 await). 키만 보고 멈추면 그 사이를 보게 되므로 둘 다 없어질 때까지 기다린다.
  const missing = file => stat(file).then(() => false, () => true);
  const gone = async () => (await missing(files.hostKeyNext)) && (await missing(files.hostCertNext));
  for (const deadline = Date.now() + 20000; Date.now() < deadline && !(await gone());) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await missing(files.hostKeyNext), true, 'the orphan temporary key was removed at start');
  assert.equal(await missing(files.hostCertNext), true, 'and the orphan temporary certificate');
});

test('review minor: when undoing the committed files fails the failure is reported as a rollback failure', async t => {
  const f = await fixture(t), lines = [];
  f.host.onDiagnostic = value => lines.push(value);
  // 확정은 되고(.next → 정식) 그 뒤 저장이 실패하며, 되돌리는 쓰기도 실패하도록 정식 키 자리를 디렉터리로 막는다.
  const realAdopt = f.resourceHost.adoptPaths.bind(f.resourceHost);
  f.resourceHost.adoptPaths = async input => {
    await realAdopt(input);
    await rm(f.files.hostKey, { force: true });
    await (await import('node:fs/promises')).mkdir(f.files.hostKey);      // 되돌리기(rm)가 디렉터리에서 실패한다
    throw new Error('save failed');
  };
  await assert.rejects(f.host.setupHost({}, { interfaces: loopback }), error => /되돌리지 못했습니다\. 서버를 다시 시작하세요\./.test(error.message));
  assert.equal(f.store.events().filter(e => e.kind === 'join.host.rollback_failed').length, 1);
  assert.equal(lines.length, 1);
});

test('a certificate and key that do not match become a decision item: the host gets the button, the public origin gets guidance only (403)', async t => {
  const f = await fixture(t);
  await quick(f);
  assert.equal(f.host.certificateStatus().broken, false, 'a healthy pair is not reported');
  await writeFile(f.files.hostKey, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });
  const status = f.host.certificateStatus();
  assert.equal(status.broken, true);
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  let called = 0;
  const join = { host: { certificateStatus: () => status, status: () => ({ requests: [] }),
    setupHost: async (input, options) => { called++; return { input, options }; } } };
  const local = engine.decisions({ join }).items.find(i => i.kind === 'certificate');
  assert.equal(local.detail, '주관 기기 인증서와 키가 맞지 않아 예약 서버를 열지 못했습니다. 다시 만드세요.');
  assert.deepEqual([local.id, local.here, local.options.map(o => o.id)], ['certificate:broken', true, ['renew']]);
  const pub = engine.decisions({ join, actor: PUBLIC_ACTOR }).items.find(i => i.kind === 'certificate');
  assert.deepEqual([pub.here, pub.options.length, pub.where], [false, 0, '주관 기기']);
  await assert.rejects(engine.answerDecision({ id: pub.id, option: 'renew' }, { join, actor: PUBLIC_ACTOR }), error => error.status === 403);
  assert.equal(called, 0);
  await engine.answerDecision({ id: local.id, option: 'renew' }, { join });
  assert.equal(called, 1);
  assert.equal(engine.decisions({ join: { host: { ...join.host, certificateStatus: () => ({ ...status, broken: false, soon: false }) } } })
    .items.some(i => i.kind === 'certificate'), false, 'a healthy certificate shows nothing');
});

test('the pairing check is cached by the files\' modification times and the broken card disappears after the one-click repair', async t => {
  const f = await fixture(t);
  await quick(f);
  const good = await readFile(f.files.hostKey, 'utf8'), fixed = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);      // 초 단위로 딱 떨어지는 시각
  await utimes(f.files.hostKey, fixed, fixed);
  assert.equal(f.host.certificateStatus().broken, false, 'the first read fills the cache');
  const ctimeBefore = statSync(f.files.hostKey, { bigint: true }).ctimeNs;      // 캐시 열쇠에 들어간 변경 시각
  const cached = f.host.certificateCache;
  f.host.certificateStatus();
  assert.equal(f.host.certificateCache, cached, 'unchanged files: the earlier result is reused (nothing was read again)');
  await writeFile(f.files.hostKey, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });
  await utimes(f.files.hostKey, fixed, fixed);      // 수정 시각을 되돌려도 변경 시각(ctime)이 바뀌므로 다시 읽는다
  // 파일 시스템의 변경 시각 해상도가 거칠면(예: ext4의 커널 틱 단위) 방금 쓴 ctime이 앞 값과 같을 수 있다. 달라질 때까지 다시 건드린다.
  for (let tries = 0; statSync(f.files.hostKey, { bigint: true }).ctimeNs === ctimeBefore && tries < 100; tries += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
    await utimes(f.files.hostKey, fixed, fixed);
  }
  assert.notEqual(statSync(f.files.hostKey, { bigint: true }).ctimeNs, ctimeBefore, 'the change time moved, so the cache key must differ');
  assert.equal(f.host.certificateStatus().broken, true, 'a content swap with the modification time restored is still noticed');
  await quick(f);
  assert.equal(f.host.certificateStatus().broken, false, 'the one-click repair makes a good pair');
  assert.notEqual(await readFile(f.files.hostKey, 'utf8'), good);
  await rm(f.files.hostKey);
  assert.equal(f.host.certificateStatus().broken, true, 'a missing key is broken too');
});

test('boot reconcile: a certificate that matches only the temporary key commits the key alone', async t => {
  const f = await fixture(t);
  await mkdirCerts(f);
  const made = generateSelfSigned({ addresses: ['127.0.0.1'] });
  await writeFile(f.files.hostCert, made.certPem, { mode: 0o600 });
  await writeFile(f.files.hostKey, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });      // 옛 키(짝이 아님)
  await writeFile(f.files.hostKeyNext, made.keyPem, { mode: 0o600 });
  await pointAtNext(f);
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store }), 'committed');
  assert.equal(await readFile(f.files.hostKey, 'utf8'), made.keyPem);
  assert.equal(await readFile(f.files.hostCert, 'utf8'), made.certPem);
  await assert.rejects(stat(f.files.hostKeyNext));
});

test('boot reconcile: unmatched temporary files are kept in certs/broken-<time> (0700/0600), only the newest one stays, no path in the records', async t => {
  const f = await fixture(t), lines = [];
  await mkdirCerts(f);
  const put = async () => {
    await writeFile(f.files.hostKey, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });
    await writeFile(f.files.hostCert, generateSelfSigned({ addresses: ['127.0.0.1'] }).certPem, { mode: 0o600 });
    await writeFile(f.files.hostKeyNext, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });
    await writeFile(f.files.hostCertNext, generateSelfSigned({ addresses: ['127.0.0.1'] }).certPem, { mode: 0o600 });
    await pointAtNext(f);
  };
  const kept = async () => (await readdir(f.files.certsDir)).filter(name => /^broken-\d+$/.test(name));
  await put();
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store, now: 1000, onDiagnostic: value => lines.push(value) }), 'broken');
  assert.deepEqual(await kept(), ['broken-1000']);
  const folder = path.join(f.files.certsDir, 'broken-1000');
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(folder)).sort(), ['host-cert.next.pem', 'host-key.next.pem']);
  assert.equal((await stat(path.join(folder, 'host-key.next.pem'))).mode & 0o777, 0o600);
  await assert.rejects(stat(f.files.hostKeyNext), 'nothing is left in the working place');
  await put();
  await reconcileHostFiles({ dataDir: f.dir, store: f.store, now: 2000, onDiagnostic: value => lines.push(value) });
  assert.deepEqual(await kept(), ['broken-2000'], 'only the most recent one is kept');
  assert.equal(JSON.stringify([lines, reconciled(f)]).includes('broken-'), false, 'no path or folder name in the event or the diagnostic');
});

const brokenAndDown = async (t, saved = undefined) => {
  const f = await fixture(t);
  await quick(f);
  await f.host.close();
  await f.resourceHost.close();
  await writeFile(f.files.hostKey, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });      // 짝이 맞지 않는 키
  await f.resourceHost.restore();
  assert.equal(f.host.ready(), false, 'the reservation server could not start with the broken pair');
  const real = f.host.setupHost.bind(f.host);
  f.host.setupHost = (input, options) => real(input, { ...options, interfaces: loopback });
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  if (saved !== undefined) f.host.certificateStatus = (original => () => ({ ...original(), address: saved }))(f.host.certificateStatus.bind(f.host));
  return { f, engine, join: { host: f.host } };
};

test('review must: with the reservation server down because of a broken pair the renew button still works and the card disappears', async t => {
  const { f, engine, join } = await brokenAndDown(t);
  const item = engine.decisions({ join }).items.find(i => i.kind === 'certificate');
  assert.equal(item.id, 'certificate:broken');
  assert.equal(item.certificateAddress, '127.0.0.1', 'the saved configuration address is used although the server is down');
  await engine.answerDecision({ id: item.id, option: 'renew' }, { join });
  const cert = new crypto.X509Certificate(await readFile(f.files.hostCert));
  assert.equal(cert.checkPrivateKey(crypto.createPrivateKey(await readFile(f.files.hostKey))), true, 'a matching pair again');
  assert.equal(f.host.ready(), true);
  assert.equal(engine.decisions({ join }).items.some(i => i.kind === 'certificate'), false, 'the card is gone');
});

test('review must: a missing stored address falls back to the default candidate; a stored address that is no longer a candidate needs the host', async t => {
  const stale = await brokenAndDown(t, '10.9.9.9');
  const item = stale.engine.decisions({ join: stale.join }).items.find(i => i.kind === 'certificate');
  assert.equal(item.certificateAddress, '10.9.9.9');
  assert.deepEqual(item.options.map(o => o.id), ['renew'], 'the card keeps its button');
  let started = 0;
  const original = stale.f.host.setupServer.bind(stale.f.host);
  stale.f.host.setupServer = async input => { started++; return original(input); };
  await assert.rejects(stale.engine.answerDecision({ id: item.id, option: 'renew' }, { join: stale.join }),
    error => error.status === 409 && error.message === "주관 기기 주소가 바뀌었습니다. 참여 기기 화면의 '이 기기를 주관 기기로'에서 새 주소를 확인하세요.");
  assert.equal(started, 0, 'no server was started for another address');
  assert.equal(stale.f.host.ready(), false);
  const none = await brokenAndDown(t, null);
  const card = none.engine.decisions({ join: none.join }).items.find(i => i.kind === 'certificate');
  await none.engine.answerDecision({ id: card.id, option: 'renew' }, { join: none.join });
  assert.equal(none.f.host.ready(), true, 'with no stored address the default candidate is used');
  const f = await fixture(t);
  await assert.rejects(f.host.setupHost({ address: '10.9.9.9' }, { interfaces: loopback }), error => error.status === 400,
    'a user-chosen unknown address is still refused');
  await assert.rejects(f.host.setupHost({ address: null }, { interfaces: loopback }), error => error.status === 400, 'null without force is still refused');
  await assert.rejects(f.host.setupHost({ address: '10.9.9.9' }, { interfaces: loopback, force: true }), error => error.status === 409);
});

test('review must: the expiry card keeps its button while the reservation server is off', async t => {
  const f = await fixture(t);
  f.clock.t = Date.now() - 800 * 86400000;
  await quick(f);
  f.clock.t = Date.now();
  await f.host.close();
  await f.resourceHost.close();
  await f.resourceHost.restore();
  const status = f.host.certificateStatus();
  assert.deepEqual([status.soon, status.broken, status.address], [true, false, '127.0.0.1']);
  const item = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, certificate: status }).items[0];
  assert.deepEqual(item.options.map(o => o.id), ['renew'], 'the saved address keeps the button');
});

test('boot reconcile: an existing broken folder of the same time gets a number, and a failed archive does not stop the repair', async t => {
  const f = await fixture(t);
  await mkdirCerts(f);
  const put = async () => {
    await writeFile(f.files.hostKey, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });
    await writeFile(f.files.hostCert, generateSelfSigned({ addresses: ['127.0.0.1'] }).certPem, { mode: 0o600 });
    await writeFile(f.files.hostKeyNext, generateSelfSigned({ addresses: ['127.0.0.1'] }).keyPem, { mode: 0o600 });
    await writeFile(f.files.hostCertNext, generateSelfSigned({ addresses: ['127.0.0.1'] }).certPem, { mode: 0o600 });
    await pointAtNext(f);
  };
  await (await import('node:fs/promises')).mkdir(path.join(f.files.certsDir, 'broken-1000'), { mode: 0o700 });
  await put();
  assert.equal(await reconcileHostFiles({ dataDir: f.dir, store: f.store, now: 1000 }), 'broken');
  assert.deepEqual((await readdir(f.files.certsDir)).filter(name => /^broken-/.test(name)), ['broken-10002'], 'kept under a numbered name, older one removed');
  assert.deepEqual((await readdir(path.join(f.files.certsDir, 'broken-10002'))).sort(), ['host-cert.next.pem', 'host-key.next.pem']);
  await put();
  const action = await reconcileHostFiles({ dataDir: f.dir, store: f.store, now: 2000, archive: async () => { throw new Error('disk full'); } });
  assert.equal(action, 'broken', 'the archive failure is swallowed');
  assert.equal(JSON.parse(await readFile(f.files.resourceServer, 'utf8')).certPath, f.files.hostCert, 'the paths are still repaired');
  await assert.rejects(stat(f.files.hostKeyNext), 'and the temporary files are still removed');
  assert.equal(reconciled(f).at(-1).action, 'broken');
});

test('a forced renewal for a stored address that is still a candidate uses that address, not the first candidate', async t => {
  const f = await fixture(t), started = [];
  f.host.setupServer = async input => { started.push(input.host); };
  const both = { a: [iface('10.1.1.1')], b: [iface('10.1.1.2')] };
  await f.host.setupHost({ address: '10.1.1.2' }, { interfaces: both, force: true });
  assert.deepEqual(started, ['10.1.1.2']);
});
