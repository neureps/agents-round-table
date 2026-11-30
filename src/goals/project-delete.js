// 프로젝트·목표 지우기와 프로젝트 전체 중지. 아직 시작하지 않았으면 바로 지우고, 실행 중이면 먼저 중지해야 한다.
// 지우는 것은 우리 기록(목표·전달·접수·허용된 접근 파일·그 프로젝트가 만든 세션)뿐이다. 이벤트와 저널, 에이전트 앱의 대화 기록(~/.claude·~/.codex)은 건드리지 않는다.
// 이 객체의 메서드는 Engine.prototype에 붙는다(this는 Engine).
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { check } from '../core/util.js';
import { reservationUsage } from '../hardware/reservation-query.js';
import { reserving, executionEnded } from './states.js';
import { hasIntakeRound, hasCandidateRequest, hasStartSlot, hasStartingGoal, hasModelCall } from './project-activity.js';
import { projectDeletePlan } from '../core/meta-keys.js';
import { isManagedTransport } from '../agents/providers/index.js';
import { m, setMsg } from '../../public/i18n/index.js';

const WORKING = new Set(['claimed', 'running']);
const ROLE_BUSY = new Set(['finishing', 'saving', 'rebinding', 'resuming']);
const IN_MOTION = new Set(['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'pausing']);
const SAFE_ID = /^[A-Za-z0-9-]{1,80}$/;
const RUNNING_MSG = m('srverrors.delete.running'), RESERVATION_UNKNOWN_MSG = m('srverrors.delete.reservationUnknown'), RESERVATION_MSG = m('srverrors.delete.reservationHeld');
export const RUNNING_MESSAGE = String(RUNNING_MSG);
export const RESERVATION_UNKNOWN_MESSAGE = String(RESERVATION_UNKNOWN_MSG);
export const RESERVATION_MESSAGE = String(RESERVATION_MSG);
const messageOf = text => [RUNNING_MSG, RESERVATION_UNKNOWN_MSG, RESERVATION_MSG].find(msg => String(msg) === text) ?? text;

const reservationReason = result => result.state === 'unknown' ? RESERVATION_UNKNOWN_MESSAGE
  : result.state === 'held' ? RESERVATION_MESSAGE : null;

export const projectDelete = {
  // 이 세션이 어느 프로젝트가 만든 것인지 적어 둔다(이미 적혀 있으면 그대로). 프로젝트를 지울 때 이 값이 같은 세션만 함께 지운다.
  markCreatedFor(sessionId, projectId) {
    const session = this.store.get('sessions', sessionId);
    if (!session || !projectId || session.createdFor) return;
    session.createdFor = projectId;
    this.store.put('sessions', session);
  },
  // 지난 버전이 만든 접수 총괄 세션에 출처(createdFor)를 한 번 붙인다(서버 시작 때 1회, 표식 meta로 다시 하지 않는다). 식별은 두 가지가 모두 맞을 때만이다:
  // ① 프로젝트의 intake.lead.sessionId가 그 세션이고 ② 세션 이름이 접수가 만드는 이름(`<프로젝트 이름> 총괄`)이며 총괄 역할·같은 공급자다.
  // 다른 프로젝트도 그 세션을 접수 총괄로 가리키거나 다른 프로젝트의 목표가 쓰면(재사용) 제외한다. 수동으로 만든 세션·이미 출처가 있는 세션은 건드리지 않는다.
  backfillSessionOrigins() {
    const marker = 'migration:created-for-1';
    if (this.store.get('meta', marker)) return { skipped: true, count: 0 };
    const projects = this.store.all('projects'), runs = this.store.all('runs');
    const leadOf = new Map();      // 세션 id → 접수 총괄로 가리키는 프로젝트 id들
    for (const p of projects) if (p.intake?.lead?.sessionId) leadOf.set(p.intake.lead.sessionId, [...(leadOf.get(p.intake.lead.sessionId) ?? []), p.id]);
    let count = 0;
    this.store.transaction(() => {
      for (const p of projects) {
        const lead = p.intake?.lead, s = lead?.sessionId && this.store.get('sessions', lead.sessionId);
        if (!s || s.createdFor || s.role !== 'coordinator' || !isManagedTransport(s) || s.provider !== lead.provider || s.name !== `${p.name} 총괄`) continue;
        if ((leadOf.get(s.id) ?? []).length !== 1) continue;
        if (runs.some(r => r.projectId !== p.id && this.runSessionIds(r).includes(s.id))) continue;
        s.createdFor = p.id;
        this.store.put('sessions', s);
        this.store.event('session.backfilled', { sessionId: s.id }, this.now());
        count += 1;
      }
      this.store.put('meta', { id: marker, done: true, at: this.now(), count });
    });
    return { skipped: false, count };
  },
  // 프로젝트 제목 고치기(공개 주소에서도 된다). 한 줄 120자, 지난 제목은 titleRevisions에 남기고 titleEdited가 켜지면 총괄의 제목 초안이 덮지 않는다.
  // 에이전트 답의 언어(docs/I18N.md 5절). 다음에 보내는 요청부터 적용되고 지난 기록은 그대로다.
  setProjectLanguage(projectId, input = {}) {
    check(['ko', 'en'].includes(input.language), m('srvother.project.language'));
    return this.store.transaction(() => {
      const project = this.store.get('projects', projectId);
      check(project, m('srvother.project.missing'), 404);
      if (input.language === 'en') project.language = 'en'; else delete project.language;
      this.store.put('projects', project);
      this.store.event('project.language', { projectId, language: input.language }, this.now());
      return project;
    });
  },
  renameProject(projectId, input = {}, { by = 'local' } = {}) {
    const project = this.store.get('projects', projectId);
    check(project, m('srverrors.project.notFound'), 404);
    const title = String(input.title ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    check(title.length >= 1 && title.length <= 120, m('srverrors.delete.titleLength'));
    if (title === project.name) return project;
    (project.titleRevisions ||= []).push({ title: project.name, at: this.now(), by });
    project.titleRevisions = project.titleRevisions.slice(-10);
    project.name = title;
    project.titleEdited = true;
    this.store.transaction(() => {
      this.store.put('projects', project);
      this.store.event('project.renamed', { projectId, by }, this.now());
    });
    return project;
  },
  // 이 목표가 지금 모델 작업을 하고 있는가(전달이 실행 중이거나 평가·일시정지 마무리 중).
  runBusy(run) {
    return ['evaluating', 'pausing'].includes(run.status)
      || this.store.where('deliveries', 'runId', run.id).some(d => WORKING.has(d.status));
  },
  // 이 목표의 하드웨어 예약이 사용 중(running)이거나 확인 대기(uncertain)인가. 중지는 시작 전 예약만 풀고, 약속 기반 예약은 반납 확인이 풀어 준다.
  // 지우면 시간표에 주인 없는 예약이 남으므로 그동안은 지우지 않는다.
  // Model work, held hardware and unknown hardware each have an explicit reason.
  runHold(run) {
    if (this.runBusy(run)) return RUNNING_MESSAGE;
    return reservationReason(reservationUsage(this.resources, { taskIds: [run.id] }));
  },
  // 프로젝트 지우기 미리보기: 지울 수 있는지, 이유, 함께 지워질 세션 수.
  deletionCheck(projectId) {
    const project = this.store.get('projects', projectId);
    check(project, m('srverrors.project.notFound'), 404);
    // 삭제 가능 여부는 화면이 자주 묻는다: 공유 행(peek)과 색인으로 읽고 아무것도 복사하지 않는다(운영 계측: 호출당 300ms).
    const runs = this.store.peekWhere('runs', 'projectId', projectId), sessions = this.projectSessions(projectId, runs);
    let why = null;
    if (project.intake?.status === 'asking' && hasIntakeRound(this, projectId)) why = m('srverrors.delete.questions');
    else if (hasCandidateRequest(this, projectId)) why = m('srverrors.delete.candidates');
    else if (hasStartSlot(this, projectId) || hasStartingGoal(this, projectId)) why = m('srverrors.delete.starting');
    else if (hasModelCall(this, projectId)) why = m('srverrors.delete.preparing');
    else if (this.store.peekWhere('deliveries', 'status', 'uncertain').some(d => d.projectId === projectId || runs.some(r => r.id === d.runId))) why = m('srverrors.delete.uncertain');
    else if (ROLE_BUSY.has(project.roleChange?.status)) why = m('srverrors.delete.roleChange');
    else if (runs.some(r => this.runBusy(r))) why = RUNNING_MSG;
    else why = messageOf(reservationReason(reservationUsage(this.resources, { taskIds: runs.map(r => r.id) })));
    // 자동 진행만 켜진 채 쉬는 프로젝트는 「중지하고 삭제」 한 번으로 지운다. 움직이는 목표가 있으면 먼저 중지해야 한다.
    const auto = project.autopilot?.mode === 'auto' && !project.autopilot.stopped;
    const moving = runs.some(r => r.startedAt != null && IN_MOTION.has(r.status));
    if (!why && auto && moving) why = m('srverrors.delete.autoRunning');
    const stopFirst = !why && auto;
    const reason = why && String(why);
    const canStop = (project.autopilot?.mode === 'auto' && !project.autopilot.stopped) || runs.some(r => !executionEnded(r.status))
      || this.startSlots?.projects?.has(projectId) || [...(this.running?.values() || [])].some(job => job.projectId === projectId);
    return { projectId, canDelete: reason === null, stopFirst, canStop: Boolean(canStop), reason, ...(why ? { reasonMsg: why } : {}), running: reason === RUNNING_MESSAGE, runs: runs.length, sessions: sessions.length };
  },
  // 그 프로젝트가 만든 세션 중 다른 프로젝트의 목표·접수가 쓰지 않고 다른 곳의 실행 중 전달이 없는 것.
  projectSessions(projectId, runs = this.store.peekWhere('runs', 'projectId', projectId)) {
    const mine = new Set(runs.map(r => r.id));
    const others = this.store.peekAll('runs').filter(r => r.projectId !== projectId);
    const used = new Set(others.flatMap(r => this.runSessionIds(r)).filter(Boolean));
    for (const p of this.store.peekAll('projects')) if (p.id !== projectId) {
      for (const key of [p.intake?.lead?.sessionId, p.roles?.leadSessionId, p.roles?.agentSessionId, p.roles?.workerSessionId, p.roles?.reviewerSessionId]) if (key) used.add(key);
    }
    return this.store.peekAll('sessions').filter(s => s.createdFor === projectId && !used.has(s.id)
      && !this.store.peekWhere('deliveries', 'sessionId', s.id).some(d => WORKING.has(d.status) && !mine.has(d.runId)));
  },
  // 프로젝트의 진행 중인 목표를 모두 중지한다(전달 abort·예약 해제는 목표 중지가 한다. 세션은 남는다).
  stopProject(projectId) {
    const project=this.store.get('projects',projectId);check(project,m('srverrors.project.notFound'),404);
    project.stopGeneration=(project.stopGeneration || 0)+1;this.store.put('projects',project);
    for(const d of this.store.where('deliveries','projectId',projectId).filter(d=>d.kind==='user_chat' && d.status==='queued')) {
      d.status='held';setMsg(d,'reason',m('srverrors.delete.chatHeld'));this.store.put('deliveries',d);
    }
    if (this.autopilotOf(project)) this.stopAutopilot(projectId, { replace: true });
    for(const job of this.running.values())if(job.projectId===projectId && ['autopilot_next','user_chat'].includes(job.kind))job.controller.abort();
    const stopped = [];
    for (const run of this.store.all('runs').filter(r => r.projectId === projectId && !executionEnded(r.status))) {
      this.change(run.id, 'stop');
      stopped.push(run.id);
    }
    return { projectId, stopped: stopped.length };
  },
  // 목표 하나를 지운다. 실행 중이면 거절한다. 대기 중인 전달과 아직 시작하지 않은 예약은 함께 정리하고 세션은 남긴다.
  async deleteRun(runId, { by = 'local' } = {}) {
    check(!this.draining, m('srverrors.app.draining'), 409);
    const run = this.store.get('runs', runId);
    check(run, m('srverrors.goal.notFound'), 404);
    const hold = this.runHold(run);
    check(!hold, messageOf(hold), 409);
    check(!this.roleChangeBusy(run.projectId), m('srverrors.delete.roleChange'), 409);
    const deliveries = this.store.where('deliveries', 'runId', runId);
    check(!deliveries.some(d => d.status === 'uncertain'), m('srverrors.delete.uncertain'), 409);
    this.dropRunState(run);
    this.store.transaction(() => {
      for (const d of deliveries) this.store.purge('deliveries', d.id);
      for (const report of this.store.all('meta')) if (report.kind === 'manual-report' && report.runId === runId)
        this.store.purgeManualReport(report.id);
      this.store.purge('runs', runId);
      this.store.event('run.deleted', { runId, projectId: run.projectId, by }, this.now());
    });
    await this.removeApprovalFiles(deliveries.map(d => d.id));
    return { deleted: true, runId };
  },
  dropRunState(run) {
    this.approvals?.declineRun?.(run.id, 'deleted');
    if (reserving(run)) this.resources?.cancel(run);
    this.cancelQueued(run.id);
  },
  async deleteProject(projectId, { by = 'local', stopAuto = false } = {}) {
    this.decisionDeleting.add(projectId);
    try {
    this.decisionPending?.delete(projectId);await (this.decisionChains?.get(projectId) || Promise.resolve());
    check(!this.draining, m('srverrors.app.draining'), 409);
    let found = this.deletionCheck(projectId);
    check(found.canDelete, found.reasonMsg ?? found.reason, 409);
    if (found.stopFirst) {
      check(stopAuto === true, m('srverrors.delete.autoRunning'), 409);
      this.stopProject(projectId);
      found = this.deletionCheck(projectId);
      check(found.canDelete && !found.stopFirst, found.reasonMsg ?? found.reason ?? m('srverrors.delete.autoRunning'), 409);
    }
    const runs = this.store.all('runs').filter(r => r.projectId === projectId), sessions = this.projectSessions(projectId, runs);
    check(!runs.some(r => this.store.where('deliveries', 'runId', r.id).some(d => d.status === 'uncertain')), m('srverrors.delete.uncertainGoal'), 409);
    const deliveryIds = [];
    const legacyChatIds = new Set(this.store.where('deliveries','projectId',projectId).filter(d => d.kind === 'user_chat').map(d => d.id));
    for (const run of runs) this.dropRunState(run);
    for (const s of sessions) this.running?.get(s.id)?.controller?.abort();      // 우리 쪽 요청만 끊는다(앱의 대화 기록은 그대로)
    this.store.transaction(() => {
      for (const run of runs) {
        for (const report of this.store.all('meta')) if (report.kind === 'manual-report' && report.runId === run.id)
          this.store.purgeManualReport(report.id);
        for (const d of this.store.where('deliveries', 'runId', run.id)) {
          deliveryIds.push(d.id);
          this.store.purge('deliveries', d.id);
        }
        this.store.purge('runs', run.id);
      }
      for (const s of sessions) {
        const mineRuns = new Set(runs.map(r => r.id));
        for (const d of this.store.where('deliveries', 'sessionId', s.id)) {
          if (d.projectId && d.projectId !== projectId) continue;
          if (d.runId && !mineRuns.has(d.runId)) continue;      // 다른 프로젝트 목표의 지난 전달은 그 프로젝트의 기록이다
          deliveryIds.push(d.id);
          this.store.purge('deliveries', d.id);
        }
        this.store.purge('sessions', s.id);
        this.store.event('session.deleted', { sessionId: s.id }, this.now());
      }
      for (const row of this.store.all('meta').filter(x=>(x.projectId===projectId || (!x.projectId && legacyChatIds.has(x.response?.deliveryId))) && (x.kind==='conversation-message' || String(x.id).startsWith('project-chat:')))) this.store.purgeProjectChatMeta(row.id,projectId,legacyChatIds);
      for (const [purge, kinds] of Object.entries(projectDeletePlan())) {      // core/meta-keys.js 등록부가 정한 종류만(폴더 밖 파일의 원본 경로(서버 전용)와 결정 기록 포함)
        for (const row of this.store.where('meta', 'projectId', projectId).filter(x => kinds.includes(x.kind))) this.store[purge](row.id, projectId);
      }
      for (const d of this.store.all('deliveries').filter(x => x.projectId === projectId && ['intake', 'intake_suggest', 'intake_goals','autopilot_next','user_chat','chat_bundle','chat_check'].includes(x.kind))) {
        deliveryIds.push(d.id);
        this.store.purge('deliveries', d.id);      // 접수 회차·제안·첫 목표 요청 기록은 프로젝트에 속한다(남는 세션에 있어도 함께 지운다)
      }
      this.store.put('meta',{id:`decision-delete:${projectId}`,kind:'decision-tombstone',projectId,at:this.now()});
      this.store.purge('projects', projectId);
      this.memory.forget(projectId);      // Same transaction: no delayed projection may restore deleted source bodies or grants.
      this.store.event('project.deleted', { projectId, runs: runs.length, sessions: sessions.length, by }, this.now());
    });
    if (this.dataDir && SAFE_ID.test(projectId)) await this.cleanupDecisionTombstones(projectId);
    await this.removeApprovalFiles(deliveryIds);
    this.adapters.claudeModels?.rebuild(this.store.all('deliveries'));      // 지운 프로젝트의 전달이 남긴 별칭 표를 다시 계산한다
    return { deleted: true, projectId, runs: runs.length, sessions: sessions.length };
    } finally {this.decisionDeleting.delete(projectId);}
  },
  async removeApprovalFiles(deliveryIds) {
    if (!this.dataDir) return;
    for (const key of deliveryIds) {
      if (SAFE_ID.test(String(key))) await rm(path.join(this.dataDir, 'agent-approvals', `${key}.json`), { force: true }).catch(() => {});
    }
  }
};
