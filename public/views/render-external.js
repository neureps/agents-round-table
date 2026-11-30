// 외부 접속 설정(WO-6b)을 그리는 순수 함수. DOM·네트워크 없음.
// 비밀번호는 입력으로도 출력으로도 다루지 않는다: 입력칸은 값 없이 그리고, 오류는 [data-ext-error]에 따로 쓴다(다시 그리지 않는다).
import { escapeHtml } from './render-timetable.js';
import { t } from '../i18n/index.js';
const e = escapeHtml;
export const MAX_ORIGINS = 5, MIN_PASSWORD = 12;
const STEPS = () => [t('settings.ext.publicAddress'), t('settings.ext.stepUser'), t('settings.ext.stepFiles'), t('settings.ext.stepCheck')];
// 문구는 그릴 때 화면 언어로 만든다.
const STATE = {
  absent: () => [t('settings.ext.stateOff'), '', t('settings.ext.absentNote')],
  error: () => [t('settings.ext.stateError'), 'danger', ''],
  off: () => [t('settings.ext.stateDisabled'), 'warning', t('settings.ext.offNote')],
  'no-login': () => [t('settings.ext.stateNoLogin'), 'danger', t('settings.ext.noLoginNote')],
  on: () => [t('settings.ext.stateOn'), 'success', '']
};
const originRow = value => `<div class="ext-origin"><input data-ext-origin type="text" inputmode="url" autocomplete="off" autocapitalize="none" `
  + `spellcheck="false" `
  + `maxlength="253" placeholder="https://table.example.com" value="${e(value)}" aria-label="${t('settings.ext.publicAddress')}">`
  + `<button type="button" class="quiet" data-ext="remove-origin" aria-label="${t('settings.ext.removeAddress')}">${t('settings.ext.remove')}</button></div>`;

const tunnelText = tunnel => !tunnel?.checked ? t('settings.tunnel.unknown') : tunnel.roundtableTunnel ? t('settings.tunnel.on') : t('settings.tunnel.off');

// 이 기기 앞(로컬)에서만 부른다. view: { open, step, editUser, deleteUser, prepared }
export function renderExternalSetup(status, view = {}, { viaAccess = false } = {}) {
  const [label, tone, note] = (STATE[status.state] || STATE.absent)(), origins = status.origins || [], names = status.login?.names || [];
  const head = `<p><span class="badge ${tone}">${label}</span> ${e(status.state === 'error' ? (status.configError || '') : note)}</p>`;
  if (!view.open) {
    const canToggle = origins.length > 0 && status.state !== 'error';
    const summary = origins.length
      ? `<dl class="join-facts"><dt>${t('settings.ext.publicAddress')}</dt><dd>${origins.map(o => `<code>${e(o)}</code>`).join(' ')}</dd>`
        + `${viaAccess ? '' : `<dt>${t('settings.ext.users')}</dt><dd>${names.length ? names.map(e).join(', ') : t('settings.ext.none')}</dd>`}`
        + `<dt>${t('settings.ext.tunnel')}</dt><dd>${tunnelText(status.cloudflared)}</dd></dl>`
      : '';
    return `<div class="ext-setup">${head}${summary}<div class="ext-actions"><button type="button" class="primary" data-ext="open">`
      + `${status.state === 'absent' ? t('settings.ext.start') : t('settings.ext.change')}</button>`
      + `${canToggle ? `<button type="button" data-ext="${status.off ? 'turn-on' : 'turn-off'}">${status.off ? t('settings.ext.turnOnAgain') : t('settings.ext.turnOff')}</button>` : ''}</div>`
      + `<p data-ext-error class="warning-box" role="alert" hidden></p></div>`;
  }
  const step = Math.min(4, Math.max(1, view.step || 1));
  const nav = `<ol class="ext-steps">${STEPS().map((name, i) => `<li><button type="button" class="${i + 1 === step ? 'primary' : 'quiet'}" `
    + `data-ext-step="${i + 1}"${i + 1 === step ? ' aria-current="step"' : ''}>${i + 1}. ${name}</button></li>`).join('')}</ol>`;
  const error = '<p data-ext-error class="warning-box" role="alert" hidden></p>';
  let panel;
  if (step === 1) {
    const rows = (origins.length ? origins : ['']).map(originRow).join('');
    panel = `<form data-ext-form="public" class="stack"><p class="hint">${t('settings.ext.originHint', MAX_ORIGINS)}</p>`
      + `<div data-ext-origins>${rows}</div>`
      + `<button type="button" class="quiet" data-ext="add-origin"${origins.length >= MAX_ORIGINS ? ' hidden' : ''}>${t('settings.ext.addAddress')}</button>`
      + `<label>${t('settings.ext.days')}<input data-ext-days type="number" min="1" max="365" inputmode="numeric" value="${e(status.sessionDays || 30)}"></label>`
      + `${error}<button class="primary" type="submit">${t('settings.ext.saveNext')}</button></form>`;
  } else if (step === 2) {
    const edit = view.editUser;
    const list = names.map(name => view.deleteUser === name
      ? `<li class="ext-confirm"><span>${t('settings.ext.confirmRemove', e(name))}${names.length === 1 ? ` <b>${t('settings.ext.lastUser')}</b>` : ''}</span>`
        + `<button type="button" class="danger" data-ext="delete-yes" data-user="${e(name)}">${t('settings.ext.remove')}</button>`
        + `<button type="button" data-ext="delete-no">${t('settings.common.cancel')}</button></li>`
      : `<li><span>${e(name)}</span><button type="button" class="quiet" data-ext="change-password" data-user="${e(name)}">${t('settings.ext.changePassword')}</button>`
        + `<button type="button" class="quiet" data-ext="delete" data-user="${e(name)}">${t('settings.ext.delete')}</button></li>`).join('');
    panel = `<ul class="ext-users">${list || `<li class="hint">${t('settings.ext.noUsers')}</li>`}</ul>`
      + `<form data-ext-form="user" class="stack"><label>${t('settings.login.username')}<input data-ext-username type="text" autocomplete="username" autocapitalize="none" `
      + `spellcheck="false" maxlength="100" ${edit ? `value="${e(edit)}" readonly` : ''}></label>`
      + `<label>${t('settings.ext.passwordMin', MIN_PASSWORD)}<input data-ext-password type="password" autocomplete="new-password" maxlength="200"></label>`
      + `${edit ? `<p class="hint">${t('settings.ext.logoutNote')}</p>` : ''}${error}`
      + `<button class="primary" type="submit">${edit ? t('settings.ext.changePassword') : t('settings.ext.addUser')}</button>`
      + `${edit ? `<button type="button" data-ext="cancel-edit">${t('settings.common.cancel')}</button>` : ''}</form>`;
  } else if (step === 3) {
    const done = view.prepared;
    const commands = done ? `<p class="hint">${t('settings.ext.runCommands')}</p>`
      + `<ol class="ext-commands">${done.commands.map(c => `<li><code>${e(c)}</code>`
        + `<button type="button" class="quiet" data-ext-copy="${e(c)}">${t('settings.common.copy')}</button></li>`).join('')}</ol>`
      + `<p class="hint">${t('settings.ext.createdFile')}: <code>${e(done.config)}</code>${done.written.length ? '' : t('settings.ext.notOverwritten')}</p>`
      + `${done.hint ? `<p class="warning-box" role="status">${e(done.hint)}</p>` : ''}` : '';
    panel = `<div class="stack"><p class="hint">${t('settings.ext.prepareHint')}</p>`
      + `<button type="button" class="primary" data-ext="prepare"${origins.length ? '' : ' disabled'}>${t('settings.ext.prepare')}</button>${error}${commands}</div>`;
  } else {
    const tunnel = status.cloudflared, ok = text => `<span class="badge success">${text}</span>`, no = text => `<span class="badge warning">${text}</span>`;
    const tunnelLine = !tunnel?.checked ? no(t('settings.tunnel.unknown')) : tunnel.roundtableTunnel ? ok(t('settings.tunnel.checkOn')) : no(t('settings.tunnel.checkOff'));
    panel = `<ul class="ext-check"><li>${t('settings.ext.publicAddress')} ${origins.length ? ok(t('settings.ext.addressCount', origins.length)) : no(t('settings.ext.none'))}</li>`
      + `<li>${t('settings.ext.users')} ${names.length ? ok(t('settings.ext.userCount', names.length)) : no(t('settings.ext.none'))}</li><li>${t('settings.ext.tunnel')} ${tunnelLine}</li>`
      + `<li>${t('settings.ext.title')} ${status.state === 'on' ? ok(t('settings.ext.stateOn')) : no(label)}</li></ul>`
      + `${status.state === 'on' ? `<p>${t('settings.ext.openOnPhone', origins.map(o => `<code>${e(o)}</code>`).join(' '))}</p>` : ''}`
      + `<button type="button" data-ext="recheck">${t('settings.ext.recheck')}</button>`
      + `<button type="button" class="primary" data-ext="close">${t('settings.ext.closeSetup')}</button>${error}`;
  }
  return `<div class="ext-setup">${head}${nav}${panel}</div>`;
}
