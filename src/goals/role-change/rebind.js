// 역할 바꾸기가 접수 총괄과 목표의 세션을 다시 묶는 부분.
import { check, id } from '../../core/util.js';
import { executionEnded } from '../states.js';
import { sessionUsageBlockers } from '../../agents/session-usage.js';
import { hasIntakeRound } from '../project-activity.js';
import { handoffBrief } from './common.js';
import { isAppInterface, isManagedTransport } from '../../agents/providers/index.js';
import { m } from '../../../public/i18n/index.js';
import { seatName } from '../../core/reply-language.js';

function markGoalOwned(engine,session,projectId,runId,changeId,role) {
  engine.store.transaction(()=>{
    const current=engine.session(session.id);
    check(current.instance===session.instance,m('srverrors.rebind.newRoleChanged'),409);
    Object.assign(current,{createdFor:projectId,createdForRunId:runId,ownership:'exclusive'});engine.store.put('sessions',current);
    const bindingSnapshot={provider:current.provider,cwd:current.cwd,mode:current.mode,model:current.model??null,effort:current.effort??null,role:current.role,
      interface:current.interface,connection:current.connection??null,transport:current.transport,createdFor:current.createdFor??null,
      createdForRunId:current.createdForRunId??null,ownership:current.ownership??null};
    engine.store.put('meta',{id:`goal-role-owned:${changeId}:${runId}:${role}`,kind:'goal-role-owned',runId,changeId,role,
      sessionId:current.id,instance:current.instance,currentInstance:current.instance,ownership:'exclusive',bindingSnapshot});
  });
}

export const roleChangeRebind = {
  // 접수 중 총괄 교체: 같은 폴더·공급자·모델의 놀고 있는 총괄을 다시 쓰거나 새로 만든다.
  async rebindIntakeLead(project, request) {
    const intake = project.intake, lead = request.lead;
    check(lead, m('srverrors.rebind.chooseLead'));
    // 같은 프로젝트의 교체는 한 번에 하나: 세션을 만드는 동안 다른 요청이 같은 일을 하지 않게 한다.
    check(!this.intakeRebinding.has(project.id), m('srverrors.rebind.inProgress'), 409);
    this.intakeRebinding.add(project.id);
    try {
      const snapshot = JSON.stringify(project.intake);
      await this.adapters.codexModels?.validate(lead, { cwd: intake.folder, authMode: 'subscription' });
      const current = this.store.get('projects', project.id);
      check(current && JSON.stringify(current.intake) === snapshot && !hasIntakeRound(this, project.id)
        && !this.intakeLeadClaims?.has(current.intake.lead?.sessionId), m('srverrors.intake.changedRecheck'), 409);
      return await this.rebindIntakeLeadNow(project, request);
    } finally {
      this.intakeRebinding.delete(project.id);
    }
  },
  async rebindIntakeLeadNow(project, request) {
    const intake = project.intake, lead = request.lead, snapshot = JSON.stringify(project.intake);
    const reuse = this.store.all('sessions').find(s => s.provider === lead.provider && s.cwd === intake.folder && s.role === 'coordinator'
      && !sessionUsageBlockers(this, s, { projectId: project.id, includeOwner: true, excludeProject: true }).length
      && s.mode === 'read-only' && !isAppInterface(s) && isManagedTransport(s) && s.authMode !== 'api'
      && s.model === lead.model && s.effort === lead.effort && this.intakeSessionFree(s));
    let session = reuse;
    try {
      session ||= await this.prepareSession({ provider: lead.provider, cwd: intake.folder, mode: 'read-only', role: 'coordinator',
        authMode: 'subscription', name: `${project.name} ${seatName(project, 'lead')}`, model: lead.model, effort: lead.effort });
    } catch (error) {
      // 접수 때는 되던 폴더가 지금 규칙으로는 작업 폴더가 아닐 수 있다: 이유를 그대로 보이고 어떻게 하면 되는지 덧붙인다.
      if (/작업 폴더로 쓸 수 없습니다/.test(error.message)) {
        const msg = m('srverrors.rebind.folderRefused', error.msg ?? error.message);
        error.message = String(msg);
        error.msg = msg;
      }
      throw error;
    }
    return this.store.transaction(() => {
      const current = this.store.get('projects', project.id);
      check(current && JSON.stringify(current.intake) === snapshot && !hasIntakeRound(this, project.id)
        && !this.intakeLeadClaims?.has(current.intake.lead?.sessionId), m('srverrors.intake.changedRecheck'), 409);
      if (reuse) {
        const fresh = this.store.get('sessions', reuse.id);
        check(fresh && JSON.stringify(fresh) === JSON.stringify(reuse) && this.intakeSessionFree(fresh)
          && !sessionUsageBlockers(this, fresh, { projectId: project.id, includeOwner: true, excludeProject: true }).length,
        m('srverrors.rebind.leadChanged'), 409);
      } else {
        session.createdFor = project.id;
        this.store.put('sessions', session);
        this.store.event('session.created', { sessionId: session.id }, this.now());
      }
      const from = current.intake.lead;
      current.intake.lead = { provider: lead.provider, model: lead.model, effort: lead.effort, sessionId: session.id };
      if (current.roles) Object.assign(current.roles, { lead: { provider: lead.provider, model: lead.model ?? null, effort: lead.effort ?? null },
        leadSessionId: session.id });
      (current.roleChanges ||= []).push({ at: this.now(), intake: true, from, to: current.intake.lead, note: request.note });
      this.store.put('projects', current);
      this.store.event('project.role_changed', { projectId: project.id, intake: true }, this.now());
      return current;
    });
  },
  // 역할 바꾸기가 끝나면 project.roles(접수에서 정한 구성)를 새 값으로 맞춘다: 총괄(공급자·모델과 새 세션), 실행(고른 세션의 공급자·모델), 리뷰.
  syncProjectRoles(project, change) {
    if (!project.roles) return;
    const request = change.request, first = this.store.get('runs', change.runIds[0]);
    const spec = session => ({ provider: session.provider, model: session.model ?? null, effort: session.effort ?? null });
    if (request.lead) Object.assign(project.roles,
      { lead: { provider: request.lead.provider, model: request.lead.model ?? null, effort: request.lead.effort ?? null },
      ...(first && this.store.get('sessions',this.decisionSession(first))?.ownership!=='exclusive' ? { leadSessionId: this.decisionSession(first) } : {}) });
    if(request.lead&&first&&this.store.get('sessions',this.decisionSession(first))?.ownership==='exclusive') {
      delete project.roles.leadSessionId;
      if(project.roles.preset==='pair') delete project.roles.reviewerSessionId;
    }
    if (request.worker) {
      const worker = this.store.get('sessions', request.worker.sessionId);
      if (worker) {
        project.roles.worker = spec(worker);
        if (project.roles.preset === 'pair') project.roles.agentSessionId = worker.id;
      }
    }
    if (first?.coordinatorId && this.store.get('sessions',first.coordinatorId)?.ownership!=='exclusive') {
      project.roles.leadSessionId = first.coordinatorId;
      if (project.roles.preset === 'pair') project.roles.reviewerSessionId = first.coordinatorId;      // 리뷰를 따로 더한 팀의 옛 두 명 목표는 리뷰 자리를 가져가지 않는다
      project.intake.lead = { ...project.roles.lead, sessionId: first.coordinatorId };
    }
    if (request.reviewer && project.roles.reviewer) project.roles.reviewer = { provider: request.reviewer.provider, model: request.reviewer.model ?? null,
      effort: request.reviewer.effort ?? null };
  },
  // 목표 하나의 세션 연결을 바꾼다. 이미 바꿨으면(재시작 뒤 다시 불림) 건너뛴다. 기존 검사(총괄 ≠ 실행, 리뷰 읽기 전용, app-server 총괄 불가)를 그대로 쓴다.
  async rebindRun(projectId, key) {
    const project = this.store.get('projects', projectId), change = project.roleChange, request = change.request;
    let run = this.store.get('runs', key);
    if (!run || executionEnded(run.status) || run.handoff?.changeId !== change.id || run.handoff.to) return run;
    if (run.coordinatorId) return this.rebindPairRun(project, run, change);
    const folder = run.cwd, worker = request.worker ? this.session(request.worker.sessionId) : run.workerId ? this.store.get('sessions', run.workerId) : null;
    const leadFlag = Boolean(worker);
    let sessionId = run.sessionId, reviewerId = run.reviewerId;
    if (request.lead) {
      const exclude = [...(worker ? [worker.id] : []), ...(run.reviewerId ? [run.reviewerId] : [])];
      // 작업이 실행에게 가는 목표의 총괄은 읽기 전용이다.
      const made = await this.quickAgentFor(request.lead.provider, folder, folder, exclude,
        { lead: leadFlag && Boolean(run.requiresReservation), model: request.lead.model, effort: request.lead.effort, matchModel: true });
      sessionId = made.session.id;
      if (made.created) markGoalOwned(this,made.session,projectId,run.id,change.id,'lead');
    }
    if (request.reviewer) {
      check(run.reviewerId, m('srverrors.rebind.noReviewer'), 409);
      const made = await this.quickReviewerFor(request.reviewer.provider, folder, folder, [sessionId, ...(worker ? [worker.id] : [])],
        { model: request.reviewer.model, effort: request.reviewer.effort, matchModel: true });
      reviewerId = made.session.id;
      if (made.created) markGoalOwned(this,made.session,projectId,run.id,change.id,'reviewer');
    }
    check(sessionId !== (worker?.id || null) && sessionId !== reviewerId, m('srverrors.rebind.distinct'), 409);
    this.store.transaction(() => {
      run = this.run(key);
      const before = this.workSession(run), leadBefore = run.sessionId;
      run.sessionId = sessionId;
      run.reviewerId = reviewerId;
      if (worker) Object.assign(run, { workerId: worker.id, workerNativeId: worker.nativeId || null, workerHostId: worker.appHostId || null });
      const target = this.workSession(run), toSession = this.session(target);
      const elapsedMs = run.startedAt === null ? 0 : this.elapsed(run);
      const to = { sessionId: target, name: toSession.name, provider: toSession.provider, model: toSession.model || null };
      // 인계 메모를 받을 세션: 작업이 가는 세션과, 총괄이 바뀌었다면 새 총괄(협업 목표의 총괄 결정 검토 요청도 같은 메모를 받는다)
      const pendingFor = [...new Set([...(target !== before ? [target] : []), ...(sessionId !== leadBefore ? [sessionId] : [])])];
      run.handoff = { ...run.handoff, to, pendingFor,
        brief: handoffBrief({ project, run, from: run.handoff.from, to, note: run.handoff.note, leadSummary: run.handoff.leadSummary, elapsedMs,
          at: this.now() }) };
      this.store.put('runs', run);
      this.store.event('run.rebound', { runId: key, sessionId, reviewerId, workerId: run.workerId || null, roleChangeId: change.id }, this.now());
    });
    return this.run(key);
  },
  async rebindPairRun(project, initial, change) {
    const request = change.request, folder = initial.cwd;
    const actor = request.worker ? this.session(request.worker.sessionId) : this.session(initial.sessionId);
    let coordinator = this.session(initial.coordinatorId);
    if (request.lead) {
      const reuse = this.store.all('sessions').find(s => s.id !== actor.id && s.role === 'coordinator'
        && !sessionUsageBlockers(this, s, { projectId: project.id, includeOwner: true, excludeProject: true }).length
        && s.mode === 'read-only' && isManagedTransport(s) && s.connection !== 'app-server' && s.cwd === folder
        && s.provider === request.lead.provider && (s.model ?? null) === (request.lead.model ?? null)
        && (s.effort ?? null) === (request.lead.effort ?? null) && this.intakeSessionFree(s));
      coordinator = reuse || await this.createSession({ ...request.lead, cwd: folder, mode: 'read-only', role: 'coordinator',
        name: `${project.name} ${seatName(project, 'lead')}`, authMode: 'subscription', language: project.language });
      if (!reuse) markGoalOwned(this,coordinator,project.id,initial.id,change.id,'coordinator');
    }
    check(actor.id !== coordinator.id && coordinator.mode === 'read-only', m('srverrors.rebind.distinctPair'), 409);
    this.assertRunAgents({ ...initial, sessionId: actor.id, reviewerId: coordinator.id, coordinatorId: coordinator.id, workerId: null });
    this.store.transaction(() => {
      const run = this.run(initial.id), before = this.workSession(run), leadBefore = this.decisionSession(run);
      Object.assign(run, { sessionId: actor.id, reviewerId: coordinator.id, coordinatorId: coordinator.id, workerId: null });
      const to = { sessionId: actor.id, name: actor.name, provider: actor.provider, model: actor.model || null };
      const pendingFor = [...new Set([...(before !== actor.id ? [actor.id] : []), ...(leadBefore !== coordinator.id ? [coordinator.id] : [])])];
      run.handoff = { ...run.handoff, to, pendingFor,
        brief: handoffBrief({ project, run, from: run.handoff.from, to, note: request.note, leadSummary: run.handoff.leadSummary,
          elapsedMs: run.startedAt === null ? 0 : this.elapsed(run), at: this.now() }) };
      this.store.put('runs', run);
      this.store.event('run.rebound', { runId: run.id, sessionId: actor.id, reviewerId: coordinator.id, coordinatorId: coordinator.id,
        workerId: null, roleChangeId: change.id }, this.now());
    });
    return this.run(initial.id);
  },
};
