// 접수 페이지(WO-10g): 해시 #project/<id>/intake 로 열리는 본 화면. 질문 답은 초안으로 저장하고 「답 보내기」로 회차를 닫는다. 공개 주소에서도 쓴다.
import { armButton, disarmButton } from '../lib/confirm-button.js';
import { checkAttachChanges } from './attachments.js';
import { deferWhileBusy } from './model-field.js';
import { api, toast } from '../shared/api.js';
import { restorePlanDrafts, planFocusSelector } from './decision-card.js';
import { $ } from '../shared/format.js';
import { paint } from '../lib/region.js';
import { drafts, SETUP_ROLES } from '../lib/drafts.js';
import { ui } from '../ui.js';
import { refresh, view } from '../lib/bus.js';
import { closeSheet } from './sheet.js';
import { renderIntakePage, sendState, roundQuestions, unsavedTyped } from './render-intake-page.js';
import { loadPlans } from './plans.js';
import { refreshDetect } from './sessions.js';
import { restoreSetup, setupRead, loadSetupCandidates } from './intake-setup.js';
import { openRoles } from './roles.js';
import { authIdentity } from '../shared/auth-identity.js';
import { acceptsModelReply, modelRequestContext } from './model-request.js';
import { autonomyStateOf, loadAutonomy } from './autonomy-policy.js';
import { t } from '../i18n/index.js';
import { preferredProvider, PREFERRED_PROVIDER } from '../shared/provider-default.js';

const ACTIONS = ['title-edit', 'title-cancel', 'requirement-edit', 'requirement-save', 'requirement-cancel', 'open-intake', 'open-project', 'intake-pick',
  'intake-typed', 'intake-rec', 'intake-later', 'intake-clear', 'intake-suggest',
  'intake-all', 'intake-submit', 'intake-finish', 'intake-repair', 'intake-materials', 'intake-connection', 'outside-move', 'outside-regenerate', 'spec-confirm', 'spec-edit-save'].map(name => `[data-${name}]`).join(',');
const HASH = /^#project\/([A-Za-z0-9-]{1,80})\/intake$/;
export const intakeHash = id => `#project/${id}/intake`;
const project = () => (ui.state?.projects || []).find(p => p.id === ui.intakeProject);
let modelGeneration = 0;
let modelFolderTimer;
document.addEventListener('setup-lead-restored',event=>{
  if(ui.currentView==='intake' && ui.intakeProject===event.detail?.projectId) {
    modelGeneration++;clearTimeout(modelFolderTimer);modelFolderTimer=setTimeout(()=>void loadIntakeModels(ui.intakeProject),0);
  }
});
async function loadIntakeModels(projectId) {
  const generation = ++modelGeneration;
  const identity = authIdentity(ui);
  const card = document.querySelector(`[data-setup-project="${CSS.escape(projectId)}"]`);
  const setup = card ? setupRead(card) : null;
  const context = modelRequestContext(setup);
  const provider = setup?.provider || preferredProvider((ui.detect || []).filter(a => a.usable).map(a => a.provider)) || PREFERRED_PROVIDER, previous = ui.models?.[provider];
  ui.models = { ...ui.models, [provider]: { ...previous, models: [], efforts: [], defaults: previous?.defaults || {}, status: 'loading' } };
  renderIntakeView();
  try {
    const params = new URLSearchParams({ projectId, refresh: '1' });
    if (setup?.folder) params.set('folder', setup.folder);
    if (setup?.kind === 'existing' && setup.sessionId) params.set('sessionId', setup.sessionId);
    else if (setup?.kind === 'new') params.set('new', '1');
    const done = await api(`/agents/models?${params}`);
    const current = document.querySelector(`[data-setup-project="${CSS.escape(projectId)}"]`);
    const selected = current ? setupRead(current) : null;
    if (!acceptsModelReply({ generation, projectId, identity, context }, { generation: modelGeneration, view: ui.currentView,
      projectId: ui.intakeProject, identity: authIdentity(ui), setup: selected })) return;
    ui.models = done.catalog;
  } catch (error) {
    const current = document.querySelector(`[data-setup-project="${CSS.escape(projectId)}"]`);
    if (!acceptsModelReply({ generation, projectId, identity, context }, { generation: modelGeneration, view: ui.currentView,
      projectId: ui.intakeProject, identity: authIdentity(ui), setup: current ? setupRead(current) : null })) return;
    ui.models = { ...ui.models, [provider]: { models: [], efforts: [], defaults: previous?.defaults || {}, status: 'failed', error: error.message } };
  }
  renderIntakeView();
  for (const c of document.querySelectorAll('#intake-page [data-setup]')) restoreSetup(c);      // 목록을 다시 불러와도 입력한 설정(폴더·총괄·모델·추론 강도)은 drafts.js 값으로 되돌린다
}
ui.intakeTyped ??= {};

// 저장하지 않은 글과 포커스는 다시 그려도 남긴다(10초마다 상태를 다시 읽는다).
const focusSelector = el => {
  if (el.dataset.setupField) return `[data-setup-field="${CSS.escape(el.dataset.setupField)}"]`;
  if (el.dataset.setupKind) return `[data-setup-kind="${CSS.escape(el.dataset.setupKind)}"]`;
  if (el.dataset.setupWorkmode) return `[data-setup-workmode="${CSS.escape(el.dataset.setupWorkmode)}"]`;
  if (el.matches?.('[data-models-refresh]')) return '[data-models-refresh]';
  if (el.matches?.('[data-setup-refresh]')) return '[data-setup-refresh]';
  if (el.dataset.setupRole && el.dataset.setupRoleField) return `[data-setup-role="${CSS.escape(el.dataset.setupRole)}"][data-setup-role-field="${CSS.escape(el.dataset.setupRoleField)}"]`;
  if (el.matches?.('input[data-model-display]')) { const label = el.getAttribute('aria-label');return `input[data-model-display][aria-label="${CSS.escape(label || '')}"]`; }
  if (el.dataset.intakeText) return `[data-intake-text="${CSS.escape(el.dataset.intakeText)}"]`;
  if (el.dataset.autonomyInput) return `[data-autonomy-input="${CSS.escape(el.dataset.autonomyInput)}"]`;
  const plan = planFocusSelector(el);
  if (plan) return plan;
  if (el.matches?.('[data-requirement-text]')) return '[data-requirement-text]';
  return el.matches?.('[data-title-input]') ? '[data-title-input]' : null;
};
document.addEventListener('autonomy-policy-changed', event => { if (ui.currentView === 'intake' && ui.intakeProject === event.detail?.projectId) renderIntakeView(); });
export function renderIntakeView() {
  const root = $('#intake-page');
  if (!root || ui.currentView !== 'intake' || !ui.state) return;
  const current = project(), items = (ui.decisions?.items || []).filter(i => i.projectId === ui.intakeProject);
  loadPlans(items, renderIntakeView);
  if (current?.intake?.status === 'confirmed') void loadAutonomy(current.id, { summaryRevision: current.autonomyPolicy?.revision ?? null });      // 자율 정책 카드
  if (items.some(i => i.kind === 'intakesetup') && !ui.detect && !ui.detectLoading) {      // 작업 방식 칸이 쓸 수 있는 에이전트를 알아야 한다
    ui.detectLoading = true;
    refreshDetect().catch(() => {}).finally(() => { ui.detectLoading = false; renderIntakeView(); });
  }
  const html = renderIntakePage(current, { attachChanges: ui.attachChanges?.[ui.intakeProject] ?? {}, attachConfirmed: ui.attachConfirm?.[`page:${ui.intakeProject}`] === true, outsideChanged: ui.intakeOutsideChanged ?? {}, items, typed: ui.intakeTyped, catalog: ui.models, requirementDraft: ui.intakeReqDraft ?? null,
    titleDraft: ui.intakeTitleDraft ?? null, plans: ui.plans, setupRoles: drafts.all(SETUP_ROLES), providers: ui.detect ?? null,
    local: !ui.publicOrigin, runs: ui.state.runs || [], deliveries: ui.state.deliveries || [], sessions: ui.state.sessions || [],
    decisionsComplete: !ui.decisionsFailed && !(ui.decisions?.errors?.length), autonomy: current ? autonomyStateOf(current.id) : null });
  if (root.dataset.html === html) {
    for (const card of root.querySelectorAll('[data-setup]')) void loadSetupCandidates(card);
    return;
  }
  if (deferWhileBusy(renderIntakeView)) return;      // 모델 목록이 열려 있거나 직접 입력 중이면 칸을 다시 그리지 않는다(닫히면 한 번 그린다)
  const active = document.activeElement;
  const focus = active && root.contains(active) ? { selector: focusSelector(active), start: active.selectionStart, end: active.selectionEnd } : null;
  paint(root, html, { folds: true, around: draw => {
    draw();      // HTML 교체와 접힘 복원(lib/region.js)
    restorePlanDrafts(root);
    // 쓰던 총괄·폴더 값은 drafts.js에 있어 다시 그려도 남는다
    for (const card of root.querySelectorAll('[data-setup]')) { restoreSetup(card);void loadSetupCandidates(card); }
    if (focus?.selector) {
      const el = root.querySelector(focus.selector);
      if (el) {
        el.focus();
        try { el.setSelectionRange(focus.start, focus.end); } catch {}
      }
    }
  } });
}
// 해시가 접수 페이지면 열고(true), 접수 페이지를 보고 있는데 해시가 사라졌으면(브라우저 뒤로 가기) 프로젝트 화면으로 돌아간다.
export function openIntakeFromHash() {
  const match = HASH.exec(location.hash);
  if (match) {
    const entering = ui.currentView !== 'intake' || ui.intakeProject !== match[1];
    ui.intakeProject = match[1];
    ui.selectedProject = match[1];
    ui.selectedRun = null;
    view('intake');
    if (entering) { void loadIntakeModels(match[1]);void checkOutsideChanges();void checkAttachChanges(renderIntakeView); }
    return true;
  }
  if (ui.currentView === 'intake') { modelGeneration++; view('goals'); }
  return false;
}
document.addEventListener('click', event => {
  if (event.target.closest('[data-setup-kind]') && ui.currentView === 'intake' && ui.intakeProject) {
    modelGeneration++; clearTimeout(modelFolderTimer); modelFolderTimer = setTimeout(() => void loadIntakeModels(ui.intakeProject), 0);
  }
  if (event.target.closest('#intake-page [data-models-refresh]') && ui.currentView === 'intake' && ui.intakeProject)
    void loadIntakeModels(ui.intakeProject);
  if (event.target.closest('[data-intake-model-settings]') && ui.currentView === 'intake') {
    ui.selectedProject = ui.intakeProject;
    void openRoles().catch(error => toast(error.message, true));
  }
  if (event.target.closest('[data-setup-folder]') && ui.currentView === 'intake') {
    modelGeneration++;
    clearTimeout(modelFolderTimer);
    modelFolderTimer = setTimeout(() => void loadIntakeModels(ui.intakeProject), 0);
  }
});
document.addEventListener('input', event => {
  const el = event.target;
  if (ui.currentView !== 'intake' || el.dataset?.setupField !== 'folder') return;
  modelGeneration++;
  clearTimeout(modelFolderTimer);
  modelFolderTimer = setTimeout(() => void loadIntakeModels(ui.intakeProject), 500);
});
document.addEventListener('change', event => {
  const el = event.target;
  if (ui.currentView === 'intake' && ['sessionId','provider'].includes(el.dataset?.setupField)) {
    modelGeneration++;clearTimeout(modelFolderTimer);modelFolderTimer=setTimeout(() => void loadIntakeModels(ui.intakeProject), 0);
  }
  if (ui.currentView !== 'intake' || !(el.dataset?.setupField === 'model' || el.dataset?.setupRoleField === 'model')) return;
  const card = el.closest('[data-setup]');
  const role = el.dataset.setupRole;
  const provider = role ? drafts.get(SETUP_ROLES, card?.dataset.setup)?.[role]?.provider : card?.querySelector('[data-setup-field="provider"]')?.value;
  const entry = (role && provider === 'codex' ? ui.models?.codexActor : null) || ui.models?.[provider];
  const choices = entry?.models?.find(model => model.id === el.value)?.efforts;
  const selector = role ? `[data-setup-role="${role}"][data-setup-role-field="effort"]` : '[data-setup-field="effort"]';
  const select = card?.querySelector(selector);
  if (!select || !choices) return;
  const selected = select.value;
  select.replaceChildren(new Option(t('intake.effort.default'), ''), ...[...new Set([...(selected && !choices.includes(selected) ? [selected] : []), ...choices])]
    .map(value => new Option(value === selected && !choices.includes(value) ? t('chat.intake.notListed', value) : value, value)));
  select.value = selected;
});
// 복사본의 원본이 바뀌었는지: 접수 화면에 들어올 때 한 번 확인한다(자동으로 덮어쓰지 않고 「새로 첨부」 버튼만 보인다).
async function checkOutsideChanges() {
  const project = ui.intakeProject;
  if (!project || !(ui.state?.projects || []).find(p => p.id === project)?.intake?.outsideReads?.some(r => r.status === 'moved')) return;
  try { ui.intakeOutsideChanged = (await api(`/projects/${encodeURIComponent(project)}/intake/outside-check`, {})).outsideChanged || {};renderIntakeView(); } catch { /* 확인하지 못하면 알리지 않는다 */ }
}
const call = async (path, body) => {
  if (ui.attachPending > 0 && ['submit','finish'].includes(path)) { toast(t('chat.intake.reading'), true); return; }
  let succeeded = false;
  try {
    await api(`/projects/${encodeURIComponent(ui.intakeProject)}/intake/${path}`, body);
    succeeded = true;
  } catch (error) {
    toast(error.message, true);
  }
  await refresh();
  return succeeded;
};
const question = id => project()?.intake?.questions.find(q => q.id === id);
document.addEventListener('click', async event => {
  const el = event.target.closest(ACTIONS);
  if (!el) return;
  const d = el.dataset;
  if (d.specConfirm !== undefined) { el.disabled = true;await call('spec-proposal', { field: d.specConfirm, action: 'confirm' });return; }
  if (d.specEditSave !== undefined) {
    const value = ($(`[data-spec-edit-text="${CSS.escape(d.specEditSave)}"]`)?.value || '').trim();
    if (!value) { toast(t('chat.intake.needValue'), true);return; }
    el.disabled = true;await call('spec-proposal', { field: d.specEditSave, action: 'edit', value });
    return;
  }
  if (d.outsideMove !== undefined) {      // 「작업 폴더로 옮기기」·「새로 첨부」: 복사만 한다(회차를 보내지 않는다)
    el.disabled = true;
    if (await call('outside-move', { id: d.outsideMove })) { toast(t('chat.intake.copied', t('qa.outside.regen')));void checkOutsideChanges(); }
    return;
  }
  if (d.outsideRegenerate !== undefined) {
    el.disabled = true;
    if (await call('regenerate', {})) toast(t('chat.intake.regenerating'));
    return;
  }
  if (d.intakeRepair !== undefined) {
    const startedProject = ui.intakeProject;
    el.disabled = true;
    let succeeded;
    try { succeeded = await call('repair', {}); }
    finally { if (el.isConnected) el.disabled = false; }
    if (!succeeded || ui.currentView !== 'intake' || ui.intakeProject !== startedProject) return;
    const target = document.querySelector('#intake-page [data-setup-field="folder"]');
    if (target?.type === 'hidden') document.querySelector('#intake-page [data-setup-folder]')?.focus({preventScroll:false});
    else target?.focus({preventScroll:false});
    return;
  }
  if (d.intakeMaterials !== undefined) {
    document.querySelector('#intake-page .attach-card')?.scrollIntoView({ block:'start' });
    return;
  }
  if (d.intakeConnection !== undefined) {
    const sessionId = project()?.intake?.lead?.sessionId;
    view('sessions');
    if (sessionId) document.querySelector(`[data-session-id="${CSS.escape(sessionId)}"]`)?.scrollIntoView({ block:'center' });
    return;
  }
  if (d.openIntake !== undefined) {
    closeSheet();
    location.hash = intakeHash(d.openIntake);
    if (!HASH.test(location.hash)) toast(t('chat.intake.cannotOpen'), true);
    return;
  }
  if (d.openProject !== undefined) {
    ui.selectedProject = d.openProject;
    history.replaceState(null, '', location.pathname + location.search);
    view('goals');
    return;
  }
  if (d.titleEdit !== undefined || d.titleCancel !== undefined || d.requirementEdit !== undefined || d.requirementCancel !== undefined) {
    if (d.titleEdit !== undefined) ui.intakeTitleDraft = project()?.name ?? '';
    if (d.titleCancel !== undefined) ui.intakeTitleDraft = null;
    if (d.requirementEdit !== undefined) ui.intakeReqDraft = project()?.intake?.requirement ?? '';
    if (d.requirementCancel !== undefined) ui.intakeReqDraft = null;
    renderIntakeView();
    return;
  }
  if (d.requirementSave !== undefined) {
    const value = ($('[data-requirement-text]')?.value ?? '').trim();
    if (!value) {
      toast(t('chat.intake.needRequirement'), true);
      return;
    }
    el.disabled = true;
    try {
      await api(`/projects/${encodeURIComponent(ui.intakeProject)}/intake/requirement`, { text: value, retry: d.requirementSave === 'retry' });
      ui.intakeReqDraft = null;
      toast(d.requirementSave === 'retry' ? t('chat.intake.requirementRetry') : t('chat.intake.requirementSaved'));
    } catch (error) {
      toast(error.message, true);
    }
    await refresh();
    return;
  }
  el.disabled = true;      // 같은 버튼을 두 번 누르지 않는다(다시 그리면 새 버튼이 된다)
  if (d.intakePick !== undefined) await call('draft', { questionId: d.intakePick, answer: d.value });
  else if (d.intakeTyped !== undefined) {
    const text = ($(`[data-intake-text="${CSS.escape(d.intakeTyped)}"]`)?.value || '').trim();
    if (!text) {
      toast(t('chat.intake.needAnswer'), true);
      el.disabled = false;
      return;
    }
    delete ui.intakeTyped[d.intakeTyped];
    await call('draft', { questionId: d.intakeTyped, answer: text });
  } else if (d.intakeRec !== undefined) await call('draft', { questionId: d.intakeRec, answer: question(d.intakeRec)?.recommended });
  else if (d.intakeLater !== undefined) await call('draft', { questionId: d.intakeLater, later: true });
  else if (d.intakeClear !== undefined) await call('draft', { questionId: d.intakeClear, clear: true });
  else if (d.intakeSuggest !== undefined) await call('suggest', { questionId: d.intakeSuggest });
  else if (d.intakeAll !== undefined) await call('recommended', {});
  else if (d.intakeFinish !== undefined) {      // 사양 검토로 넘어가면 남은 질문은 모두 나중이 된다: 두 번 눌러 확인한다
    if (el.dataset.armed !== '1') {
      el.disabled = false;
      armButton(el, t('chat.intake.finishAgain'), { action: t('common.confirm.finish') });
      return;
    }
    disarmButton(el);
    await call('finish', {});
    toast(t('chat.intake.finishing'));
  }
  else if (d.intakeSubmit !== undefined) {
    const intake = project()?.intake, send = sendState(intake, ui.intakeTyped);
    for (const q of roundQuestions(intake)) {      // 저장하지 않은 입력은 묻지 않고 함께 저장해서 보낸다
      const text = unsavedTyped(q, { ...ui.intakeTyped, [q.id]: $(`[data-intake-text="${CSS.escape(q.id)}"]`)?.value ?? ui.intakeTyped[q.id] });
      if (text) { delete ui.intakeTyped[q.id];await api(`/projects/${encodeURIComponent(ui.intakeProject)}/intake/draft`, { questionId: q.id, answer: text }); }
    }
    await call('submit', send.optional ? { rest: 'later' } : {});
    toast(t('chat.intake.sent'));
  }
});
document.addEventListener('input', event => {
  const el = event.target.closest?.('[data-intake-text]');
  if (el) ui.intakeTyped[el.dataset.intakeText] = el.value;
  if (event.target.matches?.('[data-requirement-text]')) ui.intakeReqDraft = event.target.value;
  if (event.target.matches?.('[data-title-input]')) ui.intakeTitleDraft = event.target.value;
});
document.addEventListener('submit', async event => {
  if (!event.target.matches?.('[data-title-form]')) return;
  event.preventDefault();
  const value = ($('[data-title-input]')?.value ?? '').trim();
  if (!value) {
    toast(t('chat.title.empty'), true);
    return;
  }
  try {
    await api(`/projects/${encodeURIComponent(ui.intakeProject)}/title`, { title: value });
    ui.intakeTitleDraft = null;
    toast(t('chat.title.saved'));
  } catch (error) {
    toast(error.message, true);
  }
  await refresh();
});
