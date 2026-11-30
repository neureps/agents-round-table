// 대화에서 「기다리는 지시」 취소: 결정함의 같은 취소처럼 두 번 눌러야 한다. 대화가 다시 그려져도 같은 지시의 확인 대기가 이어진다(lib/confirm-button.js의 follow).
import { armButton, disarmButton, CONFIRM_MS } from '../lib/confirm-button.js';
import { t } from '../i18n/index.js';
let armed = null;      // { id, until }
export function confirmChatCancel(button) {
  const id = button.dataset.chatActionCancel;
  if (armed && armed.id === id && Date.now() < armed.until) { armed = null;disarmButton(button);return true; }
  armed = { id, until: Date.now() + CONFIRM_MS };
  armButton(button, t('chat.action.cancelConfirm'), { action: t('common.confirm.cancelOrder'), follow: `[data-chat-action-cancel="${CSS.escape(id)}"]`, onCancel: () => { armed = null; } });
  return false;
}
