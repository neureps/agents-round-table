// 프로젝트 일시정지·재개와 체크포인트를 다루는 메서드.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { id, check } from '../core/util.js';
import { diagnosticMessage } from '../core/diagnostics.js';
import { executionEnded, reserving } from './states.js';
import { transition } from './run-state.js';
import { m, setMsg } from '../../public/i18n/index.js';

const said = msg => ({ reason: String(msg), reasonMsg: msg });

export const projectPause = {
  // ---- Project pause / resume -------------------------------------------------
  // Work that was already claimed finishes; nothing new is sent. A goal stays
  // `pausing` until every such job has ended, then `paused` with a checkpoint.
  inflight(run) {
    const items = [];
    for (const d of this.store.where('deliveries', 'status', ['claimed', 'running'])) {
      if (d.runId === run.id) items.push({ kind: 'delivery', deliveryKind: d.kind, deliveryId: d.id, sessionId: d.sessionId });
    }
    for (const [sessionId, job] of this.running)
      if (job.runId === run.id && !items.some(i => i.sessionId === sessionId)) items.push({ kind: 'job', sessionId });
    for (const d of this.store.where('deliveries', 'status', 'uncertain')) {
      const checking = this.replyChecks.has(d.sessionId) || this.recovering.has(d.sessionId);
      if (d.runId === run.id && checking) items.push({ kind: 'reply-check', deliveryId: d.id, sessionId: d.sessionId });
    }
    if (this.restartChecks.has(run.id)) items.push({ kind: 'restart-check' });
    return items;
  },
  // 작업 소유권: this.running의 job은 {controller, promise, runId, sessionId, deliveryId, kind}를 가진다. 에이전트(리뷰 등)는 여러 목표가 함께 쓸 수 있으므로
  // 취소는 세션 이름이 아니라 "이 목표가 소유한 job"만 대상으로 한다(중지·시간 상한 모두 이 두 함수를 거친다).
  abortOwned(runId, sessionId) {
    const job = this.running.get(sessionId);
    if (!job || job.runId !== runId) return false;
    job.controller.abort();
    return true;
  },
  abortRun(run) {
    const aborted = [];
    for (const sessionId of this.runSessionIds(run)) {
      if (this.abortOwned(run.id, sessionId)) aborted.push(sessionId);
    }
    return aborted;
  },
  releaseReservations(run) {
    if (!reserving(run) || !this.resources) return;
    const plan = run.resourcePlan;
    // Only reservations that have not started are released; a running one ends through its own verification.
    this.resources.cancel(run);
    if (plan && !plan.usedBy && plan.reservationIds?.length) {
      (plan.history ||= []).push({ at: this.now(), reason: 'project-pause', reservationIds: [...plan.reservationIds] });
      plan.history = plan.history.slice(-20);
      plan.reservationIds = [];
      plan.generation = (plan.generation || 0) + 1;
    }
  },
  releaseState(run) {
    const ids = (run.resourcePlan?.history || []).filter(h => h.reason === 'project-pause').at(-1)?.reservationIds || [];
    if (!ids.length || !this.resources) return [];
    let rows = [], outbox = [];
    try {
      rows = this.resources.scheduler.snapshot().reservations;
      outbox = this.resources.state?.().outbox || [];
    } catch {}
    return ids.map(key => {
      const row = rows.find(r => r.id === key), queuedCancel = outbox.some(
        o => o.status !== 'done' && o.input?.action === 'cancel' && o.input.reservationId === key
      );
      const release = row?.status === 'cancelled'
        ? 'released'
        : row?.status === 'running'
        ? 'running'
        : queuedCancel
        || key.startsWith('intent:')
        ? 'pending'
        : row
        ? 'pending'
        : 'unknown';
      return { id: key, resourceId: row?.resourceId || null, status: row?.status || 'unknown', release };
    });
  },
  checkpoint(run) {
    const deliveries = this.store.where('deliveries', 'runId', run.id), pausedAt = run.projectPause.at;
    const summary = value => diagnosticMessage(value || '').slice(0, 240);
    const members = [
      [run.sessionId, run.workerId && run.requiresReservation ? 'coordinator' : 'primary'],
      [run.workerId, 'worker'],
      [run.reviewerId, run.coordinatorId ? 'coordinator' : 'reviewer']
    ].filter(([key]) => key);
    const sessions = members.filter(([key], index) => members.findIndex(([other]) => other === key) === index).map(([key, as]) => {
      const session = this.store.get('sessions', key), mine = deliveries.filter(d => d.sessionId === key);
      const last = mine.filter(d => d.finishedAt).sort((a, b) => a.finishedAt - b.finishedAt).at(-1);
      const turn = [...mine].reverse().find(d => d.remoteTurnId || d.recovery?.turnId);
      return {
        sessionId: key,
        name: session?.name || null,
        provider: session?.provider || null,
        role: as,
        nativeId: session?.nativeId || null,
        lastDelivery: last ? { id: last.id, kind: last.kind, status: last.status, at: last.finishedAt, summary: summary(last.result || last.reason) } : null,
        lastTurnId: turn?.remoteTurnId || turn?.recovery?.turnId || null,
        finishedDuringPause: mine.filter(d => d.finishedAt >= pausedAt).map(d => ({ id: d.id, kind: d.kind, status: d.status, at: d.finishedAt }))
      };
    });
    const passed = run.criteria.filter(c => c.status === 'passed').length;
    return { pauseId: run.projectPause.id, at: this.now(), requestedAt: pausedAt, priorStatus: run.projectPause.priorStatus,
    resumeAs: run.projectPause.resumeAs,
      goal: { version: run.version, iteration: run.iteration, messages: run.messages, passed, total: run.criteria.length,
      remaining: run.criteria.filter(c => c.status !== 'passed').map(c => String(c.label).slice(0, 200)),
        reviewPending: run.reviewPending === true, savedResult: deliveries.some(
          d => d.version === run.version && d.status === 'succeeded' && !d.evaluated
        ), uncertain: deliveries.filter(d => d.version === run.version && d.status === 'uncertain').length,
        reservations: this.releaseState(run), pausedMs: run.pausedMs || 0 },
      sessions };
  },
  settlePause(key) {
    return this.store.transaction(() => {
      const run = this.run(key);
      if (run.status !== 'pausing' || !run.projectPause || this.inflight(run).length) return run;
      this.cancelQueued(run.id);
      transition(run, 'paused');
      this.openPause(run);
      setMsg(run, 'reason', m('srverrors.pause.waiting'));
      run.pauseCheckpoint = this.checkpoint(run);
      this.store.put('runs', run);
      this.store.event('project.paused', { runId: run.id, projectId: run.projectId, pauseId: run.projectPause.id }, this.now());
      return run;
    });
  },
  // After a pausing goal's result was verified: remember where it would go next and keep waiting.
  keepPausing(run) {
    if (!run.projectPause || executionEnded(run.status) || run.status === 'blocked') return;
    run.projectPause.resumeAs = ['awaiting_user', 'monitoring'].includes(run.status) ? run.status : 'resume';
    transition(run, 'pausing');
    setMsg(run, 'reason', m('srverrors.pause.checkSaved'));
  },
  // 열린 제외 구간(pausedAt)을 닫아 pausedMs에 더하고 리마인드를 같은 길이만큼 미룬다. 프로젝트 일시정지 표식이 있으면 함께 정리한다.
  closePause(run) {
    this.closeInterval(run);
    this.clearProjectPause(run);
  },
  clearProjectPause(run) {
    if (!run.projectPause) return;
    if (run.pauseCheckpoint) run.pauseHistory = [...(run.pauseHistory || []), { ...run.pauseCheckpoint, resumedAt: this.now() }].slice(-20);
    run.projectPause = null;
  },
  // 사용자의 프로젝트 일시정지는 프로젝트에도 남긴다(userPause): 목표에만 두면 멈춘 목표를 중지할 때 표시가 함께 사라져 다음 목표가 저절로 시작됐다(2026-11-30).
  // 남아 있는 동안 자동 진행·방해금지·대기 중인 대화 지시는 목표를 시작하지 않는다. 푸는 것은 사용자의 재개뿐이다. hold:false는 역할 바꾸기처럼 앱이 잠시 멈출 때다.
  liftUserPause(projectId, exceptRunId = null) {
    const project = this.store.get('projects', projectId);
    if (!project?.userPause || exceptRunId && this.store.where('runs', 'projectId', projectId).some(r => r.id !== exceptRunId && r.projectPause && !executionEnded(r.status))) return;
    delete project.userPause;this.store.put('projects', project);
    this.store.event('project.pause_lifted', { projectId }, this.now());
  },
  keepUserPause(run) {
    const project = run.projectId && this.store.get('projects', run.projectId);
    if (!project || project.userPause || this.roleChangeBusy(project.id)) return;
    project.userPause = { at: run.projectPause.at, id: run.projectPause.id };this.store.put('projects', project);
  },
  pauseProject(projectKey, { hold = true } = {}) {
    check(!this.draining, m('srverrors.app.draining'), 409);
    const project = this.store.get('projects', projectKey);
    check(project, m('srverrors.project.notFound'), 404);
    return this.store.transaction(() => {
      const now = this.now(), runs = this.store.all('runs').filter(r => r.projectId === project.id);
      const pauseId = runs.find(r => r.projectPause && ['pausing', 'paused'].includes(r.status))?.projectPause.id || id();
      const results = [];
      for (const run of runs) {
        const entry = { runId: run.id, goal: run.goal };
        if (executionEnded(run.status)) {
          results.push({ ...entry, outcome: 'skipped', ...said(m('srverrors.pause.skipEnded')) });
          continue;
        }
        if (run.projectPause && ['pausing', 'paused'].includes(run.status)) {
          results.push({ ...entry, outcome: 'skipped', ...said(m('srverrors.pause.skipAlready')) });
          continue;
        }
        if (run.status === 'blocked') {
          results.push({ ...entry, outcome: 'skipped', ...said(m('srverrors.pause.skipBlocked')) });
          continue;
        }
        const recovering = run.status === 'paused' && run.restartRecovery;
        if (run.status === 'paused' && !recovering) {
          results.push({ ...entry, outcome: 'skipped', ...said(m('srverrors.pause.skipOwnPause')) });
          continue;
        }
        const prior = recovering ? run.restartRecovery.status : run.status;
        if (recovering) this.openPause(run);
        run.projectPause = { id: pauseId, at: now, priorStatus: prior, resumeAs: ['awaiting_user', 'monitoring'].includes(prior) ? prior : 'resume' };
        this.cancelQueued(run.id);
        this.cancelUnexposedMailbox(run);
        this.releaseReservations(run);
        transition(run, 'pausing');
        this.approvals.declineRun(run.id, 'project-paused');      // 일시정지가 끝나기를 허가 대기가 붙잡지 않게 한다
        setMsg(run, 'reason', m('srverrors.pause.finishing'));
        this.store.put('runs', run);
        const settled = this.settlePause(run.id);
        results.push({
          ...entry,
          outcome: settled.status === 'paused' ? 'paused' : 'pausing',
          inflight: settled.status === 'paused' ? 0 : this.inflight(settled).length
        });
      }
      // 새로 멈출 목표가 없어도 막힌 목표(방해금지가 다시 시도한다)나 역할 바꾸기가 멈춰 둔 목표가 있으면 프로젝트를 멈춘다.
      const holdOnly = hold && !project.userPause && runs.some(r => !executionEnded(r.status) && (r.status === 'blocked' || r.projectPause));
      check(holdOnly || results.some(r => ['paused', 'pausing'].includes(r.outcome)), m('srverrors.pause.nothing'), 409);
      if (hold) { const held = this.store.get('projects', project.id);held.userPause = { at: now, id: pauseId };this.store.put('projects', held); }
      this.store.event(
        'project.pause_requested',
        { projectId: project.id, pauseId, runIds: results.filter(r => ['paused', 'pausing'].includes(r.outcome)).map(r => r.runId) },
        now
      );
      return { projectId: project.id, pauseId, results };
    });
  },
  // 프로젝트 일시정지 중에 사람이 이 목표를 직접 시작했다: 보내기 직전 확인이 이 목표의 요청은 보낸다.
  markStartedByUser(runId) {
    const run = this.store.get('runs', runId), project = run?.projectId && this.store.get('projects', run.projectId);
    if (!project?.userPause) return;
    run.pauseOverride = project.userPause.id;this.store.put('runs', run);
  },
  resumeGoalFromProjectPause(key) {
    return this.store.transaction(() => {
      const run = this.run(key), pause = run.projectPause;
      check(pause && run.status === 'paused', m('srverrors.pause.notPaused'), 409);
      this.liftUserPause(run.projectId, run.id);
      const held = run.projectId && this.store.get('projects', run.projectId)?.userPause;
      if (held) run.pauseOverride = held.id;      // 다른 목표가 아직 멈춰 있어도 이 목표는 사용자가 재개했다
      if (run.restartRecovery) {
        // The ordinary restart recovery owns it again; it will reconnect and resume or restore its quiet state.
        // 제외 구간은 열어 둔다: 복구가 끝나 재개할 때 닫는다.
        this.clearProjectPause(run);
        setMsg(run, 'reason', m('srverrors.pause.resumeAfterRestart'));
        this.store.put('runs', run);
        this.store.event('project.resumed', { runId: run.id, projectId: run.projectId, pauseId: pause.id }, this.now());
        return run;
      }
      if (['awaiting_user', 'monitoring'].includes(pause.resumeAs)) {
        check(!this.draining, m('srverrors.app.draining'), 409);
        this.closePause(run);
        transition(run, pause.resumeAs);
        setMsg(run, 'reason', pause.resumeAs === 'awaiting_user' ? m('srverrors.pause.resumeWaitUser') : m('srverrors.pause.resumeMonitor'));
        this.store.put('runs', run);
      } else { this.store.put('runs', run);this.change(key, 'resume'); }
      this.store.event('project.resumed', { runId: key, projectId: run.projectId, pauseId: pause.id }, this.now());
      return this.run(key);
    });
  },
  resumeProject(projectKey) {
    check(!this.draining, m('srverrors.app.draining'), 409);
    const project = this.store.get('projects', projectKey);
    check(project, m('srverrors.project.notFound'), 404);
    // 일시정지 중에 한도에 도달해 종료된 목표에는 낡은 일시정지 표식이 남는다: 프로젝트를 재개할 때 지운다(재개 대상은 아니다).
    this.store.transaction(() => {
      for (const run of this.store.all('runs')) {
        if (run.projectId !== project.id || !run.projectPause || !executionEnded(run.status)) continue;
        this.clearProjectPause(run);
        this.store.put('runs', run);
      }
    });
    const targets = this.store.all('runs').filter(r => r.projectId === project.id && r.projectPause && ['pausing', 'paused'].includes(r.status));
    check(targets.length > 0 || project.userPause, m('srverrors.pause.nothingToResume'), 409);
    check(!targets.some(r => r.status === 'pausing'), m('srverrors.pause.stillFinishing'), 409);
    this.liftUserPause(project.id);
    const results = targets.map(run => {
      try {
        const resumed = this.resumeGoalFromProjectPause(run.id);
        return { runId: run.id, goal: run.goal, outcome: 'resumed', status: resumed.status };
      }
      catch (error) {
        return { runId: run.id, goal: run.goal, outcome: 'held', reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}) };
      }
    });
    this.store.event(
      'project.resume_requested',
      {
        projectId: project.id,
        pauseId: targets[0]?.projectPause.id ?? project.userPause.id,
        resumed: results.filter(r => r.outcome === 'resumed').length,
        held: results.filter(r => r.outcome === 'held').length
      },
      this.now()
    );
    return { projectId: project.id, pauseId: targets[0]?.projectPause.id ?? project.userPause.id, results };
  },
  pauseView() {
    const view = {};
    for (const run of this.store.all('runs')) if (run.projectPause && ['pausing', 'paused'].includes(run.status)) {
      view[run.id] = {
        pauseId: run.projectPause.id,
        status: run.status,
        since: run.projectPause.at,
        pausedAt: run.pausedAt || null,
        release: this.releaseState(run),
        inflight: run.status === 'pausing'
          ? this.inflight(run).map(({ kind, deliveryKind, deliveryId, sessionId }) => ({
            kind,
            deliveryKind: deliveryKind || null,
            deliveryId: deliveryId || null,
            sessionId: sessionId || null
          }))
          : []
      };
    }
    return view;
  },
};
