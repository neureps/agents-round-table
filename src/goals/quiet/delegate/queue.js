// 대신 결정 루프의 항목 선택·잠금·진행 표시(project.quietLoop, quietLoopHandled의 유일한 쓰기).
import { id } from '../../../core/util.js';
import { LOOP_BUSY_RECORD_MS } from '../constants.js';
import { quietRunning } from '../../quiet-v2.js';
import { accessBlockedOf } from '../../quiet-classify.js';
import { short } from './prompts.js';
import { startWaiting } from '../../waiting-items.js';

export const ELIGIBLE = ['intakeround', 'intakespec', 'intakeplan', 'intakegoal', 'confirm', 'decision', 'blocked', 'autocontinue', 'latestart', 'busyhold', 'release'];      // 뒤의 셋은 공유 하드웨어 시간표 항목(총괄·리뷰가 정한다)
export const ACCESS = new Set(['access', 'approval', 'approvalgroup']);
const NON_FINAL = new Set(['retry']);      // 항목을 끝내지 않는 기록(재시도 알림)

import { quietLoopKey } from '../loop-key.js';
import { isMsg } from '../../../../public/i18n/index.js';
import { autoStartHeld, canAutoResume } from '../../run-lifecycle.js';
export { quietLoopKey };      // 처리한 항목의 키(정의는 loop-key.js)

export const quietDelegateQueue = {
  // tick마다: 방해금지 running 프로젝트마다 한 번에 하나의 항목을 집어 처리한다. 세션이 바쁘면 다음 tick에 다시 본다.
  quietLoopTick() {
    if (this.closed || this.draining || this.holdingNew) return;
    for (const [projectId, job] of this.quietLoopJobs) if (!quietRunning(this.store.peek('projects', projectId))) job.controller.abort();      // 꺼졌거나 멈췄다: 남은 단계를 버린다
    const quiet = this.store.peekWhere('projects', 'autopilot.mode', 'auto').filter(p => quietRunning(p) && !this.quietLoopJobs.has(p.id)
      && !(p.quietLoop?.generation === p.quietMode.generation && (p.quietLoop.nextAt || 0) > this.now()));      // 오류 뒤 백오프 중이면 기다린다. 공유 행: 읽기만 한다(처리 단계는 id로 최신 행을 다시 읽는다)
    if (!quiet.length) return;
    let items;
    try { items = this.collectDecisionsShared().items; } catch { return; }
    for (const project of quiet) {
      try { this.quietDesiredDiff(project, items); } catch { /* dry-run은 루프를 막지 않는다 */ }
      const item = this.quietLoopPick(project, items);
      if (!item) continue;
      const generation = project.quietMode.generation, controller = new AbortController();
      const job = { controller, itemId: item.id, promise: null };
      job.promise = Promise.resolve().then(() => this.runQuietItem(project.id, item, generation, job))
        .catch(error => this.quietLoopError(project.id, item, generation, error))
        .finally(() => { if (this.quietLoopJobs.get(project.id) === job) this.quietLoopJobs.delete(project.id); });
      this.quietLoopJobs.set(project.id, job);
    }
  },
  // 루프가 실제로 집을 항목들(L3): 접근 항목, 그다음 처리 대상 종류. 이번 방해금지 기간에 이미 처리한 항목은 제외한다.
  quietLoopCandidates(project, items, { handled: isHandled = null } = {}) {
    const handled = project.quietLoopHandled?.generation === project.quietMode.generation ? project.quietLoopHandled.keys : {};
    const mine = items.filter(i => (i.projectId === project.id || (i.runId && this.store.peek('runs', i.runId)?.projectId === project.id)) && i.here && !i.info && !i.extraConfirm && !(isHandled ? isHandled(quietLoopKey(i)) : handled[quietLoopKey(i)]));      // extraConfirm: 복구 판단 카드 옆에 사용자가 직접 결정하라고 덧붙인 확인 카드(루프가 집지 않는다)
    return [...mine.filter(i => ACCESS.has(i.kind)), ...ELIGIBLE.flatMap(kind => mine.filter(i => i.kind === kind && this.quietLoopEligible(project, i)))];
  },
  // 5번 1단계(dry-run, 동작 안 바꿈): 처리함 표시(quietLoopHandled) 대신 「이번 방해금지 기간의 결정 기록(itemKey)」을 증거로 한 입력 계산. 재시도·건너뜀 알림처럼 항목을 끝내지 않는 기록은 증거가 아니다.
  quietLoopEvidence(project) {
    const generation = project.quietMode.generation, keys = new Set();
    const rows = this.store.where('meta', 'kind', 'quiet-decision').filter(row => row.projectId === project.id && row.quietGeneration === generation && row.itemKey);
    for (const row of [...rows].sort((a, b) => (a.at || 0) - (b.at || 0))) if (NON_FINAL.has(row.decisionKind)) keys.delete(row.itemKey);else keys.add(row.itemKey);      // 「다시 올림」은 앞선 증거를 무효로 한다
    return keys;
  },
  desiredWork(project, items) {
    const evidence = this.quietLoopEvidence(project);
    return this.quietLoopCandidates(project, items, { handled: key => evidence.has(key) });
  },
  // 같은 입력에서 옛 방식과 증거 방식이 다른 항목을 이벤트로 남긴다(30초마다 프로젝트당 한 번, 같은 차이는 한 번만). 교체 전에 차이가 0인지 보는 용도다.
  quietDesiredDiff(project, items) {
    if ((this.quietDesiredAt.get(project.id) || 0) + 30_000 > this.now()) return;
    this.quietDesiredAt.set(project.id, this.now());
    const actual = new Set(this.quietLoopCandidates(project, items).map(quietLoopKey)), desired = new Set(this.desiredWork(project, items).map(quietLoopKey));
    const onlyActual = [...actual].filter(k => !desired.has(k)), onlyDesired = [...desired].filter(k => !actual.has(k)), signature = JSON.stringify([onlyActual, onlyDesired]);
    // 비교를 몇 번 했는지(차이 없음 포함)를 30분마다 또는 20번 비교마다(서버를 자주 다시 띄워도 요약이 남게) 요약 이벤트로 남긴다: 「N번 비교, 차이 M」을 말할 수 있게.
    const count = this.quietDesiredCount.get(project.id) ?? { compared: 0, diffs: 0, since: this.now(), reportedAt: this.now() };
    // 비교한 순간의 상태 종류(후보 항목 종류 + 보류 계획 + 루프 작업 중): 같은 상태 200번보다 여러 상태에서 차이 0인지가 판단 근거다.
    const kindsNow = [...new Set(this.quietLoopCandidates(project, items).map(i => i.kind))].sort().join('+') || 'none', stateKind = `${kindsNow}${project.intake?.planDeferred ? '|plan-held' : ''}${project.quietLoop?.itemId ? '|loop-marker' : ''}`;
    count.byKind ??= {};count.diffsByKind ??= {};count.byKind[stateKind] = (count.byKind[stateKind] || 0) + 1;
    count.compared++;if (onlyActual.length || onlyDesired.length) { count.diffs++;count.diffsByKind[stateKind] = (count.diffsByKind[stateKind] || 0) + 1; }this.quietDesiredCount.set(project.id, count);
    if (this.now() - count.reportedAt >= 1_800_000 || count.compared % 20 === 0) { this.store.event('quiet.desired_summary', { projectId: project.id, generation: project.quietMode.generation, compared: count.compared, diffs: count.diffs, byKind: count.byKind, diffsByKind: count.diffsByKind, sinceAt: count.since }, this.now());count.reportedAt = this.now(); }
    if (this.quietDesiredSeen.get(project.id) === signature) return;
    this.quietDesiredSeen.set(project.id, signature);
    if (onlyActual.length || onlyDesired.length) this.store.event('quiet.desired_diff', { projectId: project.id, generation: project.quietMode.generation, onlyActual: onlyActual.slice(0, 10), onlyDesired: onlyDesired.slice(0, 10) }, this.now());
  },
  quietLoopPick(project, items) { return this.quietLoopCandidates(project, items)[0] || null; },
  quietLoopEligible(project, item) {
    if (autoStartHeld(project) && ['intakeplan', 'intakegoal', 'autocontinue', 'limit'].includes(item.kind)) return false;      // 일시정지한 프로젝트에서는 목표를 시작하는 결정을 대신하지 않는다
    if (item.runId) {      // 사용자가 멈춰 둔 목표의 결정은 대신하지 않는다(다시 시도·수정이 목표를 시작한다)
      const held = this.store.peek('runs', item.runId);
      if (held && ['paused', 'blocked'].includes(held.status) && !canAutoResume(project, held)) return false;
    }
    if (item.kind === 'intakegoal' && startWaiting(this, project.id)) return false;      // 대화로 맡긴 지시가 먼저다(자동 진행과 같은 순서)
    if (['confirm', 'decision'].includes(item.kind) && item.runId) {      // 사용자 확인을 기다리게 둔 목표는 다시 집지 않는다
      const run = this.store.peek('runs', item.runId);
      if (run?.status === 'awaiting_user' && run.provisionalDone) return false;
    }
    if (item.kind === 'intakeround') return this.quietLoopQuestions(project).length > 0;
    if (item.kind === 'decision') return (item.options || []).some(o => o.id === 'fix');      // 총괄이 ask_user로 끝낸 결정(권장안·선택지가 있는 것)
    if (item.kind === 'blocked') return Boolean(item.question) || accessBlockedOf(this.store.get('runs', item.runId));
    return (item.options || []).length > 0;
  },
  // 사용자 답을 막을 항목인가(L9): 방해금지 running 중이고 루프가 이 항목을 검토 중(표지가 있음)일 때.
  quietLoopHolds(projectId, itemId = null, { intake = false } = {}) {
    const project = this.store.get('projects', projectId);
    const marker = project?.quietLoop;
    if (!marker || !quietRunning(project) || marker.generation !== project.quietMode.generation || this.quietLoopApplying?.has(projectId)) return false;
    return intake ? marker.kind === 'intakeround' : marker.itemId === itemId;
  },
  quietLoopHeldBy(itemId) {
    return (this.store.where('projects', 'autopilot.mode', 'auto')).find(p => p.quietLoop?.itemId === itemId && this.quietLoopHolds(p.id, itemId))?.id || null;
  },
  // 접수 회차의 열린 질문 전부(추천안이 있으면 같이 보여 총괄이 기본으로 고려한다).
  quietLoopQuestions(project) {
    return (project.intake?.questions || []).filter(q => q.status === 'open')
      .map(q => ({ id: q.id, question: short(q.question, 600), why: short(q.why, 600), options: (q.options || []).slice(0, 8).map(o => short(o, 200)),
        ...(q.recommended ? { recommended: short(q.recommended, 300) } : {}), blocking: q.blocking === true }));
  },
  setQuietLoopMarker(projectId, item, stage, round, generation, progress = null) {
    const project = this.store.get('projects', projectId);
    if (!project) return;
    const prior = project.quietLoop?.itemKey === quietLoopKey(item) && project.quietLoop.generation === generation ? project.quietLoop : null;
    if (progress) {      // 다른 항목을 집어도 앞 항목의 진행이 사라지지 않게 항목 키별로도 둔다(D5). 끝난 항목은 지우고 오래된 것은 넘치면 버린다.
      const saved = project.quietLoopSaved?.generation === generation ? project.quietLoopSaved : { generation, items: {} };
      saved.items[quietLoopKey(item)] = progress;
      for (const key of Object.keys(saved.items).slice(0, -8)) delete saved.items[key];
      project.quietLoopSaved = saved;
    }
    project.quietLoop = { ...(prior || {}), itemId: item.id, itemKey: quietLoopKey(item), kind: item.kind, title: short(item.title, 120), runId: item.runId ?? prior?.runId ?? null, stage, round, generation, since: prior?.since ?? this.now(), ...(progress ? { progress } : {}) };
    this.store.put('projects', project);
  },
  clearQuietLoopMarker(projectId, itemId) {
    const project = this.store.get('projects', projectId);
    if (project?.quietLoop && (!itemId || project.quietLoop.itemId === itemId)) {
      for (const key of [...(this.quietBusySince?.keys() || [])]) if (key.startsWith(`${projectId}:`)) this.quietBusySince.delete(key);      // 끝난 항목의 기다림 표지도 지운다(메모리 누수 방지)
      delete project.quietLoop;this.store.put('projects', project);
    }
    const fresh = this.store.get('projects', projectId);
    if (itemId && fresh?.quietLoopSaved?.items) {      // 끝난 항목의 저장된 진행도 지운다(지금 집은 다른 항목의 표시가 있어도)
      const stale = Object.keys(fresh.quietLoopSaved.items).filter(key => key === itemId || key.startsWith(`${itemId}@`));
      if (stale.length) { for (const key of stale) delete fresh.quietLoopSaved.items[key];this.store.put('projects', fresh); }
    }
  },
  // 이 항목에서 받아 둔 진행(총괄 안·리뷰 의견)을 읽는다: 지금 집은 항목이거나, 앞서 집었다가 다른 항목으로 넘어간 항목이어도 같은 방해금지 기간이면 돌려준다.
  quietLoopProgressOf(project, item, generation) {
    const key = quietLoopKey(item);
    if (project.quietLoop?.itemKey === key && project.quietLoop.generation === generation) return project.quietLoop.progress ?? null;
    return project.quietLoopSaved?.generation === generation ? (project.quietLoopSaved.items[key] ?? null) : null;
  },
  // 대신 결정이 끝내 실패해 사용자 몫이 된 항목의 사유를 남긴다(결정함 카드에 한 줄로 보인다).
  markQuietLoopFailed(projectId, key, generation, text) {
    const project = this.store.get('projects', projectId);
    if (!project) return;
    const prior = project.quietLoopFailed?.generation === generation ? project.quietLoopFailed.keys : {};
    const keys = { ...prior, [key]: { at: this.now(), text: String(text).slice(0, 240), ...(isMsg(text) ? { textMsg: text } : {}) } };
    for (const k of Object.keys(keys).slice(0, Math.max(0, Object.keys(keys).length - 50))) delete keys[k];
    project.quietLoopFailed = { generation, keys };
    this.store.put('projects', project);
  },
  markQuietLoopHandled(projectId, key, generation) {
    const project = this.store.get('projects', projectId);
    if (!project) return;
    if (project.quietLoopHandled?.generation !== generation) project.quietLoopHandled = { generation, keys: {} };
    project.quietLoopHandled.keys[key] = this.now();
    const keys = Object.keys(project.quietLoopHandled.keys);
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete project.quietLoopHandled.keys[k];
    this.store.put('projects', project);
  },
  // 보류하면서 말한 narrowTo(총괄 우선, 없으면 가장 나중의 리뷰 의견)를 현재 계획 후보에 맞춘다: 남길 후보와 미룰 후보. 일부만 남기는 경우가 아니면 null이다.
  quietPlanNarrowing(projectId, proposal, review) {
    const project = this.store.get('projects', projectId);
    const asked = proposal.narrowTo?.length ? proposal.narrowTo : ([...review].reverse().find(r => r.narrowTo?.length)?.narrowTo || []);
    if (!project || !asked.length) return null;
    const candidates = this.intakePlanSnapshot(project).candidates;
    const key = value => String(value).trim().toLowerCase();
    const keep = candidates.filter(c => asked.some(a => (typeof a === 'number' ? a === c.index : key(a) === key(c.index) || key(a) === key(c.title))));
    return keep.length && keep.length < candidates.length ? { keep: keep.map(c => c.index), defer: candidates.filter(c => !keep.includes(c)).map(c => c.index) } : null;
  },
  // 나머지 후보를 사용자가 「건너뛰기」를 누르는 것과 같은 함수로 미루고, 보류를 풀어 바뀐 계획을 다시 묻게 한다(계획이 바뀌어 항목 키가 달라지므로 다음 tick에 새로 집는다).
  quietPlanNarrow(projectId, narrowing, generation, rationale) {
    const titles = narrowing.defer.map(index => this.store.get('projects', projectId).intake.firstGoals[index]?.title).filter(Boolean);
    for (const index of narrowing.defer) {
      const project = this.store.get('projects', projectId);
      this.setPlanCandidate(projectId, index, { planDigest: this.intakePlanSnapshot(project).digest, skip: true });
    }
    const project = this.store.get('projects', projectId);
    if (project?.intake) project.intake.planDeferred = null;
    project.quietPlanNarrowed = { digest: this.intakePlanSnapshot(project).digest, kept: narrowing.keep, deferred: titles, text: short(rationale, 1200), generation, at: this.now() };
    this.store.put('projects', project);
  },
  // 목표를 「아침 확인 대기」로 표시한다(자동 진행이 이 목표를 기다리지 않고 다음 목표로 넘어간다). 사용자가 확인하거나 조건이 바뀌면 표시는 의미를 잃는다(awaiting_user일 때만 본다).
  // 임시 완료 표시(상태는 사용자 확인을 기다리는 awaiting_user 그대로, 정식 완료가 아니다). 연속 무진척 계산에서는 진척으로 센다.
  markProvisionalDone(runId, info) {
    const run = this.store.get('runs', runId);
    if (run && !run.provisionalDone) { run.provisionalDone = { ...info, at: this.now() };this.store.put('runs', run); }
  },
  quietMorningWait(runId, generation) {
    const run = this.store.get('runs', runId);
    if (run && run.quietMorningWait !== generation) { run.quietMorningWait = generation;this.store.put('runs', run); }
  },
  // 끄거나 멈출 때: 진행 중인 처리를 버린다(적용하지 않는다). 항목은 그대로 사용자 몫이다.
  quietLoopStop(projectId) {
    const job = this.quietLoopJobs?.get(projectId);
    job?.controller.abort();
    this.clearQuietLoopMarker(projectId);
  },

  // 총괄·리뷰에게 보내고 JSON을 받는다. 형식이 틀리면 펜스를 벗겨 다시 읽고, 그래도 안 되면 형식 수정 요청을 최대 2회 보낸다.
  // 바쁨 대기 표시: 다음 tick에 같은 단계를 다시 시도하게 두고, 10분 넘게 이어지면 retry 기록을 한 번만 남긴다. 단계 키는 `단계:회차`.
  quietNoteBusy(projectId, generation, item, stageKey, goalTitle, text) {
    const key = `${projectId}:${generation}:${quietLoopKey(item)}:${stageKey}`, since = this.quietBusySince.get(key) ?? this.now();
    this.quietBusySince.set(key, since);
    if (this.now() - since >= LOOP_BUSY_RECORD_MS && !this.quietBusySince.has(`${key}:recorded`)) {
      this.quietBusySince.set(`${key}:recorded`, true);
      this.recordQuietDecision(projectId, { kind: 'retry', decidedBy: 'system', followUp: 'none', quietGeneration: generation, goalTitle, runId: item.runId, evidence: [], review: [],
        summary: text(Math.round((this.now() - since) / 60000)) });
    }
  },
  clearQuietBusy(projectId, generation, item) {      // 이 항목의 기다림 표지(since·recorded)를 모두 지운다(단계·회차가 넘어가거나 끝나면)
    const prefix = `${projectId}:${generation}:${quietLoopKey(item)}:`;
    for (const key of [...(this.quietBusySince?.keys() || [])]) if (key.startsWith(prefix)) this.quietBusySince.delete(key);
  },
};
