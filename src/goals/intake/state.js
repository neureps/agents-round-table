// 접수의 초안·답·확정: 질문 초안, 답 보내기, 회차 마무리, 요구사항 고치기, 사양 제안과 확정.
import { access, lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { check, hash, id, text } from '../../core/util.js';
import { writePrivateFile } from '../../core/private-files.js';
import { suggestionChoice } from '../plan-suggestions.js';
import { hasSuggestRequest } from '../project-activity.js';
import { WORK_MODES, workModeKey } from './spec.js';
import { kstDate } from './common.js';
import { INTAKE_LIMITS, KEYWORD, SPEC_FIELDS, requiredProposalsOpen, specMarkdown, specFieldMsg, REQUIRED_FIELDS } from './parse.js';
import { m, setMsg } from '../../../public/i18n/index.js';

export const intakeState = {
  intakeOf(projectId) {
    const project = this.store.get('projects', projectId);
    check(project?.intake, m('srvcards.state.noIntake'), 404);
    return project;
  },
  // 프로젝트 이름에서 만드는 영어 키워드(총괄이 주지 않았을 때). 영문·숫자만 남기고, 없으면 project-<짧은 id>.
  intakeKeyword(project) {
    const words = String(project.name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
    return words || `project-${project.id.slice(0, 8)}`;
  },
  // 질문 하나의 답을 초안으로 저장한다(선택지·추천·직접 입력·나중에). 회차를 '답 보내기'(submitIntake)로 닫기 전까지는 같은 질문의 초안을 얼마든지 고치거나
  // clear로 되돌릴 수 있다. 사양 칸과 인용 근거는 보낼 때 한꺼번에 정해진다.
  draftIntake(projectId, questionId, { answer, later = false, clear = false, auto = false } = {}) {
    check(!this.draining, m('srvcards.draining'), 409);
    check(!this.quietLoopHolds(projectId, null, { intake: true }), m('srvcards.state.quietReview'), 409);
    const project = this.intakeOf(projectId), q = project.intake.questions.find(x => x.id === questionId);
    check(project.intake.status === 'waiting', m('srvcards.state.cannotAnswer'), 409);
    check(q && q.status === 'open', m('srvcards.state.questionDone'), 409);
    if (clear) {
      delete q.draft;
    } else if (later) {
      check(!q.blocking, m('srvcards.state.required'), 409);
      q.draft = { later: true, at: this.now(), ...(auto ? { auto: true } : {}) };
    } else {
      const typed = text(answer, '답', 2000), value = q.field === 'workMode' ? workModeKey(typed) ?? typed : typed;      // 작업 방식은 영어 이름 답도 저장 값으로 받는다
      check(q.field !== 'workMode' || Object.hasOwn(WORK_MODES, value), m('srvcards.state.workMode', Object.keys(WORK_MODES).join(' / ')));
      q.draft = { value, by: auto ? 'auto' : q.options.includes(value) ? 'option' : value === q.recommended ? 'recommended' : 'typed',
        at: this.now() };      // 직접 입력한 답만 다음 회차의 인용 근거가 된다
    }
    this.store.put('projects', project);
    this.store.event('project.intake_draft', { projectId, questionId, cleared: Boolean(clear), later: Boolean(later) }, this.now());
    return project;
  },
  // 옛 이름: 결정함의 질문별 항목은 없어졌지만 이미 열려 있던 화면이 보내는 답은 초안으로 받는다(자동으로 다음 회차로 넘어가지 않는다).
  answerIntake(projectId, questionId, input = {}) {
    return this.draftIntake(projectId, questionId, input);
  },
  // 이번 회차를 보낸다. 모든 열린 질문에 초안이 있어야 하고(꼭 필요한 질문은 예외 없이), rest:'later'면 답하지 않은 선택 질문은 나중으로 미룬다.
  submitIntake(projectId, { rest } = {}) {
    check(!this.quietLoopHolds(projectId, null, { intake: true }), m('srvcards.state.quietReview'), 409);
    this.consumeIntakeDrafts(projectId,{rest});
    return this.intakeContinue(projectId);
  },
  // Persist only the answers. Callers that dispatch a follow-up must arrange it
  // after this transaction commits and must persist any durable intent first.
  consumeIntakeDrafts(projectId, { rest } = {}) {
    check(!this.draining, m('srvcards.draining'), 409);
    const project = this.intakeOf(projectId);
    check(project.intake.status === 'waiting', m('srvcards.state.cannotSend'), 409);
    check(!hasSuggestRequest(this, projectId) && !project.intake.questions.some(q => q.suggesting), m('srvcards.state.suggestingSend'), 409);
    check(rest === undefined || rest === 'later', m('srvcards.state.checkAction'));
    const named = list => list.map(q => `"${String(q.question).slice(0, 60)}"`).join(', ');
    const open = project.intake.questions.filter(q => q.status === 'open'), missing = open.filter(q => !q.draft);
    const blocking = missing.filter(q => q.blocking);
    check(!blocking.length, m('srvcards.state.answerRequired', named(blocking)), 409);
    check(rest === 'later' || !missing.length, m('srvcards.state.unanswered', named(missing)), 409);
    const at = this.now();
    let answered = 0;
    for (const q of open) {
      const draft = q.draft;
      delete q.draft;
      if (!draft || draft.later) {
        q.status = 'later';
        continue;
      }
      Object.assign(q, { status: 'answered', answer: draft.value, answeredBy: draft.by, answeredAt: at });
      // 필수 칸(결과·할 것·완료 조건)에 이미 값이 있으면 답은 더해진다: 세부를 물은 질문(저장 방식 등)의 답이 칸 전체를 바꾸지 않게 한다.
      const core = REQUIRED_FIELDS.includes(q.field), prior = core && project.intake.sources[q.field]?.lost !== true ? String(project.intake.spec[q.field] || '') : '';
      project.intake.spec[q.field] = !prior || String(draft.value).includes(prior) ? draft.value : prior.includes(String(draft.value)) ? prior : `${prior}\n${draft.value}`.slice(0, INTAKE_LIMITS.value);
      project.intake.sources[q.field] = { kind: 'answer', questionId: q.id, ...(draft.by === 'auto' ? { auto: true } : {}) };
      answered += 1;
    }
    this.store.put('projects', project);
    this.store.event('project.intake_submitted', { projectId, round: project.intake.round, answered, later: open.length - answered }, at);
    return project;
  },
  // 「이대로 확정」: 총괄이 더 묻고 싶어 해도 사용자가 여기서 끝낸다. 남은 질문은 모두 나중으로 두고(꼭 필요한 질문도) 사양 검토로 간다.
  finishIntake(projectId) {
    check(!this.draining, m('srvcards.draining'), 409);
    const project = this.intakeOf(projectId);
    check(project.intake.status === 'waiting', m('srvcards.state.cannotFinish'), 409);
    check(!hasSuggestRequest(this, projectId) && !project.intake.questions.some(q => q.suggesting), m('srvcards.state.suggestingConfirm'), 409);
    let left = 0;
    for (const q of project.intake.questions.filter(x => x.status === 'open')) {
      delete q.draft;
      q.status = 'later';
      left += 1;
    }
    project.intake.status = 'review';
    project.intake.complete = true;      // 사람이 직접 마무리했다
    this.store.put('projects', project);
    this.store.event('project.intake_finished_early', { projectId, round: project.intake.round, left }, this.now());
    return project;
  },
  // 결정함·음성용 한꺼번에 동작. recommended: 답하지 않은 질문의 초안을 추천으로 채운다(보내지는 않는다). next: 답하지 않은 선택 질문은 나중으로 두고 보낸다.
  // submit: 모든 열린 질문에 초안이 있을 때만 보낸다.
  intakeAll(projectId, action) {
    check(!this.draining, m('srvcards.draining'), 409);
    const project = this.intakeOf(projectId);
    check(project.intake.status === 'waiting', m('srvcards.state.cannotAnswer'), 409);
    check(['recommended', 'next', 'submit', 'finish'].includes(action), m('srvcards.state.checkAction'));
    if (action === 'finish') return this.finishIntake(projectId);
    if (action === 'next') return this.submitIntake(projectId, { rest: 'later' });
    if (action === 'submit') return this.submitIntake(projectId);
    for (const q of project.intake.questions.filter(x => x.status === 'open' && !x.draft && x.recommended)) q.draft = { value: q.recommended,
      by: 'recommended', at: this.now() };
    this.store.put('projects', project);
    return project;
  },
  // 요구사항 원문을 고친다(setup·멈춤·질문 대기 단계). 지난 원문은 requirementRevisions에 남기고 접근 단서 제안과 인용 검증은 최신 원문으로 한다.
  // 이미 사양에 들어간 값의 인용이 새 원문(과 사용자 직접 답)에 없으면 그 값은 "출처 사라짐"으로 표시해 사양 검토에서 다시 확인하게 한다.
  async reviseRequirement(projectId, input = {}, { by = 'local' } = {}) {
    check(!this.draining, m('srvcards.draining'), 409);
    const project = this.intakeOf(projectId);
    check(['setup', 'failed', 'waiting'].includes(project.intake.status), m('srvcards.state.cannotRevise'), 409);
    const value = text(input.text, '요구사항', 16000);
    const now = this.now();
    if (value !== project.intake.requirement) {
      project.intake.requirementRevisions = [...(project.intake.requirementRevisions || []), { text: project.intake.requirement, at: now, by }].slice(-10);
      project.intake.requirement = value;
      await this.markLostSources(project);      // 인용이 요구사항·직접 답·첨부 어디에도 없으면 출처 사라짐, 다시 있으면 표시를 거둔다
      this.store.transaction(() => {      // 기다린 사이 다른 곳이 바꾼 자동 진행·방해금지·역할 값을 옛 문서로 덮어쓰지 않도록, 다시 읽고 이 요청이 바꾼 접수 필드 셋만 쓴다(D30)
        this.store.update('projects', projectId, fresh => {
          fresh.intake.requirementRevisions = project.intake.requirementRevisions;
          fresh.intake.requirement = project.intake.requirement;
          fresh.intake.sources = project.intake.sources;
        });
        this.store.event('project.requirement_revised', { projectId, by }, now);
      });
      await this.proposeAccess(projectId, value, 'intake');
    }
    if (input.retry === true && project.intake.status === 'failed') return this.retryIntake(projectId);
    return this.store.get('projects', projectId);
  },
  // 사양 확정: spec.json(데이터 폴더, 정본)과 사람이 읽는 문서(<날짜>-<키워드>.md)를 쓴다. 같은 이름이 있으면 덮지 않고 번호를 붙인다.
  async confirmIntake(projectId, { keyword } = {}) {
    const project = this.intakeOf(projectId);
    check(project.intake.status === 'review', m('srvcards.state.noSpec'), 409);
    const open = requiredProposalsOpen(project.intake);
    check(!open.length, m('srvcards.state.checkProposals', m('srvcards.comma', ...open.map(specFieldMsg))), 409);
    check(!this.draining, m('srvcards.draining'), 409);
    if (keyword !== undefined) {
      check(typeof keyword === 'string' && KEYWORD.test(keyword) && keyword.length <= 40, m('srvcards.state.keyword'));
      project.intake.keyword = keyword;
    }
    project.intake.status = 'confirming';      // 두 번 눌러도 한 번만 확정한다(파일을 쓰기 전에 저장)
    this.store.put('projects', project);
    this.intakeConfirming.add(projectId);
    try {
      const confirmed = await this.confirmIntakeNow(projectId, project);
      // 확정했는데 첫 목표 후보가 하나도 없으면(총괄이 회차 안에 주지 않았다) 자동으로 한 번 요청한다. 실패하면 이유가 화면에 남고 「다시 요청」으로 이어 간다.
      if (!(confirmed.intake.firstGoals || []).length) {
        try {
          this.requestFirstGoals(projectId);
        } catch (error) {
          this.firstGoalsFailed(projectId, error.msg ?? error.message);
        }
      }
      return this.store.get('projects', projectId);
    } catch (error) {
      const back = this.intakeOf(projectId);
      back.intake.status = 'review';
      this.store.put('projects', back);
      throw error;
    } finally {
      this.intakeConfirming.delete(projectId);
    }
  },
  // 총괄 제안 칸 하나를 맞음으로 확인하거나 고친다(사양 검토·질문 대기 중). 고친 값은 사용자 답으로 바뀌어 제안보다 항상 우선한다.
  specProposal(projectId, { field, action, value } = {}) {
    check(!this.draining, m('srvcards.draining'), 409);
    const project = this.intakeOf(projectId), intake = project.intake;
    check(['waiting', 'review'].includes(intake.status), m('srvcards.state.cannotEditSpec'), 409);
    check(Object.hasOwn(SPEC_FIELDS, field) && field !== 'workMode', m('srvcards.state.checkField'));
    check(['confirm', 'edit'].includes(action), m('srvcards.state.checkAction'));
    // 「맞음」은 총괄 제안에만, 「고치기」는 값이 있는 모든 칸에 할 수 있다(사용자 답·인용으로 채운 칸도 사용자가 바로 고친다).
    check(action === 'edit' ? Boolean(intake.spec?.[field]) : intake.sources?.[field]?.kind === 'proposal', m('srvcards.state.notProposal'), 409);
    if (action === 'confirm') intake.sources[field] = { ...intake.sources[field], confirmed: true, confirmedBy: 'user', confirmedAt: this.now() };
    else {
      const next = text(value, '값', INTAKE_LIMITS.value);
      intake.spec[field] = next;
      intake.sources[field] = { kind: 'answer', questionId: `edit:${field}`, edited: true, from: intake.sources[field]?.kind || 'proposal' };
    }
    this.store.put('projects', project);
    this.store.event('project.intake_proposal', { projectId, field, action }, this.now());
    return project;
  },
  async confirmIntakeNow(projectId, project) {
    // 「사양 확정」은 확인하지 않은 총괄 제안을 그대로 받아들인다는 뜻이다: 확정 기록에 칸별 출처를 유지한 채 일괄 수락으로 남긴다.
    const accepted = Object.entries(project.intake.sources || {}).filter(([, s]) => s?.kind === 'proposal' && s.confirmed !== true && s.required !== true).map(([key]) => key);
    for (const key of accepted) project.intake.sources[key] = { ...project.intake.sources[key], confirmed: true, confirmedBy: 'bulk', confirmedAt: this.now() };
    if (accepted.length) this.store.event('project.intake_proposals_accepted', { projectId, fields: accepted }, this.now());
    project.intake.revision += 1;
    project.intake.status = 'confirmed';
    project.intake.confirmedAt = this.now();
    const at = kstDate(this.now()), files = {};
    // 정본(spec.json)과 사람이 읽는 문서는 데이터 폴더의 projects/<id>/ 에 둔다(저장소·작업 폴더가 아니다: clone·worktree를 지워도 남고,
    // 요구사항 원문이 저장소 폴더에 남지 않는다). 파일 이름만 기록한다. ROUNDTABLE_SPEC_DIR를 정했을 때만 같은 문서를 그 폴더에도 내보낸다.
    // 이미 이 확정 절차가 쓴 문서 이름은 기록해 두었다가(written) 내보내기 실패 뒤 다시 확정할 때 같은 이름을 덮어쓴다(-2가 하나 더 생기지 않게).
    // 같은 날짜·키워드가 아닌 이름은 다시 쓰지 않고, 우리가 쓰지 않은 같은 이름의 파일은 덮지 않고 번호를 붙인다.
    const writeDocument = async (dir, slot) => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      check(!(await lstat(dir)).isSymbolicLink(), m('srvcards.state.docLink'), 409);
      const base = `${at}-${project.intake.keyword}`;
      const exists = name => access(path.join(dir, name)).then(() => true, () => false);
      const earlier = project.intake.written?.[slot];
      let name = earlier && new RegExp(`^${base}(-\\d+)?\\.md$`).test(earlier) && await exists(earlier) ? earlier : `${base}.md`;
      for (let n = 2; name !== earlier && await exists(name); n++) name = `${base}-${n}.md`;
      await writePrivateFile(path.join(dir, name), specMarkdown(project, project.intake, at));      // 요구사항 원문이 들어 있어 0600
      project.intake.written = { ...project.intake.written, [slot]: name };
      // 이름만 따로 저장한다: project(메모리)는 이미 confirmed로 바뀌어 있어 통째로 저장하면 마지막 트랜잭션 전에 죽을 때 confirmed인데
      // 첫 목표 후보(goalChoices)가 없는 상태로 굳는다. 저장된 상태는 확정이 끝날 때까지 confirming으로 둔다.
      const saved = this.store.get('projects', project.id);
      saved.intake.written = project.intake.written;
      this.store.put('projects', saved);
      return name;
    };
    if (this.dataDir) {
      const dir = path.join(this.dataDir, 'projects', project.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      check(!(await lstat(dir)).isSymbolicLink(), m('srvcards.state.specLink'), 409);
      await writePrivateFile(path.join(dir, 'spec.json'), { version: 1, projectId: project.id, name: project.name, ...project.intake }, { indent: 2 });
      files.spec = 'spec.json';
      files.document = await writeDocument(dir, 'document');
    }
    if (this.specExportDir) files.exported = await writeDocument(this.specExportDir, 'exported');
    project.intake.files = files;
    project.intake.goalChoices = project.intake.firstGoals.map((g, index) => ({
      id: id(),
      index,
      status: 'proposed',
      ...suggestionChoice(g, project.intake),
      ...(project.intake.planApprovalRequired === true && g.verifyCommand && !g.fromAttachment ? { verifyCommand: g.verifyCommand } : {})
    }));
    this.initAutonomyPolicy(project);      // 사양의 decisions 문장으로 자율 정책 기본값을 채운다(이미 있으면 그대로)
    this.store.transaction(() => {
      this.store.put('projects', project);
      this.store.event('project.intake_confirmed', { projectId, revision: project.intake.revision }, this.now());
    });
    return project;
  },
  // 사양을 고쳐 달라는 사용자의 지시: 답으로 남기고 한 회차 더 돈다(회차 수에는 상한이 없다).
  reviseIntake(projectId, note) {
    const project = this.intakeOf(projectId);
    check(['review', 'confirmed'].includes(project.intake.status), m('srvcards.state.cannotEdit'), 409);
    const value = text(note, '고칠 내용', 2000);
    project.intake.questions.push({ id: `fix:${hash(value).slice(0, 8)}:${project.intake.questions.length}`, field: 'decisions', ...setMsg({}, 'question', m('srvcards.state.fixQuestion')),
      why: '', options: [], recommended: null, recommendedSource: null, blocking: false, status: 'answered', answer: value, answeredBy: 'typed',
      answeredAt: this.now() });
    project.intake.correction = { text: value, at: this.now() };      // 이어지는 회차는 이 말에 해당하는 칸을 이전 답이 있어도 새 제안으로 바꿀 수 있다(가장 최근의 사용자 뜻)
    this.store.put('projects', project);
    this.intakeRound(projectId);
    return this.store.get('projects', projectId);
  },
};
