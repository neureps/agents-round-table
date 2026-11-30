// 방해금지 가드의 주기 작업 순서와 진행 중 작업 등록부(guardJob), 테스트·운영 도구용 연결 지점(quietTickOnce·quietSettle), 기록 도우미(quietRecord·quietSkipRun).
import { runTitle } from '../plain-report.js';
import { quietRunning, GOAL_HARD_STATES } from '../quiet-v2.js';
import { executionEnded } from '../states.js';
import { quietEnforcementKind, APP_SESSION_MSG } from '../quiet-session-kind.js';
import { m } from '../../../public/i18n/index.js';
import { part, fit } from './labels.js';
import { cleanLine } from '../../core/text.js';
import { quietCheckpointRef } from './checkpoint.js';

export const quietTick = {
  // 테스트와 운영 도구의 연결 지점: 방해금지 주기 작업을 한 번 돌리고(대신 결정 루프·가드 각각 끌 수 있다), 진행 중인 작업이 모두 끝나기를 기다린다. 작업 맵은 이 두 메서드 밖에서 직접 보지 않는다.
  quietTickOnce({ loop = true, guard = true } = {}) {
    if (loop) this.quietLoopTick();
    if (guard) this.quietGuardTick();
  },
  // 진행 중인 방해금지 작업(루프·가드)을 기다린다. 기다린 작업 수를 돌려준다(0이면 이미 한가했다).
  async quietSettle() {
    const jobs = [...(this.quietLoopJobs?.values() || []).map(j => j.promise), ...(this.quietGuardJobs?.values() || [])];
    if (jobs.length) await Promise.all(jobs);
    return jobs.length;
  },
  quietGuardTick() {
    if (this.closed || this.draining) return;
    this.quietWakeHook();
    this.provisionalReopenTick();
    for (const idle of this.store.peekWhere('projects', 'autopilot.mode', 'auto').filter(p => p.quietMode?.enabled === true && p.quietMode.state === 'idle')) { this.quietStallCheck(idle);this.quietPlanWakeTick(idle); }
    const projects = this.store.peekWhere('projects', 'autopilot.mode', 'auto').filter(p => quietRunning(p)).map(p => this.store.get('projects', p.id));      // 켜져 일하는 프로젝트만 복사본으로 읽는다(아래 단계들이 행을 고친다). 쉬는 프로젝트는 공유 행으로 본다
    for (const project of projects) {
      if (this.quietAppSeatCheck(project)) continue;
      this.quietUncertainTick(project);
      this.quietHealTick(project);
      this.quietApprovalStaleTick(project);
      this.quietBlockedTick(project);
      this.quietBackfillProvisional(project);
      this.quietCloseScopeItems(project);
      this.quietStuckItemTick(project);
      this.quietDeferredTick(project);
      this.quietHardwareWaitTick(project);
    }
  },
  // 이미 켜진 방해금지에서 프로젝트의 역할 세션이 앱 연결 세션이 됐다면(과거 데이터 등) 새로 막지는 못하지만 쉬면서 이유를 남긴다(확인만).
  // 열린 목표가 앱 연결 세션을 쓰면 프로젝트를 쉬게 하지 않고 그 목표만 건너뛴다(resume).
  quietAppSeatCheck(project) {
    const r = project.roles || {};
    for (const [seat, sid] of [['lead', r.leadSessionId || project.intake?.lead?.sessionId], ['worker', r.workerSessionId || r.agentSessionId], ['reviewer', r.preset === 'pair' ? null : r.reviewerSessionId]]) {
      if (!sid || quietEnforcementKind(this.store.get('sessions', sid)) !== 'human-app') continue;
      this.quietIdle(project.id, fit(m('srvquiet.idle.appSeat', seat, APP_SESSION_MSG), 200));
      return true;
    }
    for (const run of this.store.all('runs')) {
      if (run.projectId !== project.id || executionEnded(run.status)) continue;
      const ids = [this.workSession(run), run.reviewerId, run.coordinatorId || run.sessionId].filter(Boolean);
      if (ids.some(sid => quietEnforcementKind(this.store.get('sessions', sid)) === 'human-app')) this.quietSkipRun(project, run, m('srvquiet.skip.appSession'));
    }
    return false;
  },
  guardJob(key, work) {
    if (this.quietGuardJobs.has(key)) return null;
    const job = Promise.resolve().then(work).catch(error => { try { this.store.event('project.quiet_guard_error', { key: String(key).slice(0, 80), message: cleanLine(error?.message, 200) }, this.now()); } catch { /* 종료로 저장소가 이미 닫혔다: 오류를 기록하지 못해도 처리되지 않은 거부로 프로세스를 죽이지 않는다 */ } })
      .finally(() => this.quietGuardJobs.delete(key));
    this.quietGuardJobs.set(key, job);
    return job;
  },
  // 가드가 모델에 묻는 작업(남은 일 확인·형식 수정·서술 요약)의 중단 장치. 방해금지를 끄면 진행 중인 요청을 모두 끊는다(D17).
  quietJobController(projectId) {
    const controller = new AbortController();
    const set = this.quietJobControllers.get(projectId) || new Set();
    for (const old of set) if (old.signal.aborted) set.delete(old);
    set.add(controller);
    this.quietJobControllers.set(projectId, set);
    return controller;
  },
  quietAbortJobs(projectId) {
    for (const controller of this.quietJobControllers.get(projectId) || []) controller.abort();
    this.quietJobControllers.delete(projectId);
  },
  quietLive(projectId, generation) { const p = this.store.get('projects', projectId);return quietRunning(p) && p.quietMode.generation === generation; },
  quietRecord(project, entry) {
    const run = entry.runId ? this.store.get('runs', entry.runId) : null;
    const reversible = entry.reversible ?? (quietCheckpointRef(run) ? { checkpoint: quietCheckpointRef(run) } : undefined);
    return this.recordQuietDecision(project.id, { decidedBy: 'system', quietGeneration: project.quietMode.generation, evidence: [], review: [], ...entry, ...(reversible ? { reversible } : {}) });
  },
  quietSkipRun(project, run, summary, kind = 'skipped', followUp = 'resume', extra = {}) {
    const current = this.store.get('runs', run.id);
    if (current && !executionEnded(current.status) && !GOAL_HARD_STATES.includes(current.status)) this.quietLoopMarkRun(run.id, 'skipped', part(summary, 300));
    this.quietRecord(project, { kind, followUp, runId: run.id, goalTitle: cleanLine(runTitle(run), 200), summary: part(summary, 300), ...extra });
  },
};
