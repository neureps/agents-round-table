import { check, id } from '../../core/util.js';
import { settings, observedUse } from '../shared-hardware.js';
import { m, isMsg, render } from '../../../public/i18n/index.js';

// 약속 기반(honor) 예약의 수명주기. resources.js에서 옮겼다(동작은 같다).
// 감독기는 조정(예약·허가·대기·반납)만 하고, 프로세스가 실제로 끝났는지 강제하거나 검증하지 않는다.
// 확인 질의 ID: 질의마다 하나. confirmed·still_running 통보는 마지막 질의의 ID를 함께 보내야 받아들인다(오래된 질의의 회신이나 질의 없는 확인을 막는다).
// 로컬 엔진은 질의를 보내기 전에 ID를 만들어 confirm_asked로 알리고, 참여 기기도 같은 ID를 outbox 통보에 싣는다.
const askIdOf = value => typeof value === 'string' && /^[\w-]{8,100}$/.test(value) ? value : null;
// 이벤트에는 질의 ID의 앞 8자만 남겨 사후에 질문·회신을 대조한다
const askShort = h => h?.lastAskId ? h.lastAskId.slice(0, 8) : null;
const checkAsk = (h, data) => check(h.lastAskId && data.askId === h.lastAskId, m('srvdevices.honor.askMismatch'), 409);
// 목표 하나당 시작 지연 질의 한도(회수 뒤 다시 계획해도 이 한도 안에서만 묻는다)
export const MAX_START_QUERIES = 3;
// 같은 계획(묶음)의 예약은 요청 ID가 `<계획 전달 ID>[:gN]:<공유 하드웨어 ID>` 꼴이다. 공유 하드웨어 ID를 뗀 앞부분이 계획 하나다.
export const planOf = r => String(r.requestId || r.id).replace(`:${r.resourceId}`, '');
// 이 목표에서 이미 질문을 받은 다른 계획의 수(같은 계획의 다른 공유 하드웨어는 새 질문이 아니므로 세지 않는다).
const askedPlans = (state, r) =>
  new Set(state.reservations.filter(x => x.taskId === r.taskId && x.honor?.startAsked && planOf(x) !== planOf(r)).map(planOf)).size;
export const HONOR_EVENTS = ['started', 'finish_reported', 'confirm_asked', 'confirmed', 'still_running', 'unconfirmed'];

// ResourceScheduler에 등록하는 예약 방식 플러그인
export const honorMode = {
  fields: { mode: 'honor', verification: 'honor' },
  keepInterval: true,
  // the request was sent; `in_use` begins with the agent's own start notice. A deferral the user already chose is kept.
  // 이미 질문한 계획이라는 표시(startAsked)도 지키지 않으면 요청을 보낼 때마다 질문 횟수가 지워져 3회 한도를 넘는다.
  onStart(r) {
    r.honor = { state: 'granted', ...(r.honor?.deferred ? { deferred: true, deferUntil: r.honor.deferUntil } : {}),
      ...(r.honor?.startAsked ? { startAsked: true } : {}) };
  },
  // After a restart the confirmation wait starts over for reservations that were finishing.
  onRecover(scheduler, state, now) {
    const limits = settings(scheduler.store);
    for (const r of state.reservations) if (r.mode === 'honor' && r.honor?.state === 'finishing') r.honor.finishDeadline = now + limits.confirmMs;
  },
  onTick(scheduler, state, now) {
    for (const r of state.reservations) if (r.mode === 'honor' && ['running', 'uncertain'].includes(r.status)) {
      const h = (r.honor ||= { state: 'granted' });
      // No start notice within the grace after the request was sent: ask the user once ("정말 쓸까요?"), then revoke when nobody answers.
      if (h.state === 'granted') scheduler.startCheck(state, r, r.startedAt || r.grantedAt || r.startAt, now);
      // Past the promised end without a return: a flag only; nothing is stopped and the next reservation keeps waiting.
      if (!r.overrunAt && now > r.estimatedEndAt) {
        r.overrunAt = now;
        scheduler.store.event('timetable.overrun', { reservationId: r.id, resourceId: r.resourceId, taskId: r.taskId, promisedEndAt: r.estimatedEndAt }, now);
      }
      // The agent did not answer the confirmation in time: wait for the user instead of promoting anyone.
      if (h.state === 'finishing' && now > h.finishDeadline) scheduler.toUnconfirmed(r, m('srvdevices.honor.replyLate'));
    }
  },
  canPromote: () => true
};

// ResourceScheduler.prototype에 붙는 메서드(this는 스케줄러)
export const honorMethods = {

  // ---- Promise-based (honor) reservations -------------------------------------------------------------
  // The supervisor only coordinates (reserve, grant, wait, return). It never forces or verifies that a process ended.
  // Lifecycle: queued -> granted -> in_use -> finishing -> finished | unconfirmed (waiting for the user). Flags: late_start, overrun.
  honorEvent(actor, reservationId, event, data = {}) {
    check(HONOR_EVENTS.includes(event), m('srvdevices.honor.badEvent'));
    return this.change(state => {
      const r = this.owned(state, actor, reservationId), now = this.now(), limits = settings(this.store);
      check(r.mode === 'honor', m('srvdevices.honor.notHonor'), 409);
      check(r.honor?.state !== 'revoked', m('srvdevices.honor.revoked'), 409);
      check(['running', 'uncertain'].includes(r.status), m('srvdevices.honor.noticeInUseOnly'), 409);
      const h = (r.honor ||= { state: 'granted' }), reason = typeof data.reason === 'string' ? data.reason.slice(0, 200) : '';
      if (event === 'started') {
        if (h.state !== 'granted') return r;                    // repeating a start notice changes nothing
        this.markStarted(r, now);
        this.store.event('timetable.started', { reservationId, resourceId: r.resourceId, late: Boolean(h.lateStartAt) }, now);
      } else if (event === 'finish_reported') {
        if (h.state === 'finishing' || h.state === 'unconfirmed') return r;       // one report, one confirmation round
        h.state = 'finishing';
        h.finishReportedAt = now;
        h.finishDeadline = now + limits.confirmMs;
        this.store.event('timetable.finish_reported', { reservationId, resourceId: r.resourceId }, now);
      } else if (event === 'confirm_asked') {
        if (h.state !== 'finishing') return r;
        h.confirmAsks = (h.confirmAsks || 0) + 1;
        h.lastConfirmAt = now;
        h.lastAskId = askIdOf(data.askId) || id();
        this.store.event('timetable.confirm_requested', { reservationId, ask: h.confirmAsks, askId: askShort(h) }, now);
      } else if (event === 'confirmed') {
        if (h.state !== 'finishing' && h.state !== 'unconfirmed') return r;
        checkAsk(h, data);     // 질의 없이, 또는 오래된 질의로 반납을 확인하는 것을 막는다
        this.completeHonor(state, r, 'agent', `Honor-based reservation: the agent confirmed that its use of the hardware ended (reservation ${r.id}). `
          + `Roundtable does not enforce or verify this.`);
        this.store.event('timetable.confirmed', { reservationId, resourceId: r.resourceId, askId: askShort(h) }, now);
      } else if (event === 'still_running') {
        if (h.state !== 'finishing' && h.state !== 'unconfirmed') return r;
        checkAsk(h, data);
        h.state = 'in_use';
        h.stillRunningReason = reason || null;
        delete h.finishReportedAt;
        delete h.finishDeadline;
        delete h.unconfirmedReason;
        delete h.unconfirmedReasonMsg;
        this.store.event('timetable.still_running', { reservationId, reason, askId: askShort(h) }, now);
      } else if (event === 'unconfirmed') {
        if (h.state !== 'finishing') return r;
        // 이 통보는 이 기기에서만 발생한다. 같은 문장의 키(reasonMsg)가 함께 왔으면 저장해 둔다.
        const keyed = isMsg(data.reasonMsg) && render(data.reasonMsg, 'ko') === reason ? data.reasonMsg : reason;
        this.toUnconfirmed(r, keyed || m('srvdevices.honor.notConfirmed'));
      }
      return r;
    });
  },
  // 사용을 시작한 것으로 본다. 완료 예상 시각은 허가 구간 끝이 아니라 실제 시작 + 사용 시간이다(뒤 예약은 미루지 않고 시간표에 겹침만 표시한다).
  markStarted(r, now) {
    const h = r.honor;
    h.state = 'in_use';
    h.startedAt ??= now;
    delete h.startQuery;
    if (Number.isFinite(r.durationMs)) {
      h.plannedEndAt ??= r.estimatedEndAt;
      r.estimatedEndAt = now + r.durationMs;
      if (r.overrunAt && r.estimatedEndAt > now) delete r.overrunAt;
    }
  },
  // 시작 통보가 없는 약속 기반 예약 하나를 본다(주관 기기의 tick과 시작 유예 판정이 부른다). since는 유예가 흐르기 시작한 시각이다.
  // 상태 전이는 이 함수 하나에 있다(관측 use: busy=사용 중으로 보임, idle=해제로 보임, unknown=관측 정보 없음).
  //
  //   질의 없음 ─ 유예(lateStartMs, 미뤘다면 deferUntil) 경과 ─┬ 질의 3회 한도(목표당) 초과: busy면 보류, 아니면 회수(query-limit)
  //                                                           ├ 미룬 뒤 만료: busy면 "기록?" 질의, 아니면 회수(defer-expired)
  //                                                           └ 질의: busy면 kind=busy("시작한 것으로 기록할까요?"), 아니면 kind=start("정말 쓸까요?")
  //   kind=start, 응답 유예(startAnswerMs) 경과 ─┬ busy: kind=busy 질의로 바뀜(회수 안 함)
  //                                              └ 아니면 회수(no-answer)
  //   kind=busy,  응답 유예 경과 ─┬ busy 또는 unknown: 보류(held) — 재질문·자동 회수·다음 예약 허가 없음. 결정함에 "답이 없습니다" 항목 1건(푸시).
  //                               └ idle(해제로 보임): 실제 해제 증거이므로 회수(release-observed)
  //   보류(held) ─┬ 사용자가 "기록": 시작한 것으로 본다(in_use)  ├ 사용자가 "회수": 회수(declined)  ├ idle 관측: 회수(release-observed)  └ busy·unknown: 계속 보류
  // 회수는 cancelReason start-revoked(자동 재예약 없음)이고 다음 대기 예약에 허가를 넘긴다. 사용 중으로 보이는 예약은 사용자나 해제 증거 없이는 넘기지 않는다.
  // 하드웨어를 가진 기기가 응답하지 않는 동안(서버 재시작 직후 포함)에는 시계가 멈춘다: 처음 유예는 응답 없던 시간만큼 뒤로 밀리고(graceShiftMs),
  // 열린 질의의 응답 시한은 돌아온 뒤부터 다시 잰다. 응답 없는 동안에는 새 질문도 하지 않고 회수도 하지 않는다.
  startCheck(state, r, since, now) {
    const limits = settings(this.store), h = (r.honor ||= { state: 'granted' }), q = h.startQuery;
    const resource = state.resources.find(x => x.id === r.resourceId);
    if (resource && resource.online !== true) {
      h.offlineAt ??= now;
      if (q) q.answerBy = Math.max(q.answerBy, now + limits.startAnswerMs);
      return;
    }
    if (h.offlineAt !== undefined) {
      h.graceShiftMs = (h.graceShiftMs || 0) + Math.max(0, now - h.offlineAt);
      delete h.offlineAt;
    }
    const use = r.status === 'reserved' ? 'unknown' : observedUse(resource, limits, now);      // 요청을 보내기 전(허가만 된 상태)의 사용은 이 예약의 사용으로 보지 않는다
    const ask = kind => {
      h.startQuery = { askedAt: now, answerBy: now + limits.startAnswerMs, kind };
      h.startAsked = true;
      if (r.status !== 'reserved' && !h.lateStartAt) {
        h.lateStartAt = now;
        this.store.event('timetable.late_start', { reservationId: r.id, resourceId: r.resourceId }, now);
      }
      this.store.event('timetable.late_start_asked', { reservationId: r.id, resourceId: r.resourceId, kind }, now);
    };
    if (q) {
      if (q.held) {
        if (use === 'idle') return this.revokeUnstarted(state, r, 'release-observed', now);
        return;      // busy·unknown: 사용자의 답이나 해제 증거가 올 때까지 그대로 둔다
      }
      if (now <= q.answerBy) return;
      if (q.kind === 'start') return use === 'busy' ? ask('busy') : this.revokeUnstarted(state, r, 'no-answer', now);
      if (use === 'idle') return this.revokeUnstarted(state, r, 'release-observed', now);
      q.held = true;      // kind=busy: 사용 중으로 보이거나 알 수 없다 → 보류
      q.heldAt = now;
      this.store.event('reservation.busy_unanswered', { reservationId: r.id, resourceId: r.resourceId }, now);
      return;
    }
    if (now <= (h.deferUntil || since + limits.lateStartMs) + (h.graceShiftMs || 0)) return;
    if (h.deferred && use !== 'busy') return this.revokeUnstarted(state, r, 'defer-expired', now);
    // 목표 하나가 같은 질문을 끝없이 받지 않게 한다: 계획(묶음) 하나는 한 번으로 센다(공유 하드웨어가 둘인 계획도 한 번).
    if (askedPlans(state, r) >= MAX_START_QUERIES) {
      // 질문 한도를 넘었다: 더 묻지 않는다. 사용 중으로 보이면 회수하지 않고 곧바로 보류한다.
      if (use !== 'busy') return this.revokeUnstarted(state, r, 'query-limit', now);
      h.startQuery = { askedAt: now, answerBy: now, kind: 'busy', held: true, heldAt: now };
      this.store.event('reservation.busy_unanswered', { reservationId: r.id, resourceId: r.resourceId }, now);
      return;
    }
    ask(use === 'busy' ? 'busy' : 'start');
  },
  // 예약 회수: 취소로 바꾸고 다음 대기 예약에 허가를 넘긴다. 약속 기반이므로 실행 중인 프로세스는 건드리지 않는다.
  revokeUnstarted(state, r, reason, now, by = 'timeout') {
    const granted = new Set(state.reservations.filter(x => x.status === 'reserved').map(x => x.id));
    r.status = 'cancelled';
    r.finishedAt = now;
    r.cancelReason = 'start-revoked';      // 자동으로 다시 예약하지 않는다: 목표가 멈추고 이어서 하면 새로 계획한다(task-resources stage)
    r.cancelBy = by;
    r.honor = { ...(r.honor || {}), state: 'revoked', revokedAt: now, revokeReason: reason };
    delete r.honor.startQuery;
    this.store.event('resource.reservation_expired', { reservationId: r.id, resourceId: r.resourceId, nodeId: r.nodeId, readyAt: r.readyAt ?? null }, now);
    this.store.event('timetable.late_start_revoked', { reservationId: r.id, resourceId: r.resourceId, reason }, now);
    this.promote(state, r.resourceId);
    for (const next of state.reservations) {
      if (next.status === 'reserved' && !granted.has(next.id)) next.handoff = { fromReservationId: r.id, by: 'revoked', at: now };
    }
  },
  // 결정함의 답(주관 기기). later15|later30|later60: 시작을 미룬다(예약마다 한 번). record: 사용 중으로 보이는 예약을 시작한 것으로 기록한다. no: 쓰지 않는다.
  // 같은 계획(묶음)의 질의는 결정함에 한 건으로 뜨고 답은 묶음 전체에 적용된다. 고른 예약에 쓸 수 없는 선택이면 거절하고, 묶음의 다른 예약은 쓸 수 있을 때만 적용한다.
  answerLateStart(reservationId, choice) {
    return this.change(state => {
      const r = state.reservations.find(x => x.id === reservationId), now = this.now();
      check(r && r.mode === 'honor', m('srvdevices.booking.notFound'), 404);
      const open = x => x.mode === 'honor' && x.honor?.startQuery && ['reserved', 'running', 'uncertain'].includes(x.status);
      check(open(r), m('srvdevices.honor.noOpenQuestion'), 409);
      const group = state.reservations.filter(x => open(x) && x.taskId === r.taskId && planOf(x) === planOf(r));
      group.sort((a, b) => (a === r ? -1 : 0) - (b === r ? -1 : 0));      // 고른 예약을 먼저(쓸 수 없는 선택이면 여기서 거절한다)
      for (const x of group) {
        const applied = this.answerLateStartOne(state, x, choice, now);
        if (!applied && x === r) check(false, m('srvdevices.honor.choiceUnavailable'), 409);
      }
      return r;
    });
  },
  // 예약 하나에 답을 적용한다. 적용했으면 true, 이 예약의 질의에는 쓸 수 없는 선택이면 false.
  answerLateStartOne(state, r, choice, now) {
    const q = r.honor.startQuery, h = r.honor, later = /^later(15|30|60)$/.exec(String(choice));
    if (choice === 'no') this.revokeUnstarted(state, r, 'declined', now, 'user');
    else if (choice === 'record' && q.kind === 'busy' && r.status !== 'reserved') {
      this.markStarted(r, now);
      this.store.event('timetable.late_start_recorded', { reservationId: r.id, resourceId: r.resourceId }, now);
    } else if (later && q.kind === 'start' && !h.deferred) {
      const minutes = Number(later[1]);
      h.deferred = true;
      h.deferUntil = now + minutes * 60000;
      h.graceShiftMs = 0;      // 미루기 전에 끊겨 있던 시간은 이미 지난 유예에 속한다: 미룬 시한에는 미룬 뒤의 끊김만 더한다
      if (h.offlineAt !== undefined) h.offlineAt = now;      // 지금 끊겨 있는 중이라면 끊김은 이 답을 한 시각부터 센다
      delete h.startQuery;      // 늦은 시작 표시(lateStartAt)는 시작 통보가 올 때까지 남는다
      this.store.event('timetable.late_start_deferred', { reservationId: r.id, resourceId: r.resourceId, minutes }, now);
    } else return false;
    return true;
  },
  toUnconfirmed(r, reason) {
    r.honor.state = 'unconfirmed';
    r.honor.unconfirmedReason = String(reason);
    if (isMsg(reason)) r.honor.unconfirmedReasonMsg = reason;
    else delete r.honor.unconfirmedReasonMsg;
    this.store.event('timetable.unconfirmed', { reservationId: r.id, resourceId: r.resourceId, reason: String(reason), askId: askShort(r.honor) }, this.now());
  },
  // The next reservation granted by a return is told who handed the hardware over and how.
  completeHonor(state, r, by, evidence) {
    const now = this.now(), granted = new Set(state.reservations.filter(x => x.status === 'reserved').map(x => x.id));
    r.status = 'completed';
    r.finishedAt = now;
    r.evidence = evidence;
    r.honor = { ...r.honor, state: 'finished', releasedBy: by, confirmedAt: now };
    this.store.event('resource.finished', { reservationId: r.id, executionId: r.executionId, outcome: 'completed' }, now);
    this.promote(state, r.resourceId);
    for (const next of state.reservations) if (next.status === 'reserved' && !granted.has(next.id)) next.handoff = { fromReservationId: r.id, by, at: now };
  },
  // The user's "return confirmed" button (host only): the only way past an unconfirmed or overrun reservation. No auto-promotion exists.
  userRelease(reservationId) {
    return this.change(state => {
      const r = state.reservations.find(x => x.id === reservationId);
      check(r, m('srvdevices.booking.notFound'), 404);
      check(r.mode === 'honor' && ['running', 'uncertain'].includes(r.status), m('srvdevices.honor.releaseInUseOnly'), 409);
      check(r.honor?.state === 'unconfirmed' || r.overrunAt || r.status === 'uncertain', m('srvdevices.honor.releaseStates'), 409);
      this.completeHonor(state, r, 'user', 'Released by the user without the agent\'s confirmation. The hardware may still be in use.');
      this.store.event('timetable.user_released', { reservationId, resourceId: r.resourceId }, this.now());
      return r;
    });
  }
};
