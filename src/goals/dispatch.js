import { m, setMsg, render } from '../../public/i18n/index.js';
import { inEnglish, projectText, storedText } from '../core/reply-language.js';
import {quietApprovalQueue} from './quiet-approval-queue.js';
import {runTimeReached,messagesReached} from './quiet-v2.js';
import {quietRunSendBlock,quietStamp} from './quiet/send-gate.js';
// 목표 요청을 큐에 쌓고 실제로 발송하며 결과를 닫는 메서드.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { requestedModel } from '../agents/model-evidence.js';
import { id, check, directory, hash, uuid } from '../core/util.js';
import { settings as timetableSettings } from '../hardware/shared-hardware.js';
import { active, executionEnded, live, reserving } from './states.js';
import { appFaultCode } from '../agents/providers/codex-desktop.js';
import { parseReplySummary } from './reply-summary.js';
import { resultPacket } from './result-packet.js';
import { MCP_SERVER_PATH, PERMISSION_TOOL } from './agent-approvals.js';
import { specDigest } from '../memory/projector.js';
import { validResultIntegrity } from '../agents/result-integrity.js';
import { limitReasonMsg } from './goal/change.js';
import { composeHandoffDelivery, validateHandoff } from './lifecycle/handoff.js';
import { transition } from './run-state.js';
import { asksApprovals, oldUserNoticeBlocked, refusedSessionState, deliveryPlan } from './quiet/run-policy.js';
import { quietRunning } from './quiet-v2.js';
import { ANTIGRAVITY_QUIET_DENY_RULES } from '../agents/providers/antigravity.js';
import { claudeApprovalFlow, isAntigravity, isAppInterface, isCodexAppServer, isMailbox, safeCommandAllowlist } from '../agents/providers/index.js';
import { sessionForSend, readySession, resendAfterDenial, reservesHardware, deliveryReadOnly } from './delivery/pipeline.js';
import { REASON, isReviewToolDenied } from '../core/reason-codes.js';
import { deniedCommand, retryNote } from './denied-retry.js';
import { quietEnabled } from './quiet-v2.js';
import { heldByProjectPause } from './run-lifecycle.js';

const SUPERVISOR_SUMMARIES = {
  work: m('srvgoals.stream.work'),
  nudge: m('srvgoals.stream.nudge'),
  review: m('srvgoals.stream.review'),
  decision: m('srvgoals.stream.decision'),
  resource_plan: m('srvgoals.stream.resourcePlan'),
  timetable_confirm: m('srvgoals.stream.timetable')
};

// 보내지 못한 결과: 한국어 이유와 키.
const said = (status, msg) => ({ status, reason: String(msg), reasonMsg: msg });
// 다른 문장에 끼워 넣을 이유: 키가 그 문장의 것일 때만 키를, 아니면 문장 그대로.
const reasonPart = outcome => (outcome.reasonMsg && render(outcome.reasonMsg, 'ko') === outcome.reason ? outcome.reasonMsg : String(outcome.reason || ''));

export const dispatch = {
  enqueue(run, sessionId, kind, messageId = id(), body) {
    if(body===undefined){
      body=this.prompt(run, kind);
      if (run.retryCommand && ['work', 'nudge'].includes(kind)) body += retryNote(run.projectId && this.store.get('projects', run.projectId), run.retryCommand);      // 사람의 다시 시도에만
    }
    // The latest handoff memo is reference material only (never an approval). Empty memos add nothing; long ones are cut.
    const journal = run.projectId && this.store.get('journal', 'project:' + run.projectId);
    const memo = typeof journal?.notes === 'string' ? journal.notes.trim().slice(0, 4000) : '';
    if (memo && kind !== 'timetable_confirm' && inEnglish(this.store.get('projects', run.projectId))) body += `\n[Latest project handoff · reference only, grants no extra permission]\n${memo}\nFull history and handoff for a new agent: ${this.journal.directory || 'memory store'}/`
      + `${run.projectId}/current-handoff.json. The current goal and the user’s latest instructions come first; do not reuse a past GO or run command.`;
    else if (memo && kind !== 'timetable_confirm') body += `\n[프로젝트 최신 인계 · 참고자료, 권한 확대 아님]\n${memo}\n전체 이력 및 새 에이전트 인계: ${this.journal.directory || '메모리 저장소'}/`
      + `${run.projectId}/current-handoff.json. 현재 목표와 최신 사용자 지시가 우선이며, 과거 GO나 실행 명령을 재사용하지 마세요.`;

    check(!this.draining, m('srvgoals.dispatch.draining'), 409);
    // The hand-over confirmation of a promise-based reservation is part of returning the hardware, so a project pause does not block it.
    check(
      kind === 'timetable_confirm' || (!this.holdingNew && run.status !== 'pausing' && !(run.projectPause && run.status === 'paused')),
      m('srvgoals.dispatch.projectPaused'),
      409
    );
    const previous = this.store.get('deliveries', messageId);
    if (previous) {
      check(
        previous.runId === run.id && previous.sessionId === sessionId && previous.kind === kind && previous.body === body && previous.version === run.version,
        m('srvgoals.dispatch.idConflict'),
        409
      );
      return previous;
    }
    if (run.coordinatorId && kind !== 'timetable_confirm') this.assertRunAgents(run);
    const session = readySession(this, sessionId);      // 재시작 직후 아직 쓰지 않은 세션은 되살린다(결함 43: 모든 전달 종류가 세션을 고르는 한 곳)
    if (reservesHardware(reserving, run, kind))
      check(this.resources?.stage(run, session, kind) === 'ready', m('srvgoals.dispatch.noGrantYet'), 409);
    check(['prepared', 'idle'].includes(session.state), m('srvgoals.dispatch.agentNotReady'), 409);
    const outstanding = this.store.where('deliveries', 'sessionId', sessionId).some(d =>
      ['queued', 'claimed', 'running', 'uncertain'].includes(d.status)
      && !(d.kind === 'user_chat' && ['queued', 'running'].includes(d.status)));
    check(!outstanding, m('srvgoals.dispatch.agentOutstanding'), 409);
    const delivery = {
      id: messageId,
      runId: run.id,
      conversationOrigin: kind !== 'review' && sessionId === this.decisionSession(run) ? {projectId:run.projectId,role:'lead',runId:run.id,runVersion:run.version}
        : ['nudge','verify'].includes(kind) ? {projectId:run.projectId,role:'system',runId:run.id,runVersion:run.version} : null,
      version: run.version,
      sessionId,
      instance: session.instance,
      kind,
      body,
      status: 'queued',
      createdAt: this.now(),
      attempts: [],
      result: null,
      inReplyTo: run.lastDeliveryId || null
    };
    const stamp=quietStamp(this,run);if(stamp!==undefined)delivery.quietGeneration=stamp;      // 방해금지 중에 만든 전달: 발송 직전 generation 일치를 본다
    if(run.noProgressReview && ((kind==='review' && ['review','final_review'].includes(run.noProgressReview.stage))
      || (kind==='decision' && run.noProgressReview.stage==='decision') || (kind==='work' && run.noProgressReview.stage==='followup')))
      delivery.noProgressRecovery={version:run.version,stage:run.noProgressReview.stage};
    if(kind==='work' && run.noProgressReview?.stage==='followup') {
      check(!run.noProgressReview.followupId, m('srvgoals.dispatch.followupDone'),409);
      run.noProgressReview.followupId=delivery.id;
    }
    if(run.projectId) delivery.memoryContractDigest=specDigest(this.store.get('projects',run.projectId));
    this.store.put('deliveries', delivery);
    this.store.event('delivery.queued', { deliveryId: delivery.id, runId: run.id, kind }, this.now());
    return delivery;
  },
  async dispatch(key, signal) {
    let delivery = this.store.get('deliveries', key), run = this.run(delivery.runId), session = this.session(delivery.sessionId);
    if (run.coordinatorId && delivery.kind !== 'timetable_confirm') this.assertRunAgents(run);
    const confirmation = delivery.kind === 'timetable_confirm';     // independent of the goal's state: it only asks whether hardware use really ended
    if (this.draining || (!confirmation && (!active.has(run.status) || delivery.version !== run.version)) || session.instance !== delivery.instance) {
      delivery.status = 'cancelled';
      this.store.put('deliveries', delivery);
      return;
    }
    if (!['prepared', 'idle'].includes(readySession(this, session.id).state)) return;
    const paused = () => !confirmation && delivery.kind !== 'user_chat' && heldByProjectPause(this.store.get('projects', run.projectId), this.run(run.id));
    if (paused()) return;      // 일시정지한 프로젝트의 대기 요청은 재개까지 대기열에 둔다
    if (this.holdForFolder(run.id, delivery.id)) return;      // 같은 폴더의 다른 목표가 쓰는 동안은 보내지 않고 대기열에 둔다(하드웨어 예약보다 먼저)
    run = this.run(delivery.runId);
    if (this.store.where('deliveries', 'sessionId', session.id).some(d => d.kind === 'user_chat' && d.status === 'running')) return;
    try {
      check(await directory(session.cwd) === session.cwd, m('srvgoals.dispatch.folderChanged'));
    }
    catch (error) {
      this.finish(key, { status: 'not_sent', reason: error.message, reasonMsg: error.msg });
      return;
    }
    const needsReservation = !confirmation && reserving(run) && this.resources && !delivery.resumeManagedExecution;      // 함수 reserving과 이름이 겹치지 않게 한다
    if (needsReservation && reservesHardware(reserving, run, delivery.kind)) {
      // 폴더 확인을 기다리는 동안 목표가 끝나거나 바뀌었을 수 있다. stage는 오래된 run을 저장할 수 있으므로 그 전에 최신 상태를 다시 읽어 확인한다.
      delivery = this.store.get('deliveries', key);
      run = this.run(delivery.runId);
      session = this.session(delivery.sessionId);
      const stale = this.draining || delivery.status !== 'queued' || !active.has(run.status) || delivery.version !== run.version;
      if (stale || session.instance !== delivery.instance) {
        if (delivery.status === 'queued') {
          delivery.status = 'cancelled';
          this.store.put('deliveries', delivery);
        }
        return;
      }
      // 시작 시한이 지나 취소된 예약의 재예약은 claim 트랜잭션 밖에서 해서 롤백되지 않게 한다.
      // 공유 하드웨어가 아직 대기 중이면 요청을 실패로 닫지 않고 목표를 ready로 되돌려 다음 tick이 다시 기다리게 한다.
      let stage;
      try {
        stage = this.resources.stage(run, session, delivery.kind);
      }
      catch (error) {
        this.finish(key, said('not_sent', m('srvgoals.dispatch.hardwareBlocked', error.msg ?? error.message)));
        return;
      }
      if (stage === 'waiting') {
        this.requeueForResources(key);
        return;
      }
      if (stage === 'revoked') {      // 시작하지 않아 예약이 회수됐다: 자동으로 다시 예약하지 않고 요청을 닫는다(목표는 막힘, 이어서 하면 새로 계획한다)
        this.finish(key, said('not_sent', m('srvgoals.dispatch.revoked')));
        return;
      }
    }
    // User stop/version/binding may have changed while the path check awaited.
    let claimed;
    try {
      claimed = this.store.transaction(() => {
        delivery = this.store.get('deliveries', key);
        run = this.run(delivery.runId);
        session = this.session(delivery.sessionId);
        if (
          this.draining
            || this.switchingConnection
            || delivery.status !== 'queued'
            || (!confirmation && (!active.has(run.status) || delivery.version !== run.version))
            || session.instance !== delivery.instance
            || !['prepared', 'idle'].includes(session.state)
            || this.store.where('deliveries', 'sessionId', session.id).some(d => d.kind === 'user_chat' && d.status === 'running')
            || (!confirmation && this.folderBusy(run, delivery))      // 폴더 확인을 기다리는 동안 다른 목표가 쓰기 시작했을 수 있다
            || paused()      // 그사이 사용자가 일시정지했을 수 있다
        )
          return false;
        if (confirmation) {      // not a work message: no iteration, no message budget, no limit check
          delivery.status = 'claimed';
          delivery.attempts.push({ id: id(), at: this.now(), instance: session.instance });
          session.state = 'working';
          this.store.put('deliveries', delivery);
          this.store.put('sessions', session);
          this.store.event('delivery.claimed', { deliveryId: key, runId: run.id, kind: delivery.kind }, this.now());
          return true;
        }
        const sendBlock=quietRunSendBlock(this,run,delivery.quietGeneration);
        if(sendBlock){delivery.status='cancelled';delivery.reason=sendBlock;this.store.put('deliveries',delivery);this.holdRunForSendBlock(run.id,delivery.id,sendBlock);return false;}
        check(!oldUserNoticeBlocked(this,delivery,run.projectId,delivery.sentBody || delivery.body),m('srvgoals.dispatch.noticeOld'),409);
        if (run.coordinatorId) this.assertRunAgents(run);
        const resumedHardware = delivery.resumeManagedExecution && delivery.hardwareResultReady && !delivery.modelDispatchIntentAt;
        const reason = resumedHardware ? (runTimeReached(this,run) ? REASON.timeLimit : null) : this.capacity(run);
        if (reason && !['review', 'decision'].includes(delivery.kind)) {
          delivery.status = 'cancelled';
          transition(run, 'limit_reached');
          run.reason = reason;
          const limit = limitReasonMsg(reason);if (limit) run.reasonMsg = limit;
          this.limitPause(run, this.now());
          this.store.put('deliveries', delivery);
          this.store.put('runs', run);
          return false;
        }
        if (delivery.kind === 'decision' && (messagesReached(this,run) || runTimeReached(this,run))) {
          delivery.status = 'cancelled';
          setMsg(run, 'reason', m('srvgoals.dispatch.decisionLimit'));
          transition(run, 'awaiting_user');
          this.store.put('deliveries', delivery);
          this.store.put('runs', run);
          this.store.event('run.decision_required', { runId: run.id }, this.now());
          return false;
        }
        if (!resumedHardware && messagesReached(this,run)) {
          transition(run, 'limit_reached');
          setMsg(run, 'reason', m('srvgoals.dispatch.messageLimit'));
          this.limitPause(run, this.now());
          delivery.status = 'cancelled';
          this.store.put('runs', run);
          this.store.put('deliveries', delivery);
          return false;
        }
        if (reservesHardware(reserving, run, delivery.kind)) {
          check(this.resources, m('srvgoals.common.noReservationLink'), 409);
          if (resumedHardware) this.resources.assertActive(delivery, session, { requireJobCompletion: true });
          else this.resources.claim(run, delivery, session);
        }
        delivery.status = isMailbox(session) ? 'running' : 'claimed';
        if (!resumedHardware) {
          delivery.attempts.push({ id: id(), at: this.now(), instance: session.instance });
          run.messages++;
          if (!['review', 'decision', 'resource_plan'].includes(delivery.kind)) run.iteration++;
        }
        if (delivery.kind === 'decision') delivery.delegatedAtSend = run.delegateDecisions === true;
        session.state = isMailbox(session) ? 'unknown' : 'working';
        this.store.put('deliveries', delivery);
        this.store.put('runs', run);
        this.store.put('sessions', session);
        this.store.event('delivery.claimed', { deliveryId: key, runId: run.id, kind: delivery.kind }, this.now());
        return true;
      });
    } catch (error) {
      this.finish(key, said('not_sent', m('srvgoals.dispatch.sendBlocked', error.msg ?? error.message)));
      return;
    }
    if (!claimed || isMailbox(session)) return;
    if (reservesHardware(reserving, run, delivery.kind) && this.resources.authorize) {
      try {
        const authorized = await this.resources.authorize(delivery, session);
        if (authorized !== true) throw new Error('예약 시작 확인을 받지 못했습니다.');
      } catch {
        this.finish(key, said('uncertain', m('srvgoals.dispatch.startUnknown')));
        return;
      }
      delivery = this.store.get('deliveries', key);
      run = this.run(delivery.runId);
      const binding = this.session(session.id);
      if (
        signal?.aborted
          || this.draining
          || !live.has(run.status)
          || run.version !== delivery.version
          || binding.instance !== delivery.instance
          || binding.nativeId !== session.nativeId
          || delivery.status !== 'claimed'
      ) {
        this.finish(key, said('not_sent', m('srvgoals.dispatch.changedAfterRemote')));
        return;
      }
      session = binding;
    }
    const goalRemaining=confirmation ? undefined : this.goalBudget(run.id,delivery.version);
    const timeoutMs = confirmation ? timetableSettings(this.store).confirmMs : Math.max(100,goalRemaining());
    if (delivery.resourceGate?.scope === 'managed-job') {
      const hardware = await this.resources.execute(delivery, session);
      if (hardware.status !== 'completed') {
        this.finish(key, hardware);
        return;
      }
      if (signal?.aborted || this.draining || !live.has(this.run(run.id).status)) {
        this.finish(key, said('not_sent', m('srvgoals.dispatch.canceledAfterJob')));
        return;
      }
    }
    if (reservesHardware(reserving, run, delivery.kind))
      this.resources.assertActive(delivery, session, { requireJobCompletion: true });
    delivery.requestedModel = requestedModel(session);
    delivery.modelDispatchIntentAt = this.now();
    this.store.put('deliveries', delivery);
    // 목표별로 켠 목표의 쓰기 작업 요청(작업·후속 작업·리마인드)만 실행 허가 요청을 결정함으로 올린다(리뷰·계획·결정 안내는 읽기 전용이라 해당 없음).
    const quietOwner = run.projectId ? this.store.get('projects', run.projectId) : null;
    // 방해금지 running이면 쓰기 작업 전달에 승인 창구(Claude 승인 도구·Codex on-request)를 항상 연결한다: 도구 요청을 실행 전에 정책(반드시 멈출 일 → 폴더 안 → 목록 → 거절) 순서로 판정한다(Q2-6).
    const asking = asksApprovals(this, run, delivery, quietOwner);
    let sent = delivery.sentBody ? { ...delivery, body: delivery.sentBody } : delivery;
    // 계획 요청과 리뷰 전달, 리뷰 역할 세션의 모든 전달은 공급자를 부르기 직전에 읽기 전용으로 강제한다(옛 데이터의 쓰기 리뷰도). 저장된 세션은 바꾸지 않는다.
    const quietForce = deliveryPlan(quietOwner, session, null).forceReadOnly;      // 방해금지 + writeInFolder=false: Claude 외 공급자는 읽기 전용(P7)
    const readOnly = deliveryReadOnly({ quietForce, delivery, session, run });
    // 사용자가 승인한 접근 허용(그 목표의 프로젝트 기준). 읽기 전용 전달·허용 파일이 없거나 깨졌을 때는 없다. 기록에는 grant id만 남긴다.
    const writing = !(readOnly || session.mode === 'read-only');
    const granted = await this.accessFor(run, { readOnly: !writing });
    const safe = safeCommandAllowlist(session) ? await this.safeFor(this.run(run.id), { readOnly: !writing }) : null;      // 안전 명령 자동 허용(WO-12d)
    const plain = safe ? { ssh: [], network: false, ids: [], ...granted, safe } : granted;
    const quietPlan = deliveryPlan(quietOwner, session, plain);      // 방해금지: Claude 허용 목록은 정책 목록으로만, ssh 별칭 규칙은 승인 도구로(P8)
    const access = quietPlan.access;
    if (access?.ids?.length) {
      delivery.accessGrantIds = access.ids;
      this.store.put('deliveries', delivery);
    }
    // Claude CLI 쓰기 세션의 승인 요청: 전달마다 토큰을 만들어 승인 MCP 서버에 건네고 전달이 끝나면 폐기한다(대기 중이던 요청은 거절).
    const claudeAsks = asking && !readOnly && session.mode !== 'read-only' && claudeApprovalFlow(session)
      && Boolean(this.approvalEndpoint);
    const issued = claudeAsks ? await this.issueApproval(delivery, session) : null;
    const approval = issued ? { file: issued.file, serverPath: MCP_SERVER_PATH, serverName: 'roundtable', tool: PERMISSION_TOOL, defaultMode: quietPlan.defaultMode } : null;
    let outcome, measurementParts, boundaryFailure,boundaryPassed=false;
    try {
      if(['work','nudge','review','decision','resource_plan'].includes(delivery.kind)) {
        try { ({sent,measurementParts}=composeHandoffDelivery(this,run,session,delivery)); }
        catch(error) {
          const code=error.handoffCode||'HANDOFF_DOCUMENT_MISSING';
          const current=this.run(run.id);current.handoffIssue={code,...(error.sourceBasisDigest?{sourceBasisDigest:error.sourceBasisDigest}:{})};
          this.store.put('runs',current);this.finish(key,{status:'not_sent',reason:error.message,reasonMsg:error.msg});return;
        }
        const current=this.run(run.id);if(current.handoffIssue){delete current.handoffIssue;this.store.put('runs',current);}
        this.store.put('deliveries',delivery);
      }
      const beforeDispatch=()=>{
        try {
          check(!signal?.aborted&&!this.draining,m('srvgoals.dispatch.abortedBeforeSend'),409);
          check(!goalRemaining || goalRemaining()>0,m('srvgoals.dispatch.timeBeforeSend'),409);
          const current=this.run(run.id),binding=this.session(session.id),record=this.store.get('deliveries',delivery.id);
          check((confirmation||current.version===delivery.version&&active.has(current.status))&&binding.instance===delivery.instance
            &&this.runSessionIds(current).includes(binding.id)&&record?.status==='claimed'&&record.runId===current.id,
          m('srvgoals.dispatch.changedBeforeSend'),409);
          if(current.noProgressReview && [current.noProgressReview.reviewId,current.noProgressReview.decisionId,current.noProgressReview.followupId,current.noProgressReview.finalReviewId].includes(delivery.id))
            check(this.noProgressBinding(current,{allowNewWork:current.noProgressReview.finalReviewId===delivery.id}), m('srvgoals.dispatch.recoveryChanged'),409);
          check(!oldUserNoticeBlocked(this,delivery,current.projectId,sent.body),m('srvgoals.dispatch.noticeOld'),409);
          if(delivery.handoffManifest) validateHandoff(this,current,binding,sent,delivery.handoffManifest);
          boundaryPassed=true;
        } catch(error) {boundaryFailure=error;throw error;}
      };
      if (delivery.kind !== 'user_chat') {
        const summary = SUPERVISOR_SUMMARIES[delivery.kind] || m('srvgoals.stream.other');
        const text = (sent && sent.body) || delivery.body || '';
        this.recordStream(key, { type: 'supervisor', subtype: delivery.kind, summary, text });
      }
      { const stale = this.store.get('runs', run.id);if (stale?.readDeny) { delete stale.readDeny;this.store.put('runs', stale); } }      // 이전 전달의 확인은 이번 전달에 쓰지 않는다(Claude 전달이 아니면 이벤트가 없어 비어 있다)
      try {outcome = await this.deliverAgent(sessionForSend(session, readOnly),
      asking ? { ...sent, askApprovals: true } : sent, { signal, timeoutMs, goalRemaining, access, approval, denyRules: quietPlan && quietOwner && quietRunning(quietOwner) && isAntigravity(session) ? ANTIGRAVITY_QUIET_DENY_RULES : [], measurementParts,beforeDispatch, approvals: asking ? (run.projectId ? quietApprovalQueue(this,run.id) : this.approvals) : null, onEvent: event => {
        if (event.kind === 'stream') { this.recordStream(key, event.entry);this.quietStreamCheck(run.id, key, event.entry, session, Boolean(approval) || asking); }      // 현황창의 실시간 대화(표시 전용) + 방해금지 사후 감지(Q2-6 D)
        if (event.kind === 'read_deny') {      // 이번 전달의 읽기 제외 거부 규칙 확인 결과(전달마다 새로 쓴다)
          const current = this.store.get('runs', run.id);
          if (current) { current.readDeny = { verified: event.verified === true, rules: event.rules || [], sessionId: session.id, at: this.now() };this.store.put('runs', current); }
        }
        if (event.kind === 'permission') {
          this.store.transaction(() => {
            const current = this.run(run.id), binding = this.session(session.id);
            if (current.version !== delivery.version || binding.instance !== delivery.instance || !live.has(current.status)) return;
            binding.state = event.pending ? 'approval_required' : 'working';
            current.waitingOn = event.pending
              ? setMsg({ deliveryId: key, sessionId: session.id, at: this.now() }, 'reason', m('srvgoals.dispatch.permissionWait', session.name))
              : null;
            if (current.waitingOn) { current.reason = current.waitingOn.reason;current.reasonMsg = current.waitingOn.reasonMsg; }
            else setMsg(current, 'reason', m('srvgoals.dispatch.permissionCleared'));
            this.store.put('sessions', binding);
            this.store.put('runs', current);
            this.store.event('run.permission', { runId: run.id, sessionId: session.id, pending: event.pending }, this.now());
          });
        }
        if (event.kind === 'identity') {
          const current = this.session(session.id);
          check(current.instance === delivery.instance && (!current.nativeId || current.nativeId === event.nativeId), m('srvgoals.dispatch.bindingChanged'));
          const changed = current.nativeId !== event.nativeId;
          current.nativeId = event.nativeId;current.lastSeen = this.now();this.store.put('sessions', current);
          if (changed) this.store.event('session.identified', { sessionId: current.id, runId: run.id }, this.now());
        }
      } });} catch(error) {
        if(!boundaryFailure || boundaryPassed)throw error;
        outcome={status:'not_sent',reason:boundaryFailure.message,reasonMsg:boundaryFailure.msg};
      }
      outcome = await resendAfterDenial(this, { key, delivery, outcome, sent, session, readOnly, signal, boundaryFailure, options: { signal, timeoutMs, goalRemaining, access, approval, measurementParts, beforeDispatch } });      // 결함 21: 도구 거절 재시도(파이프라인의 재시도 정책)
    } finally {
      if (issued) await this.revokeApproval(issued, delivery.id);
    }
    if(boundaryFailure&&!signal?.aborted) {
      const current=this.store.get('runs',run.id);
      if(current&&active.has(current.status)) {current.handoffIssue={code:'HANDOFF_SOURCE_CHANGED'};this.store.put('runs',current);}
    }
    this.finish(key, outcome);
    if (this.store.get('deliveries',key)?.status === 'succeeded') await this.evaluate(key, signal);
  },
  // 하드웨어 예약이 아직 허가되지 않아 보내지 못한 요청: 요청은 취소하고 목표는 ready로 돌려 다음 tick이 같은 계획으로 다시 기다리게 한다(blocked로 만들지 않는다).
  requeueForResources(key) {
    this.store.transaction(() => {
      const delivery = this.store.get('deliveries', key), run = this.run(delivery.runId);
      if (delivery.status !== 'queued') return;
      delivery.status = 'cancelled';
      this.store.put('deliveries', delivery);
      if (active.has(run.status) && run.version === delivery.version) {
        transition(run, 'ready');
        setMsg(run, 'reason', m('srvgoals.dispatch.waitingGrant'));
        this.store.put('runs', run);
      }
      this.store.event('delivery.requeued', { deliveryId: key, runId: run.id, reason: 'resource-waiting' }, this.now());
    });
  },
  finish(key, outcome) {
    this.store.transaction(() => {
      const d = this.store.get('deliveries', key), run = this.run(d.runId), session = this.session(d.sessionId);
      if (run.recoveryDeliveryId === key) run.recoveryDeliveryId = null;
      if (outcome.status === 'succeeded' && isAppInterface(session) && !outcome.result?.trim())
        outcome = { ...outcome, ...said('uncertain', m('srvgoals.dispatch.noReplyBody')) };
      if(d.handoffManifest) d.handoffManifest.status=outcome.status==='succeeded'?'sentconfirmed':outcome.status==='not_sent'?'not_sent':'uncertain';
      d.status = outcome.status;
      d.result = outcome.result?.slice(0, 48000) || null;
      delete d.resultIntegrity;
      const integrityCandidate={...d,remoteTurnId:outcome.remoteTurnId,resultIntegrity:outcome.resultIntegrity};
      if (isCodexAppServer(session)
        &&outcome.authSource==='chatgpt-app-server'&&outcome.result===d.result&&validResultIntegrity(integrityCandidate)) {
        const p=outcome.resultIntegrity;
        d.resultIntegrity={schemaVersion:p.schemaVersion,provider:p.provider,transport:p.transport,deliveryId:p.deliveryId,
          turnId:p.turnId,terminal:p.terminal,bodyHash:p.bodyHash,utf8Bytes:p.utf8Bytes,charLength:p.charLength};
      }
      d.resultSource = typeof outcome.result==='string' ? {deliveryId:d.id,sessionId:d.sessionId,runId:d.runId,runVersion:d.version,bodyHash:hash(outcome.result),truncated:outcome.result.length>48000} : null;
      d.resultPacket = resultPacket(outcome.result,{deliveryId:d.id,sessionId:d.sessionId,runId:d.runId,version:d.version});
      d.summary = parseReplySummary(d.result);      // 회신 맨 위 요약 3줄(없으면 null, 화면은 앞부분을 발췌한다)
      this.finishStream(key, d);      // 대화 기록에 최종 회신 항목
      d.reason = outcome.reason || null;
      if (outcome.reason && outcome.reasonMsg) d.reasonMsg = outcome.reasonMsg;else delete d.reasonMsg;
      d.userNotification = outcome.userNotification || null;
      d.usage = outcome.usage ?? d.usage ?? null;
      d.actualModel = outcome.actualModel ?? null;
      if (outcome.commandLog?.length) d.commandLog = outcome.commandLog;      // 실행한 명령의 앞 80자 요약(자동 허용된 것 포함, 결정함에는 올리지 않는다)
      d.authSource = outcome.authSource || null;
      d.finishedAt = this.now();
      d.diagnostic = outcome.diagnostic || null;
      if (outcome.remoteTurnId) d.remoteTurnId = outcome.remoteTurnId;
      this.store.put('deliveries', d);
      if (session.instance === d.instance) {
        // 방해금지가 켜져 있으면 승인 요청은 사람이 아니라 정책이 거절한 것이므로 기다릴 사람이 없다: 세션을 곧바로 다시 쓸 수 있게 둔다(approval_required로 남으면 밤새 멈춘다).
        delete session.restartRecovered;
        session.state = outcome.status === 'uncertain' ? 'unknown' : outcome.status === 'refused' ? refusedSessionState(this, run) : 'idle';
        if (appFaultCode(outcome)) {
          const code = appFaultCode(outcome);
          session.state = 'disconnected';
          session.connectionIssue = { code, message: outcome.reason, at: session.connectionIssue?.code === code ? session.connectionIssue.at : this.now() };
        }
        else if (outcome.status === 'succeeded') delete session.connectionIssue;
        if (outcome.nativeId) session.nativeId = outcome.nativeId;
        this.store.put('sessions', session);
      }
      // 인계 메모를 받은 새 세션이 한 번 성공하면 다음 요청부터는 붙이지 않는다(WO-10e).
      if (outcome.status === 'succeeded' && run.handoff?.pendingFor?.includes(d.sessionId)) {
        run.handoff.pendingFor = run.handoff.pendingFor.filter(x => x !== d.sessionId);
        this.store.put('runs', run);
      }
      if (d.kind === 'timetable_confirm') this.resources?.honorConfirmReply?.(d, session);     // a confirmation never changes the goal's state
      if (d.kind !== 'timetable_confirm' && run.version === d.version && live.has(run.status)) {
        if (run.waitingOn?.deliveryId === d.id) run.waitingOn = null;
        if (run.status === 'pausing')
          setMsg(run, 'reason', outcome.status === 'succeeded'
            ? m('srvgoals.dispatch.pauseSaving')
            : m('srvgoals.dispatch.pauseEnded', outcome.status, reasonPart(outcome)));
        else if (outcome.status !== 'succeeded') {
          const confirmedReviewFailure = d.kind==='review' && run.noProgressReview?.stage==='review'
            && run.noProgressReview.reviewId===d.id && ['not_sent','refused','failed','declined'].includes(d.status)
            && this.noProgressBinding(run);
          if(confirmedReviewFailure) {
            d.evaluated=true;this.store.put('deliveries',d);
            const owner = run.projectId && this.store.get('projects', run.projectId);
            run.reviewFeedback=projectText(owner, `독립 리뷰를 완료하지 못했습니다 (${d.status}): ${String(d.reason || '원인 확인 필요').slice(0,2000)}`, `The independent review did not finish (${d.status}): ${String(storedText(owner, d, 'reason') || 'cause needs checking').slice(0,2000)}`);
            this.noProgressAfterReview(run,d);
          } else if (d.kind === 'review' && outcome.status === 'refused' && isReviewToolDenied(outcome.reason) && quietRunning(this.store.get('projects', run.projectId))
            && run.criteria.some(c => c.type === 'reviewer' && c.status !== 'passed') && run.criteria.filter(c => !['reviewer', 'manual'].includes(c.type)).every(c => c.status === 'passed')) {
            // 방해금지: work 결론은 있고 리뷰만 두 번 도구 거절로 못 받았다. 목표를 건너뛰지 않고 「리뷰 없음(도구 거절)」으로 기록해 임시 완료(사용자 확인 대기)로 넘긴다(리뷰 조건은 사용자 확인 조건이 된다).
            for (const c of run.criteria) if (c.type === 'reviewer' && c.status !== 'passed') { c.type = 'manual';c.origin = { kind: 'review_unavailable' };c.status = 'pending';c.label = `${c.label} ${projectText(this.store.get('projects', run.projectId), '(리뷰 없음: 도구 거절)', '(no review: tool denied)')}`; }
            d.evaluated = true;this.store.put('deliveries', d);
            run.reviewFeedback = `${projectText(this.store.get('projects', run.projectId), '리뷰 없음(도구 거절)', 'No review (tool denied)')}: ${String(storedText(this.store.get('projects', run.projectId), outcome, 'reason') || '').slice(0, 300)}`;run.reviewPending = false;run.reviewedIteration = run.iteration;
            transition(run, 'awaiting_user');
            setMsg(run, 'reason', m('srvgoals.dispatch.noReview'));
            this.store.event('run.decision_required', { runId: run.id }, this.now());
          } else {
            transition(run, d.kind === 'decision' ? 'awaiting_user' : 'blocked');
            if (d.kind === 'decision') setMsg(run, 'reason', m('srvgoals.dispatch.noDecisionGuide', outcome.reason ? reasonPart(outcome) : String(outcome.reason)));
            else { run.reason = outcome.reason;if (outcome.reasonMsg) run.reasonMsg = outcome.reasonMsg; }
            const command = ['work', 'nudge'].includes(d.kind) && outcome.status === 'refused' && !quietEnabled(run.projectId && this.store.get('projects', run.projectId)) ? deniedCommand(outcome.denials) : null;
            if (command && this.store.get('deliveries', key)?.approvalDeclined) setMsg(run, 'reason', m('srvgoals.dispatch.commandDeclined', command));      // 사용자가 거절(또는 시간 초과): 다시 시도 안내를 붙이지 않는다
            else if (command) { run.deniedCommand = command;setMsg(run, 'reason', m('srvgoals.dispatch.commandDenied', command)); }
            if (d.kind === 'decision') this.store.event('run.decision_required', { runId: run.id }, this.now());
          }
        }
        else {
          if (['work', 'nudge'].includes(d.kind)) { delete run.deniedCommand;delete run.retryCommand; }
          transition(run, 'evaluating');
          setMsg(run, 'reason', m('srvgoals.dispatch.verifying'));
        }
        this.store.put('runs', run);
      }
      if (reserving(run)) {
        this.resources?.settleNotSent(d, session);
        this.resources?.honorReply?.(d, session);
        if (executionEnded(run.status)) this.resources?.cancel(run);
      }
      this.store.event('delivery.finished', { deliveryId: key, runId: run.id, status: d.status }, this.now());
    });
    this.drainProjectChatQueue();
  },
};
