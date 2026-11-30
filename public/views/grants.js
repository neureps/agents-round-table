// 허용된 접근 카드(WO-11c): 프로젝트 화면에 목록을 불러와 그리고, 철회(두 번 눌러 확인)와 직접 추가(이 기기에서만)를 보낸다.
import { armButton, disarmButton } from '../lib/confirm-button.js';
import { api, toast } from '../shared/api.js';
import { $, openAdvanced } from '../shared/format.js';
import { ui } from '../ui.js';
import { renderGrantsCard } from './render-grants.js';
import { paint } from '../lib/region.js';
import { t } from '../i18n/index.js';

let loading = null;
const state = { projectId: null, sig: null, grants: [], error: null, aliases: null, safe: null };
const usesCodex = project => [project?.roles?.lead, project?.roles?.worker].some(who => who?.provider === 'codex')
  || project?.intake?.lead?.provider === 'codex';
const current = () => (ui.state?.projects || []).find(p => p.id === ui.selectedProject);
function draw() {
  const card = $('#access-card'), html = renderGrantsCard(state.grants, { error: state.error, aliases: state.aliases, safe: state.safe,
    codex: usesCodex(current()), open: openAdvanced.has('card-access') });
  paint(card, html, { folds: true });      // 다시 그려도 사용자가 연 접기는 열려 있게 한다
  card.hidden = !html;
}
async function load(project) {
  state.projectId = project.id;
  state.sig = JSON.stringify(project.access || null);
  try {
    const found = await api(`/projects/${encodeURIComponent(project.id)}/access`);
    state.grants = found.grants;
    state.safe = found.safe ?? null;
    state.error = null;
  } catch (error) {
    state.grants = [];
    state.safe = null;
    state.error = error.message;
  }
  try {
    const found = await api('/ssh-aliases');      // 이 기기 앞에서만 목록이 온다(공개 주소는 빈 목록 + local:false)
    state.aliases = found.local ? found.aliases : null;
  } catch {
    state.aliases = null;
  }
  draw();
}
// 화면을 그릴 때마다 부른다. 이 프로젝트의 허용 요약(project.access)이 바뀌었을 때만 목록을 다시 읽는다.
export function refreshGrants() {
  const project = current(), card = $('#access-card');
  if (!project || ui.selectedProject === 'unassigned') {
    card.hidden = true;
    state.projectId = null;
    return;
  }
  if (state.projectId !== project.id || state.sig !== JSON.stringify(project.access || null)) {
    if (!loading) loading = load(project).finally(() => { loading = null; });
    return;
  }
  draw();
}
document.addEventListener('click', async event => {
  const chip = event.target.closest('[data-grant-alias]');
  if (chip) {
    $('#grant-add-value').value = chip.dataset.grantAlias;
    return;
  }
  const button = event.target.closest('[data-grant-revoke]');
  if (!button) return;
  if (button.dataset.armed !== '1') {      // 철회는 한 번 더 눌러 확인한다
    armButton(button, t('quiet.grants.armRevoke'), { action: t('common.confirm.revoke'), danger: true });
    return;
  }
  disarmButton(button);button.disabled = true;
  try {
    await api(`/projects/${encodeURIComponent(ui.selectedProject)}/access/revoke`, { grantId: button.dataset.grantRevoke });
    toast(t('quiet.grants.toast.revoked'));
  } catch (error) {
    toast(error.message, true);
  } finally {
    const project = current();
    if (project) await load(project);
  }
});
document.addEventListener('change', event => {
  if (event.target.id !== 'grant-add-kind') return;
  const network = event.target.value === 'network';
  $('#grant-add-alias').hidden = network;
  $('#grant-add-aliases').hidden = network;
  $('#grant-add-warning').hidden = !network;
});
document.addEventListener('submit', async event => {
  if (event.target.id !== 'grant-add-form') return;
  event.preventDefault();
  const kind = $('#grant-add-kind').value, value = $('#grant-add-value').value.trim();
  if (kind === 'ssh' && !value) {
    toast(t('quiet.grants.toast.needAlias'), true);
    return;
  }
  const submit = event.target.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await api(`/projects/${encodeURIComponent(ui.selectedProject)}/access/add`, kind === 'network' ? { kind } : { kind, value });
    toast(t('quiet.grants.toast.allowed'));
    $('#grant-add-value').value = '';
  } catch (error) {
    toast(error.message, true);
  } finally {
    submit.disabled = false;
    const project = current();
    if (project) await load(project);
  }
});
// 자동 허용 명령(WO-12d): 켜기·끄기, 항목 체크, 직접 추가·빼기. 서버가 돌려준 보기로 다시 그린다.
async function saveSafe(payload, done) {
  try {
    state.safe = (await api(`/projects/${encodeURIComponent(ui.selectedProject)}/safe-commands`, payload)).safe;
    if (done) toast(done);
  } catch (error) {
    toast(error.message, true);
    const project = current();
    if (project) await load(project);
    return;
  }
  draw();
}
document.addEventListener('click', event => {
  const toggle = event.target.closest('[data-safe-enabled]'), remove = event.target.closest('[data-safe-remove]');
  if (toggle) saveSafe({ enabled: toggle.dataset.safeEnabled === 'true' }, t('quiet.safe.toast.changed'));
  if (remove) saveSafe({ remove: remove.dataset.safeRemove }, t('quiet.safe.toast.removed'));
});
document.addEventListener('change', event => {
  const box = event.target.closest('[data-safe-item]');
  if (box) saveSafe({ item: { id: box.dataset.safeItem, on: box.checked } });
});
document.addEventListener('submit', event => {
  if (event.target.id !== 'safe-add-form') return;
  event.preventDefault();
  const input = $('#safe-add-value'), value = input.value.trim();
  if (!value) return;
  saveSafe({ add: value }, t('quiet.safe.toast.added')).then(() => { const field = $('#safe-add-value'); if (field) field.value = ''; });
});
