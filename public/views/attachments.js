import { withAttachmentRead } from './attachment-pending.js';
// 접수 첨부의 연결(WO-10h): 홈 접수 상자·새 프로젝트 대화상자에서는 브라우저가 첨부를 들고 있다가 intake/start가 프로젝트를 만들면 바로 올리고,
// 접수 페이지에서는 곧바로 서버에 올린다. 실패는 서버가 attachmentErrors로도 남겨 첫 회차 시작을 막는다(화면은 이유를 보인다).
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { refresh } from '../lib/bus.js';
import { previousUpload } from './intake-request.js';
import { fileProblem, renderHomeAttach } from './render-attachments.js';
import { paint } from '../lib/region.js';
import { t } from '../i18n/index.js';

ui.homeAttach ??= [];
// 「이 파일의 내용이 모델에게 보내집니다」 체크 상태: 범위별(홈, 새 프로젝트 창, 접수의 프로젝트 ID)로 ui에 두고 다시 그려도 유지한다(사용자가 끄기 전까지).
ui.attachConfirm ??= {};
ui.attachChanges ??= {};
export const attachConfirmKey = (scope, projectId = ui.intakeProject) => (scope === 'page' ? `page:${projectId || ''}` : String(scope));
const local = () => !ui.publicOrigin;
const MAX = 5;
export function paintHomeAttach() {
  for (const box of document.querySelectorAll('[data-home-attach]')) {
    const html = renderHomeAttach(ui.homeAttach.map(({ text, path, url, ...rest }) => rest), { local: local(),
      busy: ui.homeBusy === true || ui.intakeSending === true, scope: box.dataset.homeAttach, confirmed: ui.attachConfirm[attachConfirmKey(box.dataset.homeAttach)] === true });
    const summary = box.closest('details')?.querySelector(':scope > summary');
    if (summary) summary.textContent = ui.homeAttach.length ? t('home.attach.summary', ui.homeAttach.length, ui.homeAttach[0].name) : t('home.quick.attach');
    paint(box, html);
  }
  document.dispatchEvent(new Event('intake-attachments-change'));
}
const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
const baseName = path => String(path).split('/').filter(Boolean).at(-1) || path;
// 올릴 항목 하나를 서버 요청 본문으로.
const bodyOf = item => ({ uploadId: item.key, ...(item.kind === 'path' ? { path: item.path, confirm: true } : { name: item.name,
  text: item.text }) });

async function addTo(scope, item, projectId = ui.intakeProject) {
  if (scope !== 'page') {      // 홈 상자·새 프로젝트 대화상자: 브라우저가 들고 있다가 프로젝트가 생기면 올린다
    if (ui.homeAttach.length >= MAX) return toast(t('chat.attach.max', MAX), true);
    ui.homeAttach.push({ key: previousUpload(item.name, new Set(ui.homeAttach.map(a => a.key))) || crypto.randomUUID(), ...item });
    return paintHomeAttach();
  }
  try {
    const pending = (ui.state?.projects || []).find(p => p.id === projectId)?.intake?.attachmentUploads?.find(u => u.status === 'pending' && u.name === item.name);
    item.key = pending?.id || crypto.randomUUID();
    await api(`/projects/${encodeURIComponent(projectId)}/intake/attachments/prepare`, { uploads: [{ id: item.key, name: item.name }] });
    await refresh();
    await api(`/projects/${encodeURIComponent(projectId)}/intake/attachments`, bodyOf(item));
    toast(t('chat.attach.added'));
  } catch (error) {
    toast(error.message, true);
  } finally {
    await refresh();
  }
}
export async function attachFileList(files, scope, projectId = ui.intakeProject) {
  const selected = [...files];
  return withAttachmentRead(ui, () => document.dispatchEvent(new Event('intake-attachments-change')), async () => {
    try {
      for (const file of selected) {
        const problem = fileProblem(file.name, file.size);
        if (problem) { toast(problem, true); continue; }
        await addTo(scope, { kind: 'upload', name: file.name, size: file.size, text: await file.text() }, projectId);
      }
    } catch (error) { toast(error.message || t('chat.attach.readFailed'), true); }
  });
}
export async function attachFiles(input) {
  const projectId = ui.intakeProject;
  try { await attachFileList(input.files, input.dataset.attachFile, projectId); } finally { input.value = ''; }
}
export async function attachPath(button) {
  const scope = button.dataset.attachPathAdd, box = button.closest('.attach-controls');
  const field = box.querySelector('[data-attach-path-input]'), path = field.value.trim();
  if (!path) return toast(t('chat.attach.needPath'), true);
  if (!box.querySelector('[data-attach-path-confirm]').checked) return toast(t('chat.attach.needConsent'), true);
  let size = 0, name = baseName(path);
  if (scope !== 'page') {      // 대기 목록(프로젝트가 생기기 전)에 넣는 순간 서버에 「검사만」을 물어, 실패하면 그 자리에서 이유를 보이고 통과하면 실제 크기를 보인다
    try { const checked = await api('/attachments/check-path', { path });size = checked.size;name = checked.name || name; }
    catch (error) { toast(`${baseName(path)}: ${error.message}`, true);return; }
  }
  field.value = '';
  await addTo(scope, { kind: 'path', name, size, path });
}
// 경로 첨부의 원본이 바뀌었는지(접수 화면에 들어올 때 한 번): 자동으로 덮어쓰지 않고 「다시 첨부」 버튼만 보인다.
export async function checkAttachChanges(repaint = () => {}) {
  const project = ui.intakeProject;
  if (project) delete ui.attachChanges[project];      // 일찍 돌아가기 전에 지운다: 다른 프로젝트·이전 결과가 남아 있지 않게(프로젝트 ID로 나눠 둔다)
  if (!project || ui.publicOrigin || !(ui.state?.projects || []).find(p => p.id === project)?.intake?.attachments?.some(a => a.kind === 'path')) return;
  try { ui.attachChanges[project] = (await api(`/projects/${encodeURIComponent(project)}/intake/attachments/changes`, {})).changed || {};repaint(); } catch { /* 확인하지 못하면 알리지 않는다 */ }
}
export async function attachRefresh(id) {
  try { await api(`/projects/${encodeURIComponent(ui.intakeProject)}/intake/attachments/refresh`, { id });toast(t('chat.attach.refreshed'));delete ui.attachChanges[ui.intakeProject]?.[id]; }
  catch (error) { toast(error.message, true); }
  finally { await refresh(); }
}
export function attachPendingRemove(key) {
  ui.homeAttach = ui.homeAttach.filter(item => item.key !== key);
  paintHomeAttach();
}
export async function attachRemove(id) {
  try {
    await api(`/projects/${encodeURIComponent(ui.intakeProject)}/intake/attachments/remove`, { id });
  } catch (error) {
    toast(error.message, true);
  } finally {
    await refresh();
  }
}
export async function attachDismiss(key = '') {
  try {
    await api(`/projects/${encodeURIComponent(ui.intakeProject)}/intake/attachments/dismiss`, key ? { key } : {});
  } catch (error) {
    toast(error.message, true);
  } finally {
    await refresh();
  }
}
// intake/start가 프로젝트를 만든 직후: 들고 있던 첨부를 차례로 올린다. 올라간 것은 목록에서 빼고, 실패는 이유와 함께 돌려준다(서버도 기록해 첫 회차를 막는다).
export async function uploadPending(projectId) {
  const failures = [];
  for (const item of [...ui.homeAttach]) {
    try {
      await api(`/projects/${encodeURIComponent(projectId)}/intake/attachments`, bodyOf(item));
    } catch (error) {
      failures.push(`${item.name}: ${error.message}`);
    }
    ui.homeAttach = ui.homeAttach.filter(other => other.key !== item.key);
  }
  paintHomeAttach();
  if (failures.length) toast(t('chat.attach.uploadFailed', failures.length, failures.join(' / ')), true);
  return failures;
}

// 「이 파일의 내용이 모델에게 보내집니다」 체크가 파일 올리기·링크·경로 첨부를 켜고 끈다(체크하지 않으면 「체크해야 첨부됩니다」).
// 꺼진 컨트롤을 누르거나 파일을 끌어 놓으면 체크박스로 포커스를 옮기고 잠깐 강조한다.
export function flashAttachConfirm(controls) {
  const box = controls?.querySelector?.('[data-attach-confirm]');
  if (!box) return;
  box.focus({ preventScroll: false });
  const label = box.closest('.attach-confirm');label?.classList.add('attach-confirm-flash');
  setTimeout(() => label?.classList.remove('attach-confirm-flash'), 1400);
}
document.addEventListener('change', event => {
  const box = event.target.closest?.('[data-attach-confirm]');
  if (!box) return;
  const controls = box.closest('.attach-controls');
  ui.attachConfirm[attachConfirmKey(box.dataset.attachConfirm)] = box.checked;
  for (const el of controls.querySelectorAll('[data-attach-file],[data-attach-path-add]')) el.disabled = !box.checked;
  for (const note of controls.querySelectorAll('[data-attach-confirm-note]')) note.hidden = box.checked;
});
document.addEventListener('click', event => {      // 꺼진 컨트롤(pointer-events 없음)을 누르면 그 감싸개가 받는다
  const gate = event.target.closest?.('[data-attach-gate]'), controls = event.target.closest?.('.attach-controls');
  if (!gate || !controls || controls.querySelector('[data-attach-confirm]')?.checked) return;
  event.preventDefault();flashAttachConfirm(controls);
}, true);
