// 자동 진행의 반복: tick마다 다음 한 걸음, 실패·예산·밤 처리.
import { executionEnded } from '../states.js';
import { syncQuietStopState } from '../quiet-v2.js';
import { usageDeliveries } from '../../core/delivery-queries.js';
import { requiredProposalsOpen, SPEC_FIELDS } from '../intake.js';
import { trimTo } from '../../core/text.js';
import { defaultBudgetExempt, resumesAskAfterRestart } from '../quiet/run-policy.js';
import { AUTOPILOT, appTransient, autopilotStage, effectiveAuto } from './common.js';
import { isLegacyMinuteBudgetStop } from '../../core/reason-codes.js';
import { m, isMsg } from '../../../public/i18n/index.js';
import { errorValue, list, msgFields } from '../quiet/labels.js';
import { autoStartHeld } from '../run-lifecycle.js';

// 다음에 할 일을 정하지 못해 선 멈춤: 사람이 계획을 승인하면 그것이 답이므로 이어 간다(결함 90). 사용자 직접 중지·예산·연속 실패 멈춤은 그대로 둔다.
const PLAN_RESUMES = new Set(['stopped-by-repeat', 'waiting-stopped-goal', 'next-goals:empty']);

// 저장하는 문장은 200자로 자른다(키가 있으면 옆에 남긴다: 화면은 문장과 맞을 때만 쓴다).
const trimmed = (field, value) => ({ [field]: trimTo(value, 200), ...(isMsg(value) ? { [`${field}Msg`]: value } : {}) });
const specField = key => (Object.hasOwn(SPEC_FIELDS, key) ? m(`srvquiet.specField.${key}`) : String(SPEC_FIELDS[key] ?? ''));
// 자동 진행 예산에 닿았으면 그 이유(키), 아니면 null. autoBudgetReached는 같은 판정의 문장을 돌려준다.
export function budgetReached(engine, ap, project = null) {
  if (defaultBudgetExempt(project)) return null;      // 방해금지 중에는 자동 진행 기본 예산(5/3/360)을 적용하지 않는다
  const budget = ap.budget, base = ap.budgetBase || { goals: 0, at: 0 };
  if (!budget) return null;
  if (budget.rounds && (ap.autoRounds || 0) - (base.rounds || 0) >= budget.rounds) return m('srvquiet.auto.budgetRounds', budget.rounds);
  if (budget.goals && (ap.started || 0) - base.goals >= budget.goals) return m('srvquiet.auto.budgetGoals', budget.goals);
  if (budget.minutes && engine.projectWorkMinutes(project?.id, base.at) >= budget.minutes) return m('srvquiet.auto.budgetMinutes', budget.minutes);
  return null;
}

export const autopilotLoop = {
  // 진척 표식(결함 64): 목표 수·끝난 목표 수·총괄에게 보낸 사용자 대화 수. 새 목표가 생기거나 끝나거나 사용자가 새 대화를 보내면 값이 달라진다.
  askProgressMark(projectId) {
    const runs = this.store.peekAll('runs').filter(r => r.projectId === projectId);
    const chats = this.store.where('deliveries', 'projectId', projectId).filter(d => d.kind === 'user_chat' && d.targetRole === 'coordinator').length;
    return `${runs.length}.${runs.filter(r => executionEnded(r.status)).length}.${chats}`;
  },
  // 기록: 무엇을 자동으로 했는지만(값은 남기지 않는다). project.autopilot.log(최근 50개)와 이벤트 project.auto_step.
  autoNote(project, step, by = 'auto') {
    const ap = project.autopilot;
    ap.steps = (ap.steps || 0) + (by === 'auto' ? 1 : 0);
    const entry = { at: this.now(), step, by };
    if (step === 'ask-next' || step.startsWith('next-goals:')) entry.m = this.askProgressMark(project.id);      // 「같은 결과 연속」은 그 사이에 진척이 없을 때만 센다(결함 64)
    ap.log = [...(ap.log || []), entry].slice(-AUTOPILOT.logKeep);
    this.store.event('project.auto_step', { projectId: project.id, step, by }, this.now());
    this.recordAuto(project, step, by);      // 결정 기록 파일에도 한 줄(WO-15)
  },
  // tick이 부른다: auto 프로젝트마다 다음 한 걸음. 오류는 그 프로젝트를 멈추고 이유를 남긴다.
  // 분 예산 멈춤이 시계 시간으로 센 옛 규칙(rule 표시 없음)에서 생긴 것이면 한 번만 실제 작업 시간으로 다시 판정한다: 예산 안이면 멈춤을 풀고, 아니면 새 규칙의 멈춤으로 표시한다. 풀면 true.
  rejudgeLegacyBudgetStop(project) {
    const ap = project.autopilot, stopped = ap?.stopped;
    if (!stopped || stopped.rule === 'work-time' || !isLegacyMinuteBudgetStop(stopped.reason)) return false;
    const fresh = this.store.get('projects', project.id), freshAp = fresh.autopilot, minutes = freshAp.budget?.minutes, base = freshAp.budgetBase || { at: 0 };
    const spent = this.projectWorkMinutes(project.id, base.at);
    if (minutes && spent >= minutes) { freshAp.stopped.rule = 'work-time';this.store.put('projects', fresh);return false; }
    delete freshAp.stopped;
    syncQuietStopState(fresh);
    this.autoNote(fresh, 'budget-rejudged');
    this.store.put('projects', fresh);
    return true;
  },
  autopilotTick() {
    if (this.draining || this.closed) return;
    // 공유 행(peek)으로 판단하고, 바꿔야 할 때만 최신 복사(get)를 고쳐 쓴다(한가한 tick이 프로젝트 행 전체를 해석하지 않게, 구조 개선 6번).
    for (const peeked of this.store.peekWhere('projects','autopilot.mode','auto')) {
      let project = peeked;
      const probe = { quietMode: peeked.quietMode && { ...peeked.quietMode }, autopilot: peeked.autopilot };
      if (syncQuietStopState(probe)) { project = this.store.get('projects', peeked.id);syncQuietStopState(project);this.store.put('projects', project); }      // 사용자 중지 latch와 방해금지 state를 맞춘다
      if (this.rejudgeLegacyBudgetStop(project)) project = this.store.get('projects', peeked.id);
      const ap = this.autopilotOf(project);
      if (!ap || !effectiveAuto(project) || autoStartHeld(project) || ap.stopped || !project.intake || this.autoRunning.has(project.id) || (project.quietMode?.state === 'idle' && project.quietMode.guardIdle === true)) continue;      // 쉬는 중에는 모델을 부르지 않는다(Q2-5)
      if (ap.asking) {
        const fresh = this.store.get('projects', project.id), freshAp = fresh.autopilot;
        freshAp.asking = false;
        if (!resumesAskAfterRestart(fresh)) {      // 서버가 다시 시작돼 남은 일 확인이 끊겼다: 자동으로 다시 보내지 않고 멈춘다(방해금지 중에는 멈추지 않고 다시 확인한다: 방해금지는 재시작으로 끝나지 않는다)
          freshAp.stopped = { at: this.now(), ...msgFields('reason', m('srvquiet.auto.restartStopped')), ...msgFields('hint', m('srvquiet.auto.recheckHint')) };
          this.store.put('projects', fresh);
          continue;
        }
        this.store.put('projects', fresh);
      }
      this.autoRunning.add(project.id);
      this.autoAdvance(project.id).catch(error => this.autopilotFail(project.id, error)).finally(() => { this.autoRunning.delete(project.id); this.drainProjectChatQueue(); });
    }
  },
  // 저장된 프로젝트에 자동 단계 하나를 기록한다.
  autoStep(projectId, step) {
    const project = this.store.get('projects', projectId);
    this.autoNote(project, step);
    this.store.put('projects', project);
  },
  autopilotFail(projectId, error) {
    try {
      if (error?.startBusy || appTransient(error)) return;      // 다른 시작과 겹친 것·앱 쪽 일시 상태(재시작 표식 등)는 실패가 아니다: 다음 걸음에 다시 본다
      const project = this.store.get('projects', projectId), ap = this.autopilotOf(project);
      if (!ap || ap.stopped) return;
      ap.failures = (ap.failures || 0) + 1;
      if (ap.failures >= AUTOPILOT.maxFailures) {
        const cause = errorValue(error), shown = isMsg(cause) && trimTo(cause, 160) === String(cause) ? cause : trimTo(error?.message, 160);
        ap.stopped = { at: this.now(), ...msgFields('reason', m('srvquiet.auto.failures', ap.failures, shown)), ...msgFields('hint', m('srvquiet.auto.resumeHint')) };
        this.autoNote(project, 'stopped-by-failures');
      }
      this.store.put('projects', project);
    } catch {
      // 기록하지 못해도 서버는 계속 돈다
    }
  },
  // 한 걸음. 어떤 걸음도 사용자의 권한이 필요한 일을 대신하지 않는다.
  async autoAdvance(projectId) {
    let project = this.syncContinuation(projectId) || this.store.get('projects', projectId);
    const ap = this.autopilotOf(project), intake = project?.intake;
    if (!ap || !effectiveAuto(project) || ap.stopped || ap.done || !intake) return null;
    if (this.autopilotDefaults(ap)) this.store.put('projects', project);      // 상한이 없던 옛 프로젝트: 기본 상한을 채운다
    const runs = this.store.peekWhere('runs', 'projectId', projectId);      // 읽기만 한다(공유 조회, 결함 67)
    const sync = () => {      // 화면에 보일 단계·다음 개입 지점·누적 호출 수와 사용량을 최신으로(바뀐 때만 쓴다)
      const fresh = this.store.get('projects', projectId), view = autopilotStage(fresh, runs), totals = this.autopilotTotals(fresh, runs);
      if (!fresh.autopilot || !view) return;
      if (['stage', 'next'].some(key => fresh.autopilot[key] !== view[key]) || fresh.autopilot.calls !== totals.calls
        || fresh.autopilot.tokens !== totals.tokens || JSON.stringify(fresh.autopilot.usageCoverage) !== JSON.stringify(totals.usageCoverage)) {
        Object.assign(fresh.autopilot, view, totals);
        this.store.put('projects', fresh);
      }
    };
    try {
      if (intake.status === 'waiting') return await this.autoQuestions(projectId);
      if (intake.status === 'review') {
        if (intake.complete !== true) {      // 총괄이 완료 신호를 주지 않았다: 사양 확정은 사람이 한다
          if (!ap.needsPerson) {
            ap.needsPerson = { index: null, ...msgFields('reason', m('srvquiet.auto.specNoSignal')) };
            this.autoNote(project, 'needs-person:spec');
            this.store.put('projects', project);
          }
          return null;
        }
        if (requiredProposalsOpen(intake).length) {      // 총괄이 제안한 필수 칸은 사람이 한 번씩 본다
          if (!ap.needsPerson) {
            ap.needsPerson = { index: null, ...msgFields('reason', m('srvquiet.auto.requiredFields', list('comma', requiredProposalsOpen(intake).map(specField)))) };
            this.autoNote(project, 'needs-person:spec');
            this.store.put('projects', project);
          }
          return null;
        }
        this.autoNote(project, 'confirm-spec');
        this.store.put('projects', project);
        return await this.confirmIntake(projectId);
      }
      if (intake.status === 'confirmed') return await this.autoGoals(projectId, runs);
      return null;
    } finally {
      sync();
    }
  },
  // 이 프로젝트의 모델 호출 수와 토큰 합계: 총괄 세션의 전달(접수 회차·제안·첫 목표 요청·남은 일 확인)과 목표별 전달. 사용량 모양은 공급자마다 달라 토큰 값만 더한다.
  autopilotTotals(project, runs) {
    const runIds=runs.filter(run=>run.projectId===project.id).map(run=>run.id);
    const runSet=new Set(runIds), seen=new Set();
    const list=usageDeliveries(this.store,project.id,runIds).filter(d=>{
      const owned=d.projectId===project.id && (!d.runId || runSet.has(d.runId))
        || !d.projectId && d.runId && runSet.has(d.runId);
      if(!owned || seen.has(d.id))return false;seen.add(d.id);return true;
    });
    const relevant=list.filter(d=>!['queued','not_sent','waiting_for_binding'].includes(d.status)
      && d.dispatchStatus!=='not_sent'
      && (d.status!=='cancelled'||Boolean(d.dispatchStatus||d.modelDispatchIntentAt)));
    const coverage={measured:0,partial:0,unknown:0};let tokens=0;
    for(const d of relevant){
      const u=d.usageEvidence;
      if(!u||!['turn','delivery'].includes(u.scope)){coverage.unknown++;continue;}
      if(u.status==='measured'&&Number.isSafeInteger(u.total)&&u.total>=0){coverage.measured++;tokens+=u.total;}
      else if(u.status==='partial')coverage.partial++;
      else coverage.unknown++;
    }
    return { calls:relevant.length, tokens, usageCoverage:coverage };

  },
  // 프로젝트 시간 예산이 세는 시간(사용자 결정 2026-11-26): 에이전트가 실제로 일한 구간(전달이 만들어져 끝날 때까지, 겹치면 한 번만)이다. 사용자 대기·밤사이 쉼은 넣지 않는다.
  // 프로젝트 id를 모르면(예전 호출) 벽시계 경과로 센다.
  projectWorkMinutes(projectId, since) {
    const now = this.now();
    if (!projectId) return (now - since) / 60000;
    const all = new Map(this.store.peekWhere('deliveries', 'projectId', projectId).map(d => [d.id, d]));
    for (const run of this.store.peekWhere('runs', 'projectId', projectId)) for (const d of this.store.peekWhere('deliveries', 'runId', run.id)) all.set(d.id, d);      // 작업·리뷰·결정 전달은 목표(run)로 묶인다
    const spans = [...all.values()].filter(d => d.status !== 'queued' && d.status !== 'cancelled' && Number.isFinite(d.createdAt))
      .map(d => [Math.max(since, d.createdAt), Math.min(now, Number.isFinite(d.finishedAt) ? d.finishedAt : now)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    let total = 0, end = -Infinity;
    for (const [a, b] of spans) { if (b <= end) continue;total += b - Math.max(a, end);end = b; }
    return total / 60000;
  },
  autoBudgetReached(ap,project=null) {
    const reached = budgetReached(this, ap, project);
    return reached && String(reached);
  },
  autoStopNow(project, reason, step, hint = m('srvquiet.auto.resumeHint'), extra = {}) {
    project.autopilot.stopped = { at: this.now(), ...trimmed('reason', reason), ...trimmed('hint', hint), ...(step === 'stopped-by-budget' ? { rule: 'work-time' } : {}), ...(PLAN_RESUMES.has(step) ? { planResumes: true } : {}), ...extra };      // rule: 분 예산을 실제 작업 시간으로 센 멈춤(그 전의 멈춤은 시계 시간으로 센 것이라 한 번 다시 판정한다)
    syncQuietStopState(project);
    this.autoNote(project, step);
    this.store.put('projects', project);
    return null;
  },
};
