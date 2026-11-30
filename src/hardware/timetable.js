import { id, check, text } from '../core/util.js';
import { honorView } from './honor/view.js';
import { m } from '../../public/i18n/index.js';

// 시간표: 공유 하드웨어의 수동 예약(manual-block)과 에이전트 예약을 한 표로 본다.
// 수동 예약은 scheduler 상태(state.blocks) 안에 둔다. 그래야 수동 예약과 겹치는 에이전트 예약의 대기·승급을
// 같은 트랜잭션에서 판단한다. 이 모듈은 scheduler를 가져오지 않는다(resources.js가 이 모듈을 쓴다).
export const MAX_BLOCK_MS = 7 * 86400000;
export const overlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && aEnd > bStart;

// 아직 끝나지 않은 수동 예약 구간. 취소·조기 반납된 예약은 더 이상 점유가 아니다.
export function occupancy(state, resourceId, now) {
  return (state.blocks || []).filter(b => b.resourceId === resourceId && b.status === 'scheduled' && b.endAt > now);
}
// 에이전트 예약이 지금부터 durationMs 동안 쓰면 수동 예약과 겹치는가. 겹치면 queued로 둔다.
export function blockedByManual(state, resourceId, startAt, durationMs, now) {
  const from = Math.max(now, startAt);
  return occupancy(state, resourceId, now).some(b => overlaps(from, from + durationMs, b.startAt, b.endAt));
}
// 지금 이 공유 하드웨어를 실제로 쓰고 있는(또는 쓰기로 허가된) 에이전트 예약.
const holding = new Set(['reserved', 'running', 'uncertain']);
export const holders = (state, resourceId) => state.reservations.filter(r => r.resourceId === resourceId && holding.has(r.status));

// 등록 시 경고: 이미 허가·실행 중인 에이전트 예약이 구간과 겹치면 수동 예약은 그 실제 종료 뒤로 밀린다(끊지 않는다).
export function warningsFor(state, block) {
  return holders(state, block.resourceId).filter(r => overlaps(block.startAt, block.endAt, r.grantedAt || r.startedAt || 0, r.estimatedEndAt || 0))
    .map(r => ({ code: 'agent-reservation-running', reservationId: r.id, status: r.status, estimatedEndAt: r.estimatedEndAt || null }));
}
// 화면과 API용 구간 상태. 시작 시각이 지났어도 에이전트 예약이 아직 쓰고 있으면 waiting이다.
export function phase(state, block, now) {
  if (block.status !== 'scheduled') return block.status;
  if (now < block.startAt) return 'scheduled';
  if (now >= block.endAt) return 'ended';
  return holders(state, block.resourceId).length ? 'waiting' : 'active';
}

// One agent reservation as the table shows it. A promise-based (honor) reservation reports its own lifecycle (honorView);
// an executor-backed one keeps the scheduler status.
function agentEntry(snapshot, r, now, staleMs) {
  const honor = r.mode === 'honor', held = ['running', 'uncertain'].includes(r.status);
  const view = honor ? honorView(snapshot, r, now, staleMs, held) : { warnings: [], phase: r.status, note: null, asks: 0 };
  return {
    type: 'agent',
    id: r.id,
    startAt: r.status === 'queued' ? r.startAt : (r.grantedAt || r.startedAt || r.startAt),
    endAt: r.estimatedEndAt || r.startAt + r.durationMs,
    purpose: r.request?.purpose || '',
    by: r.nodeId,
    taskId: r.taskId ?? null,      // 홈 시간표가 막대 색을 프로젝트로 정하는 데 쓴다
    mode: r.mode || null,
    status: r.status,
    verification: honor ? 'honor' : 'executor',
    phase: view.phase,
    warnings: view.warnings,
    flags: view.warnings.map(w => w.code),
    note: view.note,
    handoff: r.handoff || null,
    asks: view.asks
  };
}

export class Timetable {
  constructor(scheduler, { store, now = Date.now } = {}) {
    this.scheduler = scheduler;
    this.store = store;
    this.now = now;
  }
  // 수동 예약 등록. 시작은 지금 이후여야 하고 같은 하드웨어의 수동 예약끼리는 겹칠 수 없다.
  create(input, createdBy) {
    check(input && typeof input === 'object' && Object.keys(input).every(k => ['resourceId', 'startAt', 'endAt', 'purpose'].includes(k)), m('srvdevices.timetable.entry'));
    const startAt = input.startAt, endAt = input.endAt;
    check(Number.isSafeInteger(startAt) && Number.isSafeInteger(endAt), m('srvdevices.timetable.needTimes'));
    const purpose = text(input.purpose, m('srvdevices.label.purpose'), 500);
    return this.scheduler.change(state => {
      const now = this.now(), resource = state.resources.find(r => r.id === input.resourceId);
      check(resource?.shared === true && !resource.removedAt, m('srvdevices.timetable.sharedOnly'), 404);
      check(startAt >= now, m('srvdevices.timetable.noPast'));
      check(endAt > startAt && endAt - startAt <= MAX_BLOCK_MS, m('srvdevices.timetable.endRange'));
      check(!occupancy(state, resource.id, now).some(b => overlaps(startAt, endAt, b.startAt, b.endAt)), m('srvdevices.timetable.overlap'), 409);
      const block = {
        id: id(),
        kind: 'manual-block',
        resourceId: resource.id,
        startAt,
        endAt,
        purpose,
        createdBy: text(createdBy, m('srvdevices.label.createdBy'), 200),
        createdAt: now,
        status: 'scheduled'
      };
      (state.blocks ||= []).push(block);
      this.store?.event('timetable.block.created', { blockId: block.id, resourceId: resource.id, startAt, endAt }, now);
      return { block: { ...block, phase: phase(state, block, now) }, warnings: warningsFor(state, block) };
    });
  }
  // 시작 전에만 취소할 수 있다. 시작 뒤에는 조기 반납만 가능하다.
  cancel(blockId) {
    return this.scheduler.change(state => {
      const now = this.now(), block = (state.blocks || []).find(b => b.id === blockId);
      check(block, m('srvdevices.timetable.noBlock'), 404);
      check(block.status === 'scheduled', m('srvdevices.timetable.closedBlock'), 409);
      check(now < block.startAt, m('srvdevices.timetable.startedBlock'), 409);
      block.status = 'cancelled';
      block.cancelledAt = now;
      this.store?.event('timetable.block.cancelled', { blockId, resourceId: block.resourceId }, now);
      this.scheduler.promote(state, block.resourceId);
      return { ...block, phase: 'cancelled' };
    });
  }
  // 시작한 수동 예약을 끝내고 공유 하드웨어를 즉시 돌려준다. 대기 중인 에이전트 예약이 승급된다.
  release(blockId) {
    return this.scheduler.change(state => {
      const now = this.now(), block = (state.blocks || []).find(b => b.id === blockId);
      check(block, m('srvdevices.timetable.noBlock'), 404);
      check(block.status === 'scheduled', m('srvdevices.timetable.closedBlock'), 409);
      check(now >= block.startAt && now < block.endAt, m('srvdevices.timetable.earlyRelease'), 409);
      block.status = 'released';
      block.releasedAt = now;
      block.plannedEndAt = block.endAt;
      block.endAt = now;
      this.store?.event('timetable.block.released', { blockId, resourceId: block.resourceId }, now);
      this.scheduler.promote(state, block.resourceId);
      return { ...block, phase: 'released' };
    });
  }
  // 사용자의 "반납 확인"(주관 기기만). 확인 대기·구간 초과·불확실 상태의 약속 기반 예약을 에이전트 확인 없이 돌려받는다.
  releaseReservation(reservationId) { return this.scheduler.userRelease(reservationId); }
  // 읽기 전용 표: 공유 하드웨어별 수동 예약과 에이전트 예약. snapshot은 주관 기기 상태이거나 참여 기기가 받은 사본이다.
  static view(snapshot, now = Date.now(), { staleMs = 45000 } = {}) {
    const state = { resources: snapshot.resources || [], reservations: snapshot.reservations || [], blocks: snapshot.blocks || [] };
    return { now, hardware: state.resources.filter(r => r.shared === true).map(resource => ({
      resourceId: resource.id, nodeId: resource.nodeId, localId: resource.localId, kind: resource.kind, name: resource.name,
      details: resource.details, online: resource.online === true, lastSeenAt: resource.lastSeenAt || null,
      unscheduledUse: resource.unscheduledUse || null, baseline: resource.baseline || null,
      presence: resource.presence || [], offlineAt: resource.offlineAt || null,
      entries: [
        ...state.blocks.filter(b => b.resourceId === resource.id && b.status !== 'cancelled')
          .map(b => ({
            type: 'manual',
            id: b.id,
            startAt: b.startAt,
            endAt: b.endAt,
            purpose: b.purpose,
            by: b.createdBy,
            phase: phase(state, b, now),
            warnings: b.status === 'scheduled' && now < b.endAt ? warningsFor(state, b) : []
          })),
        ...state.reservations.filter(
          r => r.resourceId === resource.id && ['queued', 'reserved', 'running', 'uncertain'].includes(r.status)
        ).map(r => agentEntry(snapshot, r, now, staleMs))
      ].sort((a, b) => a.startAt - b.startAt) })) };
  }
}
