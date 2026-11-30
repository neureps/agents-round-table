// 목표의 상태 바꾸기: 일시정지·재개·종료, 고치기, 수동 확인, 한도, 대기 전달 취소.
import { projectText } from '../../core/reply-language.js';
import { m, setMsg } from '../../../public/i18n/index.js';
import { requireProviderOn } from '../../agents/providers/index.js';
import { releaseStaleBlock } from '../access-gap.js';
import { readySession } from '../delivery/pipeline.js';
import { runTimeReached } from '../quiet-v2.js';
import { manualArtifacts, verifiedManualArtifacts } from '../manual-artifacts.js';
import { id, check, text } from '../../core/util.js';
import { criteria } from '../verifiers.js';
import { taskInput } from '../tasks.js';
import { active, executionEnded, reserving } from '../states.js';
import { canAutoResume } from '../run-lifecycle.js';
import { detailIntegrity } from '../detail-integrity.js';
import { finalizeCompletion } from '../lifecycle/checkpoint.js';
import { boundedFixUsed } from '../fix-suggestion.js';
import { readManualReport } from '../manual-report.js';
import { transition } from '../run-state.js';
import { limitsExempt } from '../quiet/run-policy.js';
import { isMailbox } from '../../agents/providers/index.js';
import { reviveAll } from '../delivery/pipeline.js';
import { REASON } from '../../core/reason-codes.js';
import { releaseForRetry } from '../denied-retry.js';

const PAUSE_REASON = {
  user: m('srvgoals.change.pausedByUser'),
  'quiet-lead': m('srvgoals.change.pausedByQuietLead'),
  'quiet-fix': m('srvgoals.change.pausedByQuietFix')
};
// capacity()가 돌려주는 한도 문장(판정에 쓰는 글자라 문자열 그대로다)의 키. 모르는 문장이면 null.
const LIMIT_MSGS = [m('srvgoals.change.timeLimit'), m('srvgoals.change.iterationLimit'), m('srvgoals.change.messageLimit')];
export const limitReasonMsg = reason => (reason === REASON.noProgress ? m('srvgoals.change.noProgress') : LIMIT_MSGS.find(msg => String(msg) === reason) ?? null);
export const goalChange = {
  record(run, criterion, evidence) {
    // 같은 전달에 대해 같은 판정·같은 해시를 다시 기록하지 않는다(완결된 결과의 재평가가 증거를 부풀리지 않는다). 사용자 확인은 그대로 모두 남긴다.
    const last = criterion.evidence.at(-1);
    if (last && evidence.source !== 'manual' && evidence.deliveryId && last.deliveryId === evidence.deliveryId && last.source === evidence.source
      && last.passed === evidence.passed && last.hash === evidence.hash && last.value === evidence.value && last.detail === evidence.detail) {
      criterion.status = last.passed ? 'passed' : 'failed';
      return last;
    }
    const e = { id: ++run.evidenceSeq, version: run.version, at: this.now(), ...evidence };
    criterion.evidence.push(e);
    criterion.status = e.passed ? 'passed' : e.source === 'manual' ? 'failed' : 'failed';
    return e;
  },
  capacity(run) {
    if (limitsExempt(this, run)) return null;      // 방해금지 중에는 목표별 시간·반복·요청 수 한도가 없다
    if (run.startedAt !== null && runTimeReached(this,run)) return REASON.timeLimit;
    if (run.iteration >= run.limits.iterations) return String(m('srvgoals.change.iterationLimit'));
    if (run.messages >= run.limits.messages) return String(m('srvgoals.change.messageLimit'));
    return null;
  },
  cancelQueued(runId) {
    for (const delivery of this.store.where('deliveries', 'runId', runId)) {
      if (['queued', 'waiting_for_binding'].includes(delivery.status)) {
        delivery.status = 'cancelled';
        this.store.put('deliveries', delivery);
      }
    }
  },
  // by: 사용자가 아닌 쪽이 멈추거나 재개할 때 누구인지('quiet-lead' 방해금지 대신 결정, 'quiet-fix' 방해금지가 수정 지시를 적용하려고). 일시정지·재개 이력(run.pauseLog)에 남는다.
  change(key, action, { by = 'user', human = false, person = human } = {}) {
    return this.store.transaction(() => {
      const run = this.run(key);
      // 방해금지(총괄·복구)는 사용자가 프로젝트를 일시정지한 목표를 재개할 수 없다: 푸는 것은 사용자의 재개뿐이다(결함 147).
      const project = run.projectId ? this.store.get('projects', run.projectId) : null;
      check(!(action === 'resume' && String(by).startsWith('quiet') && !canAutoResume(project, run)), m('srvgoals.change.userPaused'), 409);
      if (action === 'resume' && person && project?.userPause) run.pauseOverride = project.userPause.id;      // 일시정지 중에 사람이 직접 시작한 목표는 보낸다
      if (action === 'resume' && human && run.projectPause) this.liftUserPause(run.projectId, run.id);      // 멈춰 둔 목표를 사용자가 직접 재개했다
      if (action === 'stop' && run.projectPause) this.keepUserPause(run);      // 일시정지한 목표를 중지해도 프로젝트의 일시정지는 남는다(표시가 목표에만 있던 예전 일시정지 포함)
      if (action === 'pause' || action === 'stop') {
        check(!executionEnded(run.status), m('srvgoals.change.alreadyEnded'), 409);
        check(action !== 'pause' || run.status !== 'pausing', m('srvgoals.change.pauseFinishing'), 409);
        if (action === 'pause') this.openPause(run);      // 복구 대기의 시작 시각을 읽은 뒤에 표식을 지운다
        run.restartRecovery = null;
        run.recoveryDeliveryId = null;
        run.connectionWaits = 0;
        run.connectionWaitReason = null;
        run.connectionCheck = null;      // 멈추면 "연결 테스트 중" 표시도 끝난다(테스트 결과는 에이전트에 기록된다)
        transition(run, action === 'pause' ? 'paused' : 'cancelled');
        this.approvals.declineRun(run.id, action === 'pause' ? 'paused' : 'stopped');      // 대기 중인 실행 허가 요청은 바로 거절한다
        setMsg(run, 'reason', action === 'pause' ? PAUSE_REASON[by] || PAUSE_REASON.user : m('srvgoals.change.stoppedByUser'));
        if (action === 'pause') run.pauseLog = [...(run.pauseLog || []), { at: this.now(), by }].slice(-20);
        if (action === 'pause' && by === 'user') delete run.quietResume;      // 사용자가 멈춘 목표의 재시도 예약은 거둔다
        this.cancelQueued(run.id);
        this.cancelUnexposedMailbox(run);
      } else if (action === 'resume') {
        this.assertRunAgents(run);
        check(run.status !== 'pausing', m('srvgoals.change.resumeAfterPause'), 409);
        // The paused interval never counts against the time limit, so close it before any limit check.
        this.closePause(run);
        if (run.pauseLog?.length && !run.pauseLog.at(-1).resumedAt) run.pauseLog = [...run.pauseLog.slice(0, -1), { ...run.pauseLog.at(-1), resumedAt: this.now(), resumedBy: by }];
        run.restartRecovery = null;      // 직접 재개하면 복구 대기 표식은 끝난다(진행 중인 복구 확인은 표식 id가 달라져 스스로 멈춘다)
        const hostReady = this.resources?.ready() || this.resources?.loading();      // 정보를 읽는 중이면 시작해 두고 스케줄러가 기다린다
        check(!reserving(run) || hostReady, m('srvgoals.change.hostNotReady'), 409);
        check(!this.draining, m('srvgoals.common.draining'), 409);
        check(!executionEnded(run.status), m('srvgoals.change.endedNoResume'), 409);
        check(!this.store.where('deliveries', 'runId', key).some(d => d.kind !== 'handoff_summary' && ['claimed', 'running', 'uncertain'].includes(d.status)
          || d.kind === 'handoff_summary' && ['claimed', 'running'].includes(d.status)), m('srvgoals.change.inFlight'), 409);
        if (human) {      // 사람의 다시 시도·재개: 거절 뒤 「승인 필요」로 남은 에이전트를 풀고, 다음 작업 지시에 거절된 명령을 알린다
          releaseForRetry(this, [this.workSession(run), run.reviewerId]);
          if (run.deniedCommand) run.retryCommand = run.deniedCommand;
        }
        reviveAll(this, [this.workSession(run), run.reviewerId, ...this.store.where('deliveries', 'runId', key).filter(d => d.status === 'waiting_for_binding').map(d => d.sessionId)]);      // 재시작 직후 아직 쓰지 않은 세션은 다시 연결한다(결함 42)
        const session = this.session(this.workSession(run));
        requireProviderOn(session.provider);
        if (run.reviewerId) requireProviderOn(this.session(run.reviewerId).provider);
        this.resetFailedConnection(run, session);
        if (run.reviewerId) this.resetFailedConnection(run, this.session(run.reviewerId));
        const hardwareReady = this.store.where('deliveries', 'runId', key)
          .find(d => d.version === run.version && d.status === 'waiting_for_binding' && d.hardwareResultReady && !d.modelDispatchIntentAt);
        const waitingOnlyManual = run.criteria.every(c => c.status === 'passed' || (c.type === 'manual' && c.status !== 'failed'));
        const saved = this.store.where('deliveries', 'runId', key)
          .filter(d => d.version === run.version && d.kind !== 'handoff_summary' && d.status === 'succeeded'
            && (!d.evaluated || (waitingOnlyManual && !run.reviewPending))).at(-1);
        if (!saved) {
          const testing = [hardwareReady ? hardwareReady.sessionId : this.workSession(run), run.reviewerId].filter(Boolean)
            .some(sessionId => this.session(sessionId).connectionTest?.status === 'running');
          check(!testing, m('srvgoals.change.testing'), 409);
          check(session.state !== 'terminal', m('srvgoals.change.inTerminal'), 409);
          // 재시작 표식만 있는 세션은 다시 시도·재개 때 되살린다(결함 63)
          const working = readySession(this, hardwareReady ? hardwareReady.sessionId : session.id);
          check(working.state !== 'approval_required', m('srvgoals.change.clearApprovalFirst'), 409);
          check(['prepared', 'idle'].includes(working.state), m('srvgoals.change.reconnectAgent'), 409);
          if (run.reviewerId) check(['prepared', 'idle'].includes(readySession(this, run.reviewerId).state), m('srvgoals.change.reconnectReviewer'), 409);
        }
        const limit = saved
          || run.reviewPending
          || hardwareReady
          ? (run.startedAt !== null && runTimeReached(this,run) ? REASON.timeLimit : null)
          : this.capacity(run);
        check(!limit, limitReasonMsg(limit) ?? (limit || ''), 409);
        transition(run, saved ? 'evaluating' : 'ready');
        setMsg(run, 'reason', m(saved ? 'srvgoals.change.reverify' : 'srvgoals.change.preparing'));
        run.pendingEvaluation = saved?.id || null;
        run.startedAt ??= this.now();
        // Never replay a queued delivery from an old binding. Build a new, explicit request.
        this.cancelQueued(key);
        if (hardwareReady) {
          hardwareReady.status = 'queued';
          hardwareReady.instance = this.session(hardwareReady.sessionId).instance;
          hardwareReady.resumeManagedExecution = true;
          this.store.put('deliveries', hardwareReady);
          transition(run, hardwareReady.kind === 'review' ? 'waiting_review' : 'waiting_result');
          setMsg(run, 'reason', m('srvgoals.change.reviewSavedJob'));
        }
      } else throw new Error('지원하지 않는 실행 동작');
      this.store.put('runs', run);
      this.store.event(`run.${action}`, { runId: key }, this.now());
      if (action === 'stop') {
        if (reserving(run)) this.resources?.cancel(run);
        this.abortRun(run);      // 이 목표가 소유한 job만 취소한다(리뷰를 함께 쓰는 다른 목표의 job은 건드리지 않는다)
        for (const d of this.store.where('deliveries', 'runId', key)) if (d.status === 'running' && isMailbox(this.session(d.sessionId))) {
          d.status = 'uncertain';
          setMsg(d, 'reason', m('srvgoals.change.stopUnknown'));
          this.store.put('deliveries', d);
        }
      }
      return run;
    });
  },
  // 역할을 바꾸는 동안(WO-10e)에는 그 프로젝트의 목표를 고치거나 새로 만들지 않는다.
  roleChangeBusy(projectId) {
    const status = projectId ? this.store.get('projects', projectId)?.roleChange?.status : null;
    return ['finishing', 'saving', 'rebinding', 'resuming'].includes(status);
  },
  async revise(key, input, {markFix=false,consumeBoundedFix=false} = {}) {
    const run = this.run(key);
    const priorBoundedFix=markFix && boundedFixUsed(run);
    check(!this.roleChangeBusy(run.projectId), m('srvgoals.change.roleChangingEdit'), 409);
    check(run.status === 'paused' || run.status === 'blocked', m('srvgoals.change.pauseBeforeEdit'), 409);
    check(
      !this.runSessionIds(run).some(key => this.running.has(key)) && !this.store.where('deliveries', 'runId', key).some(d => ['uncertain', 'running', 'claimed'].includes(d.status)),
      m('srvgoals.change.checkDelivery'),
      409
    );
    const task = taskInput({ ...input, ...(run.workMode ? { workMode: run.workMode, description: input.description ?? run.description } : {}) });
    // keepCriteria: 지금의 완료 조건을 그대로 새 버전에 쓴다(목표 고치기). 판정 상태와 근거는 새 버전에서 다시 쌓는다.
    if (input.keepCriteria === true) task.definitions = run.criteria.map(({ status, evidence, ...rest }) => rest);
    run.history ||= [];
    run.history.push({
      version: run.version,
      goal: run.goal,
      criteria: run.criteria,
      ...(run.noProgressReview ? { noProgressReview: run.noProgressReview } : {}),
      ...(run.workMode ? { workMode: run.workMode, description: run.description } : {})
    });
    delete run.noProgressReview;
    run.goal = task.goal;
    const priorCriteria = run.criteria;
    run.criteria = criteria(task.definitions);
    if (input.keepCriteria === true) for (const c of run.criteria) {      // 같은 조건을 그대로 쓰는 고치기는 서버가 붙인 출처 표지(system_*)를 잃지 않는다(사용자가 정한 조건으로 오인되지 않게)
      const old = priorCriteria.find(o => o.id === c.id && o.type === c.type && o.origin && /^system_/.test(String(o.origin.kind)));
      if (old) c.origin = old.origin;
    }
    if (run.workMode) run.description = task.description;
    run.version++;
    if(markFix && (priorBoundedFix || consumeBoundedFix))run.boundedFixState={used:true,
      usedVersion:run.boundedFixState?.usedVersion ?? (consumeBoundedFix ? run.version - 1 : null)};
    else if(markFix && run.boundedFixState?.used===false)delete run.boundedFixState;
    run.decisionNotice = null;
    run.decisionRequested = null;
    run.resourcePlan = null;
    run.lastResult = null;
    run.lastDeliveryId = null;      // 이전 버전의 결과는 새 버전의 결과가 아니다: 직접 확인은 새 결과를 수집한 뒤에만 열린다
    run.reviewedIteration = 0;
    run.reviewFeedback = null;
    run.reviewPending = false;
    run.pendingEvaluation = null;
    run.blockedOutcome = null;
    check(!run.criteria.some(c => c.type === 'reviewer') || run.reviewerId, m('srvgoals.common.needReview'));
    this.openPause(run);
    transition(run, 'paused');
    setMsg(run, 'reason', m('srvgoals.change.newVersion'));
    if (run.projectPause) run.projectPause.resumeAs = 'resume';
    this.store.transaction(() => {
      if (reserving(run)) this.resources?.cancel(run);
      this.cancelQueued(key);
      this.store.put('runs', run);
      this.store.event('run.revised', { runId: key, version: run.version }, this.now());
    });
    return run;
  },
  // 결과에 대한 결정이 들어오면 남아 있는 진척 없음 복구는 끝난다(2026-11-29: 보내지 못한 결정 안내의 기록이 사용자의 수정 요청을 가로채 목표를 막았다).
  // 사용자의 결정: 기록을 따로 남기고 보통 흐름으로 간다. 총괄이 대신한 결정: 도는 복구는 건드리지 않고, 죽은 안내만 닫는다(자동 복구를 새로 열지 않는다).
  endRecoveryByDecision(run, by) {
    const rec = run.noProgressReview;
    if (!rec || !['review', 'decision', 'followup', 'final_review'].includes(rec.stage)) return;
    const key = { review: rec.reviewId, decision: rec.decisionId, followup: rec.followupId, final_review: rec.finalReviewId }[rec.stage];
    if (by && ['queued', 'claimed', 'running'].includes(key && this.store.get('deliveries', key)?.status)) return;
    this.cancelQueued(run.id);
    run.reviewPending = false;
    this.store.event('run.recovery_superseded', { runId: run.id, stage: rec.stage, by: by || 'user' }, this.now());
    if (by) { rec.stage = 'stopped';return; }
    run.supersededRecovery = { ...rec, supersededAt: this.now() };
    delete run.noProgressReview;
    run.decisionNotice = null;
    run.decisionRequested = null;
  },
  // seen: 승인(passed=true)할 때 사용자가 본 결과의 전달 id. 지금의 최신 결과와 다르면 승인하지 않는다(화면·결정함·음성·다른 클라이언트 모두 같은 규칙).
  manual(key, criterionId, passed, detail, seen, reportHash, artifactHash, artifactToken, { by = null } = {}) {
    check(typeof passed === 'boolean', m('srvgoals.change.passRequired'));
    return this.store.transaction(() => {
      const run = this.run(key);
      if (passed) {
        const manifest = manualArtifacts(run);
        check(!manifest.hash || verifiedManualArtifacts(artifactToken,run,artifactHash), m('srvgoals.change.recheckFiles'), 409);
        const report = readManualReport(this, key);
        check(!report || reportHash === report.hash, m('srvgoals.change.recheckReport'), 409);
      }
      check(!executionEnded(run.status), m('srvgoals.common.goalEnded'), 409);
      // 총괄의 복구 판단이 도는 중의 결정은 받지 않는다(두 판단이 같은 결과를 동시에 바꾸지 않게). 무엇을 기다리는지 그대로 말한다.
      const guide = run.noProgressReview?.stage === 'decision' && run.noProgressReview.decisionId ? this.store.get('deliveries', run.noProgressReview.decisionId) : null;
      check(!['claimed', 'running'].includes(guide?.status), m('srvgoals.change.guideRunning'), 409);
      // 확인이 가리키는 결과는 이 목표의 이 버전에서 정상 수집된 것이어야 한다(옛 버전·다른 목표·실패한 전달의 결과로는 승인할 수 없다).
      const result = run.lastDeliveryId ? this.store.get('deliveries', run.lastDeliveryId) : null;
      check(
        result && result.runId === run.id && result.version === run.version && result.status === 'succeeded',
        m('srvgoals.change.noResultForVersion'),
        409
      );
      check(
        run.lastDeliveryId && !this.runSessionIds(run).some(key => this.running.has(key)) && !['waiting_result','evaluating','waiting_review'].includes(run.status),
        m('srvgoals.change.collectFirst'),
        409
      );
      check(!passed || (typeof seen === 'string' && seen === run.lastDeliveryId), m('srvgoals.change.seeLatest'), 409);
      const criterion = run.criteria.find(c => c.id === criterionId && c.type === 'manual');
      check(criterion, m('srvgoals.change.notManual'));
      // 승인은 근거를 적지 않아도 된다(기본 문구). 거절·수정 요청은 지금처럼 근거가 필요하다.
      const defaultNote=passed && !(typeof detail === 'string' && detail.trim());
      const note = defaultNote ? REASON.manualApproved : text(detail, '확인 근거', 4000);
      const proof=detailIntegrity({source:'manual',criterionId:criterion.id,passed,deliveryId:run.lastDeliveryId,version:run.version,
        detail:note,kind:defaultNote?'default':'provided'});
      if (!passed && !by) releaseStaleBlock(this, run);      // 사람의 수정 요청은 명시적 재개다(결함 74). 총괄이 대신한 것(by)은 무진척 한도를 그대로 지킨다
      this.record(run, criterion, { source: 'manual', passed, detail: note, iteration: run.iteration, deliveryId: run.lastDeliveryId,detailIntegrity:proof, ...(by ? { by } : {}) });      // by: 사용자가 아닌 쪽이 대신 판단했다면 누구인지(방해금지 중 총괄)
      this.endRecoveryByDecision(run, by);
      if (!by) { delete run.quietPassedRevisions;delete run.quietMorningWait;delete run.provisionalDone; }      // 사용자의 결정 뒤에는 대신 판단의 횟수와 「확인 대기」 표시를 새로 센다
      if (!by) this.recordStream(run.lastDeliveryId, { type: 'user', targetRole: 'worker',      // 사용자가 결과 확인에 적은 말은 대화 줄에도 남는다
        text: projectText(run.projectId && this.store.get('projects', run.projectId), passed ? `결과 승인${defaultNote ? '' : `: ${note}`}` : `수정 요청: ${note}`, passed ? `Result approved${defaultNote ? '' : `: ${note}`}` : `Changes requested: ${note}`) });
      this.setOutcome(run, { allowFollowup: !passed && active.has(run.status) });
      if (!passed && run.status === 'monitoring') {
        transition(run, 'ready');
        setMsg(run, 'reason', m('srvgoals.change.revisionDelivered'));
      }
      if (!passed && by) run.revisionPending = { at: this.now() };      // 총괄의 수정 요청: 작업을 다시 보내기 전까지 화면은 「수정 준비 중」이다
      this.store.put('runs', run);
      this.store.event('criterion.manual', { runId: key, criterionId }, this.now());
      finalizeCompletion(this,run.id,run.version);
      return run;
    });
  },
};
