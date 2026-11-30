import { createHash } from 'node:crypto';
import { check } from '../core/util.js';
import { holders, occupancy } from './timetable.js';
import { m } from '../../public/i18n/index.js';

// 공유 하드웨어: 기기가 공유하기로 고른 하드웨어. 시간표에는 shared 표시가 켜진 하드웨어만 나온다.
// 공유 하드웨어 레코드(state.resources)에 shared·sharedAt·sharedBy를 덧붙이며 scheduler 상태와 같은 트랜잭션으로 바뀐다.
// lateStartMs: 시작 유예. 허가 뒤(묶음 전체가 reserved·online) 이 시간 안에 시작이 없으면, 약속 기반 예약은 결정함에 "정말 쓸까요?"를 올리고
// 다른 방식의 예약은 취소한다. startAnswerMs: 그 질의에 답할 유예. 무응답이면 회수한다(하드웨어가 사용 중으로 보이면 회수하지 않고 질의를 바꾼다).
// 약속 기반 예약은 구간이 시작된 뒤 이 시간 안에 시작 통보가 없으면 늦은 시작으로도 표시한다.
// confirmMs/confirmGapMs/confirmMaxAsks: the hand-over confirmation.
export const DEFAULT_SETTINGS = {
  staleMs: 45000,
  observeMs: 30000,
  memoryBytes: 2147483648,
  utilizationPercent: 40,
  lateStartMs: 600000,
  startAnswerMs: 600000,
  confirmMs: 300000,
  confirmMaxAsks: 3,
  confirmGapMs: 300000
};
const SETTINGS_KEY = 'timetable-settings';

export function settings(store) {
  const saved = store.get('meta', SETTINGS_KEY) || {};
  return { ...DEFAULT_SETTINGS, ...Object.fromEntries(Object.keys(DEFAULT_SETTINGS).filter(k => Number.isFinite(saved[k])).map(k => [k, saved[k]])) };
}
export function saveSettings(store, input) {
  check(input && typeof input === 'object' && Object.keys(input).every(k => k in DEFAULT_SETTINGS), m('srvdevices.timetable.settings'));
  const range = {
    staleMs: [5000, 3600000],
    observeMs: [5000, 600000],
    memoryBytes: [0, 2 ** 50],
    utilizationPercent: [0, 100],
    lateStartMs: [60000, 86400000],
    startAnswerMs: [60000, 86400000],
    confirmMs: [30000, 3600000],
    confirmMaxAsks: [1, 10],
    confirmGapMs: [30000, 3600000]
  };
  const next = { ...settings(store) };
  for (const [key, value] of Object.entries(input)) {
    check(Number.isFinite(value) && value >= range[key][0] && value <= range[key][1], m('srvdevices.timetable.range', key));
    next[key] = value;
  }
  store.put('meta', { id: SETTINGS_KEY, ...next });
  return next;
}

// pending-online: 공유는 정해졌지만 참여 기기가 아직 등록하지 않았다. offline이어도 레코드와 시간표는 유지한다.
export function hardwareStatus(resource, now, staleMs = DEFAULT_SETTINGS.staleMs) {
  if (!resource.lastSeenAt) return 'pending-online';
  return resource.online === true && now - resource.lastSeenAt <= staleMs ? 'online' : 'offline';
}

// 관측으로 본 이 하드웨어의 사용: 'busy'(최근 관측이 기준값보다 임계값 이상 늘었다), 'idle'(최근 관측이 있고 늘지 않았다), 'unknown'(기준값이나 최근 관측이 없다).
// unknown은 정보가 없는 것이다: busy도 idle도 아니다.
export function observedUse(resource, limits, now) {
  const seen = resource?.lastObserved, base = resource?.baseline;
  if (!seen || !base || !(now - seen.at <= limits.staleMs)) return 'unknown';
  const memory = Number.isFinite(seen.usedMemoryBytes) && seen.usedMemoryBytes - (base.usedMemoryBytes ?? 0) >= limits.memoryBytes;
  const util = Number.isFinite(seen.utilizationPercent) && seen.utilizationPercent - (base.utilizationPercent ?? 0) >= limits.utilizationPercent;
  return memory || util ? 'busy' : 'idle';
}
export const looksBusy = (resource, limits, now) => observedUse(resource, limits, now) === 'busy';

// 응답 상태 변화는 한 번씩만 기록한다: 이벤트(hardware.offline/online)과 공유 하드웨어 레코드의 최근 기록(presence, 시간표 화면 표시용).
// offlineAt이 있으면 오프라인으로 표시된 상태이며, 소식이 다시 오면 hardware.online을 한 번 내고 지운다.
function notePresence(resource, state, at) { resource.presence = [...(resource.presence || []), { state, at }].slice(-8); }
export function markOffline(store, resource, now) {
  resource.online = false;
  if (resource.offlineAt) return false;
  resource.offlineAt = now;
  notePresence(resource, 'offline', now);
  const { id: resourceId, nodeId, localId } = resource;
  store.event('hardware.offline', { resourceId, nodeId, localId, lastSeenAt: resource.lastSeenAt || null }, now);
  return true;
}
export function markSeen(store, resource, now) {
  resource.lastSeenAt = now;
  resource.online = true;
  if (!resource.offlineAt) return false;
  const offlineAt = resource.offlineAt;
  delete resource.offlineAt;
  notePresence(resource, 'online', now);
  store.event('hardware.online', { resourceId: resource.id, nodeId: resource.nodeId, localId: resource.localId, offlineAt }, now);
  return true;
}

// 공유 하드웨어 id는 기기와 localId에서 결정적으로 만든다. 기기를 내보내도 레코드는 지우지 않고(retire) 다시 합류하면 같은 레코드를 되살리므로
// 같은 id와 기준값·접속 이력이 이어진다. 수동 예약은 이어지지 않는다(일반 내보내기는 남아 있으면 거부하고, 강제 내보내기는 취소한다).
export function sharedResourceId(nodeId, localId) {
  const h = createHash('sha256').update(`shared:${nodeId}:${localId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export class SharedHardware {
  // scheduler는 쓰기용(이 기기의 상태). reader는 읽기용 유효 상태로, 참여 기기에서는 주관 기기에서 받은 스냅샷을 가리킨다.
  constructor(scheduler, { store, now = Date.now, reader = scheduler } = {}) {
    this.scheduler = scheduler;
    this.reader = reader;
    this.store = store;
    this.now = now;
  }
  settings() { return settings(this.store); }
  // 이미 등록된 공유 하드웨어의 공유 여부를 바꾼다(주관 기기 자신의 하드웨어, 또는 승인된 참여 기기의 하드웨어).
  share(resourceId, shared, by) {
    check(typeof shared === 'boolean', m('srvdevices.shared.flag'));
    return this.scheduler.change(state => {
      const now = this.now(), resource = state.resources.find(r => r.id === resourceId);
      check(resource && !resource.removedAt, m('srvdevices.hardware.notFound'), 404);
      if (!shared)
        check(
          !holders(state, resource.id).length
            && !occupancy(state, resource.id, now).length
            && !state.reservations.some(r => r.resourceId === resource.id && r.status === 'queued'),
          m('srvdevices.shared.inUse'),
          409
        );
      if ((resource.shared === true) !== shared) {
        resource.shared = shared;
        if (shared) {
          resource.sharedAt = now;
          resource.sharedBy = by || null;
        } else {
          delete resource.sharedAt;
          delete resource.sharedBy;
          delete resource.unscheduledUse;
        }
        this.store.event(
          shared ? 'hardware.shared' : 'hardware.unshared',
          { resourceId: resource.id, nodeId: resource.nodeId, localId: resource.localId },
          now
        );
      }
      return { ...resource, status: hardwareStatus(resource, now, this.settings().staleMs) };
    });
  }
  // 합류 승인에서 scheduler.change 안에서 호출한다. 참여 기기가 register하기 전에 공유 하드웨어 레코드(pending-online)를 먼저 만든다.
  // 같은 (nodeId, localId)로 나중에 scheduler.register가 오면 이 레코드를 그대로 갱신한다.
  record(state, { nodeId, localId, kind, name, details }, by) {
    const now = this.now();
    let resource = state.resources.find(r => r.nodeId === nodeId && r.localId === localId);
    if (resource) {
      check(resource.kind === kind, m('srvdevices.hardware.kindFixed'), 409);
      if (resource.removedAt) {
        // 내보냈던 기기가 다시 합류했다: 기준값·접속 이력은 남기고 등록 전(pending-online) 상태로 되살린다.
        delete resource.removedAt;
        delete resource.lastSeenAt;
        resource.online = false;
        if (name) resource.name = name;
        if (details) resource.details = details;
      }
    } else {
      resource = { id: sharedResourceId(nodeId, localId), nodeId, localId, kind, name, details: details || {}, online: false };
      state.resources.push(resource);
    }
    if (resource.shared !== true) {
      resource.shared = true;
      resource.sharedAt = now;
      resource.sharedBy = by || null;
      this.store.event('hardware.shared', { resourceId: resource.id, nodeId, localId }, now);
    }
    return resource;
  }
  // 기기를 내보낼 때(scheduler.change 안): 레코드는 지우지 않고 공유를 끄고 removedAt을 둔다. 목록·시간표·후보에서는 보이지 않는다.
  retire(state, nodeId) {
    const now = this.now();
    for (const resource of state.resources.filter(r => r.nodeId === nodeId)) {
      resource.shared = false;
      resource.online = false;
      resource.removedAt = now;
      delete resource.sharedAt;
      delete resource.sharedBy;
      delete resource.unscheduledUse;
    }
  }
  // A device credential may register only hardware that was approved as shared; anything else is refused.
  registerShared(actor, resource) {
    const known = this.scheduler.snapshot().resources.find(r => r.nodeId === actor.nodeId && r.localId === String(resource?.localId) && r.shared === true);
    check(known, m('srvdevices.shared.notApproved'), 403);
    return this.scheduler.register({ kind: 'agent', nodeId: actor.nodeId, sessionId: actor.sessionId }, resource);
  }
  list() {
    // 참여 기기는 주관 기기의 시각으로 판정한다
    const now = this.now() + (this.reader.clockOffset?.() || 0), staleMs = this.settings().staleMs;
    return this.reader.snapshot().resources.filter(r => r.shared === true).map(r => ({ ...r, status: hardwareStatus(r, now, staleMs) }));
  }
  // 기준값을 지금 관측값으로 다시 잡는다(resourceId를 생략하면 공유 하드웨어 전체). 관측된 적 없으면 다음 관측값이 기준이 된다.
  resetBaseline(resourceId) {
    return this.scheduler.change(state => {
      const now = this.now(), targets = state.resources.filter(r => r.shared === true && (!resourceId || r.id === resourceId));
      check(!resourceId || targets.length, m('srvdevices.hardware.notFound'), 404);
      for (const r of targets) {
        if (r.lastObserved) r.baseline = { usedMemoryBytes: r.lastObserved.usedMemoryBytes, utilizationPercent: r.lastObserved.utilizationPercent, at: now };
        else delete r.baseline;
        delete r.unscheduledUse;
        this.store.event('hardware.baseline_reset', { resourceId: r.id, nodeId: r.nodeId, localId: r.localId }, now);
      }
      return targets.map(r => r.id);
    });
  }
  // 참여 기기가 보낸 GPU별 사용량. 시간표상 비어 있는 시간에 임계값을 넘으면 경고만 표시한다(막지 않는다).
  observe(nodeId, usage) {
    check(Array.isArray(usage) && usage.length <= 64, m('srvdevices.shared.usageFormat'));
    return this.scheduler.change(state => {
      const now = this.now(), limits = this.settings(), flagged = [];
      for (const item of usage) {
        const resource = state.resources.find(r => r.nodeId === nodeId && r.localId === String(item?.localId) && r.shared === true);
        if (!resource) continue;
        const memory = Number.isFinite(item.usedMemoryBytes)
          ? item.usedMemoryBytes
          : null, util = Number.isFinite(item.utilizationPercent)
          ? item.utilizationPercent
          : null;
        if (memory === null && util === null) continue;                  // 관측값이 없는 하드웨어는 표시하지 않는다.
        markSeen(this.store, resource, now);
        // 기준값은 예약·수동 구간이 없는 시점에 처음 관측한 값이다(예약된 사용 중이면 다음 관측까지 미룬다). 기준보다 임계값 이상 늘어난 사용만 경고한다.
        const planned = holders(state, resource.id).length > 0 || occupancy(state, resource.id, now).some(b => b.startAt <= now);
        if (!planned) resource.baseline ||= { usedMemoryBytes: memory, utilizationPercent: util, at: now };
        resource.lastObserved = { usedMemoryBytes: memory, utilizationPercent: util, at: now };
        const base = resource.baseline || {};
        const grewMemory = memory !== null && memory - (base.usedMemoryBytes ?? 0) >= limits.memoryBytes;
        const grewUtil = util !== null && util - (base.utilizationPercent ?? 0) >= limits.utilizationPercent;
        const busy = grewMemory || grewUtil;
        if (busy && !planned) {
          const first = !resource.unscheduledUse;
          resource.unscheduledUse = { since: resource.unscheduledUse?.since || now, lastSeenAt: now, usedMemoryBytes: memory, utilizationPercent: util };
          if (first)
            this.store.event(
              'hardware.unscheduled_use',
              { resourceId: resource.id, nodeId, localId: resource.localId, usedMemoryBytes: memory, utilizationPercent: util },
              now
            );
          flagged.push(resource.id);
        } else delete resource.unscheduledUse;
      }
      return flagged;
    });
  }
}
