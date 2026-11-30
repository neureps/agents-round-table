// 역할 바꾸기의 단계 진행과 인계 요약.
import { requestedModel } from '../../agents/model-evidence.js';
import { id } from '../../core/util.js';
import { prepareMemoryDelivery } from '../../memory/context.js';
import { ACTIVE, clip } from './common.js';
import { m } from '../../../public/i18n/index.js';
import { projectText } from '../../core/reply-language.js';

const SUMMARY_MS = 60000;

export const roleChangeAdvance = {
  // 다음 단계로 갈 수 있으면 간다(요청 직후·tick·마무리 완료 때 부른다). 모델을 부르는 단계(떠나는 총괄의 정리)는 비동기 job 하나로만 돈다.
  async advanceRoleChange(projectId) {
    if (this.roleJobs.has(projectId)) return this.roleJobs.get(projectId);
    const job = this.advanceRoleChangeNow(projectId).catch(error => this.roleChangeFail(projectId, error.message, error.msg))
      .finally(() => this.roleJobs.delete(projectId));
    this.roleJobs.set(projectId, job);
    return job;
  },
  async advanceRoleChangeNow(projectId) {
    let project = this.store.get('projects', projectId), change = project?.roleChange;
    if (!change || !ACTIVE.has(change.status)) return project;
    const runs = change.runIds.map(key => this.store.get('runs', key)).filter(Boolean);
    if (change.status === 'finishing') {
      const busy = runs.filter(r => r.status === 'pausing');
      const unsure = runs.filter(r => this.store.where('deliveries', 'runId', r.id).some(d => d.status === 'uncertain' && d.kind !== 'handoff_summary'));
      if (busy.length || unsure.length) {
        const reasonMsg = busy.length ? m('srverrors.roleChange.finishingWork', busy.length)
          : m('srverrors.roleChange.unsure', unsure.length);
        const reason = String(reasonMsg);
        if (change.reason !== reason) this.roleChangeUpdate(projectId, { reason, reasonMsg });
        return this.store.get('projects', projectId);
      }
      change = this.roleChangeUpdate(projectId, { status: 'saving', reason: null });
    }
    if (change.status === 'saving') {
      await this.roleChangeSummary(projectId);
      project = this.store.get('projects', projectId);
      change = project.roleChange;
      this.store.transaction(() => {
        for (const run of change.runIds.map(key => this.store.get('runs', key)).filter(Boolean)) {
          if (run.handoff?.changeId === change.id) continue;
          const from = this.store.get('sessions', this.workSession(run));
          const was = from ? { sessionId: from.id, name: from.name, provider: from.provider, model: from.model || null } : null;
          run.handoff = { changeId: change.id, at: this.now(), from: was,
            to: null, pendingFor: [], note: change.request.note, leadSummary: change.leadSummary, brief: null };
          this.store.put('runs', run);
        }
      });
      change = this.roleChangeUpdate(projectId, { status: 'rebinding' });
    }
    if (change.status === 'rebinding') {
      for (const key of change.runIds) await this.rebindRun(projectId, key);
      change = this.roleChangeUpdate(projectId, { status: 'resuming' });
    }
    if (change.status === 'resuming') {
      // 역할 바꾸기가 스스로 멈춘 목표만 다시 시작한다. 사용자가 일시정지한 프로젝트(바꾸기 전이든 도중이든)는 사용자가 재개할 때까지 그대로 둔다.
      const mine = this.store.get('projects', projectId).userPause ? [] : change.pausedRunIds ?? change.runIds;      // pausedRunIds가 없는 것은 이전 버전이 시작한 바꾸기다
      const results = mine.map(key => this.store.get('runs', key)).filter(r => r && r.projectPause && r.status === 'paused').map(run => {
        try {
          const resumed = this.resumeGoalFromProjectPause(run.id);
          return { runId: run.id, goal: run.goal, outcome: 'resumed', status: resumed.status };
        } catch (error) {
          return { runId: run.id, goal: run.goal, outcome: 'held', reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}) };
        }
      });
      project = this.store.get('projects', projectId);
      this.syncProjectRoles(project, change);      // 접수에서 정한 역할 구성도 바뀐 대로 맞춘다(이후 목표가 새 구성으로 시작한다)
      (project.roleChanges ||= []).push({ id: change.id, at: this.now(), request: change.request,
        runs: change.runIds.map(key => ({ runId: key, to: this.store.get('runs', key)?.handoff?.to || null })) });
      project.roleChange = { ...project.roleChange, status: 'done', finishedAt: this.now(), results, reason: null };
      this.store.transaction(() => {
        this.store.put('projects', project);
        this.store.event('project.role_changed', { projectId, roleChangeId: change.id, held: results.filter(r => r.outcome === 'held').length }, this.now());
      });
    }
    return this.store.get('projects', projectId);
  },
  // 떠나는 총괄에게 지금까지 한 일과 남은 일을 한 번 묻는다(사용자 결정 Q-a: 총괄을 바꿀 때만, 읽기 전용, 60초). 실패해도 진행한다.
  async roleChangeSummary(projectId) {
    let project = this.store.get('projects', projectId);
    const change = project.roleChange;
    if (change.summaryTried || !change.request.lead) return;
    this.roleChangeUpdate(projectId, { summaryTried: true });      // 재시작·실패 뒤에 다시 묻지 않는다
    const run = this.store.get('runs', change.runIds[0]), session = run && this.store.get('sessions', this.decisionSession(run));
    if (!session || this.running.has(session.id) || !['prepared', 'idle'].includes(session.state) || !session.nativeId) return;
    // 이 요청도 전달 기록으로 남긴다(사용량·메시지 수 추적, 서버가 도중에 죽으면 재시작 때 abandoned로 닫힌다). 목표의 상태 전이에는 관여하지 않는다.
    const delivery = { id: id(), runId: run.id, version: run.version, sessionId: session.id, instance: session.instance, kind: 'handoff_summary',
      body: projectText(this.store.get('projects', projectId), '[Agent Roundtable · 인계 정리] 이 프로젝트의 담당 에이전트가 바뀝니다. 작업하지 말고, 지금까지 한 일·남은 일·주의할 점을 '
        + '20줄 이내로 정리해 주세요. 파일을 고치거나 명령을 실행하거나 다른 에이전트를 만들지 마세요.',
      '[Agent Roundtable · Handoff summary] The agent responsible for this project is changing. Do not do any work; summarize in at most 20 lines what has been done so far, what is left and what to watch out for. '
        + 'Do not edit files, run commands or create other agents.'),
      status: 'running', createdAt: this.now(), attempts: [], result: null, inReplyTo: null, evaluated: true };      // 평가 대상이 아니다(재개가 저장된 결과로 오해하지 않게)
    delivery.requestedModel = requestedModel(session);
    const memorySent=prepareMemoryDelivery(this.memory,delivery,{projectId:run.projectId,runId:run.id,runVersion:run.version,purpose:'handoff'});
    this.store.transaction(() => {
      this.store.put('deliveries', delivery);
      const current = this.store.get('runs', run.id);
      current.messages += 1;
      this.store.put('runs', current);
      this.store.event('delivery.queued', { deliveryId: delivery.id, runId: run.id, kind: delivery.kind }, this.now());
    });
    const controller = new AbortController();
    const result = await this.oneShotSend({ delivery, sent: memorySent, session, controller, timeoutMs: SUMMARY_MS, running: { runId: run.id, kind: 'handoff_summary' } });      // 보냈는지 알 수 없으면 null: 불확실로 남긴다
    // 보조 요청이다: 성공이 아니면 불확실로 남기지 않고 기록만 남겨 닫는다(재개·결정함·다음 역할 바꾸기를 막지 않는다).
    this.oneShotClose(delivery, { status: result?.status === 'succeeded' ? 'succeeded' : 'abandoned', result: result?.result?.slice(0, 48000) || null,
      reason: result?.reason || (result?.status === 'succeeded' ? null
        : String(m('srverrors.roleChange.noSummary'))), ...(!result?.reason && result?.status !== 'succeeded' ? { reasonMsg: m('srverrors.roleChange.noSummary') } : {}), usage: result?.usage || null, finishedAt: this.now() }, { result, stream: false, drain: false });
    // 보냈는지·끝났는지 모르는 채 닫았으면 떠나는 총괄 세션의 턴이 아직 돌 수 있다: 세션을 불확실(unknown)로 표시해 다른 목표·리뷰·접수가
    // 곧바로 같은 대화를 쓰지 않게 한다(일반 전달이 uncertain일 때와 같은 값이다. 연결을 다시 확인하면 돌아온다).
    if (!result || result.status === 'uncertain') {
      const leaving = this.store.get('sessions', session.id);
      if (leaving && leaving.state !== 'unknown') {
        leaving.state = 'unknown';
        this.store.put('sessions', leaving);
      }
    }
    project = this.store.get('projects', projectId);
    const summary = result?.status === 'succeeded' ? clip(result.result, 4000) : null;
    this.roleChangeUpdate(projectId, { leadSummary: summary });
    this.store.event('project.handoff_summary', { projectId, status: result?.status || 'failed' }, this.now());
  },
  // 재시작·tick: 진행 중인 역할 바꾸기를 다시 평가한다(새 전달은 보내지 않는 단계만 있으므로 안전하다).
  advanceRoleChanges() {
    for (const project of this.store.peekAll('projects')) if (ACTIVE.has(project.roleChange?.status)) this.advanceRoleChange(project.id);      // 읽기만 하고 id를 넘긴다: 캐시된 행(쓰기가 없으면 다시 해석하지 않음)
  },
};
