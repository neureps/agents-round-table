// 접수 페이지(WO-10g)를 그리는 순수 함수. DOM·네트워크 없음. 본 화면 전체 폭에 요구사항·이번 회차 질문 전부·지난 회차(읽기 전용)·단계별 결정(총괄 정하기·사양 확정·첫 목표)을 보인다.
// 모든 글(질문·답·총괄 제안)은 이스케이프한다. 총괄 제안은 참고일 뿐 근거도 지시도 아니라는 라벨을 항상 붙인다.
import { renderDecisionCards } from './render-decisions.js';
import { renderWorkSummary } from './work-summary.js';
import { renderAttachPanel } from './render-attachments.js';
import { INTAKE_STATUS, specTable } from './render-intake.js';
import { intakeStatus, goalStatus, renderStatusBadge } from './render-status.js';
import { renderAutonomyCard } from './render-autonomy-policy.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
import { workFolderFailure } from '../shared/work-folder-failure.js';
export const REQUIREMENT_EDITABLE = new Set(['setup', 'failed', 'waiting']);
const STAGE_KINDS = new Set(['intakesetup', 'intakespec', 'intakegoal', 'intakeplan', 'intakefail', 'intakenogoals']);
const short = (value, max = 60) => String(value ?? '').split('\n')[0].slice(0, max);

export function intakeProgress(project, { items = [], runs = [], deliveries = [], sessions = [], decisionsComplete = true } = {}) {
  if (project?.intake?.status !== 'confirmed' || items.some(i => i.projectId === project.id && i.kind === 'intakeplan')) return '';
  const mine = runs.filter(r => r.projectId === project.id), linked = new Set((project.intake.goalChoices || []).map(c => c.runId).filter(Boolean));
  const related = mine.filter(r => linked.has(r.id)), pool = related.length ? related : mine;
  const run = [...pool].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  if (!run) {
    const approvedIds = new Set((project.intake.planApproval?.candidates || []).map(c => c.id));
    const approved = decisionsComplete && !project.intake.planDeferred
      && (project.intake.goalChoices || []).some(c => c.status === 'proposed' && approvedIds.has(c.id || `${project.id}:${c.index}`));
    return approved ? `<section class="card" role="status"><strong>${t('qa.approved')}</strong></section>` : '';
  }
  const own = deliveries.filter(d => d.runId === run.id && d.version === run.version).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const last = own.at(-1), completedWork = own.some(d => ['work','review','decision'].includes(d.kind) && d.status === 'succeeded');
  const status = goalStatus(run, { deliveries: own, sessions });
  let label = completedWork ? t('qa.started') : t('qa.registered');
  if (['blocked','paused','limit_reached','cancelled','completed','awaiting_user'].includes(run.status) || ['not_sent','uncertain'].includes(last?.status))
    label = status?.label || t('qa.currentState');
  let stage = status?.label || t('qa.checking');
  if (run.status === 'waiting_review' && !['not_sent','uncertain'].includes(last?.status)) stage = last?.kind === 'review' && last.status === 'running' ? t('qa.reviewing')
    : last?.kind === 'review' && ['queued','claimed','waiting_for_binding'].includes(last.status) ? t('qa.reviewWait') : t('qa.reviewStage');
  const title = short(run.goal || project.intake.firstGoals?.find((_, i) => (project.intake.goalChoices || []).some(c => c.index === i && c.runId === run.id))?.title || t('qa.currentGoal'), 120);
  return `<section class="card" role="status"><strong>${esc(label)}</strong><p>${esc(title)} · ${esc(stage)}</p>`
    + `<button type="button" data-run="${esc(run.id)}">${t('qa.viewGoal')}</button></section>`;
}

export const roundQuestions = intake => (intake?.questions || []).filter(q => q.status === 'open');
// 보내기 상태: 꼭 필요한데 답이 없는 질문, 답하지 않은 선택 질문, 보낼 수 있는가.
// typed: 아직 저장하지 않은 입력(질문 id → 글). 진행을 누르면 이 글도 함께 저장해서 보내므로 답한 것으로 센다.
export const unsavedTyped = (q, typed = {}) => { const text = String(typed[q.id] ?? '').trim();return text && text !== (q.draft?.value ?? '') ? text : ''; };
export function sendState(intake, typed = {}) {
  const open = roundQuestions(intake), missing = open.filter(q => !q.draft && !unsavedTyped(q, typed)), blocking = missing.filter(q => q.blocking);
  return { open: open.length, drafted: open.length - missing.length, missing: missing.length, blocking, optional: missing.length - blocking.length,
    unsaved: open.filter(q => unsavedTyped(q, typed)).length, canSend: open.length > 0 && !blocking.length };
}
const draftLine = (q, typedText = '') => !q.draft ? `<span class="hint">${t('qa.draft.none')}</span>${typedText ? ` <span class="pill warn">${t('qa.draft.unsaved')}</span>` : ''}`
  : q.draft.later ? `<span class="pill">${t('qa.draft.later')}</span> <span class="hint">${t('qa.draft.changeable')}</span>`
  : `<span class="pill">${t('qa.draft.mine')}</span> <span class="pill saved">${t('qa.draft.saved')}</span> <span class="draft-value">${esc(q.draft.value)}</span>${typedText && typedText !== q.draft.value ? ` <span class="pill warn">${t('qa.draft.editing')}</span>` : ''} <span class="hint">${t('qa.draft.untilSubmit')}</span>`;

function questionCard(q, { typed = {} } = {}) {
  const id = esc(q.id), picked = q.draft?.value;
  const chips = q.options.length ? `<div class="quick-choices" role="group" aria-label="${t('qa.choices')}">${q.options.map((o, i) => `<button type="button" ` +
    `data-intake-pick="${id}"`
    + ` data-value="${esc(o)}" aria-pressed="${picked === o}">${esc(o)}</button>`).join('')}</div>` : '';
  const source = q.recommendedSource ? t('qa.source', esc(q.recommendedSource)) : '';
  const recommended = q.recommended ? `<p class="hint intake-rec">${t('qa.recommended')}<strong>${esc(q.recommended)}</strong>${source}</p>` : '';
  const typedValue = typed[q.id] ?? (q.draft?.by === 'typed' ? q.draft.value : '');
  const suggestions = (q.suggestions || []).map(s => `<div class="intake-suggestion"><span class="pill">${t('qa.suggestionTag')}</span>`
    + `<p class="prewrap">${esc(s.text)}</p></div>`).join('');
  const state = q.suggesting ? `<p class="hint" role="status">${t('qa.suggesting')}</p>`
    : q.suggestError ? `<p class="warning-box" role="status">${t('qa.suggestFailed', esc(q.suggestError))}</p>` : '';
  const canSuggest = !q.suggesting;
  return `<section class="card intake-question" data-intake-question="${id}"><div class="section-title"><h3>${esc(q.question)}</h3>`
    + `${q.blocking ? `<span class="badge danger">${t('qa.required')}</span>` : `<span class="badge">${t('qa.optional')}</span>`}</div>${recommended}`
    + `<div class="intake-actions">${q.recommended ? `<button type="button" class="primary" data-intake-rec="${id}">${t('qa.asRecommended')}</button>` : ''}`
    + `${q.blocking ? '' : `<button type="button" data-intake-later="${id}">${t('qa.later')}</button>`}`
    + `${q.draft ? `<button type="button" class="quiet" data-intake-clear="${id}">${t('qa.clear')}</button>` : ''}</div>${chips}`
    + `<p class="intake-draft">${draftLine(q, typedValue && typedValue !== (q.draft?.value ?? '') ? typedValue : '')}</p><details class="advanced-fold" data-adv="question-${id}"${typedValue || (q.blocking && !q.recommended && !q.options.length) ? ' open' : ''}>`
    + `<summary>${t('qa.more')}</summary>`
    + `${q.why ? `<p class="decision-detail">${esc(q.why)}</p>` : ''}`
    + `<label class="decision-text">${t('qa.answerOwn')}<textarea rows="2" maxlength="2000" data-intake-text="${id}" placeholder="${t('qa.ownPlaceholder')}">${esc(typedValue)}</textarea></label>`
    + `<div class="intake-actions"><button type="button" data-intake-typed="${id}">${t('qa.saveAnswer')}</button>`
    + `<button type="button" data-intake-suggest="${id}"${canSuggest ? '' : ' disabled'}>${t('qa.askSuggestion')}</button></div>`
    + `${state}${suggestions}</details></section>`;

}
function pastRounds(intake) {
  const past = (intake.questions || []).filter(q => q.status !== 'open'), rounds = [...new Set(past.map(q => q.round ?? 0))].sort((a, b) => a - b);
  return rounds.map(round => `<details class="advanced-fold intake-past" data-adv="intake-past-${round}">`
    + `<summary>${t('qa.past', round)}</summary><ul>`
    + past.filter(q => (q.round ?? 0) === round).map(q => `<li><strong>${esc(q.question)}</strong><br><span class="hint">${q.status === 'answered'
      ? t('qa.myAnswerIs', esc(q.answer)) : t('qa.draft.later')}</span></li>`).join('') + '</ul></details>').join('');
}
// project: 접수 중인 프로젝트. items: 결정함의 이 프로젝트 항목. typed: 저장하지 않은 입력 글(질문 id → 글). catalog: 총괄 모델 목록.
// 멈춘 접수의 실제 이유·다음 할 일·보낸 세션·거절된 도구·마스킹한 회신 앞부분. 모두 이스케이프한다.
function failurePanel(intake) {
  const f = intake.failure || { reason: intake.error, hint: '', excerpt: '', denials: [], lead: intake.lead };
  const original = (row, key) => row[`${key}Ko`] || row[key];      // 아래 판정은 서버의 한국어 원문을 읽는다(영어 화면에서는 …Ko에 남는다)
  const folderFailure = f.code === 'work_folder_invalid' || workFolderFailure(original(f, 'reason') || original(intake, 'error'));
  const detail = `${original(f, 'reason') || original(intake, 'error') || ''} ${original(f, 'hint') || ''}`;
  const modelFailure = f.code === 'model_not_found' || /모델 설정|모델을 지원하지|모델.*올바르지/.test(detail);
  const materialFailure = (f.denials || []).length > 0 || /첨부|자료.*읽/.test(detail);
  const connectionFailure = !folderFailure && !modelFailure && !materialFailure && /연결|로그인|인증|실행 파일/.test(detail);
  const hint = folderFailure ? t('qa.fail.folderHint') : f.hint;
  const action = folderFailure
    ? (intake.round === 1 && f.status === 'not_sent' ? `<button type="button" data-intake-repair>${t('qa.fail.repair')}</button>` : '')
    : modelFailure ? `<button type="button" data-intake-model-settings>${t('qa.fail.model')}</button>`
    : materialFailure ? `<button type="button" data-intake-materials>${t('qa.fail.materials')}</button>`
    : connectionFailure ? `<button type="button" data-intake-connection>${t('qa.fail.connection')}</button>`
    : `<details class="advanced-fold"><summary>${t('qa.fail.record')}</summary><p>${t('qa.fail.recordNote')}</p></details>`;
  const who = f.lead ? `${esc(f.lead.provider)}${f.lead.model ? ` / ${esc(f.lead.model)}` : ''}${f.lead.effort ? t('qa.effort', esc(f.lead.effort)) : ''}` : '';
  const names = (f.denials || []).map(d => `${esc(d.tool)}${d.target ? ` ${esc(d.target)}` : ''}`).join(', ');
  const denied = (f.denials || []).length ? `<p class="hint">${t('qa.fail.denied', names, f.deniedMore ? esc(f.deniedMore) : '')}</p>` : '';
  return `<section class="card intake-failure" role="status"><h2>${t('qa.fail.title')}</h2><p class="warning-box">${esc(f.reason || intake.error)}</p>`
    + `${hint ? `<p><strong>${t('qa.fail.next')}</strong> ${esc(hint)}</p>` : ''}${denied}${who ? `<p class="hint">${t('qa.fail.lead')}${who}</p>` : ''}`
    + action
    + `${f.excerpt ? `<details class="advanced-fold" data-adv="intake-failure-excerpt"><summary>${t('qa.fail.reply')}</summary><pre ` +
      `class="prewrap">${esc(f.excerpt)}</pre></details>` : ''}`
    + '</section>';
}
// 작업 폴더 밖 파일을 읽지 못했을 때(서버가 감지): 고정 선택지 셋. 「경로 읽기 권한 허용」은 없다.
// 복사하면(작업 폴더의 .roundtable/attachments/, git에서는 제외) 「새로고침(다시 질문 만들기)」을 보인다. 원본이 바뀌면 「새로 첨부」.
export function outsideReadsPanel(intake, changed = {}) {
  const items = (intake.outsideReads || []).filter(r => r.status === 'denied' || r.status === 'moved').map(r => {
    const name = `<strong>${esc(r.name)}</strong>`;
    if (r.status === 'moved' && !r.applied) return `<li>${t('qa.outside.copied', name, esc(r.movedRel))}`
      + ` <button type="button" class="primary" data-outside-regenerate>${t('qa.outside.regen')}</button><span class="hint">${t('qa.outside.regenNote')}</span></li>`;
    if (r.status === 'moved') return `<li>${t('qa.outside.used', name)}${changed[r.id] === true ? ` <span class="pill warn">${t('qa.outside.changed')}</span> <button type="button" data-outside-move="${esc(r.id)}">${t('qa.outside.attach')}</button>` : ''}</li>`;
    return `<li>${t('qa.outside.unread', name)}<div class="intake-actions">`
      + `<button type="button" data-intake-materials>${t('qa.outside.paste')}</button><button type="button" data-requirement-edit>${t('qa.outside.summarize')}</button>`
      + `<button type="button"${r.canMove ? ` data-outside-move="${esc(r.id)}"` : ' disabled'}>${t('qa.outside.move')}</button></div>`
      + `${r.canMove ? '' : `<span class="hint">${t('qa.outside.nopath')}</span>`}</li>`;
  });
  return items.length ? `<section class="card intake-outside" role="status" data-intake-outside><h2>${t('qa.outside.title')}</h2><ul>${items.join('')}</ul></section>` : '';
}
const noticesPanel = intake => {
  const seen = new Set(), items = [];
  for (const n of intake.notices || []) {
    const truncated = /첨부[^\n]*(?:잘려|잘렸|길이 제한)[^\n]*자료당\s*24,000자[^\n]*전체\s*60,000자/.test(n.textKo || n.text || '');
    if (truncated && n.round != null && seen.has(n.round)) continue;
    if (truncated && n.round != null) seen.add(n.round);
    let text = n.text;
    if (truncated) {
      text = t('qa.notice.truncated');
      if (intake.status === 'failed' && intake.failure?.status === 'not_sent' && n.round === intake.round)
        text += t('qa.notice.notSent');
    }
    items.push(`<li>${esc(text)}</li>`);
  }
  return items.length ? `<section class="card intake-notices" role="status"><h2>${t('qa.notice.title')}</h2><ul>${items.join('')}</ul></section>` : '';
};
// 요구사항 원문과 고치기: setup·멈춤·질문 대기에서만 고칠 수 있다. 쓰던 글은 draft로 유지한다.
function requirementBlock(project, { draft = null } = {}) {
  const intake = project.intake, editable = REQUIREMENT_EDITABLE.has(intake.status);
  const editing = editable && draft !== null;
  const revisions = (intake.requirementRevisions || []).length ? `<p class="hint">${t('qa.req.history', intake.requirementRevisions.length)}</p>` : '';
  const view = `<p class="prewrap">${esc(intake.attachmentOnly ? t('qa.req.backlog') : intake.requirement)}</p>`;
  const form = `<div class="requirement-edit"><label>${t('qa.req.edit')}<textarea rows="8" maxlength="16000" data-requirement-text>${esc(draft)}</textarea></label>`
    + `<p class="hint">${t('qa.req.editNote')}</p>`
    + `<div class="intake-actions"><button type="button" class="primary" data-requirement-save>${t('qa.save')}</button>`
    + `${intake.status === 'failed' ? `<button type="button" class="primary" data-requirement-save="retry">${t('qa.saveRetry')}</button>` : ''}`
    + `<button type="button" class="quiet" data-requirement-cancel>${t('qa.cancel')}</button></div></div>`;
  return `<details class="advanced-fold intake-requirement" data-adv="intake-requirement"><summary>${t('qa.req.original')}</summary>${editing ? form : view}${revisions}`
    + `${editable && !editing ? `<div class="intake-actions"><button type="button" data-requirement-edit>${t('qa.req.edit')}</button></div>` : ''}</details>`;
}
export function renderIntakePage(project, { outsideChanged: ui_changed = {}, items = [], typed = {}, catalog = null, requirementDraft = null, titleDraft = null,
  plans = {}, setupRoles = {}, providers = null, setupLeads = {}, local = true, attachConfirmed = false, attachChanges = {}, runs = [], deliveries = [], sessions = [], decisionsComplete = true, autonomy = null } = {}) {
  const intake = project?.intake;
  if (!intake) return `<section class="card"><p>${t('qa.page.notIntake')}</p><button type="button" data-view="goals">${t('qa.page.list')}</button></section>`;
  // 멈춘 접수는 이유를 아래 패널에서 한 번만 보인다(배지·다시 시도 카드가 같은 문장을 되풀이하지 않는다).
  const hasPlan = items.some(i => i.projectId === project.id && i.kind === 'intakeplan');
  const failed = intake.status === 'failed', badge = intakeStatus(project);
  const status = '';      // 단계/필수 질문/계획 카드가 상태를 직접 설명한다.
  const title = titleDraft !== null
    ? `<form class="title-edit" data-title-form><input data-title-input maxlength="120" value="${esc(titleDraft)}" aria-label="${t('qa.page.titleLabel')}">`
      + `<button type="submit" class="primary">${t('qa.save')}</button><button type="button" class="quiet" data-title-cancel>${t('qa.cancel')}</button></form>`
    : `<h1>${esc(intake.status === 'setup' ? t('qa.page.setGoals') : project.name)}</h1>`
      + `<details class="advanced-fold"><summary>${t('qa.page.rename')}</summary><button type="button" class="quiet" data-title-edit>${t('qa.page.editTitle')}</button></details>`;
  const head = `<div class="page-head"><div><div class="eyebrow">${t('intake.eyebrow')}</div>${title}${status}</div>`
    + `<button type="button" class="quiet" data-open-project="${esc(project.id)}">${t('qa.page.project')}</button></div>`;
  const summary = '';
  const requirement = requirementBlock(project, { draft: requirementDraft })
    + renderAttachPanel(intake, { local, confirmed: attachConfirmed, changes: attachChanges, editable: ['setup', 'waiting', 'failed', 'review'].includes(intake.status), review: intake.status === 'review' });      // 첨부 목록·추가(다음 회차를 보내기 전까지)
  const send = sendState(intake, typed), round = `<p class="hint">${t('qa.page.round', esc(INTAKE_STATUS[intake.status] || intake.status), intake.round)}`
    + `${intake.status === 'waiting' ? t('qa.page.roundDetail', send.open, send.drafted, send.blocking.length) : ''}</p>`;
  const stage = items.filter(i => i.projectId === project.id && STAGE_KINDS.has(i.kind))
    .map(i => i.kind === 'intakesetup' ? { ...i, title: t('qa.page.setupTitle'), summary: t('qa.page.setupSummary'), detail: '' }
      : failed && i.kind === 'intakefail' ? { ...i, detail: '' } : i);
  const extras = { catalog, embedded: true, plans, setupRoles, providers, setupLeads };
  const cards = stage.filter(i => !hasPlan || i.kind !== 'intakegoal').map(i => renderDecisionCards([i], extras)).join('')
      + (hasPlan && stage.some(i => i.kind === 'intakegoal') ? `<details class="advanced-fold"><summary>${t('qa.page.oneByOne')}</summary>`
        + `${renderDecisionCards(stage.filter(i => i.kind === 'intakegoal'), extras)}</details>` : '');
  let body = '';
  if (intake.status === 'waiting') {
    const open = roundQuestions(intake);
    const rest = send.optional ? t('qa.send.rest', send.optional) : '';
    body = outsideReadsPanel(intake, ui_changed) + open.map(q => questionCard(q, { typed })).join('')
      + `<section class="card intake-send intake-send-bar"><p class="hint" role="status" data-intake-send-note>${send.canSend ? t('qa.send.ready', send.unsaved) : t('qa.send.missing', send.blocking.length, send.blocking.map(q => esc(q.question)).slice(0, 3).join(' · '))}</p>`
      + `<button type="button" class="primary full" data-intake-submit${send.canSend ? '' : ' disabled'}>${t('qa.send.button')}${rest}</button>`
      + `<details class="advanced-fold"><summary>${t('qa.send.other')}</summary><div class="intake-actions"><button type="button" data-intake-all>${t('qa.send.all')}</button>`
      + `<button type="button" class="quiet" data-intake-finish>${t('qa.send.finish')}</button></div>`
      + `<p class="hint">${t('qa.send.note')}</p></details></section>`;
  } else if (intake.status === 'asking') {
    const request = deliveries.filter(d => d.projectId === project.id && d.sessionId === intake.lead?.sessionId && d.kind === 'intake'
      && ['claimed','running'].includes(d.status) && Number.isFinite(d.createdAt)).sort((a,b) => b.createdAt - a.createdAt)[0];
    const timer = request ? `<p class="hint">${t('qa.asking.elapsed')}<span data-intake-elapsed="${esc(request.createdAt)}">${t('qa.asking.calc')}</span></p>` : '';
    body = `<section class="card"><p role="status">${t('qa.asking.note')}</p>${timer}</section>`;
  } else if (['review', 'confirmed'].includes(intake.status)) {
    const pending = intake.status === 'review' && Object.values(intake.sources || {}).some(s => s?.kind === 'proposal' && s.confirmed !== true);      // 확인할 총괄 제안이 있으면 사양을 펼쳐 둔다
    body = `${pending ? `<p class="hint" role="status">${t('qa.review.pending')}</p>` : ''}<details class="advanced-fold" data-adv="intake-spec"${pending ? ' open' : ''}><summary>${t('qa.review.all')}</summary>${specTable(intake, { editable: intake.status === 'review' })}</details>`;
    if(intake.status==='confirmed') {
      const q=project.quietMode,on=q?.enabled===true,stateText=t(`qa.quiet.state.${['idle','stopped_by_user'].includes(q?.state) ? q.state : 'running'}`);
      body+=`<section class="card"><h2>${t('qa.quiet.title')}</h2><p>${on?t('qa.quiet.on', esc(stateText)):t('qa.quiet.off')}</p>
        <button type="button" data-project-id="${esc(project.id)}" data-quiet-mode="${on?'off':'on'}">${on?t('qa.quiet.turnOff'):t('qa.quiet.turnOn')}</button></section>`
        + renderAutonomyCard(autonomy, { projectId: project.id, quietOn: on });
    }
  }
  // 멈춘 접수는 이유를 맨 위에(다시 시도 카드와 요구사항 고치기가 그 아래), 나머지는 원문 → 단계 카드 → 본문 순서다.
  if (intake.status === 'failed') return `${head}${summary}${round}${failurePanel(intake)}${cards}${requirement}${noticesPanel(intake)}${pastRounds(intake)}`;
  const names = (intake.attachments || []).map(a => esc(a.name)).join(' · ');
  const blockedUploads = intake.attachmentErrors?.length || intake.attachmentUploads?.some(u => ['pending', 'failed'].includes(u.status));
  const materials = `<details class="advanced-fold" data-adv="intake-materials"${blockedUploads ? ' open' : ''}>`
    + `<summary>${t('qa.materials')}${names ? ` · ${names}` : ''}</summary>${requirement}</details>`;
  return `${head}${summary}${round}${intakeProgress(project, { items, runs, deliveries, sessions, decisionsComplete })}${noticesPanel(intake)}${cards}${body}${materials}${pastRounds(intake)}`;
}
