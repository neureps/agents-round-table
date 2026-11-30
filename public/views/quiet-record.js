// 「방해금지 기록」 패널의 상태·이벤트. 정본은 서버이고 여기서는 보기와 처리 요청만 한다(처리는 방해금지가 꺼진 뒤에만 서버가 받는다).
// 상태: ui.quietRecord[projectId] = { data, lists:{resume,confirm,none}, generation, busy, error, reviseFor, note }
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { renderQuietRecord } from './render-quiet-record.js';
import { refresh } from '../lib/bus.js';
import { t } from '../i18n/index.js';

const all = () => (ui.quietRecord ??= {});
const GROUPS = ['resume', 'confirm', 'none'];
const url = (projectId, query = {}) => {
  const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
  return `/projects/${encodeURIComponent(projectId)}/quiet-decisions${q.size ? `?${q}` : ''}`;
};
const changed = projectId => document.dispatchEvent(new CustomEvent('quiet-record-changed', { detail: { projectId } }));
export const quietRecordHtml = projectId => renderQuietRecord(all()[projectId] || null);
export const quietRecordStateOf = projectId => all()[projectId] || null;

// 세 묶음을 각각 받는다(요약 카드와 기간 목록은 첫 응답에서 쓴다). generation을 비우면 가장 최근 기간이다.
export async function loadQuietRecord(projectId, { generation = null } = {}) {
  const previous = all()[projectId];
  all()[projectId] = { ...(previous || {}), busy: true, error: null };
  changed(projectId);
  try {
    const first = await api(url(projectId, { generation, group: 'resume' }));
    const [confirm, none] = await Promise.all(['confirm', 'none'].map(group => api(url(projectId, { generation: first.generation, group }))));
    all()[projectId] = { data: first, generation: first.generation, lists: { resume: first, confirm, none }, busy: false, error: null, reviseFor: null, note: '' };
  } catch (error) {
    all()[projectId] = { ...(previous || {}), busy: false, error: error.message };
  }
  changed(projectId);
}
async function more(projectId, group) {
  const state = all()[projectId], list = state?.lists?.[group];
  if (!list?.next || state.busy) return;
  state.busy = true;changed(projectId);
  try {
    const next = await api(url(projectId, { generation: state.generation, group, cursor: list.next }));
    state.lists[group] = { ...next, items: [...list.items, ...next.items] };
  } catch (error) { state.error = error.message; }
  state.busy = false;changed(projectId);
}
async function resolve(projectId, id, body) {
  const state = all()[projectId];
  if (!state || state.busy) return;
  state.busy = true;state.error = null;changed(projectId);
  try {
    await api(`${url(projectId)}/${encodeURIComponent(id)}/resolve`, body);
    toast(body.action === 'confirm' ? t('quiet.record.toast.confirm') : body.action === 'revise' ? t('quiet.record.toast.revise') : t('quiet.record.toast.resume'));
    await loadQuietRecord(projectId, { generation: state.generation });
    try { await refresh(); } catch { /* 화면 갱신 실패는 기록 처리 결과와 무관하다 */ }
  } catch (error) {
    const fresh = all()[projectId] || state;
    fresh.busy = false;fresh.error = error.message;changed(projectId);
  }
}
async function addNeeds(projectId, id) {
  const state = all()[projectId];
  if (!state || state.busy) return;
  state.busy = true;state.error = null;changed(projectId);
  try {
    const done = await api(`${url(projectId)}/${encodeURIComponent(id)}/add-needs`, {});
    toast(done.manual?.length ? t('quiet.record.toast.addedManual') : t('quiet.record.toast.added'));
    await loadQuietRecord(projectId, { generation: state.generation });
    try { await refresh(); } catch { /* 화면 갱신 실패는 처리 결과와 무관하다 */ }
  } catch (error) {
    const fresh = all()[projectId] || state;
    fresh.busy = false;fresh.error = error.message;changed(projectId);
  }
}
const cardOf = target => target.closest?.('[data-quiet-record-root]');

document.addEventListener('click', event => {
  const root = cardOf(event.target);
  const opener = event.target.closest?.('[data-quiet-record-open]');
  if (opener && !root) {
    if (opener.id === 'quiet-history' && (opener.disabled || opener.hidden || !opener.dataset.quietRecordOpen)) return;      // 상단 아이콘: 꺼져 있거나 숨겨졌으면 무시
    openQuietRecord(opener.dataset.quietRecordOpen || ui.selectedProject);return;
  }
  if (!root) return;
  const projectId = root.dataset.quietRecordRoot, state = all()[projectId], button = event.target.closest('button');
  if (!button || !state) return;
  const d = button.dataset;
  if (button.hasAttribute('data-qr-reload')) void loadQuietRecord(projectId, { generation: state.generation });
  else if (d.qrResume) void resolve(projectId, d.qrResume, { action: 'resume' });
  else if (d.qrNeeds) void addNeeds(projectId, d.qrNeeds);
  else if (d.qrProvConfirm) void resolve(projectId, d.qrProvConfirm, { action: 'confirm' });
  else if (d.qrProvReject && String(state.note || '').trim()) void resolve(projectId, d.qrProvReject, { action: 'reject', note: state.note.trim() });
  else if (d.qrConfirm) void resolve(projectId, d.qrConfirm, { action: 'confirm' });
  else if (d.qrReviseOpen) { state.reviseFor = state.reviseFor === d.qrReviseOpen ? null : d.qrReviseOpen;state.note = '';changed(projectId); }
  else if (d.qrReviseSend && String(state.note || '').trim()) void resolve(projectId, d.qrReviseSend, { action: 'revise', note: state.note.trim() });
  else if (d.qrMore) void more(projectId, d.qrMore);
});
document.addEventListener('input', event => {
  const root = cardOf(event.target), area = event.target.closest?.('[data-qr-note]');
  if (!root || !area) return;
  const projectId = root.dataset.quietRecordRoot, state = all()[projectId];
  if (!state) return;
  state.note = area.value;
  const send = root.querySelector?.(`[data-qr-revise-send="${CSS.escape(area.dataset.qrNote)}"],[data-qr-prov-reject="${CSS.escape(area.dataset.qrNote)}"]`);
  if (send) send.disabled = !String(state.note).trim() || state.busy === true || state.data?.quietOn === true;
});
document.addEventListener('change', event => {
  const root = cardOf(event.target), select = event.target.closest?.('[data-qr-generation]');
  if (root && select) void loadQuietRecord(root.dataset.quietRecordRoot, { generation: select.value });
});

// 프로젝트 화면의 「방해금지 기록」 단추: 패널을 대화창으로 연다.
export function openQuietRecord(projectId = ui.selectedProject) {
  if (!projectId || document.querySelector('dialog.quiet-record-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'quiet-record-dialog';dialog.dataset.quietHistory = '';
  dialog.innerHTML = `<div data-quiet-record-root data-quiet-record-slot></div><button type="button" class="quiet" data-qr-close>${t('quiet.close')}</button>`;
  const slot = dialog.querySelector('[data-quiet-record-slot]');
  slot.dataset.quietRecordRoot = projectId;
  const paint = () => {
    const refs = slot.querySelector('[data-qr-refs]'), wasOpen = refs?.open === true;
    slot.innerHTML = quietRecordHtml(projectId);
    if (wasOpen) slot.querySelector('[data-qr-refs]')?.setAttribute('open', '');      // 다시 그려도 펼친 참고 기록은 그대로
  };
  const onChange = e => { if (e.detail?.projectId === projectId) paint(); };
  dialog.addEventListener('click', e => { if (e.target.closest('[data-qr-close]')) dialog.close(); });
  dialog.addEventListener('close', () => { document.removeEventListener('quiet-record-changed', onChange);dialog.remove(); });
  document.addEventListener('quiet-record-changed', onChange);
  document.body.append(dialog);
  paint();
  dialog.showModal();
  void loadQuietRecord(projectId);
}
