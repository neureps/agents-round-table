// 참여 기기 화면의 순수 렌더 함수(주관 기기 패널과 참여 기기 패널). 자격·개인키·토큰은 응답에 없으므로 화면에도 없다.
// 화면에는 주소, TLS 지문, 6자리 확인 코드, 공개키 해시만 보인다.
import { escapeHtml, localStamp, STATUS, KIND } from './render-timetable.js';
import { advanced } from '../shared/format.js';
import { t } from '../i18n/index.js';
const e = escapeHtml, GIB = 1073741824;
const size = d => d?.memoryBytes ? ` · ${Math.round(d.memoryBytes / GIB)} GB` : d?.capacityBytes ? ` · ${Math.round(d.capacityBytes / GIB)} GB` : '';
const minutesLeft = (until, now) => Math.max(0, Math.ceil((until - now) / 60000));
// 이름 표: 값은 읽을 때 화면 언어로 만든다.
const REQUEST = {
  get pending() { return t('devices.request.pending'); }, get approved() { return t('devices.request.approved'); },
  get rejected() { return t('devices.request.rejected'); }, get expired() { return t('devices.request.expired'); }
};
const PHASE = {
  get idle() { return t('devices.phase.idle'); }, get waiting() { return t('devices.phase.waiting'); }, get joined() { return t('devices.phase.joined'); },
  get rejected() { return t('devices.phase.rejected'); }, get expired() { return t('devices.phase.expired'); }, get failed() { return t('devices.phase.failed'); },
  get removed() { return t('devices.phase.removed'); }, get joining() { return t('devices.phase.joining'); }, get unjoining() { return t('devices.phase.unjoining'); }
};

// 이 기기의 에이전트가 받은 예약 자격: 개수와 nativeId 앞 8자리, 에이전트 단위 폐기 버튼. 토큰과 해시는 화면에 나오지 않는다.
const credentialItem = (d, a) => `<li><span class="source">${e(a.agent)}</span> `
  + `<button data-join-action="revoke-agent" data-node="${e(d.nodeId)}" data-agent="${e(a.agent)}">${t('devices.credential.revoke')}</button></li>`;
const agentCredentials = d => (d.agents || []).length
  ? `${t('devices.credential.count', d.agents.length)}<ul class="agent-credentials">${d.agents.map(a => credentialItem(d, a)).join('')}</ul>`
  : t('devices.none');

// 관측 연결 한 칸: 마지막 수신 시각, 끊김(오류·오래된 상태), 아직 받지 못함. 일회 키나 주소 같은 비밀은 나오지 않는다.
const observationCell = (d, registry) => {
  const o = (registry || []).find(x => x.nodeId === d.nodeId)?.observation;
  if (!o) return `<span class="badge warning">${t('devices.cell.noConnection')}</span>`;
  // 공유 상한·버려진 선택 안내는 세 상태(끊김·연결됨·첫 수신 대기) 모두에 보인다.
  const limit = o.shareLimit ? `<span class="source">${e(o.shareLimit)}</span>` : '';
  if (o.lastError || o.stale) return `<span class="badge danger">${t('devices.badge.lost')}</span>`
    + `${o.staleAt ? `<span class="source">${t('devices.cell.lostSince', e(localStamp(o.staleAt, { date: false })))}</span>` : ''}`
    + `${o.receivedAt ? `<span class="source">${t('devices.lastReceived', e(localStamp(o.receivedAt, { date: false })))}</span>` : ''}`
    + `${o.lastError ? `<span class="source">${e(String(o.lastError).slice(0, 80))}</span>` : ''}${limit}`;
  return o.receivedAt ? `<span class="badge success">${t('devices.badge.connected')}</span>`
    + `<span class="source">${t('devices.lastReceived', e(localStamp(o.receivedAt, { date: false })))}</span>${limit}`
    : `<span class="badge warning">${t('devices.cell.firstWait')}</span>${limit}`;
};

export function hardwareLabel(h) { return `${h.name} (${KIND[h.kind] || h.kind}${size(h.details)})`; }

const devicesHead = () => `<div class="table-scroll"><table class="criteria-table"><thead><tr><th>${t('devices.table.device')}</th><th>${t('devices.table.hardware')}</th>`
  + `<th>${t('devices.table.credentials')}</th><th>${t('devices.table.observation')}</th><th>${t('devices.table.joined')}</th><th>${t('devices.table.lastContact')}</th>`
  + `<th></th></tr></thead><tbody>`;

// 참여 기기 표의 공유 하드웨어 칸: 하드웨어마다 이름과 상태 배지를 줄바꿈으로 잇고, 아직 등록 전이면 개수만 보인다.
function deviceHardwareCell(d, hardware) {
  if (!hardware.length) return e(d.shared.length ? t('devices.table.pendingHardware', d.shared.length) : t('devices.none'));
  const tone = h => (h.status === 'online' ? 'success' : h.status === 'offline' ? 'danger' : 'warning');
  return hardware.map(h => `${e(h.name)} <span class="badge ${tone(h)}">${e(STATUS[h.status] || h.status)}</span>`).join('<br>');
}

function deviceRow(d, hardware, registry) {
  return `<tr><td>${e(d.name)}<span class="source">${e(String(d.nodeId).slice(0, 8))}</span></td>`
    + `<td>${deviceHardwareCell(d, hardware)}</td><td>${agentCredentials(d)}</td><td>${observationCell(d, registry)}</td>`
    + `<td>${e(localStamp(d.joinedAt))}</td><td>${d.lastContact ? e(localStamp(d.lastContact)) : t('devices.noRecord')}</td>`
    + `<td><button data-join-action="remove" data-node="${e(d.nodeId)}">${t('devices.table.remove')}</button></td></tr>`;
}

// 내보낸 기기(이름과 시각만 기억): "다시 초대"는 참가 받기를 켜고, "목록에서 지우기"는 기억만 지운다. 승인은 코드를 확인하고 그대로 직접 한다.
export function renderRemoved(removed = []) {
  if (!removed.length) return '';
  return `<h3>${t('devices.removed.title')}</h3><ul class="removed-devices">${removed.map(d => `<li><span>${e(d.name)} <span class="source">${t('devices.removed.at', e(localStamp(d.removedAt)))}</span></span> `
    + `<button type="button" data-join-action="invite" data-node="${e(d.nodeId)}">${t('devices.removed.invite')}</button> `
    + `<button type="button" class="quiet" data-join-action="forget" data-node="${e(d.nodeId)}">${t('devices.removed.forget')}</button></li>`).join('')}</ul>`;
}
function ownHardwareLabel(c) {
  return `<label class="check-label"><input type="checkbox" data-share="${e(c.id)}" ${c.shared ? 'checked' : ''}> ${e(hardwareLabel(c))}</label>`;
}

// 주관 기기: 예약 서버 준비 → 참가 받기 → 요청 승인 → 합류한 기기와 공유 하드웨어.
// 원클릭 설정 한 덩어리: 이 기기의 사설 주소 후보(Tailscale 먼저)를 보이고 버튼 하나로 켠다. 후보가 하나면 고를 것이 없고, 없으면 이유와 할 일만 보인다.
const ADDRESS_KIND = { tailscale: 'Tailscale', get lan() { return t('devices.address.lan'); } };
function oneClick(setup) {
  const list = setup?.candidates;
  if (!list) return '';      // 이 화면에서 후보를 읽을 수 없다(외부 주소 등): 원클릭을 보이지 않는다
  if (!list.length) return `<p class="hint">${t('devices.setup.noAddress')}</p>`;
  const choice = list.length > 1
    ? `<fieldset class="stack"><legend>${t('devices.setup.addressLegend')}</legend>${list.map((c, index) => `<label class="check-label">`
      + `<input type="radio" name="host-address" value="${e(c.address)}"${index === 0 ? ' checked' : ''}>`
      + ` ${e(c.address)} · ${e(ADDRESS_KIND[c.kind] || c.kind)}</label>`).join('')}</fieldset>`
    : `<p class="hint">${t('devices.setup.address')}<code>${e(list[0].address)}</code> · ${e(ADDRESS_KIND[list[0].kind] || list[0].kind)}</p>`;
  return `<div class="host-oneclick">${choice}<p class="hint">${t('devices.setup.auto')}</p>`
    + `<button class="primary" data-join-action="host-setup" type="button">${t('devices.setup.makeHost')}</button></div>`;
}

export function renderHost(host, shared = { hardware: [], candidates: [] }, now = Date.now(), registry = [], setup = null, name = null, readOnly = false) {
  if (!host) return '';
  const mark = host.identity ? t('devices.host.mark', e(host.identity)) : '';
  const manual = readOnly ? '' : advanced('host-setup', t('devices.host.manualSummary'), `<form id="join-server-form" class="stack">`
    + `<p class="hint">${t('devices.host.manualNote')}</p>`
    + `<label>${t('devices.host.ip')}<input id="join-server-host" placeholder="${t('devices.host.ipPlaceholder')}" required></label>`
    + `<label>${t('devices.host.certPath')}<input id="join-server-cert" placeholder="${t('devices.host.certPlaceholder')}" required></label>`
    + `<label>${t('devices.host.keyPath')}<input id="join-server-key" placeholder="${t('devices.host.keyPlaceholder')}" required></label>`
    + `<button class="primary" data-join-action="setup" type="submit">${t('devices.host.serverOn')}</button></form>`, '');
  const prepare = host.prepared ? `<p class="hint">${t('devices.host.prepared', mark)}</p><p class="hint">${t('devices.host.compare')}</p>` : (readOnly ? '' : oneClick(setup)) + manual;
  // 주소와 TLS 지문은 자동 탐색이 안 될 때 직접 입력하는 용도라 접힘 안에 한 번만 둔다.
  const direct = host.prepared ? advanced('host-direct', t('devices.host.directSummary'), `<dl class="join-facts">`
    + `${host.open && host.joinUrl ? `<dt>${t('devices.host.joinUrl')}</dt><dd><code>${e(host.joinUrl)}</code></dd>` : ''}<dt>${t('devices.host.server')}</dt><dd><code>${e(host.resourceUrl)}</code></dd>`
    + `<dt>${t('devices.fingerprint.label')}</dt><dd><code>${e(host.fingerprint)}</code></dd></dl>`, '') : '';
  const window = !host.prepared ? '' : host.open
    ? `<div class="join-open" role="status"><p><span class="badge success">${t('devices.host.accepting')}</span> ${e(host.hostName)} · `
      + `${t('devices.host.closesIn', minutesLeft(host.until, now))}</p>`
      + `<p class="hint">${host.invited ? t('devices.host.invited', e(host.invited.name)) : ''}${t('devices.host.howToJoin')}</p>`
      + `<button data-join-action="close">${t('devices.host.close')}</button></div>`
    : `<p class="hint">${t('devices.host.closedNote')}</p><button class="primary" data-join-action="open">${t('devices.host.open')}</button>`;
  const pending = host.requests.filter(r => r.status === 'pending');
  const requests = pending.length ? pending.map(r => `<article class="card request-card" data-request="${e(r.id)}"><div class="section-title"><div>`
    + `<h3>${e(r.name)}</h3>`
    + `<p class="hint">${t('devices.requests.meta', e(String(r.nodeId).slice(0, 8)), e(String(r.publicKeyHash).slice(0, 12)), e(localStamp(r.expiresAt, { date: false })))}</p>`
    + `</div><div class="join-code" aria-label="${t('devices.code', e(r.code))}">${e(r.code)}</div></div>`
    + `${r.invited ? `<p class="hint">${t('devices.requests.invited')}</p>` : ''}`
    + `<p>${t('devices.requests.hardware')}${r.hardware.length ? r.hardware.map(h => e(hardwareLabel(h))).join(', ') : t('devices.none')}</p>`
    + `<p class="hint">${t('devices.requests.matchOnly')}</p><div class="actions">`
    + `<button class="primary" data-join-action="approve" data-id="${e(r.id)}">${t('devices.requests.approve')}</button>`
    + `<button data-join-action="reject" data-id="${e(r.id)}">${t('devices.requests.reject')}</button></div></article>`).join('')
    : `<p class="hint">${t('devices.requests.empty')}</p>`;
  const recent = host.requests.filter(r => r.status !== 'pending').slice(-5).reverse().map(
    r => `<li>${e(r.name)} — ${e(REQUEST[r.status] || r.status)}</li>`
  ).join('');
  const hardwareOf = d => (shared.hardware || []).filter(h => h.nodeId === d.nodeId);
  const devices = host.devices.length
    ? `${devicesHead()}${host.devices.map(d => deviceRow(d, hardwareOf(d), registry)).join('')}</tbody></table></div>`
    : `<p class="hint">${t('devices.joinedList.empty')}</p>`;
  const own = (shared.candidates || []).filter(c => c.nodeId === host.hostNodeId);
  const ownHtml = own.length
    ? `<div class="check-list">${own.map(ownHardwareLabel).join('')}</div>`
    : `<p class="hint">${t('devices.own.empty')}</p>`;
  return `<section class="card"><h2>${t('devices.host.title')}</h2>${name ? renderNameLine({ ...name, readOnly }) : ''}`
    + `<p class="hint">${t('devices.host.lead')}</p>${prepare}${window}${direct}</section><section>`
    + `<h2>${t('devices.requests.title')}</h2>${requests}${recent ? `<ul class="hint recent-requests">${recent}</ul>` : ''}</section><section class="card">`
    + `<h2>${t('devices.joinedList.title')}</h2>${devices}${renderRemoved(host.removed)}</section><section class="card" data-tier="collab"><h2>${t('devices.own.title')}</h2>`
    + `<p class="hint">${t('devices.own.note')}</p>${ownHtml}</section>`;
}

// 참여 기기: 주소·지문·이름·공유할 하드웨어 → 확인 코드 → 승인 대기 → 참가 완료.
export function renderClient(client, view = {}) {
  if (!client) return '';
  if (client.phase === 'joined') {
    const shared = client.shared?.length
      ? client.shared.map(id => {
        const h = (client.detected || []).find(d => d.localId === id);
        return e(h ? h.name : id);
      }).join(', ')
      : t('devices.none');
    const peer = client.observationPeer, failed = client.observation === 'failed', broken = failed || peer?.lastError || peer?.stale;
    const observation = !client.observation || client.observation === 'none' ? t('devices.share.none')
      : broken ? `<span class="badge danger">${t('devices.share.lost')}</span>`
        + `${client.observationReason || peer?.lastError ? ` · ${e(String(client.observationReason || peer.lastError).slice(0, 120))}` : ''}`
      : peer?.receivedAt
        ? `<span class="badge success">${t('devices.share.connected')}</span> · ${t('devices.lastReceived', e(localStamp(peer.receivedAt, { date: false })))}`
        : `<span class="badge warning">${t('devices.share.firstWait')}</span>`;
    const revoked = (client.revokedAgents || []).length ? `<p class="warning-box" role="status">`
      + `${t('devices.joined.revoked', client.revokedAgents.map(a => e(a.agent)).join(', '))}</p>` : '';
    const unreachable = client.unreachableSince
      ? `<p class="warning-box" role="status">${t('devices.joined.unreachable', e(localStamp(client.unreachableSince, { date: false })))}</p>` : '';
    // 기억된 주관 기기: 이름·상태·마지막 연결과 두 버튼. 연결이 끊기면 앱이 1분마다 자동으로 다시 시도한다(오래 이어지면 결정함에 알린다).
    const last = peer?.receivedAt ? e(localStamp(peer.receivedAt)) : t('devices.noRecord');
    const state = broken ? `<span class="badge danger">${t('devices.badge.lost')}</span>`
      : peer?.receivedAt ? `<span class="badge success">${t('devices.badge.connected')}</span>` : `<span class="badge warning">${t('devices.joined.checking')}</span>`;
    const remembered = `<div class="remembered"><h3>${t('devices.joined.remembered')}</h3><p><b>${e(client.hostName || t('devices.hostDevice'))}</b> · ${state} · ${t('devices.lastContactAt', last)}</p>`
      + `<div class="actions"><button type="button" data-join-action="reconnect">${t('devices.joined.reconnect')}</button>`
      + `<button type="button" class="quiet" data-join-action="reset-joined">${t('devices.joined.deleteCredentials')}</button></div>`
      + `<p class="hint">${t('devices.joined.autoReconnect')}</p></div>`;
    return `<section class="card" role="status"><h2>${t('devices.joined.title')}</h2><p>`
      + `<span class="badge success">${t('devices.joined.title')}</span> ${t('devices.joined.summary', e(client.hostName || ''), e(String(client.hostNodeId).slice(0, 8)), shared)}</p>`
      + `<p>${observation}</p>${revoked}${remembered}<p class="hint">${t('devices.joined.readOnly', e(client.url))}</p>${unreachable}</section>`;
  }
  if (client.phase === 'joining') {
    return `<section class="card" role="status"><h2>${t('devices.joining.title')}</h2>`
      + `<p class="hint">${t('devices.joining.note')}</p>`
      + `${client.reason ? `<p class="warning-box">${e(client.reason)}</p>` : ''}</section>`;
  }
  if (client.phase === 'unjoining') {
    return `<section class="card" role="status"><h2>${t('devices.unjoining.title')}</h2>`
      + `<p class="hint">${t('devices.unjoining.note')}</p>`
      + `${client.reason ? `<p class="warning-box">${e(client.reason)}</p>` : ''}</section>`;
  }
  if (client.phase === 'waiting') {
    return `<section class="card" role="status"><h2>${t('devices.waiting.title')}</h2>`
      + `<div class="join-code big" aria-label="${t('devices.code', e(client.code))}">${e(client.code)}</div><p>${t('devices.waiting.compare')}</p>`
      + `<p class="hint">${e(client.url)} · ${t('devices.waiting.fingerprint')}<code>${e(client.fingerprint)}</code> · ${t('devices.waiting.until', e(localStamp(client.expiresAt, { date: false })))}`
      + `${client.pollError ? t('devices.waiting.pollError', e(client.pollError)) : ''}</p><button data-join-action="reset">${t('devices.waiting.cancel')}</button></section>`;
  }
  // 하드웨어는 명시적으로 고른 것만 공유한다.
  const detected = (client.detected || []).length
    ? client.detected.map(h => `<label class="check-label"><input type="checkbox" data-share-local="${e(h.localId)}"> `
      + `${e(hardwareLabel(h))}</label>`).join('')
    : `<p class="hint">${t('devices.join.noHardware')}</p>`;
  const why = client.reason ? ` · ${e(String(client.reason).replace(/\.+$/, ''))}` : '';
  const note = ['rejected', 'expired', 'failed', 'removed'].includes(client.phase)
    ? `<p class="warning-box" role="status">${e(PHASE[client.phase])}${why}. ${t('devices.join.again')}</p>` : '';
  if (view.readOnly) {
    return `<section class="card"><h2>${t('devices.join.title')}</h2>${note}<p class="hint">${t('devices.join.readOnly')}</p></section>`;
  }
  const found = view.discovery?.found?.length > 0, searched = view.discovery?.state === 'done';
  const nameBlock = view.named === false
    ? `<label>${t('devices.name.label')}<input id="join-name" maxlength="100" value="${e(view.defaultName || '')}" placeholder="${e(view.defaultName || '')}" required></label>`
    : `<input id="join-name" type="hidden" value="${e(view.name || '')}">${view.name ? renderNameLine({ name: view.name, named: true }) : ''}`;
  return `<section class="card"><h2>${t('devices.join.title')}</h2>`
    + `<p class="hint">${t('devices.join.note')}</p>${note}<form id="join-client-form" class="stack">`
    + renderDiscovery(view.discovery, `<fieldset class="share-fieldset"><legend>${t('devices.join.shareLegend')}</legend>${detected}</fieldset>${nameBlock}`)
    + advanced('join-manual', t('devices.join.manualSummary'), `<label>${t('devices.join.url')}<input id="join-url" placeholder="https://100.x.x.x:4321" required></label>`
      + advanced('join-fingerprint', t('devices.join.fingerprintSummary'),
        `<label>${t('devices.join.fingerprint')}<input id="join-fingerprint" placeholder="${t('devices.join.fingerprintPlaceholder')}"></label>`)
      + `<p><button type="button" data-join-action="probe">${t('devices.join.probe')}</button> <span id="join-probe-result" class="hint"></span></p>`
      + `<button class="primary" type="submit" data-join-action="start">${t('devices.join.title')}</button>`, '', searched && !found)
    + `</form></section>`;
}

// ---- 역할별 화면(WO-5 ②b) -------------------------------------------------------------------------------------------------------------
// 기기 역할을 현재 합류·주관 상태로 결정한다. chosen은 사용자가 참가를 고른 상태다.
const PARTICIPANT_NOW = ['joined', 'waiting', 'joining', 'unjoining'], PARTICIPANT_AGAIN = ['rejected', 'expired', 'failed', 'removed'];
export function deviceRole({ host, client, resources, chosen = null }) {
  const phase = client?.phase;
  if (PARTICIPANT_NOW.includes(phase)) return 'participant';
  if (host?.prepared || host?.devices?.length || resources?.phase === 'local-ready') return 'host';
  return chosen === 'participant' || PARTICIPANT_AGAIN.includes(phase) ? 'participant' : 'untouched';
}
// 기기 역할에 따라 기본 화면을 정하고, 주관 기기의 수동 합류는 로컬 고급 설정으로 제공한다.
export function deviceVisibility({ role, editingName = false, publicOrigin = false }) {
  const note = publicOrigin && role === 'untouched';
  const manualClient = role === 'host' && !publicOrigin;
  return { choice: role === 'untouched' && !publicOrigin, note, identity: editingName && role !== 'untouched' && !publicOrigin,
    reservations: role === 'host', client: role === 'participant' || manualClient, manualClient,
    host: role === 'host', observation: role !== 'untouched' };
}
export const defaultDeviceName = platform => (platform === 'darwin' ? t('devices.name.mac') : t('devices.name.pc'));
export const deviceLead = ({ role }) => ({ untouched: t('devices.lead.untouched'), host: t('devices.lead.host'),
  participant: t('devices.lead.participant') }[role]);

// 처음 쓰는 기기의 첫 화면: 버튼 두 개와 짧은 설명뿐이다.
export const renderPublicNote = () => `<p class="hint">${t('devices.choice.publicNote')}</p>`;
export const renderChoice = () => `<h2>${t('devices.choice.title')}</h2><p class="hint">${t('devices.choice.note')}</p>`
  + `<div class="choice-buttons"><button class="primary full" type="button" data-join-action="host-setup">${t('devices.setup.makeHost')}</button>`
  + `<button class="full" type="button" data-devices-choose="participant">${t('devices.choice.join')}</button></div>`;

// 이 기기 이름: 한 번만 묻고(기본 "이 Mac"/"이 PC"), 정한 뒤에는 이름과 연필 버튼만 보인다.
export function renderNameLine({ name, named, defaultName, readOnly = false }) {
  if (readOnly) return name ? `<p class="name-line">${t('devices.name.current')}<b>${e(name)}</b></p>` : '';      // 외부 주소에서는 이름을 바꿀 수 없다
  if (!named) {
    return `<form class="name-line input-action" data-devices-name><label class="sr-only" for="device-name-input">${t('devices.name.label')}</label>`
      + `<input id="device-name-input" maxlength="100" value="${e(defaultName)}" placeholder="${e(defaultName)}">`
      + `<button data-devices-action="save-name" type="submit">${t('devices.name.save')}</button></form>`;
  }
  return `<p class="name-line">${t('devices.name.current')}<b>${e(name)}</b> `
    + `<button type="button" class="quiet" data-devices-action="edit-name" aria-label="${t('devices.name.edit')}">✎</button></p>`;
}

// 참여 기기가 같은 네트워크·Tailscale에서 찾은 주관 기기 목록. 고르고 "연결"을 누르면 확인 코드 비교로 넘어간다.
export function renderDiscovery({ state = 'idle', found = [], selected = null } = {}, between = '') {
  if (state !== 'done') return `<p class="hint" role="status">${t('devices.found.searching')}</p>${between}`;
  const again = `<button type="button" class="quiet" data-join-action="rediscover">${t('devices.found.again')}</button>`;
  if (!found.length) {
    return `<p class="warning-box" role="status">${t('devices.found.none')}</p>`
      + `${again}${between}`;      // 못 찾았으면 "연결"은 없고, 수동 참가 버튼이 접힘 맨 아래에 있다
  }
  const items = found.map(item => {
    const key = `${item.address}:${item.port}`;
    return `<button type="button" class="found" data-found="${e(key)}" aria-pressed="${key === selected}"><strong>${e(item.name || t('devices.hostDevice'))}</strong>`
      + `<span class="hint">${e(key)} · ${t('devices.found.mark', e(item.fingerprint8))}</span></button>`;
  }).join('');
  // between: 목록과 "연결" 버튼 사이에 두는 칸(공유할 하드웨어). 연결 버튼이 보내는 내용은 모두 이 사이에 보여야 한다.
  return `<div class="found-list" role="group" aria-label="${t('devices.found.list')}">${items}</div>${again}`
    + `<p class="hint">${t('devices.found.note')}</p>${between}`
    + `<button type="button" class="primary full" data-join-action="connect-found"${selected ? '' : ' disabled'}>${t('devices.found.connect')}</button>`;
}

// 광고에 실린 지문 앞 8자(해시)와 실제로 확인한 지문이 같은지 보는 값. 서버의 fingerprint8과 같은 계산이다.
export async function fingerprintTag(fingerprint) {
  const bytes = new TextEncoder().encode(String(fingerprint).toLowerCase().replace(/[^a-f0-9]/g, ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 8);
}
