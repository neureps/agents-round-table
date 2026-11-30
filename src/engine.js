import { hardStopPass } from './goals/hard-stop-pass.js';
import { CliAdapters } from './agents/adapters.js';
import path from 'node:path';
import { realpathSync, existsSync } from 'node:fs';
import { normalizeUsage } from './agents/usage.js';
import { requestBytes } from './agents/request-metrics.js';
import { requestedModel } from './agents/model-evidence.js';
import { verify } from './goals/verifiers.js';
import { id, check, Fault } from './core/util.js';

import { active } from './goals/states.js';
import { decisionSession, runSessionIds } from './goals/run-sessions.js';
import { mixin } from './goals/mixin.js';
import { attachJournal } from './journal/journal.js';
import { mailbox } from './agents/mailbox.js';
import { ApprovalQueue } from './agents/approvals.js';
import { sessionDelete } from './agents/session-delete.js';
import { sessions } from './agents/sessions.js';
import { agentDetection } from './agents/detect.js';
import { quickGoals } from './goals/quick.js';
import { decisions } from './goals/decisions.js';
import { goals } from './goals/goals.js';
import { scheduler } from './goals/scheduler.js';
import { dispatch } from './goals/dispatch.js';
import { evaluation } from './goals/evaluate.js';
import { noProgressReview } from './goals/no-progress-review.js';
import { folderWriter } from './goals/folder-writer.js';
import { recovery } from './goals/recovery.js';
import { projectPause } from './goals/project-pause.js';
import { prompts } from './goals/prompts.js';
import { intake } from './goals/intake.js';
import { roleChange } from './goals/role-change.js';
import { accessGrants } from './goals/access-grants.js';
import { autonomyPolicy } from './goals/autonomy-policy.js';
import { quietV2, quietEnabled } from './goals/quiet-v2.js';
import { limitsExempt } from './goals/quiet/run-policy.js';
import { quietRunSendBlock } from './goals/quiet/send-gate.js';
import { quietOffAllow } from './goals/quiet-off-allow.js';
import { quietDecisions } from './goals/quiet-decisions.js';
import { capacity } from './agents/capacity.js';
import { quietLoop } from './goals/quiet-loop.js';
import { quietGuard } from './goals/quiet-guard.js';
import { quietPolicyEnforcement } from './goals/quiet-policy.js';
import { backlog } from './goals/backlog.js';
import { continuation } from './goals/continuation.js';
import { intakePlan } from './goals/intake-plan.js';
import { IntakeAllocation } from './goals/intake-allocation.js';
import { sessionUsageBlockers } from './agents/session-usage.js';
import { intakeLead } from './goals/intake-lead.js';
import { managedFolders } from './goals/managed-folder.js';
import { intakeSetup } from './goals/intake-setup.js';
import { folders } from './goals/folders.js';
import { agentApprovals } from './goals/agent-approvals.js';
import { projectDelete } from './goals/project-delete.js';
import { specGoal } from './goals/spec-goal.js';
import { attachments } from './goals/attachments.js';
import { outsideFiles } from './goals/outside-files.js';
import { autopilot } from './goals/autopilot.js';
import { records } from './goals/records.js';
import { decisionLedger } from './goals/decision-ledger.js';
import { activity } from './goals/activity.js';
import { streamLog } from './goals/stream-log.js';
import { progress } from './goals/progress.js';
import { projectChat } from './goals/project-chat.js';
import { terminalOpen } from './agents/terminal.js';
import { ProjectMemory } from './memory/service.js';
import { MemoryConnections } from './memory/connections.js';
import { createRuntime } from './core/runtime.js';
import { runClock } from './goals/run-clock.js';
import { oneShot } from './goals/one-shot.js';
import { transition, setTransitionObserver, setTransitionClock } from './goals/run-state.js';
import { hasIntakeRound } from './goals/project-activity.js';
import { transitionWatch } from './goals/transition-watch.js';
import { startup } from './goals/startup.js';
import { m, setMsg } from '../public/i18n/index.js';      // Store.recovery(재시작 복구 처리기)를 등록하고 엔진 시작 절차를 준다
import { codexPermissions, permissionsInput } from './agents/providers/codex-permissions.js';
import { acceptsReadDirs, isAppInterface, isExternalApp, isMailbox, needsCodexFolderCheck } from './agents/providers/index.js';
import { verifyCodexWorkFolder } from './goals/work-folder-check.js';
import { pausableOnRestart } from './goals/run-lifecycle.js';
import { titleBackfill } from './goals/title-backfill.js';
import { cardCleanup } from './goals/card-cleanup.js';
import { accessGap } from './goals/access-gap.js';
import { accessCard } from './goals/access-card.js';
import { sessionRetention } from './goals/session-retention.js';
import { withReplyLanguage } from './core/reply-language.js';

// 보내지 않은 전달의 결과: 이유 문장과, 있으면 그 키.
const notSent = error => ({ status: 'not_sent', reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}) });
export class Engine {
  // connectionGate: 첫 작업 전달 직전 자동 연결 테스트. 운영 진입점(src/cli.js의 serve)에서 반드시 켠다. Engine을 새로 만드는 운영 코드가 생기면
  // 거기서도 켜야 한다(소스 검사 테스트가 src 전체를 본다). 기본은 꺼짐이고, 이 동작을 확인하는 테스트만 켠다.
  constructor(store, { adapters = new CliAdapters(), now = () => Date.now(), verifier = verify, resources = null, connectionGate = false, quietTickMinMs = 0 } = {}) {
    this.store = store;
    this.quietTickMinMs = quietTickMinMs;      // 방해금지·자동 진행 tick의 최소 간격(운영은 1초: 결정함 계산을 250ms마다 하지 않는다). 시험은 0(매 tick)
    setTransitionObserver(info => this.recordTransition(info), this);      // 표에 없는 전이 기록(D41)
    this.adapters = adapters;
    this.now = now;
    setTransitionClock(() => this.now(), this);      // 사용자 대기 시간 계산(run-state.js)
    this.verifier = verifier;
    this.resources = resources;
    this.adapters.claudeModels?.rebuild(store.all('deliveries'));      // 별칭 → 실제 모델 ID 표: 시작할 때 동기로 채우고, 전달이 저장될 때마다 갱신한다
    store.on('delivery-put', d => this.adapters.claudeModels?.noteActual(d.requestedModel, d.actualModel, d.finishedAt || 0));
    this.journal = attachJournal(store);      // 목표와 발송·회신의 변경을 프로젝트 이력으로 남긴다
    this.initRecords();      // 프로젝트 폴더의 기록 사본(WO-15)
    Object.assign(this, createRuntime());      // 실행 중 메모리 상태 전부(core/runtime.js)
    this.running = new Map();
    this.recovering = new Set();
    this.replyChecks = new Map();
    this.restartChecks = new Map();
    this.closed = false;
    this.draining = false;
    this.ticking = false;
    this.editingSessions = new Set();
    this.intakeLeadClaims = new Map();
    this.intakeAllocation = new IntakeAllocation({ store, claims: this.intakeLeadClaims, now,
      isDraining: () => this.draining,
      sessionPreparation: { workFolder: (...args) => this.workFolder(...args), prepare: input => this.prepareSession(input),
        validateModel: (choice, context) => this.adapters.codexModels?.validate(choice, context) },
      usage: { blockers: (session, options) => sessionUsageBlockers(this,session,options) },
      detection: { detect: options => this.detectAgents(options) },
      folders: { resolve: (...args) => this.intakeLeadFolder(...args) },
      dispatch: { hasJob: key => hasIntakeRound(this, key), proposeAccess: (...args) => this.proposeAccess(...args),
        defaults: (...args) => this.autopilotSafeDefaults(...args), startRound: key => this.intakeRound(key), fail: (...args) => this.intakeFail(...args) }
    });
    this.switchingConnection = false;
    this.holdingNew = false;
    this.detectCache = null;
    this.connectionGateEnabled = connectionGate;
    this.approvals = new ApprovalQueue({ now, event: (kind, data) => this.store.event(kind, data, this.now()) });      // 실행 허가 요청(목표별로 켠 목표만)
    this.memory = new ProjectMemory({store,now});
    this.memoryConnections = new MemoryConnections(this.memory);
    store.once('closing',()=>this.memory.close());
  }
  // Compute this option from stored project and filesystem state, never from a client or session flag.
  async deliverAgent(session, delivery, options = {}) {
    delivery = withReplyLanguage(this.store, delivery);      // 영어 프로젝트면 답의 언어를 요청 끝에 붙인다(한국어 프로젝트는 그대로)
    const safeOptions = { ...options, skipGitRepoCheck: false, verifyManagedGit: null };
    // 발송 직전 검사(방해금지 v2): generation 일치, 사용자 중지 latch 없음, 대상 목표가 stopped_hard·skipped가 아님. 이 셋뿐이다.
    const quietGuard=()=>{if(delivery.runId && delivery.kind!=='timetable_confirm'){const run=this.store.get('runs',delivery.runId);check(run,m('srvother.engine.deliveryGoal'),409);
      const block=quietRunSendBlock(this,run,delivery.quietGeneration);check(!block,block,409);}};
    try {quietGuard();} catch(error){return notSent(error);}
    const priorGuard=safeOptions.beforeDispatch;safeOptions.beforeDispatch=()=>{priorGuard?.();quietGuard();};
    const externalApp=isExternalApp(session);
    const verifyQuietExternal=()=>{const run=delivery.runId && this.store.get('runs',delivery.runId),projectId=run?.projectId || delivery.projectId;
      check(!(externalApp && projectId && quietEnabled(this.store.get('projects',projectId))),m('srvother.engine.quietExternal'),409);};
    try {verifyQuietExternal();} catch(error){return notSent(error);}
    if(externalApp){const prior=safeOptions.beforeDispatch;safeOptions.beforeDispatch=()=>{verifyQuietExternal();prior?.();};}
    delete safeOptions.measurementParts;
    { const priorEvent = safeOptions.onEvent;safeOptions.onEvent = event => { if (event?.kind === 'capacity') { try { this.recordCapacity(session.provider, event.capacity); } catch { /* 용량 기록 실패가 전달을 막지 않는다 */ } return; }priorEvent?.(event); }; }      // 용량 값은 한 곳에서 받아 기록한다(전달 경로마다 따로 다루지 않는다)
    if (!session.chatFor || !Array.isArray(safeOptions.readDirs) || !acceptsReadDirs(session)) delete safeOptions.readDirs;      // 읽기 폴더를 여는 것은 Claude 대화 전용 세션뿐이다(목표 작업 세션의 인자는 바뀌지 않는다, C4)
    else safeOptions.readDirs = safeOptions.readDirs.filter(dir => typeof dir === 'string' && path.isAbsolute(dir) && existsSync(dir)).slice(0, 8);
    delete safeOptions.codexPermissions;delete safeOptions.tolerateOptionalDenials;
    if (session.provider === 'claude' && delivery.kind === 'work') { const pid = delivery.projectId ?? (delivery.runId ? this.store.get('runs', delivery.runId)?.projectId : null);if (pid && quietEnabled(this.store.get('projects', pid))) safeOptions.tolerateOptionalDenials = true; }
    if (session.provider === 'codex' && session.connection !== 'desktop') {      // Codex로 가는 모든 전달(실행·리뷰·총괄·대화)에 프로젝트 정책의 읽기 제외·추가 쓰기 폴더·네트워크 스위치를 샌드박스 권한 프로필로 건다(방해금지와 무관한 고정 규칙)
      const projectId = delivery.projectId ?? (delivery.runId ? this.store.get('runs', delivery.runId)?.projectId : null), project = projectId ? this.store.get('projects', projectId) : null;
      const perms = project ? codexPermissions(permissionsInput(project, session)) : null;
      if (perms) safeOptions.codexPermissions = perms;
    }
    if (needsCodexFolderCheck(session)) {
      const verify = () => verifyCodexWorkFolder(this, session, delivery);
      try { safeOptions.skipGitRepoCheck = verify(); }
      catch (error) { return { ...notSent(error), code: 'work_folder_invalid' }; }
      const expected = safeOptions.skipGitRepoCheck;
      safeOptions.verifyManagedGit = () => { const current = verify(); check(current === expected, m('srvother.engine.folderChanged'), 409); return current; };
    }
    let telemetry=null;
    const saveTelemetry=()=>{
      try { if(delivery.id && telemetry){const record=this.store.get('deliveries',delivery.id);
        if(record){record.telemetry=telemetry;this.store.put('deliveries',record);}} } catch { /* Accounting is best-effort. */ }
    };
    try {
      const base=delivery.memoryBaseBody, body=delivery.body;
      const parts=options.measurementParts ?? (typeof base==='string' && typeof body==='string' && body.startsWith(base)
        ? {base,memory:body.slice(base.length)} : null);
      const route=isAppInterface(session) ? (session.connection || 'app') : (isMailbox(session)?'mailbox':'cli');
      telemetry={usageEvidence:normalizeUsage(null,{provider:session.provider,route,scope:'unknown'}),
        requestBytes:requestBytes(body,parts),provider:session.provider,route,role:session.role || null,
        requestedModel:requestedModel(session),dispatchStatus:'prepared'};
      saveTelemetry();
    } catch { /* Accounting must never change dispatch behaviour. */ }
    let outcome;
    try { outcome=await this.adapters.deliver(session, delivery, safeOptions); }
    catch(error){if(telemetry){telemetry.dispatchStatus='uncertain';saveTelemetry();}throw error;}
    try {
      if(!outcome || typeof outcome!=='object' || Array.isArray(outcome)){
        if(telemetry){telemetry.dispatchStatus='unknown';saveTelemetry();}return outcome;
      }
      if(telemetry){
        telemetry.usageEvidence=normalizeUsage(outcome?.usage,{provider:session.provider,route:telemetry.route,scope:outcome?.usageScope || 'unknown'});
        telemetry.dispatchStatus=outcome?.status || 'unknown';saveTelemetry();
        return {...outcome,telemetry};
      }
    } catch { /* Accounting must never change dispatch behaviour. */ }
    return outcome;

  }
  session(key) {
    const s = this.store.get('sessions', key);
    if (!s) throw new Fault(m('srvother.engine.noAgent'), 404);
    return s;
  }
  run(key) {
    const r = this.store.get('runs', key);
    if (!r) throw new Fault(m('srvother.engine.noRun'), 404);
    return r;
  }
  decisionSession(run) { return decisionSession(run); }
  runSessionIds(run) { return runSessionIds(run); }
  workSession(run) { return run.requiresReservation && run.workerId ? run.workerId : run.sessionId; }
  goalBudget(id,version) {
    const initial=this.store.get('runs',id), started=this.now();
    const duration=initial?.limits?.durationMs, remaining=initial?.startedAt != null && Number.isFinite(duration) ? Math.max(0,duration-this.elapsed(initial)) : 0;
    return () => {
      const run=this.store.get('runs',id);
      if(!run || run.version!==version)return 0;
      if(limitsExempt(this,run))return 24*3600*1000;      // 방해금지 중에는 목표 시간 한도가 없다(호출할 때마다 다시 본다: 도중에 켜거나 꺼도 맞는다)
      if(!Number.isFinite(duration) || !Number.isFinite(run.limits?.durationMs))return 0;
      return Math.max(0,remaining-(this.now()-started)+Math.max(0,run.limits.durationMs-duration));
    };
  }
  beginShutdown(mode = 'wait') {
    check(['wait', 'abort'].includes(mode), m('srvother.engine.shutdownMode'));
    this.draining = true;
    this.approvals.declineAll('shutdown');      // 종료를 기다리는 작업이 허가 대기에 붙잡히지 않게 한다
    this.store.transaction(() => {
      for (const run of this.store.all('runs')) {
        if (active.has(run.status) && (run.status !== 'awaiting_user' || this.store.where('deliveries', 'runId', run.id).some(d => ['queued', 'claimed',
        'running'].includes(d.status)))) {
          run.restartRecovery ||= { id: id(), status: run.status, at: this.now() };
          this.store.put('runs', run);
        }
        this.cancelQueued(run.id);
        if (run.status === 'pausing') {
          this.openPause(run);      // 프로젝트 일시정지 마무리 중에도 프로그램 정지 시간은 상한에서 뺀다
          this.store.put('runs', run);
        }
        if (pausableOnRestart(run)
          && !this.runSessionIds(run).some(key => this.running.has(key))) {
            this.openPause(run);
            transition(run, 'paused');
            setMsg(run, 'reason', m('srvother.engine.stoppedNewWork'));
            this.store.put('runs', run);
          }
      }
      for (const d of this.store.where('deliveries', 'status', 'running')) if (isMailbox(this.session(d.sessionId))) {
        d.status = 'uncertain';
        setMsg(d, 'reason', m('srvother.engine.mailboxUnknown'));
        this.store.put('deliveries', d);
      }
      this.store.event('program.draining', { mode }, this.now());
    });
    if (mode === 'abort') for (const job of this.running.values()) job.controller.abort();
  }
  async shutdown(mode = 'abort') {
    if (this.closed) return;
    if (!this.draining) this.beginShutdown(mode);
    await Promise.all([...this.running.values()].map(job => job.promise).concat([...this.replyChecks.values()], [...this.restartChecks.values()]));
    this.closed = true;
    setTransitionObserver(null, this);
    this.adapters.close?.();
    this.store.transaction(() => {
      for (const run of this.store.all('runs'))
        if (pausableOnRestart(run)) {
          this.openPause(run);
          transition(run, 'paused');
          setMsg(run, 'reason', m('srvother.engine.resultSaved'));
          this.store.put('runs', run);
        }
      for (const run of this.store.all('runs')) if (run.status === 'pausing') {
        this.openPause(run);
        this.store.put('runs', run);
        this.settlePause(run.id);
      }
      this.store.event('program.stopped', {}, this.now());
    });
    await this.journal.flush();      // 남은 이력 파일을 모두 내보낸 뒤 끝낸다(저장소는 이 다음에 닫는다)
    await this.recordsFlush();      // 남은 기록 사본도 쓴다
    this.memory.close();
  }
}

mixin(Engine, titleBackfill, cardCleanup, accessGap, accessCard, sessionRetention, transitionWatch, startup, runClock, oneShot, outsideFiles, sessionDelete, backlog, prompts, projectPause, recovery, evaluation, noProgressReview, folderWriter, dispatch, scheduler, goals, quickGoals, decisions, sessions, agentDetection, mailbox, intake,
  roleChange, accessGrants, autonomyPolicy, continuation, intakePlan, quietV2, quietDecisions, quietOffAllow, hardStopPass, capacity, quietLoop, quietGuard, quietPolicyEnforcement, intakeSetup, intakeLead, managedFolders, folders, agentApprovals, projectDelete, terminalOpen, specGoal, attachments, autopilot, records, decisionLedger, activity, streamLog, progress, projectChat);
