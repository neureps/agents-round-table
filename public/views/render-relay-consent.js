import { esc } from '../shared/esc.js';
import { t, dateLocale } from '../i18n/index.js';
export function renderRelayConsent({setup=null,grants=[],error=null,loading=false}={}) {
  if(loading)return `<section class="card"><h2>${t('decisions.consent.heading')}</h2><p>${t('decisions.consent.loading')}</p></section>`;
  const rows=grants.filter(g=>!g.revokedAt&&g.expiresAt>Date.now()).map(g=>
    `<li>${t('decisions.consent.row', esc(g.hubNodeId.slice(0,8)), esc(new Date(g.expiresAt).toLocaleString(dateLocale())))} `
      + `<button type="button" data-relay-connect="${esc(g.id)}">${t('decisions.consent.connect')}</button> `
      + `<button type="button" data-relay-revoke="${esc(g.id)}">${t('decisions.consent.revoke')}</button></li>`).join('');
  const form=setup?`<p>${t('decisions.consent.target')} <strong>${esc(setup.hubName)}</strong> (${esc(setup.hubNodeId.slice(0,8))})</p>`
    + `<form id="relay-consent-form"><p>${t('decisions.consent.explain')}</p>`
    + `<label><input type="checkbox" name="review" required> ${t('decisions.consent.share')}</label>`
    + `<label><input type="checkbox" name="confirm" required> ${t('decisions.consent.answer')}</label>`
    + `<label>${t('decisions.consent.duration')} <select name="duration"><option value="86400000">${t('decisions.consent.day')}</option><option value="604800000">${t('decisions.consent.week')}</option></select></label>`
    + `<label><input type="checkbox" disabled> ${t('decisions.consent.public')}</label>`
    + `<p class="hint">${t('decisions.consent.limit')}</p>`
    + `<button type="submit">${t('decisions.consent.submit')}</button></form>`
    : `<p class="hint">${esc(error||t('decisions.consent.notReady'))}</p>`;
  const ended=grants.some(g=>g.revokedAt||g.expiresAt<=Date.now());
  return `<section class="card"><h2>${t('decisions.consent.heading')}</h2>${rows?`<ul>${rows}</ul>`:''}${form}`
    + (ended?`<p class="hint">${t('decisions.consent.ended')}</p>`:'')
    + `<p class="hint">${t('decisions.consent.scope')}</p></section>`;
}
