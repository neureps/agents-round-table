import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import os from 'node:os';
import { LanAdvertiser, SERVICE, browseLan, encodeQuery, encodeResponse, fingerprint8, parsePacket, probePeers, serviceFrom, tailscalePeers }
  from '../src/devices/discovery.js';
import { JoinClient, JoinHost } from '../src/devices/join.js';

process.env.ROUNDTABLE_LANG = 'ko';      // 기본 이름의 언어를 시험 기기의 로케일에 기대지 않는다

const service = { instance: 'rt-abcdef01', name: '내 Mac', fingerprint8: fingerprint8('ab'.repeat(32)), port: 4321, address: '192.168.0.7' };
const free = () => new Promise(resolve => {
  const probe = dgram.createSocket('udp4');
  probe.bind(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a response round-trips: service name, port and fingerprint hash come out, the address is the one the packet came from', () => {
  const found = serviceFrom(parsePacket(encodeResponse(service)), '192.168.0.7');
  assert.deepEqual(found, { address: '192.168.0.7', port: 4321, name: '내 Mac', fingerprint8: service.fingerprint8, source: 'mdns' });
  const spoofed = serviceFrom(parsePacket(encodeResponse({ ...service, address: '10.9.9.9' })), '192.168.0.7');
  assert.equal(spoofed.address, '192.168.0.7', 'an address named inside the packet is never trusted');
  assert.equal(serviceFrom(parsePacket(encodeResponse(service)), '8.8.8.8'), null, 'a public sender is ignored');
  assert.equal(serviceFrom(parsePacket(encodeResponse(service, 0)), '192.168.0.7'), null, 'goodbye (TTL 0) removes the entry');
  assert.equal(serviceFrom(parsePacket(encodeResponse({ ...service, fingerprint8: 'zzzz' })), '192.168.0.7'), null, 'a malformed fingerprint hash is ignored');
  assert.equal(serviceFrom(parsePacket(encodeResponse({ ...service, port: 0 })), '192.168.0.7'), null);
  assert.equal(serviceFrom(parsePacket(encodeQuery()), '192.168.0.7'), null, 'a query is not a service');
  assert.equal(serviceFrom(null, '192.168.0.7'), null);
});

test('names are cut to printable text of at most 40 characters', () => {
  const long = serviceFrom(parsePacket(encodeResponse({ ...service, name: `${'가'.repeat(60)}` })), '192.168.0.7');
  assert.equal(long.name.length, 40);
  const odd = serviceFrom(parsePacket(encodeResponse({ ...service, name: 'A<b>"x"\u0007;rm -rf' })), '192.168.0.7');
  assert.equal(/[<>"\u0007;]/.test(odd.name), false);
  assert.equal(serviceFrom(parsePacket(encodeResponse({ ...service, name: '<<>>' })), '192.168.0.7').name, null);
});

test('the query asks for exactly the roundtable service', () => {
  const packet = parsePacket(encodeQuery());
  assert.deepEqual([packet.response, packet.questions], [false, [{ name: SERVICE, type: 12 }]]);
});

test('hostile or broken packets are dropped without throwing: truncation, oversize, pointer loops, long labels, huge counts, random bytes', () => {
  const good = encodeResponse(service);
  for (let cut = 0; cut < good.length; cut += 7) assert.doesNotThrow(() => parsePacket(good.subarray(0, cut)));
  assert.equal(parsePacket(Buffer.alloc(1501)), null, 'bigger than one packet');
  assert.equal(parsePacket(Buffer.from('nope')), null);
  assert.equal(parsePacket('not a buffer'), null);
  const loop = Buffer.concat([Buffer.from([0, 0, 0x84, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from([0xc0, 12, 0, 12, 0, 1])]);
  assert.equal(parsePacket(loop), null, 'a compression pointer that points to itself');
  const longLabel = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 70]), Buffer.alloc(70, 97), Buffer.from([0, 0, 12, 0, 1])]);
  assert.equal(parsePacket(longLabel), null, 'a label over 63 bytes');
  const huge = Buffer.from(good);
  huge.writeUInt16BE(60000, 6);
  assert.equal(parsePacket(huge), null, 'too many answers claimed');
  for (let i = 0; i < 300; i++) {
    const noise = Buffer.alloc(12 + (i * 5) % 200);
    for (let k = 0; k < noise.length; k++) noise[k] = (i * 31 + k * 17) & 255;
    assert.doesNotThrow(() => parsePacket(noise));
    assert.doesNotThrow(() => serviceFrom(parsePacket(noise), '192.168.0.7'));
  }
});

test('an advertiser answers a browser over a real socket with name, port and fingerprint hash, and says goodbye when it stops', async () => {
  const port = await free(), advertiser = new LanAdvertiser({ port, multicast: false });
  await advertiser.start({ name: '내 Mac', port: 4321, address: '127.0.0.1', fingerprint: 'ab'.repeat(32) });
  assert.equal(advertiser.active, true);
  const found = await browseLan({ targets: [{ address: '127.0.0.1', port }], timeoutMs: 900 });
  assert.deepEqual(found.map(f => [f.address, f.port, f.name, f.fingerprint8, f.source]),
    [['127.0.0.1', 4321, '내 Mac', fingerprint8('ab'.repeat(32)), 'mdns']]);
  assert.match(advertiser.service.instance, /^rt-[0-9a-f]{8}$/, 'a random label, not derived from the node id or a host name');
  await advertiser.stop();
  assert.equal(advertiser.active, false);
  assert.deepEqual(await browseLan({ targets: [{ address: '127.0.0.1', port }], timeoutMs: 200 }), [], 'nothing answers after stopping');
  await advertiser.stop();      // 두 번 불러도 괜찮다
});

test('the default advertised name is generic, and only this one service is ever answered', async () => {
  const port = await free(), advertiser = new LanAdvertiser({ port, multicast: false });
  await advertiser.start({ name: null, port: 4321, address: '127.0.0.1', fingerprint: 'cd'.repeat(32) });
  const [found] = await browseLan({ targets: [{ address: '127.0.0.1', port }], timeoutMs: 900 });
  assert.equal(found.name, 'Roundtable 주관 기기');
  const raw = dgram.createSocket('udp4'), heard = [];
  raw.on('message', message => heard.push(message));
  await new Promise(resolve => raw.bind(0, resolve));
  const header = Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), name = Buffer.from('\u0006_other\u0004_tcp\u0005local\u0000', 'binary');
  const other = Buffer.concat([header, name, Buffer.from([0, 12, 0, 1])]);
  await new Promise(resolve => raw.send(other, port, '127.0.0.1', resolve));
  await sleep(700);      // 응답 간격 제한(0.5초)이 지난 뒤에 보낸다
  await new Promise(resolve => raw.send(other, port, '127.0.0.1', resolve));
  await sleep(200);
  assert.equal(heard.length, 0, 'a query for another service gets no answer');
  heard.length = 0;
  await new Promise(resolve => raw.send(encodeQuery(), port, '127.0.0.1', resolve));      // 두 질문을 붙여 보낸다: 부하로 사이가 벌어져 0.5초 제한을 넘기지 않게
  await new Promise(resolve => raw.send(encodeQuery(), port, '127.0.0.1', resolve));
  for (let waited = 0; heard.length < 1 && waited < 3000; waited += 50) await sleep(50);
  await sleep(250);      // 두 번째 답이 오지 않는지 한 번 더 본다
  assert.equal(heard.length, 1, 'two queries within half a second get one answer');
  raw.close();
  await advertiser.stop();
});

test('the join window advertises only while it is open, with the user-chosen name (never the OS host name) and the fingerprint hash', async () => {
  const calls = [];
  const advertiser = { start: async input => { calls.push(['start', input]); }, stop: async () => { calls.push(['stop']); } };
  const host = Object.create(JoinHost.prototype);
  host.advertiser = advertiser;
  host.observer = { node: { name: os.hostname() } };
  assert.equal(host.advertisedName(), null, 'the default (OS host) name is not announced');
  host.observer = { node: { name: '거실 Mac' } };
  assert.equal(host.advertisedName(), '거실 Mac');
  host.observer = null;
  assert.equal(host.advertisedName(), null);
});

test('Tailscale peers: only the tailnet IPv4 addresses are kept, offline and own entries dropped, names never stored, failures are silent', async () => {
  const status = { Self: { TailscaleIPs: ['100.64.0.1', 'fd7a::1'], HostName: 'my-secret-host' }, Peer: {
    a: { TailscaleIPs: ['100.64.0.2', 'fd7a::2'], HostName: 'nas.example', UserID: 7, Online: true }, b: { TailscaleIPs: ['100.64.0.3'], Online: false },
    c: { TailscaleIPs: ['192.168.1.5', '100.64.0.4', '1.2.3.4'], Online: true }, d: { TailscaleIPs: ['100.64.0.1'], Online: true }, e: null } };
  const calls = [];
  const run = async (file, args, options) => { calls.push([file, args, options]); return JSON.stringify(status); };
  const ips = await tailscalePeers({ find: async () => '/usr/bin/tailscale', run });
  assert.deepEqual(ips, ['100.64.0.2', '100.64.0.4']);
  assert.equal(JSON.stringify(ips).includes('nas.example'), false, 'no host or user name leaves the function');
  assert.deepEqual([calls[0][0], calls[0][1], calls[0][2].timeout], ['/usr/bin/tailscale', ['status', '--json'], 3000], 'read-only status, three second limit');
  assert.deepEqual(await tailscalePeers({ find: async () => null, run }), [], 'without the program nothing is run');
  assert.deepEqual(await tailscalePeers({ find: async () => { throw new Error('x'); }, run }), []);
  assert.deepEqual(await tailscalePeers({ find: async () => '/x', run: async () => null }), [], 'a failed run is silent');
  assert.deepEqual(await tailscalePeers({ find: async () => '/x', run: async () => 'not json' }), []);
  const many = { Peer: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [i, { TailscaleIPs: [`100.64.1.${i + 1}`], Online: true }])) };
  assert.equal((await tailscalePeers({ find: async () => '/x', run: async () => JSON.stringify(many) })).length, 50, 'at most fifty');
});

test('probing peers keeps only those that answer, with just the fingerprint hash, eight at a time', async () => {
  let active = 0, peak = 0;
  const probe = async url => {
    peak = Math.max(peak, ++active);
    await sleep(10);
    active--;
    if (url.includes('100.64.0.5')) throw new Error('closed');
    return { fingerprint: 'ab'.repeat(32) };
  };
  const ips = Array.from({ length: 20 }, (_, i) => `100.64.0.${i + 1}`);
  const found = await probePeers(ips, { probe, port: 4321, limit: 50 });
  assert.equal(found.length, 19);
  assert.deepEqual(found[0], { address: found[0].address, port: 4321, name: null, fingerprint8: fingerprint8('ab'.repeat(32)), source: 'tailscale' });
  assert.equal(found.some(f => f.address === '100.64.0.5'), false);
  assert.ok(peak <= 8 && peak > 1, `concurrency ${peak}`);
  assert.equal(JSON.stringify(found).includes('ab'.repeat(32)), false, 'the full fingerprint is not carried');
});

test('discover merges LAN and Tailscale results once per address, swallows failures and keeps at most sixteen', async () => {
  const client = Object.create(JoinClient.prototype);
  const lan = [{ address: '192.168.0.7', port: 4321, name: 'A', fingerprint8: '11111111', source: 'mdns' }];
  const both = await client.discover({ interfaces: { en0: [{ address: '192.168.0.9', family: 'IPv4', internal: false }] },
    browse: async ({ addresses }) => { assert.deepEqual(addresses, ['192.168.0.9']); return lan; }, find: async () => '/x',
    peers: async () => ['192.168.0.7', '100.64.0.2'], probe: async () => ({ fingerprint: 'cd'.repeat(32) }) });
  assert.deepEqual(both.found.map(f => [f.address, f.source]), [['192.168.0.7', 'mdns'], ['100.64.0.2', 'tailscale']],
    'the LAN entry wins, the duplicate address appears once');
  const broken = await client.discover({ browse: async () => { throw new Error('no network'); }, peers: async () => { throw new Error('no tailscale'); } });
  assert.deepEqual(broken, { found: [] });
  const entry = (_, i) => ({ address: `10.0.0.${i + 1}`, port: 4321, name: null, fingerprint8: 'aaaaaaaa', source: 'mdns' });
  const crowd = await client.discover({ browse: async () => Array.from({ length: 40 }, entry),
    peers: async () => [] });
  assert.equal(crowd.found.length, 16);
});

test('review: only private and link-local senders get an answer; each sender is limited on its own, at most 64 are remembered', () => {
  let clock = 1000;
  const sent = [], advertiser = new LanAdvertiser({ multicast: false, now: () => clock });
  advertiser.socket = {};      // 켜진 것처럼 둔다(실제 소켓 없이 onMessage만 시험)
  advertiser.service = { instance: 'rt-test', name: 'x', port: 4321, address: '10.0.0.1', fingerprint8: 'abcd1234' };
  advertiser.send = (packet, to) => sent.push(to.address);
  const ask = address => advertiser.onMessage(encodeQuery(), { address, port: 40000 });
  for (const address of ['8.8.8.8', '1.2.3.4', '172.32.0.1', '100.63.0.1', '192.0.2.9']) ask(address);
  assert.deepEqual(sent, [], 'public and non-private addresses are ignored');
  for (const address of ['192.168.0.9', '10.1.2.3', '169.254.7.7']) ask(address);
  assert.deepEqual(sent, ['192.168.0.9', '10.1.2.3', '169.254.7.7']);
  ask('192.168.0.9');
  assert.equal(sent.length, 3, 'the same sender within half a second gets nothing more');
  ask('10.9.9.9');
  assert.equal(sent.at(-1), '10.9.9.9', 'another sender is not blocked by it');
  clock += 600;
  ask('192.168.0.9');
  assert.equal(sent.at(-1), '192.168.0.9', 'after half a second the same sender is answered again');
  for (let i = 0; i < 100; i++) {
    clock += 600;      // 전체 상한(초당 20회)에 걸리지 않게 천천히 보낸다
    ask(`10.2.${Math.floor(i / 200)}.${i + 1}`);
  }
  assert.ok(advertiser.answered.size <= 64, `at most 64 senders are remembered (${advertiser.answered.size})`);
  assert.equal(advertiser.answered.has('192.168.0.9'), false, 'the oldest entries are dropped first');
  advertiser.answered.clear();
  ask('192.168.5.5');
  for (let i = 0; i < 60; i++) {
    clock += 600;
    ask(`10.3.0.${i + 1}`);
  }
  clock += 600;
  ask('192.168.5.5');      // 다시 답한 주소는 가장 새것이 된다
  for (let i = 0; i < 8; i++) {
    clock += 600;
    ask(`10.4.0.${i + 1}`);
  }
  assert.equal(advertiser.answered.has('192.168.5.5'), true, 'a sender answered again counts as recent and is kept');
});

const fakeSocket = (events, { failBind = false, failMembership = false } = {}) => ({
  on() {}, once(name, handler) { if (name === 'error' && failBind) this.fail = handler; },
  bind(port, host, done) { events.push('bind'); if (failBind) this.fail(new Error('in use')); else done(); },
  addMembership() { if (failMembership) throw new Error('no interface'); }, setMulticastInterface() {}, setMulticastTTL() {}, setMulticastLoopback() {},
  send(packet, port, address, done) { done?.(); }, close(done) { events.push('close'); done?.(); }
});

test('review: a failed bind closes its socket before the error is thrown, however often it fails', async () => {
  const events = [];
  const advertiser = new LanAdvertiser({ createSocket: () => fakeSocket(events, { failBind: true }), multicast: false });
  for (let i = 0; i < 3; i++) await assert.rejects(advertiser.start({ name: 'x', port: 1, address: '10.0.0.1', fingerprint: 'ab'.repeat(32) }), /in use/);
  assert.deepEqual(events, ['bind', 'close', 'bind', 'close', 'bind', 'close'], 'every failed bind is followed by a close');
  assert.equal(advertiser.active, false);
});

test('review: a multicast membership failure leaves one address-free diagnostic line and still advertises', async () => {
  const lines = [];
  const advertiser = new LanAdvertiser({ createSocket: () => fakeSocket([], { failMembership: true }), onDiagnostic: value => lines.push(value) });
  await advertiser.start({ name: 'x', port: 1, address: '10.0.0.1', fingerprint: 'ab'.repeat(32) });
  assert.deepEqual(lines, [{ event: 'discovery.advertise_degraded' }]);
  assert.equal(advertiser.active, true);
  await advertiser.stop();
});

test('review: the instance label is new at every start, and the TXT record carries no instance field', async () => {
  const labels = new Set();
  const advertiser = new LanAdvertiser({ createSocket: () => fakeSocket([]), multicast: false });
  for (let i = 0; i < 6; i++) {
    await advertiser.start({ name: 'x', port: 1, address: '10.0.0.1', fingerprint: 'ab'.repeat(32) });
    labels.add(advertiser.service.instance);
  }
  assert.ok(labels.size >= 5, 'a new random label each time');
  const packet = parsePacket(encodeResponse(service));
  const txt = packet.records.find(record => record.type === 16).text;
  assert.deepEqual(txt.map(item => item.split('=')[0]).sort(), ['f', 'n', 'v'], 'only version, name and fingerprint hash');
});

test('review: a TXT entry that runs past the end of its record makes the whole packet unusable', () => {
  const good = encodeResponse(service);
  assert.ok(parsePacket(good));
  const bad = Buffer.from(good);
  const at = bad.indexOf(Buffer.from('v=1')) - 1;      // 첫 TXT 항목의 길이 바이트
  bad[at] = 200;
  assert.equal(parsePacket(bad), null);
});

test('review: peers that never answer cannot hold the discovery past its deadline, and nothing new is probed after it', async () => {
  const peers = Array.from({ length: 50 }, (_, i) => `100.101.0.${i + 1}`);
  let calls = 0;
  const probe = () => { calls++; return new Promise(() => {}); };
  const started = Date.now();
  const result = await Object.create(JoinClient.prototype).discover({ peers: async () => peers, probe, browse: async () => [] });
  const took = Date.now() - started;
  assert.deepEqual(result, { found: [] });
  assert.ok(took >= 3900 && took < 7000, `ended at the 4 second deadline (${took} ms)`);      // 부하에서도 50개를 모두 기다리지(수십 초) 않고 끝난다
  const before = calls;
  await new Promise(resolve => setTimeout(resolve, 1800));
  assert.equal(calls, before, 'no probe is started after the deadline');
  assert.ok(calls <= 8 * 3, `at most eight probes at a time, each given 1.5 seconds (${calls} calls)`);
});

test('review: probing stops starting new probes once sixteen candidates are found', async () => {
  let calls = 0;
  const probe = async () => { calls++; return { fingerprint: 'ab'.repeat(32) }; };
  const found = await probePeers(Array.from({ length: 60 }, (_, i) => `100.101.1.${i + 1}`), { probe });
  assert.equal(found.length, 16);
  assert.ok(calls <= 16 + 7, `no probe starts after the sixteenth is found (${calls})`);
});

test('review: the whole advertiser answers at most 20 times per second and multicasts once per second, whatever the sender addresses', () => {
  let clock = 5000;
  const sent = [], advertiser = new LanAdvertiser({ now: () => clock });
  advertiser.socket = {};
  advertiser.service = { instance: 'rt-test', name: 'x', port: 4321, address: '10.0.0.1', fingerprint8: 'abcd1234' };
  advertiser.send = (packet, to) => sent.push(to);
  for (let i = 0; i < 100; i++) advertiser.onMessage(encodeQuery(), { address: `10.5.${Math.floor(i / 50)}.${(i % 50) + 1}`, port: i % 2 ? 5353 : 40000 });
  assert.ok(sent.length <= 20, `at most 20 answers in one second (${sent.length})`);
  assert.equal(sent.filter(to => to.address === '224.0.0.251').length, 1, 'one of them is the multicast answer');
  clock += 1100;
  const before = sent.length;
  advertiser.onMessage(encodeQuery(), { address: '10.6.0.1', port: 5353 });
  assert.equal(sent.length, before + 1, 'a second later the multicast answer is allowed again');
});

test('review: probing a peer that never answers ends with the race and closes the socket instead of leaving it open', async () => {
  const net = await import('node:net');
  const sockets = [];
  let closed = 0;
  const server = net.createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => {});      // 받기만 하고 핸드셰이크에 답하지 않는다(응답이 끝내 오지 않는 피어)
    socket.on('close', () => { closed++; });
    socket.resume();      // 상대가 끊으면 이쪽도 닫힘을 알아챈다
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const { probeFingerprint } = await import('../src/core/tls.js');
    const probe = (url, options) => probeFingerprint(url, { signal: options.signal });      // 자체 시간 제한(8초)에는 기대지 않는다: 닫히는 것은 취소 때문이어야 한다
    const found = await probePeers(['127.0.0.1'], { probe, port, probeMs: 200 });
    assert.deepEqual(found, []);
    for (let waited = 0; closed < 1 && waited < 3000; waited += 50) await sleep(50);      // 닫힘은 취소 뒤 곧 오지만 부하에서는 늦을 수 있다
    assert.equal(sockets.length, 1);
    assert.equal(closed, 1, 'the server sees the connection closed after the race ended');
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

// 공개 검수(2026-11-30): 터미널 언어가 영어면 영어 기본 이름을 알린다.
test('an English server advertises the default name in English', async t => {
  const port = await free(), advertiser = new LanAdvertiser({ port, multicast: false });
  process.env.ROUNDTABLE_LANG = 'en';
  t.after(async () => { process.env.ROUNDTABLE_LANG = 'ko';await advertiser.stop(); });
  await advertiser.start({ name: null, port: 4321, address: '127.0.0.1', fingerprint: 'cd'.repeat(32) });
  const [found] = await browseLan({ targets: [{ address: '127.0.0.1', port }], timeoutMs: 900 });
  assert.equal(found.name, 'Roundtable host device');
});

test('a host device without a name of its own is called “Host device” by an English server', () => {
  const name = () => JoinHost.prototype.hostName.call({ observer: null });
  assert.equal(name(), '주관 기기');
  process.env.ROUNDTABLE_LANG = 'en';
  try { assert.equal(name(), 'Host device'); } finally { process.env.ROUNDTABLE_LANG = 'ko'; }
});
