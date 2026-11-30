// 대신 결정의 적용·종료: 사용자가 답할 때와 같은 내부 함수로 적용하고, 접근·도구 승인은 절대 승인하지 않으며, 반드시 멈출 일 지적은 목표를 멈춘다.
import { id } from '../../../core/util.js';
import { GOAL_HARD_STATES, quietRunning } from '../../quiet-v2.js';
import { kindMsg } from '../../quiet-decisions.js';
import { executionEnded } from '../../states.js';
import { isTransientApplyError, DENY } from './protocol.js';
import { short } from './prompts.js';
import { quietLoopKey } from './queue.js';
import { LOOP_TRANSIENT_GIVE_UP_MS } from '../constants.js';
import { recordMsg, kept, part, fit, msgFields, errorValue, errorPart } from '../labels.js';
import { m } from '../../../../public/i18n/index.js';
import { manualOnlyRemaining } from '../../quiet-classify.js';
import { confirmOnly } from '../confirm-only.js';

export const payloadOf = item => Object.fromEntries(Object.entries({ planDigest: item.planDigest, goalDigest: item.goalDigest, seen: item.resultId, decisionVersion: item.decisionVersion,
  reportHash: item.reportHash, artifactHash: item.artifactHash, ledgerDigest: item.ledgerDigest }).filter(([, v]) => v !== undefined));

export const quietDelegateApply = {
  quietLoopMarkRun(runId, status, reason) {
    const run = this.store.get('runs', runId);
    if (!run || executionEnded(run.status) || GOAL_HARD_STATES.includes(run.status)) return;
    this.settleRunQuiet(run, status, reason);
    this.store.event('run.quiet_loop', { runId, status }, this.now());
  },
  // 사용자의 확인만 남은 목표를 그대로 기다리게 둔다: 임시 완료(사용자 확인 대기)로 표시해 자동 진행은 다음으로 넘어가고, 새 작업과 결정 안내를 만들지 않는다.
  quietLeaveToUser(item, run, generation, goalTitle, { decidedBy, rationale, evidence = [] }) {
    const criterion = run?.criteria?.find(c => c.type === 'manual' && c.status !== 'passed');
    if (!criterion) return;
    this.quietMorningWait(run.id, generation);
    this.markProvisionalDone(run.id, { generation, criterionId: criterion.id, itemId: item.id, resultId: item.resultId ?? run.lastDeliveryId ?? null });
    this.recordQuietDecision(run.projectId, { itemKey: quietLoopKey(item), kind: 'provisional_done', decidedBy, followUp: 'confirm', quietGeneration: generation, goalTitle, runId: run.id,
      summary: recordMsg.provisionalDone(goalTitle, criterion.label), rationale, review: [], evidence, provisional: { criterionId: criterion.id } });
  },
  // 접근 부족으로 막힌 목표에 대안이 없다: 목표를 건너뛰고 필요한 권한을 남긴다(access_denied, resume).
  quietLoopAccessSkip(ctx, run, proposal, review, goalTitle, done) {
    const { projectId, generation, evidence, item } = ctx;
    this.quietLoopMarkRun(run.id, 'skipped', m('srvquiet.apply.accessSkip', part(kept(run, 'reason'), 160)));
    this.recordQuietDecision(projectId, { itemKey: quietLoopKey(item), kind: 'access_denied', decidedBy: 'lead', followUp: 'resume', quietGeneration: generation, goalTitle, runId: item.runId,
      summary: recordMsg.accessNeeded(kept(run, 'reason')), rationale: proposal.rationale, review, evidence: [...evidence], needs: proposal.needs });
    this.quietSplitCandidates(projectId, generation, proposal.splitTo, goalTitle, evidence);
    done();
  },
  // 건너뛴 목표에서 지금 권한으로 할 수 있는 하위 작업을 새 목표 후보로 올린다(총괄이 splitTo로 제안한 것). 후보가 생기면 계획을 다시 확인하게 해 결정 루프가 다음 목표로 집는다.
  quietSplitCandidates(projectId, generation, splitTo, goalTitle, evidence) {
    if (!splitTo?.length) return 0;
    const project = this.store.get('projects', projectId);
    if (!project || project.intake?.status !== 'confirmed') return 0;
    const made = [];
    for (const item of splitTo) { try { made.push(this.addGoalCandidate(project, item.title, item.description)); } catch { /* 후보를 만들 수 없으면 그대로 둔다 */ } }
    if (!made.length) return 0;
    project.intake.planApprovalRequired = true;project.intake.planDeferred = null;
    const handled = project.quietLoopHandled?.keys;
    if (handled) for (const key of Object.keys(handled)) if (key.includes(':plan')) delete handled[key];
    this.store.put('projects', project);
    this.recordQuietDecision(projectId, { kind: 'scope_choice', decidedBy: 'lead', followUp: 'none', quietGeneration: generation, goalTitle,
      summary: m('srvquiet.apply.split', made.length, made.map(row => row.goal.title).join(' / ')), rationale: '', review: [], evidence: [...(evidence || [])] });
    return made.length;
  },
  quietLoopHardStop(ctx, stop, who, review, goalTitle, done) {
    const { projectId, item, generation, evidence, run } = ctx;
    this.recordQuietDecision(projectId, { itemKey: quietLoopKey(item), kind: 'hard_stop', decidedBy: who === '리뷰' ? 'reviewer' : 'lead', followUp: 'resume', quietGeneration: generation, goalTitle, runId: item.runId,
      summary: recordMsg.hardStopPointed(who, stop), rationale: stop.why, review, evidence: [...evidence] });
    const stopped = run && this.store.get('runs', run.id);      // 총괄·리뷰의 판단으로 선 멈춤: 고정 목록의 비밀·과금은 한 번 허용 대상이 아니다
    if (stopped && !['completed', 'cancelled'].includes(stopped.status)) this.store.put('runs', { ...stopped, hardStop: { id: stop.source === 'fixed' ? String(stop.id) : 'mustAsk', why: short(stop.why, 160), ...(stop.whyMsg && short(stop.why, 160) === stop.why ? { whyMsg: stop.whyMsg } : {}), judged: true, at: this.now() }, hardStopPass: null });
    if (run && !['completed', 'cancelled'].includes(this.store.get('runs', run.id)?.status)) this.quietLoopMarkRun(run.id, 'stopped_hard', fit(m('srvquiet.apply.hardStop', String(stop.why)), 300));
    done();
  },
  // 접근·도구 승인: 절대 승인하지 않는다. 거절 처리하고 access_denied(resume)로 기록한다.
  async quietLoopDenyAccess(projectId, item, generation, live, done) {
    const option = (item.options || []).find(o => DENY.includes(o.id));
    let summary = m('srvquiet.apply.denied', part(kept(item, 'title'), 120));
    if (option && live()) {
      try { await this.answerDecision({ id: item.id, option: option.id }, { quietLead: true }); }
      catch (error) { summary = m('srvquiet.apply.denyFailed', summary, errorPart(error, 120)); }
    } else if (!option) summary = m('srvquiet.apply.noDenyOption', summary);
    this.recordQuietDecision(projectId, { itemKey: quietLoopKey(item), kind: 'access_denied', decidedBy: 'system', followUp: 'resume', quietGeneration: generation, goalTitle: short(item.title, 200), runId: item.runId,
      summary, rationale: m('srvquiet.apply.deniedRationale'), review: [], evidence: [] });
    done();
  },
  // 적용: 사용자가 답할 때와 같은 내부 함수와 검증을 쓴다(actor는 quiet-lead).
  async quietLoopApply(ctx, proposal, review, { goalTitle, kind, done, questions, options, disagreement = null }) {
    const { projectId, item, generation, evidence, live } = ctx;
    if (!live()) return;
    let applied = null, error = null;
    // 결함 5(D40): 남은 조건이 사용자가 직접 정한 수동 확인뿐인 목표를 총괄이 일시정지로 정해도 멈추지 않는다. 「아침 확인 대기」로 기록하고 자동 진행은 다음 목표로 넘어간다.
    const run = item.runId ? this.store.get('runs', item.runId) : null;
    if (!questions && proposal.choice === 'pause' && run?.status === 'awaiting_user' && manualOnlyRemaining(run)) {
      // 결함 11: 멈추지 않을 뿐 아니라 「임시 완료(사용자 확인 대기)」로 표시해 진척으로 센다(확인 단계 건너뜀 경로와 같은 처리).
      const criterion = run.criteria.find(c => c.status !== 'passed');
      this.quietMorningWait(run.id, generation);
      this.markProvisionalDone(run.id, { generation, criterionId: criterion.id, itemId: item.id, resultId: item.resultId ?? null });
      this.recordQuietDecision(projectId, { kind: 'provisional_done', decidedBy: 'lead', followUp: 'confirm', quietGeneration: generation, goalTitle, runId: item.runId,
        summary: recordMsg.provisionalDone(goalTitle, criterion.label), rationale: proposal.rationale, review, evidence: [...evidence], provisional: { criterionId: criterion.id } });
      done();return;
    }
    const passedRevision = ['reject', 'fix'].includes(proposal.choice) && confirmOnly(item, run);
    this.quietLoopApplying.add(projectId);      // 이 적용 동안만 사용자 답 잠금을 우회한다(L9)
    try {
      if (questions) {
        for (const a of proposal.answers) this.draftIntake(projectId, a.id, { answer: a.answer, auto: true });
        await this.submitIntake(projectId);      // 회차를 실제로 보낸다. 보낸 뒤에만 처리된 것으로 표시한다
        applied = m('srvquiet.apply.answered', proposal.answers.length);
      } else {
        await this.answerDecision({ id: item.id, option: proposal.choice, text: proposal.answer, ...payloadOf(item) }, { quietLead: true });
        const chosen = options.find(o => o.id === proposal.choice);
        applied = recordMsg.chosen((chosen && short(chosen.label, 80) && part(kept(chosen, 'label'), 80)) || proposal.choice);
      }
    } catch (e) { error = e; } finally { this.quietLoopApplying.delete(projectId); }
    if (!live()) { done();return; }
    if (error && isTransientApplyError(error)) {      // 같은 에이전트가 바쁨·진행 중이거나 불확실한 전달 확인 대기: 사용자에게 넘기지 않고 항목을 처리된 것으로 치지 않은 채 다음 tick에 이 단계(apply)부터 다시 시도한다
      const since = this.quietBusySince.get(`${projectId}:${generation}:${quietLoopKey(item)}:apply:0`) ?? this.now();
      if (this.now() - since >= LOOP_TRANSIENT_GIVE_UP_MS) {      // 결함 6: 끝없이 다시 시도하지 않는다. 기록하고 항목을 사용자 몫으로 돌려준다
        this.recordQuietDecision(projectId, { kind: 'skipped', decidedBy: 'system', followUp: 'confirm', quietGeneration: generation, goalTitle, runId: item.runId,
          summary: recordMsg.applyGivenBack(Math.round((this.now() - since) / 60_000), errorValue(error)), rationale: proposal.rationale, review, evidence: [...evidence] });
        this.clearQuietBusy(projectId, generation, item);
        done();return;
      }
      this.quietNoteBusy(projectId, generation, item, 'apply:0', goalTitle, minutes => m('srvquiet.apply.waiting', errorPart(error, 100), minutes));
      return;
    }
    if (error) {
      // 일시 오류가 아닌 적용 실패: 같은 항목을 최대 2번 다시 시도하고(1분 간격), 그래도 실패하면 사유를 목표에 남겨 결정함 카드에 보이게 한다(처리함으로 조용히 열어 두지 않는다).
      const fresh = this.store.get('projects', projectId), marker = fresh?.quietLoop?.itemKey === quietLoopKey(item) ? fresh.quietLoop : null;
      if (marker && (marker.applyFails || 0) < 2 && quietRunning(fresh) && fresh.quietMode.generation === generation) {
        marker.applyFails = (marker.applyFails || 0) + 1;marker.nextAt = this.now() + 60_000;this.store.put('projects', fresh);
        this.store.event('project.quiet_apply_retry', { projectId, itemId: item.id, attempt: marker.applyFails, message: short(error.message, 160) }, this.now());
        return;
      }
      this.recordQuietDecision(projectId, { kind: 'recovery', decidedBy: 'system', followUp: 'none', quietGeneration: generation, goalTitle, runId: item.runId,
        summary: recordMsg.applyFailed(errorValue(error)), rationale: proposal.rationale, review, evidence: [...evidence] });
      if (item.runId) {
        const failedRun = this.store.get('runs', item.runId);
        if (failedRun) { failedRun.quietApplyFailed = { ...msgFields('message', errorPart(error, 300)), at: this.now(), itemId: item.id };this.store.put('runs', failedRun); }
        this.quietNoteFailure(item.runId, 'apply', errorValue(error));      // D9
      }
      done();return;
    }
    if (passedRevision) { const revised = this.store.get('runs', item.runId);if (revised) { revised.quietPassedRevisions = (revised.quietPassedRevisions || 0) + 1;this.store.put('runs', revised); } }
    if (item.runId) { const okRun = this.store.get('runs', item.runId);if (okRun?.quietApplyFailed) { delete okRun.quietApplyFailed;this.store.put('runs', okRun); } }
    const mapped = item.kind === 'intakeround' ? 'assumption' : item.kind === 'confirm' || item.kind === 'blocked' ? 'review_resolution' : 'scope_choice';
    const recordKind = disagreement ? 'disagreement' : (kind || mapped);
    // 결함 1: 계획을 보류했을 때 총괄(또는 리뷰)이 narrowTo로 「먼저 이것만 진행」할 후보를 적었으면 그 후보만 담은 계획으로 다시 묻고, 없으면 사용자 몫으로 남긴다(결정 묶음 대상).
    const planHold = item.kind === 'intakeplan' && proposal.choice === 'later';
    const narrowing = planHold && !disagreement ? this.quietPlanNarrowing(projectId, proposal, review) : null;
    const followUp = disagreement || planHold && !narrowing ? 'confirm' : item.kind === 'intakeround' || item.kind === 'decision' ? 'confirm' : (proposal.followUp === 'confirm' ? 'confirm' : 'none');
    const rationale = disagreement
      ? m('srvquiet.apply.disagreement', short(JSON.stringify(disagreement.own), 2000), short(JSON.stringify(disagreement.alternatives), 2000), disagreement.finalIsOwn ? 1 : 0, short(proposal.rationale, 2000))
      : proposal.rationale;
    this.recordQuietDecision(projectId, { kind: recordKind, decidedBy: 'lead', followUp, quietGeneration: generation, goalTitle, runId: item.runId,
      summary: disagreement ? recordMsg.disagreementApplied(disagreement.finalIsOwn, applied) : m('srvquiet.apply.kindSummary', kindMsg(recordKind), applied), rationale, review, evidence: [...evidence], needs: proposal.needs });      // 총괄이 결정과 함께 올린 필요한 접근도 기록에 남긴다(결정함의 「필요한 접근」 항목이 된다)
    done();
    if (narrowing) this.quietPlanNarrow(projectId, narrowing, generation, proposal.rationale);
  }
};
