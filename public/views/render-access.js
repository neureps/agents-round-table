// Cloudflare Access 설정 카드(WO-9c)를 그리는 순수 함수. DOM·네트워크 없음. AUD 값은 입력으로만 받고 출력으로는 다루지 않는다.
import { escapeHtml } from './render-timetable.js';
import { t } from '../i18n/index.js';
const e = escapeHtml;

// 상태별 배지 색. 이름과 설명은 그릴 때 만든다(설정 오류의 설명은 서버가 보낸 이유).
const STATE = { absent: '', off: 'warning', ready: 'success', error: 'danger' };
const when = value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}` : '';
};
const DENIAL = { exp: 'exp', nbf: 'nbf', iat: 'iat', aud: 'aud', iss: 'iss', signature: 'signature', alg: 'alg',
  kid: 'kid', email: 'email', format: 'format', jwks: 'jwks', 'jwks-stale': 'jwks.stale', off: 'off' };

// access: 서버의 status.access(로컬). view: { confirmOn, busy, check, error }
export function renderAccess(access, view = {}) {
  if (!access) return '';
  const kind = Object.hasOwn(STATE, access.state) ? access.state : 'absent';
  const head = `<p><span class="badge ${STATE[kind]}">${t(`quiet.access.state.${kind}`)}</span> ${e(access.state === 'error' ? (access.reason || '') : t(`quiet.access.note.${kind}`))}</p>`;
  const emails = access.emails || [];
  const list = emails.length
    ? `<ul class="ext-users">${emails.map(email => `<li><span>${e(email)}</span>`
      + `<button type="button" class="quiet" data-ac="remove-email" data-email="${e(email)}"`
      + `${emails.length < 2 ? ' disabled' : ''}>${t('quiet.remove')}</button></li>`).join('')}</ul>`
    : `<p class="hint">${t('quiet.access.noEmail')}</p>`;
  const jwks = access.jwks
    ? `<dt>${t('quiet.access.keyList')}</dt><dd>${access.jwks.ok
      ? `<span class="badge success">${t('quiet.access.fetched')}</span> ${t('quiet.access.keys', e(access.jwks.keys))}${access.jwks.cachedAt ? ` · ${e(when(access.jwks.cachedAt))}` : ''}`
      : `<span class="badge warning">${t('quiet.access.notFetched')}</span> ${e(access.jwks.error || t('quiet.access.notTried'))}`}</dd>`
    : '';
  const check = view.check ? `<p class="${view.check.ok ? 'hint' : 'warning-box'}" role="status">${view.check.ok ? t('quiet.access.checkOk', e(view.check.keys))
    : t('quiet.access.checkFailed', e(view.check.error || ''))}</p>` : '';
  const denials = Object.entries(access.denials || {}).filter(([, count]) => count > 0)
    .map(([reason, count]) => `${e(Object.hasOwn(DENIAL, reason) ? t(`quiet.access.denial.${DENIAL[reason]}`) : reason)} ${e(count)}`).join(' · ');
  const facts = `<dl class="join-facts"><dt>${t('quiet.access.team')}</dt><dd>${access.teamDomain ? `<code>${e(access.teamDomain)}</code>` : t('quiet.access.missing')}</dd>`
    + `<dt>${t('quiet.access.audTag')}</dt><dd>${access.audSet ? t('quiet.access.audSaved') : t('quiet.access.missing')}</dd>`
    + `<dt>${t('quiet.access.session')}</dt><dd>${access.sessionSeconds ? t('quiet.access.days', e(Math.round(access.sessionSeconds / 86400 * 10) / 10)) : '—'}</dd>${jwks}`
    + `${denials ? `<dt>${t('quiet.access.denials')}</dt><dd>${denials}</dd>` : ''}</dl>`;
  const days = access.sessionSeconds ? Math.round(access.sessionSeconds / 86400 * 10) / 10 : 30;
  const form = `<form data-ac-form="save" class="stack">`
    + `<label>${t('quiet.access.team')}<input data-ac-team type="text" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="100" `
    + `placeholder="${t('quiet.access.teamExample')}" value="${e(access.teamDomain || '')}"></label>`
    + `<label>${t('quiet.access.appAud')}<input data-ac-aud type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="140" `
    + `placeholder="${access.audSet ? t('quiet.access.audChange') : t('quiet.access.audNew')}"></label>`
    + `<label>${t('quiet.access.addEmail')}<input data-ac-email type="email" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="140" `
    + `placeholder="name@example.com"></label>`
    + `<label>${t('quiet.access.sessionDays')}<input data-ac-days type="number" min="1" max="30" step="1" inputmode="numeric" `
    + `value="${e(Math.min(30, Math.max(1, Math.round(days))))}"></label>`
    + `<p data-ac-error class="warning-box" role="alert"${view.error ? '' : ' hidden'}>${e(view.error || '')}</p>`
    + `<button type="submit" class="primary"${view.busy ? ' disabled' : ''}>${t('quiet.access.save')}</button></form>`;
  const configured = access.state === 'off' || access.state === 'ready';
  const switchOn = access.state === 'ready'
    ? `<button type="button" data-ac="turn-off">${t('quiet.turnOff')}</button>`
    : configured
    ? (view.confirmOn
      ? `<p class="warning-box" role="status">${t('quiet.access.confirmOn')}</p>`
        + `<button type="button" class="primary" data-ac="turn-on-yes"${view.busy ? ' disabled' : ''}>${t('quiet.access.confirmYes')}</button> `
        + `<button type="button" class="quiet" data-ac="turn-on-no">${t('quiet.access.cancel')}</button>`
      : `<button type="button" data-ac="turn-on">${t('quiet.turnOn')}</button>`)
    : '';
  const checkButton = configured ? `<button type="button" data-ac="check"${view.busy ? ' disabled' : ''}>${t('quiet.access.check')}</button>` : '';
  const actions = `<div class="ext-actions">${checkButton}${switchOn}</div>`;
  return `<div class="ac-card">${head}${facts}${check}<h3>${t('quiet.access.emails')}</h3>${list}${actions}${form}`
    + `<p class="hint">${t('quiet.access.footer')}</p></div>`;
}
