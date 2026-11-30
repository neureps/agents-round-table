import { m, setMsg } from '../../public/i18n/index.js';
import { projectText } from '../core/reply-language.js';
import {runTimeReached,messagesReached} from './quiet-v2.js';
// 목표 평가·결정 요청·결과 전이를 다루는 메서드.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { id, check, text, report, hash } from '../core/util.js';
import { executionEnded, reserving } from './states.js';
import { limitReasonMsg } from './goal/change.js';
import { detailIntegrity } from './detail-integrity.js';
import { finalizeCompletion } from './lifecycle/checkpoint.js';
import { recoveryCandidate } from './no-progress-review.js';
import { artifactBytes } from './artifact-bytes.js';
import { transition } from './run-state.js';
import { onReplyShape } from './quiet/run-policy.js';
import { setReason } from './quiet-classify.js';
import { REASON } from '../core/reason-codes.js';

export const evaluation = {
  async evaluate(key, signal) {
    let delivery = this.store.get('deliveries', key), initial = this.run(delivery.runId);
    if (delivery.kind === 'timetable_confirm') return;       // the answer was already applied when the reply was saved
    if (initial.version !== delivery.version || !['evaluating', 'pausing'].includes(initial.status)) return;
    if (['work', 'nudge', 'review', 'decision'].includes(delivery.kind) && delivery.status === 'succeeded') {
      // 방해금지: 회신이 요구한 JSON 형식이 아니면 형식 수정 요청(최대 2회)으로 고쳐 받는다. 못 고치면 같은 실패(format)로 센다(Q2-6 G).
      await onReplyShape(this, initial, delivery, signal);
      delivery = this.store.get('deliveries', key);initial = this.run(delivery.runId);
      if (initial.version !== delivery.version || !['evaluating', 'pausing'].includes(initial.status)) return;
    }
    if (delivery.kind === 'decision') {
      this.finishDecision(delivery, initial,{filesVerified:true});
      return;
    }
    // A resource plan would reserve a shared slot; keep the saved reply and accept it after resume.
    if (delivery.kind === 'resource_plan' && initial.status === 'pausing') return;
    if (delivery.kind === 'resource_plan') {
      try {
        this.store.transaction(() => {
          check(this.resources, m('srvgoals.evaluate.hostCheck'), 409);
          this.resources.accept(initial, delivery, this.session(delivery.sessionId));
          transition(initial, 'ready');
          setMsg(initial, 'reason', m('srvgoals.evaluate.planBooked'));
          delivery.evaluated = true;
          this.store.put('deliveries', delivery);
          this.store.put('runs', initial);
          this.store.event('run.resource_plan', { runId: initial.id, deliveryId: key, status: initial.status }, this.now());
        });
      } catch (error) {
        const current = this.run(initial.id);
        transition(current, 'blocked');
        current.reason = error.message;
        if (error.msg) current.reasonMsg = error.msg;
        delivery.evaluated = true;
        this.store.put('deliveries', delivery);
        this.store.put('runs', current);
        this.store.event('run.resource_plan', { runId: current.id, deliveryId: key, status: current.status }, this.now());
      }
      return;
    }
    if (reserving(initial)) {
      check(this.resources, m('srvgoals.common.noReservationLink'), 409);
      this.resources.assertActive(delivery, this.session(delivery.sessionId), { requireJobCompletion: true });
    }
    const verdicts = report(delivery.quietRepairedResult ?? delivery.result ?? '', { allowEvidenceFences: ['work', 'nudge', 'review'].includes(delivery.kind) });
    const evidence = [];
    const writableReview = delivery.kind === 'review' && this.session(delivery.sessionId).mode === 'workspace-write';
    // 기계 검증은 리뷰 뒤에도 다시 돌린다: 읽기 전용이라는 요청 문구만으로 산출물이 그대로라고 믿지 않는다(다른 목표·사용자가 바꿀 수 있다).
    // 리뷰의 의미 판정(reviewer 조건)과는 분리되어 있고, 모델은 다시 부르지 않는다.
    const goalRemaining=this.goalBudget(initial.id,delivery.version);
    for (const criterion of initial.criteria) {
      if (signal?.aborted) return;
      const remaining = goalRemaining();
      if (remaining <= 0) {
        const current = this.run(initial.id);
        if (['evaluating', 'pausing'].includes(current.status) && current.version === initial.version) {
          transition(current, 'limit_reached');
          setMsg(current, 'reason', m('srvgoals.evaluate.timeLimit'));
          this.limitPause(current, this.now());
          this.store.put('runs', current);
          this.store.event('run.limit', { runId: current.id }, this.now());
        }
        return;
      }
      const found = await this.verifier(criterion, initial.cwd, { signal, timeoutMs: remaining, goalRemaining });
      if (found) evidence.push({ criterionId: criterion.id, ...found });
    }
    this.store.transaction(() => {
      const run = this.run(initial.id);
      if (run.version !== delivery.version || !['evaluating', 'pausing'].includes(run.status)) {
        this.store.event('result.stale', { deliveryId: key, runId: run.id }, this.now());
        return;
      }
      const pausing = run.status === 'pausing';
      // Reuse the ordinary outcome rules, but nothing may be sent while the project is pausing.
      if (pausing) {
        transition(run, 'evaluating');
        this.holdingNew = true;
      }
      try {
        const before = run.criteria.filter(c => c.status === 'passed').length;
        if (delivery.kind !== 'review') {
          for (const c of run.criteria) {
            if (c.type === 'manual' && c.evidence.length && c.evidence.at(-1).iteration !== run.iteration) c.status = 'pending';
            if (c.type === 'reviewer') c.status = 'awaiting_review';
          }
        }
        // 리뷰 동안 산출물이 바뀌었다면(쓰기 가능한 리뷰이거나 외부 변경) 이전 사용자 확인은 새 산출물에 대한 것이 아니다.
        const changedDuringReview = delivery.kind === 'review' && evidence.some(item => {
          const c = run.criteria.find(c => c.id === item.criterionId), previous = c.evidence.at(-1);
          return c.type === 'file' && Boolean(previous) && item.hash !== previous.hash;      // 해시가 사라졌거나(파일 삭제) 새로 생긴 경우도 변경이다
        });
        if (writableReview || changedDuringReview) for (const c of run.criteria) if (c.type === 'manual' && c.evidence.length) c.status = 'pending';
        const artifactProgress = evidence.some(item => {
          const c = run.criteria.find(c => c.id === item.criterionId), previous = c.evidence.at(-1);
          if (!previous) return false;
          if (c.type === 'file') return Boolean(item.hash && previous.hash && item.hash !== previous.hash);
          if (c.type === 'numeric' && Number.isFinite(previous.value) && Number.isFinite(item.value))
            return c.operator === '>='
              ? item.value > previous.value
              : c.operator === '<='
              ? item.value < previous.value
              : Math.abs(c.target - item.value) < Math.abs(c.target - previous.value);
          return false;
        });
        for (const item of evidence) this.record(run, run.criteria.find(c => c.id === item.criterionId), { ...item, deliveryId: key });
        const allowed = delivery.kind === 'review' ? 'reviewer' : 'actor';
        for (const c of run.criteria.filter(c => c.type === allowed)) {
          const v = verdicts.criteria.find(v => v.id === c.id);
          if (v && typeof v.passed === 'boolean' && typeof v.reason === 'string' && v.reason.trim()) {
            const proof=detailIntegrity({source:allowed,criterionId:c.id,passed:v.passed,deliveryId:key,version:run.version,detail:v.reason,kind:'report'});
            this.record(run, c, { source: allowed, passed: v.passed, detail: v.reason.slice(0, 8000), deliveryId: key,
              ...(proof?{detailIntegrity:proof}:{}) });
          }
          else c.status = 'awaiting_review';
        }
        if (delivery.kind === 'review') {
          run.reviewFeedback = String(verdicts.feedback || delivery.result || '').slice(0, 12000);
          run.reviewedIteration = run.iteration;
          run.reviewPending = false;
        } else {
          run.lastResult = delivery.result;
          run.lastDeliveryId = key;
          const after = run.criteria.filter(c => c.status === 'passed').length;
          run.noProgress = after > before || artifactProgress ? 0 : run.noProgress + 1;
          run.blockedOutcome = verdicts.blocked === true
            ? { iteration: run.iteration, reason: String(verdicts.summary || m('srvgoals.evaluate.blockedByWorker')).slice(0, 4000) }
            : null;
          if (run.blockedOutcome && !verdicts.summary) run.blockedOutcome.reasonMsg = m('srvgoals.evaluate.blockedByWorker');
        }
        if (run.status === 'evaluating') {
          // Human sign-off may depend on the independent review. It gates completion,
          // not dispatch of that review.
          const nonReviewPassed = run.criteria.filter(c => !['reviewer', 'manual'].includes(c.type)).every(c => c.status === 'passed');
          const needsReview = run.reviewerId && delivery.kind !== 'review' && run.reviewedIteration !== run.iteration &&
            (
              run.blockedOutcome
                || run.reviewPolicy === 'checkpoint'
                || (run.reviewPolicy === 'completion' && nonReviewPassed)
                || (run.reviewPolicy === 'failure' && !nonReviewPassed)
                || run.criteria.some(c => c.type === 'reviewer' && c.status !== 'passed' && nonReviewPassed)
            );
          const rec=run.noProgressReview;
          const sessions=new Map(this.store.all('sessions').map(s=>[s.id,s]));
          const recoverNow = delivery.kind === 'work' && !pausing && !this.draining
            && recoveryCandidate(run,delivery,sessions) && !this.capacity(run);
          if (rec?.stage === 'followup' && rec.followupId === key) {
            rec.followupStatus=delivery.status;run.reviewPending=false;
            const failed=run.criteria.filter(c=>!['manual','reviewer'].includes(c.type) && c.status!=='passed');
            const reviewRequired=run.criteria.some(c=>c.type==='reviewer');
            if(run.blockedOutcome || failed.length) {
              rec.stage='done';transition(run, 'blocked');
              if(run.blockedOutcome?.reason) {run.reason=run.blockedOutcome.reason;if(run.blockedOutcome.reasonMsg) run.reasonMsg=run.blockedOutcome.reasonMsg;}
              else setMsg(run, 'reason', m('srvgoals.evaluate.stillUnmet', failed.map(c=>c.label).join(' · ')));
            } else if(reviewRequired && !pausing && !this.draining && !messagesReached(this,run)
              && !runTimeReached(this,run) && !reserving(run)) {
              this.noProgressBindFollowup(run,delivery);rec.stage='final_review';
              try {const finalReview=this.enqueue(run,run.reviewerId,'review');rec.finalReviewId=finalReview.id;run.reviewPending=true;transition(run, 'waiting_review');setMsg(run, 'reason', m('srvgoals.evaluate.followupReview'));}
              catch(error){rec.stage='stopped';transition(run, 'blocked');setMsg(run, 'reason', m('srvgoals.evaluate.followupReviewFailed', error.msg ?? error.message));}
            } else if(reviewRequired) {rec.stage='stopped';transition(run, 'blocked');setMsg(run, 'reason', m('srvgoals.evaluate.followupNeedsReview'));}
            else {rec.stage='done';
              if(run.criteria.some(c=>c.type==='manual' && c.status!=='passed')) {transition(run, 'awaiting_user');setMsg(run, 'reason', m('srvgoals.evaluate.recoveryVerified'));}
              else this.setOutcome(run,{allowFollowup:false});
            }
          } else if (delivery.kind === 'review' && rec?.stage === 'final_review' && rec.finalReviewId === key) {
            if(!this.noProgressBinding(run,{allowNewWork:true})) {rec.stage='stopped';transition(run, 'blocked');setMsg(run, 'reason', m('srvgoals.evaluate.followupBindingChanged'));}
            else {rec.stage='done';rec.finalReviewStatus=delivery.status;run.reviewPending=false;
              const failed=run.criteria.filter(c=>c.type!=='manual' && c.status!=='passed');
              if(failed.length) {transition(run, 'blocked');setMsg(run, 'reason', m('srvgoals.evaluate.afterReviewUnmet', failed.map(c=>c.label).join(' · ')));}
              else if(run.criteria.some(c=>c.type==='manual' && c.status!=='passed')) {transition(run, 'awaiting_user');setMsg(run, 'reason', m('srvgoals.evaluate.followupConfirm'));}
              else this.setOutcome(run,{allowFollowup:false});
            }
          } else if (delivery.kind === 'review' && rec?.stage === 'review' && rec.reviewId === key) {
            delivery.evaluated=true;this.store.put('deliveries',delivery);
            if (!this.noProgressAfterReview(run,delivery)) {rec.stage='stopped';transition(run, 'blocked');setMsg(run, 'reason', m('srvgoals.evaluate.recoveryHeld'));}
          } else if (recoverNow) {
            try {this.beginNoProgressReview(run,delivery);} catch(error) {delete run.noProgressReview;this.setOutcome(run,{allowFollowup:true});}
          } else if (needsReview) {
            run.reviewPending = true;
            if (messagesReached(this,run)) {
              transition(run, 'limit_reached');
              setMsg(run, 'reason', m('srvgoals.evaluate.reviewLimit'));
              this.limitPause(run, this.now());
            }
            else if (this.draining || pausing) {
              this.openPause(run);
              transition(run, 'paused');
              setMsg(run, 'reason', m(pausing ? 'srvgoals.evaluate.pausedBeforeReview' : 'srvgoals.evaluate.exitBeforeReview'));
            }
            else {
              try {
                if (reserving(run)) {
                  transition(run, 'ready');
                  setMsg(run, 'reason', m('srvgoals.evaluate.reviewPlan'));
                } else {
                  this.enqueue(run, run.reviewerId, 'review');
                  transition(run, 'waiting_review');
                  setMsg(run, 'reason', m('srvgoals.evaluate.reviewRequested'));
                }
              }
              catch (error) {
                transition(run, 'blocked');
                setMsg(run, 'reason', m('srvgoals.evaluate.reviewConnection', error.msg ?? error.message));
              }
            }
          } else this.setOutcome(run, { allowFollowup: true });
        }
        if (pausing) this.keepPausing(run);
        if(run.status!=='completed') this.store.put('runs', run);
        this.store.event('run.evaluated', { runId: run.id, status: run.status }, this.now());
        delivery.evaluated = true;
        this.store.put('deliveries', delivery);
        run.pendingEvaluation = null;
        this.store.put('runs', run);
        if (reserving(run)) this.resources?.complete(delivery, this.session(delivery.sessionId));
        finalizeCompletion(this,run.id,run.version);
        } finally {
          this.holdingNew = false;
        }
    });
  },
  requestDecision(run) {
    if(run.noProgressReview?.stage==='decision' && run.noProgressReview.decisionId) {
      setMsg(run, 'reason', m('srvgoals.evaluate.checkPriorRecovery'));return;
    }
    const key = `${run.version}:${run.iteration}:${run.reviewedIteration || 0}:${run.lastDeliveryId}`;
    const priorStatus = run.decisionNotice?.deliveryId ? this.store.get('deliveries', run.decisionNotice.deliveryId)?.status : 'not_sent';
    if (run.decisionRequested === key && !['cancelled', 'not_sent'].includes(priorStatus)) return;
    run.decisionRequested = key;
    run.decisionNotice = {
      id: id(),
      at: this.now(),
      status: 'pending',
      summary: '',
      reason: run.criteria.filter(c => c.type === 'manual' && c.status !== 'passed').map(c => c.label).join(' · '),
      options: [],
      recommendation: '',
      nextAction: ''
    };
    const recovering = run.noProgressReview?.stage === 'decision';
    setMsg(run.decisionNotice, 'summary', m(recovering ? 'srvgoals.evaluate.coordinatorJudging' : 'srvgoals.evaluate.needDecision'));
    if (recovering) setMsg(run.decisionNotice, 'reason', m('srvgoals.evaluate.reviewingEvidence'));
    const atLimit = messagesReached(this,run) || runTimeReached(this,run);
    if (this.draining || this.holdingNew || atLimit) {
      setMsg(run, 'reason', m(this.holdingNew && !this.draining && !atLimit ? 'srvgoals.evaluate.guideAfterResume' : 'srvgoals.evaluate.guideLimit'));
      this.store.event('run.decision_required', { runId: run.id, noticeId: run.decisionNotice.id }, this.now());
      return;
    }
    try {
      const d = this.enqueue(run, this.decisionSession(run), 'decision');
      run.decisionNotice.deliveryId = d.id;
      setMsg(run, 'reason', m('srvgoals.evaluate.guidePreparing'));
      this.store.event('run.decision_requested', { runId: run.id, noticeId: run.decisionNotice.id, deliveryId:d.id }, this.now());
    }
    catch (error) {
      setMsg(run, 'reason', m('srvgoals.evaluate.guideFailed', error.msg ?? error.message));
      this.store.event('run.decision_required', { runId: run.id, noticeId: run.decisionNotice.id }, this.now());
    }
  },
  finishDecision(delivery, initial, {filesVerified=false} = {}) {
    this.store.transaction(() => {
      const run = this.run(initial.id);
      if (run.version !== delivery.version || !['evaluating', 'pausing'].includes(run.status)) return;
      const pausing = run.status === 'pausing';
      if (pausing) {
        transition(run, 'evaluating');
        this.holdingNew = true;
      }
      try {
        const result = report(delivery.quietRepairedResult ?? delivery.result ?? ''), d = result.decision;
        const recoveryDecision = run.noProgressReview?.stage === 'decision' && run.noProgressReview.decisionId === delivery.id;
        const valid = d
          && (recoveryDecision ? ['ask_user', 'revise'] : ['ask_user', 'approve', 'revise']).includes(d.action)
          && ['summary', 'reason', 'recommendation', 'nextAction'].every(k => typeof d[k] === 'string' && d[k].trim())
          && Array.isArray(d.options)
          && d.options.length > 0
          && d.options.length <= 6
          && d.options.every(o => typeof o.label === 'string' && typeof o.impact === 'string');
        run.decisionNotice = {
          id: id(),
          at: this.now(),
          deliveryId: delivery.id,
          status: valid ? 'ready' : 'invalid',
          userNotification: delivery.userNotification || { channel: 'coordinator_question', status: 'unverified' },
          summary: valid ? d.summary.slice(0, 1000) : '',
          reason: valid ? d.reason.slice(0, 4000) : '',
          options: valid ? d.options.map(o => ({ label: o.label.slice(0, 200), impact: o.impact.slice(0, 1000) })) : [],
          recommendation: valid ? d.recommendation.slice(0, 2000) : '',
          nextAction: valid ? d.nextAction.slice(0, 2000) : ''
        };
        if(!valid) {
          setMsg(run.decisionNotice, 'summary', m('srvgoals.evaluate.badGuideSummary'));
          setMsg(run.decisionNotice, 'reason', m('srvgoals.evaluate.badGuideReason'));
        }
        if(valid && recoveryDecision && ['bounded_fix','provide_evidence','scope_decision'].includes(d.nextActionKind))
          run.decisionNotice.nextActionKind=d.nextActionKind;
        transition(run, 'awaiting_user');
        setMsg(run, 'reason', m('srvgoals.evaluate.guideDone'));
        run.restartRecovery = null;
        const rec=run.noProgressReview;
        if(rec?.stage === 'decision' && rec.decisionId === delivery.id) {
          const review=this.store.get('deliveries',rec.reviewId);
          const actionHash=hash(String(d?.nextAction || '').trim().replace(/\s+/g,' '));
          if(this.noProgressBinding(run) && delivery.status==='succeeded' && review?.status==='succeeded' && review.evaluated===true && valid
            && d.action==='revise' && run.delegateDecisions===true && delivery.delegatedAtSend===true && !pausing && !this.holdingNew && !this.draining && !this.capacity(run)) {
            rec.stage='followup';rec.actionHash=actionHash;rec.actionText=String(d.nextAction).trim();run.decisionNotice.status='delegated';rec.decisionHash=hash(delivery.result || '');
            run.reviewFeedback=`${run.reviewFeedback || ''}\n${projectText(run.projectId && this.store.get('projects', run.projectId), '총괄 권장', 'Coordinator recommendation')}: ${d.reason}\n${d.nextAction}`.slice(-12000);
            rec.feedbackHash=hash(run.reviewFeedback);
            transition(run, 'ready');setMsg(run, 'reason', m('srvgoals.evaluate.followupPreparing'));
          } else {rec.stage='done';const failed=run.criteria.filter(c=>c.type!=='manual' && c.status!=='passed');
            transition(run, failed.length?'blocked':'awaiting_user');
            setMsg(run, 'reason', failed.length ? m('srvgoals.evaluate.recoveryUnmet', failed.map(c=>c.label).join(' · '))
              : m('srvgoals.evaluate.recoveryDone'));}
        }
        const canDelegate = !rec && !run.blockedOutcome
          && valid
          && run.delegateDecisions === true
          && delivery.delegatedAtSend === true
          && !this.holdingNew
          && !runTimeReached(this,run)
          && run.criteria.filter(c => c.type !== 'manual').every(c => c.status === 'passed');
        const pending = run.criteria.filter(c => c.type === 'manual' && c.status !== 'passed');
        if (canDelegate
          && d.action === 'approve'
          && pending.every(c => result.criteria.some(v => v.id === c.id && v.passed === true && typeof v.reason === 'string' && v.reason.trim()))) {
            for (const c of pending)
              this.record(
                run,
                c,
                {
                  source: 'coordinator',
                  passed: true,
                  detail: result.criteria.find(v => v.id === c.id).reason.slice(0, 4000),
                  delegated: true,
                  iteration: run.iteration,
                  deliveryId: delivery.id
                }
              );
            this.setOutcome(run, { allowFollowup: false });
            run.decisionNotice.status = 'delegated';
          } else if (canDelegate && d.action === 'revise') {
            run.reviewFeedback = `${run.reviewFeedback || ''}\n${projectText(run.projectId && this.store.get('projects', run.projectId), '총괄 수정 요청', 'Coordinator change request')}: ${d.reason}\n${d.nextAction}`.slice(-12000);
            for (const c of pending)
              this.record(
                run,
                c,
                {
                  source: 'coordinator',
                  passed: false,
                  detail: `${d.reason}\n${d.nextAction}`.slice(0,4000),
                  delegated: true,
                  iteration: run.iteration,
                  deliveryId: delivery.id
                }
              );
            const limit = this.capacity(run);
            transition(run, limit ? 'limit_reached' : 'ready');
            const limitMsg = limit ? limitReasonMsg(limit) : m('srvgoals.evaluate.delegatedRevision');
            run.reason = limit || String(limitMsg);
            if (limitMsg) run.reasonMsg = limitMsg;
            this.limitPause(run, this.now());
            run.decisionNotice.status = 'delegated';
          }
        delivery.evaluated = true;
        run.pendingEvaluation = null;
        if (pausing) this.keepPausing(run);
        this.store.put('deliveries', delivery);
        this.store.put('runs', run);
        this.store.event(
          ['awaiting_user','blocked'].includes(run.status) ? 'run.decision_required' : 'run.decision_made',
          { runId: run.id, noticeId: run.decisionNotice.id, status: run.status },
          this.now()
        );
        finalizeCompletion(this,run.id,run.version);
        } finally {
          this.holdingNew = false;
        }
    });
  },
  setOutcome(run, { allowFollowup }) {
    // A reported blocker must be reviewed without turning review into permission to retry.
    if (run.blockedOutcome) {
      const reviewingBlocker = run.status === 'evaluating';
      this.closeInterval(run);      // 막힘 대기는 사용자 결정 대기처럼 시간 상한에 포함한다
      transition(run, 'blocked');
      run.reason = run.blockedOutcome.reason;
      if (run.blockedOutcome.reasonMsg) run.reasonMsg = run.blockedOutcome.reasonMsg;
      if (reviewingBlocker && allowFollowup && run.decisionFlow && run.reviewedIteration === run.iteration) {
        transition(run, 'awaiting_user');
        this.requestDecision(run);
      }
      return;
    }
    if (run.criteria.every(c => c.status === 'passed')) {
      transition(run, 'completed');
      this.syncContinuation(run.projectId, { run });
      run.restartRecovery = null;
      setMsg(run, 'reason', m('srvgoals.evaluate.completed'));
      this.cancelQueued(run.id);
      return;
    }
    if (!allowFollowup) {
      if (run.status === 'awaiting_user') setMsg(run, 'reason', m('srvgoals.evaluate.waitingManual'));
      return;
    }
    if (this.draining) {
      this.openPause(run);
      transition(run, 'paused');
      setMsg(run, 'reason', m('srvgoals.evaluate.drainingAfter'));
      return;
    }
    if (run.criteria.every(c => c.status === 'passed' || (c.type === 'manual' && c.status !== 'failed'))) {
      transition(run, 'awaiting_user');
      setMsg(run, 'reason', m('srvgoals.evaluate.waitingConditions'));
      if (run.decisionFlow) this.requestDecision(run);
      return;
    }
    const limit = this.capacity(run);
    if (limit) {
      transition(run, 'limit_reached');
      setReason(run, limit, 'limit');
      const reached = limitReasonMsg(limit);if (reached) run.reasonMsg = reached;
      this.limitPause(run, this.now());
      return;
    }
    if (run.noProgress >= run.limits.noProgress) {
      transition(run, 'blocked');
      setReason(run, REASON.noProgress, 'no_progress');
      run.reasonMsg = limitReasonMsg(REASON.noProgress);
      return;
    }
    transition(run, run.autoContinue ? 'ready' : 'monitoring');
    setMsg(run, 'reason', m(run.autoContinue ? 'srvgoals.evaluate.preparingFollowup' : 'srvgoals.evaluate.monitoring'));
  },
  reconcile(key, decision, note) {
    check(['abandon', 'accept'].includes(decision), m('srvgoals.evaluate.chooseReconcile'));
    return this.store.transaction(() => {
      const d = this.store.get('deliveries', key);
      check(d?.status === 'uncertain', m('srvgoals.evaluate.notUncertain'), 409);
      check(!this.running.has(d.sessionId), m('srvgoals.evaluate.processRunning'), 409);
      check(decision !== 'accept' || typeof d.result === 'string', m('srvgoals.evaluate.noSavedResult'));
      d.status = decision === 'accept' ? 'succeeded' : 'cancelled';
      d.reconciliation = { decision, note: text(note, '확인 근거', 4000), at: this.now() };
      this.store.put('deliveries', d);
      const run = this.run(d.runId);
      if (!executionEnded(run.status) && run.status !== 'pausing') {
        this.openPause(run);
        transition(run, 'paused');
        setMsg(run, 'reason', m('srvgoals.evaluate.reconciled'));
      }
      this.store.put('runs', run);
      this.store.event('delivery.reconciled', { deliveryId: key, decision }, this.now());
      return d;
    });
  },
};
