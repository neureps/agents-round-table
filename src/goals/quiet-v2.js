// 방해금지 v2(docs/design/QUIET-AUTONOMY-V2.md §6): 켜기 = 위임. 상태는 project.quietMode 하나다.
//   { enabled, policyRevision, startedAt, endedAt, state: running|idle|stopped_by_user, idleReason, generation }
// 대신 결정은 quiet/delegate/, 복구·보호 조건은 quiet/(tick·recovery·guards), 반드시 멈출 일 검사는 quiet-policy.js·hard-stop.js가 한다. project.quietMode는 quiet/state.js만 쓴다.
// 옛(v1) 모양의 저장 데이터는 옮기지 않고 꺼진 것으로 읽는다.
import { statSync } from 'node:fs';
import { check, Fault } from '../core/util.js';
import { quietEnforcementKind, APP_SESSION_MSG } from './quiet-session-kind.js';
import { active, reserving, executionEnded } from './states.js';
import { QUIET_ITEM_LABEL, QUIET_STAGE_LABEL } from '../../public/shared/quiet-labels.js';
import { m } from '../../public/i18n/index.js';
import { goalsFinished } from '../../public/shared/seat-state.js';
import { transition } from './run-state.js';
import { QUIET_STATES, validShape, quietEnabled, quietRunning, syncQuietStopState, setQuietOn, setQuietOff, setQuietLegacyOff } from './quiet/state.js';
import { recordMsg, msgFields, seatPart, sendBlockPart } from './quiet/labels.js';
export { QUIET_STATES, quietEnabled, quietRunning, syncQuietStopState };      // 다른 모듈과 시험이 여기서 가져온다(정의는 quiet/state.js)

// 방해금지가 목표를 사람이 확인할 때까지 두는 상태(복구 한도·반드시 멈출 일 등으로 가드와 정책이 만든다).
export const GOAL_HARD_STATES = Object.freeze(['stopped_hard', 'skipped']);

// 끄면서 중단한 기록의 항목·단계 이름: 화면 이름 표(public/shared/quiet-labels.js)와 같은 카탈로그 키를 쓴다.
const itemPart = kind => (Object.hasOwn(QUIET_ITEM_LABEL, kind) ? m(`quiet.item.${kind}`) : m('srvquiet.word.decision'));
const stagePart = (stage, round) => (stage === 'review' ? m('quiet.stage.review', Number(round) || 1) : m(`quiet.stage.${Object.hasOwn(QUIET_STAGE_LABEL, stage) ? stage : 'other'}`));
const projectOfRun = (engine, run) => run?.projectId ? engine.store.get('projects', run.projectId) : null;

// 방해금지 중에는 목표별 시간·메시지·반복 한도가 없다(사용자가 끌 때 끝난다). 꺼져 있으면 일반 한도 그대로다.
export const quietLimitsExempt = (engine, run) => quietRunning(projectOfRun(engine, run));
export function runTimeReached(engine, run) {
  if (quietLimitsExempt(engine, run)) return false;
  return engine.elapsed(run) >= run.limits.durationMs;
}
export const messagesReached = (engine, run) => !quietLimitsExempt(engine, run) && run.messages >= run.limits.messages;

// 방해금지를 끄면 목표별 한도가 다시 적용된다. 밤새 쌓인 사용량이 이미 한도를 넘었으면 곧바로 「한도 도달」로 멈추므로, 넘은 한도만 지금 사용량 + 기본 여유(60분·10회차·30건)로 올린다(사용자가 끈 것이 멈춤의 이유가 되면 안 된다).
const ALLOWANCE = { durationMs: 60 * 60000, iterations: 10, messages: 30 };
export function allowAfterQuietOff(engine, projectId) {
  let raised = 0;
  for (const peeked of engine.store.peekWhere('runs', 'projectId', projectId)) {
    if (peeked.startedAt == null || executionEnded(peeked.status) || !peeked.limits) continue;
    const used = { durationMs: engine.elapsed(peeked), iterations: peeked.iteration || 0, messages: peeked.messages || 0 };
    const over = Object.keys(ALLOWANCE).filter(key => Number.isFinite(peeked.limits[key]) && used[key] >= peeked.limits[key]);
    if (!over.length) continue;
    const run = engine.store.get('runs', peeked.id), limits = { ...run.limits };
    for (const key of over) limits[key] = key === 'durationMs' ? Math.min(1440 * 60000, used[key] + ALLOWANCE[key]) : Math.min(key === 'iterations' ? 100 : 300, used[key] + ALLOWANCE[key]);
    run.limits = limits;engine.store.put('runs', run);raised++;
    engine.store.event('run.limits_raised_quiet_off', { runId: run.id, version: run.version, fields: over }, engine.now());
  }
  return raised;
}

const releasedByCleanup = (engine, sessionId) => engine.store.all('meta').some(row => row.kind === 'goal-cleanup' && row.results?.[sessionId]?.status === 'removed');
// 켜기 전제조건: 정책 revision ≥ 1, 작업 폴더 존재, 총괄·실행·리뷰가 서로 다른 세 세션으로 연결(총괄·리뷰는 읽기 전용).
export function quietMissing(engine, project) {
  const missing = [];
  const policy = project?.autonomyPolicy;
  if (!policy || !Number.isSafeInteger(policy.revision) || policy.revision < 1)
    missing.push({ field: 'autonomyPolicy', ...msgFields('reason', m('srvquiet.missing.policy')) });
  const folder = policy?.folder || project?.intake?.folder || '';
  let folderOk = false;
  try { folderOk = Boolean(folder) && statSync(folder).isDirectory(); } catch { folderOk = false; }
  if (!folderOk) missing.push({ field: 'folder', ...msgFields('reason', m('srvquiet.missing.folder')) });
  const roles = project?.roles || {};
  const pair = roles.preset === 'pair', lead = roles.preset === 'lead';
  const seats = [['lead', roles.leadSessionId, true], ['worker', roles.workerSessionId || roles.agentSessionId, lead && Boolean(roles.worker?.provider)],
    ['reviewer', pair ? null : roles.reviewerSessionId, lead && Boolean(roles.reviewer?.provider)]];
  const sessions = [], idle = goalsFinished(engine.store.peekWhere('runs', 'projectId', project?.id ?? ''));
  for (const [key, id, set] of seats) {
    // 두 명 팀의 실행도 역할 설정이 있으면 다음 목표를 시작할 때 만들어진다.
    const configured = set || Boolean(pair && key === 'worker' && roles.worker?.provider);
    const session = id ? engine.store.get('sessions', id) : null;
    if (!session) {
      // 실행·리뷰 세션은 첫 목표를 시작할 때 역할 설정대로 만들어진다(리뷰는 읽기 전용). 아직 만들어지지 않았고 설정이 있으면 켤 수 있다. 연결이 끊긴 흔적(id만 남음)은 부족으로 본다.
      if (!id && configured && key !== 'lead') continue;
      // 끝난 목표를 정리하며 놓아준 실행·리뷰는 고장이 아니다: 다음 목표를 시작할 때 다시 만들어지므로 부족으로 보지 않는다(연결이 끊긴 것은 세션이 남아 있다).
      // 정리 기록이 없는 옛 데이터는 끝난 목표만 있고 진행·대기 목표가 없으면 놓아준 것으로 본다(좌석 카드와 같은 판단, public/shared/seat-state.js).
      if (id && key !== 'lead' && configured && (idle || releasedByCleanup(engine, id))) continue;
      missing.push({ field: `roles.${key}`, ...msgFields('reason', key === 'reviewer' && pair ? m('srvquiet.missing.pairReviewer') : m('srvquiet.missing.role', seatPart(key))) });
      continue;
    }
    sessions.push(session);
    if (quietEnforcementKind(session) === 'human-app') missing.push({ field: `roles.${key}`, ...msgFields('reason', APP_SESSION_MSG) });
    if (key !== 'worker' && session.mode !== 'read-only') missing.push({ field: `roles.${key}`, ...msgFields('reason', m('srvquiet.missing.readOnly', seatPart(key))) });
  }
  if (sessions.length === 3 && new Set(sessions.map(s => s.id)).size !== 3)
    missing.push({ field: 'roles.distinct', ...msgFields('reason', m('srvquiet.missing.distinct')) });
  return missing;
}


export const quietV2 = {
  // 발송 직전 검사가 claim 시점에 전달을 취소했을 때: 목표가 waiting_result 등에 영원히 머물지 않게 재개 가능한 paused로 옮기고, 예약을 풀고, 이벤트를 남긴다.
  // 목표를 멈춘 상태(paused·skipped·stopped_hard)로 옮기는 공통 정리: 시간 멈춤, 복구 표식 해제, 대기 허가 거절, 대기 전달 취소, 예약 취소.
  settleRunQuiet(run, status, reason) {
    this.openPause(run);
    run.restartRecovery = null;run.recoveryDeliveryId = null;
    transition(run, status);
    Object.assign(run, msgFields('reason', reason));
    this.approvals.declineRun(run.id, 'paused');
    this.cancelQueued(run.id);
    this.cancelUnexposedMailbox(run);
    if (reserving(run)) this.resources?.cancel(run);
    this.store.put('runs', run);
  },
  holdRunForSendBlock(runId, deliveryId, reason) {
    const run = this.store.get('runs', runId);
    if (!run || !active.has(run.status)) return false;
    this.settleRunQuiet(run, 'paused', m('srvquiet.run.resumable', sendBlockPart(reason)));
    this.store.event('run.send_blocked', { runId, deliveryId, reason }, this.now());
    return true;
  },
  quietPrerequisites(projectId) {
    const project = this.store.get('projects', projectId);
    check(project, m('srvquiet.error.noProject'), 404);
    return quietMissing(this, project);
  },
  // 켜기·끄기(공개 주소에서도 된다). 켜면 정책 revision을 고정하고 generation을 올리며 autopilot을 auto로 둔다. 끄면 endedAt을 남기고 generation을 올린다.
  setProjectQuietMode(projectId, enabled) {
    check(typeof enabled === 'boolean', m('srvquiet.error.quietState'));
    const result = this.store.transaction(() => {
      const first = this.store.get('projects', projectId);
      check(first, m('srvquiet.error.noProject'), 404);
      if (quietEnabled(first) === enabled) return first.quietMode;
      const generation = (Number.isSafeInteger(first.quietMode?.generation) ? first.quietMode.generation : 0) + 1;
      if (enabled) {
        check(first.intake && first.intake.status !== 'setup', m('srvquiet.error.quietIntake'), 400);
        const missing = quietMissing(this, first);
        if (missing.length) throw new Fault(m('srvquiet.error.quietMissing'), 400, { missing });
        const priorMode = first.autopilot?.mode === 'auto' ? 'auto' : 'step';
        if (priorMode !== 'auto') this.setAutopilotMode(projectId, 'auto', { by: 'quiet' });
        const project = this.store.get('projects', projectId);
        setQuietOn(project, { policyRevision: project.autonomyPolicy.revision, startedAt: this.now(), generation, priorAutopilotMode: priorMode });
        syncQuietStopState(project);      // 켜기 전에 멈춰 있던 자동 진행은 그 종류대로(사용자 중지는 stopped_by_user, 시스템 멈춤은 idle) 반영한다
        this.store.put('projects', project);
        this.store.event('project.quiet_mode_changed', { projectId, enabled: true, generation }, this.now());
        return project.quietMode;
      }
      const prior = first.quietMode?.priorAutopilotMode, period = { generation: first.quietMode.generation, startedAt: first.quietMode.startedAt, endedAt: this.now() };
      // 끄는 순간 처리 중이던 대신 결정(제안 승인 등)은 버려진다: 기록에 「사용자가 끄면서 중단」으로 남기고 사용자 몫으로 둔다(다시 켜면 새 기간이라 처음부터 다시 한다).
      const aborted = first.quietLoop?.itemId ? first.quietLoop : null;
      // 적용 단계(apply, 또는 지금 적용 중)였다면 — final은 아직 적용 전이라 중단으로 기록한다 — 중단됐다고 단정하지 않는다: 이미 적용됐을 수 있으므로 확인하라고만 적고 다시 진행할 것으로 올리지 않는다.
      const applying = aborted && (aborted.stage === 'apply' || this.quietLoopApplying?.has(projectId)), stage = aborted ? stagePart(aborted.stage, aborted.round) : '';
      if (aborted && this.recordQuietDecision(projectId, { kind: 'skipped', decidedBy: 'system', followUp: applying ? 'none' : 'resume', quietGeneration: period.generation, goalTitle: aborted.title || '', runId: aborted.runId || undefined,
        summary: applying ? recordMsg.offApplying(itemPart(aborted.kind), stage) : recordMsg.offInterrupted(itemPart(aborted.kind), stage), rationale: '', review: [], evidence: [] }))
        first.quietRecord = this.store.get('projects', projectId).quietRecord;      // 기록이 올린 미처리 개수를 이 사본에 반영한다
      delete first.quietLoop;
      // 끄면 state도 정리한다(enabled:false인데 running으로 남지 않게): 꺼진 모양은 stopped_by_user다.
      setQuietOff(first, { endedAt: this.now(), generation });
      this.store.put('projects', first);
      allowAfterQuietOff(this, projectId);      // 밤새 쌓인 사용량이 한도를 넘었어도 끄는 순간 멈추지 않게 한다
      this.chatBundleRequest?.(projectId, 'quiet_end', { generation: period.generation });      // 끝나는 순간 밤사이 쌓인 사용자 몫을 대화 창에 묶어 쓰게 한다(C6)
      this.writeQuietSummary(projectId, period.generation, period);      // 끄는 순간 이번 기간의 요약 카드를 기록에서 결정적으로 만든다
      if (prior === 'step' && first.autopilot?.mode === 'auto') this.setAutopilotMode(projectId, 'step', { by: 'quiet' });
      this.store.event('project.quiet_mode_changed', { projectId, enabled: false, generation }, this.now());
      return this.store.get('projects', projectId).quietMode;
    });
    if (!enabled) this.quietAbortJobs?.(projectId);      // 가드가 모델에 묻던 요청도 끊는다(D17)
    if (!enabled) this.quietLoopStop?.(projectId);      // 끄면 진행 중인 대신 결정은 버리고 항목은 사용자 몫으로 남긴다
    if (enabled) for (const run of this.store.all('runs')) if (run.projectId === projectId) this.approvals?.declineRun(run.id, 'quiet-mode');
    return result;
  },
  normalizeLegacyQuietModes() { return normalizeLegacyQuietModes(this.store); }
};

// 서버가 올라올 때 한 번(store.recover): 옛 모양의 방해금지 데이터는 옮기지 않고 꺼진 것으로 둔다. v2 데이터는 그대로 이어 간다(재시작으로 꺼지지 않는다).
export function normalizeLegacyQuietModes(store) {
  let changed = 0;
  for (const project of store.all('projects')) {
    const q = project.quietMode;
    const v2Disabled = q && q.enabled === false && QUIET_STATES.includes(q.state) && 'policyRevision' in q;
    if (!q || validShape(q) || v2Disabled) continue;
    setQuietLegacyOff(project, Number.isSafeInteger(q.generation) ? q.generation : 0);
    store.put('projects', project);
    changed++;
  }
  return changed;
}
