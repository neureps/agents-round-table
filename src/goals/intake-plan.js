// 계획 시작 승인만 저장한다. 접근/도구 허용이나 검증 통과를 만들지 않는다.
import { testsMentioned, testCommandCandidates } from './test-mentions.js';
import { isNight, nightEnds } from './autopilot/common.js';
import { createHash } from 'node:crypto';
import { check, id, text } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import path from 'node:path';
import { QUICK_MINUTES } from './tasks.js';
import { safeRunnerCommand } from './spec-goal.js';
import { actorFrom } from '../core/actor.js';
import { needsGap, codexIgnores, autoAddable, normalizeNeeds, needsWorkShell, isCodexExecutor } from './quiet/needs.js';
import { executionEnded } from './states.js';
import { allow, require as requirePermission } from '../core/permissions.js';
import { rememberCardAccess } from './quiet-off-allow.js';
import { m, setMsg } from '../../public/i18n/index.js';
import { projectText } from '../core/reply-language.js';
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const OFFER_NEEDS = 48;      // 목표 6개 × 목표마다 최대 8개
// 아직 시작하지 않은 후보 전부(승인한 것 포함): 접근은 승인 뒤에도 시작 전이면 허용할 수 있어야 한다.
const unstarted = project => ({ candidates: (project.intake?.goalChoices || []).filter(c => c.status === 'proposed').map(c => ({ index: c.index })) });
// 앱이 스스로 넣지 않은 검증 명령(첨부에서 나온 목표, 이어 붙인 명령)과 코드베이스 파악의 후보: 사용자가 눌러야만 목표에 들어간다.
const planWords = (project, goal) => [goal.title, goal.description, project.intake?.spec?.done];
const verifyHints = (project, candidates) => Object.fromEntries(candidates.filter(c => !c.verifyCommand).map(c => {
  const goal = project.intake.firstGoals?.[c.index] || {}, shared = project.intake.codebaseProfile?.verifyCommands || [];
  const tests = testsMentioned(...planWords(project, goal)), known = goal.verifySuggested?.length ? goal.verifySuggested : shared;
  const commands = known.length || !tests ? known : testCommandCandidates([...planWords(project, goal), project.intake.spec?.outcome, project.intake.spec?.constraints, project.intake.requirement].join('\n'));
  return [c.index, { commands, attachment: Boolean(goal.fromAttachment), ...(tests ? { tests: true } : {}) }];
}));
const candidate = (project, choice) => {
  const g = project.intake?.firstGoals?.[choice.index] || {};
  return {
    id: choice.id || `${project.id}:${choice.index}`,
    index: choice.index,
    title: g.title || '',
    description: g.description || '',
    ...(g.rationale ? { rationale: g.rationale } : {}),
    ...(g.autonomy ? { autonomy: g.autonomy } : {}),
    ...(g.autonomyReason ? { autonomyReason: g.autonomyReason } : {}),
    ...(g.fromAttachment ? { fromAttachment: g.fromAttachment } : {}),
    ...(choice.files?.length ? { files: choice.files } : {}),
    ...(choice.filesRevision ? { filesRevision: choice.filesRevision } : {}),
    ...(choice.verifyCommand ? { verifyCommand: choice.verifyCommand } : {}),
    ...(choice.minutes ? { minutes: choice.minutes } : {}),
    ...(typeof choice.delegateDecision === 'boolean' ? { delegateDecision: choice.delegateDecision } : {}),
    ...(choice.editRevision ? { editRevision: choice.editRevision } : {})
  };
};
export function planFiles(files) {
  check(Array.isArray(files) && files.length <= 28, m('srvcards.plan.tooManyFiles'));
  const result = files.map(value => {
    check(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 1000, m('srvcards.plan.checkPath'));
    const name = value.trim().replaceAll('\\', '/');
    check(!path.posix.isAbsolute(name) && !/^[A-Za-z]:/.test(name) && !name.includes('\0')
      && name.split('/').every(part => part && !part.startsWith('.')), m('srvcards.plan.plainPath'));
    return name;
  });
  return [...new Set(result)];
}
export function completionContract(project) {
  const i = project.intake;
  return { projectId: project.id, revision: i.revision || 0, spec: i.spec || {}, sources: i.sources || {}, folder: i.folder,
    attachments: (i.attachments || []).map(({ id, name, hash, kind }) => ({ id, name, hash, kind })) };
}
export function planContext(project) {
  const i = project.intake, roles = project.roles;
  return { ...completionContract(project),
    roles: roles ? { preset: roles.preset, ...(roles.preset === 'pair' ? { coordinatorId: roles.leadSessionId } : {}), lead: roles.lead, worker: roles.worker, reviewer: roles.reviewer } : null,
    roleChange: project.roleChange?.id || null };

}
export const publicOffer = offer => (offer ? { digest: offer.digest, pick: offer.pick } : null);
// 시작할 때 늘 묻는 두 가지(아직 꺼져 있는 것만 줄이 된다): 작업 폴더 셸(Claude)과 네트워크.
const standardNeeds = project => {
  const shell = project?.autonomyPolicy?.shell || {};
  return [...(shell.workFolder === true || isCodexExecutor(project) ? [] : [{ kind: 'shell', value: 'workFolder' }]), ...(shell.workFolder === true && shell.network === true ? [] : [{ kind: 'network', value: '패키지 설치' }])];
};
const sameRow = (a, b) => a.expands.some(x => b.expands.some(y => x.kind === y.kind && x.value === y.value));
// 그 줄이 왜 필요한지: 같은 접근을 요구한 목표 이름(셸 스위치는 인터넷·셸 요구를 모두 모은다).
const whyOf = (row, gaps) => {
  const keys = new Set(row.expands.map(n => n.value));
  const hits = gaps.filter(g => (row.kind === 'shell' ? (g.kind === 'network' || (g.kind === 'shell' && keys.has(g.value)) || (keys.has('workFolder') && /Command$/.test(g.kind))) && (keys.has('workFolder') || g.kind !== 'shell') : keys.has(g.value)));
  return [...new Set(hits.map(g => [g.goal, g.kind === 'shell' ? '' : g.value].filter(Boolean).join(' — ')).filter(Boolean))].slice(0, 4);
};
export const intakePlan = {
  setPlanFiles(projectId, index, input) {
    const project = this.intakeOf(projectId), snapshot = this.intakePlanSnapshot(project);
    check(project.intake.status === 'confirmed' && input?.planDigest === snapshot.digest, m('srvcards.plan.changed'), 409);
    const choice = project.intake.goalChoices?.find(c => c.index === index && c.status === 'proposed');
    check(choice && snapshot.candidates.some(c => c.index === index), m('srvcards.plan.noCandidate'), 404);
    const files = planFiles(input.files);
    if (JSON.stringify(files) === JSON.stringify(choice.files || [])) return { digest: snapshot.digest, files };
    check(!choice.requestId || !this.store.get('meta', `quick-goal:${choice.requestId}`), m('srvcards.plan.alreadyMade'), 409);
    if (files.length) choice.files = files; else delete choice.files;
    choice.filesRevision = (choice.filesRevision || 0) + 1;
    project.intake.planApprovalRequired = true;
    this.store.put('projects', project);
    this.store.event('project.plan_files_changed', { projectId, index, count: files.length }, this.now());
    return { digest: this.intakePlanSnapshot(project).digest, files };
  },
  setPlanCandidate(projectId, index, input) {
    check(input && typeof input === 'object' && !Array.isArray(input), m('srvcards.plan.checkInput'));
    const allowed = new Set(['planDigest', 'title', 'description', 'files', 'verifyCommand', 'minutes', 'delegateDecision', 'skip']);
    const unknown = Object.keys(input).filter(k => !allowed.has(k));
    check(!unknown.length, m('srvcards.parse.unknownItems', unknown.join(', ')));
    const project = this.intakeOf(projectId), snapshot = this.intakePlanSnapshot(project);
    check(project.intake.status === 'confirmed' && input?.planDigest === snapshot.digest, m('srvcards.plan.changed'), 409);
    const choice = project.intake.goalChoices?.find(c => c.index === index && c.status === 'proposed');
    check(choice && snapshot.candidates.some(c => c.index === index), m('srvcards.plan.noCandidate'), 404);
    check(!choice.requestId || !this.store.get('meta', `quick-goal:${choice.requestId}`), m('srvcards.plan.alreadyMade'), 409);

    if (input.skip === true) {
      choice.status = 'skipped';
      project.intake.planApprovalRequired = true;
      this.store.put('projects', project);
      this.syncContinuation(projectId);
      this.store.event('project.plan_candidate_changed', { projectId, index, action: 'skip' }, this.now());
      return { digest: this.intakePlanSnapshot(project).digest, skipped: true };
    }

    let changed = false;
    if (input.title !== undefined) {
      const newTitle = text(input.title, '목표 제목', 120);
      const oldTitle = project.intake.firstGoals[index]?.title || '';
      if (newTitle !== oldTitle) {
        project.intake.firstGoals[index].title = newTitle;
        changed = true;
      }
    }
    if (input.description !== undefined) {
      check(typeof input.description === 'string' && input.description.length <= 4000, m('srvcards.plan.checkDescription'));
      const newDesc = input.description.trim();
      const oldDesc = project.intake.firstGoals[index]?.description || '';
      if (newDesc !== oldDesc) {
        project.intake.firstGoals[index].description = newDesc;
        changed = true;
      }
    }
    if (input.files !== undefined) {
      const files = planFiles(input.files);
      if (JSON.stringify(files) !== JSON.stringify(choice.files || [])) {
        if (files.length) choice.files = files; else delete choice.files;
        choice.filesRevision = (choice.filesRevision || 0) + 1;
        changed = true;
      }
    }
    if (input.verifyCommand !== undefined) {
      if (input.verifyCommand === null || input.verifyCommand === '') {
        if (choice.verifyCommand !== undefined) {
          delete choice.verifyCommand;
          changed = true;
        }
      } else {
        check(typeof input.verifyCommand === 'string', m('srvcards.plan.checkCommand'));
        const cmd = safeRunnerCommand(input.verifyCommand);
        check(cmd, m('srvcards.plan.badCommand'), 400);
        if (choice.verifyCommand !== cmd) {
          choice.verifyCommand = cmd;
          changed = true;
        }
      }
    }
    if (input.minutes !== undefined) {
      if (input.minutes === null) {
        if (choice.minutes !== undefined) {
          delete choice.minutes;
          changed = true;
        }
      } else {
        check(QUICK_MINUTES.includes(input.minutes), m('srvcards.plan.minutes'), 400);
        if (choice.minutes !== input.minutes) {
          choice.minutes = input.minutes;
          changed = true;
        }
      }
    }
    if (input.delegateDecision !== undefined) {
      if (input.delegateDecision === null) {
        if (choice.delegateDecision !== undefined) {
          delete choice.delegateDecision;
          changed = true;
        }
      } else {
        check(typeof input.delegateDecision === 'boolean', m('srvcards.plan.checkDelegate'), 400);
        check(!input.delegateDecision || (project.roles && project.roles.preset !== 'solo'), m('srvcards.plan.noDelegate'), 409);
        if (choice.delegateDecision !== input.delegateDecision) {
          choice.delegateDecision = input.delegateDecision;
          changed = true;
        }
      }
    }

    if (changed) {
      choice.editRevision = (choice.editRevision || 0) + 1;
      project.intake.planApprovalRequired = true;
      this.store.put('projects', project);
      this.store.event('project.plan_candidate_changed', { projectId, index }, this.now());
      return { digest: this.intakePlanSnapshot(project).digest, candidate: candidate(project, choice) };
    }
    return { digest: snapshot.digest, candidate: candidate(project, choice) };
  },
  // 대기 중인 목표 후보를 계획에서 뺀다(사용자의 누름·총괄 대화의 지시). 빼는 일은 범위를 줄일 뿐이라 남은 후보의 승인은 그대로다.
  // 완료 장부에는 「범위에서 제외」로 남긴다: 「끝내지 못한 일」로 다시 묻지 않는다.
  droppableCandidates(project) {
    return (project?.intake?.status === 'confirmed' ? project.intake.goalChoices || [] : []).filter(c => (c.status === 'proposed' || (c.status === 'starting' && !c.runId && !this.intakeStartingGoals?.has(`${project.id}:${c.index}`)))
      && !(c.requestId && this.store.get('meta', `quick-goal:${c.requestId}`)) && project.intake.firstGoals?.[c.index]);
  },
  findCandidate(project, ref) {
    const wanted = String(ref ?? '').trim().replace(/^\[|\]$/g, '');
    return this.droppableCandidates(project).find(c => (c.id || `${project.id}:${c.index}`) === wanted || String(c.index) === wanted) || null;
  },
  dropPlanCandidate(projectId, ref, { reason = '', channel = 'local', record = true } = {}) {
    const project = this.intakeOf(projectId), choice = this.findCandidate(project, ref);
    check(choice, m('srvcards.plan.dropGone'), 409);
    const key = choice.id || `${projectId}:${choice.index}`, title = String(project.intake.firstGoals[choice.index].title || '');
    const said = String(reason || '').trim() || projectText(project, '사용자가 계획에서 뺐습니다.', 'The user removed it from the plan.');
    choice.status = 'skipped';choice.dropped = true;
    if (project.autopilot?.needsPerson?.index === choice.index) project.autopilot.needsPerson = null;
    this.store.put('projects', project);
    const synced = this.syncContinuation(projectId, { force: true }) || this.store.get('projects', projectId);
    const item = synced.continuation?.items.find(i => i.id === key);
    if (item) {
      item.exclusion = { at: this.now(), by: channel, reason: said.slice(0, 600), contentDigest: item.contentDigest, contractDigest: synced.continuation.contractDigest };
      item.status = 'excluded';
      this.store.put('projects', synced);
      this.store.event('project.scope_excluded', { projectId, itemId: key }, this.now());
    }
    this.intakeCloseEmptyDeferral(projectId);
    this.store.event('project.plan_candidate_changed', { projectId, index: choice.index, action: 'drop' }, this.now());
    if (record) {
      const summary = m('srvcards.plan.dropped', title), at = this.now();
      const row = setMsg({ id: `chat-action:drop:${key}:${at}`, kind: 'chat-action', projectId, deliveryId: null, n: 0, type: 'drop_candidate', status: 'applied', at, appliedAt: at, userText: '', actor: { role: 'user', channel }, args: { candidateId: key }, needsClick: false, reason: null }, 'summary', summary);
      this.store.put('meta', row);
      this.recordChatAction(row);
    }
    return { dropped: key, title };
  },
  completionContractDigest(project) { return digest(completionContract(project)); },
  planCandidateDigest(project, choice) { return digest(candidate(project, choice)); },
  intakeGoalDigest(project, choice) { return digest({ context: planContext(project, this.planGrants(project.id)), goal: candidate(project, choice) }); },
  planGrants(projectId) {
    if (!this.dataDir) return [];
    try { return JSON.parse(this.readGrantsSync(projectId)).grants?.filter(g => g.status === 'granted') || []; }
    catch (error) { return error.code === 'ENOENT' ? [] : { unavailable: true }; }
  },
  planGoalAuthorization(project, choice) {
    const approved = project.intake.planApproval;
    if (!approved || approved.contextDigest !== digest(planContext(project, this.planGrants(project.id)))) return null;
    const goal = candidate(project, choice);
    return approved.candidates.find(c => c.id === goal.id && c.digest === digest(goal)) || null;
  },
  intakePlanSnapshot(project) {
    const grants = this.planGrants(project.id), context = planContext(project, grants);
    const candidates = (project.intake.goalChoices || []).filter(c => c.status === 'proposed' && !this.planGoalAuthorization(project, c))
      .map(c => candidate(project, c));
    return { contextDigest: digest(context), digest: digest({ context, candidates }), candidates, grants };
  },
  // 승인 전 점검: 아직 시작하지 않은 후보들이 적은 needs 중 지금 자율 정책이 덮지 못하는 것(방해금지를 켜기 전에 사용자가 한 번에 허용하도록 보여 준다).
  planNeedsGap(project, snapshot, redact = false) {
    const goals = project.intake?.firstGoals || [], seen = new Set(), out = [];
    for (const candidate of snapshot.candidates || []) {
      const goal = goals[candidate.index], implied = needsWorkShell(project, goal, { done: project.intake?.spec?.done }) ? [{ kind: 'shell', value: 'workFolder' }] : [];
      for (const need of [...implied, ...needsGap(project, goal?.needs).filter(n => !codexIgnores(project, n))]) {
        const key = `${need.kind}:${need.value}`;
        if (!seen.has(key)) { seen.add(key);out.push({ ...need, ...(redact && need.kind === 'readFolder' ? { value: need.value.split('/').filter(Boolean).at(-1) || '폴더' } : {}), auto: autoAddable(need), goal: String(goals[candidate.index]?.title || '').slice(0, 80) }); }
      }
    }
    return out;
  },
  // 「지금은 보류」한 계획에 결정할 후보가 하나도 남지 않았으면(후보를 모두 목표로 만들었거나 건너뜀) 보류 표시를 닫는다. 카드는 후보가 없으면 나오지 않는데 표시만 남으면 「승인 대기」로 멈춘 채 아무도 결정할 수 없었다.
  intakeCloseEmptyDeferral(projectId) {
    const project = this.store.get('projects', projectId);
    if (!project?.intake?.planDeferred || project.intake.status !== 'confirmed') return false;
    if (this.intakePlanSnapshot(project).candidates.length) return false;
    project.intake.planDeferred = null;
    this.store.put('projects', project);
    this.store.event('project.plan_deferral_closed', { projectId, reason: 'no-candidates-left' }, this.now());
    return true;
  },
  // 에이전트에게 허용할 것(「필요한 접근」 카드와 같은 항목). 사용자가 프로젝트를 시작할 때 한 번에 정한다(사용자 의견 2026-11-29).
  // scope: plan(계획 승인: 필요한 것 + 늘 묻는 셸·네트워크) · quick(새 목표: 같음, text가 그 목표) · policy(자율 정책: 필요한 것) · quiet(방해금지 켜기: 끝나지 않은 목표에 필요한 것과 거절된 것).
  // needed인 줄은 미리 체크한다(원격을 바꿀 수 있는 것은 제외). 허용할 것이 없거나 접근을 넓힐 수 없는 주소면 null. push·삭제·비밀·과금은 어느 줄에도 없고 늘 묻는다.
  planAccessOffer(project, actor = actorFrom({}), { scope = 'policy', text = '' } = {}) {
    if (!allow(actor, 'widenPolicy') || !project) return null;
    const gaps = this.accessNeedsFor(project, scope, text);
    const plain = ({ kind, value, note }) => ({ kind, value, ...(note ? { note } : {}) });
    const needed = this.accessCardPlan(project, gaps.map(plain), { max: OFFER_NEEDS }).pick;
    const rows = needed.map(row => ({ row, needed: true }));
    if (scope === 'plan' || scope === 'quick') {
      const standard = standardNeeds(project);
      for (const row of this.accessCardPlan(project, standard, { max: OFFER_NEEDS }).pick) if (!needed.some(n => sameRow(n, row))) rows.push({ row, needed: false });
    }
    if (!rows.length) return null;
    const shown = value => (actor.redact ? String(value).split('/').filter(Boolean).at(-1) || '' : value);
    // Codex는 작업 폴더 시험을 이 허용 없이도 실행한다: 「꼭 필요하지 않음」만 적으면 시험이 안 도는 것처럼 읽혀 무엇에 필요한지 적는다.
    const codexTests = isCodexExecutor(project) && (project.intake?.firstGoals || []).some(goal => testsMentioned(...planWords(project, goal)));
    return { digest: digest(rows.map(r => r.row.expands)), expands: rows.map(r => r.row.expands),
      pick: rows.map(({ row: p, needed: wanted }, index) => ({ index, kind: p.kind, what: p.what, value: /Folder$/.test(p.kind) ? shown(p.value) : p.value, risky: p.risky, needed: wanted,
        why: wanted ? whyOf(p, gaps) : [], ...(codexTests && !wanted && p.kind === 'shell' ? { codexTests: true } : {}), ...(p.whatMsg ? { whatMsg: p.whatMsg } : {}), ...(p.valueMsg && !(actor.redact && /Folder$/.test(p.kind)) ? { valueMsg: p.valueMsg } : {}) })) };
  },
  accessNeedsFor(project, scope, text = '') {
    if (scope === 'quick') return (needsWorkShell(project, { title: String(text).slice(0, 4000) }) ? [{ kind: 'shell', value: 'workFolder', goal: '' }] : []);
    const choices = project.intake?.goalChoices || [];
    if (scope !== 'quiet') return this.planNeedsGap(project, unstarted(project));
    const open = choices.filter(c => c.status === 'proposed' || (c.runId && !executionEnded(this.store.peek('runs', c.runId)?.status || 'completed')));
    const denied = this.store.peekWhere('runs', 'projectId', project.id).filter(r => !executionEnded(r.status)).flatMap(r => (r.quietDeniedAccess || []).map(d => d.need).filter(Boolean));
    return [...this.planNeedsGap(project, { candidates: open }), ...needsGap(project, denied, { max: OFFER_NEEDS }).map(n => ({ ...n, goal: '' }))];
  },
  // 고른 접근 허용: 사용자가 직접 누른 요청만. 더하는 일은 접근 카드와 같은 widenPolicyWithNeeds 하나다.
  async allowPlanAccess(projectId, input = {}, services = {}) {
    check(!services.viaChat && !services.quietLead, m('srvquiet.record.userWidens'), 403);
    const actor = actorFrom(services);
    requirePermission(actor, 'widenPolicy');
    const project = this.store.get('projects', projectId);
    check(project, m('srvgoals.common.noProject'), 404);
    const scope = ['plan', 'quick', 'quiet'].includes(input.scope) ? input.scope : 'policy';
    const offer = this.planAccessOffer(project, actor, { scope, text: typeof input.text === 'string' ? input.text : '' });
    check(offer && input.digest === offer.digest, m('srvcards.plan.accessChanged'), 409);
    const chosen = [...new Set((Array.isArray(input.picks) ? input.picks : []).map(Number))].filter(i => Number.isInteger(i) && offer.expands[i]);
    check(chosen.length > 0, m('srvquiet.record.pick'), 400);
    const allowed = chosen.flatMap(i => offer.expands[i]);
    const { changed, manual } = await this.widenPolicyWithNeeds(projectId, allowed, { max: OFFER_NEEDS, inPlace: true });
    const left = new Set(manual.map(n => `${n.kind}:${n.value}`));
    this.store.put('projects', rememberCardAccess(this.store.get('projects', projectId), normalizeNeeds(allowed, { max: OFFER_NEEDS }).filter(n => !left.has(`${n.kind}:${n.value}`))));
    this.store.event('project.plan_access_allowed', { projectId, scope, count: chosen.length, changed, manual: manual.length }, this.now());
    return { policyChanged: changed, manual };
  },
  intakePlanItems(project, options = {}) {
    const actor = actorFrom(options);
    if (project.intake?.status !== 'confirmed' || (!project.intake.planApprovalRequired && !project.intake.planApproval)) return [];
    const snapshot = this.intakePlanSnapshot(project);
    if (!snapshot.candidates.length) return [];
    const spec = project.intake.spec || {};
    const fields = ['outcome', 'scope_in', 'scope_out', 'constraints', 'limits', 'hardware', 'decisions', 'done'];
    return [{ id: `intake:${project.id}:plan`, ...(this.hardStopWaiting?.(project.id) ? setMsg({}, 'held', m('srvcards.hard.heldPlan')) : {}), projectId: project.id, title: project.name, ...setMsg({}, 'who', m('srvcards.who.lead')), kind: 'intakeplan',
      here: true, pageOnly: true, page: 'intake', notify: true, info: false,
      ...setMsg({}, 'summary', m('srvcards.plan.summary', project.intake.planDeferred ? m('srvcards.plan.deferred') : '', snapshot.candidates.length)), planDigest: snapshot.digest,
      plan: { candidates: snapshot.candidates, fields: Object.fromEntries(fields.filter(k => spec[k]).map(k => [k, maskSecrets(String(spec[k]))])),
        folder: actor.redact ? project.intake.folder?.split('/').at(-1) : project.intake.folder,
        codebaseProfile: project.intake.codebaseProfile || null,
        hasAttachments: Boolean(project.intake.attachments?.length),
        mode: project.autopilot?.mode || 'step', roles: project.roles ? { preset: project.roles.preset, lead: project.roles.lead,
          worker: project.roles.worker, reviewer: project.roles.reviewer } : null,
        canDelegate: Boolean(project.roles && project.roles.preset !== 'solo'),
        needsGap: this.planNeedsGap(project, snapshot, actor.redact),
        accessOffer: publicOffer(this.planAccessOffer(project, actor, { scope: 'plan' })), verifyHints: verifyHints(project, snapshot.candidates),
        access: Array.isArray(snapshot.grants) ? snapshot.grants.map(g => ({ kind: g.kind, value: maskSecrets(String(g.value)), tool: g.tool })) : null },
      options: [{ id: 'approve', ...setMsg({}, 'label', m('srvcards.plan.approve')), text: 'none' }, { id: 'later', ...setMsg({}, 'label', m('srvcards.plan.later')), text: 'none' }] }];
  },
  approveIntakePlan(projectId, option, payload, options = {}) {
    const { quietLead = false } = options, actor = actorFrom(options);
    check(['approve', 'later'].includes(option), m('srvcards.plan.checkAction'));
    const project = this.intakeOf(projectId), snapshot = this.intakePlanSnapshot(project);
    check(project.intake.status === 'confirmed' && snapshot.candidates.length && payload?.planDigest === snapshot.digest,
      m('srvcards.plan.changedOrDone'), 409);
    if (option === 'later') {
      project.intake.planDeferred = { digest: snapshot.digest, at: this.now(), policyRevision: project.autonomyPolicy?.revision ?? 0 };
      project.intake.planApprovalRequired = true;
      this.store.put('projects', project);
      return { deferred: true };
    }      // 보류는 완료·건너뜀·승인이 아니다
    check(quietLead || !this.hardStopWaiting?.(projectId), m('srvcards.hard.heldPlan'), 409);
    check(Array.isArray(snapshot.grants), m('srvcards.plan.noGrants'), 409);
    check(payload.delegateDecisions === undefined || typeof payload.delegateDecisions === 'boolean', m('srvcards.plan.checkDelegation'));
    check(payload.candidateDecisions === undefined || (payload.candidateDecisions && typeof payload.candidateDecisions === 'object' && !Array.isArray(payload.candidateDecisions)), m('srvcards.plan.checkPerCandidate'));

    const choiceMap = new Map((project.intake.goalChoices || []).map(ch => [ch.index, ch]));
    const candDecisions = snapshot.candidates.map(c => {
      let candDelegate;
      const cDec = payload.candidateDecisions;
      if (cDec && (c.index in cDec || String(c.index) in cDec || c.id in cDec)) {
        const val = c.index in cDec ? cDec[c.index] : String(c.index) in cDec ? cDec[String(c.index)] : cDec[c.id];
        check(typeof val === 'boolean', m('srvcards.plan.boolean'), 400);
        candDelegate = val;
      } else if (payload.delegateDecisions !== undefined) {
        candDelegate = payload.delegateDecisions === true;
      } else {
        const ch = choiceMap.get(c.index);
        candDelegate = ch?.delegateDecision === true;
      }
      return { c, delegate: Boolean(candDelegate) };
    });
    const anyDelegate = candDecisions.some(cd => cd.delegate);
    check(!anyDelegate || (project.roles && project.roles.preset !== 'solo'), m('srvcards.plan.noDelegate'), 409);

    project.intake.planDeferred = null;
    if (project.autopilot?.stopped?.completion) project.autopilot.stopped = null;
    project.intake.planApprovalRequired = true;
    const old = project.intake.planApproval, candidates = old?.contextDigest === snapshot.contextDigest ? old.candidates : [];
    const allDelegate = candDecisions.every(cd => cd.delegate);
    project.intake.planApproval = {
      version: 1,
      contextDigest: snapshot.contextDigest,
      snapshotDigest: snapshot.digest,
      approvalDigest: digest({ snapshot: snapshot.digest, delegateDecisions: allDelegate, candidateDelegates: candDecisions.map(cd => [cd.c.id, cd.delegate]) }),
      approvedAt: this.now(),
      by: quietLead ? 'quiet-lead' : actor.channel,
      candidates: [...candidates, ...candDecisions.map(({ c, delegate: candDelegate }) => ({
        id: c.id,
        index: c.index,
        digest: digest(c),
        delegateDecisions: candDelegate,
        approvalId: id()
      }))]
    };
    this.store.put('projects', project);
    this.syncContinuation(projectId);
    this.store.event('project.plan_approved', { projectId, digest: snapshot.digest, count: snapshot.candidates.length, delegateDecisions: allDelegate }, this.now());
    // 결함 90: 다음 일을 정하지 못해 선 자동 진행(반복·멈춘 목표 대기·빈 제안)은 사람이 계획을 승인하면 이어 간다. 그 밖의 멈춤(직접 중지·예산 등)은 그대로다.
    const stopped = this.store.get('projects', projectId).autopilot?.stopped;
    if (!quietLead && stopped?.planResumes) {
      try { this.resumeAutopilot(projectId, { by: actor.channel }); }
      catch (error) { return { approved: snapshot.candidates.length, notStarted: error.message }; }      // 정리할 요청이 남았으면 승인만 두고 이유를 돌려준다
    }
    // 결함 104: 밤 쉼은 앱이 스스로 시작하는 목표에만 적용한다. 사람이 직접 승인한 계획의 첫 목표는 밤에도 바로 시작한다.
    const current = this.store.get('projects', projectId), ap = current.autopilot;
    if (!quietLead && !options.viaChat && ap && !ap.stopped && isNight(this.now())) {
      ap.nightPass = { until: nightEnds(this.now()), once: true };ap.nightHold = false;
      this.store.put('projects', current);
    }
    return { approved: snapshot.candidates.length };
  }
};
