// 새 버전 확인·서버 로그 보기 카드(WO-8b). 이 기기 앞(로컬)에서만 보이고, 서버도 같은 기준으로 막는다. 읽기만 한다.
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { renderMaintenance } from './render-maintenance.js';
import { t } from '../i18n/index.js';

const state = { update: null, logs: null, busy: null, error: '' };
const isLocal = () => ['127.0.0.1', 'localhost'].includes(location.hostname);
const body = () => $('#maintenance-body');
function paint() {
  body().innerHTML = renderMaintenance(state);
}
export function refreshMaintenance() {
  const card = $('#maintenance-card');
  if (!card) return;
  card.hidden = !isLocal();      // 공개 주소에서는 카드를 숨긴다(API도 403)
  if (!card.hidden) paint();
}
async function run(kind, action) {
  state.busy = kind;
  state.error = '';
  paint();
  try {
    await action();
  } catch (failure) {
    state.error = failure.message;
  }
  state.busy = null;
  paint();
}
body()?.addEventListener('click', async event => {
  const copy = event.target.closest('button[data-mt-copy]');
  if (copy) {
    try {
      await navigator.clipboard.writeText(copy.dataset.mtCopy);
      toast(t('settings.copy.terminal'));
    } catch {
      toast(t('settings.copy.commandDenied'), true);
    }
    return;
  }
  const el = event.target.closest('button[data-mt]');
  if (!el) return;
  if (el.dataset.mt === 'check') run('check', async () => { state.update = await api('/maintenance/update-check'); });
  else if (el.dataset.mt === 'logs') run('logs', async () => { state.logs = await api('/maintenance/logs?lines=200'); });
  else if (el.dataset.mt === 'close-logs') {
    state.logs = null;
    paint();
  }
});
