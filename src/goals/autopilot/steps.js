// 자동 진행의 한 걸음: 접수 질문 자동 답, 다음 목표 후보 만들기, 총괄에게 남은 일 묻기.
import { runlessDelivery, reviveIfRestarted } from '../delivery/pipeline.js';
import { quietRunning, quietEnabled, GOAL_HARD_STATES } from '../quiet-v2.js';
import { quietDispatchGate } from '../quiet/send-gate.js';
import { requestedModel } from '../../agents/model-evidence.js';
import { createHash } from 'node:crypto';
import { check, id, jsonReply } from '../../core/util.js';
import { executionEnded } from '../states.js';
import { prepareMemoryDelivery } from '../../memory/context.js';
import { cleanGoalUnit, sanitizeIntakeGoals } from '../intake.js';
import { suggestionChoice } from '../plan-suggestions.js';
import { goalNeedsPerson } from '../goal-origin.js';
import { trimTo } from '../../core/text.js';
import { hasCandidateRequest, hasSuggestRequest } from '../project-activity.js';
import { failureStopExempt, nightPauseExempt, restsOnNoProgress } from '../quiet/run-policy.js';
import { waitsForMorning } from '../run-lifecycle.js';
import { startWaiting as hasStartWaiting } from '../waiting-items.js';
import { AUTOPILOT, NEXT_GOALS, NEXT_GOALS_TEXT, appTransient, isNight, nightPassed, nextGoalsMsg, nextPrompt, titleKey } from './common.js';
import { m } from '../../../public/i18n/index.js';
import { projectText } from '../../core/reply-language.js';
import { kept, msgFields } from '../quiet/labels.js';
import { budgetReached } from './loop.js';

const sameTitle = (a, b) => titleKey(a).length > 0 && titleKey(a) === titleKey(b);
const stuckResult = code => (Object.hasOwn(NEXT_GOALS_TEXT, code) ? nextGoalsMsg(code) : m('srvquiet.next.sameWait'));

export const autopilotSteps = {
  // 질문 회차: 비필수는 추천(없으면 나중으로)으로 채우고, 꼭 필요한 질문이 없으면 보낸다. 꼭 필요한 질문이 있으면 그것만 사용자에게 남긴다.
  async autoQuestions(projectId) {
    let project = this.store.get('projects', projectId);
    if (hasSuggestRequest(this, projectId) || project.intake.questions.some(q => q.suggesting)) return null;
    const open = project.intake.questions.filter(q => q.status === 'open');
    let changed = 0;
    for (const q of open.filter(x => !x.draft && !x.blocking)) {
      try {
        this.draftIntake(projectId, q.id, q.recommended ? { answer: q.recommended, auto: true } : { later: true, auto: true });
      } catch {
        this.draftIntake(projectId, q.id, { later: true, auto: true });
      }
      changed += 1;
    }
    project = this.store.get('projects', projectId);
    if (changed) {
      this.autoNote(project, `fill:${changed}`);
      this.store.put('projects', project);
    }
    const missing = project.intake.questions.filter(q => q.status === 'open' && !q.draft);
    if (missing.length) return null;      // 꼭 필요한 질문이 남았다: 사용자가 답한다
    // 2026-11-21 사용자 결정: 저장은 저장까지만, 진행은 따로. 사용자가 이 화면에서 답한 초안이 하나라도 있으면(저장·추천대로·선택지·나중에) 자동 제출하지 않고 사용자가 「진행」을 누를 때까지 기다린다.
    // 방해금지 중 총괄의 대신 답(quiet-loop)은 draftIntake(auto) 뒤 submitIntake를 직접 부르므로 이 규칙과 무관하다.
    if (project.intake.questions.some(q => q.status === 'open' && q.draft && q.draft.by !== 'auto' && q.draft.auto !== true)) return null;
    const budgetReason = budgetReached(this, project.autopilot, project);
    if (budgetReason) return this.autoStopNow(project, budgetReason, 'stopped-by-budget', m('srvquiet.auto.budgetAnswerHint'), { budget: true });
    project = this.store.get('projects', projectId);
    project.autopilot.autoRounds = (project.autopilot.autoRounds || 0) + 1;
    this.autoNote(project, 'submit-round');
    this.store.put('projects', project);
    return this.submitIntake(projectId);
  },
  // 확정 뒤: 목표를 하나씩 시작하고(앞 목표가 끝날 때까지 기다린다), 끝난 목표의 결과로 연쇄 실패를 세고, 후보가 떨어지면 총괄에게 남은 일을 한 번 묻는다.
  async autoGoals(projectId, runs) {
    if (this.store.get('projects', projectId)?.intake?.planDeferred) this.intakeCloseEmptyDeferral(projectId);      // 결정할 후보가 없는 보류 표시는 닫고 남은 일 확인으로 넘어간다
    let project = this.syncContinuation(projectId) || this.store.get('projects', projectId);
    const ap = project.autopilot, intake = project.intake, choices = intake.goalChoices || [];
    if (intake.planDeferred) return null;
    if (ap.asking || intake.goalsRequest || hasCandidateRequest(this, projectId) || choices.some(c => c.status === 'starting')) return null;
    if (runs.some(run => !executionEnded(run.status) && !waitsForMorning(project, run) && !GOAL_HARD_STATES.includes(run.status))) return null;      // 한 번에 하나: 사용자가 직접 만든 목표도 끝난 뒤 이어 간다(일시정지·막힘 포함)
    const busy = this.startBusyReason({ projectId, folder: intake.folder });      // 같은 폴더의 다른 프로젝트 목표나 다른 시작이 끝나기를 기다린다(실패로 세지 않고 화면에 이유를 보인다)
    if ((ap.waitReason ?? null) !== busy) {
      ap.waitReason = busy;
      this.store.put('projects', project);
    }
    if (busy) return null;
    if (this.roleJobs?.has(projectId) || this.roleChangeBusy(projectId)) return null;      // 역할을 바꾸는 중(끝나거나 취소한 뒤에는 이어 간다)
    if (runs.some(run => this.store.where('deliveries', 'runId', run.id).some(d => d.status === 'uncertain'))) return null;      // 전달 결과가 불확실
    const finished = [...runs].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).at(-1);
    if (finished && ap.seenRun !== finished.id) {      // 방금 끝난 목표의 결과를 한 번만 센다
      ap.seenRun = finished.id;
      ap.failures = finished.status === 'completed' ? 0 : appTransient(finished.reason) ? (ap.failures || 0) : (ap.failures || 0) + 1;      // 앱 쪽 일시 상태로 멈춘 목표는 실패 수에 넣지 않는다
      const before = [...runs].filter(run => run.id !== finished.id && executionEnded(run.status)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).at(-1);
      ap.repeats = before && before.status !== 'stopped_hard' && !before.supersededBy && sameTitle(before.goal, finished.goal) && !(before.status === 'skipped' && this.accessChangedSince(project, before)) ? (ap.repeats || 0) + 1 : 0;      // 접근 부족으로 건너뛴 뒤 정책·사용자 지시가 바뀌었다면 두 번째 실행은 반복이 아니다      // 같은 목표가 연속으로 또 끝났다
      if (ap.repeats >= AUTOPILOT.maxRepeats - 1 && ap.repeats > 0) {
        return this.autoStopNow(project, m('srvquiet.auto.sameGoalTwice'), 'stopped-by-repeat');
      }
      if (finished.status !== 'completed' && ap.failures >= AUTOPILOT.maxFailures && !failureStopExempt(project)) {      // 방해금지 중에는 연속 skip·무진척 보호 조건(idle)가 대신한다
        ap.stopped = { at: this.now(), ...msgFields('reason', m('srvquiet.auto.goalFailures', ap.failures, finished.status)),
          ...msgFields('hint', m('srvquiet.auto.goalFailuresHint')) };
        this.autoNote(project, 'stopped-by-goal-failures');
        this.store.put('projects', project);
        return null;
      }
      this.store.put('projects', project);
      if (restsOnNoProgress(this, projectId, runs)) return null;      // 연속 skip 3개·무진척 3개: 쉰다(Q2-5)
    }
    const next = choices.find(c => c.status === 'proposed');
    if (next && hasStartWaiting(this, projectId)) return null;      // 사용자가 대화로 맡긴 지시가 먼저다: 같은 일을 담은 후보를 앞서 시작하지 않는다
    const dark = isNight(this.now()) && !nightPauseExempt(project), night = dark && !nightPassed(ap, this.now(), next);      // 방해금지 중에는 밤에도 멈추지 않는다. 사람이 정한 진행(nightPass)은 막지 않는다
    if ((next || (runs.some(run => run.status === 'completed') && !ap.done)) && night !== Boolean(ap.nightHold)) {
      ap.nightHold = night;
      if (night) ap.nightHoldAt = this.now();      // 밤에는 새 목표를 시작하지 않고 아침에 이어 간다
      this.autoNote(project, night ? 'night-hold' : dark ? 'night-pass' : 'morning-resume');
      this.store.put('projects', project);
    }
    if (ap.needsPerson && ap.needsPerson.index !== next?.index) ap.needsPerson = null;
    if (night) return null;
    if (next) {
      const reason = this.planGoalAuthorization(project, next) ? null : intake.planApprovalRequired ? m('srvquiet.auto.planApproval')
        : goalNeedsPerson(intake, intake.firstGoals[next.index]);
      if (reason) {      // 첨부·외부 링크에서 나온 목표는 자동으로 시작하지 않는다: 결정함의 목표 후보로 사람이 승인한다
        if (ap.needsPerson?.index !== next.index) {
          ap.needsPerson = { index: next.index, ...msgFields('reason', reason) };
          this.autoNote(project, `needs-person:${next.index}`);
          this.store.put('projects', project);
        }
        return null;
      }
      const budgetReason = budgetReached(this, ap, project);
      if (budgetReason) return this.autoStopNow(project, budgetReason, 'stopped-by-budget', m('srvquiet.auto.budgetAnswerHint'), { budget: true });
      this.autoStep(projectId, `start-goal:${next.index}`);
      const generation = ap.generation || 0;
      let result;
      result=await this.decideIntakeGoal(projectId, next.index, 'create', { autoGeneration: generation });      // 방해금지 중 시작 체크포인트는 decideIntakeGoal이 목표를 만들기 전에 잰다(자동 진행·결정 루프·사용자 모두 같은 경로)
      this.recordAutoGoalStart(project, intake.firstGoals[next.index]);      // 결정 기록에 「첫 목표 시작 · auto」 한 줄
      const started = this.store.get('projects', projectId), run = this.store.get('runs', result?.run?.id);
      started.autopilot.started = (started.autopilot.started || 0) + 1;
      started.autopilot.needsPerson = null;
      if (started.autopilot.nightPass?.once) started.autopilot.nightPass = null;      // 승인한 목표 하나를 시작했다: 그다음은 다시 밤 쉼
      this.store.put('projects', started);
      if (run) {
        this.store.put('runs', { ...run, startedBy: 'auto', startBasis: { goalIndex: next.index, title: trimTo(intake.firstGoals[next.index]?.title, 120) } });
      }
      return result;
    }
    if (!choices.length && !runs.length) return null;      // 후보가 아직 없다(확정이 자동으로 한 번 요청한다, 실패하면 결정함에 이유가 있다)
    if (!runs.some(run => run.status === 'completed')) return null;      // 완료한 목표가 없으면 "남은 일"을 묻지 않는다
    const budgetReason=budgetReached(this, ap, project);
    if(budgetReason)return this.autoStopNow(project,budgetReason,'stopped-by-budget');
    const blocker = this.askNextBlocker(projectId);      // 열린 실패 지시·전달 안 된 총괄 대화가 있으면 묻지 않고 기다린다(묻고 → 기다림 → 다시 묻기 반복으로 모델을 계속 부르지 않는다)
    project = this.store.get('projects', projectId);
    if (blocker) {
      project.autopilot.asking = false;
      if (blocker === 'wait-chat') project.chatDeferred = true;
      if (project.autopilot.askBlock !== blocker) { project.autopilot.askBlock = blocker;this.autoNote(project, `next-goals:${blocker}`); }
      this.store.put('projects', project);
      return null;
    }
    if (project.autopilot.askBlock) { project.autopilot.askBlock = null;this.store.put('projects', project); }
    return this.autoAskNext(projectId, runs);
  },
  // 남은 일을 묻기 전에 기다려야 하는 이유(없으면 null). 묻지도 쉬지도 않는 상태다.
  askNextBlocker(projectId) {
    if (this.chatFailedActions(projectId).length) return 'wait-failed-instruction';
    if (hasStartWaiting(this, projectId)) return 'wait-instruction';      // 아직 시작 전인 지시를 모른 채 계획하면 같은 일이 목표 후보로 또 올라온다
    if (this.store.where('deliveries', 'projectId', projectId).some(d => d.kind === 'user_chat' && d.targetRole === 'coordinator' && ['queued', 'claimed', 'running', 'held'].includes(d.status))) return 'wait-chat';
    return null;
  },
  // 같은 결과로 끝나는 「남은 일 확인」이 연달아 3번이면(묻고 → 같은 기다림 …) 멈추고 이유를 띄운다.
  askLoopStuck(project) {
    const all = project.autopilot.log || [], resumed = all.findLastIndex(e => e.step === 'resume');      // 사람이 이어 간 뒤의 기록만 본다(결함 92)
    const log = all.slice(resumed + 1).slice(-6);
    if (log.length < 6) return null;
    const first = log[1].step;
    if (new Set(log.map(e => e.m)).size > 1) return null;      // 사이에 진척(새 목표·끝난 목표·새 대화)이 있었다: 되풀이가 아니다(결함 64). 표식이 없는 옛 기록은 모두 같은 값으로 본다
    return log.every((e, i) => i % 2 === 0 ? e.step === 'ask-next' : e.step === first) && first !== 'ask-next' ? first : null;
  },
  // "남은 일 확인": 읽기 전용 요청 1회. 결과는 {done, reason, goals[]}. goals가 있으면 후보로 올리고(다음 걸음이 시작), done이면 프로젝트를 완료로 표시한다.
  async autoAskNext(projectId, runs) {
    let project = this.syncContinuation(projectId, { force: true }) || this.store.get('projects', projectId);
    const generation = project.autopilot.generation || 0, mode = project.autopilot.mode;
    const intake = project.intake, sessionId = intake.lead.sessionId, session = reviveIfRestarted(this, this.session(sessionId));      // 결함 54
    if (!this.intakeSessionFree(session)) return null;      // 총괄 세션이 다른 일을 하는 중이면 다음 tick에 다시 본다
    const stuck = this.askLoopStuck(project);
    if (stuck) return this.autoStopNow(project, m('srvquiet.auto.askStuck', stuckResult(String(stuck).replace(/^next-goals:/, ''))), 'stopped-by-repeat');
    const nextBody = nextPrompt(project, runs);
    const askedRuns = new Set(this.store.peekWhere('runs', 'projectId', projectId).map(run => run.id));
    const controller = new AbortController(), delivery = runlessDelivery(this, { id: id(), projectId, sessionId, session, kind: 'autopilot_next', origin: {projectId,role:'lead',runId:null,runVersion:null}, body: nextBody });
    const quietGeneration=quietEnabled(project) ? project.quietMode.generation : undefined;      // 방해금지 중에 보낸 확인 요청: 발송 직전 generation·중지 latch를 본다
    if(quietGeneration!==undefined)delivery.quietGeneration=quietGeneration;
    delivery.requestedModel = requestedModel(session);
    const memorySent=prepareMemoryDelivery(this.memory,delivery,{projectId,purpose:'autopilot_next'});
    this.store.transaction(() => {
      project.autopilot.asking=true;this.autoNote(project,'ask-next');this.store.put('projects',project);
      this.store.put('deliveries', delivery);
      this.store.event('delivery.queued', { deliveryId: delivery.id, runId: null, kind: delivery.kind }, this.now());
    });
    const beforeDispatch=quietGeneration===undefined ? undefined : quietDispatchGate(this,{projectId,generation:quietGeneration,signal:controller.signal,fallback:m('srvquiet.send.askNext')});
    const result = await this.oneShotSend({ delivery, sent: memorySent, session, controller, timeoutMs: AUTOPILOT.askTimeoutMs, stream: m('srvcards.stream.remaining'), bind: true,
      running: { runId: null, kind: 'autopilot_next', projectId }, options: { beforeDispatch } });
    project = this.store.get('projects', projectId);
    const stillCurrent = project?.autopilot?.mode === mode && !project.autopilot.stopped && (project.autopilot.generation || 0) === generation;
    if (stillCurrent && result?.nativeId) this.intakeBind(sessionId, result.nativeId);
    const usable = stillCurrent && result?.status === 'succeeded';
    const status = usable?'succeeded':'abandoned';
    const record = this.oneShotClose(delivery, { status, result: usable ? String(result?.result ?? '').slice(0, 16000) || null : null,
      usage: result?.usage ?? null,
      ...(usable ? { reason: null } : result?.reason ? { reason: result.reason } : msgFields('reason', m('srvquiet.auto.askFailed'))), finishedAt: this.now() }, { result });
    project = this.store.get('projects', projectId);
    if (project?.autopilot) { project.autopilot.asking = false; this.store.put('projects', project); }
    if (!stillCurrent) return null;
    check(usable, usable ? '' : m('srvquiet.auto.askRequestFailed', kept(record, 'reason')), 409);
    let data = jsonReply(result.result);
    const askShape = value => Boolean(value) && typeof value.done === 'boolean' && (value.goals === undefined || Array.isArray(value.goals));
    if (quietRunning(project) && !askShape(data)) {      // 방해금지: 형식 수정 요청 2회 → 실패하면 이 단계를 건너뛰고 기록(같은 실패가 3번이면 쉼)
      const repaired = await this.quietRepairJson(projectId, result.result, askShape, projectText(project, '{"done":false,"reason":"한 줄","goals":[{"title":"..","description":".."}]}', '{"done":false,"reason":"one line","goals":[{"title":"..","description":".."}]}'));
      if (repaired.busy) return null;      // 총괄이 바쁘다: 모델을 다시 부르지 않고 다음 tick에 이어 본다
      if (!repaired.value) return this.quietAskFormatFailed(projectId);
      data = repaired.value;
      this.quietCounterReset(projectId, 'askFormat');
    } else if (quietRunning(project)) this.quietCounterReset(projectId, 'askFormat');      // 성공 파싱: 「연속」 형식 실패 카운터를 비운다
    check(data && typeof data.done === 'boolean', m('srvquiet.auto.askFormat'), 409);
    check(data.goals === undefined || Array.isArray(data.goals), m('srvquiet.auto.goalsFormat'), 409);
    if (data.done === true && data.goals?.length) return this.autoStopNow(project, m('srvquiet.auto.doneAndGoals'), 'completion-conflict');
    let goals = (Array.isArray(data.goals) ? data.goals : []).slice(0,
      NEXT_GOALS).map(cleanGoalUnit).filter(Boolean);
    project = this.store.get('projects', projectId);
    // 끝나지 않은 목표가 있으면(진행 중이거나 사용자 확인을 기다리는 중) 「남은 일 없음」·「다음 목표 비어 있음」으로 멈추거나 쉬지 않는다: 그 목표가 끝나면 다시 묻는다.
    const startWaiting = hasStartWaiting(this, projectId);      // 대화로 맡긴 새 목표가 진행 중 목표를 기다리는 중이면 쉬지 않는다(결함 51)
    if (!goals.length && (startWaiting || this.store.all('runs').some(r => r.projectId === projectId && !executionEnded(r.status) && !waitsForMorning(project, r)))) {
      project.autopilot.asking = false;this.autoNote(project, 'next-goals:wait-open');this.store.put('projects', project);
      return null;
    }
    if (!goals.length && this.chatFailedActions(projectId).length) {      // 사용자가 대화로 맡긴 지시를 적용하지 못한 채 「남은 일 없음」으로 쉬지 않는다: 결정함의 「적용하지 못한 지시」에서 사용자가 정한다
      project.autopilot.asking = false;this.autoNote(project, 'next-goals:wait-failed-instruction');this.store.put('projects', project);
      return null;
    }
    if (!goals.length && this.store.where('deliveries', 'projectId', projectId).some(d => d.kind === 'user_chat' && d.targetRole === 'coordinator' && ['queued', 'claimed', 'running', 'held'].includes(d.status))) {
      project.autopilot.asking = false;this.autoNote(project, 'next-goals:wait-chat');project.chatDeferred = true;this.store.put('projects', project);      // 사용자의 대화가 총괄에게 아직 전달되지 않았다: 그 말을 보기 전에 「남은 일 없음」으로 쉬지 않는다
      return null;
    }
    // 답을 기다리는 사이에 사용자의 지시가 들어왔거나 새 목표가 시작됐다: 그 일을 모르고 낸 후보는 버리고, 그것이 끝난 뒤 다시 묻는다.
    const ordered = hasStartWaiting(this, projectId);
    if (goals.length && (ordered || this.store.peekWhere('runs', 'projectId', projectId).some(run => !askedRuns.has(run.id)))) {
      project.autopilot.asking = false;this.autoNote(project, `next-goals:${ordered ? 'wait-instruction' : 'wait-open'}`);this.store.put('projects', project);
      return null;
    }
    // 결함 90: 반드시 멈춤·건너뜀으로 서 있는 목표를 총괄이 다시 제안하면 「이미 한 일」이 아니다. 새로 만들지도, 사람이 이어 가야 하는 목표를 앱이 되살리지도 않는다: 그 목표의 결정을 기다린다.
    if (!quietRunning(project) && goals.length) {
      const named = (list, title) => list.find(run => sameTitle(run.goal.split('\n')[0], title));
      const done = runs.filter(run => run.status === 'completed'), waiting = runs.filter(run => GOAL_HARD_STATES.includes(run.status));
      const held = goals.filter(g => !named(done, g.title) && named(waiting, g.title));
      if (held.length === goals.length) {
        return this.autoStopNow(project, m('srvquiet.auto.heldGoal', trimTo(held[0].title, 80)), 'waiting-stopped-goal',
          m('srvquiet.auto.heldGoalHint'));
      }
      goals = goals.filter(g => !held.includes(g));
    }
    const known = [...project.intake.firstGoals.map(g => g.title), ...runs.map(run => run.goal.split('\n')[0])];
    if (quietRunning(project) && goals.length) {      // 방해금지: 이미 한·건너뛴 목표와 같은 후보는 만들지 않고 거절해 기록한다(Q2-5 idle 보호 조건 b)
      const rejected = goals.filter(g => known.some(title => sameTitle(title, g.title)));
      if (rejected.length && rejected.length < goals.length) goals = goals.filter(g => !rejected.includes(g));
      if (rejected.length) this.quietRecordDuplicates(projectId, rejected.map(g => g.title));
    }
    const replyHash = createHash('sha256').update(String(result.result ?? '').replace(/\s+/g, ' ').trim()).digest('hex');
    const sameReply = project.autopilot.lastReplyHash === replyHash;      // 직전 「남은 일 확인」과 같은 회신이다
    project.autopilot.lastReplyHash = replyHash;
    if (quietRunning(project) && goals.length && goals.every(g => known.some(title => sameTitle(title, g.title)))) {      // D2: 방해금지 중 제안이 모두 이미 한 일이면 거절·기록(위)하고 「남은 일 없음」으로 이어 간다(같은 질문을 되풀이하다 멈추지 않는다)
      project.autopilot.lastReplyHash = replyHash;
      this.store.put('projects', project);
      return this.quietConsultDone(projectId, m('srvquiet.auto.allDone'));
    }
    if (goals.length && (sameReply || goals.every(g => known.some(title => sameTitle(title, g.title))))) {      // 이미 한 일을 또 제안한다
      project.autopilot.repeats = (project.autopilot.repeats || 0) + 1;
      if (project.autopilot.repeats >= AUTOPILOT.maxRepeats) {
        return this.autoStopNow(project, m('srvquiet.auto.repeatedProposal'), 'stopped-by-repeat');
      }
      this.autoNote(project, 'next-goals:repeat');
      this.store.put('projects', project);
      return project;
    }
    if (data.done === false && !goals.length) {
      return this.autoStopNow(project, m('srvquiet.auto.nextEmpty', trimTo(data.reason, 240) || m('srvquiet.auto.noNextStep')), 'next-goals:empty');      // 한국어 문장은 IDLE.nextGoalEmpty로 시작한다(쉼 분류가 읽는다)
    }
    if (data.done === true && quietRunning(this.store.get('projects', projectId))) {      // 방해금지: 총괄이 「없음」이라 하고 리뷰가 동의하면 쉰다(Q2-5 idle 보호 조건 a)
      return this.quietConsultDone(projectId, data.reason);
    }
    if (data.done === true) {
      const outcome = this.finalizeContinuation(projectId, data.reason);
      if (!outcome.ok) return this.autoStopNow(this.store.get('projects', projectId), m('srvquiet.auto.cannotComplete', outcome.reasons.join(' / ')),
        'completion-blocked', m('srvquiet.auto.cannotCompleteHint'), { completion: true });
      return this.store.get('projects', projectId);
    } else {
      const intakeBefore = JSON.stringify(project.intake), stopGeneration = project.stopGeneration || 0;
      const attached = project.intake.attachments?.length
        ? await this.readAttachments(projectId) : [];
      const fresh = this.store.get('projects', projectId);
      if (!fresh || fresh.autopilot?.mode !== mode || fresh.autopilot.stopped || (fresh.autopilot.generation || 0) !== generation
        || (fresh.stopGeneration || 0) !== stopGeneration || JSON.stringify(fresh.intake) !== intakeBefore) return null;
      project = fresh;
      project.autopilot.lastReplyHash = replyHash;
      const base = project.intake.firstGoals.length;
      const sanitized = sanitizeIntakeGoals(goals, project.intake, attached, project);
      project.intake.firstGoals = [...project.intake.firstGoals, ...sanitized];
      const generated=sanitized.map((g, i) => ({
        id: id(),
        index: base + i,
        status: 'proposed',
        ...suggestionChoice(g, project.intake),
        ...(project.intake.planApprovalRequired === true && g.verifyCommand && !g.fromAttachment ? { verifyCommand: g.verifyCommand } : {})
      }));
      project.intake.goalChoices = [...(project.intake.goalChoices || []), ...generated];
      this.autoNote(project, `next-goals:${sanitized.length}`);
    }
    project.autopilot.failures = 0;
    project.autopilot.repeats = 0;
    this.store.put('projects', project);
    if (quietEnabled(project)) this.quietWake(projectId, 'next-goals');      // 쉬는 중에 새 계획(다음 목표)이 도착하면 깨운다: 이 계획을 결정할 루프가 돌아야 한다
    return project;
  }
};
