// Remote setup is guidance; observed readiness stays in the device/GPU views.
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
export function renderPreparation(project) {
  const spec = project?.intake?.spec || {}, text = Object.values(spec).join('\n');
  if (!/ssh|ubuntu|GPU|원격|\bremote\b/i.test(text)) return '';
  const pair = project.roles?.preset === 'pair';
  const restricted = /(?:GPU|실험|experiments?)[^\n.]{0,30}(?:금지|보류|forbidden|not allowed|on hold)|(?:금지|보류|do not|don't|no)[^\n.]{0,20}(?:GPU|실험|experiments?)/i.test(spec.constraints || '');
  return '<section class="card remote-preparation"><details class="advanced-fold" data-adv="project-remote">'
    + `<summary>${t('chat.prep.title')}</summary>`
    + `<p>${pair ? t('chat.prep.pair') : t('chat.prep.single')}</p>`
    + `<p class="prewrap">${t('chat.prep.environment', esc(spec.hardware || t('chat.prep.noHardware')))}</p>`
    + `<p class="hint">${t('chat.prep.notChecked')}</p>`
    + (restricted ? `<p class="warning-box">${t('chat.prep.restricted')}</p>` : '')
    + `<ol><li><button type="button" data-preparation-access>${t('chat.prep.access')}</button> — ${t('chat.prep.accessNote')}</li>`
    + `<li><button type="button" data-view="devices">${t('chat.prep.devices')}</button> — ${t('chat.prep.devicesNote')}</li>`
    + `<li><button type="button" data-view="timetable">${t('chat.prep.timetable')}</button> — ${t('chat.prep.timetableNote')}</li></ol>`
    + `<p class="hint">${t('chat.prep.bookingNote')}</p>`
    + `<button type="button" class="quiet" data-open-intake="${esc(project.id)}">${t('chat.prep.details')}</button></details></section>`;
}
