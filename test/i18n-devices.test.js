import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEnglish, koreanLeft } from './helpers/i18n-english.js';
import { setLocale } from '../public/i18n/index.js';
import { defaultDeviceName, deviceLead, hardwareLabel, renderChoice, renderClient, renderDiscovery, renderHost, renderNameLine, renderPublicNote,
  renderRemoved } from '../public/views/render-devices.js';
import { FLAG, KIND, PHASE, STATUS, hardwareOptions, renderTimetable, renderTimetableNow, timetableNotice, toEpoch } from '../public/views/render-timetable.js';
import { createPeerRevoke } from '../public/controllers/peer-revoke.js';

// 화면 파일(DOM을 쓰는 것)은 가짜 요소와 가짜 fetch로 그려, 요소에 적힌 글을 모은다.
const elements = new Map();
function element() {
  const el = { value: '', textContent: '', innerHTML: '', hidden: false, checked: false, disabled: false, open: false, required: false, className: '',
    options: [], dataset: {}, style: {}, classList: { toggle() {} } };
  const inner = new Map();
  Object.assign(el, { setAttribute() {}, addEventListener() {}, focus() {}, showModal() {}, close() {}, closest: () => null, querySelectorAll: () => [],
    insertAdjacentHTML(_, html) { el.innerHTML += html; }, querySelector: key => inner.get(key) ?? inner.set(key, element()).get(key) });
  return el;
}
const $ = selector => elements.get(selector) ?? elements.set(selector, element()).get(selector);
const boxes = [];
globalThis.document = { addEventListener() {}, body: element(), activeElement: null, querySelector: $,
  querySelectorAll: selector => (selector === '.peer-project-options' ? boxes : []) };
globalThis.window = { addEventListener() {} };
globalThis.location = { hash: '', pathname: '/', search: '' };
globalThis.sessionStorage = globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
let routes = {};
globalThis.fetch = async url => {
  const hit = routes[url.replace(/^\/api/, '')] ?? {};
  return { ok: !hit.status, status: hit.status ?? 200, json: async () => hit.body ?? hit, headers: { get: () => null } };
};
const screen = () => [...elements.values()].flatMap(el => [el.innerHTML, el.textContent]).join('<i>');
const reset = () => { elements.clear(); boxes.length = 0; };
async function inEnglish(work) { setLocale('en'); try { return await work(); } finally { setLocale('ko'); } }

const NOW = Date.UTC(2026, 9, 17, 3, 0), H = 3600000;
const gpu = { localId: 'GPU-1', id: 'r1', name: 'RTX', kind: 'gpu', details: { memoryBytes: 8 * 1073741824 } };
const parts = [gpu, { localId: 'cpu', name: 'CPU0', kind: 'cpu' }, { localId: 'mem', name: 'RAM', kind: 'memory', details: { capacityBytes: 1073741824 } },
  { localId: 'disk', name: 'SSD', kind: 'storage' }];
const device = (nodeId, extra = {}) => ({ nodeId, name: 'box', joinedAt: NOW, lastContact: null, shared: [], agents: [], ...extra });
const request = (status, extra = {}) => ({ id: status, status, name: 'box', nodeId: 'abcdef123456', publicKeyHash: '12'.repeat(32), expiresAt: NOW, code: '123456', hardware: [], ...extra });
const host = (extra = {}) => ({ hostNodeId: 'h', hostName: 'Mac', prepared: true, open: false, fingerprint: 'ab'.repeat(32), resourceUrl: 'https://x:1', joinUrl: 'https://x:2',
  identity: 'abcd1234', requests: [], devices: [], removed: [], ...extra });
const found = [{ address: '10.0.0.2', port: 4321, fingerprint8: 'abcd1234' }];
const nameViews = [{ name: 'Mac', named: true, defaultName: 'pc' }, { name: '', named: false, defaultName: 'pc' }];

test('host panel: every setup, window, request and device state is English', () => {
  const candidates = [{ address: '100.64.0.1', kind: 'tailscale' }, { address: '10.0.0.1', kind: 'lan' }];
  const observation = [{}, { observation: { lastError: 'down', stale: true, staleAt: NOW, receivedAt: NOW, shareLimit: 'limit' } }, { observation: { receivedAt: NOW } }, { observation: {} }];
  const registry = observation.map((o, i) => ({ nodeId: 'd' + i, ...o }));
  const devices = [device('d0', { agents: [{ agent: 'a' }] }), device('d1', { lastContact: NOW, shared: ['x'], agents: [{ agent: 'a' }, { agent: 'b' }] }), device('d2'), device('d3')];
  const shared = { hardware: ['online', 'offline', 'pending-online'].map(status => ({ nodeId: 'd2', name: 'RTX', status })), candidates: [{ ...gpu, nodeId: 'h', shared: true }] };
  const render = () => [renderHost(host({ prepared: false }), undefined, NOW, [], { candidates }, nameViews[0]),
    renderHost(host({ prepared: false, identity: null }), undefined, NOW, [], { candidates: [candidates[1]] }, nameViews[1]),
    renderHost(host({ prepared: false }), undefined, NOW, [], { candidates: [] }),
    renderHost(host({ open: true, until: NOW + H, invited: { name: 'box' }, requests: [request('pending', { invited: true }), request('pending', { id: 'p2', hardware: parts }),
      request('approved'), request('rejected'), request('expired')], devices, removed: [{ nodeId: 'n', name: 'old', removedAt: NOW }] }), shared, NOW, registry, null, nameViews[0]),
    renderHost(host(), undefined, NOW, [], null, nameViews[0], true), renderRemoved([{ nodeId: 'n', name: 'old', removedAt: NOW }]), ...parts.map(hardwareLabel)].join('\n');
  assertEnglish(render, /합류한 참여 기기/);
});

test('participant panel, discovery, choice and name line are English', () => {
  const joined = { phase: 'joined', hostName: 'Mac', hostNodeId: 'abcdef123456', url: 'https://x:1', shared: ['GPU-1'], detected: parts };
  const clients = [joined, { ...joined, hostName: '', shared: [], observation: 'ok' }, { ...joined, observation: 'ok', observationPeer: { receivedAt: NOW } },
    { ...joined, observation: 'failed', observationReason: 'down', revokedAgents: [{ agent: 'a' }], unreachableSince: NOW }, { phase: 'joining', reason: 'r' }, { phase: 'unjoining' },
    { phase: 'waiting', code: '123456', url: 'https://x:1', fingerprint: 'ab', expiresAt: NOW, pollError: 'slow' }, { phase: 'idle', detected: [] },
    ...['rejected', 'expired', 'failed', 'removed'].map(phase => ({ phase, reason: 'r.', detected: parts }))];
  const render = () => [...clients.map(c => renderClient(c, { named: false, defaultName: defaultDeviceName('darwin'), discovery: { state: 'done', found, selected: null } })),
    renderClient(clients.at(-1), { readOnly: true }), renderClient(clients[7], { named: true, name: 'x' }), renderDiscovery(), renderDiscovery({ state: 'done', found: [] }),
    renderDiscovery({ state: 'done', found, selected: '10.0.0.2:4321' }), renderChoice(), renderPublicNote(), renderNameLine({ name: 'x', readOnly: true }),
    ...nameViews.map(renderNameLine), defaultDeviceName('linux'), defaultDeviceName('darwin'), ...['untouched', 'host', 'participant'].map(role => deviceLead({ role }))].join('\n');
  assertEnglish(render, /기억된 주관 기기/);
});

test('timetable: every phase, flag, handoff, note and top line is English', () => {
  const entry = (type, phase, extra = {}) => ({ id: phase, type, phase, status: phase, startAt: NOW, endAt: NOW + H, purpose: 'train', by: 'me', mode: null, warnings: [], flags: [], ...extra });
  const row = (entries, extra = {}) => ({ resourceId: 'r1', name: 'RTX', kind: 'gpu', nodeId: 'abcdef123456', status: 'online', entries, ...extra });
  const phases = ['scheduled', 'active', 'waiting', 'ended', 'released', 'cancelled', 'queued', 'reserved', 'granted', 'in_use', 'finishing', 'unconfirmed', 'running', 'uncertain', 'overrun'];
  const codes = ['late_start', 'overlap_next', 'overrun', 'peer_offline', 'agent-reservation-running'];
  const full = { now: NOW, hardware: [row([...phases.map(p => entry('agent', p, { mode: 'honor' })), ...['scheduled', 'active'].map(p => entry('manual', p)),
    entry('agent', 'in_use', { note: 'n', warnings: codes.map(code => ({ code })), handoff: { by: 'user' } }), entry('agent', 'ended', { note: 'n', handoff: { by: 'revoked' } }),
    entry('agent', 'reserved', { handoff: { by: 'agent' } })], { details: { memoryBytes: 1073741824 }, offlineAt: NOW, status: 'offline',
    presence: [{ state: 'online', at: NOW }, { state: 'offline', at: NOW }], unscheduledUse: { since: NOW, usedMemoryBytes: 1073741824, utilizationPercent: 3 },
    baseline: { usedMemoryBytes: null, utilizationPercent: null } }), row([], { status: 'pending-online', kind: 'memory' }), row([], { status: null, kind: 'storage' })] };
  const next = kind => ({ now: NOW, rows: [{ name: 'RTX', state: 'busy', until: NOW + H, waiting: 2 }, { name: 'B', state: 'free', upcomingAt: NOW + H }, { name: 'C', state: 'offline' }],
    next: { kind, hardware: 'RTX', at: NOW + 40 * H } });
  const render = () => [renderTimetable(full, { now: NOW }), renderTimetable(full, { range: 'week', readOnly: true, now: NOW }), renderTimetable({ hardware: [] }, { now: NOW }),
    ...['mine-using', 'mine-waiting', 'mine-scheduled', 'mine-granting', 'mine-offline', 'free', 'busy', 'offline'].map(k => renderTimetableNow(next(k))),
    renderTimetableNow({ empty: true }), hardwareOptions(full), timetableNotice(), ...[PHASE, FLAG, STATUS, KIND].flatMap(table => Object.values(table))].join('\n');
  assertEnglish(render, /시간표에 없는 사용 감지/);
  assert.equal(PHASE.in_use, '사용 중');
  setLocale('en');
  try { assert.throws(() => toEpoch('x'), { message: 'Enter a time.' }); } finally { setLocale('ko'); }
});

test('peer revoke messages are English', () => inEnglish(async () => {
  const notes = [];
  const run = (result, refresh) => createPeerRevoke({ peers: () => [{ id: 'a' }], api: async () => result, refresh, toast: message => notes.push(message) })('a');
  await run({ revoked: true }, async () => {});
  await run({ revoked: true }, async () => { throw new Error('x'); });
  await run({}, async () => {}).catch(error => notes.push(error.message));
  assert.equal(notes.length, 3);
  assert.deepEqual(koreanLeft(notes.join('<i>')), []);
}));

test('devices, observation and timetable screens and their button messages are English', () => inEnglish(async () => {
  const { ui } = await import('../public/ui.js');
  const { renderObservation } = await import('../public/views/observation.js');
  const { refreshDevices, connectFound } = await import('../public/views/devices.js');
  const { refreshTimetable } = await import('../public/views/timetable.js');
  const { devicesClicks } = await import('../public/views/devices-actions.js');
  const { timetableClicks } = await import('../public/views/timetable-actions.js');
  const { provide } = await import('../public/lib/bus.js');
  provide({ refresh: async () => {} });
  const seen = [], collect = label => { const text = screen(); assert.deepEqual(koreanLeft(text), [], label); seen.push(text); };
  const peers = [{ id: 'a', name: 'box', receivedAt: NOW, shareLimit: 's' }, { id: 'b', name: 'old', stale: true }];
  const inventory = { resources: [{ name: 'RTX', kind: 'gpu', details: { memoryBytes: 1073741824, cores: 4 } }, { name: 'CPU0', kind: 'cpu', details: {} }], observations: {} };
  const phases = ['disabled', 'local-ready', 'remote-ready', 'remote-unavailable', 'remote-credentials-required', 'inventory-required', 'odd', null];
  for (const [i, phase] of phases.entries()) {
    reset(); boxes.push(element());
    // 예약 표(render-run-context.js)는 다른 영역이라 비교에서 뺀다.
    ui.resourceDirty = true;
    ui.state = { sessions: [], runs: [], lifecycle: 'running', observation: { node: { id: 'n', name: 'Mac', epoch: 'abcdefgh1' }, peers: i ? peers : [], projects: i ? [{ id: 'p', kind: 'folder', name: 'app', cwd: '/w' }] : [],
      listener: i === 0 ? { enabled: true } : i === 1 ? { saved: true } : {} },
      resources: phase && { phase, nodeId: 'n', config: { hostNodeId: 'gone' }, inventory: { ...inventory, observations: i % 2 ? { gpuInventory: 'observed' } : {} }, scheduler: { reservations: [], resources: [] } } };
    renderObservation();
    elements.delete('#resource-reservations');
    collect(`observation ${phase}`);
    assert.ok(screen().includes('All devices'));
  }
  reset(); ui.state = { resources: { phase: 'local-ready' } };
  routes = { '/join': { host: host(), client: { phase: 'idle', detected: parts } }, '/network/paths': { reservation: { certPath: '/c', keyPath: '/k' }, observation: { certPath: '/c', keyPath: '/k' } } };
  await refreshDevices(); collect('devices'); assert.ok(screen().includes('Booking server certificate /c'));
  ui.discovery = { found: [], selected: null };
  await assert.rejects(connectFound(), { message: 'Pick a host device to connect to first.' });
  ui.discovery = { found, selected: '10.0.0.2:4321' }; routes['/join/probe'] = { fingerprint: 'zz' };
  await assert.rejects(connectFound(), error => /differs/.test(error.message));
  for (const readOnly of [true, false]) {
    reset(); routes = { '/timetable': { readOnly, now: NOW, hardware: [], settings: {} } };
    await refreshTimetable(); collect('timetable'); assert.ok($('#timetable-role').textContent);
  }
  routes = { '/timetable': { readOnly: true, now: NOW, hardware: [], settings: {} }, '/join': { host: host(), client: { phase: 'idle' } }, '/network/paths': { status: 403, body: {} } };
  const press = async (clicks, dataset) => { reset(); await clicks.handle({ dataset, disabled: false }); if ($('#toast').textContent) seen.push($('#toast').textContent); assert.deepEqual(koreanLeft($('#toast').textContent), [], JSON.stringify(dataset)); };
  for (const joinAction of ['invite', 'approve', 'remove', 'force-remove-confirmed', 'reconnect', 'revoke-agent', 'reset-confirmed', 'reset-forced']) await press(devicesClicks, { joinAction, node: 'n' });
  for (const done of [{ fingerprintChanged: true }, { open: true }, {}]) { routes['/join/host-setup'] = done; await press(devicesClicks, { joinAction: 'host-setup' }); assert.match($('#toast').textContent, /host device is on/i); }
  routes['/join/probe'] = { fingerprint: 'ab' };
  await assert.rejects(devicesClicks.handle({ dataset: { joinAction: 'probe' } }), { message: 'Enter the host device address first.' });
  reset(); $('#join-url').value = 'https://x'; await devicesClicks.handle({ dataset: { joinAction: 'probe' } }); collect('probe');
  await press(timetableClicks, { baselineReset: '' });
  await press(timetableClicks, { reservationAction: 'release', id: 'x' });
  for (const blockAction of ['cancel', 'release']) await press(timetableClicks, { blockAction, id: 'x' });
  clearTimeout(ui.toastTimer);
}));
