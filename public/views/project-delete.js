// 프로젝트·목표 지우기 버튼: 실행 중이면 「중지」, 아니면 「지우기」. 지우기는 먼저 지울 것(세션 수)을 보여 주고 한 번 더 눌러야 지운다. 공개 주소에서도 쓴다.
import { armButton, disarmButton } from '../lib/confirm-button.js';
import { api, apiShared, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { deleteConfirmText, deleteMode } from './render-status.js';
import { t } from '../i18n/index.js';

const current = () => (ui.state?.projects || []).find(p => p.id === ui.selectedProject);
let requestSequence = 0, selected = null, deleting = false;
export async function refreshDelete() {
  const project = current(), real = Boolean(project) && ui.selectedProject !== 'unassigned';
  const button = $('#delete-project'), reason = $('#project-delete-reason'), menu = $('#project-management');
  const seq = ++requestSequence;
  menu.hidden = !real; button.hidden = !real;
  if (selected !== project?.id) {
    selected = project?.id; menu.open = false; button.dataset.checkedFor = '';
    for (const [control, label] of [[button, t('chat.delete.project')], [$('#stop-project'), t('chat.delete.stop')]]) {
      disarmButton(control); control.dataset.armedFor = ''; control.textContent = label;
    }
  }
  const mode = real ? deleteMode(project, ui.state.runs, ui.state.deliveries || []) : 'none';
  $('#stop-project').hidden = mode !== 'stop';
  if (!real) { reason.hidden = true; return; }
  if (deleting || mode !== 'delete' || button.dataset.checkedFor !== project.id) button.disabled = true;
  if (button.dataset.checkedFor !== project.id) { reason.hidden = false; reason.textContent = t('chat.delete.checking'); }
  try {
    const found = await apiShared(`/projects/${encodeURIComponent(project.id)}/delete-check`);
    if (seq !== requestSequence || selected !== project.id) return;
    button.dataset.checkedFor = project.id; button.disabled = deleting || !found.canDelete;
    reason.hidden = false;
    reason.textContent = found.canDelete ? t('chat.delete.can') : found.reason || t('chat.delete.finishFirst');
    $('#stop-project').hidden = !found.canStop;
    if (!found.canDelete) disarmButton(button);
  } catch {
    if (seq !== requestSequence) return;
    button.disabled = true; reason.hidden = false; reason.textContent = t('chat.delete.checkFailed');
  }
}
// 두 번 눌러 확인(lib/confirm-button.js): 취소되면 대상 표시를 지운다.
function arm(button, text, action, target = button.dataset.runDelete || ui.selectedProject) {
  armButton(button, text, { action, danger: true, onCancel: () => { button.dataset.armedFor = ''; } });
  button.dataset.armedFor = target;
}
$('#stop-project')?.addEventListener('click', async event => {
  const button = event.currentTarget, id = ui.selectedProject;
  if (button.dataset.armed !== '1' || button.dataset.armedFor !== id) return arm(button, t('chat.delete.stopAgain'), t('common.confirm.stop'), id);
  disarmButton(button);button.disabled = true;
  try {
    const done = await api(`/projects/${encodeURIComponent(id)}/stop`, {});
    toast(t('chat.delete.stopped', done.stopped));
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
    disarmButton(button);
  }
});
const resetDelete = button => {
  button.disabled = false;
  disarmButton(button); button.dataset.armedFor = '';
};
$('#delete-project')?.addEventListener('click', async event => {
  const button = event.currentTarget, id = ui.selectedProject;
  if (button.dataset.armed !== '1' || button.dataset.armedFor !== id) {
    try {
      const found = await api(`/projects/${encodeURIComponent(id)}/delete-check`);      // 눌렀을 때는 가장 새 값으로 확인한다
      if (ui.selectedProject !== id || selected !== id) return;
      if (found.canDelete) { button.dataset.stopAuto = found.stopFirst ? '1' : '';arm(button, deleteConfirmText(found), found.stopFirst ? t('common.confirm.stopDelete') : t('common.confirm.delete'), id); }
      else toast(found.reason, true);
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }
  disarmButton(button);deleting = true; button.disabled = true;
  try {
    const done = await api(`/projects/${encodeURIComponent(id)}/delete`, button.dataset.stopAuto === '1' ? { stopAuto: true } : {});
    toast(t('chat.delete.projectDone', done.sessions));
    if (ui.selectedProject === id) $('#back-projects').click();
  } catch (error) {
    toast(error.message, true);
  } finally {
    deleting = false; resetDelete(button);
  }
});
// 목표 하나 지우기(목표 화면의 「목표 지우기」): 같은 두 번 누름.
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-run-delete]');
  if (!button) return;
  if (button.dataset.armed !== '1') return arm(button, t('chat.delete.goalAgain'), t('common.confirm.delete'));
  disarmButton(button);button.disabled = true;
  try {
    await api(`/runs/${encodeURIComponent(button.dataset.runDelete)}/delete`, {});
    toast(t('chat.delete.goalDone'));
    ui.selectedRun = null;
    $('#back-projects')?.click();
  } catch (error) {
    toast(error.message, true);
    button.disabled = false;
  }
});
