// Cloudflare Access 설정 카드(WO-9c). 이 기기 앞(로컬)에서만 보이고 서버도 같은 기준으로 쓰기를 막는다. AUD는 제출하는 즉시 입력칸에서 지운다.
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { renderAccess } from './render-access.js';
import { t } from '../i18n/index.js';

const view = { confirmOn: false, busy: false, check: null, error: '' };
let last = null;
const isLocal = () => ['127.0.0.1', 'localhost'].includes(location.hostname);
const body = () => $('#access-body');
const keep = () => ({ team: $('#access-body [data-ac-team]')?.value, email: $('#access-body [data-ac-email]')?.value });
function paint(restore = null) {
  body().innerHTML = renderAccess(last, view);
  if (restore?.email) body().querySelector('[data-ac-email]').value = restore.email;
}
export async function refreshAccess({ force = false } = {}) {
  const card = $('#cloudflare-access-card');
  if (!card) return;
  card.hidden = !isLocal();
  if (card.hidden) return;
  if (!force && body().contains(document.activeElement) && document.activeElement.matches('input')) return;
  last = (await api('/external')).access;
  paint();
}
async function act(action, { forgetEmail = false } = {}) {
  view.busy = true;
  view.error = '';
  const restore = keep();
  paint(restore);
  try {
    await action();
  } catch (failure) {
    view.error = failure.message;
  }
  view.busy = false;
  paint(forgetEmail && !view.error ? null : restore);      // 저장에 성공하면 이메일 입력칸은 비운다
}
const save = payload => api('/external/access', payload, 'PUT').then(status => {
  last = status.access;
  return status;
});
body()?.addEventListener('click', event => {
  const el = event.target.closest('button[data-ac]');
  if (!el) return;
  const name = el.dataset.ac;
  if (name === 'turn-on') {
    view.confirmOn = true;
    return paint(keep());
  }
  if (name === 'turn-on-no') {
    view.confirmOn = false;
    return paint(keep());
  }
  if (name === 'turn-on-yes') {
    return act(async () => {
      await save({ enabled: true });
      view.confirmOn = false;
      toast(t('quiet.access.toast.on'));
    });
  }
  if (name === 'turn-off') {
    return act(async () => {
      await save({ enabled: false });
      toast(t('quiet.access.toast.off'));
    });
  }
  if (name === 'check') {
    return act(async () => {
      view.check = await api('/external/access/check', {});
      last = (await api('/external')).access;      // 키 목록 줄도 같은 결과로 바꾼다
    });
  }
  if (name === 'remove-email') {
    return act(async () => {
      const emails = (last.emails || []).filter(email => email !== el.dataset.email);
      await save({ emails });
      toast(t('quiet.access.toast.removed'));
    });
  }
});
body()?.addEventListener('submit', event => {
  const form = event.target.closest('form[data-ac-form]');
  if (!form) return;
  event.preventDefault();
  const team = form.querySelector('[data-ac-team]').value.trim(), audInput = form.querySelector('[data-ac-aud]'), aud = audInput.value.trim();
  const email = form.querySelector('[data-ac-email]').value.trim(), days = Number(form.querySelector('[data-ac-days]').value);
  audInput.value = '';      // 제출하는 즉시 지운다(요청 본문에만 있다)
  const patch = {};
  if (team) patch.teamDomain = team;
  if (aud) patch.aud = aud;
  if (Number.isFinite(days) && days >= 1) patch.sessionSeconds = Math.round(days * 86400);
  const emails = [...(last?.emails || [])];
  if (email && !emails.includes(email.toLowerCase())) emails.push(email);
  if (emails.length) patch.emails = emails;
  act(async () => {
    await save(patch);
    toast(t('quiet.access.toast.saved'));
  }, { forgetEmail: true }).catch(() => {});
});
