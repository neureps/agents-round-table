// 외부 접속 카드: 상태 읽기와 설정(WO-6b). 이 기기 앞(로컬)에서만 쓰기 버튼이 있고, 서버도 같은 기준으로 쓰기를 막는다.
// 비밀번호는 제출하는 즉시 입력칸에서 지우고(요청 본문에만 있다), 오류는 칸을 다시 그리지 않고 [data-ext-error]에 쓴다.
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { renderExternal } from './render-login.js';
import { MAX_ORIGINS } from './render-external.js';
import { t } from '../i18n/index.js';

const view = { open: false, step: 1, editUser: null, deleteUser: null, prepared: null, started: false };
let last = null;
const isLocal = () => ['127.0.0.1', 'localhost'].includes(location.hostname);
const card = () => $('#external-body');
function paint() {
  card().innerHTML = renderExternal(last, { local: isLocal(), view: isLocal() ? view : null });
}
// 처음 보일 때 아직 켜지 않았다면 설정을 열고, 끝낸 단계 다음부터 시작한다.
function firstOpen() {
  if (view.started || !last || !isLocal()) return;
  view.started = true;
  if (['absent', 'no-login'].includes(last.state)) {
    view.open = true;
    view.step = !last.origins?.length ? 1 : !last.login?.users ? 2 : 3;
  }
}
// 입력 중에는 다시 그리지 않는다(force는 사용자가 방금 한 동작의 결과).
export async function refreshExternal({ force = false } = {}) {
  if (!force && card().contains(document.activeElement) && document.activeElement.matches('input')) return;
  last = await api('/external');
  firstOpen();
  paint();
}
function say(message) {
  const line = card().querySelector('[data-ext-error]');
  if (!line) return toast(message, true);
  line.textContent = message;
  line.hidden = !message;
}
async function act(action) {
  try {
    await action();
  } catch (failure) {
    say(failure.message);
  }
}
const origins = () => [...card().querySelectorAll('[data-ext-origin]')].map(input => input.value.trim()).filter(Boolean);
const put = body => api('/external/public', body, 'PUT');

async function click(el) {
  const name = el.dataset.ext;
  if (el.dataset.extStep) {
    view.step = Number(el.dataset.extStep);
    view.editUser = view.deleteUser = null;
    return paint();
  }
  if (el.dataset.extCopy !== undefined) {
    try {
      await navigator.clipboard.writeText(el.dataset.extCopy);
      toast(t('settings.copy.terminal'));
    } catch {
      toast(t('settings.copy.commandDenied'), true);
    }
    return;
  }
  if (name === 'open') {
    view.open = true;
    view.step = !last.origins?.length ? 1 : !last.login?.users ? 2 : 1;
    return paint();
  }
  if (name === 'close') {
    view.open = false;
    view.prepared = null;
    return paint();
  }
  if (name === 'add-origin') {
    const list = card().querySelector('[data-ext-origins]');
    const row = list.firstElementChild.cloneNode(true);
    row.querySelector('input').value = '';
    list.append(row);
    el.hidden = list.children.length >= MAX_ORIGINS;
    return row.querySelector('input').focus();
  }
  if (name === 'remove-origin') {
    const list = card().querySelector('[data-ext-origins]');
    if (list.children.length > 1) el.closest('.ext-origin').remove();
    else el.closest('.ext-origin').querySelector('input').value = '';
    card().querySelector('[data-ext="add-origin"]').hidden = false;
    return;
  }
  if (name === 'turn-off' || name === 'turn-on') {
    return act(async () => {
      last = await put({ publicOrigins: last.origins, enabled: name === 'turn-on' });
      paint();
      toast(name === 'turn-on' ? t('settings.ext.turnedOn') : t('settings.ext.turnedOff'));
    });
  }
  if (name === 'change-password') {
    view.editUser = el.dataset.user;
    view.deleteUser = null;
    return paint();
  }
  if (name === 'cancel-edit') {
    view.editUser = null;
    return paint();
  }
  if (name === 'delete') {
    view.deleteUser = el.dataset.user;
    view.editUser = null;
    return paint();
  }
  if (name === 'delete-no') {
    view.deleteUser = null;
    return paint();
  }
  if (name === 'delete-yes') {
    return act(async () => {
      await api(`/external/users/${encodeURIComponent(el.dataset.user)}`, { confirm: true }, 'DELETE');
      view.deleteUser = null;
      await refreshExternal({ force: true });
      toast(t('settings.ext.userRemoved'));
    });
  }
  if (name === 'prepare') {
    return act(async () => {
      view.prepared = await api('/external/prepare', {});
      await refreshExternal({ force: true });
    });
  }
  if (name === 'recheck') return act(() => refreshExternal({ force: true }));
}
async function submit(form) {
  if (form.dataset.extForm === 'public') {
    const days = Number(form.querySelector('[data-ext-days]').value);
    return act(async () => {
      last = await put({ publicOrigins: origins(), sessionDays: days });
      view.step = last.login?.users ? 3 : 2;
      paint();
    });
  }
  if (form.dataset.extForm === 'user') {
    const username = form.querySelector('[data-ext-username]').value, passwordInput = form.querySelector('[data-ext-password]');
    const password = passwordInput.value, editing = view.editUser;
    passwordInput.value = '';      // 요청이 실패해도 비밀번호는 화면에 남기지 않는다
    return act(async () => {
      if (editing) await api(`/external/users/${encodeURIComponent(editing)}/password`, { password });
      else await api('/external/users', { username, password });
      view.editUser = null;
      await refreshExternal({ force: true });
      toast(editing ? t('settings.ext.passwordChanged') : t('settings.ext.userAdded'));
    });
  }
}
card()?.addEventListener('click', event => {
  const el = event.target.closest('button[data-ext],button[data-ext-step],button[data-ext-copy]');
  if (el) click(el).catch(failure => toast(failure.message, true));
});
// 접힘 상태는 다시 그려도 유지한다(toggle 이벤트는 거품이 없어 캡처로 받는다).
card()?.addEventListener('toggle', event => {
  if (event.target.matches?.('details[data-adv="external-detail"]')) view.detail = event.target.open;
}, true);
card()?.addEventListener('submit', event => {
  const form = event.target.closest('form[data-ext-form]');
  if (!form) return;
  event.preventDefault();
  submit(form).catch(failure => toast(failure.message, true));
});
