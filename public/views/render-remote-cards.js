import { remoteSessionBoxes, renderRemoteSessionBoxes } from './render-project.js';
import { badge, esc, labels, sources, time } from '../shared/format.js';
import { t, dateLocale } from '../i18n/index.js';

export function remoteCards(peer){
  return (
    peer.snapshot?.projects||[]
  )
    .flatMap(project=>project.runs.length?project.runs.map(r=>{
      const passed=r.criteria.filter(c=>c.status==='passed').length;
      const boxes=renderRemoteSessionBoxes(remoteSessionBoxes(peer,{...project,runs:[r]},labels));
      return `<details class="card remote-card" data-remote-peer="${esc(peer.id)}" data-remote-project="${esc(project.id)}"><summary>`
        + `<span class="pill">${esc(peer.name)} · ${t('goals.remoteCard.readOnly')}</span> ${esc(r.goal)} ${badge(r.status)}</summary>`
        + `${boxes?`<div class="session-boxes" role="list" aria-label="${t('goals.remoteCard.boxes')}">${boxes}</div>`:''}`
        + `<p>${project.paused?`<span class="badge warning">${t('goals.remoteCard.paused')}</span> `:''}${esc(project.name)} · `
        + `${t('goals.remoteCard.progress', passed, r.criteria.length, String(r.iteration), String(r.maxIterations))}</p><p>${esc(r.reason)}</p>`
        + `<p class="hint">${peer.lastError||peer.stale?t('goals.remoteCard.stale'):t('goals.remoteCard.connected')} · `
        + `${t('goals.remoteCard.received', peer.receivedAt?new Date(peer.receivedAt).toLocaleString(dateLocale()):t('goals.remoteCard.never'))}</p>`
        + `<p class="hint">${t('goals.remoteCard.ids', esc(peer.id.slice(0,8)), esc(r.id.slice(0,8)), r.version)}</p><table class="criteria-table"><thead><tr><th>${t('goals.remoteCard.column.criterion')}</th>`
        + `<th>${t('goals.remoteCard.column.verdict')}</th><th>${t('goals.remoteCard.column.meta')}</th></tr></thead>`
        + `<tbody>`
        + `${
          r.criteria.map(c=>`<tr><td>${esc(c.label)}</td><td>${badge(c.status)}</td>`
            + `<td>`
            + `${
              c.evidence?`${esc(sources[c.evidence.source]||c.evidence.source)} · ${time(c.evidence.at)} · v${c.evidence.version}`
                + `${c.evidence.hash?`<div class="evidence-detail">SHA256 ${esc(c.evidence.hash)}</div>`:''}`:t('goals.remoteCard.unchecked')
            }`
            + `</td></tr>`).join('')
        }`
        + `</tbody></table></details>`;
    }):[`<section class="card remote-card" data-remote-peer="${esc(peer.id)}" data-remote-project="${esc(project.id)}"><h2>${esc(project.name)}</h2><p>${esc(peer.name)} · ${t('goals.remoteCard.noGoals')}</p>`
      + `<p class="hint">${peer.lastError||peer.stale?t('goals.remoteCard.stale'):t('goals.remoteCard.asOf')} · `
      + `${t('goals.remoteCard.received', peer.receivedAt?new Date(peer.receivedAt).toLocaleString(dateLocale()):t('goals.remoteCard.never'))}</p>`
      + `<p class="hint">${t('goals.remoteCard.projectIds', esc(peer.id.slice(0,8)), esc(project.id.slice(0,8)))}</p></section>`]).join('');
}
