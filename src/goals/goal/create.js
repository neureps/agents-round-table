// 프로젝트·목표 만들기: 시작 자리 확인, 중복 시작 방지, 목표 만들기.
import { m, setMsg } from '../../../public/i18n/index.js';
import { readySession } from '../delivery/pipeline.js';
import { plainTitle } from '../plain-report.js';
import path from 'node:path';
import { Fault, id, check, text, integer } from '../../core/util.js';
import { criteria } from '../verifiers.js';
import { taskInput, isDefaultResultConfirmation, localizeDefaultCriteria } from '../tasks.js';
import { executionEnded } from '../states.js';
import { agentConflict, usageOf } from '../decisions.js';
import { workerAllowed } from '../presets.js';
import { APPROVAL_POLICY } from '../agent-approvals.js';
import { commitStart } from '../lifecycle/start-intent.js';
import { wake } from '../quiet/run-policy.js';
import { holdsGoalSlot } from '../run-lifecycle.js';
import { isManagedTransport } from '../../agents/providers/index.js';
import { projectLanguage } from '../../core/reply-language.js';
import { defaultCriterionLabel } from '../../../public/shared/default-criteria.js';


// agentConflict가 돌려주는 모든 코드의 문구와 상태. 검사 순서에 기대지 않고 어느 코드든 여기서 같은 오류가 된다.
const REVIEW_DECISION_LABEL = '총괄의 외부 리뷰 검토 결과를 확인하고 완료 여부를 결정한다';
const AUTO_KEYS = ['provider', 'model', 'reviewerProvider', 'reviewerModel', 'worker', 'project'];      // 역할 구성을 자동으로 정했는지(run.rolesAuto)의 칸

const AGENT_CONFLICT = {
  missing: [m('srvgoals.create.agentMissing'), 404],
  editing: [m('srvgoals.create.agentEditing'), 409],
  'coordinator-used': [m('srvgoals.create.coordinatorUsed'), 409],
  'coordinator-is-worker': [m('srvgoals.create.coordinatorIsWorker'), 409],
  'worker-used': [m('srvgoals.create.workerUsed'), 409]
};

// 지금 시작할 수 없는 이유의 키와 값(없으면 null).
export function startBusyMessage(engine, { projectId = null, folder = null } = {}) {
  const slots = engine.startSlots, where = folder ? path.resolve(folder) : null;
  const projectOf = id => id && engine.store.peek('projects', id);      // 읽기만 한다: 큰 프로젝트 행을 목표마다 다시 해석하지 않는다(결함 67)
  const live = engine.store.peekAll('runs').filter(run => holdsGoalSlot(projectOf(run.projectId), run));      // 방해금지의 「아침 확인 대기」 목표는 다음 목표를 막지 않는다
  const title = run => String(run.goal || '').split('\n')[0].slice(0, 40);
  const inProject = projectId ? live.find(run => run.projectId === projectId) : null, inFolder = where ? live.find(run => run.cwd
    && path.resolve(run.cwd) === where) : null;
  if (projectId && (slots.projects.has(projectId) || inProject)) {
    return m('srvgoals.create.projectBusy', inProject ? 1 : 0, inProject ? title(inProject) : '');
  }
  if (where && (slots.folders.has(where) || inFolder)) {
    return m('srvgoals.create.folderBusy', inFolder ? 1 : 0, inFolder ? title(inFolder) : '');
  }
  return null;
}

export const goalCreate = {
  assertRunAgents(run) {
    const conflict = agentConflict(run, { has: key => Boolean(this.store.get('sessions', key)),
      usedBy: usageOf(this.store.all('runs')), editing: this.editingSessions });
    if (conflict) check(false, ...AGENT_CONFLICT[conflict]);
  },
  createProject(input) {
    const name = text(input.name, '프로젝트 이름', 120);
    const runIds = input.runIds || [];
    check(Array.isArray(runIds), m('srvgoals.create.goalList'));
    const runs = runIds.map(key => this.run(key));
    const project = { id: id(), name, createdAt: this.now(), ...(projectLanguage(input.currentLocale) ? { language: 'en' } : {}) };      // 에이전트 답의 언어: 만든 화면의 언어(없으면 한국어)
    this.store.transaction(() => {
      this.store.put('projects', project);
      for (const run of runs) {
        run.projectId = project.id;
        this.store.put('runs', run);
      }
      this.store.event('project.created', { projectId: project.id, runIds }, this.now());
    });
    return project;
  },
  // 새 목표를 시작하기 전에 프로젝트·폴더를 한 번에 하나만 잡는다(2026-10-20 사고). 검사와 표시가 같은 동기 구간이라 동시에 들어온 두 요청 중 하나만 통과한다.
  // 끝나지 않은 목표가 있거나 다른 시작이 진행 중이면 409. 반환: 해제 함수(시작이 끝나면 finally에서 부른다). 시험 전용 스위치 quickFolderGuardOff는 확인 절차를 끈다.
  // 지금 시작할 수 없는 이유(없으면 null). 잡지는 않는다: 자동 진행이 같은 폴더의 다른 목표를 기다릴 때 쓴다.
  startBusyReason(where = {}) {
    const msg = startBusyMessage(this, where);
    return msg ? String(msg) : null;
  },
  claimStart({ projectId = null, folder = null } = {}) {
    if (this.quickFolderGuardOff) return () => {};
    const reason = startBusyMessage(this, { projectId, folder });
    if (reason) throw Object.assign(new Fault(reason, 409), { startBusy: true });      // 자동 진행은 이 오류를 실패로 세지 않고 기다린다
    const slots = this.startSlots, where = folder ? path.resolve(folder) : null, token = Symbol('start');
    if (projectId) slots.projects.set(projectId, token);
    if (where) slots.folders.set(where, token);
    return () => {
      if (projectId && slots.projects.get(projectId) === token) slots.projects.delete(projectId);
      if (where && slots.folders.get(where) === token) slots.folders.delete(where);
    };
  },
  // POST /api/runs: 같은 확인 절차를 지난다(프로젝트·세션 폴더).
  async createRunGuarded(input) {
    check(!input?.projectId || this.store.get('projects', input.projectId), m('srvgoals.common.noProject'), 404);      // 없는 프로젝트는 확인 절차보다 먼저 거절한다
    const release = this.claimStart({ projectId: input?.projectId ?? null, folder: this.session(input?.sessionId)?.cwd ?? null });
    try {
      return await this.createRun(input);
    } finally {
      release();
    }
  },
  async createRun(input, { approvedFiles = [], startIntent = null, startGuard = null, defaultConfirmation = false } = {}) {
    check(!this.draining, m('srvgoals.common.draining'), 409);
    check(!this.roleChangeBusy(input.projectId), m('srvgoals.create.roleChanging'), 409);
    if (input.projectId) wake(this, input.projectId, 'goal');      // 쉬는 방해금지는 새 목표로 깨어난다(Q2-5)
    const session = readySession(this, input.sessionId);      // 재시작 표식만 있는 세션은 시작할 때 되살린다(결함 63)
    // 수정 중인 에이전트는 입력 검증보다 먼저 알린다(같은 agentConflict 규칙, 같은 문구).
    const agentRule = run => agentConflict(run, { has: key => Boolean(this.store.get('sessions', key)), usedBy: usageOf(this.store.all('runs')),
      editing: this.editingSessions });
    if (agentRule({ id: null, sessionId: input.sessionId, workerId: input.workerId ?? null, reviewerId: input.reviewerId ?? null, coordinatorId: input.coordinatorId ?? null }) === 'editing') {
      check(false, ...AGENT_CONFLICT.editing);
    }
    if (input.coordinatorId) {
      const coordinator = readySession(this, input.coordinatorId);
      check(input.coordinatorId === input.reviewerId && input.coordinatorId !== input.sessionId && !input.workerId,
        m('srvgoals.create.pairShape'));
      check(coordinator.mode === 'read-only' && isManagedTransport(coordinator) && coordinator.connection !== 'app-server'
        && coordinator.cwd === session.cwd, m('srvgoals.create.pairCoordinator'));
      check(workerAllowed(session), m('srvgoals.create.pairWorker'));
    }
    const task = taskInput(input,{defaultConfirmation});
    check(session.connectionTest?.status !== 'uncertain', m('srvgoals.create.testUncertain'), 409);
    check(['prepared', 'idle'].includes(session.state), m('srvgoals.create.pickReady'));
    const worker = input.workerId ? readySession(this, input.workerId) : null;
    if (worker) {
      check(worker.id !== session.id && worker.id !== input.reviewerId && worker.cwd === session.cwd, m('srvgoals.create.workerSeparate'));
      check(workerAllowed(worker), m('srvgoals.create.workerKind'));
      check(
        worker.connection !== 'app-server' && session.connection !== 'app-server',
        m('srvgoals.create.appServer')
      );
      check(['prepared', 'idle'].includes(worker.state), m('srvgoals.create.workerState'));
    }
    // 에이전트 배타 규칙은 한도 도달 목표를 이어 가는 extend와 같은 함수(agentConflict)를 쓴다. 없는 에이전트와 수정 중은 이 앞뒤의 검사가 맡는다.
    const conflict = agentRule({ id: null, sessionId: session.id, workerId: worker?.id ?? null, reviewerId: input.reviewerId ?? null, coordinatorId: input.coordinatorId ?? null });
    if (conflict) check(false, ...AGENT_CONFLICT[conflict]);
    let projectId = input.projectId;
    if (projectId) {
      const target = this.store.get('projects', projectId);
      check(target, m('srvgoals.common.noProject'), 404);
      check(target.intake?.status !== 'setup', m('srvgoals.create.setupFirst'), 409);
    }
    else {
      const matches = [...new Set(this.store.all('runs').filter(r => r.cwd === session.cwd && r.projectId).map(r => r.projectId))];
      if (matches.length === 1) projectId = matches[0];
      else check(this.store.all('projects').length === 0, m('srvgoals.create.pickProject'));
    }
    const sources = [...task.definitions, ...approvedFiles.map((file, index) => ({ id: `artifact_${index + 1}`, type: 'file', path: file,
      label: `파일 검증: ${file}` }))];
    localizeDefaultCriteria(sources, projectId ? this.store.get('projects', projectId)?.language : null);
    const definitions = criteria(sources);
    for(const [index,source] of sources.entries()) if(isDefaultResultConfirmation(source))
      definitions[index].origin={kind:'system_default_result_confirmation',version:1};
    check(input.delegateDecisions === undefined || typeof input.delegateDecisions === 'boolean', m('srvgoals.create.delegateBool'));
    const asker = worker || session;      // 작업을 받는 쪽(실행이 있으면 그쪽)이 승인을 지원해야 한다
    check(input.askApprovals === undefined || (typeof input.askApprovals === 'boolean' && (!input.askApprovals || this.approvalsSupported(asker))),
      m('srvgoals.create.approvalSupport'));
    const decisionFlow = task.workMode === 'general' ? false : input.decisionFlow !== false;
    if (decisionFlow && input.reviewerId && !definitions.some(c => c.type === 'manual') ) {
      let key = 'decision';
      while (definitions.some(c => c.id === key)) key += '_';
      definitions.push({ id: key, type: 'manual', label: (projectId && this.store.get('projects', projectId)?.language === 'en' && defaultCriterionLabel(key, REVIEW_DECISION_LABEL)) || REVIEW_DECISION_LABEL, status: 'pending', evidence: [], origin: { kind: 'system_decision_flow_confirmation', version: 1 } });
    }
    const reviewer = input.reviewerId ? readySession(this, input.reviewerId) : null;
    if (reviewer) {
      check(reviewer.connectionTest?.status !== 'uncertain', m('srvgoals.create.reviewerTestUncertain'), 409);
      check(reviewer.id !== session.id && isManagedTransport(reviewer), m('srvgoals.create.reviewerSeparate'));
      check(reviewer.mode === 'read-only', m('srvgoals.create.reviewerReadOnly'));      // 옛 쓰기 리뷰는 새 목표에 쓰지 않는다(저장된 에이전트는 바꾸지 않는다)
      check(['prepared', 'idle'].includes(reviewer.state), m('srvgoals.create.reviewerState'));
    }
    check(!definitions.some(c => c.type === 'reviewer') || reviewer, m('srvgoals.create.criterionNeedsReviewer'));
    check(['completion', 'failure', 'checkpoint'].includes(input.reviewPolicy || 'completion'), m('srvgoals.create.reviewPolicy'));
    // 역할 구성을 자동으로 정했는지(빠른 시작·첫 목표 승인이 채운다): 화면이 "자동"과 "직접 선택"을 구분해 보인다.
    const auto = input.rolesAuto;
    check(auto === undefined || (auto && typeof auto === 'object' && !Array.isArray(auto)
      && Object.entries(auto).every(([key, value]) => AUTO_KEYS.includes(key) && typeof value === 'boolean')),
    m('srvgoals.create.rolesAuto'));
    const now = this.now();
    const nudge = input.nudge || {};
    const run = { id: startIntent?.runId || id(), ...(startIntent ? { startRequested: true } : {}), version: 1, goal: task.goal, ...(typeof input.title === 'string' && input.title.trim() ? { title: plainTitle(input.title) } : {}), ...(task.workMode ? { workMode: task.workMode, description: task.description } : {}),
    ...((task.workMode || this.resources) ? { requiresReservation: true } : {}), projectId: projectId || null, sessionId: session.id,
    ...(input.coordinatorId ? { coordinatorId: input.coordinatorId } : {}),
    reviewerId: reviewer?.id || null, workerId: worker?.id || null, workerNativeId: worker?.nativeId || null, workerHostId: worker?.appHostId || null,
    reviewPolicy: input.reviewPolicy || 'completion', ...(auto ? { rolesAuto: { ...auto } } : {}), cwd: session.cwd, decisionFlow,
    delegateDecisions: input.delegateDecisions === true, decisionNotice: null,
    decisionRequested: null,
    // 실행 허가 묻기는 지원하는 세션이면 기본으로 켠다(WO-12). 지원하지 않으면 끈 채로 만든다(오류 아님). 기존 목표는 그대로다.
    askApprovals: input.askApprovals === undefined ? APPROVAL_POLICY.askByDefault && this.approvalsSupported(asker) : input.askApprovals === true,
    criteria: definitions, status: 'paused', reason: '', iteration: 0, messages: 0, noProgress: 0,
    limits: { iterations: integer(input.maxIterations, 10, 1, 100), durationMs: integer(input.maxMinutes, 60, 1, 1440) * 60000,
        noProgress: integer(input.maxNoProgress, 2, 1, 20), messages: integer(input.maxMessages, 30, 1, 300) },
      autoContinue: input.autoContinue !== false, createdAt: now, startedAt: null, evidenceSeq: 0,
      nudge: { enabled: nudge.enabled === true, mode: nudge.mode || 'idle', intervalMs: integer(nudge.intervalMinutes, 15, 1, 1440) * 60000,
      expiresAt: now + integer(nudge.expiryMinutes, 120, 1, 10080) * 60000, maxSends: integer(nudge.maxSends, 3, 1, 30), sends: 0,
      nextDue: now + integer(nudge.intervalMinutes, 15, 1, 1440) * 60000, lastDecision: '' } };
    setMsg(run, 'reason', m('srvgoals.create.reviewThenStart'));
    setMsg(run.nudge, 'lastDecision', m('srvgoals.create.nudgeIdle'));
    check(['idle', 'periodic'].includes(run.nudge.mode), m('srvgoals.create.nudgeMode'));
    const scopeProject = run.projectId && this.store.get('projects', run.projectId);
    if (scopeProject?.intake?.status === 'confirmed') run.planBasis = { manualGoal: true,
      contextDigest: this.intakePlanSnapshot(scopeProject).contextDigest, contractDigest: this.completionContractDigest(scopeProject) };
    this.store.transaction(() => {
      check(!this.store.get('runs',run.id),m('srvgoals.create.startLinked'),409);
      startGuard?.();
      if (run.projectId) run.seq = this.nextRunSeq(run.projectId);      // 프로젝트 안에서 만든 순서(고정 번호)
      this.store.put('runs', run);
      if(startIntent) commitStart(this.store,startIntent,run);
      this.store.event('run.created', { runId: run.id }, now);
    });
    // 목표 본문에서 ssh·네트워크 단서를 찾아 접근 허용 제안으로 올린다(승인은 결정함, 실패해도 목표 만들기는 그대로).
    if (run.projectId) {
      // 첨부 자료에서 나온 문장(제3자가 쓴 글일 수 있다)은 접근 단서를 제안하지 않는다. 에이전트가 쓴 문장은 따로 표시한다.
      const source = input.accessSource === 'goal-model' ? 'goal-model' : 'goal-user';
      if (input.accessSource !== 'goal-attachment') await this.proposeAccess(run.projectId, `${task.goal}\n${task.description ?? ''}`, source);
    }
    return run;
  },
};
