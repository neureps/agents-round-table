// 새 버전 확인·서버 로그 보기 카드(WO-8b)를 그리는 순수 함수. DOM·네트워크 없음. 읽기만 한다: 당기기·재시작 버튼은 없다.
import { escapeHtml } from './render-timetable.js';
import { t } from '../i18n/index.js';
const e = escapeHtml;

const when = value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}` : '';
};

// 배포 태그 release(두 리뷰를 통과한 커밋)와 운영 커밋을 한 줄로: 같으면 최신, 다르면 업데이트 가능과 복사용 명령.
function releaseLine(update) {
  const release = update?.release;
  if (!release || update.state === 'unknown') return '';
  if (release.state === 'none') return `<p class="hint">${t('settings.mt.noTag')}</p>`;
  if (release.state === 'unknown') return `<p class="hint">${t('settings.mt.tagUnknown')}</p>`;
  const line = `<p>release: <code>${e(release.short)}</code> · ${t('settings.mt.running')}: <code>${e(update.current)}</code> → `;
  if (release.state === 'current') return `${line}<span class="badge success">${t('settings.mt.latestBadge')}</span></p>`;
  return `${line}<span class="badge warning">${t('settings.mt.available')}</span></p><ul class="ext-commands"><li><code>${e(release.command)}</code>`
    + `<button type="button" class="quiet" data-mt-copy="${e(release.command)}">${t('settings.common.copy')}</button></li></ul>`;
}

function updateBlock(update, busy) {
  const button = `<button type="button" data-mt="check"${busy === 'check' ? ' disabled' : ''}>${busy === 'check' ? t('settings.mt.checking') : t('settings.mt.check')}</button>`;
  let body = `<p class="hint">${t('settings.mt.compareOnly')}</p>`;
  if (update) {
    const at = update.checkedAt ? ` <span class="hint">(${t('settings.mt.checkedAt', e(when(update.checkedAt)))})</span>` : '';
    if (update.state === 'current') body = `<p><span class="badge success">${t('settings.mt.latestBadge')}</span> ${t('settings.mt.currentVersion')} <code>${e(update.current)}</code>${at}</p>`;
    else if (update.state === 'ahead') body = `<p><span class="badge">${t('settings.mt.aheadBadge')}</span> ${t('settings.mt.ahead', e(update.current))}${at}</p>`;
    else if (update.state === 'behind') {
      const count = Number.isInteger(update.behind) ? t('settings.mt.behind', update.behind) : t('settings.mt.newCommits');
      body = `<p><span class="badge warning">${t('settings.mt.newVersion')}</span> ${count}. ${t('settings.mt.now')} <code>${e(update.current)}</code>${at}</p>`
        + `<p>${t('settings.mt.latestBadge2')}: <code>${e(update.latest)}</code></p>`
        + `<p class="hint">${t('settings.mt.reviewFirst')}</p>`
        + `<p class="hint">${t('settings.mt.macOnly')}</p>`
        + `<p class="hint">${t('settings.mt.manual')}</p>`
        + `<ul class="ext-commands"><li><code>${e(update.command)}</code>`
        + `<button type="button" class="quiet" data-mt-copy="${e(update.command)}">${t('settings.common.copy')}</button></li></ul>`;
    } else body = `<p><span class="badge danger">${t('settings.mt.checkFailed')}</span> ${e(update.reason || '')}${at}</p>`;
  }
  return `<div class="mt-block"><h3>${t('settings.mt.newVersion')}</h3>${body}${releaseLine(update)}<div class="ext-actions">${button}</div></div>`;
}

function logBlock(logs, busy) {
  const button = `<button type="button" data-mt="logs"${busy === 'logs' ? ' disabled' : ''}>${logs ? t('settings.mt.reread') : t('settings.mt.viewLogs')}</button>`
    + (logs ? `<button type="button" class="quiet" data-mt="close-logs">${t('settings.common.close')}</button>` : '');
  let body = `<p class="hint">${t('settings.mt.logsIntro')}</p>`;
  if (logs) {
    if (!logs.exists) body = `<p class="warning-box">${e(logs.hint || t('settings.mt.noLogFile'))}</p>`;
    else if (!logs.lines.length) body = `<p class="hint">${t('settings.mt.logEmpty')}</p>`;
    else {
      body = `<p class="hint">${t('settings.mt.logLines', logs.lines.length, logs.truncated)}</p>`
        + `<pre class="mt-log" tabindex="0" aria-label="${t('settings.mt.serverLog')}">${logs.lines.map(e).join('\n')}</pre>`;
    }
  }
  return `<div class="mt-block"><h3>${t('settings.mt.serverLog')}</h3>${body}<div class="ext-actions">${button}</div></div>`;
}

// state: { update, logs, busy, error }
export function renderMaintenance({ update = null, logs = null, busy = null, error = '' } = {}) {
  return `<div class="mt-card">${updateBlock(update, busy)}${logBlock(logs, busy)}`
    + `<p data-mt-error class="warning-box" role="alert"${error ? '' : ' hidden'}>${e(error)}</p></div>`;
}
