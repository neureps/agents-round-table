import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderRemoved, defaultDeviceName, deviceLead, deviceRole, deviceVisibility, fingerprintTag, renderChoice, renderClient, renderDiscovery, renderHost,
  renderNameLine,
  renderPublicNote } from '../public/views/render-devices.js';
// 참여 기기 버튼 동작은 views/devices-actions.js로 옮겨졌다(F5): app.js와 이어 붙여 읽는다.
const appSource = async () => (await readFile(path.join(root, 'app.js'), 'utf8')) + (await readFile(path.join(root, 'views', 'devices-actions.js'), 'utf8'));
import { fingerprint8 } from '../src/devices/discovery.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const host = (extra = {}) => ({ prepared: false, open: false, requests: [], devices: [], hostNodeId: 'h', hostName: 'Mac', ...extra });
const gpu = { localId: 'GPU-1', kind: 'gpu', name: 'RTX 3080', details: { memoryBytes: 16 * 1073741824 } };
const cpu = { localId: 'cpu', kind: 'cpu', name: 'CPU', details: { cores: 8 } };

test('role: an untouched device, a host (prepared, with participants or a local reservation server) and a participant (joining, joined, or retrying)', () => {
  assert.equal(deviceRole({ host: host(), client: { phase: 'idle' }, resources: { phase: 'disabled' } }), 'untouched');
  assert.equal(deviceRole({ host: host({ prepared: true }), client: { phase: 'idle' } }), 'host');
  assert.equal(deviceRole({ host: host({ devices: [{}] }), client: { phase: 'idle' } }), 'host');
  assert.equal(deviceRole({ host: host(), client: { phase: 'idle' }, resources: { phase: 'local-ready' } }), 'host');
  for (const phase of ['joined', 'waiting', 'joining', 'unjoining']) {
    assert.equal(deviceRole({ host: host({ prepared: true }), client: { phase } }), 'participant', phase);
  }
  assert.equal(deviceRole({ host: host(), client: { phase: 'idle' }, chosen: 'participant' }), 'participant', 'after choosing "join another host"');
  for (const phase of ['rejected', 'expired', 'failed', 'removed']) assert.equal(deviceRole({ host: host(), client: { phase } }), 'participant', phase);
  assert.equal(deviceRole({ host: host({ prepared: true }), client: { phase: 'idle' }, chosen: 'participant' }), 'host', 'a host stays a host');
  assert.equal(deviceRole({ host: null, client: null }), 'untouched');
});

test('device roles determine visible panels and hosts retain manual join only locally', () => {
  const visible = vis => Object.entries(vis).filter(([,on]) => on).map(([name]) => name).sort();
  assert.deepEqual(visible(deviceVisibility({role:'untouched'})), ['choice']);
  assert.deepEqual(visible(deviceVisibility({role:'host'})), ['client','host','manualClient','observation','reservations']);
  assert.deepEqual(visible(deviceVisibility({role:'participant'})), ['client','observation']);
  assert.equal(deviceVisibility({role:'host',editingName:true}).identity,true);
  assert.equal(deviceVisibility({role:'untouched',editingName:true}).identity,false);
  assert.equal(deviceVisibility({role:'host',publicOrigin:true}).client,false);
  assert.equal(deviceVisibility({role:'host',publicOrigin:true}).manualClient,false);
  assert.match(deviceLead({role:'untouched'}),/역할을 고르세요/);
  assert.match(deviceLead({role:'host'}),/승인/);
  assert.match(deviceLead({role:'participant'}),/참가/);
  assert.deepEqual([defaultDeviceName('darwin'), defaultDeviceName('linux'), defaultDeviceName('win32')], ['이 Mac','이 PC','이 PC']);
});

test('the first screen is two buttons and short text', () => {
  const html = renderChoice();
  assert.deepEqual([...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(m => m[1]), ['이 기기를 주관 기기로', '다른 주관 기기에 참가']);
  assert.match(html, /data-join-action="host-setup"/);
  assert.match(html, /data-devices-choose="participant"/);
  assert.ok(html.replace(/<[^>]+>/g, ' ').trim().length < 160, 'short text');
});

test('the device name is asked once with the default, then shown with a pencil', () => {
  const asked = renderNameLine({ name: '', named: false, defaultName: '이 Mac' });
  assert.match(asked, /<form[^>]*data-devices-name/);
  assert.match(asked, /value="이 Mac"/);
  assert.doesNotMatch(asked, /✎/);
  assert.doesNotMatch(asked, /`/, 'no stray character after the form');
  assert.match(asked, /<\/form>$/);
  const done = renderNameLine({ name: '작업실 <Mac>', named: true });
  assert.match(done, /<b>작업실 &lt;Mac&gt;<\/b>/, 'escaped');
  assert.match(done, /data-devices-action="edit-name" aria-label="이 기기 이름 바꾸기">✎/);
  assert.doesNotMatch(done, /<input/);
});

test('discovery list: searching, found (choose then connect), none found; only candidates with an identification mark, never "verified"', () => {
  assert.match(renderDiscovery({ state: 'loading' }), /찾는 중/);
  assert.match(renderDiscovery({}), /찾는 중/);
  const found = [{ address: '192.168.0.7', port: 4321, name: '작업실 <Mac>', fingerprint8: 'abcd1234', source: 'mdns' },
    { address: '100.101.0.9', port: 4321, name: null, fingerprint8: '1234abcd' }];
  const list = renderDiscovery({ state: 'done', found, selected: null });
  assert.deepEqual([...list.matchAll(/data-found="([^"]+)"/g)].map(m => m[1]), ['192.168.0.7:4321', '100.101.0.9:4321']);
  assert.match(list, /작업실 &lt;Mac&gt;/);
  assert.match(list, /주관 기기<\/strong>/, 'no name: a generic one');
  assert.match(list, /식별 표시 abcd1234/);
  assert.doesNotMatch(list, /지문|확인됨|인증됨/, 'never presented as verified');
  assert.match(list, /후보일 뿐/);
  assert.match(list, /data-join-action="connect-found" disabled/, 'nothing chosen: connect is disabled');
  const chosen = renderDiscovery({ state: 'done', found, selected: '100.101.0.9:4321' });
  assert.match(chosen, /data-found="100\.101\.0\.9:4321" aria-pressed="true"/);
  assert.match(chosen, /data-found="192\.168\.0\.7:4321" aria-pressed="false"/);
  assert.doesNotMatch(chosen, /connect-found" disabled/);
  assert.match(renderDiscovery({ state: 'done', found, selected: null }), /data-join-action="rediscover"/);
  const none = renderDiscovery({ state: 'done', found: [] });
  assert.match(none, /찾지 못했습니다/);
  assert.match(none, /data-join-action="rediscover"/);
});

test('the identification mark is the same hash prefix the host advertises', async () => {
  const fingerprint = 'ab12'.repeat(16);
  assert.equal(await fingerprintTag(fingerprint), fingerprint8(fingerprint));
  const spelled = fingerprint.toUpperCase().replace(/(..)/g, '$1:').slice(0, -1);
  assert.equal(await fingerprintTag(spelled), fingerprint8(fingerprint), 'separators and case do not matter');
  assert.notEqual(await fingerprintTag('cd'.repeat(32)), fingerprint8(fingerprint));
});

test('participant idle panel: discovery first, name asked once, manual form folded and hardware unselected by default', () => {
  const base = { phase: 'idle', detected: [cpu, gpu] };
  const found = [{ address: '192.168.0.7', port: 4321, name: 'A', fingerprint8: 'abcd1234' }];
  const withList = renderClient(base, { discovery: { state: 'done', found, selected: null }, named: false, defaultName: '이 PC' });
  assert.ok(withList.indexOf('data-found') < withList.indexOf('join-url'), 'the list comes before the manual address field');
  assert.match(withList, /<details class="advanced-fold " data-adv="join-manual"><summary>직접 입력 \(고급 설정\)/, 'folded when a host was found');
  assert.match(withList, /<input id="join-name" maxlength="100" value="이 PC"[^>]*required>/, 'name asked, prefilled');
  assert.doesNotMatch(withList, /data-share-local="GPU-1" checked/);
  assert.equal(/data-share-local="cpu" checked/.test(withList), false);
  const none = renderClient(base, { discovery: { state: 'done', found: [], selected: null }, named: true, name: '작업실' });
  assert.match(none, /data-adv="join-manual" open>/, 'opened when nothing was found');
  assert.match(none, /<input id="join-name" type="hidden" value="작업실">/, 'the name is asked only once');
  assert.match(none, /✎/);
  const searching = renderClient(base, { discovery: { state: 'loading' }, named: true, name: 'x' });
  assert.doesNotMatch(searching, /data-adv="join-manual" open/);
  for (const id of ['join-url', 'join-fingerprint', 'join-name', 'join-client-form']) assert.ok(withList.includes(`id="${id}"`), `${id} keeps its id`);
  assert.match(withList, /data-join-action="probe"/);
  assert.match(withList, /data-join-action="start"/);
});

test('host panel: the manual server form is folded by default and the name line sits on top', () => {
  const html = renderHost(host(), undefined, Date.now(), [], null, { name: 'Mac', named: true, defaultName: '이 Mac' });
  assert.match(html, /data-adv="host-setup"><summary>예약 서버 켜기 \(고급 설정\)/);
  assert.doesNotMatch(html, /data-adv="host-setup" open/);
  assert.ok(html.indexOf('이 기기: <b>Mac</b>') < html.indexOf('이 기기가 대시보드'));
  const asked = renderHost(host(), undefined, Date.now(), [], null, { name: '', named: false, defaultName: '이 Mac' });
  assert.match(asked, /data-devices-name/);
});

test('devices screen markup: the choice card, the folded reservation host form and every old control id are in place', async () => {
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  for (const id of ['devices-choice', 'devices-identity', 'devices-reservations', 'devices-client', 'devices-host', 'devices-lead', 'advanced-observation',
    'node-name-form', 'node-name', 'resource-host-form', 'resource-enabled', 'save-resource-host', 'resource-host-status', 'resource-host-node',
    'peer-listen-form'])
    assert.ok(html.includes(`id="${id}"`), `${id} exists`);
  assert.match(html, /<section id="devices-choice" class="card" hidden>/);
  const fold = html.match(/<details class="advanced-fold" data-adv="resource-host">[\s\S]*?<\/details>/)[0];
  for (const id of ['resource-enabled', 'save-resource-host', 'resource-host-node', 'resource-host-status']) {
    assert.ok(fold.includes(`id="${id}"`), `${id} is inside the fold`);
  }
  assert.match(fold, /data-tier="collab"/, 'the host selector stays a collaboration item');
  const devices = await readFile(path.join(root, 'views', 'devices.js'), 'utf8'), app = await appSource();
  assert.match(devices, /deviceVisibility\(\{role,editingName/);
  assert.match(devices, /role==='participant'&&IDLE_PHASES/);
  assert.match(html, /id="devices-client-wrap" class="advanced-fold"/);
  assert.doesNotMatch(devices, /vis\.client\?renderClient|!vis\.host\?'':renderHost/, 'both sides are rendered and only hidden: no control id disappears');
  assert.doesNotMatch(devices, /ui\.mode\b/);
  assert.match(app, /dataset\.devicesChoose === 'participant'/);
  assert.match(app, /joinAction === 'connect-found'/);
  assert.match(app, /joinAction === 'rediscover'/);
  const core = await readFile(path.join(root, 'core.js'), 'utf8');
  assert.match(core, /resetDiscovery\(\)/, 'every visit to the screen searches again');
});

test('review: the open host card shows name and time left; address and fingerprint sit once in one fold; no "type the address" text', () => {
  const fingerprint = 'ab'.repeat(32);
  const open = host({ prepared: true, open: true, until: Date.now() + 7 * 60000 - 500, joinUrl: 'https://100.64.0.9:4321',
    resourceUrl: 'https://100.64.0.9:4320', fingerprint, identity: 'abcd1234', hostName: '작업실 Mac' });
  const html = renderHost(open, undefined, Date.now(), [], null, { name: '작업실 Mac', named: true, defaultName: '이 Mac' });
  assert.match(html, /참가 받는 중<\/span> 작업실 Mac · 약 7분 뒤 자동으로 닫힙니다/);
  assert.match(html, /참여 기기에서 '다른 주관 기기에 참가'를 누르면 이 기기가 목록에 보입니다/);
  assert.doesNotMatch(html, /아래 주소와 지문을 입력하세요/);
  assert.equal(html.split(fingerprint).length - 1, 1, 'the 64-character fingerprint appears exactly once');
  assert.equal(html.split('https://100.64.0.9:4321').length - 1, 1, 'and so does the join address');
  const fold = html.match(/<details class="advanced-fold " data-adv="host-direct">[\s\S]*?<\/details>/)[0];
  assert.match(fold, /직접 입력용 주소와 지문 \(고급 설정\)/);
  assert.ok(fold.includes(fingerprint) && fold.includes('https://100.64.0.9:4321'), 'both live inside the fold');
  assert.match(html, /식별 표시 abcd1234/, 'the short identification mark can be compared with the participant list');
  assert.doesNotMatch(html.replace(fold, ''), /TLS 지문|지문 <code>/, 'outside the fold nothing says "fingerprint"');
  const closed = renderHost({ ...open, open: false }, undefined, Date.now(), [], null, null);
  assert.doesNotMatch(closed, /join-facts[\s\S]*참가 주소/, 'a closed window has no join address');
});

test('review: the host screen order is host card, join requests, joined devices, then hardware and reservations (long text folded)', async () => {
  const html = renderHost(host({ prepared: true, fingerprint: 'cd'.repeat(32), resourceUrl: 'https://x:1', requests: [] }));
  assert.ok(html.indexOf('<h2>주관 기기</h2>') < html.indexOf('<h2>참가 요청</h2>') && html.indexOf('<h2>참가 요청</h2>') < html.indexOf('<h2>합류한 참여 기기</h2>'));
  const page = await readFile(path.join(root, 'index.html'), 'utf8');
  assert.ok(page.indexOf('id="devices-stack"') < page.indexOf('id="devices-reservations"'), 'the reservation card comes after the host panel');
  const card = page.match(/<section id="devices-reservations"[\s\S]*?<\/section>/)[0];
  assert.match(card, /에이전트가 필요한 하드웨어를 예약해 차례로 씁니다\./, 'one line of explanation');
  assert.match(card, /<details class="advanced-fold" data-adv="reservation-notes">/, 'the long explanation is folded');
  assert.ok(card.indexOf('hardware-inventory') < card.indexOf('data-adv="resource-host"'), 'the lists come before the folded settings');
});

test('review: on the public origin the role is not chosen: one line, state only for a participant, no name or server editing', () => {
  const pub = deviceVisibility({ role: 'untouched', collab: false, publicOrigin: true });
  assert.deepEqual([pub.choice, pub.note], [false, true]);
  assert.equal(deviceVisibility({ role: 'untouched', collab: false }).note, false);
  assert.match(renderPublicNote(), /기기 역할은 그 기기 앞에서 정합니다\./);
  assert.equal(deviceVisibility({ role: 'host', collab: false, editingName: true, publicOrigin: true }).identity, false, 'the name card is local only');
  assert.equal(deviceVisibility({ role: 'host', collab: true, publicOrigin: true }).identity, false);
  const idle = renderClient({ phase: 'idle', detected: [gpu] }, { readOnly: true });
  assert.match(idle, /기기 역할은 그 기기 앞에서 정합니다/);
  assert.doesNotMatch(idle, /data-found|join-url|connect-found|<form|data-join-action/, 'no discovery, no manual form, no buttons that would answer 403');
  const setup = { candidates: [{ address: '100.64.0.9', kind: 'tailscale' }] };
  const hostHtml = renderHost(host(), undefined, Date.now(), [], setup, { name: 'Mac', named: false, defaultName: '이 Mac' }, true);
  assert.doesNotMatch(hostHtml, /join-server-form|host-setup|data-devices-name|✎/, 'no server form, no one-click, no name form');
  assert.match(hostHtml, /이 기기: <b>Mac<\/b>/);
  const state = { phase: 'joined', hostName: 'Mac', hostNodeId: 'host-node-0001', shared: [], url: 'https://x', observation: 'none', detected: [] };
  const joined = renderClient(state, { readOnly: true });
  assert.match(joined, /참가 완료/, 'the participant status stays visible');
});

test('review: the hardware to share is shown between the list and the connect button, outside every fold, and one fieldset serves both ways', () => {
  const base = { phase: 'idle', detected: [cpu, gpu] };
  const found = [{ address: '192.168.0.7', port: 4321, name: 'A', fingerprint8: 'abcd1234' }];
  for (const discovery of [{ state: 'loading' }, { state: 'done', found, selected: null }, { state: 'done', found: [], selected: null }]) {
    const html = renderClient(base, { discovery, named: true, name: 'x' });
    assert.equal(html.split('<fieldset').length - 1, 1, 'exactly one fieldset');
    assert.match(html, /<legend>이 기기에서 공유할 하드웨어<\/legend>/);
    const outside = html.replace(/<details[\s\S]*?<\/details><\/form>/, '</form>');
    assert.ok(outside.includes('data-share-local="GPU-1"'), 'the checkbox is not inside a <details> fold');
    const fold = html.match(/<details class="advanced-fold " data-adv="join-manual"[\s\S]*<\/details>/)[0];
    assert.equal(fold.includes('data-share-local'), false, 'the manual fold has none');
  }
  const html = renderClient(base, { discovery: { state: 'done', found, selected: 'x' }, named: true, name: 'x' });
  const at = text => html.indexOf(text);
  const again = at('data-join-action="rediscover"');
  assert.ok(at('data-found') < again && again < at('<fieldset'), '"search again" sits right under the list');
  assert.ok(at('<fieldset') < at('id="join-name"') && at('id="join-name"') < at('data-join-action="connect-found"'),
    'list, what will be shared, the device name (sent with the request), then the connect button');
  assert.match(renderDiscovery({ state: 'done', found, selected: null }, '<i id="slot"></i>'), /후보일 뿐[\s\S]*id="slot"[\s\S]*connect-found/);
});

test('review: the join request card is titled with the device name only (the section already says "join requests")', () => {
  const html = renderHost(host({ prepared: true, fingerprint: 'cd'.repeat(32), resourceUrl: 'https://x:1',
    requests: [{ id: 'r1', status: 'pending', name: 'WSL PC', nodeId: 'abcdef123456', publicKeyHash: '12'.repeat(32), expiresAt: Date.now() + 60000,
      code: '123456', hardware: [] }] }));
  assert.match(html, /<h3>WSL PC<\/h3>/);
  assert.doesNotMatch(html, /참가 요청 · WSL PC/);
  assert.equal(html.split('참가 요청').length - 1 >= 1, true);
});

test('review: only checkboxes the user can see are sent, and the toast about turning on joining is dismissed once it is on', async () => {
  const devices = await readFile(path.join(root, 'views', 'devices.js'), 'utf8'), app = await appSource();
  assert.match(devices, /export const sharedLocal=\(\)=>\[\.\.\.document\.querySelectorAll\('\[data-share-local\]:checked'\)\]\s*\.filter/);
  assert.match(devices, /el\.checkVisibility\?el\.checkVisibility\(\):el\.offsetParent!==null/, 'only visible boxes');
  assert.match(devices, /const shared=sharedLocal\(\);/, 'the discovery path sends visible boxes only');
  assert.match(app, /const shared=sharedLocal\(\);/, 'and so does the manual form');
  assert.doesNotMatch(app + devices, /querySelectorAll\('\[data-share-local\]:checked'\)\]\.map/, 'no unfiltered read is left');
  assert.match(app, /await api\('\/join\/open', \{\}\);\s*dismissToast\(\)/);
  assert.match(app, /done\.open \? t\('devices\.toast\.hostOn'\)/, 'no "turn on joining" hint when it is already on');
});

test('WO-5 remembered devices (screen): host list with last contact, removed devices, re-invite; participant card with state and reconnect', () => {
  const now = Date.UTC(2026, 9, 17, 3, 5);
  const html = renderHost(host({ prepared: true, fingerprint: 'cd'.repeat(32), resourceUrl: 'https://x:1', invited: { nodeId: 'n9', name: 'WSL PC' },
    open: true,
    until: Date.now() + 60000, joinUrl: 'https://x:2', hostName: 'Mac',
    devices: [{ nodeId: 'abcdef123456', name: '작업실 PC', joinedAt: now, shared: [], agents: [], lastContact: now },
      { nodeId: 'zz', name: '새 PC', joinedAt: now, shared: [], agents: [], lastContact: null }],
    removed: [{ nodeId: 'n9', name: 'WSL <PC>', removedAt: now }] }));
  assert.match(html, /<th>마지막 연결<\/th>/);
  assert.match(html, /기록 없음/, 'a device never heard from says so');
  assert.match(html, /<h3>내보낸 기기<\/h3>/);
  assert.match(html, /WSL &lt;PC&gt;/);
  assert.match(html, /data-join-action="invite" data-node="n9">다시 초대/);
  assert.match(html, /data-join-action="forget" data-node="n9">목록에서 지우기/);
  assert.match(html, /WSL PC의 다시 참가를 기다리는 중입니다/, 'while the window is open for an invited device the card says so');
  assert.equal(renderRemoved([]), '');
  const removed = [{ nodeId: 'n9', name: 'x', removedAt: now }];
  const withRemoved = host({ prepared: true, fingerprint: 'cd'.repeat(32), resourceUrl: 'https://x:1', removed });
  const readOnly = renderHost(withRemoved, undefined, Date.now(),
    [], null, null, true);
  assert.match(readOnly, /data-join-action="invite" data-node="n9">다시 초대/, 'P10: removed devices can be invited again from the phone too');
  assert.match(readOnly, /data-join-action="forget" data-node="n9">목록에서 지우기/);
  const joinedState = { phase: 'joined', hostName: '작업실 Mac', hostNodeId: 'host-node-0001', shared: [], url: 'https://x', observation: 'connected',
    detected: [],
    observationPeer: { receivedAt: now, lastError: null, stale: false } };
  const card = renderClient(joinedState);
  assert.match(card, /<h3>기억된 주관 기기<\/h3>/);
  assert.match(card, /<b>작업실 Mac<\/b> · <span class="badge success">연결됨<\/span> · 마지막 연결 /);
  assert.match(card, /data-join-action="reconnect">다시 연결/);
  assert.match(card, /data-join-action="reset-joined">자격 삭제/);
  assert.match(card, /1분마다 자동으로 다시 연결/);
  assert.match(renderClient({ ...joinedState, observationPeer: { receivedAt: now, lastError: 'timeout', stale: false } }), /badge danger">끊김/);
  assert.match(renderClient({ ...joinedState, observationPeer: null, observation: 'none' }), /badge warning">확인 중<\/span> · 마지막 연결 기록 없음/);
});

test('the share choice the user made survives a redraw of the list and is forgotten after sending', async () => {
  const app = await appSource(), devices = await readFile(path.join(root, 'views', 'devices.js'), 'utf8');
  assert.match(app, /\(ui\.shareChoice\?\?=new Map\(\)\)\.set\(own\.dataset\.shareLocal,own\.checked\)/, 'every change of a sharing checkbox is remembered');
  assert.match(devices, /box\.checked=ui\.shareChoice\.get\(box\.dataset\.shareLocal\)/, 'and applied after the panel is drawn again');
  assert.equal((devices.match(/ui\.shareChoice=null/g) || []).length, 1, 'cleared after the discovery connect');
  assert.match(app, /if\(\$\('#join-name'\)\.value\.trim\(\)\)markNamed\(\);\s*ui\.shareChoice=null;/, 'and after the manual join');
});

test('a join request from a re-invited device id is marked as only an id match, never as proof', () => {
  const request = { id: 'r1', status: 'pending', name: 'WSL PC', nodeId: 'abcdef123456', publicKeyHash: '12'.repeat(32), expiresAt: Date.now() + 60000,
    code: '123456',
    hardware: [], invited: true };
  const html = renderHost(host({ prepared: true, fingerprint: 'cd'.repeat(32), resourceUrl: 'https://x:1', requests: [request] }));
  assert.match(html, /내보냈던 기기와 같은 기기 ID로 요청했습니다\. 양쪽 코드가 같을 때만 승인하세요\./);
  assert.doesNotMatch(html, /내보냈다가 다시 초대한|신뢰|확인됨/, 'no wording that reads as trust');
  const plain = host({ prepared: true, fingerprint: 'cd'.repeat(32), resourceUrl: 'https://x:1', requests: [{ ...request, invited: false }] });
  assert.doesNotMatch(renderHost(plain), /같은 기기 ID로 요청했습니다/);
});
