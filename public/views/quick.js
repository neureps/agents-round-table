// 목표 빠른 시작 화면: 선택지를 읽어 그리고, 선택을 기억하고, 시작하면 서버가 프로젝트·에이전트 결정과 등록·시작을 한 번에 한다.
import { renderAccessOffer, accessChoice } from './render-access-offer.js';
import { $, esc } from '../shared/format.js';
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { refresh, view } from '../lib/bus.js';
import { refreshDetect } from './sessions.js';
import { applySpecDefaults, canStart, defaultSelection, renderQuickOptions, renderRecent, renderSpecGoal, modelsRequest, quickRoles, quickPlanRequest, quickStartRequest } from './render-quick.js';
import { renderPlanLine } from './render-role-line.js';
import { t } from '../i18n/index.js';
import { currentLocale } from '../i18n/index.js';

const newRequestId = () => crypto.randomUUID();
const rolesOf = () => quickRoles(ui.quick.options, ui.detect, ui.quick.selection, ui.state?.sessions || []);
// 기본값과 다르게 고른 모델·추론 강도만 보낸다(WO-10).
const modelsOf = () => modelsRequest(ui.quick.options, ui.quick.selection, rolesOf().reviewerProvider ?? null);
// 사용자가 직접 눌러 고른 것(화면은 기본값도 요청에 채워 보내므로 서버가 자동과 직접 선택을 구분하게 알려 준다).
const pickedOf = () => (ui.quick.picked ? { picked: { ...ui.quick.picked } } : {});
export async function openQuick() {
  ui.quick ??= { options: null, selection: null, requestId: newRequestId(), sent: null };
  const project = ui.selectedProject && ui.selectedProject !== 'unassigned' ? ui.selectedProject : null;
  const query = project ? `?projectId=${encodeURIComponent(project)}` : '';
  const [options] = await Promise.all([api(`/goals/quick/options${query}`), ui.detect ? Promise.resolve() : refreshDetect()]);
  ui.quick.options = options;
  ui.quick.selection ??= defaultSelection(options, ui.detect, ui.state.sessions);
  // 확정된 사양이 있는 프로젝트: 이 프로젝트에 처음 들어올 때 사양의 시간 기본값을 선택에 한 번 적용한다.
  if (ui.quick.specProject !== project) {
    ui.quick.specProject = project;
    if (options.specDefaults) {
      ui.quick.selection = applySpecDefaults(ui.quick.selection, options.specDefaults);
    }
  }
  // 직접 적은 새 폴더(로컬)는 목록에 없어도 그대로 둔다. 공개 주소는 목록의 id만 쓰므로 모르는 값이면 첫 폴더로 돌린다.
  const typed = !ui.publicOrigin && ui.quick.selection.folder?.startsWith('/');
  if (ui.quick.selection.folder && !typed && !options.folders.includes(ui.quick.selection.folder)) ui.quick.selection.folder = options.folders[0] ?? null;
  showQuick();
}
export function showQuick() {
  const q = ui.quick;
  if (!q?.options) return;
  $('#quick-spec').innerHTML = renderSpecGoal(q.options.specDefaults, { fromProject: Boolean(q.options.projectRoles) });
  $('#quick-options').innerHTML = renderQuickOptions(q.options, ui.detect, q.selection);
  $('#quick-recent').innerHTML = renderRecent(q.options.recentTexts);
  $('#quick-recent').hidden = !q.options.recentTexts.length;
  $('#quick-command-field').hidden = q.selection.completion === 'confirm';
  $('#quick-start').disabled = !canStart($('#quick-text').value, q.selection, ui.detect, $('#quick-command').value, q.options);
  refreshPlan();
  refreshAccess();
}
// 새 목표를 시작할 때 허용할 것(프로젝트가 있을 때만). 문장이 바뀌면 입력이 잠깐 멈춘 뒤에 다시 묻고, 사용자가 바꾼 체크는 다시 그려도 남는다(2026-11-30: 끈 체크가 글자마다 켜짐으로 돌아가 끈 권한까지 허용됐다).
const ACCESS_PAUSE_MS = 400;
const chosen = new Map();      // 항목 이름 → 사용자가 고른 체크
let accessKey = null, accessScope = null, accessTimer = null, accessLoading = Promise.resolve();
const accessProject = () => (ui.selectedProject && ui.selectedProject !== 'unassigned' ? ui.selectedProject : null);
const scopeOf = projectId => JSON.stringify([projectId, ui.state?.projects?.find(p => p.id === projectId)?.autonomyPolicy?.revision ?? null]);
function loadAccess() {
  clearTimeout(accessTimer);accessTimer = null;
  const box = $('#quick-access'), projectId = accessProject();
  if (!box || !projectId) return accessLoading;
  const text = $('#quick-text').value.slice(0, 1000), key = JSON.stringify([scopeOf(projectId), text]);
  if (key === accessKey) return accessLoading;
  accessKey = key;
  accessLoading = api(`/projects/${encodeURIComponent(projectId)}/access-offer`, { text }).then(({ offer }) => {
    if (accessKey === key) box.innerHTML = renderAccessOffer(offer, projectId, { form: true, chosen });
  }, () => { if (accessKey === key) { box.innerHTML = '';accessKey = null; } });
  return accessLoading;
}
function refreshAccess() {
  const box = $('#quick-access'), projectId = accessProject();
  if (!box) return;
  if (!projectId) { clearTimeout(accessTimer);accessKey = accessScope = null;box.innerHTML = '';return; }
  const scope = scopeOf(projectId);
  if (scope !== accessScope) {      // 프로젝트나 정책이 바뀌면 바로 묻는다
    if (accessScope && JSON.parse(accessScope)[0] !== projectId) box.innerHTML = '';
    accessScope = scope;void loadAccess();return;
  }
  clearTimeout(accessTimer);accessTimer = setTimeout(loadAccess, ACCESS_PAUSE_MS);
}
const accessItems = () => [...($('#quick-access')?.querySelectorAll('[data-access-id]') ?? [])];
// 시작하기 직전: 지금 문장의 목록을 받아 온다. 보인 적 없는 항목이 체크된 채 새로 나타났으면 false(보여 준 뒤 다시 누르게 한다).
async function settleAccess() {
  if (!accessProject()) return true;
  const seen = new Set(accessItems().map(input => input.dataset.accessId));
  await loadAccess();
  return !accessItems().some(input => input.checked && !seen.has(input.dataset.accessId));
}
document.addEventListener('change', event => {
  const input = event.target.closest?.('#quick-access [data-access-id]');
  if (input) chosen.set(input.dataset.accessId, input.checked);
});
// 시작 버튼 위의 "이 구성으로 시작합니다" 줄: 서버가 시작할 때 쓰는 같은 선택 함수로 구성을 미리 계산한다(아무것도 만들지 않고 모델도 부르지 않는다).
// 바꾸기 버튼은 역할·모델 선택으로 데려간다. 입력이 바뀌면 다시 묻고, 늦게 온 옛 응답은 버린다.
let planKey = null;
function refreshPlan() {
  const q = ui.quick, s = q.selection, box = $('#quick-plan');
  if (!box) return;
  if (!s?.provider && !q.options.projectRoles) {
    box.innerHTML = '';
    return;
  }
  const body = quickPlanRequest({ projectId: ui.selectedProject && ui.selectedProject !== 'unassigned' ? ui.selectedProject : null,
    projectRoles: q.options.projectRoles, selection: s, roles: rolesOf(), models: modelsOf(), picked: pickedOf() });
  const key = JSON.stringify([body, ui.state?.cursor ?? null]);      // 상태가 바뀌면(세션·목표) 미리보기를 다시 묻는다
  if (key === planKey) return;
  planKey = key;
  api('/goals/quick/plan', body).then(plan => {
    if (planKey !== key) return;
    box.innerHTML = renderPlanLine(plan) + (plan.error || q.options.projectRoles ? '' : `<button type="button" class="quiet" data-plan-change>${t('goals.quick.change')}</button>`);
  }, error => {
    if (planKey === key) box.innerHTML = `<p class="hint">${esc(error.message)}</p>`;
  });
}
document.addEventListener('click', event => {
  if (!event.target.closest?.('[data-plan-change]')) return;
  const roles = $('#quick-options .quick-roles') ?? $('#quick-options');
  if (roles?.tagName === 'DETAILS') roles.open = true;
  roles?.scrollIntoView?.({ block: 'center' });
  const fold = $('#quick-options .quick-models');
  if (fold) fold.open = true;
});
// 서버가 요청 ID와 함께 비교하는 입력(문장·폴더·에이전트·완료 조건·명령·시간·프로젝트). 하나라도 바뀌면 다른 요청이다.
const bodyKey = () => {
  const q = ui.quick, s = q.selection;
  return JSON.stringify([$('#quick-text').value, s.folder, s.provider, s.completion, s.completion === 'confirm' ? null : $('#quick-command').value, s.minutes,
    ui.selectedProject && ui.selectedProject !== 'unassigned' ? ui.selectedProject : null, rolesOf(), modelsOf() ?? null]);
};
// 입력을 바꾸면 이전 시도와는 다른 요청이다(같은 입력의 두 번 누름만 같은 요청 ID로 한 목표를 돌려받는다).
function newAttempt() {
  const q = ui.quick;
  if (q && q.sent !== null && bodyKey() !== q.sent) {
    q.requestId = newRequestId();
    q.sent = null;
    $('#quick-status').textContent = '';      // 지난 시도의 결과 안내는 입력을 바꾸면 더는 맞지 않는다
  }
}
export function quickInput() {
  newAttempt();
  showQuick();
}
// 폴더 직접 입력 칸(로컬): 적은 값이 선택이 되고(비우면 첫 폴더), 칸을 다시 그리지 않아 입력 중인 글이 남는다.
export function quickFolderInput(el) {
  const q = ui.quick;
  if (!q?.options) return;
  const value = el.value.trim();
  q.selection.folder = value || q.options.folders[0] || null;
  document.querySelectorAll('[data-qs-folder]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.qsFolder === q.selection.folder)));
  newAttempt();      // 칸을 다시 그리지 않는다(입력 중인 글과 포커스를 남긴다)
  $('#quick-start').disabled = !canStart($('#quick-text').value, q.selection, ui.detect, $('#quick-command').value, q.options);
}
export function quickModelInput(el) {
  const q = ui.quick, key = el.dataset.qsModelInput;
  if (!q || !['main', 'reviewer'].includes(key)) return;
  (q.selection.models ??= {})[key] = { ...(q.selection.models[key] || {}), model: el.value.trim() || null };
  newAttempt();
}
// 선택 버튼과 최근 목표 버튼. 처리했으면 true.
export function quickChoice(el) {
  const q = ui.quick, d = el.dataset;
  if (!q || !['qsRecent', 'qsFolder', 'qsProvider', 'qsCompletion', 'qsMinutes', 'qsPreset', 'qsReviewer',
    'qsWorker', 'qsMainModel', 'qsMainEffort', 'qsReviewerModel', 'qsReviewerEffort'].some(key => d[key] !== undefined)) return false;
  const pickModel = (key, field, value) => { (q.selection.models ??= {})[key] = { ...(q.selection.models[key] || {}), [field]: value }; };
  if (d.qsRecent !== undefined) $('#quick-text').value = q.options.recentTexts[Number(d.qsRecent)];
  else if (d.qsFolder !== undefined) q.selection.folder = d.qsFolder;
  else if (d.qsProvider !== undefined) { q.selection.provider = d.qsProvider; (q.picked ??= {}).provider = true; }
  else if (d.qsCompletion !== undefined) q.selection.completion = d.qsCompletion;
  else if (d.qsMinutes !== undefined) q.selection.minutes = Number(d.qsMinutes);
  else if (d.qsPreset !== undefined) q.selection.preset = d.qsPreset;
  else if (d.qsReviewer !== undefined) { q.selection.reviewer = d.qsReviewer; (q.picked ??= {}).reviewer = true; }
  else if (d.qsWorker !== undefined) { q.selection.worker = d.qsWorker; (q.picked ??= {}).worker = true; }
  else if (d.qsMainModel !== undefined) pickModel('main', 'model', d.qsMainModel);
  else if (d.qsMainEffort !== undefined) pickModel('main', 'effort', d.qsMainEffort);
  else if (d.qsReviewerModel !== undefined) pickModel('reviewer', 'model', d.qsReviewerModel);
  else if (d.qsReviewerEffort !== undefined) pickModel('reviewer', 'effort', d.qsReviewerEffort);
  else return false;
  quickInput();
  return true;
}
export async function startQuick() {
  const q = ui.quick, s = q.selection, sentence = $('#quick-text').value, button = $('#quick-start');
  if (!canStart(sentence, s, ui.detect, $('#quick-command').value, q.options)) return;
  button.disabled = true;
  $('#quick-status').textContent = '';
  try {
    const projectId = ui.selectedProject && ui.selectedProject !== 'unassigned' ? ui.selectedProject : null;
    if (!await settleAccess()) { $('#quick-status').textContent = t('goals.quick.accessChanged');return; }
    q.sent = bodyKey();
    const request = quickStartRequest({ requestId: q.requestId, text: sentence, projectId, projectRoles: q.options.projectRoles,
      selection: s, command: $('#quick-command').value, roles: rolesOf(), models: modelsOf(), picked: pickedOf() });
    const access = projectId ? accessChoice($('#quick-access')?.parentElement) : null;      // 체크한 접근은 목표를 시작하기 전에 허용한다
    if (access) { await api(`/projects/${encodeURIComponent(projectId)}/autonomy-policy/allow-needs`, { ...access, scope: 'quick', text: sentence.slice(0, 1000) });accessKey = null; }
    const result = await api('/goals/quick', currentLocale() === 'en' ? { ...request, currentLocale: 'en' } : request);      // 새 프로젝트면 답의 언어가 된다
    ui.selectedProject = result.project.id;
    ui.selectedRun = result.run.id;
    if (result.started) {
      q.requestId = newRequestId();
      q.sent = null;
      chosen.clear();
      $('#quick-text').value = '';
      $('#quick-command').value = '';
      for (const note of result.notes) toast(note);
      await refresh();      // 새 목표가 들어 있는 상태를 먼저 받은 뒤에 목표 화면으로 간다(옛 상태로 그리면 선택이 풀린다)
      view('goals');
    } else {
      $('#quick-status').innerHTML = `${t('goals.quick.notStarted', esc(result.reason))} `
        + `<button type="button" data-run="${esc(result.run.id)}">${t('goals.quick.open')}</button>`;
    }
  } finally {
    showQuick();
  }
}
// 「사양대로 첫 목표 만들기」: 모델을 부르지 않고 서버가 사양의 값으로 목표를 만들고 시작한다. 같은 요청 ID로 두 번 눌러도 목표는 하나다.
export async function startSpecGoal(button) {
  const q = ui.quick, project = ui.selectedProject;
  if (!q || !project || project === 'unassigned') return;
  button.disabled = true;
  const now = Boolean(document.querySelector('[data-spec-command]')?.checked);
  if (q.specRequestId && q.specCommand !== now) q.specRequestId = null;      // 선택이 바뀌면 다른 요청이다
  q.specCommand = now;
  q.specRequestId ??= newRequestId();
  try {
    const useCommand = Boolean(document.querySelector('[data-spec-command]')?.checked);      // 후보 원문을 보고 체크했을 때만
    const result = await api(`/projects/${encodeURIComponent(project)}/goal-from-spec`, { requestId: q.specRequestId,
      ...(useCommand ? { useCommand: true } : {}) });
    q.specRequestId = null;
    ui.selectedProject = result.project.id;
    ui.selectedRun = result.run.id;
    for (const note of result.notes) toast(note);
    if (!result.started) toast(t('goals.quick.notStarted', result.reason), true);
    await refresh();
    view('goals');
  } catch (error) {
    toast(error.message, true);
    button.disabled = false;
  }
}
