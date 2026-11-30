// 역할 바꾸기의 요청·취소·결정함 항목과 상태 갱신.
import { editLocked } from '../quiet/run-policy.js';
import { check, id, text, hash } from '../../core/util.js';
import { executionEnded } from '../states.js';
import { runSessionIds } from '../run-sessions.js';
import { sessionUsageBlockers } from '../../agents/session-usage.js';
import { modelChoice, modelDefaults } from '../../agents/models.js';
import { qualifiedWorkers } from '../presets.js';
import { resolveProjectRoles } from '../project-roles.js';
import { hasIntakeRound, isPreparingOrStarting } from '../project-activity.js';
import { ACTIVE, ROLE_CHANGE_STEP_MSGS } from './common.js';
import { isAppInterface, isManagedTransport, isSupportedProvider, canTakeReadOnlyRoles, requireProviderOn } from '../../agents/providers/index.js';
import { READ_ONLY_UNSUPPORTED } from '../../agents/providers/antigravity.js';
import { m, render, setMsg } from '../../../public/i18n/index.js';
import { seatName } from '../../core/reply-language.js';

export const roleChangeRequest = {
  async updateIdleProjectRoles(projectId, input = {}) {
    check(input && typeof input === 'object' && !Array.isArray(input) && input.confirm === true
      && Object.keys(input).every(k => ['confirm', 'expectedVersion', 'lead', 'worker', 'reviewer'].includes(k)), m('srverrors.change.input'));
    const initial = this.store.get('projects', projectId);
    check(initial?.intake?.status === 'confirmed' && initial.roles && initial.intake.folder, m('srverrors.change.noConfirmed'), 409);
    check(!editLocked(initial), m('srverrors.change.quietLocked'), 409);
    const release = this.claimStart({ projectId, folder: initial.intake.folder });
    const snapshot = JSON.stringify([initial.roles, initial.intake.lead, initial.intake.revision]);
    const priorLead = this.store.get('sessions', initial.roles.leadSessionId);
    const leadVersion = priorLead && JSON.stringify(priorLead);
    const stable = () => {
      const p = this.store.get('projects', projectId);
      check(!this.draining && p?.intake?.status === 'confirmed' && JSON.stringify([p.roles, p.intake.lead, p.intake.revision]) === snapshot,
        m('srverrors.change.projectChanged'), 409);
      check(!isPreparingOrStarting(this, projectId)
        && !ACTIVE.has(p.roleChange?.status) && !this.intakeLeadClaims?.has(p.intake.lead?.sessionId), m('srverrors.change.busy'), 409);
      const runs = this.store.all('runs').filter(r => r.projectId === projectId);
      check(!runs.some(r => !executionEnded(r.status)), m('srverrors.change.activeGoal'), 409);
      const ids = new Set(runs.map(r => r.id));
      check(!this.store.all('deliveries').some(d => (d.projectId === projectId || ids.has(d.runId))
        && ['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain'].includes(d.status)), m('srverrors.change.activeDelivery'), 409);
      check(!priorLead || JSON.stringify(this.store.get('sessions', priorLead.id)) === leadVersion, m('srverrors.change.leadChanged'), 409);
      for (const key of new Set([p.roles.leadSessionId, p.roles.agentSessionId, p.roles.workerSessionId, p.roles.reviewerSessionId].filter(Boolean))) {
        const s = this.store.get('sessions', key);
        check(!s || sessionUsageBlockers(this, s, { projectId, includeOwner: true, excludeProject: true }).length === 0,
          m('srverrors.change.agentInUse'), 409);
      }
      return p;
    };
    try {
      stable();
      check(input.expectedVersion === hash(snapshot), m('srverrors.change.teamRefresh'), 409);
      // 두 명 팀(pair)에는 독립 리뷰를 더해 세 명 팀(lead)으로 올릴 수 있다(방해금지를 켜려면 별도 리뷰가 필요하다).
      const upgrading = initial.roles.preset === 'pair' && Boolean(input.reviewer) && !initial.roles.reviewer;
      check(Boolean(input.worker) === Boolean(initial.roles.worker) && (upgrading || Boolean(input.reviewer) === Boolean(initial.roles.reviewer)), m('srverrors.change.allRoles'));
      const lead = input.lead;
      check(lead && Object.keys(lead).every(k => ['provider','model','effort'].includes(k)) && isSupportedProvider(lead.provider)
        && typeof lead.model === 'string' && lead.model.trim(), m('srverrors.change.leadModel'));
      requireProviderOn(lead.provider);
      check(canTakeReadOnlyRoles(lead.provider), READ_ONLY_UNSUPPORTED, 409);
      const chosen = { provider: lead.provider, ...modelChoice(lead.provider, { model: lead.model.trim(), effort: lead.effort }) };
      const usable = (await this.detectAgents({ cwd: initial.intake.folder })).filter(a => a.usable).map(a => a.provider);
      check(usable.includes(chosen.provider), m('srverrors.change.leadConnection'), 409);
      const roles = resolveProjectRoles({ workMode: upgrading ? 'lead' : initial.roles.preset, ...(input.worker ? { worker: input.worker } : {}),
        ...(input.reviewer ? { reviewer: input.reviewer } : {}) }, { lead: chosen, usableProviders: usable });
      const sameLead = priorLead && priorLead.provider === chosen.provider && (priorLead.model ?? null) === (chosen.model ?? null)
        && (priorLead.effort ?? null) === (chosen.effort ?? null) && priorLead.cwd === initial.intake.folder
        && priorLead.role === 'coordinator' && priorLead.mode === 'read-only' && isManagedTransport(priorLead) && !isAppInterface(priorLead);
      const prepared = sameLead ? null : await this.prepareSession({ ...chosen, cwd: initial.intake.folder, mode: 'read-only', role: 'coordinator',
        name: `${initial.name} ${seatName(initial, 'lead')}`, authMode: 'subscription' });
      return this.store.transaction(() => {
        const current = stable(), bound = prepared ? { ...prepared, createdFor: projectId } : this.store.get('sessions', priorLead.id);
        check(bound, m('srverrors.change.leadCheck'), 409);
        if (prepared) { this.store.put('sessions', bound); this.store.event('session.created', { sessionId: bound.id }, this.now()); }
        current.roles = { ...roles, leadSessionId: bound.id };
        current.intake.lead = { ...chosen, sessionId: bound.id };
        current.roleChange = { id: id(), status: 'done', idleTeam: true, finishedAt: this.now(), request: {}, results: [] };
        current.intake.planApprovalRequired = true;
        current.intake.planDeferred = null;
        (current.roleChanges ||= []).push({ at: this.now(), intake: false, from: initial.roles, to: current.roles });
        this.store.put('projects', current);
        this.store.event('project.role_changed', { projectId, idle: true }, this.now());
        return current;
      });
    } finally { release(); }
  },
  // 요청 검사와 시작. 생략한 역할은 그대로 둔다. 총괄을 바꾸면 모델이 필수다(접수와 같은 규칙).
  async requestRoleChange(projectId, input = {}) {
    check(!this.draining, m('srverrors.app.draining'), 409);
    check(input && typeof input === 'object' && !Array.isArray(input), m('srverrors.change.what'));
    check(Object.keys(input).every(k => ['lead', 'reviewer', 'worker', 'note'].includes(k)), m('srverrors.change.keys'));
    const project = this.store.get('projects', projectId);
    check(project, m('srverrors.project.notFound'), 404);
    check(!editLocked(project), m('srverrors.change.quietLocked'), 409);
    check(!this.intakeLeadClaims?.has(project.intake?.lead?.sessionId), m('srverrors.change.afterFirst'), 409);
    check(!ACTIVE.has(project.roleChange?.status), m('srverrors.change.already'), 409);
    if (project.roles?.preset === 'pair' && input.reviewer !== undefined) return this.addPairReviewer(project, input);
    const request = { note: input.note === undefined || input.note === '' ? null : text(input.note, '지시', 1000) };
    if (input.lead !== undefined) {
      const lead = input.lead || {};
      check(isSupportedProvider(lead.provider), m('srverrors.change.leadProvider'));
      requireProviderOn(lead.provider);
      check(canTakeReadOnlyRoles(lead.provider), READ_ONLY_UNSUPPORTED, 409);
      check(typeof lead.model === 'string' && lead.model.trim(), m('srverrors.change.leadModel'));
      request.lead = { provider: lead.provider, ...modelChoice(lead.provider, { model: lead.model.trim(), effort: lead.effort }) };
    }
    if (input.reviewer !== undefined) {
      const reviewer = input.reviewer || {};
      check(isSupportedProvider(reviewer.provider), m('srverrors.change.reviewerProvider'));
      requireProviderOn(reviewer.provider);
      check(canTakeReadOnlyRoles(reviewer.provider), READ_ONLY_UNSUPPORTED, 409);
      const base = modelDefaults(reviewer.provider, 'reviewer');
      request.reviewer = { provider: reviewer.provider, ...modelChoice(reviewer.provider,
        { model: reviewer.model === undefined ? base.model : reviewer.model, effort: reviewer.effort === undefined ? base.effort : reviewer.effort }) };
    }
    if (input.worker !== undefined) {
      check(typeof input.worker?.sessionId === 'string', m('srverrors.change.worker'));
      request.worker = { sessionId: input.worker.sessionId };
    }
    check(request.lead || request.reviewer || request.worker, m('srverrors.change.atLeastOne'));
    // 접수 중(사양 미확정)이면 총괄만 바꾼다: 다음 회차부터 새 총괄이 묻는다(질문·답은 그대로).
    check(project.intake?.status !== 'setup', m('srverrors.change.afterSetup'), 409);
    if (project.intake && project.intake.status !== 'confirmed') {
      check(!request.reviewer && !request.worker, m('srverrors.change.intakeLeadOnly'), 409);
      check(!hasIntakeRound(this, projectId), m('srverrors.change.questions'), 409);
      return this.rebindIntakeLead(project, request);
    }
    const runs = this.store.all('runs').filter(r => r.projectId === projectId && !executionEnded(r.status));
    check(runs.length, m('srverrors.change.noGoals'), 409);
    if (request.worker) {
      const others = new Set(this.store.all('runs').filter(r => !executionEnded(r.status) && r.projectId !== projectId)
        .flatMap(runSessionIds).filter(Boolean));
      const allowed = runs.every(r => qualifiedWorkers(this.store.all('sessions'), r.cwd, others).some(s => s.id === request.worker.sessionId)
        || r.workerId === request.worker.sessionId || (r.coordinatorId && r.sessionId === request.worker.sessionId));
      check(allowed, m('srverrors.change.workerAllowed'));
      check(runs.every(r => r.coordinatorId || r.workerId || r.requiresReservation), m('srverrors.change.separateWorker'));
    }
    project.roleChange = { id: id(), status: 'finishing', requestedAt: this.now(), request, runIds: runs.map(r => r.id), pausedRunIds: [], reason: null,
      leadSummary: null, summaryTried: false, results: [] };
    this.store.transaction(() => {
      this.store.put('projects', project);
      this.store.event('project.role_change_requested', { projectId, roleChangeId: project.roleChange.id, runIds: project.roleChange.runIds }, this.now());
    });
    const active = runs.some(r => !['paused', 'blocked'].includes(r.status) || (r.status === 'paused' && r.restartRecovery));
    if (active) {
      try {
        const held = this.pauseProject(projectId, { hold: false }).results.filter(r => ['paused', 'pausing'].includes(r.outcome)).map(r => r.runId);      // 하던 것까지 마무리하고 새 전달은 보내지 않는다(이미 일시정지된 목표는 그대로)
        this.roleChangeUpdate(projectId, { pausedRunIds: held });      // 끝나면 이 목표만 다시 시작한다
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
    await this.advanceRoleChange(projectId);
    return this.store.get('projects', projectId);
  },
  // 두 명 팀에 독립 리뷰를 더해 세 명 팀(총괄 + 실행 + 리뷰)으로 만든다(방해금지를 켜려면 필요하다). 진행 중인 목표는 건드리지 않는다:
  // 그 목표는 두 명 그대로 끝나고, 방해금지의 검토와 다음 목표가 새 리뷰를 쓴다. 리뷰 에이전트는 처음 필요할 때 설정대로 만든다.
  async addPairReviewer(project, input) {
    check(input.lead === undefined && input.worker === undefined, m('srverrors.change.pairAddAlone'));
    check(project.intake?.status === 'confirmed' && project.intake.folder, m('srverrors.change.noConfirmed'), 409);
    const given = input.reviewer || {};
    check(isSupportedProvider(given.provider), m('srverrors.change.reviewerProvider'));
    requireProviderOn(given.provider);
    check(canTakeReadOnlyRoles(given.provider), READ_ONLY_UNSUPPORTED, 409);
    const base = modelDefaults(given.provider, 'reviewer');
    const reviewer = { provider: given.provider, ...modelChoice(given.provider, { model: given.model ?? base.model, effort: given.effort ?? base.effort }) };
    const usable = (await this.detectAgents({ cwd: project.intake.folder })).filter(a => a.usable).map(a => a.provider);
    check(usable.includes(reviewer.provider), m('srverrors.change.reviewerConnection'), 409);
    return this.store.transaction(() => {
      const current = this.store.get('projects', project.id);
      check(current?.roles?.preset === 'pair' && !editLocked(current) && !ACTIVE.has(current.roleChange?.status) && !isPreparingOrStarting(this, project.id), m('srverrors.change.projectChanged'), 409);
      const from = current.roles, { agentSessionId, reviewerSessionId: _lead, ...kept } = from;
      current.roles = { ...kept, preset: 'lead', reviewer: { provider: reviewer.provider, model: reviewer.model ?? null, effort: reviewer.effort ?? null },
        ...(agentSessionId ? { workerSessionId: agentSessionId } : {}) };
      current.roleChange = { id: id(), status: 'done', finishedAt: this.now(), request: { reviewer: current.roles.reviewer }, results: [] };
      (current.roleChanges ||= []).push({ at: this.now(), intake: false, from, to: current.roles });
      this.store.put('projects', current);
      this.store.event('project.role_changed', { projectId: project.id, reviewerAdded: true }, this.now());
      return current;
    });
  },
  cancelRoleChange(projectId) {
    const project = this.store.get('projects', projectId);
    check(project?.roleChange, m('srverrors.change.none'), 404);
    check(['finishing', 'saving', 'failed'].includes(project.roleChange.status), m('srverrors.change.tooLate'), 409);
    check(!this.roleJobs?.has(projectId) || project.roleChange.status === 'finishing', m('srverrors.change.saving'), 409);
    // 새 세션을 연결하다 멈춘 뒤에는 취소하면 일부 목표만 새 세션에 묶인 섞인 상태가 남는다: 다시 시도만 허용한다.
    check(!project.roleChange.runIds.some(key => this.store.get('runs', key)?.handoff?.to),
      m('srverrors.change.bound'), 409);
    const reasonMsg = m('srverrors.change.userCancelled');
    this.roleChangeUpdate(projectId, { status: 'cancelled', reason: String(reasonMsg), reasonMsg });
    return this.store.get('projects', projectId);
  },
  // 결정함 정보 항목: 지금 단계와 이유, 취소(가능할 때).
  roleChangeItems() {
    return this.store.peekAll('projects').filter(p => ACTIVE.has(p.roleChange?.status) || p.roleChange?.status === 'failed').map(p => {
      const change = p.roleChange, cancellable = ['finishing', 'saving', 'failed'].includes(change.status);
      const who = m('srverrors.change.who'), step = ROLE_CHANGE_STEP_MSGS[change.status];
      const why = change.reasonMsg && render(change.reasonMsg, 'ko') === change.reason ? change.reasonMsg : change.reason;
      const detail = change.reason ? m('srverrors.change.detail', step, why) : step;
      return { id: `rolechange:${p.id}:${change.id}:${change.status}`, kind: 'rolechange', projectId: p.id, title: p.name, who: String(who), whoMsg: who, here: true,
        notify: change.status === 'failed' || Boolean(change.reason && change.status === 'finishing' && (change.reasonMsg?.k === 'srverrors.roleChange.unsure' || /불확실/.test(change.reason))), info: !cancellable,
        detail: String(detail), detailMsg: detail,
        options: cancellable ? [setMsg({ id: 'cancel', text: 'none' }, 'label', m('srverrors.change.cancel')),
          ...(change.status === 'failed' ? [setMsg({ id: 'retry', text: 'none' }, 'label', m('srverrors.change.retry'))] : [])] : [] };
    });
  },
  async applyRoleChangeDecision(item, option) {
    if (option === 'cancel') return this.cancelRoleChange(item.projectId);
    const project = this.store.get('projects', item.projectId);
    check(project?.roleChange?.status === 'failed', m('srverrors.change.notFailed'), 409);
    const rebound = project.roleChange.runIds.some(k => this.store.get('runs', k)?.handoff?.to);
    this.roleChangeUpdate(item.projectId, { status: rebound ? 'rebinding' : 'finishing', reason: null });
    return this.advanceRoleChange(item.projectId);
  },
  roleChangeUpdate(projectId, fields) {
    const project = this.store.get('projects', projectId);
    project.roleChange = { ...project.roleChange, ...fields };
    this.store.put('projects', project);
    if (fields.status) this.store.event('project.role_change_step', { projectId, step: fields.status }, this.now());
    return project.roleChange;
  },
  roleChangeFail(projectId, message, msg) {
    const project = this.store.get('projects', projectId);
    if (!project?.roleChange || !ACTIVE.has(project.roleChange.status)) return;
    const known = message ? msg : m('srverrors.change.unknownError');
    const reason = String(message || known).slice(0, 500);
    this.roleChangeUpdate(projectId, { status: 'failed', reason, ...(known ? { reasonMsg: known } : {}) });
  },
};
