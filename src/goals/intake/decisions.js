// 접수의 결정함 항목과 그 적용(질문·사양·계획·첫 목표 후보).
import { quietEnabled } from '../quiet-v2.js';
import { check, id, text } from '../../core/util.js';
import { executionEnded } from '../states.js';
import { safeRunnerCommand } from '../spec-goal.js';
import { hasIntakeRound } from '../project-activity.js';
import { presetOf } from './spec.js';
import { kstDate } from './common.js';
import { SPEC_FIELDS, specFieldMsg } from './parse.js';
import { m, setMsg, render, isMsg } from '../../../public/i18n/index.js';

const say = (field, msg) => setMsg({}, field, msg);
const pick = (value, msg) => (isMsg(msg) && render(msg, 'ko') === value ? msg : String(value ?? ''));
// 작업 방식 이름(spec.js presetOf의 label)에 붙이는 키.
const workModeMsg = preset => ({ solo: () => m('srvcards.mode.solo'), review: () => m('srvcards.mode.review'), lead: () => m('srvcards.mode.lead'), pair: () => m('srvcards.mode.pair') })[preset.id]?.() ?? String(preset.label);
const effectiveAuto = project => project?.autopilot?.mode === 'auto';      // 방해금지도 autopilot을 auto로 두어 진행한다(v2)
// WO-10b: 프로젝트 접수 — 사용자는 요구사항을 자연어로 한 번 쓰고, 총괄 세션이 질문을 만들어 결정함으로 묻고, 답으로 우리 사양을 채운다.
// 모델 호출은 회차마다 1번(목표 밖, 연결 테스트와 같은 방식)이고 총괄은 읽기 전용이다(작업 폴더를 읽을 수는 있다).
// 총괄은 원문에 없는 결정을 채우지 않는다: 채운 값마다 원문·답에서 그대로 인용한 근거가 있어야 하고, 서버가 그 인용이 실제로 있는지 확인한다.

// 사양 확정 카드의 칸별 요약(1400자까지: 넘으면 자른 한국어 문장만 보인다).
function specSummary(intake) {
  const rows = Object.keys(SPEC_FIELDS).filter(k => intake.spec[k]).map(k => {
    const source = intake.sources[k];
    const from = source?.kind === 'answer' ? m('srvcards.card.fromAnswer') : source?.kind === 'proposal' ? m(source.confirmed ? 'srvcards.card.proposalChecked' : 'srvcards.card.proposalUnchecked') : m('srvcards.card.fromQuote', String(source?.quote || '').slice(0, 60));
    return m('srvcards.card.specRow', specFieldMsg(k), String(intake.spec[k]).slice(0, 120), from);
  });
  const all = m('srvcards.slash', ...rows);
  return String(all).length <= 1400 ? all : String(all).slice(0, 1400);
}
export const intakeDecisions = {
  // 결정함 항목(접수 질문·회차·사양 확정·실패). 프로젝트마다 열린 질문 하나에 항목 하나다.
  intakeItems(services = {}) {
    const items = [...this.intakeSetupItems(services)];
    for (let project of this.store.peekAll('projects')) {
      project = this.syncContinuation(project.id, { persist: false }) || project;      // 조회는 쓰지 않는다(D33)
      items.push(...this.autopilotItems(project), ...this.continuationItems(project), ...this.quietNeedItems(project), ...this.accessRecheckItems(project));
      const intake = project.intake;
      if (!intake || intake.status === 'setup') continue;
      if (intake.status === 'confirmed') {
        const pendingPlan = this.intakePlanItems(project, services);
        items.push(...pendingPlan);
        // 확정 뒤 첫 목표 후보: 승인한 것만 목표가 된다(WO-10 Q6). 하나씩 결정함 항목으로 묻는다.
        // 시작 중에 서버가 꺼진 후보(runId 없음, 진행 중 아님)는 다시 승인할 수 있게 보인다.
        const candidates = (intake.goalChoices || []).filter(c => c.status === 'proposed'
          || (c.status === 'starting' && !c.runId && !this.intakeStartingGoals?.has(`${project.id}:${c.index}`)));
        const busy = this.intakeGoalBusy(project.id), first = candidates[0]?.index;      // 한 번에 하나: 첫 후보만 시작할 수 있고 나머지는 「대기 중」이다
        for (const choice of candidates) {
          const goal = intake.firstGoals[choice.index];
          if (this.planGoalAuthorization(project, choice) && effectiveAuto(project) && !project.autopilot.stopped
            && project.autopilot.needsPerson?.index!==choice.index) continue;
          if (busy || choice.index !== first) continue;      // 승인 카드와 알림은 한 번에 한 장: 나머지는 접수 페이지에 「다음 후보」로만 보이고, 앞 목표가 끝나면 그때 카드가 온다
          items.push({ projectId: project.id, title: `${project.name} · ${goal.title}`, ...say('who', m('srvcards.who.lead')), here: true, notify: !pendingPlan.length, info: Boolean(pendingPlan.length),
            id: `intake:${project.id}:goal:${choice.index}`, kind: 'intakegoal', ...(this.hardStopWaiting?.(project.id) ? say('held', m('srvcards.hard.heldPlan')) : {}), pageOnly: true, page: 'intake', goalIndex: choice.index, goalDigest: this.intakeGoalDigest(project, choice),
            planInput: { folder: intake.folder, provider: intake.lead?.provider, projectId: project.id,
              ...(project.roles ? { useProjectRoles: true } : presetOf(intake.spec.workMode).id === 'solo' ? {}
                : { preset: presetOf(intake.spec.workMode).id }) },
            ...say('detail', m('srvcards.card.goalDetail', goal.description || m('srvcards.card.firstGoal'), workModeMsg(presetOf(intake.spec.workMode)),
              goal.fromAttachment ? m('srvcards.card.fromAttachment', goal.fromAttachment.name) : '',
              project.autopilot?.needsPerson?.index===choice.index ? m('srvcards.card.needsPerson', pick(String(project.autopilot.needsPerson.reason), project.autopilot.needsPerson.reasonMsg)) : '')),
            options: [{ id: 'create', ...say('label', m('srvcards.option.startGoal')), text: 'none', confirm: true }, { id: 'skip', ...say('label', m('srvcards.option.skip')), text: 'none' }] });
        }
        if (!(intake.goalChoices || []).length && !intake.goalsRequest && !this.store.all('runs').some(r => r.projectId === project.id)) {
          items.push({ projectId: project.id, title: project.name, ...say('who', m('srvcards.who.lead')), here: true, notify: true, info: false, id: `intake:${project.id}:nogoals`,
            kind: 'intakenogoals', pageOnly: true, page: 'intake',
            ...say('summary', m('srvcards.card.noGoals', project.name, intake.goalsError ? m('srvcards.card.paren', pick(intake.goalsError.slice(0, 120), intake.goalsErrorMsg)) : '')),
            ...say('detail', m('srvcards.card.noGoalsDetail', intake.goalsError ? m('srvcards.card.goalsFailed', pick(intake.goalsError, intake.goalsErrorMsg)) : '')),
            options: [{ id: 'request', ...say('label', intake.goalsError ? m('srvcards.option.requestAgain') : m('srvcards.option.requestGoals')), text: 'none' }] });
        }
        continue;
      }
      const base = { projectId: project.id, title: project.name, ...say('who', m('srvcards.who.lead')), here: true, notify: true, info: false };
      const stalled = intake.status === 'asking' && !hasIntakeRound(this, project.id);
      if (intake.status === 'failed' || stalled) {
        const why = stalled ? m('srvcards.card.restarted') : pick(String(intake.error).slice(0, 160), intake.errorMsg);
        items.push({ ...base, id: `intake:${project.id}:failed:${intake.round}`, kind: 'intakefail',
          pageOnly: true, page: 'intake', ...say('summary', m('srvcards.card.intakeFailed', project.name, why)),
          ...say('detail', stalled ? m('srvcards.card.stalled')
            : m('srvcards.concat', pick(String(intake.error), intake.errorMsg), intake.failure?.hint ? m('srvcards.card.nextStep', pick(intake.failure.hint, intake.failure.hintMsg)) : '')),
          options: [{ id: 'retry', ...say('label', m('srvcards.option.retry')), text: 'none' }] });
        continue;
      }
      if (intake.status === 'waiting') {
        // 질문마다 항목을 만들지 않는다: 회차 하나가 항목 하나이고 자세한 협의는 접수 페이지에서 한다(질문·초안·제안·되돌리기). 선택지는 음성·알림용으로 둔다.
        const open = intake.questions.filter(q => q.status === 'open'), drafted = open.filter(q => q.draft).length;
        items.push({ ...base, id: `intake:${project.id}:round:${intake.round}`, kind: 'intakeround', pageOnly: true, page: 'intake',
          ...say('summary', m('srvcards.card.round', project.name, open.length, drafted)),
          ...say('detail', m('srvcards.card.roundDetail', drafted, open.length, intake.round)),
          options: [{ id: 'recommended', ...say('label', m('srvcards.option.allRecommended')), text: 'none' }, { id: 'submit', ...say('label', m('srvcards.option.sendAnswers')), text: 'none' },
            { id: 'next', ...say('label', m('srvcards.option.enough')), text: 'none' }, { id: 'finish', ...say('label', m('srvcards.option.finishNow')), text: 'none', confirm: true }] });
        continue;
      }
      if (intake.status === 'review') {
        const later = intake.questions.filter(q => q.status === 'later').length;
        items.push({ ...base, id: `intake:${project.id}:review:${intake.round}`, kind: 'intakespec', pageOnly: true, page: 'intake',
          ...say('detail', m('srvcards.card.specDetail', specSummary(intake), later, intake.firstGoals.length, `${kstDate(this.now())}-${intake.keyword}`)),
          options: [{ id: 'confirm', ...say('label', m('srvcards.option.confirmSpec')), text: 'none' }, { id: 'fix', ...say('label', m('intake.spec.fix')), text: 'required' }] });
      }
    }
    return items;
  },
  // 이 프로젝트에서 지금 새 목표를 시작할 수 있는가: 진행 중인(끝나지 않은) 목표가 없고 다른 후보를 시작하는 중도 아니어야 한다(한 번에 목표 하나).
  intakeGoalBusy(projectId, exceptIndex = null) {
    const live = this.store.peekWhere('runs', 'projectId', projectId).find(run => !executionEnded(run.status)) || this.startSlots?.projects.has(projectId);
    if (live) return String(m('srvcards.card.afterPrevious'));
    const choices = this.store.peek('projects', projectId)?.intake?.goalChoices || [];      // 읽기만 한다
    return choices.some(c => c.index !== exceptIndex && c.status === 'starting' && this.intakeStartingGoals?.has(`${projectId}:${c.index}`))
      ? String(m('srvcards.card.otherStarting')) : null;
  },
  // 첫 목표 후보 하나를 승인(빠른 시작과 같은 경로로 바로 시작) 또는 건너뛴다. 사양의 작업 방식을 프리셋으로 쓴다.
  async decideIntakeGoal(projectId, index, option, { expectedDigest = null, autoGeneration = null } = {}) {
    const project = this.intakeOf(projectId), choice = project.intake.goalChoices?.find(c => c.index === index), key = `${projectId}:${index}`;
    const selectedDigest = this.intakeGoalDigest(project, choice || { index });
    check(!expectedDigest || expectedDigest === selectedDigest, m('srvcards.card.candidateChanged'), 409);
    const stale = choice?.status === 'starting' && !choice.runId && !this.intakeStartingGoals.has(key);
    check(choice && (choice.status === 'proposed' || stale), m('srvcards.card.candidateDone'), 409);
    check(['create', 'skip'].includes(option), m('srvcards.state.checkAction'));
    const made = choice?.requestId && this.store.get('meta', `quick-goal:${choice.requestId}`);      // 이미 이 후보로 목표를 만들었던 요청(죽은 뒤 다시 승인)
    if (option === 'skip') {
      choice.status = 'skipped';
      this.store.put('projects', project);
      this.syncContinuation(projectId);
      return project;
    }
    // 목표는 한 번에 하나씩 시작한다: 프로젝트·폴더를 잡는다(같은 요청이 다시 오면 같은 목표를 돌려받을 뿐이라 잡지 않는다). 다른 경로의 시작과도 같은 표시를 본다.
    let release = () => {};
    const authorization = this.planGoalAuthorization(project, choice);
    check(!(choice.files?.length || choice.verifyCommand || choice.minutes || choice.editRevision || project.roleChange?.idleTeam) || authorization, m('srvcards.card.approveChanged'), 409);
    const startContextDigest = this.intakePlanSnapshot(project).contextDigest;
    const startCandidateDigest = this.planCandidateDigest(project, choice);
    const goal = project.intake.firstGoals[index], preset = presetOf(project.intake.spec.workMode).id;
    try {
      if (!made) release = this.claimStart({ projectId, folder: project.intake.folder });      // 잡은 뒤의 어떤 실패도 아래 finally가 푼다
      choice.requestId ||= id();      // 목표를 만든 뒤 runId를 적기 전에 죽어도 다시 승인할 때 같은 요청 번호가 쓰여 같은 목표를 돌려받는다(두 개가 되지 않는다)
      choice.status = 'starting';
      this.store.put('projects', project);
      this.intakeStartingGoals.add(key);
      // 접수에서 정한 역할 구성(project.roles)이 있으면 그대로 쓴다(세션은 시작 때 자동으로 만든다). 첨부 자료에서 나온 후보의 접근 단서는 제안하지 않는다.
      const request = { requestId: choice.requestId, ...(goal.title ? { title: goal.title } : {}), text: `${goal.title}\n${goal.description || ''}`.trim() + this.goalAccessContext(project), folder: project.intake.folder,
        provider: project.intake.lead.provider, projectId, delegateDecisions: authorization?.delegateDecisions === true, accessSource: goal.fromAttachment ? 'goal-attachment' : 'goal-model',
        ...(project.roles ? { useProjectRoles: true } : preset === 'solo' ? {} : { preset }) };
      if (choice.minutes) request.minutes = choice.minutes;
      if (choice.verifyCommand) {
        const cmd = safeRunnerCommand(choice.verifyCommand);
        check(cmd, m('srvcards.card.badCommand'), 409);
        const isCollab = project.roles ? project.roles.preset !== 'solo' : preset !== 'solo';
        if (isCollab) {
          request.completion = 'command';
          request.command = cmd;
        } else {
          const needConfirm = choice.delegateDecision === false || goal.autonomy === 'confirm';
          request.completion = needConfirm ? 'both' : 'command';
          request.command = cmd;
        }
      }
      // 방해금지 중 목표 시작 체크포인트: 이번 호출이 목표를 새로 만들 때만(!made) 재고 만든 직후 붙인다.
      const startPoint = made ? null : await this.quietTakeCheckpoint(this.store.get('projects', projectId));      // made: 이미 이 후보로 목표를 만들었던 요청이면 다시 재지 않는다
      const result = await this.quickGoal(request, { defaultCwd: project.intake.folder, claimed: true, approvedFiles: choice.files || [],
planGuard: () => {
        const fresh = this.intakeOf(projectId), currentChoice = fresh.intake.goalChoices.find(c => c.index === index);
        if (autoGeneration !== null) check(effectiveAuto(fresh) && !fresh.autopilot.stopped
          && (fresh.autopilot.generation || 0) === autoGeneration, m('srvcards.card.autoChanged'), 409);
        const currentAuth = currentChoice && this.planGoalAuthorization(fresh, currentChoice);
        check(currentChoice && this.intakeGoalDigest(fresh, currentChoice) === selectedDigest
          && (!authorization || currentAuth?.approvalId === authorization.approvalId),
          m('srvcards.card.scopeChanged'), 409);
      } });
      const done = this.intakeOf(projectId);
      Object.assign(done.intake.goalChoices.find(c => c.index === index), { status: 'created', runId: result.run.id });
      // 결함 90: 사람이 「이 목표 시작」을 눌렀으면 다음 일을 정하지 못해 선 자동 진행도 이어 간다(옛 멈춤 알림이 남아 있지 않게).
      if (autoGeneration === null && done.autopilot?.stopped?.planResumes && !quietEnabled(done)) {
        Object.assign(done.autopilot, { stopped: null, repeats: 0, generation: (done.autopilot.generation || 0) + 1 });
        this.autoNote(done, 'resume', 'local');
      }
      this.store.put('projects', done);
      const startedRun = this.run(result.run.id);
      startedRun.planBasis = { candidateId: choice.id || `${projectId}:${index}`, selectedDigest,
        contextDigest: startContextDigest, contractDigest: this.completionContractDigest(project), candidateDigest: startCandidateDigest,
        ...(authorization ? { approvalId: authorization.approvalId, delegateDecisions: authorization.delegateDecisions, approvedFiles: [...(choice.files || [])] } : { singleApproval: true }) };
      this.store.put('runs', startedRun);
      if (!made && !result.repeated) this.quietAttachCheckpoint(result.run.id, startPoint);
      this.syncContinuation(projectId);
      return result;
    } catch (error) {
      const back = this.intakeOf(projectId);
      back.intake.goalChoices.find(c => c.index === index).status = 'proposed';      // 다시 누를 수 있게 되돌린다
      this.store.put('projects', back);
      throw error;
    } finally {
      this.intakeStartingGoals.delete(key);
      release();
    }
  },
  // 결정함에서 받은 답을 접수 동작으로 옮긴다.
  async applyIntakeDecision(item, option, note, payload = null, services = {}) {
    const { projectId } = item;
    if (item.kind === 'intakesetup') {
      return option === 'cancel' ? this.cancelIntakeSetup(projectId) : this.finishIntakeSetup(projectId, payload?.setup, services);
    }
    if (item.kind === 'intakeplan') {
      // 「이 계획으로 진행」에서 체크한 접근은 승인 전에 허용한다(첫 목표가 허용된 상태로 시작하게). 계획이 바뀌었으면 아무것도 허용하지 않는다.
      if (option === 'approve' && payload?.access?.picks?.length) {
        check(payload.planDigest === this.intakePlanSnapshot(this.intakeOf(projectId)).digest, m('srvcards.plan.changed'), 409);
        await this.allowPlanAccess(projectId, { ...payload.access, scope: 'plan' }, services);
      }
      return this.approveIntakePlan(projectId, option, payload, services);
    }
    if (item.kind === 'intakegoal') {
      check(typeof payload?.goalDigest === 'string' && payload.goalDigest === item.goalDigest, m('srvcards.card.candidateChanged'), 409);
      check(services.quietLead || option !== 'create' || !this.hardStopWaiting?.(projectId), m('srvcards.hard.heldPlan'), 409);
      return this.decideIntakeGoal(projectId, item.goalIndex, option, { expectedDigest: payload.goalDigest });
    }
    if (item.kind === 'intakenogoals') return this.requestFirstGoals(projectId);
    if (item.kind === 'intakefail') {
      const project = this.intakeOf(projectId);
      if (project.intake.status === 'asking') this.intakeFail(projectId, m('srvcards.card.restarted'));
      return this.retryIntake(projectId);
    }
    if (item.kind === 'intakeround') return this.intakeAll(projectId, option);
    if (item.kind === 'intakespec') return option === 'confirm' ? this.confirmIntake(projectId) : this.reviseIntake(projectId, note);
    const project = this.intakeOf(projectId), q = project.intake.questions.find(x => x.id === item.questionId);
    check(q, m('srvcards.state.questionDone'), 409);
    if (option === 'later') return this.answerIntake(projectId, q.id, { later: true });
    const answer = option === 'text' ? note : option === 'rec' ? q.recommended : q.options[Number(option.slice(4))];
    return this.answerIntake(projectId, q.id, { answer });
  }
};
