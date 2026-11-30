// 시간표 화면의 순수 렌더 함수. DOM과 fetch 없이 /api/timetable 응답을 HTML 문자열로 바꾼다.
// 화면은 이 브라우저의 시간대로 보여 주고 입력도 그 시간대로 읽는다. 저장·전송은 epoch ms를 쓴다(시간대와 무관). 색만으로 구분하지 않고 항목 표에 문구로도 적는다.
import { needsRelease } from './render-releases.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
export const escapeHtml = esc;
const DAY = 86400000;
// 이름 표: 값은 읽을 때 화면 언어로 만든다.
export const PHASE = Object.freeze({
  get scheduled() { return t('devices.ttPhase.scheduled'); },
  get active() { return t('devices.ttPhase.active'); },
  get waiting() { return t('devices.ttPhase.waiting'); },
  get ended() { return t('devices.ttPhase.ended'); },
  get released() { return t('devices.ttPhase.released'); },
  get cancelled() { return t('devices.ttPhase.cancelled'); },
  get queued() { return t('devices.ttPhase.queued'); },
  get reserved() { return t('devices.ttPhase.reserved'); },
  get granted() { return t('devices.ttPhase.granted'); },
  get in_use() { return t('devices.ttPhase.inUse'); },
  get finishing() { return t('devices.ttPhase.finishing'); },
  get unconfirmed() { return t('devices.ttPhase.unconfirmed'); },
  get running() { return t('devices.ttPhase.running'); },
  get uncertain() { return t('devices.ttPhase.uncertain'); },
  get overrun() { return t('devices.ttPhase.overrun'); }
});
export const FLAG = Object.freeze({
  get late_start() { return t('devices.ttFlag.lateStart'); }, get overlap_next() { return t('devices.ttFlag.overlapNext'); },
  get overrun() { return t('devices.ttFlag.overrun'); }, get peer_offline() { return t('devices.ttFlag.peerOffline'); },
  get 'agent-reservation-running'() { return t('devices.ttFlag.agentRunning'); }
});
export const STATUS = Object.freeze({
  get online() { return t('devices.ttStatus.online'); }, get offline() { return t('devices.ttStatus.offline'); },
  get 'pending-online'() { return t('devices.ttStatus.pendingOnline'); }
});
export const KIND = Object.freeze({ gpu: 'GPU', cpu: 'CPU', get memory() { return t('devices.ttKind.memory'); }, get storage() { return t('devices.ttKind.storage'); } });

// timeZone을 주지 않으므로 Intl과 Date 모두 브라우저(테스트에서는 TZ)의 시간대를 쓴다.
const parts = (
  ms,
  options
) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { hourCycle: 'h23', ...options }).formatToParts(ms).map(p => [p.type, p.value]));
export function localStamp(ms, { date = true } = {}) {
  const p = parts(ms, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${date ? `${p.month}/${p.day} ` : ''}${p.hour}:${p.minute}`;
}
// 시간대 이름(EDT, GMT+9 …). 서머타임이 끝나 같은 벽시계가 두 번 오는 구간도 이름으로 구분된다.
const zoneName = ms => new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(ms).find(p => p.type === 'timeZoneName')?.value || '';
const dayKey = ms => { const p = parts(ms, { year: 'numeric', month: '2-digit', day: '2-digit' });return `${p.year}-${p.month}-${p.day}`; };
export function localRange(startAt, endAt) {
  const from = zoneName(startAt), to = zoneName(endAt), date = dayKey(startAt) !== dayKey(endAt);
  return `${localStamp(startAt)}${from === to ? '' : ` ${from}`} – ${localStamp(endAt, { date })} ${to}`;
}
// <input type="datetime-local"> 값은 브라우저 시간대의 벽시계로 해석한다. 서머타임이 시작해 없는 시각은 거절한다.
// 서머타임이 끝나 두 번 오는 시각은 앞의 것을 쓰되, notBefore보다 이르고 뒤의 것은 이르지 않으면 뒤의 것을 쓴다.
export function toEpoch(local, notBefore = -Infinity) {
  check(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local || ''), t('devices.tt.needTime'));
  const wall = Date.parse(`${local}:00Z`);
  const found = [wall - DAY, wall + DAY].filter(Number.isFinite).map(near => wall + new Date(near).getTimezoneOffset() * 60000)
    .filter(ms => fromEpoch(ms) === local).sort((a, b) => a - b);
  check(found.length, t('devices.tt.noSuchTime'));
  return found.find(ms => ms >= notBefore) ?? found[0];
}
export function fromEpoch(ms) {
  const p = parts(ms, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function check(ok, message) { if (!ok) throw new Error(message); }

// now가 든 날의 0시에서 days일 뒤, hour시(브라우저 시간대). 서머타임이 바뀌는 날은 하루가 24시간이 아니다.
function localTime(now, days, hour = 0) {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
}
// 오늘(0시부터 다음 0시까지)과 7일 보기.
export function windowFor(range, now) {
  const week = range === 'week';
  return { from: localTime(now, 0), to: localTime(now, week ? 7 : 1), range: week ? 'week' : 'today' };
}
const entryName = entry => entry.type === 'manual' ? t('devices.tt.manualBooking') : entry.mode === 'honor' ? t('devices.tt.honorBooking') : t('devices.tt.agentBooking');
export function timelineModel(view, range = 'today', now = view?.now || Date.now()) {
  const { from, to } = windowFor(range, now), span = to - from;
  const rows = (view?.hardware || []).map(hardware => ({ ...hardware, segments: hardware.entries.map(entry => {
    const start = Math.max(entry.startAt, from), end = Math.min(entry.endAt, to);
    if (end <= start) return null;
    return { id: entry.id, taskId: entry.taskId ?? null, type: entry.type, phase: entry.phase, left: (start - from) / span * 100,
      width: Math.max((end - start) / span * 100, 0.8),
      mode: entry.mode
        || null, flags: entry.flags
        || [], label: `${entry.type === 'manual' ? t('devices.tt.manualShort') : entry.mode === 'honor' ? t('devices.tt.honorShort') : t('devices.tt.agent')} · ${PHASE[entry.phase] || entry.phase}`,
          title: `${entryName(entry)} ${localRange(entry.startAt, entry.endAt)} · ${PHASE[entry.phase] || entry.phase}`
            + `${entry.purpose ? ` · ${entry.purpose}` : ''}` };
  }).filter(Boolean) }));
  return { from, to, range: range === 'week' ? 'week' : 'today', now, nowPercent: now >= from && now <= to ? (now - from) / span * 100 : null, rows };
}
function ticks(model) {
  const week = model.range === 'week', span = model.to - model.from;
  return Array.from({ length: week ? 7 : 8 }, (_, i) => {
    const at = week ? localTime(model.from, i) : localTime(model.from, 0, i * 3);
    return `<span class="tt-tick" data-left="${(at - model.from) / span * 100}">`
      + `${week ? localStamp(at).split(' ')[0] : localStamp(at, { date: false })}</span>`;
  }).join('');
}
export function renderTimeline(row, model, { segmentClass = () => '' } = {}) {
  const extra = s => (segmentClass(s) ? ` ${segmentClass(s)}` : '');
  const segments = row.segments.map(s => `<span class="tt-segment ${s.type}${s.mode === 'honor' ? ' honor' : ''} ${s.phase}${extra(s)}`
    + `${s.flags.includes('overrun') ? ' overrun' : ''}" role="listitem" tabindex="0" data-left="${s.left.toFixed(2)}" data-width="`
    + `${s.width.toFixed(2)}" title="${escapeHtml(s.title)}" aria-label="${escapeHtml(s.title)}">${s.width > 9 ? escapeHtml(s.label) : ''}</span>`).join('');
  return `<div class="tt-timeline" role="list" aria-label="${t('devices.tt.aria', escapeHtml(row.name))}"><div class="tt-axis">${ticks(model)}</div>`
    + `<div class="tt-lane">${segments}`
    + `${model.nowPercent === null ? '' : `<span class="tt-now" data-left="${model.nowPercent.toFixed(2)}" aria-label="${t('devices.tt.nowMark')}"></span>`}</div></div>`;
}
function entryRow(entry, readOnly) {
  const manual = entry.type === 'manual';
  const codes = (entry.warnings || []).map(w => w.code), overrun = codes.includes('overrun');
  const HANDOFF = {
    user: t('devices.tt.handoffUser'),
    revoked: t('devices.tt.handoffRevoked'), agent: t('devices.tt.handoffAgent')
  };
  const TEXT = {
    overrun: t('devices.tt.warnOverrun', localStamp(entry.endAt)),
    late_start: t('devices.tt.warnLateStart'),
    overlap_next: t('devices.tt.warnOverlapNext'),
    peer_offline: t('devices.tt.warnPeerOffline'),
    'agent-reservation-running': t('devices.tt.warnAgentRunning')
  };
  const handoff = entry.handoff ? `<span class="source">`
    + `${HANDOFF[entry.handoff.by] || HANDOFF.agent}</span>` : '';
  const warning = codes.map(code => `<span class="source warn">${t('devices.tt.warning', escapeHtml(FLAG[code] || code), escapeHtml(TEXT[code] || ''))}</span>`).join('') + (
    entry.note
      ? `<span class="source">${entry.phase === 'in_use' ? t('devices.tt.noteInUse', escapeHtml(entry.note)) : t('devices.tt.note', escapeHtml(entry.note))}</span>` : ''
  ) + handoff;
  const releasable = !manual && needsRelease(entry, readOnly);
  const action = releasable
    ? `<button data-reservation-action="release" data-id="${escapeHtml(entry.id)}">${t('devices.tt.confirmRelease')}</button>`
    : readOnly
    || !manual
    ? ''
    : entry.phase === 'scheduled'
    ? `<button data-block-action="cancel" data-id="${escapeHtml(entry.id)}">${t('devices.tt.cancel')}</button>`
    : ['active', 'waiting'].includes(entry.phase)
    ? `<button data-block-action="release" data-id="${escapeHtml(entry.id)}">${t('devices.tt.releaseEarly')}</button>`
    : '';
  return `<tr class="${manual ? 'manual' : 'agent'}"><td>${escapeHtml(entryName(entry))}</td><td>${escapeHtml(localRange(entry.startAt, entry.endAt))}</td><td>`
    + `<span class="badge `
    + `${
      ['active', 'running', 'in_use'].includes(entry.phase)
        ? 'working'
        : ['waiting', 'uncertain', 'overrun', 'unconfirmed', 'finishing'].includes(entry.phase)
        || codes.length
        ? 'warning'
        : ''
    }`
    + `">${escapeHtml(PHASE[entry.phase] || entry.phase)}</span>${warning}</td>`
    + `<td>${escapeHtml(entry.purpose || '—')}<span class="source">`
    + `${manual ? t('devices.tt.addedBy', escapeHtml(entry.by)) : entry.mode === 'honor' ? t('devices.tt.honorNote') : t('devices.tt.agent')}</span></td><td>${action}</td></tr>`;
}
const usedText = use => (use.usedMemoryBytes === null ? '—' : `${(use.usedMemoryBytes / 1073741824).toFixed(1)} GiB`);
const percentText = use => (use.utilizationPercent === null ? '—' : `${use.utilizationPercent}%`);
export function renderHardware(row, model, readOnly) {
  const usage = row.unscheduledUse
    ? `<p class="warning-box" role="status">`
      + `<b>${t('devices.tt.unscheduled')}</b>`
      + t('devices.tt.usage', usedText(row.unscheduledUse), percentText(row.unscheduledUse), escapeHtml(localStamp(row.unscheduledUse.since)))
      + `${row.baseline ? t('devices.tt.baseline', usedText(row.baseline), percentText(row.baseline)) : ''}`
      + `${t('devices.tt.usageAdvice')}</p>`
    : '';
  const offline = row.status === 'offline' && row.offlineAt
    ? `<p class="warning-box" role="status"><b>${t('devices.tt.noResponse')}</b>${t('devices.tt.offlineNote', escapeHtml(localStamp(row.offlineAt)))}</p>` : '';
  const marks = (row.presence || []).map(p => `${p.state === 'online' ? STATUS.online : STATUS.offline} ${escapeHtml(localStamp(p.at))}`);
  const history = marks.length ? `<p class="hint">${t('devices.tt.history', marks.join(' · '))}</p>` : '';
  const entries = row.entries.length ? `<div class="table-scroll"><table class="criteria-table timetable-entries"><thead><tr><th>${t('devices.tt.colType')}</th><th>${t('devices.tt.colTime')}</th>`
    + `<th>${t('devices.tt.colStatus')}</th><th>${t('devices.tt.colPurpose')}</th><th></th></tr></thead>`
    + `<tbody>${row.entries.map(e => entryRow(e, readOnly)).join('')}</tbody></table></div>` : `<p class="hint">${t('devices.tt.noEntries')}</p>`;
  return `<section class="card hardware-card" data-resource="${escapeHtml(row.resourceId)}"><div class="section-title"><div><h2>${escapeHtml(row.name)}</h2>`
    + `<p class="hint">${escapeHtml(KIND[row.kind] || row.kind)}${row.details?.memoryBytes ? ` · ${Math.round(row.details.memoryBytes / 1073741824)} GB` : ''}`
    + ` · ${t('devices.tt.device', escapeHtml(String(row.nodeId).slice(0, 8)))}</p></div>`
    + `<span class="badge ${row.status === 'online' ? 'success' : row.status === 'offline' ? 'danger' : 'warning'}">`
    + `${escapeHtml(STATUS[row.status] || row.status || t('devices.tt.unavailable'))}</span></div>${offline}${usage}${renderTimeline(row, model)}${history}${entries}</section>`;
}
// 시간표 맨 위 두 줄(WO-7c): "지금 쓸 수 있나"와 "다음 차례 언제". Timetable.view 응답만 읽는 순수 함수다(DOM·네트워크 없음).
// 사용 중 = 허가·실행 중인 에이전트 예약, 또는 시작해서 아직 끝나지 않은 수동 예약. 응답 없는 하드웨어는 쓸 수 있다고 하지 않는다.
// mineTaskIds: 이 기기에서 열려 있는 목표의 id(내 에이전트의 예약을 알아보는 데 쓴다).
const LIVE = ['reserved', 'running', 'uncertain'];
export function timetableNow(view, now = view?.now || Date.now(), { mineTaskIds = new Set() } = {}) {
  const rows = view?.hardware || [];
  if (!rows.length) return { empty: true, rows: [], next: null, now };
  const items = rows.map(row => {
    const held = row.entries.filter(e => (e.type === 'agent' && LIVE.includes(e.status)) || (e.type === 'manual' && ['active', 'waiting'].includes(e.phase)));
    const upcoming = row.entries.filter(e => e.type === 'manual' && e.phase === 'scheduled'
      && e.startAt > now).sort((a, b) => a.startAt - b.startAt)[0] || null;
    const state = row.status !== 'online' ? 'offline' : held.length ? 'busy' : 'free';
    return { id: row.resourceId, name: row.name, state, until: held.length ? Math.max(...held.map(e => e.endAt)) : null,
      waiting: row.entries.filter(e => e.type === 'agent' && e.status === 'queued').length, upcomingAt: upcoming?.startAt ?? null, entries: row.entries };
  });
  const mine = items.flatMap(item => item.entries.filter(e => e.type === 'agent' && mineTaskIds.has(e.taskId) && ['queued', ...LIVE].includes(e.status))
    .map(e => ({ ...e, hardware: item.name, hardwareUntil: item.until, hardwareState: item.state })));
  const using = mine.find(e => LIVE.includes(e.status)), waiting = mine.find(e => e.status === 'queued');
  const free = items.find(item => item.state === 'free'), soonest = items.filter(item => item.state === 'busy').sort((a, b) => a.until - b.until)[0];
  let next;
  if (using) next = { kind: 'mine-using', hardware: using.hardware, at: using.endAt };
  else if (waiting && waiting.hardwareUntil) next = { kind: 'mine-waiting', hardware: waiting.hardware, at: waiting.hardwareUntil };
  // 기다리는 하드웨어가 비어 있거나 응답이 없으면 "앞 사용이 끝나는 시각"이 없다: 허가를 기다리는 중이거나 응답을 기다리는 중이다.
  else if (waiting && waiting.hardwareState !== 'offline' && waiting.startAt > now) next = { kind: 'mine-scheduled', hardware: waiting.hardware,
    at: waiting.startAt };
  else if (waiting) next = { kind: waiting.hardwareState === 'offline' ? 'mine-offline' : 'mine-granting', hardware: waiting.hardware, at: null };
  else if (free) next = { kind: 'free', hardware: free.name, at: null };
  else if (soonest) next = { kind: 'busy', hardware: soonest.name, at: soonest.until };
  else next = { kind: 'offline', hardware: null, at: null };
  return { empty: false, rows: items.map(({ entries, ...item }) => item), next, now };
}
const NOW_STATE = { get free() { return t('devices.tt.free'); }, get offline() { return t('devices.tt.noResponse'); } };
// 오늘이 아닌 시각에는 날짜(MM/DD)를 함께 보인다.
const whenOf = (ms, now) => localStamp(ms, { date: dayKey(ms) !== dayKey(now) });
export function renderTimetableNow(model) {
  if (!model) return '';
  if (model.empty) {
    return `<section class="card tt-now-card" aria-label="${t('devices.tt.nowTitle')}"><p class="tt-now-line">${t('devices.tt.noHardwareLine')}</p>`
      + `<button type="button" class="quiet" data-view="devices">${t('devices.tt.chooseSharing')}</button></section>`;
  }
  const state = item => item.state === 'busy' ? t('devices.tt.busyUntil', whenOf(item.until, model.now)) : NOW_STATE[item.state];
  const extra = item => [item.waiting ? t('devices.tt.waitingCount', item.waiting) : '', item.state === 'free'
    && item.upcomingAt ? t('devices.tt.upcoming', whenOf(item.upcomingAt, model.now)) : '']
    .filter(Boolean).join(' · ');
  const first = model.rows.map(item => `<span class="tt-now-item" data-state="${item.state}"><b>${escapeHtml(item.name)}</b> ${escapeHtml(state(item))}`
    + `${extra(item) ? ` <span class="hint">${escapeHtml(extra(item))}</span>` : ''}</span>`).join('');
  const n = model.next, at = n.at ? whenOf(n.at, model.now) : '';
  const second = {
    'mine-using': () => t('devices.tt.mineUsing', escapeHtml(n.hardware), at),
    'mine-waiting': () => t('devices.tt.mineWaiting', at, escapeHtml(n.hardware)),
    'mine-scheduled': () => t('devices.tt.mineScheduled', at, escapeHtml(n.hardware)),
    'mine-granting': () => t('devices.tt.mineGranting', escapeHtml(n.hardware)),
    'mine-offline': () => t('devices.tt.mineOffline', escapeHtml(n.hardware)),
    free: () => t('devices.tt.nextFree', escapeHtml(n.hardware || '')),
    busy: () => t('devices.tt.nextBusy', at, escapeHtml(n.hardware || '')),
    offline: () => t('devices.tt.nextOffline')
  }[n.kind]();
  return `<section class="card tt-now-card" aria-label="${t('devices.tt.nowTitle')}"><p class="tt-now-line"><span class="tt-now-label">${t('devices.tt.usableNow')}</span>${first}</p>`
    + `<p class="tt-now-line"><span class="tt-now-label">${t('devices.tt.nextTurn')}</span><span class="tt-now-item">${second}</span></p></section>`;
}
export function renderTimetable(view, { range = 'today', readOnly = false, now = view?.now || Date.now() } = {}) {
  const model = timelineModel(view, range, now);
  if (!model.rows.length) return `<div class="empty"><h2>${t('devices.tt.emptyTitle')}</h2><p>${t('devices.tt.emptyNote')}</p></div>`;
  return model.rows.map(row => renderHardware(row, model, readOnly)).join('');
}
export const hardwareOptions = view => (view?.hardware || []).map(h => `<option value="${escapeHtml(h.resourceId)}">${escapeHtml(h.name)} · `
  + `${escapeHtml(String(h.nodeId).slice(0, 8))}</option>`).join('');
// The page's Content-Security-Policy forbids inline style attributes, so positions travel as data attributes
// and are applied through the CSSOM (which the policy allows) right after the markup is inserted.
export function applyPositions(root) {
  for (const el of root.querySelectorAll('[data-left]')) {
    el.style.left = `${el.dataset.left}%`;
    if (el.dataset.width) el.style.width = `${el.dataset.width}%`;
  }
}
export const timetableNotice = () => t('devices.tt.notice');
