// 계획의 대기 후보 빼기: 두 번 눌러야 한다. 화면이 다시 그려져 단추가 새로 만들어져도 누른 자리의 확인 대기가 이어진다(lib/confirm-button.js의 follow).
import { armButton, disarmButton, CONFIRM_MS } from '../lib/confirm-button.js';
import { api, toast } from '../shared/api.js';
import { refresh } from '../lib/bus.js';
import { t } from '../i18n/index.js';
let armed = null;      // { id, until }
function show(button, id) {
  armButton(button, t('goals.progress.dropConfirm', button.dataset.dropTitle), { action: t('common.confirm.drop'), follow: `[data-drop-candidate="${CSS.escape(id)}"]`, onCancel: () => { armed = null; } });
}
export function confirmDrop(button) {
  const id = button.dataset.dropCandidate;
  if (armed && armed.id === id && Date.now() < armed.until) { armed = null;disarmButton(button);return true; }
  armed = { id, until: Date.now() + CONFIRM_MS };show(button, id);
  return false;
}
globalThis.document?.addEventListener?.('click', async event => {
  const button = event.target.closest?.('[data-drop-candidate]');
  if (!button || !confirmDrop(button)) return;
  button.disabled = true;
  try {
    const done = await api(`/projects/${encodeURIComponent(button.dataset.dropProject)}/intake/plan-drop`, { candidateId: button.dataset.dropCandidate });
    toast(t('goals.progress.dropped', done.title));
    await refresh();
  } catch (error) { toast(error.message, true);button.disabled = false; }
});
