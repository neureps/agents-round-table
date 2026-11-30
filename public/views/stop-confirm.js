// 목표 중지는 되돌릴 수 없다: 두 번 눌러야 하고, 화면이 다시 그려져 단추가 새로 만들어져도 같은 목표의 확인 대기가 이어진다.
import { armButton, disarmButton, CONFIRM_MS } from '../lib/confirm-button.js';
import { ui } from '../ui.js';
import { t } from '../i18n/index.js';
let armed = null;      // { runId, until }
export const goalName = runId => String((ui.state?.runs || []).find(r => r.id === runId)?.title || (ui.state?.runs || []).find(r => r.id === runId)?.goal || '').split('\n')[0].slice(0, 40);
function show(button, runId) {
  armButton(button, t('goals.actions.stopConfirm', goalName(runId)), { action: t('common.confirm.stop'), danger: true, follow: `[data-run-action="stop"][data-run-id="${runId}"]`, onCancel: () => { armed = null; } });
}
// 두 번째 누름이면 true. 첫 번째면 단추를 확인 대기로 바꾸고 false.
export function confirmStop(button, runId) {
  if (armed && armed.runId === runId && Date.now() < armed.until) { armed = null;disarmButton(button);return true; }
  armed = { runId, until: Date.now() + CONFIRM_MS };show(button, runId);
  return false;
}
