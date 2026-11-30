// 로그인 폼과 설정 화면의 "외부 접속" 카드를 그리는 순수 함수. 비밀번호·해시·자격 파일 내용은 입력으로도 출력으로도 다루지 않는다.
import { escapeHtml, localStamp } from './render-timetable.js';
import { renderExternalSetup } from './render-external.js';
import { t } from '../i18n/index.js';
const e = escapeHtml;

// 인증 전 화면. 로그인이 꺼져 있을 때는 이유를 알려 주지 않고 일반 안내만 보인다(이유는 로그인한 뒤 설정 화면에서 본다).
export function renderLoginForm({ enabled, publicHost = false, access = false }) {
  if (access) {      // Cloudflare Access가 켜져 있으면 비밀번호 입력 대신 Access로 자동 로그인한다
    return `<p id="access-status" class="hint" role="status">${t('settings.login.accessBusy')}</p>`
      + `<p id="login-error" class="warning-box" role="alert" hidden></p><button id="access-retry" class="primary" type="button" hidden>${t('settings.common.retry')}</button>`;
  }
  if (!enabled) return `<p class="hint">${publicHost ? t('settings.login.publicOff') : t('settings.login.localOff')}</p>`;
  return `<form id="login-form" class="stack" autocomplete="on">`
    + `<label>${t('settings.login.username')}<input id="login-username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="100"></label>`
    + `<label>${t('settings.login.password')}<input id="login-password" name="password" type="password" autocomplete="current-password" required maxlength="200"></label>`
    + `<p id="login-error" class="warning-box" role="alert" hidden></p><button class="primary" type="submit">${t('settings.login.submit')}</button></form>`;
}

const outcome = ok => (ok === true ? t('settings.login.succeeded') : t('settings.login.attemptFailed'));
export function renderExternal(status, { local = false, view = null } = {}) {
  if (!status) return '';
  const setup = local && view ? renderExternalSetup(status, view, { viaAccess: status.access?.state === 'ready' }) : '';      // 이 기기 앞에서만 설정을 바꾼다(WO-6b)
  if (!status.enabled) {
    if (setup) return setup;
    return `<p><span class="badge">${t('settings.ext.stateOff')}</span> ${t('settings.ext.unused')}</p>`
      + `<p class="hint">`
      + `${
        status.configError ? t('settings.ext.configProblem', e(status.configError)) : t('settings.ext.howToEnable')
      }`
      + `</p>`;
  }
  const login = status.login || {}, locks = status.locks || { ips: 0, users: 0 }, tunnel = status.cloudflared;
  const loginLine = login.ready ? `<span class="badge success">${t('settings.login.ready')}</span> ${t('settings.login.users', login.users, login.hashed)}`
    + `${login.convertedNow ? t('settings.login.converted', login.convertedNow) : ''}`
    : `<span class="badge danger">${t('settings.login.off')}</span> ${e(login.reason || t('settings.login.noFile'))}${login.plaintextRemains ? ` <b>${t('settings.login.plaintext')}</b>` : ''}`;
  const lockLine = locks.ips || locks.users ? `<span class="badge warning">${t('settings.lock.badge')}</span> ${t('settings.lock.counts', locks.ips, locks.users)}` : t('settings.lock.none');
  const tunnelLine = !tunnel
    ? t('settings.tunnel.skipped')
    : !tunnel.checked
    ? t('settings.tunnel.unknown')
    : tunnel.roundtableTunnel
    ? `<span class="badge success">${t('settings.tunnel.roundtableOn')}</span>`
    : `<span class="badge warning">${t('settings.tunnel.roundtableOff')}</span>`;
  const recent = (
    status.recent || []
  ).slice(0, 8).map(x => `<li>${e(localStamp(x.at))} · ${e(x.ip)} · ${x.public ? t('settings.login.external') : t('settings.login.local')} · ${x.reason === 'locked' ? t('settings.login.lockedOut') : outcome(x.ok)}</li>`).join('');
  // Cloudflare Access가 켜져 있으면 공개 주소는 Access(Google 로그인)로만 들어온다. 비밀번호 로그인 정보는 Access를 끌 때를 위해 접어 둔다.
  const viaAccess = status.access?.state === 'ready';
  const accessNote = viaAccess ? `<p class="hint access-note" role="status">${t('settings.login.viaAccess')}</p>` : '';
  const fileRow = local && status.loginFile ? `<dt>${t('settings.login.file')}</dt><dd><code>${e(status.loginFile)}</code></dd>` : '';
  const passwordRows = `<dt>${t('settings.login.submit2')}</dt><dd>${loginLine}</dd>${fileRow}<dt>${t('settings.lock.title')}</dt>`
    + `<dd>${lockLine}${local && (locks.ips || locks.users) ? ` <button data-external-action="unlock">${t('settings.lock.release')}</button>` : ''}</dd>`;
  const recentBlock = recent ? `<h3>${t('settings.login.recent')}</h3><ul class="recent-requests">${recent}</ul>` : `<p class="hint">${t('settings.login.noRecent')}</p>`;
  const origin = `<dt>${t('settings.ext.publicAddress')}</dt><dd><code>${e(status.publicOrigin)}</code> · ${t('settings.ext.sessionDays', e(status.sessionDays))}</dd>`;
  const tunnelRow = `<dt>cloudflared</dt><dd>${tunnelLine}</dd>`;
  const localHint = local ? '' : `<p class="hint">${t('settings.ext.localOnly')}</p>`;
  const details = viaAccess
    ? `${setup ? '' : accessNote}<dl class="join-facts">${origin}${tunnelRow}</dl><details class="advanced-fold" data-adv="external-password">`
      + `<summary>${t('settings.login.advanced')}</summary><dl class="join-facts">${passwordRows}</dl>${recentBlock}</details>${localHint}`
    : `<dl class="join-facts">${origin}${passwordRows}${tunnelRow}</dl>${recentBlock}${localHint}`;
  if (!setup) return details;
  // 켜진 상태에서는 요약만 앞에 두고 자세한 진단은 접는다. 경고는 접힘 밖에도 한 줄씩 남긴다.
  const warn = [];
  if (tunnel?.checked && !tunnel.roundtableTunnel) warn.push(t('settings.warn.tunnel'));
  if (!login.ready && !viaAccess) warn.push(t('settings.warn.login', login.reason || t('settings.warn.addUser')));
  if ((locks.ips || locks.users) && !viaAccess) warn.push(t('settings.warn.locked', locks.ips, locks.users));
  const lines = view.open ? '' : warn.map(text => `<p class="warning-box" role="status">${e(text)}</p>`).join('');
  return `${accessNote}${setup}${lines}<details class="advanced-fold ext-detail" data-adv="external-detail"${view.detail ? ' open' : ''}>`
    + `<summary>${t('settings.ext.details')}</summary>${details}</details>`;
}
