// 역할 바꾸기(WO-10e) 화면: 프로젝트 화면의 "역할 바꾸기" 버튼과 대화상자, 진행 패널의 취소. 공개 주소(휴대폰)에서도 쓴다(폴더는 받지 않는다).
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { refresh } from '../lib/bus.js';
import { ui } from '../ui.js';
import { renderRoleChangePanel, renderRolesForm, rolesPayload } from './render-roles.js';
import { clearPlans } from './plans.js';
import { authIdentity } from '../shared/auth-identity.js';
import { acceptsRolesModelReply } from './model-request.js';
import { paint as paintRegion } from '../lib/region.js';
import { t } from '../i18n/index.js';

const empty = () => ({ lead: {}, reviewer: {}, worker: '', note: '' });
let sel = empty(), sending = false, rolesCatalog = null, rolesGeneration = 0;
const project = () => (ui.state?.projects || []).find(p => p.id === ui.selectedProject);
const openRuns = () => (ui.state?.runs || [])
  .filter(r => r.projectId === ui.selectedProject && !['completed', 'cancelled', 'limit_reached'].includes(r.status));
function info() {
  const current = project(), runs = openRuns(), cwds = new Set(runs.map(r => r.cwd));
  const used = new Set(runs.flatMap(r => [r.sessionId, r.workerId, r.reviewerId]));
  const intake = Boolean(current?.intake && current.intake.status !== 'confirmed');
  const pair = current?.roles?.preset === 'pair';
  const otherUsed = new Set((ui.state?.runs || []).filter(r => r.projectId !== current?.id
    && !['completed', 'cancelled', 'limit_reached'].includes(r.status))
    .flatMap(r => [r.sessionId, r.workerId, r.reviewerId, r.coordinatorId]));
  const workers = (ui.state?.sessions || []).filter(s => cwds.has(s.cwd) && !otherUsed.has(s.id)
    && ['prepared', 'idle'].includes(s.state)
    && s.connectionTest?.status !== 'uncertain'
    && (pair ? s.connection !== 'app-server' && ((s.provider === 'codex' && s.interface === 'app' && s.transport === 'managed' && s.nativeId)
      || (s.transport === 'managed' && s.interface !== 'app' && s.mode === 'workspace-write' && s.role !== 'reviewer'))
      : s.provider === 'codex' && s.interface === 'app')
    && (!used.has(s.id) || runs.some(r => r.workerId === s.id || (pair && r.sessionId === s.id))));
  const idleConfig = current?.intake?.status === 'confirmed' && current?.roles && runs.length === 0;
  const addReviewer = pair && !intake && !idleConfig && !current?.roles?.reviewer;
  return { project: current, intake, idleConfig, addReviewer, hasReviewer: !pair && runs.some(r => r.reviewerId), hasWorker: runs.some(r => r.workerId || r.requiresReservation),
    workers: workers.map(s => ({ id: s.id, name: s.name })) };
}
function readForm() {
  // 기본값으로 채워진 모델·추론 강도는 사용자가 건드리지 않았어도 요청에 들어가야 하므로 화면의 현재 값을 읽는다.
  for (const el of $('#roles-form').querySelectorAll('select[data-field],input[data-field]')) {
    const { role, field } = el.dataset;
    if (role === 'note') sel.note = el.value;
    else if (role === 'worker' && !info().idleConfig) sel.worker = el.value;
    else if (field !== 'provider' && sel[role]?.provider) sel[role][field] = el.value;
  }
}
function paint() {
  $('#roles-body').innerHTML = `<button type="button" class="quiet" data-roles-model-refresh>${t('labels.model.reload')}</button>`
    + renderRolesForm({ catalog: rolesCatalog, sel, info: info() });
  readForm();
  $('#roles-submit').disabled = sending || rolesPayload(sel, info()) === null;
}
export async function openRoles() {
  if (!project()) return;
  sel = empty();
  if (info().intake && project()?.intake?.lead) sel.lead = { ...project().intake.lead };
  if (info().idleConfig) {
    sel.lead = { ...project().roles.lead };
    sel.worker = project().roles.worker ? { ...project().roles.worker } : null;
    sel.reviewer = project().roles.reviewer ? { ...project().roles.reviewer } : null;
  }
  $('#roles-status').textContent = '';
  rolesCatalog = { ...ui.models, codex: { models: [], efforts: [], defaults: {}, status: 'loading' } };
  paint();
  $('#roles-dialog').showModal();
  $('#roles-body select')?.focus();      // 첫 칸(총괄 공급자)
  await refreshRoleModels();
}
async function refreshRoleModels() {
  const current = project();
  if (!current || !$('#roles-dialog').open) return;
  const generation = ++rolesGeneration, projectId = current.id, identity = authIdentity(ui);
  const context = JSON.stringify([current.intake?.folder, current.intake?.lead?.sessionId]);
  rolesCatalog = { ...rolesCatalog, codex: { ...rolesCatalog?.codex, models: [], efforts: [], status: 'loading' } };
  readForm(); paint();
  let catalog;
  try { catalog = (await api(`/agents/models?projectId=${encodeURIComponent(projectId)}&refresh=1&new=1`)).catalog; }
  catch (error) { catalog = { ...rolesCatalog, codex: { models: [], efforts: [], defaults: {}, status: 'failed', error: error.message } }; }
  if (!acceptsRolesModelReply({ generation, projectId, identity, context }, { generation: rolesGeneration, open: $('#roles-dialog').open,
    projectId: ui.selectedProject, identity: authIdentity(ui), context: JSON.stringify([project()?.intake?.folder, project()?.intake?.lead?.sessionId]) })) return;
  readForm(); rolesCatalog = catalog; paint();
}
$('#roles-dialog')?.addEventListener('close', () => { rolesGeneration++; });
$('#roles-form')?.addEventListener('click', event => {
  if (event.target.closest('[data-roles-model-refresh]')) void refreshRoleModels();
});
export function refreshRoles() {
  const current = project(), panel = $('#role-change-panel');
  const usable = Boolean(current) && ui.selectedProject !== 'unassigned'
    && (openRuns().length > 0 || current?.roles && current?.intake?.status === 'confirmed' || current?.intake?.status && current.intake.status !== 'confirmed');
  $('#change-roles').hidden = !usable;
  const runs = (ui.state?.runs || []).filter(r => current && r.projectId === current.id);
  const html = current ? renderRoleChangePanel(current, { runs }) : '';
  paintRegion(panel, html);
  panel.hidden = !html;
}
$('#change-roles')?.addEventListener('click', () => openRoles().catch(error => toast(error.message, true)));
$('#roles-form')?.addEventListener('change', event => {
  const el = event.target.closest('[data-role]');
  if (!el) return;
  const { role, field } = el.dataset;
  if (role === 'worker' && !info().idleConfig) sel.worker = el.value;
  else if (role === 'note') sel.note = el.value;
  else if (field === 'provider') sel[role] = el.value ? { provider: el.value } : {};      // 공급자를 바꾸면 그 공급자의 기본 모델로 다시 그린다
  else sel[role][field] = el.value;
  if (field === 'provider' || (role === 'worker' && !info().idleConfig)) paint();
  else $('#roles-submit').disabled = sending || rolesPayload(sel, info()) === null;
});
$('#roles-form')?.addEventListener('input', event => {
  const el = event.target.closest('[data-role]');
  if (!el || el.tagName === 'SELECT') return;
  if (el.dataset.role === 'note') sel.note = el.value;
  else sel[el.dataset.role][el.dataset.field] = el.value;
  $('#roles-submit').disabled = sending || rolesPayload(sel, info()) === null;
});
$('#roles-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (sending) return;
  readForm();
  const idleConfig = info().idleConfig, payload = rolesPayload(sel, info());
  if (!payload) return;
  if (idleConfig) payload.expectedVersion = project().roleConfigVersion;
  sending = true;
  $('#roles-submit').disabled = true;
  $('#roles-status').textContent = t('goals.roles.sending');
  try {
    await api(`/projects/${encodeURIComponent(ui.selectedProject)}/roles${idleConfig ? '/config' : ''}`, payload);
    clearPlans();
    $('#roles-dialog').close();
    toast(idleConfig ? t('goals.roles.saved') : t('goals.roles.started'));
    await refresh();
  } catch (error) {
    $('#roles-status').textContent = error.message;
  } finally {
    sending = false;
    paint();
  }
});
document.addEventListener('click', async event => {
  const el = event.target.closest('[data-role-cancel]');
  if (!el) return;
  el.disabled = true;
  try {
    await api(`/projects/${encodeURIComponent(ui.selectedProject)}/roles/cancel`, {});
    toast(t('goals.roles.cancelledToast'));
  } catch (error) {
    toast(error.message, true);
  } finally {
    await refresh();
  }
});
