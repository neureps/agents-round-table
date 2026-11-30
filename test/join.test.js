import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { mkdtemp, chmod, readFile, writeFile, stat, realpath, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/core/store.js';
import { ResourceAuthority } from '../src/hardware/resource-authority.js';
import { ResourceHost } from '../src/hardware/resource-host.js';
import { Timetable } from '../src/hardware/timetable.js';
import { PeerObserver } from '../src/devices/observation.js';
import { DeviceRegistry } from '../src/devices/registry.js';
import { resourceRequest } from '../src/hardware/resource-network.js';
import { JoinHost, JoinClient, reconnectDelay } from '../src/devices/join.js';
import { createJoinKeys, confirmationCode, sealForRecipient, openEnvelope } from '../src/devices/join-crypto.js';
import { Engine } from '../src/engine.js';
import { decisionItems } from '../src/goals/decisions.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

const GIB = 1073741824, MIN = 60000;
const inventory = usedMemory => async () => ({
  resources: [
    { localId: 'cpu', kind: 'cpu', name: 'CPU', details: { cores: 8 } },
    { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB, vendor: 'NVIDIA', backend: 'cuda' } }
  ],
  observations: { gpus: [{ localId: 'GPU-3080', usedMemoryBytes: usedMemory(), utilizationPercent: 3 }] }
});

async function devices(t, { windowMs = 10 * MIN } = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-join-'))), clock = { t: Date.now() };
  t.after(() => rm(dir, { recursive: true, force: true }));
  const certPath = path.join(dir, 'cert.pem'), keyPath = path.join(dir, 'key.pem');
  assert.equal(spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=join-test', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'pipe' }).status, 0);
  await chmod(keyPath, 0o600);
  const hostDir = path.join(dir, 'host'), partDir = path.join(dir, 'participant');
  for (const d of [hostDir, partDir]) spawnSync('mkdir', ['-p', d]);
  const hostStore = new Store(), partStore = new Store(), hostId = randomUUID(), partId = randomUUID();
  let used = 100 * 1048576;
  const hostAuth = new ResourceAuthority({ store: hostStore, nodeId: hostId, manifestPath: path.join(hostDir, 'resource-agent-connections.json'), inventory: inventory(() => 0), now: () => clock.t });
  const partAuth = new ResourceAuthority({ store: partStore, nodeId: partId, manifestPath: path.join(partDir, 'resource-agent-connections.json'), inventory: inventory(() => used), now: () => clock.t });
  await hostAuth.initialize(); await partAuth.initialize();
  const resourceHost = new ResourceHost({ authority: hostAuth, dataDir: hostDir, now: () => clock.t });
  // 관측 노드 ID는 예약 권한의 기기 ID와 같아야 한다(실제 실행에서는 같은 값이다).
  hostStore.put('meta', { id: 'node', nodeId: hostId, name: 'Mac host' }); partStore.put('meta', { id: 'node', nodeId: partId, name: 'WSL PC' });
  const hostObserver = new PeerObserver(hostStore, { dataDir: hostDir }), partObserver = new PeerObserver(partStore, { dataDir: partDir });
  const host = new JoinHost({ store: hostStore, authority: hostAuth, resourceHost, observer: hostObserver, now: () => clock.t, windowMs });
  const client = new JoinClient({ store: partStore, authority: partAuth, observer: partObserver, dataDir: partDir, now: () => clock.t });
  t.after(async () => { await host.close(); await hostObserver.close(); await partObserver.close(); await resourceHost.close(); await hostAuth.close(); await partAuth.close(); hostStore.close(); partStore.close(); });
  await host.setupServer({ host: '127.0.0.1', port: 0, certPath, keyPath, observationPort: 0 });
  const hostHardware = () => hostAuth.scheduler.snapshot().resources;
  return { dir, hostDir, partDir, clock, hostObserver, partObserver, hostStore, partStore, hostId, partId, hostAuth, partAuth, resourceHost, host, client, certPath, keyPath, setUsed: v => { used = v; }, hostHardware };
}
async function joined(t, extra) {
  const d = await devices(t, extra), opened = await d.host.open({ port: 0 });
  const started = await d.client.start({ url: opened.joinUrl, fingerprint: opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  const request = d.host.status().requests[0];
  return { ...d, opened, started, request };
}

test('the server needs no restart to join: a first-time setup, then request, matching code, approval, one-time encrypted credential and shared-only registration', async t => {
  const d = await joined(t);
  assert.equal(d.opened.open, true);assert.equal(d.opened.prepared, true);assert.match(d.opened.joinUrl, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(d.started.phase, 'waiting');assert.match(d.started.code, /^\d{6}$/);
  assert.equal(d.request.code, d.started.code, 'both screens show the same six digits');
  assert.equal(d.request.name, 'WSL PC');assert.deepEqual(d.request.hardware.map(h => h.localId), ['GPU-3080'], 'only the chosen hardware is part of the request');
  assert.ok(!JSON.stringify(d.host.status()).includes('privateKey'));assert.equal(d.hostHardware().some(r => r.nodeId === d.partId), false, 'nothing is shared before approval');
  assert.equal((await d.client.poll()).phase, 'waiting');
  const approved = await d.host.approve(d.request.id);assert.equal(approved.status, 'approved');
  const record = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  assert.equal(record.shared, true);assert.equal(record.online, false, 'pending-online until the participant registers');assert.equal(d.hostHardware().some(r => r.nodeId === d.partId && r.localId === 'cpu'), false);
  assert.deepEqual(d.host.status().devices.map(x => x.nodeId), [d.partId]);
  assert.equal(d.host.status().devices[0].joinRequestId, d.request.id);
  const done = await d.client.poll();
  assert.equal(done.phase, 'joined');assert.equal(done.hostNodeId, d.hostId);assert.deepEqual(done.shared, ['GPU-3080']);assert.equal(JSON.stringify(done).includes('token'), false);
  for (const file of ['join-client.json', 'join-device-credential.json', 'resource-agent-connections.json']) assert.equal((await stat(path.join(d.partDir, file))).mode & 0o777, 0o600, file);
  assert.equal(JSON.parse(await readFile(path.join(d.partDir, 'join-client.json'), 'utf8')).privateKey, undefined, 'the private key is gone after joining');
  assert.equal(JSON.parse(await readFile(path.join(d.partDir, 'join-client.json'), 'utf8')).joinRequestId, d.request.id);
  assert.deepEqual(d.partAuth.config(), { id: 'task-resource-config', enabled: true, hostNodeId: d.hostId });
  assert.equal((await d.client.poll()).phase, 'joined', 'polling again changes nothing');
  assert.equal(d.host.result(d.request.id).status, 'delivered', 'the approval response can be received only once');
  await d.partAuth.pump();                                          // the participant now registers through its device credential
  const after = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  assert.equal(after.online, true);assert.equal(after.id, record.id);assert.equal(d.hostHardware().some(r => r.nodeId === d.partId && r.localId === 'cpu'), false, 'unshared hardware is never sent');
  assert.equal(d.hostAuth.sharedHardware.list()[0].status, 'online');
  assert.ok(d.hostStore.events(0, 500).some(e => e.kind === 'device.joined'));assert.ok(d.hostStore.events(0, 500).some(e => e.kind === 'hardware.shared'));
  assert.equal(JSON.stringify(d.hostStore.events(0, 500)).includes(JSON.parse(await readFile(path.join(d.partDir, 'join-device-credential.json'), 'utf8')).token), false, 'no event carries a credential');
});

for (const variant of ['mismatch', 'old-host']) test(`approval binding: ${variant}`, async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  const waiting = await d.client.read(), request = d.client.request;
  d.client.request = async (...args) => {
    const response = await request(...args);
    const payload = openEnvelope(response.envelope, { publicKey: waiting.publicKey, privateKey: waiting.privateKey });
    if (variant === 'mismatch') payload.joinRequestId = randomUUID();
    else delete payload.joinRequestId;
    return { ...response, envelope: sealForRecipient(waiting.publicKey, payload) };
  };
  const result = await d.client.poll();
  const state = await d.client.read();
  if (variant === 'old-host') {
    assert.equal(result.phase, 'joined');
    assert.equal(state.joinRequestId, undefined);
    assert.equal(result.observation, 'connected');
    return;
  }
  assert.equal(result.phase, 'failed');
  assert.match(state.reason, /요청 식별자가 일치하지/);
  assert.match(state.reason, /주관 기기에서 해당 기기를 내보낸 뒤 다시 참가하세요/);
  for (const field of ['payload', 'privateKey', 'publicKey', 'joinRequestId']) assert.equal(state[field], undefined);
  for (const name of ['join-device-credential.json', 'resource-agent-connections.json', 'join-observation.json'])
    await assert.rejects(stat(path.join(d.partDir, name)), { code: 'ENOENT' });
  assert.equal(d.partObserver.status().peers.length, 0);
  const restarted = new JoinClient({ store: d.partStore, authority: d.partAuth, observer: d.partObserver, dataDir: d.partDir, now: () => d.clock.t,
    request: () => { throw new Error('unexpected network'); } });
  await restarted.startupRecover();
  assert.equal((await restarted.read()).phase, 'failed');
  assert.equal(await restarted.resume(), null);
  assert.equal((await restarted.reset()).phase, 'idle');
});

test('a previously persisted mismatched joining payload fails safely on resume', async t => {
  const d = await joined(t), waiting = await d.client.read();
  await d.client.write(d.client.file, { ...waiting, phase: 'joining', payload: { joinRequestId: randomUUID(), resource: { credential: { token: 'sensitive' } } } });
  assert.equal((await d.client.resume()).phase, 'failed');
  const state = await d.client.read();
  assert.match(state.reason, /주관 기기에서 해당 기기를 내보낸 뒤 다시 참가하세요/);
  assert.equal(state.payload, undefined);
  assert.equal(state.privateKey, undefined);
  for (const name of ['join-device-credential.json', 'resource-agent-connections.json', 'join-observation.json'])
    await assert.rejects(stat(path.join(d.partDir, name)), { code: 'ENOENT' });
  assert.equal((await d.client.reset()).phase, 'idle');
});

test('a device credential can only identify, snapshot, register shared hardware and observe; every agent action is refused', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);await d.client.poll();
  const credential = JSON.parse(await readFile(path.join(d.partDir, 'join-device-credential.json'), 'utf8')), r = d.resourceHost;
  const connection = { url: `https://127.0.0.1:${r.runtime.port}`, fingerprint: r.fingerprint, token: credential.token }, call = input => resourceRequest(connection, input);
  assert.equal((await call({ action: 'identity' })).actor.sessionId, `device:${d.partId}`);
  assert.ok(Array.isArray((await call({ action: 'snapshot' })).resources));
  assert.equal((await call({ action: 'register', resource: { localId: 'GPU-3080', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * GIB } } })).online, true);
  await assert.rejects(call({ action: 'register', resource: { localId: 'cpu', kind: 'cpu', name: 'CPU', details: {} } }), /승인되지 않은/);
  const gpu = d.hostHardware().find(x => x.localId === 'GPU-3080' && x.nodeId === d.partId), reservation = { requestId: 'r1', resourceId: gpu.id, taskId: 't1', purpose: 'no', startAt: Date.now(), durationMs: MIN };
  for (const input of [{ action: 'reserve', reservation }, { action: 'start', reservationId: 'x', executionId: 'y' }, { action: 'finish', reservationId: 'x', completion: {} }, { action: 'cancel', reservationId: 'x' }, { action: 'extend', reservationId: 'x', estimatedEndAt: Date.now() + 1000 }, { action: 'online', resourceId: gpu.id, online: false }, { action: 'honor', reservationId: 'x', event: 'started' }])
    await assert.rejects(call(input), /등록·관측만/, input.action);
  assert.equal(d.hostAuth.localScheduler.snapshot().reservations.length, 0);
  assert.equal(
    (await call({ action: 'observe', usage: [{ localId: 'GPU-3080', usedMemoryBytes: 1 * GIB, utilizationPercent: 4 }] })).flagged,
    0,
    'the first observation becomes the baseline'
  );
  assert.equal((await call({ action: 'observe', usage: [{ localId: 'GPU-3080', usedMemoryBytes: 4 * GIB, utilizationPercent: 4 }] })).flagged, 1);
  await assert.rejects(resourceRequest({ ...connection, token: 'x'.repeat(40) }, { action: 'identity' }), /인증/);
});

// 참여 기기의 에이전트(managed 세션 + 진행 중인 목표)를 만들고, 주관 기기에서 합류까지 마친 상태를 돌려준다.
async function agentOnParticipant(t, extra) {
  const d = await joined(t, extra);
  await d.host.approve(d.request.id);await d.client.poll();await d.partAuth.pump();
  const session = n => {
    const nativeId = randomUUID(), row = {
      id: randomUUID(),
      provider: 'codex',
      interface: 'app',
      state: 'idle',
      transport: 'managed',
      nativeId,
      name: `agent-${n}`,
      cwd: d.dir
    };
    d.partStore.put('sessions', row);
    d.partStore.put(
      'runs',
      {
        id: randomUUID(),
        status: 'ready',
        sessionId: row.id,
        cwd: d.dir,
        goal: 'agent goal',
        criteria: [],
        iteration: 0,
        version: 1,
        limits: { iterations: 10 }
      }
    );
    return row;
  };
  const grants = async () => JSON.parse(await readFile(path.join(d.hostDir, 'resource-server-credentials.json'), 'utf8'));
  const device = () => d.host.status().devices.find(x => x.nodeId === d.partId);
  const agentConnection = async nativeId => { const manifest = JSON.parse(await readFile(path.join(d.partDir, 'resource-agent-connections.json'), 'utf8')), file = JSON.parse(await readFile(manifest.agents[nativeId].credentialFile, 'utf8')), r = d.resourceHost; return { manifest, file, connection: { url: `https://127.0.0.1:${r.runtime.port}`, fingerprint: r.fingerprint, token: file.token } }; };
  const deviceCall = async input => { const credential = JSON.parse(await readFile(path.join(d.partDir, 'join-device-credential.json'), 'utf8')), r = d.resourceHost; return resourceRequest({ url: `https://127.0.0.1:${r.runtime.port}`, fingerprint: r.fingerprint, token: credential.token }, input); };
  return { ...d, session, grants, device, agentConnection, deviceCall };
}

test('a participant agent gets its own reservation credential through the device credential and can then reserve on the host timetable', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await assert.rejects(async () => d.partAuth.actor(agent), /별도 자격|자격/, 'without a credential the agent cannot reserve (the old 403 stays)');
  await d.partAuth.pump();
  const { manifest, file, connection } = await d.agentConnection(agent.nativeId);
  assert.equal(file.kind, 'resource-agent');assert.equal(file.nodeId, d.partId);assert.equal(file.nativeId, agent.nativeId);assert.equal(file.hubId, d.hostId);assert.ok(file.token.length >= 32);
  assert.equal((await stat(manifest.agents[agent.nativeId].credentialFile)).mode & 0o777, 0o600);assert.equal((await stat(path.join(d.partDir, 'resource-agent-connections.json'))).mode & 0o777, 0o600);
  assert.notEqual(manifest.agents[agent.nativeId].credentialFile, path.join(d.partDir, 'join-device-credential.json'), 'agent credentials live in their own files, apart from the device credential');
  assert.ok(manifest.agents[`device:${d.partId}`], 'the device credential entry is kept');
  assert.deepEqual(d.device().agents.map(a => a.agent), [agent.nativeId.slice(0, 8)]);
  const entry = (await d.grants()).credentials.find(c => c.actor.sessionId === agent.nativeId);
  assert.equal(entry.issued, true);assert.equal(entry.actor.nodeId, d.partId);assert.equal(JSON.stringify(entry).includes(file.token), false, 'only the hash is stored on the host');
  assert.equal(d.partAuth.actor(agent).sessionId, agent.nativeId, 'the participant can now act for the agent');
  const identity = await resourceRequest(connection, { action: 'identity' });assert.deepEqual(identity.actor, { kind: 'agent', nodeId: d.partId, sessionId: agent.nativeId });
  const gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);assert.equal(gpu.online, true);
  const reserved = await resourceRequest(connection, { action: 'reserve', reservation: { requestId: 'agent-r1', resourceId: gpu.id, taskId: 'task-1', purpose: 'train', startAt: d.clock.t, durationMs: 30 * MIN, mode: 'honor' } });
  assert.equal(reserved.status, 'reserved');assert.equal(reserved.nodeId, d.partId);assert.equal(reserved.sessionId, agent.nativeId);assert.equal(reserved.mode, 'honor');
  const events = JSON.stringify(d.hostStore.events(0, 1000)) + JSON.stringify(d.partStore.events(0, 1000));
  assert.equal(events.includes(file.token), false, 'no event carries the token');assert.equal(events.includes(entry.tokenHash), false, 'nor its hash');
  assert.ok(d.hostStore.events(0, 1000).some(e => e.kind === 'device.agent_credential.issued' && e.data?.agent === agent.nativeId.slice(0, 8)));
  assert.equal(JSON.stringify(d.host.status()).includes(file.token), false);
  const again = await d.partAuth.pump();assert.equal(Object.keys((await d.agentConnection(agent.nativeId)).manifest.agents).length, 2, 'no second request once the agent has a credential');
});

test('agent credentials are scoped by the server: device nodeId only, UUID nativeId only, replaced on re-request, and separated from device actions', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  const nativeId = agent.nativeId;
  const first = await d.deviceCall({ action: 'agent-credential', nativeId, nodeId: 'someone-else', actor: { nodeId: 'x' } });
  const probe = token => resourceRequest({ url: `https://127.0.0.1:${d.resourceHost.runtime.port}`, fingerprint: d.resourceHost.fingerprint, token }, { action: 'identity' });
  assert.deepEqual((await probe(first.token)).actor, { kind: 'agent', nodeId: d.partId, sessionId: nativeId }, 'the body nodeId is ignored; the device credential decides');
  for (const bad of ['device:abc', `device:${d.partId}`, 'not-a-uuid', '', undefined, 5]) await assert.rejects(d.deviceCall({ action: 'agent-credential', nativeId: bad }), /UUID/, String(bad));
  const second = await d.deviceCall({ action: 'agent-credential', nativeId });
  assert.notEqual(second.token, first.token);await assert.rejects(probe(first.token), /인증/, 'the earlier token is invalid at once');assert.equal((await probe(second.token)).actor.sessionId, nativeId);
  assert.equal((await d.grants()).credentials.filter(c => c.actor.sessionId === nativeId).length, 1, 'replaced, not added');assert.equal(d.device().agents.length, 1);
  const call = input => resourceRequest({ url: `https://127.0.0.1:${d.resourceHost.runtime.port}`, fingerprint: d.resourceHost.fingerprint, token: second.token }, input);
  for (const input of [{ action: 'register', resource: { localId: 'fake', kind: 'gpu', name: 'Fake GPU', details: { memoryBytes: GIB } } }, { action: 'observe', usage: [] }, { action: 'agent-credential', nativeId: randomUUID() }]) await assert.rejects(call(input), /기기 동작/, input.action);
  assert.equal(d.hostHardware().some(r => r.localId === 'fake'), false);
  await assert.rejects(resourceRequest({ url: `https://127.0.0.1:${d.resourceHost.runtime.port}`, fingerprint: d.resourceHost.fingerprint, token: 'x'.repeat(40) }, { action: 'agent-credential', nativeId: randomUUID() }), /인증/);
});

test('agent credential requests are limited to five a minute and 32 per device', async t => {
  const d = await agentOnParticipant(t), ids = [];
  for (let i = 0; i < 5; i++) { ids.push(randomUUID());await d.deviceCall({ action: 'agent-credential', nativeId: ids[i] }); }
  await assert.rejects(d.deviceCall({ action: 'agent-credential', nativeId: randomUUID() }), /너무 잦/, 'the sixth request in a minute is refused');
  d.clock.t += 61000;
  for (let i = 0; i < 27; i++) { if (i % 5 === 0) d.clock.t += 61000; ids.push(randomUUID());await d.deviceCall({ action: 'agent-credential', nativeId: ids.at(-1) }); }
  assert.equal(d.device().agents.length, 32);
  d.clock.t += 61000;
  await assert.rejects(d.deviceCall({ action: 'agent-credential', nativeId: randomUUID() }), /32개/, 'the 33rd credential is refused');
  const replaced = await d.deviceCall({ action: 'agent-credential', nativeId: ids[0] });assert.ok(replaced.token, 'replacing an existing agent is still allowed at the limit');
  assert.equal(d.device().agents.length, 32);
});

test('revoking one agent credential, and removing the device, take effect at once in the file, the running server and the list; a revoked agent does not get it back by itself', async t => {
  const d = await agentOnParticipant(t), a = d.session(1), b = d.session(2);
  await d.partAuth.pump();
  const ca = (await d.agentConnection(a.nativeId)).connection, cb = (await d.agentConnection(b.nativeId)).connection;
  assert.equal(d.device().agents.length, 2);
  await assert.rejects(d.host.revokeAgent(d.partId, 'zzzzzzzz'), /찾을 수 없/);await assert.rejects(d.host.revokeAgent('missing', a.nativeId.slice(0, 8)), /찾을 수 없/);
  const status = await d.host.revokeAgent(d.partId, a.nativeId.slice(0, 8));
  assert.deepEqual(status.devices[0].agents.map(x => x.agent), [b.nativeId.slice(0, 8)]);
  await assert.rejects(resourceRequest(ca, { action: 'identity' }), /인증/);assert.equal((await resourceRequest(cb, { action: 'identity' })).actor.sessionId, b.nativeId);
  assert.equal((await d.grants()).credentials.some(c => c.actor.sessionId === a.nativeId), false);
  d.clock.t += 31000;await d.partAuth.pump();await d.partAuth.pump();
  assert.equal(d.device().agents.some(x => x.agent === a.nativeId.slice(0, 8)), false, 'the participant does not re-request a revoked credential on its own');
  assert.ok(d.hostStore.events(0, 1000).some(e => e.kind === 'device.agent_credential.revoked'));
  // Removing the device removes the remaining agent credentials too.
  await d.host.remove(d.partId);
  await assert.rejects(resourceRequest(cb, { action: 'identity' }), /인증/);
  const left = (await d.grants()).credentials;assert.equal(left.some(c => c.actor.nodeId === d.partId), false, 'device and agent credentials are gone from the file');
  assert.deepEqual(d.resourceHost.agentCredentials(d.partId), []);
  assert.equal(JSON.stringify(d.hostStore.events(0, 1000)).includes(cb.token), false);
});

test('an agent with a manually issued reservation credential is never auto-issued another one (the two do not coexist) and the participant records why', async t => {
  const { hash } = await import('../src/core/util.js'), { writeFile } = await import('node:fs/promises');
  const d = await agentOnParticipant(t), agent = d.session(1), file = path.join(d.hostDir, 'resource-server-credentials.json');
  const grants = await d.grants();grants.credentials.push({ tokenHash: hash('manual-token-for-' + agent.nativeId), actor: { kind: 'agent', nodeId: d.partId, sessionId: agent.nativeId } });
  await writeFile(file, JSON.stringify(grants), { mode: 0o600 });
  const count = (await d.grants()).credentials.length;
  await assert.rejects(d.deviceCall({ action: 'agent-credential', nativeId: agent.nativeId }), error => error.status === 409 && /수동으로 발급/.test(error.message));
  assert.equal((await d.grants()).credentials.length, count, 'nothing was added');assert.equal((await d.grants()).credentials.filter(c => c.issued).length, 0);assert.deepEqual(d.device().agents, []);
  await d.partAuth.pump();
  assert.ok(d.partStore.events(0, 1000).some(e => e.kind === 'device.agent_credential.failed' && /수동으로 발급/.test(e.data.reason)), 'the participant records the reason');
  const manifest = JSON.parse(await readFile(path.join(d.partDir, 'resource-agent-connections.json'), 'utf8'));assert.equal(manifest.agents[agent.nativeId], undefined, 'no credential entry was created');
  const other = d.session(2);await d.deviceCall({ action: 'agent-credential', nativeId: other.nativeId });assert.equal(d.device().agents.length, 1, 'other agents are unaffected');
});

test('a credential the host revoked answers 401: the participant marks it revoked, shows why, blocks that agent\'s goal with the reason and does not request another', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const actor = d.partAuth.actor(agent), gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  d.partAuth.scheduler.reserve(actor, { requestId: 'revoked-1', resourceId: gpu.id, taskId: 'task-x', purpose: 'x', startAt: d.clock.t, durationMs: MIN, mode: 'honor' });
  assert.equal(d.partAuth.state().outbox.filter(o => o.status !== 'done').length, 1, 'a request is waiting to be sent');
  await d.host.revokeAgent(d.partId, agent.nativeId.slice(0, 8));
  await d.partAuth.pump();
  const manifest = JSON.parse(await readFile(path.join(d.partDir, 'resource-agent-connections.json'), 'utf8')), entry = manifest.agents[agent.nativeId];
  assert.equal(entry.issued, true);assert.ok(entry.revokedAt, 'the credential is marked revoked');
  assert.throws(() => d.partAuth.actor(agent), error => error.status === 409 && /주관 기기가 이 에이전트의 예약 자격을 폐기했습니다/.test(error.message) && /다시 합류/.test(error.message));
  assert.equal(d.partAuth.state().outbox.filter(o => o.status !== 'done').length, 0, 'its waiting requests were closed so other agents are not blocked');
  assert.ok(d.partStore.events(0, 1000).some(e => e.kind === 'device.agent_credential.revoked_by_host' && e.data.agent === agent.nativeId.slice(0, 8)));
  assert.deepEqual((await d.client.status()).revokedAgents.map(x => x.agent), [agent.nativeId.slice(0, 8)], 'the device screen can show it');
  assert.throws(() => d.partAuth.stage({ id: 'run-r', requiresReservation: true, version: 1 }, agent, 'work'), /폐기했습니다/, 'a goal of that agent is blocked with the reason');
  const before = d.partStore.events(0, 1000).length;d.clock.t += 31000;await d.partAuth.pump();await d.partAuth.pump();
  assert.equal(d.device().agents.some(x => x.agent === agent.nativeId.slice(0, 8)), false, 'no credential was requested again');assert.equal(d.partStore.events(before, 1000).some(e => e.kind === 'device.agent_credential.received'), false);
  const other = d.session(2);await d.partAuth.pump();assert.equal(d.partAuth.actor(other).sessionId, other.nativeId, 'another agent keeps working');
});

test('a failed agent credential request keeps the old refusal and is retried at most every 30 seconds', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  const real = d.partAuth.request;let calls = 0;
  d.partAuth.request = (connection, input) => { if (input.action === 'agent-credential') { calls++; return Promise.reject(Object.assign(new Error('주관 기기가 거절했습니다.'), { status: 429 })); } return real(connection, input); };
  await d.partAuth.pump();await d.partAuth.pump();
  assert.equal(calls, 1, 'one request, then it waits');await assert.rejects(async () => d.partAuth.actor(agent), /자격/);
  assert.ok(d.partStore.events(0, 1000).some(e => e.kind === 'device.agent_credential.failed'));
  d.clock.t += 31000;d.partAuth.now = () => d.clock.t;await d.partAuth.pump();assert.equal(calls, 2, 'retried after 30 seconds');
  d.partAuth.request = real;d.clock.t += 31000;await d.partAuth.pump();
  assert.equal(d.partAuth.actor(agent).sessionId, agent.nativeId);
});

test('a participant registers its shared hardware only when the list changes or after 30 seconds, while the snapshot is read on every pump', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);await d.client.poll();
  d.partAuth.now = () => d.clock.t;
  const real = d.partAuth.request, calls = [];
  d.partAuth.request = (connection, input) => { calls.push(input.action); return real(connection, input); };
  for (let i = 0; i < 10; i++) await d.partAuth.pump();
  assert.equal(calls.filter(a => a === 'register').length, 1, 'ten pumps in a row register once');
  assert.equal(calls.filter(a => a === 'snapshot').length, 10, 'the snapshot is read on every pump');
  assert.equal(d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId).online, true);
  d.clock.t += 31000;await d.partAuth.pump();assert.equal(calls.filter(a => a === 'register').length, 2, 'registered again after 30 seconds');
  // 호스트가 재시작해 모든 하드웨어를 오프라인으로 두면 30초를 기다리지 않아도 연결이 끊겼다 돌아온 첫 pump가 다시 등록한다.
  const before = calls.filter(a => a === 'register').length;
  d.partAuth.request = async () => { throw new Error('host offline'); };await d.partAuth.pump();
  d.partAuth.request = (connection, input) => { calls.push(input.action); return real(connection, input); };await d.partAuth.pump();
  assert.equal(calls.filter(a => a === 'register').length, before + 1, 'a reconnect registers at once');
  // 하드웨어 정보가 바뀌면 30초를 기다리지 않고 바로 다시 등록한다.
  const gpu = d.partAuth.inventoryResult.resources.find(r => r.localId === 'GPU-3080');gpu.details = { ...gpu.details, memoryBytes: 12 * GIB };
  await d.partAuth.pump();assert.equal(calls.filter(a => a === 'register').length, before + 2, 'a changed inventory registers at once');
  assert.equal(d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId).details.memoryBytes, 12 * GIB, 'the host has the new value');
});

test('the device registry lists the host, joined devices (shared hardware, agent credentials, observation) and manual observers, and removing a device revokes all of it at once', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();await d.partObserver.tick();
  const registry = new DeviceRegistry({ authority: d.hostAuth, observer: d.hostObserver, join: { host: d.host, client: d.client }, resourceHost: d.resourceHost });
  const manualId = randomUUID();d.hostObserver.grant({ nodeId: manualId, name: 'manual observer', sharedProjects: [] });
  const list = await registry.list(), self = list[0], device = list.find(x => x.nodeId === d.partId), manual = list.find(x => x.nodeId === manualId);
  assert.equal(self.nodeId, d.hostId);assert.equal(self.role, 'host');
  assert.equal(device.joined, true);assert.equal(device.role, 'participant');assert.deepEqual(device.shared, ['GPU-3080']);assert.ok(device.joinedAt);
  assert.deepEqual(device.hardware.map(h => [h.localId, h.status]), [['GPU-3080', 'online']]);
  assert.deepEqual(device.agents.map(a => a.agent), [agent.nativeId.slice(0, 8)]);
  assert.equal(device.observation.peerId, d.partId);assert.ok(device.observation.receivedAt, 'the host received the participant state');assert.equal(device.observation.lastError, null);
  assert.equal(manual.joined, false);assert.deepEqual(manual.shared, []);assert.equal(manual.observation.peerId, manualId);
  assert.equal(JSON.stringify(list).includes('token'), false, 'no secret in the list');
  assert.equal((await registry.get(d.partId)).name, device.name);assert.equal(await registry.get('missing'), null);
  await assert.rejects(registry.remove(d.hostId), /찾을 수 없습니다/, 'the host itself cannot be removed');await assert.rejects(registry.remove('missing'), error => error.status === 404);
  const after = await registry.remove(manualId);
  assert.equal(after.some(x => x.nodeId === manualId), false);assert.equal(d.hostObserver.status().peers.some(p => p.id === manualId), false, 'an observation-only device loses its observation grant');assert.ok(after.some(x => x.nodeId === d.partId), 'the joined device is untouched');
  const credential = JSON.parse(await readFile(path.join(d.partDir, 'join-device-credential.json'), 'utf8'));
  const agentToken = (await d.agentConnection(agent.nativeId)).connection;
  const gone = await registry.remove(d.partId);
  assert.equal(gone.some(x => x.nodeId === d.partId), false);
  const grantsNow = JSON.parse(await readFile(path.join(d.hostDir, 'resource-server-credentials.json'), 'utf8'));
  assert.equal(grantsNow.credentials.some(c => c.actor.nodeId === d.partId), false, 'device and agent credentials are gone from the file');
  await assert.rejects(resourceRequest({ ...agentToken }, { action: 'identity' }), /인증/, 'the agent token stopped working');
  await assert.rejects(resourceRequest({ url: agentToken.url, fingerprint: agentToken.fingerprint, token: credential.token }, { action: 'identity' }), /인증/, 'and so did the device token');
  assert.equal(d.hostHardware().some(r => r.nodeId === d.partId && r.shared === true), false, 'its shared hardware left the timetable');
  assert.equal(d.hostObserver.status().peers.some(p => p.id === d.partId), false, 'its observation grant is revoked');assert.deepEqual(d.resourceHost.agentCredentials(d.partId), []);
});

test('observed GPU use outside the timetable is flagged on the shared hardware, but only while no manual block covers it', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);await d.client.poll();await d.partAuth.pump();
  const gpu = () => d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  assert.equal(gpu().unscheduledUse, undefined, 'low use is not flagged');
  d.setUsed(4 * GIB);d.partAuth.lastObserveAt = 0;await d.partAuth.pump();
  assert.equal(gpu().unscheduledUse.usedMemoryBytes, 4 * GIB);assert.ok(d.hostStore.events(0, 500).some(e => e.kind === 'hardware.unscheduled_use'));
  d.hostAuth.timetable.create({ resourceId: gpu().id, startAt: d.clock.t + MIN, endAt: d.clock.t + 30 * MIN, purpose: 'planned training' }, 'Mac');
  d.clock.t += 5 * MIN;d.partAuth.lastObserveAt = 0;await d.partAuth.pump();
  assert.equal(gpu().unscheduledUse, undefined, 'the same use inside a manual block is on the timetable');
});

test('the join window really closes: no socket after close or expiry, and nothing is accepted while it is off', async t => {
  const d = await devices(t, { windowMs: 1000 });
  const opened = await d.host.open({ port: 0, minutes: 1 });
  const port = Number(new URL(opened.joinUrl).port), connects = () => new Promise(resolve => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
  assert.equal(await connects(), true);
  const closed = await d.host.close();assert.equal(closed.open, false);assert.equal(closed.joinUrl, null);assert.equal(await connects(), false, 'the listening socket is gone');assert.equal(d.host.sockets.size, 0);
  await assert.rejects(d.client.start({ url: opened.joinUrl, fingerprint: opened.fingerprint, name: 'late', shared: [] }));
  assert.equal(d.host.status().requests.length, 0);
  assert.equal((await d.host.close()).open, false, 'closing twice is harmless');
  const reopened = await d.host.open({ port: 0 });                 // automatic close after the window
  d.host.until = Date.now();clearTimeout(d.host.timer);d.host.timer = setTimeout(() => d.host.close(), 20);
  await new Promise(resolve => setTimeout(resolve, 150));assert.equal(d.host.status().open, false);assert.ok(reopened.open);
  await assert.rejects(d.host.open({ port: 0, minutes: 0.1 }), /1분/);
  await d.hostAuth.configure({ enabled: false });
});

test('the participant refuses a host whose TLS fingerprint differs and never sends the request', async t => {
  const d = await devices(t), opened = await d.host.open({ port: 0 });
  await assert.rejects(d.client.start({ url: opened.joinUrl, fingerprint: 'a'.repeat(64), name: 'WSL PC', shared: [] }), /지문/);
  assert.equal(d.host.status().requests.length, 0, 'nothing reached the host');
  assert.equal((await d.client.status()).phase, 'idle');
  await assert.rejects(d.client.start({ url: opened.joinUrl, fingerprint: 'abc', name: 'x', shared: [] }), /64자리/);
  await assert.rejects(d.client.start({ url: opened.joinUrl, fingerprint: opened.fingerprint, name: 'x', shared: ['not-detected'] }), /감지하지 못한/);
});

test('requests are single-use: one pending request per device, rejection and expiry end them, and the confirmation code exposes a wrong host', async t => {
  const d = await joined(t);
  await assert.rejects(d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'again', shared: [] }), /대기 중/);
  assert.throws(() => d.host.createRequest({ nodeId: d.partId, name: 'dup', publicKey: createJoinKeys().publicKey, hardware: [] }), /이미 대기/);
  assert.equal(d.host.reject(d.request.id).status, 'rejected');
  assert.equal((await d.client.poll()).phase, 'rejected');assert.throws(() => d.host.reject(d.request.id), /대기 중인/);
  await assert.rejects(d.host.approve(d.request.id), /대기 중인/);
  assert.equal(d.hostHardware().some(r => r.nodeId === d.partId), false, 'a rejected device shares nothing');
  assert.equal((await d.client.reset()).phase, 'idle');
  await new Promise(resolve => setTimeout(resolve, 250));          // request creation is rate-limited per address
  const second = await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: [] }), pending = d.host.status().requests.find(q => q.status === 'pending');
  d.clock.t += 11 * MIN;
  assert.equal(d.host.status().requests.find(q => q.id === pending.id).status, 'expired');await assert.rejects(d.host.approve(pending.id), /대기 중인/);
  d.clock.t += 0;assert.equal((await d.client.poll()).phase, 'expired');assert.ok(second.code);
  const keys = createJoinKeys(), base = { requestId: 'r1', publicKeyHash: keys.publicKeyHash, hostFingerprint: 'f'.repeat(64), hostNodeId: 'host-a' };
  assert.equal(confirmationCode(base), confirmationCode({ ...base }));
  for (const change of [{ requestId: 'r2' }, { publicKeyHash: createJoinKeys().publicKeyHash }, { hostFingerprint: 'e'.repeat(64) }, { hostNodeId: 'host-b' }]) assert.notEqual(confirmationCode({ ...base, ...change }), confirmationCode(base), JSON.stringify(change));
});

test('the credential envelope opens only for its recipient and detects tampering', () => {
  const mine = createJoinKeys(), other = createJoinKeys(), envelope = sealForRecipient(mine.publicKey, { secret: 'value', n: 1 });
  assert.deepEqual(openEnvelope(envelope, mine), { secret: 'value', n: 1 });
  assert.throws(() => openEnvelope(envelope, other), /이 기기를 위한/);
  const tampered = { ...envelope, ciphertext: Buffer.from(envelope.ciphertext, 'base64').map((b, i) => i === 0 ? b ^ 1 : b).toString('base64') };
  assert.throws(() => openEnvelope(tampered, mine), /열 수 없습니다/);
  assert.throws(() => openEnvelope({ ...envelope, recipientPublicKeyHash: other.publicKeyHash }, mine), /이 기기를 위한/);
  assert.equal(JSON.stringify(envelope).includes('value'), false);
});

test('removing a device revokes its credentials and shared hardware, but is refused while it has reservations or manual blocks', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);await d.client.poll();await d.partAuth.pump();
  const gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  const queued = d.hostAuth.localScheduler.reserve({ kind: 'agent', nodeId: d.partId, sessionId: 'native-wsl' }, { requestId: 'q1', resourceId: gpu.id, taskId: 't', purpose: 'x', startAt: d.clock.t, durationMs: MIN });
  await assert.rejects(d.host.remove(d.partId), /예약이 있어/);
  d.hostAuth.localScheduler.cancel({ kind: 'agent', nodeId: d.partId, sessionId: 'native-wsl' }, queued.id);
  const block = d.hostAuth.timetable.create({ resourceId: gpu.id, startAt: d.clock.t + 5 * MIN, endAt: d.clock.t + 10 * MIN, purpose: 'planned' }, 'Mac').block;
  await assert.rejects(d.host.remove(d.partId), /수동 예약/);
  d.hostAuth.timetable.cancel(block.id);
  const credential = JSON.parse(await readFile(path.join(d.partDir, 'join-device-credential.json'), 'utf8')), r = d.resourceHost;
  const call = input => resourceRequest({ url: `https://127.0.0.1:${r.runtime.port}`, fingerprint: r.fingerprint, token: credential.token }, input);
  assert.ok(await call({ action: 'snapshot' }));
  const result = await d.host.remove(d.partId);
  assert.deepEqual(result.devices, []);assert.equal(d.hostHardware().some(x => x.nodeId === d.partId && x.shared === true), false);
  await assert.rejects(call({ action: 'snapshot' }), /인증/, 'the device credential is revoked');
  const file = JSON.parse(await readFile(path.join(d.hostDir, 'resource-server-credentials.json'), 'utf8'));assert.equal(file.credentials.some(c => c.actor.nodeId === d.partId), false);
  assert.ok(d.hostStore.events(0, 500).some(e => e.kind === 'device.removed'));
  await assert.rejects(d.host.remove(d.partId), /찾을 수 없습니다/);
  assert.ok(d.host.createRequest({ nodeId: d.partId, name: 'WSL PC', publicKey: createJoinKeys().publicKey, hardware: [] }).requestId, 'the same device may ask to join again afterwards');
});

test('a join approval with a live reservation does not restart the server or change its port', async t => {
  const d = await joined(t), port = d.resourceHost.runtime.port;
  const gpuOwner = { kind: 'agent', nodeId: d.hostId, sessionId: 'native-host' };
  const own = d.hostAuth.localScheduler.snapshot().resources.find(r => r.localId === 'cpu');
  const live = d.hostAuth.localScheduler.reserve(gpuOwner, { requestId: 'live', resourceId: own.id, taskId: 'live', purpose: 'busy', startAt: d.clock.t, durationMs: 5 * MIN });
  assert.equal(live.status, 'reserved');
  await d.host.approve(d.request.id);
  assert.equal(d.resourceHost.runtime.port, port, 'same listener, same port');
  assert.equal(d.hostAuth.localScheduler.snapshot().reservations.find(r => r.id === live.id).status, 'reserved', 'the running work is untouched');
});

test('setup turns on the reservation server and the observation listener together; approval always carries an observation grant and is refused without one', async t => {
  const d = await devices(t);
  assert.equal(d.resourceHost.status().active, true);assert.equal(d.hostObserver.status().listener.enabled, true, 'the observation listener came up with the reservation server');
  assert.equal(d.hostObserver.status().listener.saved, true, 'and is saved for restarts');assert.equal(d.host.status().observation.enabled, true);
  const portBefore = d.hostObserver.status().listener.port;
  await d.host.setupServer({ host: '127.0.0.1', port: 0, certPath: d.certPath, keyPath: d.keyPath, observationPort: 0 });
  assert.equal(d.hostObserver.status().listener.port, portBefore, 'an observation listener that is already on is left alone');
  const opened = await d.host.open({ port: 0 });
  await d.client.start({ url: opened.joinUrl, fingerprint: opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  const requestId = d.host.status().requests[0].id;
  await d.hostObserver.configureListener({ enabled: false });
  await assert.rejects(d.host.approve(requestId), error => error.status === 409 && /관측 연결/.test(error.message), 'no observation listener, no approval');
  assert.deepEqual(d.host.status().devices, [], 'nothing was approved');assert.equal(d.host.status().requests[0].status, 'pending');
  assert.equal(JSON.parse(await readFile(path.join(d.hostDir, 'resource-server-credentials.json'), 'utf8')).credentials.some(c => c.actor.nodeId === d.partId), false, 'and no credential was added');
  await d.hostObserver.configureListener({ enabled: true, certPath: d.certPath, keyPath: d.keyPath, host: '127.0.0.1', port: 0 });
  const approved = await d.host.approve(requestId);assert.equal(approved.status, 'approved');
  const device = d.host.status().devices[0];assert.ok(device.peerId, 'the device record keeps its observation peer');
  assert.equal(d.hostObserver.status().peers.length, 1);assert.deepEqual(d.hostObserver.status().peers[0].sharedProjects, []);
  const bare = new JoinHost({ store: d.hostStore, authority: d.hostAuth, resourceHost: d.resourceHost, now: () => d.clock.t });
  await assert.rejects(bare.approve(requestId), error => error.status === 409 || error.status === 404, 'a host without an observer cannot approve either');
});

test('the participant connects the observation from the envelope; when that fails it keeps the saved values (0600) and "reconnect" retries them', async t => {
  const d = await joined(t);
  d.partStore.put('sessions', { id: randomUUID(), cwd: d.dir, provider: 'codex', nativeId: randomUUID(), interface: 'cli', state: 'idle', name: 'local agent' });
  const real = d.partObserver.connect.bind(d.partObserver), localIds = d.partObserver.localProjects().map(p => p.id);
  assert.ok(localIds.length >= 1, 'the participant has a local project');
  d.partObserver.connect = () => { throw new Error('boom: cannot connect now'); };
  await d.host.approve(d.request.id);const failed = await d.client.poll();
  assert.equal(failed.phase, 'joined');assert.equal(failed.observation, 'failed');assert.match(failed.observationReason, /boom/);
  const saved = JSON.parse(await readFile(path.join(d.partDir, 'join-observation.json'), 'utf8'));
  assert.equal((await stat(path.join(d.partDir, 'join-observation.json'))).mode & 0o777, 0o600);assert.equal(saved.nodeId, d.hostId);assert.ok(saved.key.length >= 32);
  assert.equal(JSON.stringify(failed).includes(saved.key), false, 'the key is never in a status response');
  assert.equal(d.partObserver.status().peers.length, 0, 'nothing is connected yet');
  d.partObserver.connect = real;
  const again = await d.client.reconnectObservation();
  assert.equal(again.observation, 'connected');assert.equal(again.observationReason, null);assert.equal(JSON.stringify(again).includes(saved.key), false);
  assert.equal(d.partObserver.status().peers[0].id, d.hostId);assert.equal(d.partObserver.status().peers[0].url, saved.url);
  assert.deepEqual(d.partObserver.status().peers[0].sharedProjects, localIds, 'the participant shares all its local projects with the host by default');
  // 실제 교환: 참여 기기가 일회 키로 연결하면 양쪽이 서로의 상태를 받는다.
  await d.partObserver.tick();
  assert.ok(d.partObserver.status().peers[0].receivedAt, 'the participant received the host state');assert.ok(d.hostObserver.status().peers[0].receivedAt, 'the host received the participant state');
  assert.deepEqual(d.hostObserver.status().peers[0].snapshot.projects.map(p => p.id), localIds, 'the host now sees the participant\'s project');
  assert.deepEqual(d.partObserver.status().peers[0].snapshot.projects, [], 'while the participant sees none of the host\'s');
  assert.equal((await d.client.status()).observationPeer.lastError, null);
  // 다른 경우: 저장된 정보가 없거나 합류 전이면 다시 연결할 수 없다.
  await rm(path.join(d.partDir, 'join-observation.json'));
  await assert.rejects(d.client.reconnectObservation(), error => error.status === 409 && /내보낸 뒤 다시 참가/.test(error.message));
  const idle = await devices(t);await assert.rejects(idle.client.reconnectObservation(), error => error.status === 409);
});

test('join API: admin-only, shows codes and fingerprints but never a credential, and the host drives open, approve and remove over HTTP',async t=>{
  const d = await devices(t);
  const hostEngine = new Engine(d.hostStore, { adapters: new CliAdapters(), resources: d.hostAuth }), partEngine = new Engine(d.partStore, { adapters: new CliAdapters(), resources: d.partAuth });
  const hostWeb = await startServer({ store: d.hostStore, engine: hostEngine, port: 0, defaultCwd: d.dir, join: { host: d.host, client: d.client }, onDiagnostic: () => {} });
  const partWeb = await startServer({ store: d.partStore, engine: partEngine, port: 0, defaultCwd: d.dir, join: { host: new JoinHost({ store: d.partStore, authority: d.partAuth, resourceHost: new ResourceHost({ authority: d.partAuth, dataDir: d.partDir }) }), client: d.client }, onDiagnostic: () => {} });
  try {
    const call = (web, endpoint, body) => fetch(`${web.origin}/api/join${endpoint}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${web.adminToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal((await fetch(`${hostWeb.origin}/api/join`)).status, 401);
    assert.equal((await call(hostWeb, '/open', { minutes: 0.1 })).status, 400);
    const opened = await (await call(hostWeb, '/open', { port: 0 })).json();assert.equal(opened.open, true);
    assert.deepEqual(Object.keys(await (await call(hostWeb, '')).json()).sort(), ['client', 'host'], 'API shape: top-level keys of /api/join');
    const probe = await (await call(partWeb, '/probe', { url: opened.joinUrl })).json();assert.equal(probe.fingerprint, opened.fingerprint, 'the participant can read the fingerprint to confirm it');
    const started = await (await call(partWeb, '/start', { url: opened.joinUrl, fingerprint: probe.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] })).json();
    const view = await (await call(hostWeb, '')).json(), request = view.host.requests[0];
    assert.equal(request.code, started.code);assert.equal(started.detected.length, 2);
    assert.equal((await call(partWeb, '/poll', {})).status, 200);
    assert.equal((await call(hostWeb, `/requests/${request.id}/approve`, {})).status, 200);
    const joinedState = await (await call(partWeb, '/poll', {})).json();assert.equal(joinedState.phase, 'joined');
    const dump = JSON.stringify([await (await call(hostWeb, '')).json(), await (await call(partWeb, '')).json()]);
    assert.equal(/privateKey|"token"|envelope|ciphertext/.test(dump), false, 'no secret or envelope in any API response');
    assert.equal((await call(hostWeb, `/devices/${d.partId}/remove`, {})).status, 200);
    assert.equal((await call(hostWeb, '/close', {})).status, 200);
    assert.equal((await call(hostWeb, '/nope', {})).status, 404);
  } finally { await hostEngine.shutdown(); await partEngine.shutdown(); await hostWeb.close(); await partWeb.close(); }
});

test('a joined connection that an older version pinned to a project list is migrated to share-all at startup, and a later project is then shared', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id); await d.client.poll();
  const peerKey = d.hostId, peer = d.partStore.get('peers', peerKey);
  d.partStore.put('peers', { ...peer, shareAll: false, sharedProjects: ['0'.repeat(24)] });
  assert.equal(await d.client.migrateShareAll(), true);
  assert.equal(d.partObserver.status().peers[0].shareAll, true);
  assert.equal(await d.client.migrateShareAll(), false, 'already migrated');
  d.partStore.put('sessions',
    { id: randomUUID(), cwd: d.dir, provider: 'codex', nativeId: randomUUID(), interface: 'cli', state: 'idle', name: 'later agent' });
  await d.partObserver.tick();
  assert.ok(d.hostObserver.status().peers[0].snapshot.projects.length >= 1, 'a project created after joining reaches the host without reconnecting');
});

test('"reconnect" after the first exchange keeps the long-term observation credential instead of overwriting it with the consumed one-time key', async t => {
  const d = await joined(t);
  d.partStore.put('sessions',
    { id: randomUUID(), cwd: d.dir, provider: 'codex', nativeId: randomUUID(), interface: 'cli', state: 'idle', name: 'local agent' });
  await d.host.approve(d.request.id); await d.client.poll();
  await d.partObserver.tick();
  const longTerm = d.partStore.get('peers', d.hostId).key, firstAt = d.hostObserver.status().peers[0].receivedAt;
  assert.ok(d.partStore.get('peers', d.hostId).paired, 'the first exchange replaced the one-time key');
  const saved = JSON.parse(await readFile(path.join(d.partDir, 'join-observation.json'), 'utf8'));
  assert.notEqual(longTerm, saved.key);
  const again = await d.client.reconnectObservation();
  assert.equal(again.observation, 'connected');
  assert.equal(d.partStore.get('peers', d.hostId).key, longTerm, 'the long-term credential is kept');
  await new Promise(resolve => setTimeout(resolve, 600));      // the host rate-limits one peer to one attempt per 500 ms
  await d.partObserver.tick();
  assert.equal(d.partObserver.status().peers[0].lastError, null, 'the exchange continues after reconnecting');
  assert.ok(d.hostObserver.status().peers[0].receivedAt >= firstAt);
});

test('a participant the host removed notices it (even when removed while offline), can rejoin from scratch, and gets fresh agent credentials that reserve',
async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const first = await d.agentConnection(agent.nativeId);
  assert.equal(first.manifest.agents[agent.nativeId].issued, true);
  await d.host.remove(d.partId);
  assert.equal((await d.client.status()).phase, 'joined', 'nothing noticed yet: the participant has not talked to the host since');
  await d.partAuth.pump();                                       // the device credential answers 401 (pump swallows the error and records it)
  const removed = await d.client.status();
  assert.equal(removed.phase, 'removed');assert.match(removed.reason, /내보냈습니다/);
  assert.ok(d.partStore.events(0, 500).some(e => e.kind === 'device.removed_by_host'));
  assert.equal((await d.client.reset()).phase, 'idle', 'reset is allowed once the removal is known');
  // Rejoin: the old issued entry (and a revocation mark, if any) is dropped and the agent asks again.
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));      // the join window allows one call per 200 ms from one address
  await pause();
  const started = await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  assert.equal(started.phase, 'waiting');
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await pause();
  assert.equal((await d.client.poll()).phase, 'joined');
  const fresh = JSON.parse(await readFile(path.join(d.partDir, 'resource-agent-connections.json'), 'utf8'));
  assert.equal(fresh.agents[agent.nativeId], undefined, 'the previous issued credential is discarded');
  await d.partAuth.pump();
  const again = await d.agentConnection(agent.nativeId);
  assert.notEqual(again.file.token, first.file.token);
  const gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  const reserved = await resourceRequest(
    again.connection,
    {
      action: 'reserve',
      reservation: { requestId: 'again-r1', resourceId: gpu.id, taskId: 'task-2', purpose: 'train', startAt: d.clock.t, durationMs: 30 * MIN, mode: 'honor' }
    }
  );
  assert.equal(reserved.status, 'reserved');
});

test('a rejected observation alone does not mean removed: the device stays joined, shows the observation failure and offers reconnect', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);await d.client.poll();
  await d.partAuth.pump();                                       // the hub is reachable: removal can only be proven by a rejected device credential
  await assert.rejects(d.client.reset(), /내보내야/);
  const peer = d.partStore.get('peers', d.hostId);d.partStore.put('peers', { ...peer, lastError: '관측 연결 거절 (401)' });
  const status = await d.client.status();
  assert.equal(status.phase, 'joined');assert.equal(status.observation, 'failed');assert.match(status.observationReason, /다시 연결/);
  await assert.rejects(d.client.reset(), /내보내야/, 'still joined: no reset');
  assert.equal(d.partStore.events(0, 500).filter(e => e.kind === 'device.removed_by_host').length, 0);
  d.partAuth.removedByHost = d.clock.t;                          // only a rejected device credential means removed
  assert.equal((await d.client.status()).phase, 'removed');
  assert.equal((await d.client.status()).phase, 'removed');
  assert.equal(d.partStore.events(0, 500).filter(e => e.kind === 'device.removed_by_host').length, 1, 'one event');
  assert.equal((await d.client.reset()).phase, 'idle');
});

test('after being removed, two observation ticks that were refused (401) do not make the rejoined device look removed again', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();await d.partObserver.tick();
  const first = await d.agentConnection(agent.nativeId);
  await d.host.remove(d.partId);
  await d.partObserver.tick();await d.partObserver.tick();       // the 10-second ticks keep trying and store the refusal
  assert.match(d.partObserver.status().peers[0].lastError, /\(401\)/);
  await d.partAuth.pump();
  assert.equal((await d.client.status()).phase, 'removed');
  await d.client.reset();
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));
  await pause();
  await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await pause();
  assert.equal((await d.client.poll()).phase, 'joined');
  assert.equal(d.partObserver.status().peers[0].lastError, null, 'the refusal of the previous join was cleared by the new connection');
  assert.equal(d.partObserver.status().peers[0].stale, true, 'and nothing carries over from the old exchanges until a new one happens');
  await d.partObserver.tick();
  assert.equal((await d.client.status()).phase, 'joined', 'the observation exchange works again and the device stays joined');
  assert.equal(d.partObserver.status().peers[0].lastError, null);
  await d.partAuth.pump();
  const again = await d.agentConnection(agent.nativeId);
  assert.notEqual(again.file.token, first.file.token);
  const gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  const reserved = await resourceRequest(
    again.connection,
    {
      action: 'reserve',
      reservation: { requestId: 'm1-r1', resourceId: gpu.id, taskId: 'task-m1', purpose: 'train', startAt: d.clock.t, durationMs: 30 * MIN, mode: 'honor' }
    }
  );
  assert.equal(reserved.status, 'reserved');
});

test('removing a device while the reservation server is off deletes its credentials from the file directly; a missing file refuses the removal', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const file = path.join(d.hostDir, 'resource-server-credentials.json');
  const has = async () => JSON.parse(await readFile(file, 'utf8')).credentials.filter(c => c.actor.nodeId === d.partId).length;
  assert.equal(await has(), 2, 'the device credential and the agent credential');
  await d.resourceHost.stop();                                   // the server is not running (its runtime is gone)
  assert.equal(d.resourceHost.runtime, null);
  await d.host.remove(d.partId);
  assert.equal(await has(), 0, 'the credentials are gone from the file even without a running server');
  assert.deepEqual(d.host.status().devices, []);
  assert.equal(d.resourceHost.agentCredentials(d.partId).length, 0);
  // A missing credentials file: removal is refused (409) and nothing else is removed.
  const e = await agentOnParticipant(t);
  await e.resourceHost.stop(); await unlink(path.join(e.hostDir, 'resource-server-credentials.json'));
  await assert.rejects(e.host.remove(e.partId), error => error.status === 409 && /자격 파일/.test(error.message));
  assert.equal(e.host.status().devices.length, 1, 'the device stays listed');
  assert.ok(e.hostHardware().some(r => r.nodeId === e.partId), 'its hardware stays too');
});

test('revoking an agent credential is refused while that agent has an open reservation, and allowed once it is cancelled', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const { connection } = await d.agentConnection(agent.nativeId), prefix = agent.nativeId.slice(0, 8);
  const gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  const reserved = await resourceRequest(
    connection,
    {
      action: 'reserve',
      reservation: { requestId: 'rv-1', resourceId: gpu.id, taskId: 'task-rv', purpose: 'train', startAt: d.clock.t, durationMs: 30 * MIN, mode: 'honor' }
    }
  );
  assert.equal(reserved.status, 'reserved');
  await assert.rejects(
    d.host.revokeAgent(d.partId, prefix),
    error => error.status === 409 && /예약이 있어/.test(error.message),
    'reserved (honor) blocks the revocation'
  );
  assert.ok((await d.grants()).credentials.some(c => c.actor.sessionId === agent.nativeId), 'the credential is untouched');
  await resourceRequest(connection, { action: 'cancel', reservationId: reserved.id });
  const after = await d.host.revokeAgent(d.partId, prefix);
  assert.equal((await d.grants()).credentials.some(c => c.actor.sessionId === agent.nativeId), false);
  assert.ok(after);
});

test('an envelope received after its validity is not used (expired), and the observation one-time key lives as long as the join request', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  const key = d.hostStore.get('peers', d.partId);
  assert.ok(key.pairingExpiresAt - Date.now() > 9 * MIN && key.pairingExpiresAt - Date.now() <= 10 * MIN,
    'the one-time observation key lasts the 10-minute request lifetime, not 5 minutes');
  d.clock.t += 11 * MIN;
  const late = await d.client.poll();
  assert.equal(late.phase, 'expired');assert.match(late.reason, /유효 시간/);
  assert.equal(d.partAuth.config().enabled, false, 'no credential or hub selection was taken from the late envelope');
});

test('a 409 refusal of an agent credential backs off 30 s, 60 s, 120 s … up to 10 minutes and records one failed event for the same reason', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  const real = d.partAuth.request;let calls = 0;
  d.partAuth.request = (connection,
    input) => { if (input.action === 'agent-credential') { calls++; return Promise.reject(Object.assign(new Error('수동 자격이 있어 발급하지 않습니다.'),
    { status: 409 })); } return real(connection, input); };
  d.partAuth.now = () => d.clock.t;
  const failedEvents = () => d.partStore.events(0, 2000).filter(e => e.kind === 'device.agent_credential.failed').length;
  const step = async seconds => { d.clock.t += seconds * 1000; await d.partAuth.pump(); };
  await d.partAuth.pump();assert.equal(calls, 1);
  await step(31);assert.equal(calls, 2, 'second try after 30 s');
  await step(31);assert.equal(calls, 2, 'the wait doubled to 60 s');await step(30);assert.equal(calls, 3);
  await step(100);assert.equal(calls, 3, 'now 120 s');await step(25);assert.equal(calls, 4);
  for (let i = 0; i < 6; i++) await step(601);
  assert.equal(calls, 4 + 6, 'capped at one try per 10 minutes');
  assert.equal(failedEvents(), 1, 'the same refusal is recorded once, not on every retry');
  void agent;
});

test('issuing an agent credential re-reads the manifest after the request so a revocation mark written meanwhile is kept', async t => {
  const d = await agentOnParticipant(t), first = d.session(1);
  await d.partAuth.pump();
  const second = d.session(2), real = d.partAuth.request;
  d.partAuth.request = async (connection, input) => {
    const result = await real(connection, input);
    // While the request is in flight, the first agent's credential is marked revoked.
    if (input.action === 'agent-credential' && input.nativeId === second.nativeId) {
      const manifest = JSON.parse(await readFile(path.join(d.partDir, 'resource-agent-connections.json'), 'utf8'));
      manifest.agents[first.nativeId] = { ...manifest.agents[first.nativeId], revokedAt: d.clock.t };
      await writeFile(path.join(d.partDir, 'resource-agent-connections.json'), JSON.stringify(manifest), { mode: 0o600 });
    }
    return result;
  };
  d.clock.t += 31000;d.partAuth.now = () => d.clock.t;await d.partAuth.pump();
  const manifest = (await d.agentConnection(second.nativeId)).manifest;
  assert.ok(manifest.agents[second.nativeId], 'the new credential was added');
  assert.ok(manifest.agents[first.nativeId].revokedAt, 'the revocation mark written meanwhile was not overwritten');
});

test('the host refuses to issue again an agent credential it revoked, even when the participant asks directly, until the device is removed', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  await d.host.revokeAgent(d.partId, agent.nativeId.slice(0, 8));
  await assert.rejects(d.deviceCall({ action: 'agent-credential', nativeId: agent.nativeId }), /폐기한 에이전트 자격/,
    'the host keeps a deny list of revoked nativeIds');
  const other = d.session(2);
  assert.ok((await d.deviceCall({ action: 'agent-credential', nativeId: other.nativeId })).token, 'another agent is unaffected');
  assert.deepEqual(d.hostStore.get('meta', 'agent-credentials-v1').revoked[d.partId], [agent.nativeId]);
  await d.host.revokeAgent(d.partId, other.nativeId.slice(0, 8));
  await d.host.remove(d.partId);
  assert.equal(d.hostStore.get('meta', 'agent-credentials-v1').revoked?.[d.partId], undefined, 'removing the device clears its deny list');
});

test('approval announces only the observation address equal to the reservation server address; a foreign observation node is not connected', async t => {
  const d = await joined(t);
  const info = d.hostObserver.listenerInfo;
  d.hostObserver.listenerInfo = { ...info, addresses: ['https://127.0.0.2:' + info.port, 'https://127.0.0.1:1' + String(info.port).slice(1)] };
  await assert.rejects(
    d.host.approve(d.request.id),
    error => error.status === 409 && /주소가 예약 서버 주소와 달라/.test(error.message),
    'no partial match or first-address fallback'
  );
  const file = JSON.parse(await readFile(path.join(d.hostDir, 'resource-server-credentials.json'), 'utf8'));
  assert.equal(file.credentials.some(c => c.actor.nodeId === d.partId), false, 'the failed approval left no credential behind');
  assert.equal(d.host.status().devices.length, 0);
  d.hostObserver.listenerInfo = info;
  const realGrant = d.hostObserver.grant.bind(d.hostObserver);
  d.hostObserver.grant = input => ({ ...realGrant(input), nodeId: randomUUID() });      // an envelope that names another observation node
  await d.host.approve(d.request.id);
  const done = await d.client.poll();
  assert.equal(done.phase, 'joined');assert.equal(done.observation, 'failed');assert.match(done.observationReason, /주관 기기의 것이 아닙니다/);
  assert.equal(d.partObserver.status().peers.length, 0, 'nothing was connected to the foreign node');
});

test('a join interrupted while writing files is saved as joining and the next poll or a restart finishes it from the stored response', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  const realWrite = d.client.write.bind(d.client);
  d.client.write = (filename,
    value) => filename.endsWith('resource-agent-connections.json') ? Promise.reject(new Error('disk full')) : realWrite(filename, value);
  await assert.rejects(d.client.poll(), /disk full/);
  d.client.write = realWrite;
  const state = JSON.parse(await readFile(path.join(d.partDir, 'join-client.json'), 'utf8'));
  assert.equal(state.phase, 'joining');
  assert.equal(state.privateKey, undefined, 'the private key is not kept');
  assert.equal((await stat(path.join(d.partDir, 'join-client.json'))).mode & 0o777, 0o600);
  const status = await d.client.status();
  assert.equal(status.phase, 'joining');
  assert.equal(JSON.stringify(status).includes('token'), false, 'the stored response never reaches a status response');
  assert.equal(d.partAuth.config().enabled, false, 'the hub is not selected before the files are complete');
  // A restart: resume() needs no network and no new approval response (it was delivered once).
  const done = await d.client.resume();
  assert.equal(done.phase, 'joined');assert.deepEqual(done.shared, ['GPU-3080']);
  assert.equal(JSON.parse(await readFile(path.join(d.partDir, 'join-client.json'), 'utf8')).payload, undefined, 'the stored response is gone once joined');
  assert.deepEqual(d.partAuth.config(), { id: 'task-resource-config', enabled: true, hostNodeId: d.hostId });
  await d.partAuth.pump();
  assert.equal(d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId).online, true, 'the finished join works');
  assert.equal(await d.client.resume(), null, 'nothing left to resume');
});

test('a credentials file that holds a manual and an issued credential for the same agent is refused at load, naming the agent', async t => {
  const { hash } = await import('../src/core/util.js'), { writeFile } = await import('node:fs/promises');
  const d = await agentOnParticipant(t), agent = d.session(1), file = path.join(d.hostDir, 'resource-server-credentials.json');
  await d.partAuth.pump();
  const grants = await d.grants();
  assert.ok(grants.credentials.some(c => c.issued && c.actor.sessionId === agent.nativeId), 'an issued credential exists');
  grants.credentials.push({ tokenHash: hash('manual-' + agent.nativeId), actor: { kind: 'agent', nodeId: d.partId, sessionId: agent.nativeId } });
  await writeFile(file, JSON.stringify(grants), { mode: 0o600 });
  await assert.rejects(d.resourceHost.prepare({ ...d.resourceHost.config }),
    error => error.status === 409 && error.message.includes(agent.nativeId.slice(0, 8)) && /수동 자격과 자동 발급/.test(error.message));
});

test('on a participant the device list shows the host as role host and joined, and the host cannot be removed from the participant', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();await d.partObserver.tick();
  const registry = new DeviceRegistry({ authority: d.partAuth, observer: d.partObserver, join: { client: d.client }, resourceHost: null });
  const list = await registry.list(), self = list.find(x => x.nodeId === d.partId), host = list.find(x => x.nodeId === d.hostId);
  assert.equal(self.role, 'participant');
  assert.ok(host, 'the host appears even though it is known to this device only through the join state and the observation');
  assert.equal(host.role, 'host');assert.equal(host.joined, true);assert.ok(host.joinedAt);assert.equal(host.observation.peerId, d.hostId);
  assert.equal(list.filter(x => x.nodeId === d.hostId).length, 1, 'once, not as an observation-only device too');
  await assert.rejects(registry.remove(d.hostId), error => error.status === 409 && /주관 기기에서 이 기기를 내보내세요/.test(error.message));
  assert.ok(d.partObserver.status().peers.some(p => p.id === d.hostId), 'the host observation connection is untouched');
});

test('a connection made by the previous version that already holds a long-term credential is marked paired at startup, so "reconnect" keeps it', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  await d.partObserver.tick();
  const key = d.hostId, peer = d.partStore.get('peers', key), longTerm = peer.key;
  assert.equal(peer.paired, true, 'the current version marks it itself');
  d.partStore.put('peers', { ...peer, paired: undefined });      // what a record from the previous version looks like
  assert.equal(await d.client.migratePaired(), true);
  assert.equal(d.partStore.get('peers', key).paired, true);
  assert.equal(await d.client.migratePaired(), false, 'already marked');
  const again = await d.client.reconnectObservation();
  assert.equal(again.observation, 'connected');assert.equal(d.partStore.get('peers', key).key, longTerm, 'the long-term credential survived the reconnect');
  // A connection that has not exchanged yet still holds the one-time key from the envelope: it is not paired.
  const saved = JSON.parse(await readFile(path.join(d.partDir, 'join-observation.json'), 'utf8'));
  d.partStore.put('peers', { ...d.partStore.get('peers', key), key: saved.key, paired: undefined });
  assert.equal(await d.client.migratePaired(), false);
});

test('start is refused while a join is being finished, and the poll route finishes it', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  const realWrite = d.client.write.bind(d.client);
  d.client.write = (filename,
    value) => filename.endsWith('resource-agent-connections.json') ? Promise.reject(new Error('disk full')) : realWrite(filename, value);
  await assert.rejects(d.client.poll(), /disk full/);
  d.client.write = realWrite;
  assert.equal((await d.client.status()).phase, 'joining');
  await assert.rejects(
    d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] }),
    error => error.status === 409 && /마무리하는 중/.test(error.message)
  );
  assert.equal((await d.client.poll()).phase, 'joined', 'the screen polls while joining, and that finishes it');
});

test('a late 401 for the previous device token that arrives after a rejoin does not make the new join look removed', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  await d.host.remove(d.partId);
  await d.partAuth.pump();
  assert.equal((await d.client.status()).phase, 'removed');
  let release;const gate = new Promise(resolve => { release = resolve; });
  const real = d.partAuth.request;
  d.partAuth.request = async (connection, input) => {
    if (input.action === 'identity') { await gate; throw Object.assign(new Error('인증 실패'), { status: 401 }); }
    return real(connection, input);
  };
  const lateRequest = d.partAuth.pump();                         // sent with the old device token, answered only after the rejoin
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));
  await pause();
  await d.client.reset();
  await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await pause();
  assert.equal((await d.client.poll()).phase, 'joined');
  release();await lateRequest;
  d.partAuth.request = real;
  assert.equal(d.partAuth.removedByHost ?? null, null, 'the old token is not the current one: its 401 says nothing about the new join');
  assert.equal((await d.client.status()).phase, 'joined');
});

test('a joined device may reset only after the hub has been unreachable for 3 minutes, and the reset really unjoins it', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();await d.partObserver.tick();
  const real = d.partAuth.request, calls = [];
  const offline = () => { d.partAuth.request = async (connection, input) => { calls.push(input.action); throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); }; };
  d.partAuth.now = () => d.clock.t;
  offline();
  await d.partAuth.pump();                                       // one failure: still no proof, no button
  assert.equal((await d.client.status()).unreachableSince, null);
  await assert.rejects(d.client.reset(), error => error.status === 409 && /3분 넘게 닿지 않으면/.test(error.message));
  d.clock.t += 2 * 60000;await d.partAuth.pump();
  assert.equal((await d.client.status()).unreachableSince, null, 'two minutes of failures are still not three');
  d.clock.t += 61000;await d.partAuth.pump();
  const status = await d.client.status();
  assert.equal(status.phase, 'joined');assert.ok(status.unreachableSince, 'three minutes of continuous failure: reset becomes possible');
  const credentialFiles = [path.join(d.partDir, 'join-device-credential.json'), path.join(d.partDir, 'resource-agent-connections.json'), (await d.agentConnection(agent.nativeId)).manifest.agents[agent.nativeId].credentialFile];
  for (const file of credentialFiles) assert.ok(await stat(file), 'the credential files exist before the reset');
  assert.equal((await d.client.reset()).phase, 'idle');
  assert.ok(d.partStore.events(0, 500).some(e => e.kind === 'device.join.reset_unreachable'));
  for (const file of credentialFiles) await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.deepEqual(d.partAuth.config(), { id: 'task-resource-config', enabled: false, hostNodeId: null });
  assert.equal(d.partObserver.status().peers.length, 0, 'the observation connection to the host is gone');
  calls.length = 0;await d.partAuth.pump();assert.deepEqual(calls, [], 'nothing is sent to the old host any more');
  // The host removes the device; the participant joins again from scratch.
  d.partAuth.request = real;
  await d.host.remove(d.partId);
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));
  await pause();
  await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await pause();
  assert.equal((await d.client.poll()).phase, 'joined');
  await d.partAuth.pump();
  assert.ok(await d.agentConnection(agent.nativeId), 'the agent got a fresh credential after rejoining');
});

test('a failed observation is cleared by itself once an exchange succeeds again', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();await d.partObserver.tick();
  const peer = d.partStore.get('peers', d.hostId);
  d.partStore.put('peers', { ...peer, lastError: '관측 연결 거절 (401)' });
  assert.equal((await d.client.status()).observation, 'failed');
  await new Promise(resolve => setTimeout(resolve, 600));
  await d.partObserver.tick();                                   // the next exchange works (the host never revoked it)
  assert.equal(d.partObserver.status().peers[0].lastError, null);
  const status = await d.client.status();
  assert.equal(status.observation, 'connected');assert.equal(status.observationReason, null);
});

test('concurrent removal checks record one removed_by_host event', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  d.partAuth.removedByHost = d.clock.t;
  await Promise.all([d.client.detectRemoval(), d.client.detectRemoval(), d.client.status(), d.client.status()]);
  assert.equal(d.partStore.events(0, 500).filter(e => e.kind === 'device.removed_by_host').length, 1);
  assert.equal((await d.client.status()).phase, 'removed');
});

test('an unjoin interrupted after its marker is finished by the next start, and a start or reset during it is refused', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const files = [path.join(d.partDir, 'join-device-credential.json'), path.join(d.partDir, 'resource-agent-connections.json')];
  const state = await d.client.read();
  // The process dies right after the marker is written and the connection is switched off.
  await d.client.write(d.client.file, { phase: 'unjoining', hostNodeId: state.hostNodeId, startedAt: d.clock.t });
  d.partAuth.disconnect();
  for (const file of files) assert.ok(await stat(file), 'the credential files are still there');
  assert.equal((await d.client.status()).phase, 'unjoining');
  await assert.rejects(d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: [] }), error => error.status === 409);
  const done = await d.client.resume();      // what the server does at startup
  assert.equal(done.phase, 'idle');
  for (const file of files) await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.equal(d.partObserver.status().peers.length, 0);
  assert.equal(await d.client.resume(), null, 'nothing left to finish');
  void agent;
});

test('a joined device whose connection setting was already switched off can reset (the earlier cleanup died half way)', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  d.partAuth.disconnect();                                       // phase stays joined, but nothing is connected any more
  assert.equal((await d.client.status()).phase, 'joined');
  assert.equal((await d.client.reset()).phase, 'idle');
});

test('reset is refused while a join is being finished, so a poll and a reset cannot race', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  const realWrite = d.client.write.bind(d.client);
  d.client.write = (filename, value) => filename.endsWith('resource-agent-connections.json') ? Promise.reject(new Error('disk full')) : realWrite(filename, value);
  await assert.rejects(d.client.poll(), /disk full/);
  d.client.write = realWrite;
  assert.equal((await d.client.status()).phase, 'joining');
  await assert.rejects(d.client.reset(), error => error.status === 409 && /마무리하는 중/.test(error.message));
  assert.equal((await d.client.resume()).phase, 'joined', 'the saved response is still completed');
});

test('a participant with an open reservation or an unfinished reserving goal cannot reset, even after three minutes without the host', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const { connection } = await d.agentConnection(agent.nativeId);
  const gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  const reserved = await resourceRequest(connection, { action: 'reserve', reservation: {
    requestId: 'open-1', resourceId: gpu.id, taskId: 'task-open', purpose: 'train', startAt: d.clock.t, durationMs: 30 * MIN, mode: 'honor' } });
  assert.equal(reserved.status, 'reserved');
  await d.partAuth.pump();                                       // the participant's copy of the hub snapshot now lists it
  d.partAuth.now = () => d.clock.t;
  d.partAuth.request = async () => { throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); };
  await d.partAuth.pump();d.clock.t += 181000;await d.partAuth.pump();
  assert.ok((await d.client.status()).unreachableSince, 'three minutes of failures');
  await assert.rejects(d.client.reset(), error => error.status === 409 && /열린 예약 1건/.test(error.message) && /내보내야 합니다/.test(error.message));
  assert.ok(await stat(path.join(d.partDir, 'join-device-credential.json')), 'nothing was deleted');
  assert.equal(d.partAuth.config().enabled, true, 'the hub setting is intact');
});

test('a late failure of a pump that started before the unjoin does not mark the new connection as unreachable', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  let release;const gate = new Promise(resolve => { release = resolve; });
  const real = d.partAuth.request;
  d.partAuth.request = async () => { await gate; throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); };
  d.partAuth.now = () => d.clock.t;
  const late = d.partAuth.pump();
  await new Promise(resolve => setTimeout(resolve, 50));
  d.partAuth.disconnect();                                       // the unjoin switches the connection off while that pump is in flight
  d.clock.t += 5 * MIN;release();await late;
  d.partAuth.request = real;
  assert.equal(d.partAuth.unreachableSince(), null, 'the old pump result was discarded');
  assert.equal(d.partAuth.failingSince ?? null, null);
});

test('a rejoin clears an older failure record, so the unreachable notice does not flash after joining again', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  d.partAuth.now = () => d.clock.t;
  d.partAuth.failingSince = d.clock.t - 10 * MIN;
  assert.ok(d.partAuth.unreachableSince());
  await d.host.remove(d.partId);
  await d.partAuth.pump();
  await d.client.reset();
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));
  await pause();
  await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await pause();
  assert.equal((await d.client.poll()).phase, 'joined');
  assert.equal(d.partAuth.unreachableSince(), null);
  assert.equal((await d.client.status()).unreachableSince, null);
});

async function forceFixture(t) {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const { connection } = await d.agentConnection(agent.nativeId);
  const hostAgent = { kind: 'agent', nodeId: d.hostId, sessionId: 'host-agent-1' };
  const shared = d.hostAuth.localScheduler.register(hostAgent, { localId: 'host-gpu', kind: 'gpu', name: 'Host GPU', details: { memoryBytes: 8 * GIB } });
  d.hostAuth.sharedHardware.share(shared.id, true, 'host');
  const own = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  const reserve = (requestId, resourceId) => resourceRequest(connection, { action: 'reserve', reservation: {
    requestId, resourceId, taskId: requestId, purpose: 'train', startAt: d.clock.t, durationMs: 30 * MIN, mode: 'honor' } });
  const rows = () => d.hostAuth.localScheduler.snapshot().reservations, by = key => rows().find(r => r.requestId === key);
  const wsl = { kind: 'agent', nodeId: d.partId, sessionId: `device:${d.partId}` };
  return { ...d, agent, connection, hostAgent, shared, own, reserve, by, wsl };
}

test('force removal of an offline device closes the reservations on its own hardware, leaves its running use of other hardware uncertain and promotes nobody automatically', async t => {
  const f = await forceFixture(t);
  const remote = await f.reserve('r-host-gpu', f.shared.id), onOwn = await f.reserve('r-own-gpu', f.own.id);
  await resourceRequest(f.connection, { action: 'start', reservationId: remote.id, executionId: 'exec-remote' });
  await resourceRequest(f.connection, { action: 'start', reservationId: onOwn.id, executionId: 'exec-own' });
  const waiting = f.hostAuth.localScheduler.reserve(f.hostAgent, { requestId: 'host-waits', resourceId: f.shared.id, taskId: 'w', purpose: 'x', startAt: f.clock.t, durationMs: 30 * MIN });
  assert.equal(waiting.status, 'queued');
  await assert.rejects(f.host.remove(f.partId), /예약이 있어/, 'without force: refused');
  f.clock.t += 4 * MIN;f.hostAuth.localScheduler.tick();      // silent for four minutes: hardware offline, no contact, the host has been up long enough
  await f.host.remove(f.partId, { force: true });
  assert.deepEqual([f.by('r-own-gpu').status, f.by('r-own-gpu').cancelReason], ['failed', 'device-removed'], 'on its own hardware: closed as failed');
  assert.equal(f.by('r-host-gpu').status, 'uncertain', 'on other hardware: kept for the user to confirm');
  assert.equal(f.by('r-host-gpu').honor.state, 'unconfirmed');
  assert.equal(f.by('host-waits').status, 'queued', 'an unconfirmed use never promotes the next reservation automatically');
  const kinds = f.hostStore.events(0, 1000).map(e => e.kind);
  assert.ok(kinds.includes('resource.finished') && kinds.includes('timetable.unconfirmed'));
  assert.deepEqual(f.host.status().devices, []);
  assert.equal(f.hostHardware().some(r => r.nodeId === f.partId && r.shared === true), false);
  assert.ok(f.hostStore.events(0, 1000).some(e => e.kind === 'device.removed' && e.data.forced === true));
  f.hostAuth.localScheduler.userRelease(f.by('r-host-gpu').id);      // the user confirms the return: now the waiting reservation moves
  assert.equal(f.by('host-waits').status, 'reserved');
});

test('force removal cancels the device\'s executor (virtual) reservation on other hardware, because no real hardware is held', async t => {
  const f = await forceFixture(t);
  const plain = { requestId: 'r-virtual', resourceId: f.shared.id, taskId: 'r-virtual', purpose: 'virtual job', startAt: f.clock.t, durationMs: 30 * MIN };
  const virtual = await resourceRequest(f.connection, { action: 'reserve', reservation: plain });
  await resourceRequest(f.connection, { action: 'start', reservationId: virtual.id, executionId: 'exec-virtual' });
  assert.equal(f.by('r-virtual').status, 'running');
  f.clock.t += 4 * MIN;f.hostAuth.localScheduler.tick();
  await f.host.remove(f.partId, { force: true });
  assert.deepEqual([f.by('r-virtual').status, f.by('r-virtual').cancelReason], ['cancelled', 'device-removed']);
});

test('waiting and granted reservations of the removed device on other hardware are cancelled and the hardware passes to the next one', async t => {
  const f = await forceFixture(t);
  const granted = await f.reserve('r-granted', f.shared.id);
  const waiting = f.hostAuth.localScheduler.reserve(f.hostAgent, { requestId: 'host-waits', resourceId: f.shared.id, taskId: 'w', purpose: 'x', startAt: f.clock.t, durationMs: 30 * MIN });
  assert.deepEqual([granted.status, waiting.status], ['reserved', 'queued']);
  f.clock.t += 4 * MIN;f.hostAuth.localScheduler.tick();
  await f.host.remove(f.partId, { force: true });
  assert.deepEqual([f.by('r-granted').status, f.by('r-granted').cancelReason], ['cancelled', 'device-removed']);
  assert.equal(f.by('host-waits').status, 'reserved', 'granted-but-unstarted use is simply released');
  assert.ok(f.hostStore.events(0, 1000).some(e => e.kind === 'resource.reservation_cancelled' && e.data.reason === 'device-removed'));
});

test('force removal cancels the manual blocks on the removed device\'s hardware and records when and why', async t => {
  const f = await forceFixture(t);
  const planned = { resourceId: f.own.id, startAt: f.clock.t + 10 * MIN, endAt: f.clock.t + 20 * MIN, purpose: 'planned' };
  const block = f.hostAuth.timetable.create(planned, 'Mac').block;
  await assert.rejects(f.host.remove(f.partId), error => error.status === 409 && /수동 예약/.test(error.message), 'without force: the block keeps the device');
  f.clock.t += 4 * MIN;f.hostAuth.localScheduler.tick();
  await f.host.remove(f.partId, { force: true });
  const stored = f.hostAuth.localScheduler.snapshot().blocks.find(b => b.id === block.id);
  assert.deepEqual([stored.status, stored.cancelledAt], ['cancelled', f.clock.t]);
  assert.ok(f.hostStore.events(0, 1000).some(e => e.kind === 'timetable.block.cancelled' && e.data.blockId === block.id && e.data.reason === 'device-removed'));
});

test('the snapshot a device receives leaves out hardware records of removed devices', async t => {
  const f = await forceFixture(t);
  const before = await f.deviceCall({ action: 'snapshot' });
  assert.ok(before.resources.some(r => r.id === f.shared.id));
  f.hostAuth.localScheduler.change(state => { state.resources.find(r => r.id === f.shared.id).removedAt = f.clock.t; });
  const after = await f.deviceCall({ action: 'snapshot' });
  assert.equal(after.resources.some(r => r.id === f.shared.id), false, 'the removed record is not sent');
  assert.ok(after.resources.some(r => r.id === f.own.id), 'other records are');
});

test('force removal is refused for an online device, for a device that talked to the host in the last three minutes, and while the host has only just started', async t => {
  const f = await forceFixture(t);
  await f.reserve('r-open', f.own.id);
  f.clock.t += 4 * MIN;f.hostAuth.localScheduler.tick();
  f.hostAuth.localScheduler.setOnline(f.wsl, f.own.id, true);                    // hardware online
  await assert.rejects(f.host.remove(f.partId, { force: true }), error => error.status === 409 && /온라인/.test(error.message));
  f.clock.t += MIN;f.hostAuth.localScheduler.tick();                              // 45 s later: offline again
  await f.deviceCall({ action: 'identity' });                                    // any authenticated request counts as contact (hardware stays offline)
  f.clock.t += 2 * MIN;
  assert.equal(f.resourceHost.lastContact(f.partId) !== null, true);
  await assert.rejects(f.host.remove(f.partId, { force: true }), error => error.status === 409 && /최근 3분 안에/.test(error.message), 'two minutes of silence are not enough');
  f.clock.t += 2 * MIN;                                                           // now four minutes without contact
  const uptime = f.resourceHost.startedAt;f.resourceHost.startedAt = f.clock.t - 60000;
  await assert.rejects(f.host.remove(f.partId, { force: true }), error => error.status === 409 && /방금 시작/.test(error.message), 'a host up for one minute cannot judge');
  f.resourceHost.startedAt = null;
  const stopped = error => error.status === 409 && /예약 서버가 꺼져 있어/.test(error.message);
  await assert.rejects(f.host.remove(f.partId, { force: true }), stopped, 'a reservation server that is not running cannot judge');
  f.resourceHost.startedAt = uptime;
  assert.equal(f.host.status().devices.length, 1, 'nothing was removed by the refused attempts');
  await f.host.remove(f.partId, { force: true });
  assert.equal(f.host.status().devices.length, 0, 'four minutes without contact, offline, host up long enough: allowed');
});

test('join/open without a port reuses the last opened port and only then falls back to 4321, and a failed bind makes open fail', async t => {
  const d = await devices(t), first = await d.host.open({ port: 0 });
  const port = new URL(first.joinUrl).port;
  await d.host.close();
  const again = await d.host.open({});
  assert.equal(new URL(again.joinUrl).port, port, 'the last opened port is reused');
  const probe = await new Promise((resolve, reject) => { const socket = net.connect(Number(port), '127.0.0.1', () => { socket.destroy(); resolve(true); }); socket.on('error', reject); });
  assert.equal(probe, true, 'open answered 200 only with a real listener behind it');
  await d.host.close();
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  await assert.rejects(d.host.open({ port: blocker.address().port }), 'a bind failure is an error, not a silent success');
  assert.equal(d.host.status().open, false);
});

test('a shared hardware record keeps the same resource id when its device is removed and joins again, and other devices get other ids', async t => {
  const { sharedResourceId } = await import('../src/hardware/shared-hardware.js');
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  const first = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  assert.equal(first.id, sharedResourceId(d.partId, 'GPU-3080'));
  assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'UUID shaped');
  assert.notEqual(sharedResourceId(randomUUID(), 'GPU-3080'), first.id, 'the same localId on another device is another resource');
  assert.notEqual(sharedResourceId(d.partId, 'GPU-other'), first.id);
  await d.host.remove(d.partId);
  assert.equal(d.hostHardware().some(r => r.nodeId === d.partId && r.shared === true), false);
  await d.partAuth.pump();
  await d.client.reset();
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));
  await pause();
  await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await pause();
  assert.equal((await d.client.poll()).phase, 'joined');
  const again = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  assert.equal(again.id, first.id, 'the same id after the rejoin');
});

test('removing a device keeps its hardware record out of sight, and joining again restores the same record with its baseline and presence history', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  const record = () => d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  d.hostAuth.sharedHardware.observe(d.partId, [{ localId: 'GPU-3080', usedMemoryBytes: 1 * GIB, utilizationPercent: 4 }]);
  const baseline = record().baseline;
  assert.ok(baseline, 'the first observation became the baseline');
  d.clock.t += 2 * MIN;
  d.hostAuth.localScheduler.tick();
  assert.deepEqual(record().presence.map(p => p.state), ['offline']);
  await d.host.remove(d.partId);
  assert.equal(record().shared, false);
  assert.equal(record().online, false);
  assert.ok(record().removedAt, 'the record stays, marked as removed');
  assert.equal(d.hostAuth.sharedHardware.list().some(r => r.nodeId === d.partId), false, 'not in the shared list');
  assert.equal(Timetable.view(d.hostAuth.scheduler.snapshot(), d.clock.t).hardware.some(r => r.nodeId === d.partId), false, 'not on the timetable');
  const asker = { kind: 'agent', nodeId: d.hostId, sessionId: 'host-agent-x' };
  const plan = { requestId: 'late', resourceId: record().id, taskId: 't', purpose: 'x', startAt: d.clock.t, durationMs: 5 * MIN };
  assert.throws(() => d.hostAuth.localScheduler.reserve(asker, plan), error => error.status === 404, 'a removed record takes no new reservation');
  assert.throws(() => d.hostAuth.sharedHardware.share(record().id, true, 'host'), error => error.status === 404, 'a removed record cannot be shared again');
  const window = { resourceId: record().id, startAt: d.clock.t + MIN, endAt: d.clock.t + 2 * MIN, purpose: 'x' };
  assert.throws(() => d.hostAuth.timetable.create(window, 'Mac'), error => error.status === 404, 'nor given a manual reservation');
  await d.partAuth.pump();
  await d.client.reset();
  await new Promise(resolve => setTimeout(resolve, 250));
  await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal((await d.client.poll()).phase, 'joined');
  assert.equal(record().removedAt, undefined);
  assert.equal(record().shared, true);
  assert.equal(d.hostAuth.sharedHardware.list().find(r => r.nodeId === d.partId).status, 'pending-online');
  await d.partAuth.pump();
  assert.equal(d.hostAuth.sharedHardware.list().find(r => r.nodeId === d.partId).status, 'online');
  assert.deepEqual(record().baseline, baseline, 'the baseline carried over');
  assert.deepEqual(record().presence.map(p => p.state), ['offline', 'online'], 'the presence history carried over');
});

test('a hub snapshot that arrives after the unjoin is not stored, so the next join is not blocked by an old open reservation', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  await d.partAuth.pump();
  const { connection } = await d.agentConnection(agent.nativeId);
  const gpu = d.hostHardware().find(r => r.localId === 'GPU-3080' && r.nodeId === d.partId);
  await resourceRequest(connection, { action: 'reserve', reservation: {
    requestId: 'late-snap', resourceId: gpu.id, taskId: 'task-snap', purpose: 'train', startAt: d.clock.t, durationMs: 30 * MIN, mode: 'honor' } });
  let release;const gate = new Promise(resolve => { release = resolve; });
  const real = d.partAuth.request;
  d.partAuth.request = async (conn, input) => {
    const result = await real(conn, input);
    if (input.action === 'snapshot') await gate;               // the snapshot with the open reservation comes back late
    return result;
  };
  const late = d.partAuth.pump();
  await new Promise(resolve => setTimeout(resolve, 100));
  d.partAuth.disconnect();                                      // the unjoin runs in the meantime
  release();await late;
  d.partAuth.request = real;
  assert.deepEqual(d.partAuth.state().snapshot.reservations, [], 'the old hub state was not written back');
  assert.equal(d.partAuth.state().hubId, null);
  assert.doesNotThrow(() => d.partAuth.configure({ enabled: true, hostNodeId: d.hostId }), 'the next join is not refused with 409');
});

test('only this device\'s open reservations block a change of the hub setting, and force skips the check only after three minutes without the host', async t => {
  const d = await agentOnParticipant(t);
  await d.partAuth.pump();
  d.partAuth.now = () => d.clock.t;
  const put = reservations => d.partAuth.change(s => { s.snapshot = { ...s.snapshot, reservations }; });
  put([{ id: 'x', nodeId: 'another-device', status: 'reserved' }]);
  assert.doesNotThrow(() => d.partAuth.configure({ enabled: true, hostNodeId: d.hostId }), 'a reservation of another device is none of its business');
  put([{ id: 'y', nodeId: d.partId, status: 'reserved' }]);
  assert.throws(() => d.partAuth.configure({ enabled: false }), error => error.status === 409);
  assert.throws(() => d.partAuth.configure({ enabled: false }, { force: true }), error => error.status === 409, 'force alone is not enough while the host answers');
  d.partAuth.failingSince = d.clock.t - 4 * MIN;
  assert.doesNotThrow(() => d.partAuth.configure({ enabled: false }, { force: true }), 'after three minutes without the host force is allowed');
});

test('a failing step at startup is recorded and shown but never throws, so the server can still start', async t => {
  const d = await agentOnParticipant(t);
  await d.client.write(d.client.file, { phase: 'unjoining', hostNodeId: d.hostId, startedAt: d.clock.t });
  d.client.unjoin = async () => { throw new Error('disk full'); };
  await assert.doesNotReject(d.client.startupRecover());
  const status = await d.client.status();
  assert.match(status.reason, /시작 때 합류 정리를 끝내지 못했습니다\(resume\).*disk full/);
  assert.ok(d.partStore.events(0, 500).some(e => e.kind === 'device.join.resume_failed' && e.data.step === 'resume'));
});

test('the startup failure reason shows while its phase lasts and disappears when the phase changes or the step succeeds', async t => {
  const d = await agentOnParticipant(t);
  const stuck = () => d.client.write(d.client.file, { phase: 'unjoining', hostNodeId: d.hostId, startedAt: d.clock.t });
  await stuck();
  d.client.unjoin = async () => { throw new Error('disk full'); };
  await d.client.startupRecover();
  assert.match((await d.client.status()).reason, /disk full/);
  await d.client.clearJoinFiles();                                 // the phase changes without another startup run
  assert.equal((await d.client.status()).reason, null, 'the failure no longer shows after the phase changed');
  await stuck();
  await d.client.startupRecover();
  assert.match((await d.client.status()).reason, /disk full/);
  delete d.client.unjoin;
  await d.client.startupRecover();
  assert.equal((await d.client.status()).reason, null, 'a successful rerun clears the failure');
});

test('an agent credential that arrives after the unjoin is not written, so no orphan credential file is left', async t => {
  const d = await agentOnParticipant(t), agent = d.session(1);
  const real = d.partAuth.request;
  let release;const gate = new Promise(resolve => { release = resolve; });
  d.partAuth.request = async (conn, input) => {
    const result = await real(conn, input);
    if (input.action === 'agent-credential') await gate;       // the issued credential comes back late
    return result;
  };
  const late = d.partAuth.pump();
  await new Promise(resolve => setTimeout(resolve, 150));
  d.partAuth.disconnect();                                      // the unjoin runs in the meantime
  release();await late;
  d.partAuth.request = real;
  const file = path.join(d.partDir, `resource-agent-${agent.nativeId}.json`);
  await assert.rejects(stat(file), { code: 'ENOENT' }, 'no credential file was written');
  assert.equal(d.partStore.events(0, 500).some(e => e.kind === 'device.agent_credential.received'), false);
});

test('a poll that fails late, after a reset and a new join, does not overwrite the new waiting state', async t => {
  const d = await joined(t);
  const old = await d.client.read();
  await d.client.write(d.client.file, { ...old, expiresAt: d.clock.t - 1 });       // the old request is past its time, so a failed poll would mark it expired
  let fail;const gate = new Promise((resolve, reject) => { fail = () => reject(new Error('late failure')); });
  const real = d.client.request;
  d.client.request = () => gate;
  const late = d.client.poll();
  await new Promise(resolve => setTimeout(resolve, 50));
  await d.host.reject(d.request.id);
  await d.client.reset();
  d.client.request = real;
  await new Promise(resolve => setTimeout(resolve, 250));
  const second = await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  assert.equal(second.phase, 'waiting');
  fail();await late;
  const after = await d.client.status();
  assert.equal(after.phase, 'waiting', 'the late failure of the old poll was ignored');
  assert.equal(after.requestId, second.requestId);
});

async function rejoin(d) {
  const pause = () => new Promise(resolve => setTimeout(resolve, 250));
  await pause();
  await d.client.start({ url: d.opened.joinUrl, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  await d.host.approve(d.host.status().requests.find(q => q.status === 'pending').id);
  await pause();
  return d.client.poll();
}

test('resetting with open work needs force after three minutes without the host: goals are blocked and an event records the counts', async t => {
  const f = await forceFixture(t);
  await f.reserve('r-own-gpu', f.own.id);
  await f.partAuth.pump();                                       // the participant's copy of the hub snapshot lists the reservation
  f.partStore.put('runs', { id: randomUUID(), cwd: f.dir, goal: 'g', status: 'ready', requiresReservation: true, sessionId: 'x', version: 1, limits: { iterations: 3 }, criteria: [] });
  f.partAuth.now = () => f.clock.t;
  f.partAuth.request = async () => { throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); };
  await f.partAuth.pump();f.clock.t += 4 * MIN;await f.partAuth.pump();
  assert.ok((await f.client.status()).unreachableSince);
  await assert.rejects(f.client.reset(), error => error.status === 409 && /열린 예약 1건, 끝나지 않은 목표 1건/.test(error.message));
  assert.equal((await f.client.status()).phase, 'joined', 'nothing happened');
  assert.equal((await f.client.reset({ force: true })).phase, 'idle');
  const event = f.partStore.events(0, 500).find(e => e.kind === 'device.join.reset_forced');
  assert.deepEqual([event.data.reservations, event.data.runs], [1, 1]);
  const run = f.partStore.all('runs').find(r => r.goal === 'g');
  assert.equal(run.status, 'blocked');assert.match(run.reason, /강제로 지워/);
});

test('after a forced reset the host\'s forced removal frees the reservations and the device can join again and get its agent credential back', async t => {
  const f = await forceFixture(t);
  const remote = await f.reserve('r-host-gpu', f.shared.id), onOwn = await f.reserve('r-own-gpu', f.own.id);
  await resourceRequest(f.connection, { action: 'start', reservationId: remote.id, executionId: 'exec-remote' });
  await resourceRequest(f.connection, { action: 'start', reservationId: onOwn.id, executionId: 'exec-own' });
  await f.partAuth.pump();
  f.partAuth.now = () => f.clock.t;
  const real = f.partAuth.request;
  f.partAuth.request = async () => { throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); };
  await f.partAuth.pump();f.clock.t += 4 * MIN;f.hostAuth.localScheduler.tick();await f.partAuth.pump();
  await f.client.reset({ force: true });                         // the participant lost its host for good
  await f.host.remove(f.partId, { force: true });                // the host frees what the participant left behind
  assert.equal(f.by('r-own-gpu').status, 'failed');assert.equal(f.by('r-host-gpu').status, 'uncertain');
  f.partAuth.request = real;
  assert.equal((await rejoin(f)).phase, 'joined');
  await f.partAuth.pump();
  assert.ok((await f.agentConnection(f.agent.nativeId)).file.token, 'the agent got a fresh credential after the forced reset and rejoin');
  const manifest = JSON.parse(await readFile(path.join(f.partDir, 'resource-agent-connections.json'), 'utf8'));
  assert.ok(manifest.agents[`device:${f.partId}`], 'the device credential is back');
});

test('when the host removes an offline device first, the participant notices, resets without the open-work check and joins again', async t => {
  const f = await forceFixture(t);
  await f.reserve('r-own-gpu', f.own.id);
  await f.partAuth.pump();
  f.partAuth.now = () => f.clock.t;
  f.clock.t += 4 * MIN;f.hostAuth.localScheduler.tick();         // silent: offline for the host
  await f.host.remove(f.partId, { force: true });
  await f.partAuth.pump();                                       // the old device credential answers 401
  assert.equal((await f.client.status()).phase, 'removed');
  assert.equal((await f.client.reset()).phase, 'idle', 'a removed device resets even though it still shows an old reservation');
  assert.equal((await rejoin(f)).phase, 'joined');
  await f.partAuth.pump();
  assert.ok((await f.agentConnection(f.agent.nativeId)).file.token, 'the agent got a fresh credential');
});

test('a poll that was waiting for the host when the participant reset does not bring the join back to life', async t => {
  const d = await joined(t);
  let release;const gate = new Promise(resolve => { release = resolve; });
  const realRequest = d.client.request;
  d.client.request = async (...args) => { const result = await realRequest(...args); await gate; return result; };
  await d.host.approve(d.request.id);
  const late = d.client.poll();                                  // the approved response is on its way but held back
  await new Promise(resolve => setTimeout(resolve, 100));
  await d.client.reset();                                        // the user cancels the waiting join meanwhile
  release();
  const result = await late;
  assert.equal(result.phase, 'idle', 'the late answer is discarded');
  assert.equal(d.partAuth.config().enabled, false);
});

test('without a port and without a last port, join/open falls back to 4321 (skipped when that port is taken on this machine)', async t => {
  const d = await devices(t);
  assert.equal(d.host.state().lastPort, undefined);
  let opened;
  try { opened = await d.host.open({}); } catch (error) { if (error.code === 'EADDRINUSE') return t.skip('4321 is in use here'); throw error; }
  assert.equal(new URL(opened.joinUrl).port, '4321');
  assert.equal(d.host.state().lastPort, 4321);
});

test('WO-5 discovery: the host advertises only while the window is open, under the chosen name (never the OS host name); failures never block it', async t => {
  const d = await devices(t), calls = [];
  d.host.advertiser = { start: async service => { calls.push(['start', service]); }, stop: async () => { calls.push(['stop']); } };
  const opened = await d.host.open({ port: 0 });
  assert.equal(calls.length, 1);
  const service = calls[0][1];
  assert.deepEqual([service.name, service.port, service.address], ['Mac host', Number(new URL(opened.joinUrl).port), '127.0.0.1']);
  assert.equal('nodeId' in service, false, 'the node id is not even handed to the advertiser');
  assert.equal(service.fingerprint, d.resourceHost.fingerprint);
  await d.host.close();
  assert.deepEqual(calls.map(c => c[0]), ['start', 'stop'], 'closing the window says goodbye');
  d.hostStore.put('meta', { id: 'node', nodeId: d.hostId, name: os.hostname() });      // 이름을 따로 정하지 않아 OS 호스트명 그대로인 경우
  d.hostObserver.node.name = os.hostname();
  await d.host.open({ port: 0 });
  assert.equal(calls.at(-1)[1].name, null, 'the OS host name is not announced on the LAN');
  await d.host.close();
  for (const variant of [os.hostname().toUpperCase(), `${os.hostname().replace(/\.local$/i, '')}.local`, ` ${os.hostname()} `]) {
    d.hostObserver.node.name = variant;
    await d.host.open({ port: 0 });
    assert.equal(calls.at(-1)[1].name, null, `the OS host name in another spelling is not announced either (${variant.trim().length} chars)`);
    await d.host.close();
  }
  d.host.advertiser = { start: async () => { throw new Error('socket'); }, stop: async () => { throw new Error('socket'); } };
  assert.ok((await d.host.open({ port: 0 })).open, 'the window opens although advertising failed');
  await d.host.close();
});

test('WO-5 discovery: a participant merges mDNS and Tailscale candidates once per address, at most sixteen, and a failing source is silent', async t => {
  const d = await devices(t);
  const item = (address, source, port = 4321) => ({ address, port, name: source === 'lan' ? '작업실 Mac' : null, fingerprint8: 'abcd1234', source });
  const found = await d.client.discover({ interfaces: {}, browse: async () => [item('10.0.0.5', 'lan'), item('10.0.0.6', 'lan')],
    peers: async () => ['10.0.0.5', '100.101.0.9'], probe: async () => ({ fingerprint: 'ab'.repeat(32) }) });
  assert.deepEqual(found.found.map(x => `${x.address}:${x.source}`), ['10.0.0.5:lan', '10.0.0.6:lan', '100.101.0.9:tailscale'],
    'the same address and port appears once, the mDNS entry (with the name) wins');
  const crowd = Array.from({ length: 30 }, (_, i) => item(`10.0.1.${i + 1}`, 'lan'));
  const many = await d.client.discover({ interfaces: {}, browse: async () => crowd, peers: async () => [] });
  assert.equal(many.found.length, 16);
  const silent = await d.client.discover({ interfaces: {}, browse: async () => { throw new Error('x'); }, peers: async () => { throw new Error('y'); } });
  assert.deepEqual(silent, { found: [] });
});

test('WO-5 remembered devices (host): a removed device is remembered by name and time, can be invited again, the request is marked', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  await d.client.poll();
  assert.deepEqual(d.host.status().removed, []);
  d.clock.t += 1000;
  await d.host.remove(d.partId);
  const after = d.host.status();
  assert.deepEqual(after.removed.map(x => [x.nodeId, x.name]), [[d.partId, 'WSL PC']]);
  assert.deepEqual(Object.keys(after.removed[0]).sort(), ['name', 'nodeId', 'removedAt'], 'no credential, key or address is remembered');
  assert.equal(after.removed[0].removedAt, d.clock.t);
  await assert.rejects(d.host.invite('unknown-node'), error => error.status === 404);
  const invited = await d.host.invite(d.partId);
  assert.deepEqual(invited.invited, { nodeId: d.partId, name: 'WSL PC' });
  assert.equal(invited.open, true, 'inviting opens the join window (it stays open when it already is)');
  await d.partAuth.pump();
  await d.client.status();
  assert.equal((await d.client.reset()).phase, 'idle');
  await new Promise(resolve => setTimeout(resolve, 250));      // 참가 창은 같은 주소에서 200ms에 한 번만 받는다
  const url = d.host.status().joinUrl;
  await d.client.start({ url, fingerprint: d.opened.fingerprint, name: 'WSL PC', shared: ['GPU-3080'] });
  const request = d.host.status().requests.find(q => q.status === 'pending');
  assert.equal(request.invited, true, 'the request of the invited device is marked');
  const approved = await d.host.approve(request.id);
  assert.equal(approved.status, 'approved');
  assert.deepEqual(d.host.status().removed, [], 'rejoining clears the removed-device memory');
  assert.deepEqual(d.host.status().devices.map(x => x.nodeId), [d.partId]);
});

test('WO-5 remembered devices (host): forget, the 20 device cap, last contact, and a closed window ends the invitation', async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  await d.host.remove(d.partId);
  assert.deepEqual((await d.host.forgetRemoved(d.partId)).removed, []);
  assert.throws(() => d.host.forgetRemoved(d.partId), error => error.status === 404);
  const state = d.host.state();
  state.removed = Array.from({ length: 25 }, (_, i) => ({ nodeId: `n${i}`, name: `기기 ${i}`, removedAt: i }));
  d.host.save(state);
  const second = await joined(t);      // 다른 호스트: 제한은 remove 때 적용된다
  await second.host.approve(second.request.id);
  const seeded = second.host.state();
  seeded.removed = state.removed;
  second.host.save(seeded);
  await second.host.remove(second.partId);
  assert.equal(second.host.status().removed.length, 20, 'only the latest 20 are kept');
  assert.equal(second.host.status().removed[0].nodeId, second.partId, 'newest first');
  const third = await joined(t);
  await third.host.approve(third.request.id);
  assert.equal(third.host.status().devices[0].lastContact, null, 'before any contact there is nothing to show');
  assert.equal((await third.client.poll()).phase, 'joined');
  await third.partAuth.pump();
  assert.ok(third.host.status().devices[0].lastContact > 0, 'the host knows when it last heard from the device');
  await third.host.remove(third.partId);
  await third.host.invite(third.partId);
  await third.host.close();
  assert.equal(third.host.status().invited, null, 'once the window is closed nobody is invited any more');
});

const makeEngine = t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  return engine;
};
const joinedParticipant = async t => {
  const d = await joined(t);
  await d.host.approve(d.request.id);
  assert.equal((await d.client.poll()).phase, 'joined');
  return d;
};

test('WO-5 auto reconnect: healthy resets the count, broken is retried each tick, five failed ticks in a row raise a decision item', async t => {
  const d = await joinedParticipant(t), engine = makeEngine(t), services = { join: { client: d.client, host: d.host } };
  let attempts = 0, broken = false;
  d.client.needsReconnect = async () => broken;      // 이 시험의 연결 상태는 시험이 정한다
  d.client.reconnectObservation = async () => { attempts++; throw new Error('host unreachable'); };
  assert.equal(await d.client.autoReconnect(), false, 'nothing to do while the connection is healthy');
  assert.equal(attempts, 0);
  assert.equal(d.client.reconnectNotice(), null);
  broken = true;
  const minute = async () => {
    d.clock.t += 60000;      // 실제 타이머는 1분마다 한 번 돈다
    return d.client.autoReconnect();
  };
  for (let tick = 1; tick <= 5; tick++) {
    await minute();
    assert.equal(attempts, tick, 'one attempt per tick');
    assert.equal(d.client.reconnectNotice(), null, `after ${tick} ticks nobody is bothered yet (failures counted: ${d.client.reconnect.failures})`);
  }
  await minute();
  assert.equal(attempts, 6);
  const notice = d.client.reconnectNotice();
  assert.deepEqual([notice.failures, notice.hostNodeId], [5, d.hostId]);
  const item = engine.decisions(services).items.find(i => i.kind === 'reconnect');
  assert.match(item.id, new RegExp(`^reconnect:${d.hostId}:`));
  assert.deepEqual(item.options.map(o => o.id), ['retry']);
  assert.match(item.detail, /주관 기기에 \d+분째 다시 연결하지 못했습니다/);
  assert.equal(item.here, true);
  // 결정함 "다시 연결": 실패하면 오류를 내고 알림은 남고, 성공하면 센 횟수와 알림이 사라진다.
  await assert.rejects(engine.answerDecision({ id: item.id, option: 'retry' }, services), /host unreachable/);
  assert.notEqual(d.client.reconnectNotice(), null, 'a failed manual retry keeps the notice');
  d.client.reconnectObservation = async () => ({ phase: 'joined' });
  await engine.answerDecision({ id: item.id, option: 'retry' }, { ...services, actor: PUBLIC_ACTOR });      // 이미 합류해 받은 연결 정보를 다시 쓸 뿐이라 외부 주소에서도 답할 수 있다
  assert.equal(d.client.reconnectNotice(), null);
  assert.equal(engine.decisions(services).items.some(i => i.kind === 'reconnect'), false);
  assert.deepEqual([d.client.reconnect.failures, d.client.reconnect.since], [0, null]);
});

test('WO-5 auto reconnect: a recovered connection clears the count, start retries once, the timer is stoppable and the notice names no secret', async t => {
  const d = await joinedParticipant(t), engine = makeEngine(t);
  let attempts = 0, broken = true;
  d.client.needsReconnect = async () => broken;
  d.client.reconnectObservation = async () => { attempts++; throw new Error('down'); };
  for (let i = 0; i < 7; i++) {
    d.clock.t += 60000;
    await d.client.autoReconnect();
  }
  assert.equal(d.client.reconnect.failures, 5, 'the first attempt is no failure yet, each later one that finds it still broken is; minute seven backs off');
  const text = JSON.stringify(engine.decisions({ join: { client: d.client, host: d.host } }).items.find(i => i.kind === 'reconnect'));
  assert.equal(/token|privateKey|fingerprint|https:/i.test(text), false, 'the item carries no address, key or token');
  broken = false;      // 연결이 다른 경로로 돌아왔다
  assert.equal(await d.client.autoReconnect(), false);
  assert.deepEqual([d.client.reconnect.failures, d.client.reconnect.attempted, d.client.reconnect.host], [0, false, null]);
  assert.equal(d.client.reconnectNotice(), null);
  broken = true;
  const before = attempts;
  await d.client.startupReconnect();
  assert.equal(attempts, before + 1, 'at start a broken connection is retried right away');
  d.client.startAutoReconnect({ intervalMs: 20 });
  assert.ok(d.client.reconnectTimer);
  assert.equal(d.client.reconnectTimer.hasRef(), false, 'the timer never keeps the process alive');
  d.client.stopAutoReconnect();
  assert.equal(d.client.reconnectTimer, null);
  const idle = await joinedParticipant(t);
  idle.client.needsReconnect = JoinClient.prototype.needsReconnect;      // 합류하지 않은 기기는 실제 판정에서 아무것도 하지 않는다
  await idle.client.write(idle.client.file, { phase: 'idle' });
  assert.equal(await idle.client.needsReconnect({ phase: 'idle' }), false);
  assert.equal(await idle.client.autoReconnect(), false);
});

test('WO-5 auto reconnect: what counts as a broken connection (failed mark, peer error, stale peer, host not reachable) and what does not', async () => {
  const make = ({ peer = null, unreachable = null } = {}) => ({ observer: { status: () => ({ peers: peer ? [{ id: 'h', ...peer }] : [] }) },
    authority: { unreachableSince: () => unreachable }, observationPeer: JoinClient.prototype.observationPeer });
  const needs = (state, options) => JoinClient.prototype.needsReconnect.call(make(options), state);
  const joinedState = { phase: 'joined', hostNodeId: 'h', observation: 'connected' };
  assert.equal(await needs(joinedState, { peer: { receivedAt: 1 } }), false, 'a healthy connection');
  assert.equal(await needs({ ...joinedState, observation: 'failed' }, { peer: { receivedAt: 1 } }), true, 'marked failed');
  assert.equal(await needs(joinedState, { peer: { lastError: 'x' } }), true, 'the peer reports an error');
  assert.equal(await needs(joinedState, { peer: { stale: true } }), true, 'stale state');
  assert.equal(await needs(joinedState, { peer: { receivedAt: 1 }, unreachable: 5 }), true, 'the reservation server cannot be reached');
  assert.equal(await needs({ ...joinedState, phase: 'waiting' }, { peer: { lastError: 'x' } }), false, 'only a joined device reconnects');
  assert.equal(await needs({ phase: 'joined', hostNodeId: null }, {}), false);
});

test('WO-5 auto reconnect: the server start runs the first retry through startupRecover, and a re-invited device is named in its join decision', async t => {
  const d = await joinedParticipant(t), calls = [];
  d.client.autoReconnect = async options => { calls.push(options); return false; };
  await d.client.startupRecover();
  assert.deepEqual(calls, [{ force: true }], 'one forced retry at start');
  const items = decisionItems({ runs: [], deliveries: [], sessions: [], elapsed: () => 0, now: 1,
    joinRequests: [{ id: 'a', name: 'WSL PC', invited: true }, { id: 'b', name: '새 기기', invited: false }] }).items;
  assert.match(items.find(i => i.requestId === 'a').detail, /내보냈던 기기와 같은 기기 ID로 요청했습니다\. 양쪽 코드가 같을 때만 승인하세요\./);
  assert.doesNotMatch(items.find(i => i.requestId === 'b').detail, /다시 초대/);
});

test('WO-5 auto reconnect: a tick skips while an attempt runs, and a manual retry waits for that attempt first', async t => {
  const d = await joinedParticipant(t);
  let release, running = 0, peak = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const order = [];
  d.client.needsReconnect = async () => true;
  d.client.reconnectObservation = async () => {
    running++;
    peak = Math.max(peak, running);
    order.push('start');
    if (order.length === 1) await gate;
    order.push('end');
    running--;
  };
  const tick = d.client.autoReconnect();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await d.client.autoReconnect(), false, 'a second tick during an attempt is skipped');
  const retry = d.client.retryNow();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, ['start'], 'the manual retry has not started: it waits for the running attempt');
  release();
  await tick;
  await retry;
  assert.deepEqual(order, ['start', 'end', 'start', 'end']);
  assert.equal(peak, 1, 'never two attempts at once');
  assert.equal(d.client.reconnecting, null);
  assert.equal(d.client.reconnect.failures, 0, 'the manual retry succeeded');
});

test('WO-5 auto reconnect: several manual retries at once run one after the other, never together', async t => {
  const d = await joinedParticipant(t);
  let running = 0, peak = 0, started = 0;
  const releases = [];
  d.client.reconnectObservation = async () => {
    running++;
    peak = Math.max(peak, running);
    started++;
    await new Promise(resolve => releases.push(resolve));
    running--;
  };
  const calls = [d.client.retryNow(), d.client.retryNow(), d.client.retryNow()];
  for (let i = 0; i < 3; i++) {
    for (let waited = 0; waited < 5000 && started < i + 1; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));      // 부하가 큰 컴퓨터에서 20ms로는 시작 전일 수 있다
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(started, i + 1, `attempt ${i + 1} starts only after the previous one ended`);
    assert.equal(running, 1);
    releases[i]();
  }
  await Promise.all(calls);
  assert.equal(peak, 1);
  assert.equal(d.client.reconnecting, null);
});

test('WO-5 auto reconnect: after five failures attempts slow down (2, then at most 5 minutes) and a recovery goes back to every minute', async t => {
  const d = await joinedParticipant(t);
  let attempts = 0, broken = true;
  d.client.needsReconnect = async () => broken;
  d.client.reconnectObservation = async () => { attempts++; throw new Error('down'); };
  const delays = [0, 4, 5, 6, 7, 99].map(reconnectDelay);
  assert.deepEqual(delays, [60000, 60000, 120000, 120000, 300000, 300000]);
  const tick = async minutes => {
    d.clock.t += minutes * 60000;
    await d.client.autoReconnect();
  };
  await d.client.autoReconnect();      // 시도 1
  for (let minute = 2; minute <= 6; minute++) await tick(1);      // 시도 2~6: 1분 간격, 6번째 시도 뒤 실패 5회
  assert.equal(attempts, 6);
  assert.equal(d.client.reconnect.failures, 5);
  await tick(1);
  assert.equal(attempts, 6, 'one minute later is too soon: the interval is two minutes now');
  await tick(1);
  assert.equal(attempts, 7, 'two minutes after the last attempt it tries again');
  assert.equal(d.client.reconnect.failures, 6);
  await tick(2);
  assert.equal(attempts, 8);
  assert.equal(d.client.reconnect.failures, 7);
  await tick(4);
  assert.equal(attempts, 8, 'from the seventh failure on the interval is five minutes');
  await tick(1);
  assert.equal(attempts, 9);
  for (let i = 0; i < 4; i++) await tick(5);
  assert.equal(attempts, 13, 'never slower than every five minutes');
  broken = false;      // 회복(정상 판정)하면 간격이 1분으로 돌아간다
  await tick(1);
  assert.deepEqual([d.client.reconnect.failures, d.client.reconnect.nextAt], [0, 0]);
  broken = true;
  const before = attempts;
  await tick(1);
  await tick(1);
  assert.equal(attempts, before + 2, 'attempts are every minute again');
  await d.client.autoReconnect({ force: true });
  assert.equal(attempts, before + 3, 'a forced attempt ignores the interval');
});

// 행 캐시(6번) 사고 재발 방지: 읽기 범위(summary와 같은 방식) 안에서 합류 요청이 있는 호스트의 결정 목록이 join 출처 오류 없이 만들어지고, 합류 요청 항목이 보인다.
test('decisions inside a read scope (the summary path) build the join source for a pending join request without errors, even with warm cached tables', async t => {
  const d = await joined(t);
  const engine = new Engine(d.hostStore);
  t.after(async () => { try { await engine.shutdown(); } catch { /* 저장소가 먼저 닫혔다 */ } });
  d.hostStore.all('meta');d.hostStore.peekAll('meta');      // 캐시를 먼저 데운다
  const list = d.hostStore.readScope(() => engine.decisions({ join: { host: d.host, client: d.client }, observer: d.hostObserver }));
  assert.deepEqual(list.errors, [], 'no source failed');
  assert.ok(list.items.some(i => i.kind === 'join'), 'the pending join request is listed');
  // 한 번 더(캐시가 데워진 상태에서 요청이 만료돼 고쳐 쓰는 경로도 지난다)
  d.clock.t += 24 * 3600000 + 1;
  const again = d.hostStore.readScope(() => engine.decisions({ join: { host: d.host, client: d.client }, observer: d.hostObserver }));
  assert.deepEqual(again.errors, []);
});
