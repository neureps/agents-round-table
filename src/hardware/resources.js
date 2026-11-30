import { id, check, text } from '../core/util.js';
import { blockedByManual } from './timetable.js';
import { honorMode, honorMethods } from './honor/lifecycle.js';
import { settings, markSeen, markOffline } from './shared-hardware.js';
import { m } from '../../public/i18n/index.js';

const key = 'resource-scheduler-v1';
const live = new Set(['reserved', 'running', 'uncertain']);
const terminal = new Set(['completed', 'cancelled', 'failed']);
const positive = n => Number.isSafeInteger(n) && n > 0;

// One authoritative hub database. Callers must derive actor identity from an
// authenticated agent connection, never from untrusted request JSON.
export class ResourceScheduler {
  // nodeId: 이 스케줄러를 가진 주관 기기. 주관 기기 자신의 하드웨어는 소식이 끊겼는지 따지지 않는다.
  constructor(store, { now = Date.now, nodeId = null } = {}) {
    this.store = store;
    this.now = now;
    this.nodeId = nodeId;
    this.modes = new Map();
    this.registerMode('honor', honorMode);
  }
  // 예약 방식(mode) 플러그인: {fields, keepInterval, onStart(r), onRecover(scheduler, state, now), onTick(scheduler, state, now), canPromote(state, r)}.
  // 스케줄러는 일반 예약만 알고, 방식별 규칙은 플러그인이 맡는다.
  registerMode(name, mode) { this.modes.set(name, mode); }
  modeOf(r) { return r.mode ? this.modes.get(r.mode) : null; }
  state() { return this.store.get('meta', key) || { id: key, resources: [], reservations: [], sequence: 0 }; }
  snapshot() { return this.state(); }
  change(fn) {
    return this.store.transaction(() => {
      const state = this.state(), result = fn(state);
      this.store.put('meta', state);
      return result;
    });
  }
  agent(actor) {
    check(actor?.kind === 'agent', m('srvdevices.booking.agentOnly'), 403);
    return { nodeId: text(actor.nodeId, 'nodeId', 200), sessionId: text(actor.sessionId, 'sessionId', 200) };
  }
  register(actor, input) {
    const owner = this.agent(actor);
    const localId = text(input.localId, 'localId', 200);
    check(['gpu', 'cpu', 'memory', 'storage'].includes(input.kind), m('srvdevices.hardware.kindUnsupported'));
    const details = {};
    for (const field of ['model', 'vendor', 'backend', 'os', 'architecture'])
      if (input.details?.[field] !== undefined) details[field] = text(input.details[field], field, 200);
    for (const field of ['memoryBytes', 'cores', 'capacityBytes']) {
      if (input.details?.[field] !== undefined) {
        check(positive(input.details[field]), m('srvdevices.hardware.capacity'));
        details[field] = input.details[field];
      }
    }
    return this.change(state => {
      let resource = state.resources.find(r => r.nodeId === owner.nodeId && r.localId === localId);
      if (resource) check(resource.kind === input.kind, m('srvdevices.hardware.kindFixed'));
      else {
        resource = { id: id(), nodeId: owner.nodeId, localId, kind: input.kind };
        state.resources.push(resource);
      }
      Object.assign(resource, { name: text(input.name, 'name', 200), details });
      markSeen(this.store, resource, this.now());
      return resource;
    });
  }
  setOnline(actor, resourceId, online) {
    const owner = this.agent(actor);
    check(typeof online === 'boolean', m('srvdevices.booking.needOnline'));
    return this.change(state => {
      const r = state.resources.find(r => r.id === resourceId);
      check(r?.nodeId === owner.nodeId, m('srvdevices.booking.ownerOnly'), 403);
      if (online) markSeen(this.store, r, this.now());
      else {
        r.lastSeenAt = this.now();
        markOffline(this.store, r, this.now());
      }
      if (online) this.promote(state, resourceId);
      return r;
    });
  }
  reserve(actor, input) {
    const owner = this.agent(actor);
    const requestId = text(input.requestId, 'requestId', 200);
    check(positive(input.durationMs) && input.durationMs <= 7 * 86400000, m('srvdevices.booking.duration'));
    check(Number.isSafeInteger(input.startAt) && input.startAt >= 0, m('srvdevices.booking.needStart'));
    const fields = {
      resourceId: text(input.resourceId, 'resourceId', 200),
      taskId: text(input.taskId, 'taskId', 200),
      purpose: text(input.purpose, 'purpose', 2000),
      startAt: input.startAt,
      durationMs: input.durationMs
    };
    return this.change(state => {
      const previous = state.reservations.find(r => r.nodeId === owner.nodeId && r.sessionId === owner.sessionId && r.requestId === requestId);
      if (previous) {
        check(JSON.stringify(previous.request) === JSON.stringify(fields), m('srvdevices.booking.sameRequest'), 409);
        return previous;
      }
      check(state.resources.some(r => r.id === fields.resourceId && !r.removedAt), m('srvdevices.hardware.notFound'), 404);
      // `honor` = a promise-based reservation: everyone follows the timetable; nothing forces or verifies that a process ends.
      const reservation = {
        id: id(),
        ...owner,
        requestId,
        request: fields,
        ...fields,
        ...(this.modes.get(input.mode)?.fields || {}),
        sequence: ++state.sequence,
        status: 'queued',
        createdAt: this.now(),
        estimatedEndAt: fields.startAt + fields.durationMs
      };
      state.reservations.push(reservation);
      this.store.event('resource.queued', { reservationId: reservation.id, resourceId: fields.resourceId }, this.now());
      this.promote(state, fields.resourceId);
      return reservation;
    });
  }
  promote(state, resourceId) {
    if (!state.resources.find(r => r.id === resourceId)?.online || state.reservations.some(r => r.resourceId === resourceId && live.has(r.status))) return;
    // A reservation whose own interval would overlap a manual timetable block waits; the first one that fits is granted.
    const next = state.reservations.filter(
      r => r.resourceId === resourceId && r.status === 'queued' && r.startAt <= this.now()
    ).sort((a,b) => a.startAt - b.startAt || a.sequence - b.sequence)
      .find(r => (this.modeOf(r)?.canPromote?.(state, r) ?? true) && !blockedByManual(state, resourceId, r.startAt, r.durationMs, this.now()));
    if (!next) return;
    next.status = 'reserved';
    next.grantedAt = this.now();
    next.estimatedEndAt = this.now() + next.durationMs;
    // Persistent event: consumers reconcile by reservation ID, never blindly
    // replay work after reconnecting or after an acknowledgement is lost.
    this.store.event(
      'resource.granted',
      { reservationId: next.id, resourceId, nodeId: next.nodeId, sessionId: next.sessionId, taskId: next.taskId },
      this.now()
    );
  }
  tick() {
    return this.change(state => {
      const now = this.now();
      for (const mode of this.modes.values()) mode.onTick?.(this, state, now);       // 예약 방식별 표시·플래그 갱신(약속 기반의 늦은 시작·구간 초과 등)
      this.checkPresence(state, now);
      this.expireUnstarted(state, now);
      for (const r of state.resources) this.promote(state, r.id);
      return state;
    });
  }
  // 시작 유예: 같은 에이전트 목표의 묶음 예약이 모두 reserved이고 그 공유 하드웨어가 모두 online이 된 때부터 lateStartMs(기본 10분) 안에 시작하지 않으면 취소한다(사라진 에이전트의 고아 예약).
  // 묶음의 다른 예약이 아직 대기 중이거나 공유 하드웨어가 오프라인인 동안에는 시한이 흐르지 않는다. 시작한 예약(running)은 건드리지 않는다.
  expireUnstarted(state, now) {
    const { lateStartMs } = settings(this.store), open = state.reservations.filter(r => ['queued', 'reserved'].includes(r.status));
    const online = id => state.resources.find(r => r.id === id)?.online === true;
    const reserved = open.filter(x => x.status === 'reserved');
    for (const r of reserved) {
      const group = open.filter(x => x.nodeId === r.nodeId && x.sessionId === r.sessionId && x.taskId === r.taskId);
      if (group.every(x => x.status === 'reserved' && online(x.resourceId))) r.readyAt ??= now;
      else delete r.readyAt;
    }
    // 약속 기반 예약은 유예가 지나면 취소하지 않고 질의를 올린다(응답 유예 안에 답이 없을 때 같은 회수 경로로 취소한다). 규칙은 하나다: honor/lifecycle.js startCheck.
    for (const r of reserved.filter(x => x.mode === 'honor' && x.readyAt)) this.startCheck(state, r, r.readyAt, now);
    // 묶음이 아직 준비되지 않았거나 하드웨어가 응답하지 않는 동안에는 열린 질의의 응답 시한도 흐르지 않는다(돌아온 뒤부터 다시 잰다).
    for (const r of reserved.filter(x => x.mode === 'honor' && !x.readyAt && x.honor?.startQuery)) {
      r.honor.startQuery.answerBy = Math.max(r.honor.startQuery.answerBy, now + settings(this.store).startAnswerMs);
    }
    for (const r of reserved.filter(x => x.mode !== 'honor' && x.readyAt && now - x.readyAt > lateStartMs)) {      // 묶음의 판정을 모두 끝낸 뒤에 취소한다
      r.status = 'cancelled';
      r.finishedAt = now;
      r.cancelReason = 'start-timeout';
      this.store.event('resource.reservation_expired', { reservationId: r.id, resourceId: r.resourceId, nodeId: r.nodeId, readyAt: r.readyAt }, now);
    }
  }
  // 공유 하드웨어가 staleMs 넘게 소식이 없으면 오프라인으로 표시한다(승인 대상에서 빠지고 이벤트를 한 번 남긴다). 다시 등록·관측되면 온라인으로 돌아온다.
  checkPresence(state, now) {
    const { staleMs } = settings(this.store);
    for (const r of state.resources) {
      if (r.shared !== true || r.online !== true) continue;
      if (r.nodeId === this.nodeId) r.lastSeenAt = now;
      else if (r.lastSeenAt && now - r.lastSeenAt > staleMs) markOffline(this.store, r, now);
    }
  }
  owned(state, actor, reservationId) {
    const owner = this.agent(actor), r = state.reservations.find(r => r.id === reservationId);
    check(r && r.nodeId === owner.nodeId && r.sessionId === owner.sessionId, m('srvdevices.booking.notOwner'), 403);
    return r;
  }
  start(actor, reservationId, executionId) {
    executionId = text(executionId, 'executionId', 200);
    return this.change(state => {
      const r = this.owned(state, actor, reservationId);
      if (r.status === 'running' && r.executionId === executionId) return { reservation: r, shouldStart: false };
      check(r.status === 'reserved', m('srvdevices.booking.waitGrant'), 409);
      check(state.resources.find(x => x.id === r.resourceId)?.online, m('srvdevices.booking.hardwareOffline'), 409);
      // An honor reservation keeps the interval promised at grant time; only executor-backed ones restart their clock here.
      const mode = this.modeOf(r);
      // 약속 기반은 승인 때 약속한 구간을 유지한다
      r.status = 'running';
      r.executionId = executionId;
      r.startedAt = this.now();
      if (!mode?.keepInterval) r.estimatedEndAt = this.now() + r.durationMs;
      mode?.onStart?.(r);
      this.store.event('resource.started', { reservationId, executionId }, this.now());
      return { reservation: r, shouldStart: true };
    });
  }
  finish(actor, reservationId, { executionId, outcome = 'completed', evidence } = {}) {
    check(['completed', 'failed'].includes(outcome), m('srvdevices.booking.needOutcome'));
    evidence = text(evidence, m('srvdevices.label.endEvidence'), 2000);
    return this.change(state => {
      const r = this.owned(state, actor, reservationId);
      // 약속 기반 예약은 일반 종료로 끝낼 수 없다: 종료 보고(finish_reported) → 확인 질의 → 확인(confirmed) 또는 사용자 반납 확인만 통과한다.
      // 한 가지 예외는 사용이 시작되지 않은 채(시작 통보 전, 상태 granted) 끝나는 실패다: 요청이 보내지지 않았거나(not_sent·refused) 거절돼
      // 하드웨어를 쓴 적이 없으므로 이것은 반납이 아니라 정리다(RESOURCES: 미발송은 즉시 failed). 그 어느 경우도 completed는 안 된다.
      // 이미 끝난 예약에 대한 같은 결과의 반복 호출은 아래에서 그대로 멱등하게 돌려준다.
      check(r.mode !== 'honor' || terminal.has(r.status) || (outcome === 'failed' && (r.honor?.state || 'granted') === 'granted'),
        m('srvdevices.booking.honorProcedure'), 409);
      check(r.executionId && r.executionId === executionId, m('srvdevices.booking.executionMismatch'), 409);
      if (terminal.has(r.status)) {
        check(r.status === outcome, m('srvdevices.booking.outcomeMismatch'), 409);
        return r;
      }
      check(['running', 'uncertain'].includes(r.status), m('srvdevices.booking.notRunning'), 409);
      r.status = outcome;
      r.finishedAt = this.now();
      r.evidence = evidence;
      this.store.event('resource.finished', { reservationId, executionId, outcome }, this.now());
      this.promote(state, r.resourceId);
      return r;
    });
  }
  cancel(actor, reservationId) {
    return this.change(state => {
      const r = this.owned(state, actor, reservationId);
      check(['queued', 'reserved', 'cancelled'].includes(r.status), m('srvdevices.booking.runningNeedsEnd'), 409);
      r.status = 'cancelled';
      r.finishedAt = this.now();
      this.promote(state, r.resourceId);
      return r;
    });
  }
  extend(actor, reservationId, estimatedEndAt) {
    check(Number.isSafeInteger(estimatedEndAt) && estimatedEndAt > this.now() && estimatedEndAt <= this.now() + 7 * 86400000, m('srvdevices.booking.newEnd'));
    return this.change(state => {
      const r = this.owned(state, actor, reservationId);
      check(['reserved', 'running'].includes(r.status), m('srvdevices.booking.extendState'), 409);
      check(estimatedEndAt >= r.estimatedEndAt, m('srvdevices.booking.extendAfter'));
      r.estimatedEndAt = estimatedEndAt;
      this.store.event('resource.extended', { reservationId, estimatedEndAt }, this.now());
      return r;
    });
  }
  recover() {
    return this.change(state => {
      for (const r of state.reservations) if (r.status === 'running') r.status = 'uncertain';
      for (const mode of this.modes.values()) mode.onRecover?.(this, state, this.now());
      for (const r of state.resources) r.online = false;
      return state;
    });
  }
}

// 약속 기반 예약의 통보·반납 확인 메서드를 붙인다(수명주기는 honor/lifecycle.js).
for (const [name, method] of Object.entries(honorMethods))
  Object.defineProperty(ResourceScheduler.prototype, name, { value: method, writable: true, configurable: true });
