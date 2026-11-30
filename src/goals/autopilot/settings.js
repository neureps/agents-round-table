// 자동 진행의 설정: 모드·예산, 멈춤·재개, 결정함 항목과 적용, 안전 기본값.
import { nightEnds } from './common.js';
import { executionEnded } from '../states.js';
import { syncQuietStopState } from '../quiet-v2.js';
import { check, id } from '../../core/util.js';
import { parseSafe } from '../safe-commands.js';
import { trimTo } from '../../core/text.js';
import { autopilotModeLocked } from '../quiet/run-policy.js';
import { DEFAULT_BUDGET, MODES, effectiveAuto } from './common.js';
import { actorFrom } from '../../core/actor.js';
import { m, isMsg } from '../../../public/i18n/index.js';
import { kept, msgFields } from '../quiet/labels.js';

export const autopilotSettings = {
  // 상한이 아예 없는(undefined) 옛 프로젝트에는 기본 상한을 채운다. null은 사용자가 끈 것이라 그대로 둔다. 바꿨으면 true.
  autopilotDefaults(ap) {
    if (ap.budget !== undefined) return false;
    ap.budget = { ...DEFAULT_BUDGET };
    ap.budgetBase = { goals: ap.started || 0, rounds: ap.autoRounds || 0, at: this.now() };
    return true;
  },
  autopilotOf(project) {
    return project?.autopilot && MODES.includes(project.autopilot.mode) ? project.autopilot : null;
  },
  // 프로젝트의 모드를 정한다(접수 setup이나 프로젝트 화면). step으로 바꾸면 진행 중인 모델 요청은 끝까지 가고 다음 걸음부터 자동으로 하지 않는다.
  setAutopilotMode(projectId, mode, { by = 'local' } = {}) {
    check(MODES.includes(mode), m('srvquiet.auto.mode'));
    const project = this.store.get('projects', projectId);
    check(project?.intake, m('srvquiet.auto.notIntake'), 404);
    check(mode !== 'auto' || project.roles, m('srvquiet.auto.noRoles'), 409);
    check(mode === 'auto' || !autopilotModeLocked(project), m('srvquiet.auto.modeLocked'), 409);
    project.autopilot = { steps: 0, failures: 0, log: [], stopped: null, ...(project.autopilot || {}), mode, generation: (project.autopilot?.generation || 0) + 1 };
    this.autopilotDefaults(project.autopilot);
    this.autoNote(project, `mode:${mode}`, by);
    this.store.put('projects', project);
    return project.autopilot;
  },
  // 예산: { rounds?, goals?, minutes? }. 도달하면 멈추고 「계속할까요」를 묻는다. 기본은 켜져 있고(DEFAULT_BUDGET) null이면 끈다.
  setAutopilotBudget(projectId, budget, { by = 'local' } = {}) {
    const project = this.store.get('projects', projectId), ap = this.autopilotOf(project);
    check(ap, m('srvquiet.auto.notAuto'), 404);
    check(budget === null || (budget && typeof budget === 'object'), m('srvquiet.auto.budgetValue'));
    const num = value => (value === undefined || value === null ? null : Math.floor(Number(value)));
    const clean = budget ? { rounds: num(budget.rounds), goals: num(budget.goals), minutes: num(budget.minutes) } : null;
    check(!clean || Object.values(clean).every(v => v === null || (Number.isFinite(v) && v > 0 && v <= 100000)), m('srvquiet.auto.budgetNumber'));
    check(!clean || Object.values(clean).some(v => v !== null), m('srvquiet.auto.budgetEmpty'));
    ap.budget = clean;
    ap.budgetBase = { goals: ap.started || 0, rounds: ap.autoRounds || 0, at: this.now() };
    this.autoNote(project, clean ? 'budget:on' : 'budget:off', by);
    this.store.put('projects', project);
    return ap;
  },
  // 「밤에도 진행」(프로젝트별, 기본 꺼짐): 켜면 00–07시에도 새 자동 목표를 시작한다. 켜고 끈 기록은 자동 진행 기록(log)과 결정 기록에 남는다.
  setAutopilotNightRun(projectId, enabled, { by = 'local' } = {}) {
    const project = this.store.get('projects', projectId), ap = this.autopilotOf(project);
    check(ap, m('srvquiet.auto.notAuto'), 404);
    check(typeof enabled === 'boolean', m('srvquiet.auto.onOff'));
    if ((ap.nightRun === true) === enabled) return ap;
    ap.nightRun = enabled;
    if (enabled) { ap.nightHold = false;ap.generation = (ap.generation || 0) + 0; }      // 밤 보류 표시를 풀어 다음 tick에 이어 간다
    this.autoNote(project, enabled ? 'night-run:on' : 'night-run:off', by);
    this.store.put('projects', project);
    return ap;
  },
  // 멈춘 자동 진행을 사용자가 이어 간다(연속 실패 횟수를 지우고 멈춤 표시를 없앤다).
  resumeAutopilot(projectId, { by = 'local' } = {}) {
    const project = this.store.get('projects', projectId), ap = this.autopilotOf(project);
    check(ap, m('srvquiet.auto.notAuto'), 404);
    check(ap.stopped, m('srvquiet.auto.notStopped'), 409);
    const projectRuns = new Set(this.store.all('runs').filter(r => r.projectId === projectId).map(r => r.id));
    const activeJob = [...(this.running?.values() || [])].some(job =>
      (job.projectId === projectId && !['intake', 'intake_suggest', 'intake_goals', 'user_chat'].includes(job.kind))
      || (job.runId && projectRuns.has(job.runId)));
    check(!this.startSlots?.projects?.has(projectId) && !activeJob
      && !this.store.all('deliveries').some(d => d.status === 'uncertain' && (d.projectId === projectId || projectRuns.has(d.runId))),
      m('srvquiet.auto.cleanFirst'), 409);
    ap.stopped = null;
    delete ap.stoppedByUser;
    syncQuietStopState(project);
    ap.generation = (ap.generation || 0) + 1;
    ap.failures = 0;
    ap.repeats = 0;
    // 결함 92: 반복 판정은 여기서 새로 시작한다 — 이미 끝난 목표의 짝과 직전 회신을 다시 세면 누른 직후 같은 이유로 선다(총괄에게 한 번은 다시 묻는다).
    ap.lastReplyHash = null;
    const ended = this.store.all('runs').filter(r => r.projectId === projectId && executionEnded(r.status)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).at(-1);
    if (ended) ap.seenRun = ended.id;
    if (ap.budget) ap.budgetBase = { goals: ap.started || 0, rounds: ap.autoRounds || 0, at: this.now() };      // 「계속할까요」에 예: 예산을 다시 센다
    this.autoNote(project, 'resume', by);
    this.store.put('projects', project);
    return ap;
  },
  stopAutopilot(projectId, { reason = m('srvquiet.auto.userStopped'), hint = m('srvquiet.auto.restartHint'), by = 'local', replace = false } = {}) {
    const project = this.store.get('projects', projectId), ap = this.autopilotOf(project);
    check(ap, m('srvquiet.auto.notAuto'), 404);
    if (!ap.stopped || replace) {
      ap.generation = (ap.generation || 0) + 1;
      ap.stopped = { at: this.now(), reason: trimTo(reason, 200), hint: trimTo(hint, 200), ...(isMsg(reason) ? { reasonMsg: reason } : {}), ...(isMsg(hint) ? { hintMsg: hint } : {}) };
      ap.stoppedByUser = true;      // 사용자 중지 latch: 이 함수는 사용자 요청일 때만 부른다(시스템 멈춤은 autoStopNow 등이 stopped만 켠다)
      syncQuietStopState(project);
      this.autoNote(project, 'stop', by);
      this.store.put('projects', project);
    }
    return ap;
  },
  // 결정함 항목: 예산에 닿으면 「계속할까요」, 밤 보류는 알림만(07시에 자동으로 이어진다).
  autopilotItems(project) {
    const ap = this.autopilotOf(project);
    if (!ap || !effectiveAuto(project) || !project.intake || project.intake.status === 'setup') return [];
    const base = { projectId: project.id, title: project.name, ...msgFields('who', m('srvquiet.who.autopilot')), here: true };
    if (ap.stopped?.budget && !ap.stopped.declined) {
      return [{ ...base, id: `auto:${project.id}:budget`, kind: 'autocontinue', notify: true, info: false,
        ...msgFields('summary', m('srvquiet.auto.budgetSummary', project.name, kept(ap.stopped, 'reason'))),
        ...msgFields('detail', m('srvquiet.auto.budgetDetail', kept(ap.stopped, 'reason'))),
        options: [{ id: 'continue', ...msgFields('label', m('srvquiet.auto.continue')), text: 'none', confirm: true }, { id: 'stop', ...msgFields('label', m('srvquiet.auto.stopHere')), text: 'none' }] }];
    }
    if (ap.nightHold && !ap.stopped && (ap.nightAck ?? null) !== (ap.nightHoldAt ?? 0)) {      // 알림은 울리지 않고 결정함에만 보인다. 「확인」하면 이번 보류는 사라진다.
      return [{ ...base, id: `auto:${project.id}:night:${ap.nightHoldAt ?? 0}`, kind: 'autonight', notify: false, info: false,
        ...msgFields('summary', m('srvquiet.auto.nightSummary', project.name)),
        ...msgFields('detail', m('srvquiet.auto.nightDetail')),
        options: [{ id: 'run', ...msgFields('label', m('srvquiet.auto.nightRun')), text: 'none' }, { id: 'ok', ...msgFields('label', m('srvquiet.auto.nightRest')), text: 'none' }] }];
    }
    return [];
  },
  applyAutopilotDecision(item, option, services = {}) {
    const by = actorFrom(services).channel;
    if (item.kind === 'autonight') {
      check(['run', 'ok'].includes(option), m('srvquiet.auto.checkAction'));
      const project = this.store.get('projects', item.projectId), ap = this.autopilotOf(project);
      check(ap, m('srvquiet.auto.handled'), 409);
      if (option === 'run') {
        check(!services.viaChat && !services.quietLead, m('srvquiet.auto.nightUserOnly'), 403);
        ap.nightPass = { until: nightEnds(this.now()) };ap.nightHold = false;
        this.autoNote(project, 'night-pass', by);
      } else ap.nightAck = ap.nightHoldAt ?? 0;
      this.store.put('projects', project);
      return ap;
    }
    check(item.kind === 'autocontinue' && ['continue', 'stop'].includes(option), m('srvquiet.auto.checkAction'));
    if (option === 'continue') return this.resumeAutopilot(item.projectId, { by });
    const project = this.store.get('projects', item.projectId), ap = this.autopilotOf(project);
    check(ap?.stopped, m('srvquiet.auto.handled'), 409);
    ap.stopped.declined = true;      // 멈춘 채로 둔다: 카드의 「이어서 자동 진행」으로 언제든 이어 갈 수 있다
    this.autoNote(project, 'budget-declined', by);
    this.store.put('projects', project);
    return ap;
  },
  // auto로 둘 때 안전 명령 기본 세트를 프로젝트 설정에 명시한다(WO-12d). 설정이 이미 있으면(사용자가 항목이나 전체를 끈 것 포함) 그대로 둔다.
  async autopilotSafeDefaults(projectId, { by = 'local' } = {}) {
    if (!this.dataDir || !this.store.get('projects', projectId)) return false;
    return this.withGrantsLock(projectId, async () => {
      const data = await this.readAccessGrants(projectId);
      if (data.safe !== undefined) return false;
      await this.writeAccessGrants(projectId, { ...data, safe: parseSafe(null) });
      this.store.event('project.safe_commands', { projectId, what: 'auto-default', by }, this.now());
      return true;
    });
  },
};
