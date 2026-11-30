// 대신 결정의 단계 기계: lead(총괄 안) → review(라운드별) → lead(수정안) … → final → apply. 받아 둔 안·라운드는 매 단계 뒤 project.quietLoop.progress에 저장해 busy·예외 뒤에는 그 단계부터 이어 간다.
import { runTitle } from '../../plain-report.js';
import { id } from '../../../core/util.js';
import { cleanLine } from '../../../core/text.js';
import { LOOP_FORMAT_RETRIES, LOOP_ERROR_BACKOFF_MS } from '../constants.js';
import { REVIEW_ROUNDS } from '../../autonomy-policy.js';
import { quietRunning } from '../../quiet-v2.js';
import { executionEnded } from '../../states.js';
import { accessBlockedOf, manualOnlyRemaining } from '../../quiet-classify.js';
import { confirmOnly, PASSED_REVISION_LIMIT } from '../confirm-only.js';
import { validateLead, validateReview, essence, publicProposal } from './protocol.js';
import { short, describeItem, leadPrompt, reviewerPrompt } from './prompts.js';
import { ACCESS, quietLoopKey } from './queue.js';
import { recordMsg, seatPart, errorValue, SEAT_NAME } from '../labels.js';
import { m } from '../../../../public/i18n/index.js';
import { inEnglish, projectText, storedText } from '../../../core/reply-language.js';

const PAUSE_BY = { user: '사용자', 'quiet-lead': '방해금지 총괄 결정', 'quiet-fix': '방해금지 수정 지시 적용' };
const PAUSE_BY_EN = { user: 'user', 'quiet-lead': 'Quiet Mode Coordinator decision', 'quiet-fix': 'Quiet Mode applying a fix instruction' };
export const quietDelegateMachine = {
  // 처리 중 예외: 받아 둔 안·라운드는 project.quietLoop.progress에 남아 있다. 1분·5분·15분 백오프 뒤 그 단계부터 이어 가고, 3회를 넘으면 항목을 건너뛴다.
  quietLoopError(projectId, item, generation, error) {
    const project = this.store.get('projects', projectId);
    this.store.event('project.quiet_loop_error', { projectId, message: cleanLine(error?.message, 200) }, this.now());
    if (!project || !quietRunning(project) || project.quietMode.generation !== generation) return;
    const marker = project.quietLoop?.itemKey === quietLoopKey(item) ? project.quietLoop : { itemId: item.id, itemKey: quietLoopKey(item), kind: item.kind, generation, since: this.now() };
    marker.errors = (marker.errors || 0) + 1;
    marker.nextAt = this.now() + (LOOP_ERROR_BACKOFF_MS[marker.errors - 1] ?? 0);
    project.quietLoop = marker;
    this.store.put('projects', project);
    if (marker.errors <= LOOP_ERROR_BACKOFF_MS.length) return;
    const run = item.runId ? this.store.get('runs', item.runId) : null;
    if (run && !executionEnded(run.status)) this.quietLoopMarkRun(run.id, 'skipped', m('srvquiet.loop.errorSkip'));
    this.recordQuietDecision(projectId, { kind: 'skipped', decidedBy: 'system', followUp: 'resume', quietGeneration: generation, goalTitle: short(run ? runTitle(run) : item.title, 200), runId: item.runId,
      summary: recordMsg.loopErrorSkipped(marker.errors, errorValue(error)), rationale: '', review: marker.progress?.review || [], evidence: marker.progress?.evidence || [] });
    this.markQuietLoopHandled(projectId, quietLoopKey(item), generation);
    this.clearQuietLoopMarker(projectId, item.id);
  },

  // 단계 기계: lead(총괄 안) → review(라운드별) → lead(수정안) … → final. 받아 둔 안·라운드는 매 단계 뒤 project.quietLoop.progress에 저장해
  // busy·예외 뒤에는 그 단계부터 이어 간다(끝낸 모델 작업을 버리지 않는다).
  async runQuietItem(projectId, item, generation, job) {
    const live = () => { const p = this.store.get('projects', projectId);return quietRunning(p) && p.quietMode.generation === generation; };
    const done = key => { this.markQuietLoopHandled(projectId, key ?? quietLoopKey(item), generation);this.clearQuietLoopMarker(projectId, item.id); };
    if (ACCESS.has(item.kind)) return this.quietLoopDenyAccess(projectId, item, generation, live, done);
    let project = this.store.get('projects', projectId);
    const run = item.runId ? this.store.get('runs', item.runId) : null, goalTitle = short(run ? runTitle(run) : item.title, 200);
    // 사용자가 직접 정한 수동 확인 조건은 총괄이 통과시키지 않는다(설계 §5). 서버가 기본으로 만든 결과 확인(origin.kind가 system_*)만 처리한다.
    if (item.kind === 'confirm') {
      const criterion = run?.criteria?.find(c => c.id === item.criterionId);
      if (criterion?.type === 'manual' && !String(criterion.origin?.kind || '').startsWith('system_')) {
        this.quietMorningWait(run.id, generation);      // 결함 5: 이 목표는 사용자의 확인을 기다리는 채로 두고 자동 진행은 다음 목표로 넘어간다
        if (manualOnlyRemaining(run)) {      // 나머지 조건은 통과했다: 「임시 완료(사용자 확인 대기)」로 표시하고 진척으로 센다. 아침 결정 묶음에 「확인 대기 결과」로 올라간다.
          this.markProvisionalDone(run.id, { generation, criterionId: criterion.id, itemId: item.id, resultId: item.resultId ?? null });
          this.recordQuietDecision(projectId, { itemKey: quietLoopKey(item), kind: 'provisional_done', decidedBy: 'system', followUp: 'confirm', quietGeneration: generation, goalTitle, runId: item.runId,
            summary: recordMsg.provisionalDone(goalTitle, criterion.label), rationale: '', review: [], evidence: [], provisional: { criterionId: criterion.id } });
          return done();
        }
        this.recordQuietDecision(projectId, { itemKey: quietLoopKey(item), kind: 'skipped', decidedBy: 'system', followUp: 'resume', quietGeneration: generation, goalTitle, runId: item.runId,
          summary: recordMsg.manualCheckNeeded(criterion.label), rationale: '', review: [], evidence: [] });
        return done();
      }
    }
    const onlyUser = confirmOnly(item, run);
    if (onlyUser && (run.quietPassedRevisions || 0) >= PASSED_REVISION_LIMIT) {      // 검사가 통과한 목표에 수정을 거듭 보냈다: 더 보내지 않는다(모델도 부르지 않는다)
      this.quietLeaveToUser(item, run, generation, goalTitle, { decidedBy: 'system', rationale: m('srvquiet.loop.revisionLimit') });
      return done();
    }
    // 반납 확인: 하드웨어가 비었는지는 총괄이 확인할 수 없는 사실이라 사용자 몫으로 남기고 「반납 확인 필요」를 기록한다(모델을 부르지 않는다).
    if (item.kind === 'release') {
      this.recordQuietDecision(projectId, { itemKey: quietLoopKey(item), kind: 'skipped', decidedBy: 'system', followUp: 'resume', quietGeneration: generation, goalTitle, runId: item.runId,
        summary: recordMsg.releaseCheckNeeded(item.title), rationale: '', review: [], evidence: [] });
      return done();
    }
    const questions = item.kind === 'intakeround' ? this.quietLoopQuestions(project) : null;
    // 시간표 항목에서 「시작한 것으로 기록」은 총괄이 확인할 수 없는 사실 주장이라 선택지에서 뺀다. 미루기 선택지가 남지 않으면(사용 중 보류·사용 중 늦은 시작) 남는 것은 실제로 쓰고 있을 수 있는 예약의 회수뿐이라
    // 루프가 정하지 않고 사용자 몫으로 남기며 「예약 사용 여부 확인 필요」를 기록한다.
    if (['latestart', 'busyhold'].includes(item.kind)) {
      item = { ...item, options: (item.options || []).filter(o => o.id !== 'record') };
      if (!item.options.some(o => /^later/.test(o.id))) {
        this.recordQuietDecision(projectId, { itemKey: quietLoopKey(item), kind: 'skipped', decidedBy: 'system', followUp: 'resume', quietGeneration: generation, goalTitle, runId: item.runId,
          summary: recordMsg.reservationUseCheckNeeded(item.title), rationale: '', review: [], evidence: [] });
        return done();
      }
    }
    const say = (korean, english) => projectText(project, korean, english), pausedBy = inEnglish(project) ? PAUSE_BY_EN : PAUSE_BY;
    const view = questions ? { kind: 'intakeround', title: short(storedText(project, item, 'title'), 200), summary: say('접수의 열린 질문에 답해야 합니다. 추천안이 있으면 기본으로 고려하세요.', 'The open setup questions must be answered. Where there is a recommendation, consider it the default.'), questions, requirement: short(project.intake?.requirement, 1500) } : describeItem(item, project);
    if (run?.pauseLog?.length) view.pauses = run.pauseLog.slice(-6).map(p => ({ by: pausedBy[p.by] || pausedBy.user, pausedAt: p.at, resumedAt: p.resumedAt ?? null }));      // 결함 4: 누가 멈추고 재개했는지
    if (item.kind === 'intakeplan' && project.quietPlanNarrowed?.digest === item.planDigest) {      // 결함 1: 지난번에 보류하면서 일부 후보만 먼저 진행하기로 해 줄인 계획으로 다시 묻는다
      view.previousHold = say(`지난번에 이 계획을 보류했고 후보를 줄였습니다(남은 후보 index: ${project.quietPlanNarrowed.kept.join(', ')}). 그때 근거: ${project.quietPlanNarrowed.text}`,
        `This plan was held last time and the candidates were narrowed (remaining candidate index: ${project.quietPlanNarrowed.kept.join(', ')}). The reason then: ${project.quietPlanNarrowed.text}`);
      view.decisionHint = say('이 계획은 한 번 보류됐습니다. 위 축소안을 반영해 지금 진행할 수 있으면 approve를 고르고 rationale에 어떻게 줄여 진행하는지 쓰세요. 그래도 진행할 수 없으면 later를 고르세요(그러면 사용자 몫으로 남습니다).',
        'This plan was held once. If it can go ahead now with the narrowed version above, choose approve and write in rationale how you narrow it. If it still cannot go ahead, choose later (it is then left to the user).');
    }
    const waitOption = onlyUser ? { id: 'wait', label: say('사용자 확인을 기다림 — 새 작업 없이 둔다', 'Wait for the user to confirm — no new work'), text: 'none' } : null;
    if (waitOption) {
      view.options = [...(view.options || []), waitOption];
      view.decisionHint = say('검사 조건은 모두 통과했고 남은 것은 사용자의 확인뿐입니다. 사용자만 확인할 수 있으면 wait를 고르세요(새 작업을 만들지 않고 사용자 확인을 기다립니다). 수정(reject·fix)은 지금 결과에 실제 결함이 있어 새 작업이 꼭 필요할 때만 고릅니다. 확인 방법을 문서에 한 줄 더하는 일 같은 것은 결함이 아닙니다.',
        'All checks have passed and only the user’s confirmation is left. If only the user can confirm it, choose wait (no new work; the goal waits for the user). Choose a change (reject or fix) only when the current result has a real defect that needs new work. Adding a line to a document about how to check it is not a defect.');
    }
    const accessBlocked = item.kind === 'blocked' && accessBlockedOf(run);
    if (item.kind === 'decision') view.decisionHint = inEnglish(project) ? 'This is a decision the Coordinator asked the user about. The user cannot answer now, so based on recommendation and alternatives choose fix and write in answer a concrete fix instruction to add to the goal (the recommendation or the option you chose). If it is a hard stop or truly needs the user to confirm, choose pause.' : '총괄이 사용자에게 물은 결정입니다. 사용자는 지금 응답할 수 없으니 recommendation과 alternatives를 근거로 fix를 고르고, answer에 목표에 덧붙일 구체적 수정 지시(권장안 또는 고른 선택지)를 쓰세요. 반드시 멈출 일·사용자 확인이 꼭 필요한 일이면 pause를 고르세요.';
    if (accessBlocked) view.accessBlocked = inEnglish(project) ? 'This goal is blocked for lack of access or permission. Do not request new permissions; if there is a way to do it without this access, choose the fix option and write concrete instructions in answer; otherwise choose stop.' : '이 목표는 접근·권한 부족으로 막혔습니다. 새 권한을 요청하지 말고 이 접근 없이 가능한 방법이 있으면 fix 선택지로 구체적 지시를 answer에 쓰고, 없으면 stop을 고르세요.';
    const options = waitOption ? [...(item.options || []), waitOption] : item.options || [];
    const rounds = Math.min(REVIEW_ROUNDS, project.autonomyPolicy?.reviewRounds ?? REVIEW_ROUNDS);
    const saved = this.quietLoopProgressOf(project, item, generation);      // 항목 키(id + 내용 digest)가 같을 때만 저장한 진행을 이어 간다
    const p = saved ? structuredClone(saved) : { phase: 'lead', round: 1, review: [], evidence: [], proposal: null, rejected: null, own: null };
    const { review, evidence } = p;
    const ctx = { projectId, item, generation, live, job, run, evidence, itemKey: quietLoopKey(item), view };
    const ask = (role, prompt, validate, stage, round) => { this.setQuietLoopMarker(projectId, item, stage, round, generation, p);return this.quietAsk(ctx, role, prompt, validate); };
    const save = () => this.setQuietLoopMarker(projectId, item, p.phase, p.round, generation, p);
    const english = inEnglish(project);
    const leadValidate = value => validateLead(value, { options, questions, english }), reviewValidate = value => validateReview(value, { english });
    const failed = (r, label) => {      // 전달·형식 실패
      if (r.aborted || !live()) return;
      if (r.fail === 'busy') {      // 세션이 바쁘다: 모델을 다시 부르지 않고 다음 tick에 이 단계부터 이어 간다. 오래 걸리면(10분) 한 번만 기록하고, 가드가 세션을 되돌린 뒤 다시 시도한다.
        this.quietNoteBusy(projectId, generation, item, `${p.phase}:${p.round ?? 0}`, goalTitle,
          minutes => m(r.transient === 'auth' ? 'srvquiet.busy.auth' : 'srvquiet.busy.state', seatPart(label === SEAT_NAME.lead ? 'lead' : 'reviewer'), minutes));
        return;
      }
      this.clearQuietBusy(projectId, generation, item);
      // 보내지지 않은 전달(not_sent)은 한 번 실패했다고 사용자에게 넘기지 않는다: 오류 때와 같은 1분·5분·15분 백오프로 같은 단계부터 다시 시도하고, 세 번을 넘겨도 안 될 때만 사용자 몫으로 남긴다(끝나지 않고 영영 사용자 결정으로 남던 접수 계획 사고).
      const retryable = r.fail === 'not_sent' || r.fail === 'tool_denied';
      let counted = false;
      if (retryable && item.runId) {      // 목표가 딸린 항목: 실패 한 번을 같은 실패 집계(D9)에 세고, 한도에 닿으면 그 목표를 건너뛰는 것으로 끝난다
        counted = true;
        if (this.quietNoteFailure(item.runId, 'delivery', r.reason || r.fail).skipped) { done();return; }
      }
      if (retryable) {
        const fresh = this.store.get('projects', projectId), key = quietLoopKey(item), mark = fresh?.quietLoop?.itemKey === key && fresh.quietLoop.generation === generation ? fresh.quietLoop : null, tried = mark?.deliveryRetries || 0;
        if (fresh && tried < LOOP_ERROR_BACKOFF_MS.length) {
          const marker = mark || { itemId: item.id, itemKey: key, kind: item.kind, generation, since: this.now() };
          marker.deliveryRetries = tried + 1;marker.nextAt = this.now() + LOOP_ERROR_BACKOFF_MS[tried];fresh.quietLoop = marker;this.store.put('projects', fresh);
          this.recordQuietDecision(projectId, { kind: 'retry', decidedBy: 'system', followUp: 'none', quietGeneration: generation, goalTitle: goalTitle, runId: item.runId,
            summary: recordMsg.loopDeliveryRetry(label, tried + 1, LOOP_ERROR_BACKOFF_MS.length), rationale: r.reason || '', review: [...review], evidence: [...evidence] });
          return;
        }
      }
      const format = r.fail === 'format', skipRun = format && run && !executionEnded(this.store.get('runs', run.id)?.status || 'completed');
      this.recordQuietDecision(projectId, { kind: format ? 'skipped' : 'recovery', decidedBy: 'system', followUp: format ? 'resume' : 'none', quietGeneration: generation, goalTitle, runId: item.runId,
        summary: format ? recordMsg.loopFormatFailed(label, skipRun) : r.fail === 'tool_denied' ? recordMsg.loopDecisionFailed(label, r.reason) : recordMsg.loopDeliveryFailed(label, r.fail === 'uncertain'),
        rationale: r.reason || '', evidence: [...evidence], review });
      if (skipRun) this.quietLoopMarkRun(run.id, 'skipped', m('srvquiet.loop.formatSkip'));
      else if (!format && item.runId && !counted) this.quietNoteFailure(item.runId, 'delivery', r.reason || r.fail);      // D9: 전달 실패도 같은 실패 집계에 센다(같은 실패가 한도에 닿으면 그 목표를 건너뛴다)
      this.markQuietLoopFailed(projectId, quietLoopKey(item), generation, format ? recordMsg.loopFormatFailed(label, skipRun) : r.fail === 'tool_denied' ? recordMsg.loopDecisionFailed(label, r.reason) : recordMsg.loopDeliveryFailed(label, r.fail === 'uncertain'));
      done();
    };
    for (;;) {
      if (!live()) return;
      if (p.phase === 'lead' || p.phase === 'final') {
        const prompt = leadPrompt(project, view, { questions, now: this.now(), userNotes: this.quietUserNotes(project), ...(p.rejected ? { reviewerAlternatives: p.rejected.alternatives, ownProposal: p.own, final: p.phase === 'final' } : {}) });
        const r = await ask('lead', prompt, leadValidate, p.phase, p.round);
        if (!r.value) return failed(r, '총괄');
        if (r.value.hardStop) return this.quietLoopHardStop(ctx, r.value.hardStop, '총괄', review, goalTitle, done);
        if (p.phase === 'final') {
          p.proposal = r.value;p.kind = 'disagreement';p.disagreement = { own: p.own, alternatives: p.rejected.alternatives, finalIsOwn: essence(r.value) === essence(p.own) };
          p.phase = 'apply';save();
          continue;
        }
        if (waitOption && r.value.choice === 'wait') {      // 아무것도 하지 않는 선택이라 리뷰를 거치지 않는다
          this.quietLeaveToUser(item, this.store.get('runs', item.runId), generation, goalTitle, { decidedBy: 'lead', rationale: r.value.rationale, evidence: [...evidence] });
          return done();
        }
        p.proposal = r.value;p.phase = 'review';save();
        continue;
      }
      if (p.phase === 'apply' && accessBlocked && p.proposal?.choice === 'stop') return this.quietLoopAccessSkip(ctx, run, p.proposal, review, goalTitle, done);
      if (p.phase === 'apply') return this.quietLoopApply(ctx, p.proposal, review, { goalTitle, kind: p.kind, done, questions, options, disagreement: p.disagreement || null });
      const r = await ask('reviewer', reviewerPrompt(project, view, publicProposal(p.proposal), p.round, { questions, userNotes: this.quietUserNotes(project) }), reviewValidate, 'review', p.round);
      if (!r.value) return failed(r, '리뷰');
      review.push({ round: p.round, verdict: r.value.verdict, alternatives: r.value.alternatives, ...(r.value.narrowTo?.length ? { narrowTo: r.value.narrowTo } : {}) });
      if (r.value.askUserBundle) this.chatBundleRequest(projectId, 'review', { itemId: item.id ?? null });      // 리뷰가 묶어서 물으라고 했다: 다음 tick이 대화 창에 결정 묶음을 먼저 쓴다(C6)
      if (r.value.hardStopConcern) return this.quietLoopHardStop(ctx, r.value.hardStopConcern, '리뷰', review, goalTitle, done);
      if (r.value.verdict === 'pass') { p.kind = p.round > 1 ? 'review_resolution' : null;p.phase = 'apply';save();continue; }
      p.rejected = r.value;p.own = publicProposal(p.proposal);
      if (p.round >= rounds) p.phase = 'final';
      else { p.phase = 'lead';p.round += 1; }
      save();
    }
  },
};
