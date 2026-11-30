import {runTimeReached,messagesReached} from './quiet-v2.js';
// tick 스케줄 루프, 유휴 리마인드, 약속 기반 예약의 확인 질의 순회.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { connectionCapabilities } from '../agents/providers/index.js';
import { id, check, hash, report } from '../core/util.js';
import { DELIVERY_STATUS, FAILURE_STAGE, active, reserving } from './states.js';
import { timeLimited, canAutoResume } from './run-lifecycle.js';
import { askConfirmations } from '../hardware/honor/confirmation.js';
import { cleanupCompleted } from './lifecycle/cleanup.js';
import { materializePendingHandoffs } from './lifecycle/handoff.js';
import { transition } from './run-state.js';
import { autoRecoverable, MANUAL_RESTART_MSG, MANUAL_RESTART_REASON } from './restart-policy.js';
import { ownsRestartRecovery, onHardwareSkipped } from './quiet/run-policy.js';
import { REASON } from '../core/reason-codes.js';
import { m, setMsg } from '../../public/i18n/index.js';

// 한가한 tick이 건너뛰는 목표 상태: 끝난 것 넷(분기 어느 것도 걸리지 않는다). 그 밖의 모든 상태는 예전처럼 훑는다.
export const TICK_SKIPPED_STATUSES = Object.freeze(['completed', 'cancelled', 'skipped', 'stopped_hard']);
export const scheduler = {
  // 조회(상태·결정 목록)는 이어하기 목록을 메모리에서만 계산하므로 저장은 여기서 5초에 한 번 한다(D33).
  housekeepingTick() {
    const now = this.now();
    if (this.housekeepingAt === undefined) { this.housekeepingAt = now;return; }      // 시작 직후는 start()가 이미 바로잡았다: 첫 저장은 5초 뒤
    if (now - this.housekeepingAt < 5000) return;
    this.housekeepingAt = now;
    this.intakeRecoverStale();
    const projects = this.store.peekAll('projects');
    for (const project of projects) this.syncContinuation(project.id);
    this.chatProactiveTick(projects);      // 결정이 쌓이거나 멈추면 대화 창에 먼저 묶음을 쓴다(C6)
  },
  scheduleNudge(run) {
    const p = run.nudge;
    if (!p || !p.enabled || this.now() < p.nextDue) return;
    p.nextDue = this.now() + p.intervalMs; // Collapse missed intervals into one decision.
    if (this.now() >= p.expiresAt) { setMsg(p, 'lastDecision', m('srverrors.nudge.expired')); return; }
    if (p.sends >= p.maxSends) { setMsg(p, 'lastDecision', m('srverrors.nudge.maxSends')); return; }
    if (run.status !== 'monitoring') { setMsg(p, 'lastDecision', m('srverrors.nudge.skipped')); return; }
    const targetSessionId = this.workSession(run);
    const session = targetSessionId ? this.store.get('sessions', targetSessionId) : null;
    if (!session) { setMsg(p, 'lastDecision', m('srverrors.nudge.noAgent')); return; }
    else if (!connectionCapabilities(session).automaticDelivery) setMsg(p, 'lastDecision', m('srverrors.nudge.manualConnection'));
    else if (session.state !== 'idle') setMsg(p, 'lastDecision', m('srverrors.nudge.notIdle'));
    else if (this.capacity(run)) setMsg(p, 'lastDecision', m('srverrors.nudge.limit'));
    else {
      const outstanding = this.store.where('deliveries', 'sessionId', session.id).some(d => ['queued', 'claimed', 'running', 'uncertain'].includes(d.status));
      if (outstanding) setMsg(p, 'lastDecision', m('srverrors.nudge.outstanding'));
      else {
        if (reserving(run)) {
          transition(run, 'ready');
          setMsg(run, 'reason', m('srverrors.run.planFollowup'));
        } else {
          this.enqueue(run, session.id, 'nudge');
          transition(run, 'waiting_result');
        }
        p.sends++;
        setMsg(p, 'lastDecision', m('srverrors.nudge.scheduled'));
      }
    }
    this.store.put('runs', run);
    this.store.event('nudge.decision', { runId: run.id, reason: p.lastDecision }, this.now());
  },
  async tick() {
    if (this.closed || this.draining || this.ticking || this.switchingConnection) return;
    this.ticking = true;
    try {
      this.store.syncExternal?.();      // 다른 프로세스가 DB에 썼으면 행 캐시를 버린다(6번)
      if (!this.chatArchiveChecked) { this.chatArchiveChecked = true; try { this.archiveReplacedChatSessions(); } catch { /* 보관 표시는 tick을 막지 않는다 */ } }
      try { this.sessionRetentionTick(); } catch { /* 후보 계산은 tick을 막지 않는다 */ }      // 보관 후보는 하루에 한 번 이벤트로만 남긴다(처리 없음)
      this.cardCleanupTick().catch(() => {});      // 쌓인 카드 중 더 할 일이 없는 것을 총괄에게 가려내게 해 정리 제안 카드를 올린다
      this.titleBackfillTick().catch(() => {});      // 제목이 없는 목표의 짧은 제목을 총괄에게 묶어 받는다(한 번에 하나, 실패해도 tick을 막지 않는다)
      cleanupCompleted(this);
      try { this.accessGapTick(); } catch { /* 카드 만들기는 tick을 막지 않는다 */ }      // 막힌 목표에 계획의 접근이 남았으면 필요한 접근 카드(결함 68)
      try { this.closeReplacedStoppedRuns(); } catch { /* 정리는 tick을 막지 않는다 */ }      // 같은 제목의 새 목표가 시작된 멈춘 목표(결함 91)
      try { this.closeFinishedResumeRecords(); } catch { /* 기록 정리는 tick을 막지 않는다 */ }      // 완료한 목표의 「다시 진행할 것」(결함 84)
      await materializePendingHandoffs(this);
      this.drainProjectChatQueue();
      void this.chatBundleEnrichTick().catch(() => {});      // 묶음의 배경·근거·추천 이유를 대화 전용 총괄이 채운다. 기다리지 않는다(C6)
      void this.chatInstructionCheckTick().catch(() => {});      // 끝난 목표에 남은 지시가 반영됐는지 총괄에게 확인시킨다. 기다리지 않는다
      await this.chatActionsTick();      // 작업 중이라 기다리던 대화 지시를 다시 적용해 본다(C5)
      this.housekeepingTick();      // 조회가 하지 않는 저장: 이어하기 목록과 접수 표시 복구(5초마다, D33)
      const gap = this.quietTickMinMs || 0, wall = Date.now();
      if (!gap || wall - (this.lastDecisionTickAt || 0) >= gap) {      // 결정함 전체를 계산하는 세 tick은 운영에서 1초에 한 번이면 충분하다(프로필: 250ms마다 돌 때 서버 CPU의 대부분)
        this.lastDecisionTickAt = wall;
        this.autopilotTick();      // 자동 진행 프로젝트의 다음 한 걸음(WO-14)
        this.quietLoopTick();      // 방해금지 중 대신 결정(Q2-4)
        this.quietGuardTick();      // 방해금지 중 배관 복구·끝없는 실행 보호 조건(Q2-5)
      }
      if (this.resources?.pump) {
        try {
          await this.resources.pump();
        } catch {
          if (this.resourcePumpNotifiedAt === undefined || this.now() - this.resourcePumpNotifiedAt >= 15000) {
            this.resourcePumpNotifiedAt = this.now();
            this.store.event('resource.authority_waiting', { reason: '주관 기기 연결 확인 대기; 기존 실행과 원래 회신 수집은 유지합니다.' }, this.now());
          }
        }
      }
      for (const run of this.store.where('runs', 'status', 'paused')) {      // 재시작 복구를 기다리는 것은 paused뿐이다(전체 목표를 해석하지 않는다, 결함 62)
        if (
          !run.restartRecovery
            || run.status !== 'paused'
            || run.projectPause
            || this.restartChecks.has(run.id)
            || this.now() < (run.restartRecovery.nextCheckAt || 0)
        )
          continue;
        if (!this.runSessionIds(run).every(key => autoRecoverable(this.store.peek('sessions', key)))) {      // CLI 세션은 자동 복구가 없다: 15초마다 같은 오류로 실패하며 사유를 다시 쓰지 않고, 사람이 재개하도록 한 번만 안내한다
          if (run.reason !== MANUAL_RESTART_REASON) { const current = this.run(run.id);setMsg(current, 'reason', MANUAL_RESTART_MSG);current.restartRecovery.nextCheckAt = Infinity;this.store.put('runs', current); }
          continue;
        }
        if (ownsRestartRecovery(this, run)) continue;      // 방해금지 가드가 재연결·재개를 맡는 목표(앱 전용 복구가 풀 수 없다)
        const job = this.restoreInterrupted(run).catch(error => {
          if (this.closed) return;
          const current = this.run(run.id);
          if (current.restartRecovery?.id !== run.restartRecovery.id) return;
          current.restartRecovery.nextCheckAt = this.now() + 15000;
          setMsg(current, 'reason', m('srverrors.run.autoRecoveryWait', error.msg ?? error.message));
          this.store.put('runs', current);
        }).finally(() => this.restartChecks.delete(run.id));
        this.restartChecks.set(run.id, job);
      }
      this.store.transaction(() => {
        // 끝난 목표(completed·cancelled·skipped·stopped_hard)는 아래 어떤 분기에도 해당하지 않고 scheduleNudge도 저장하지 않는 사본만 바꾼다: 상태 색인으로 나머지만 해석한다(한가한 tick마다 전체 목표를 파싱하던 비용, 결함 62).
        for (const run of this.store.whereNot('runs', 'status', TICK_SKIPPED_STATUSES)) {
          if (active.has(run.status) && run.pausedAt) {
            this.closePause(run);      // 재개 경로를 거치지 않고 활성이 된 목표에 열린 제외 구간이 남지 않게 한다
            this.store.put('runs', run);
          }
          if (run.status === 'limit_reached' && run.startedAt !== null && !run.pausedAt) {
            this.limitPause(run);      // 어느 경로로 한도에 도달했든 도달 시각부터 시간이 멈춘다(늦게 확인해도 늘린 한도에서 빠지지 않는다)
            this.store.put('runs', run);
          }
          if (timeLimited(run)
            && run.startedAt !== null
            && runTimeReached(this,run)) {
              transition(run, 'limit_reached');
              run.connectionCheck = null;
              run.reason = REASON.timeLimit;
              run.reasonMsg = m('srverrors.run.timeLimit');
              this.limitPause(run, this.now());
              this.cancelQueued(run.id);
              this.abortRun(run);
              this.store.put('runs', run);
              this.store.event('run.limit', { runId: run.id }, this.now());
              continue;
            }
          if (['waiting_result', 'waiting_review'].includes(run.status) && this.terminalHolder(run)
            && this.store.where('deliveries', 'runId', run.id).some(d => d.status === 'queued')) {      // 큐에 있는 요청이 터미널 때문에 기다린다
            const whyMsg = m('srverrors.run.terminalWaiting', this.session(this.terminalHolder(run)).name), why = String(whyMsg);
            if (run.reason !== why) {
              setMsg(run, 'reason', whyMsg);
              this.store.put('runs', run);
            }
          }
          if (run.status === 'ready') {
            const recovery=run.noProgressReview;
            const recoveryStage=recovery?.stage;
            if (['review','final_review'].includes(recoveryStage) || recoveryStage === 'decision' || (recoveryStage === 'followup' && recovery.followupId)) {
              const key=recoveryStage==='review' ? recovery.reviewId : recoveryStage==='final_review' ? recovery.finalReviewId : recoveryStage==='decision' ? recovery.decisionId : recovery.followupId;
              const d=key && this.store.get('deliveries',key);
              if(d && ['queued','claimed','running'].includes(d.status)) {
                transition(run, ['review','final_review'].includes(recoveryStage)?'waiting_review':recoveryStage==='decision'?'awaiting_user':'waiting_result');
                setMsg(run, 'reason', m('srverrors.run.waitRecovery'));
              } else {
                recovery.stage='stopped';transition(run, 'blocked');
                setMsg(run, 'reason', d?.status==='uncertain' ? m('srverrors.recovery.uncertain')
                  : d?.status==='not_sent' ? m('srverrors.recovery.notSent')
                  : m('srverrors.recovery.interrupted'));
              }
              this.store.put('runs',run);continue;
            }
            const reason = run.reviewPending ? (messagesReached(this,run) ? String(m('srverrors.run.requestLimit')) : null) : this.capacity(run);
            if (reason) {
              transition(run, 'limit_reached');
              run.connectionCheck = null;
              run.reason = reason;
              if (reason === String(m('srverrors.run.requestLimit'))) run.reasonMsg = m('srverrors.run.requestLimit');
              this.limitPause(run, this.now());
              this.store.put('runs', run);
              this.store.event('run.limit', { runId: run.id }, this.now());
            }
            else {
              try {
                const sessionId = run.reviewPending ? run.reviewerId : this.workSession(run), kind = run.reviewPending ? 'review' : 'work';
                if (this.running.get(sessionId)?.kind === 'user_chat' || this.store.where('deliveries', 'sessionId', sessionId).some(d => d.kind === 'user_chat' && ['queued', 'claimed', 'running'].includes(d.status))) continue;
                const held = this.terminalHolder(run);      // 터미널에서 쓰는 세션에는 보내지 않는다: 돌려받으면 이어서 시작한다
                if (held) {
                  const whyMsg = m('srverrors.run.terminalStart', this.session(held).name), why = String(whyMsg);
                  if (run.reason !== why) {
                    setMsg(run, 'reason', whyMsg);
                    this.store.put('runs', run);
                  }
                  continue;
                }
                if (reserving(run) && this.resources?.loading()) {
                  setMsg(run, 'reason', m('srverrors.run.readingHardware'));
                  this.store.put('runs', run);
                  continue;
                }
                if (this.connectionGate(run, run.reviewPending ? [sessionId] : [sessionId, run.reviewerId])) {
                  this.store.put('runs', run);
                  continue;
                }
                if (reserving(run)) {
                  const session = this.session(sessionId);
                  let stage = this.resources?.stage(run, session, kind);
                  check(stage, m('srverrors.run.hostConnection'), 409);
                  // 공유 하드웨어가 하나도 등록돼 있지 않으면 계획 단계(모델 호출)를 건너뛰고 예약 없이 시작한다. 이 목표는 끝까지 예약 없이 간다.
                  // 하드웨어 정보를 읽는 중이거나 읽지 못했으면 위에서 이미 기다리거나 멈췄다(생략하지 않는다).
                  if (stage === 'plan' && !run.resourcePlan && this.resources.sharedRegistered() === 0) {
                    run.reservationSkipped = true;
                    this.store.event('run.resource_plan_skipped', { runId: run.id, shared: 0 }, this.now());
                    this.enqueue(run, sessionId, kind);
                    transition(run, run.reviewPending ? 'waiting_review' : 'waiting_result');
                    setMsg(run, 'reason', m('srverrors.run.noShared'));
                    this.store.put('runs', run);
                    onHardwareSkipped(this, run.id);      // 방해금지 기록(none): 요청을 저장한 뒤에만
                    continue;
                  }
                  if (stage === 'revoked') {
                    transition(run, 'blocked');
                    setMsg(run, 'reason', m('srverrors.run.revoked'));
                    this.store.put('runs', run);
                    continue;
                  }
                  if (stage === 'plan') {
                    const d = this.enqueue(run, sessionId, 'resource_plan', id(), this.resources.prompt(run, session, kind));
                    d.plannedKind = kind;
                    this.store.put('deliveries', d);
                    transition(run, 'waiting_result');
                    setMsg(run, 'reason', m('srverrors.run.waitPlan'));
                  } else if (stage === 'waiting') setMsg(run, 'reason', m('srverrors.run.hardwareWait'));
                  else {
                    this.enqueue(run, sessionId, kind);
                    transition(run, run.reviewPending ? 'waiting_review' : 'waiting_result');
                    setMsg(run, 'reason', m('srverrors.run.granted'));
                  }
                } else {
                  this.enqueue(run, sessionId,
                kind);
                  transition(run, run.reviewPending ? 'waiting_review' : 'waiting_result');
                  setMsg(run, 'reason', m('srverrors.run.saved'));
                }
                this.store.put('runs', run);
              } catch (error) {
                if (reserving(run)) transition(run, 'blocked');
                run.reason = error.message;
                run.reasonMsg = error.msg;
                this.store.put('runs', run);
              }
            }
          }
          this.scheduleNudge(this.run(run.id));
        }
      });
      for (const run of this.store.where('runs', 'status', 'pausing')) if (!this.inflight(run).length) this.settlePause(run.id);
      this.advanceRoleChanges();      // 역할 바꾸기(WO-10e): 마무리가 끝났으면 저장·새 세션 연결·재개로 넘어간다
      this.honorConfirmations();
      for (const run of this.store.where('runs', 'status', 'evaluating')) {
        if (run.pendingEvaluation && !this.runSessionIds(run).some(key => this.running.has(key))) {
          const controller = new AbortController();
          const evaluationSession = this.store.get('deliveries', run.pendingEvaluation)?.sessionId || this.workSession(run);
          const job = { controller, promise: null, runId: run.id, sessionId: evaluationSession, deliveryId: run.pendingEvaluation, kind: 'evaluate' };
          this.running.set(evaluationSession, job);
          job.promise = this.evaluate(run.pendingEvaluation, controller.signal).catch(error => {
            const current = this.run(run.id);
            transition(current, 'blocked');
            current.reason = error.message;
            current.reasonMsg = error.msg;
            this.store.put('runs', current);
          }).finally(() => this.running.delete(evaluationSession));
        }
      }
      for (const delivery of this.store.where('deliveries', 'status', 'queued')) {
        if (delivery.kind === 'user_chat') continue;
        if (!this.running.has(delivery.sessionId)
          && !this.store.where('deliveries', 'sessionId', delivery.sessionId).some(d => d.kind === 'user_chat' && d.status === 'running')) {
          const controller = new AbortController();
          const job = { controller, promise: null, runId: delivery.runId, sessionId: delivery.sessionId, deliveryId: delivery.id, kind: delivery.kind };
          this.running.set(delivery.sessionId, job);
          job.promise = this.dispatch(delivery.id, controller.signal).catch(error => {
            const d = this.store.get('deliveries', delivery.id);
            let stage = null;
            if (d && ['claimed', 'running'].includes(d.status)) {
              stage = FAILURE_STAGE.uncertain;
              this.finish(d.id, { status: DELIVERY_STATUS.uncertain, reason: error.message, reasonMsg: error.msg });
            } else if (d?.status === 'succeeded') {
              stage = FAILURE_STAGE.verification;
              const r = this.run(d.runId);
              if (r.version === d.version && r.status === 'evaluating') {
                transition(r, 'blocked');
                setMsg(r, 'reason', m('srverrors.run.verifyError', error.msg ?? error.message));
                this.store.put('runs', r);
              }
            } else if (d?.status === 'queued') {
              // 보내기 전에 내부 오류가 났다: queued에 묶여 같은 오류를 되풀이하지 않게 보이는 상태로 닫는다(목표는 막힘으로 표시되고 결정함에 이유가 뜬다).
              stage = FAILURE_STAGE.beforeSend;
              try {
                const reasonMsg = m('srverrors.run.beforeSend', error.msg ?? error.message);
                this.finish(d.id, { status: DELIVERY_STATUS.notSent, reason: String(reasonMsg), reasonMsg });
              } catch { /* 닫지 못하면 아래 이벤트로만 남긴다 */ }
            }
            this.store.event('worker.error', { deliveryId: delivery.id, reason: error.message, stage }, this.now());
          }).finally(() => this.running.delete(delivery.sessionId));
        }
      }
      // Read-only recovery of already sent work. Never retransmit an uncertain request.
      for (const delivery of this.store.where('deliveries', 'status', ['uncertain', 'cancelled'])) {
        if (delivery.kind === 'user_chat') continue;
        if (
          (delivery.status !== 'uncertain' && !(delivery.resourceGate?.scope === 'managed-job' && !delivery.modelDispatchIntentAt))
            || this.replyChecks.has(delivery.sessionId)
            || this.recovering.has(delivery.sessionId)
            || this.running.has(delivery.sessionId)
        )
          continue;
        if (delivery.kind === 'user_chat' || !delivery.runId) continue;
        const session = this.session(delivery.sessionId), run = this.run(delivery.runId);
        if (delivery.resourceGate?.scope === 'managed-job' && !delivery.modelDispatchIntentAt && this.resources) {
          if (this.now() < (delivery.nextReplyCheckAt || 0)) continue;
          const promise = this.recoverHardware(delivery.id).catch(error => {
            if (this.closed) return;
            const current = this.store.get('deliveries', delivery.id);
            if (current?.status === 'uncertain') {
              current.nextReplyCheckAt = this.now() + 15000;
              current.lastReplyCheckError = error.message;
              this.store.put('deliveries', current);
            }
          }).finally(() => this.replyChecks.delete(session.id));
          this.replyChecks.set(session.id, promise);
          continue;
        }
        if (
          !connectionCapabilities(session).replyRecovery
            || !session.nativeId
            || !(
              (run.status === 'blocked' && run.reason === delivery.reason)
                || (active.has(run.status) && run.recoveryDeliveryId === delivery.id)
                || (delivery.kind === 'decision' && run.status === 'awaiting_user' && run.decisionNotice?.deliveryId === delivery.id)
            )
            || run.version !== delivery.version
        )
          continue;
        if (this.now() < (delivery.nextReplyCheckAt || 0) || (run.startedAt !== null && runTimeReached(this,run))) continue;
        const promise = this.recoverReply(delivery.id).then(() => {
          const current = this.run(run.id);
          if (
            !this.draining
              && current.status === 'paused'
              && canAutoResume(this.store.get('projects', current.projectId), current)
              && (!current.reviewerId || ['prepared', 'idle'].includes(this.session(current.reviewerId).state))
          )
            this.change(run.id, 'resume');
        }).catch(error => {
          if (this.closed) return;
          const current = this.store.get('deliveries', delivery.id);
          if (current?.status === 'uncertain') {
            current.replyChecks = (current.replyChecks || 0) + 1;
            current.nextReplyCheckAt = this.now() + Math.min(300000, 15000 * 2 ** Math.min(current.replyChecks - 1, 5));
            current.lastReplyCheckError = error.message;
            this.store.put('deliveries', current);
          }
        }).finally(() => this.replyChecks.delete(session.id));
        this.replyChecks.set(session.id, promise);
      }
    } finally {
      this.ticking = false;
    }
  },
  // Promise-based reservations whose agent reported it finished: ask it once whether the use really ended (a model call that does
  // not count as a work message). A busy agent is asked later; a request that fails or goes unanswered is never resent.
  honorConfirmations() { askConfirmations(this); },
};
