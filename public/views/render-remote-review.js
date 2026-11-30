import { esc,labels as statusLabels } from '../shared/format.js';
import { t } from '../i18n/index.js';

// This view is only for an on-demand packet, not the summary/publication cache.
// It does not abbreviate the body or evidence needed for a decision.
export function renderRemoteReview(packet,{sourceName,projectName}={}) {
  if(!packet||!Array.isArray(packet.criteria)||typeof packet.result!=='string'||!packet.result.trim())
    return `<p class="hint">${t('goals.remoteReview.unavailable')}</p>`;
  const labels={actor:t('goals.remoteReview.source.actor'),reviewer:t('goals.remoteReview.source.reviewer'),manual:t('goals.remoteReview.source.manual')};
  const criteria=packet.criteria.map(c=>`<li><strong>${esc(c.label)}</strong> · ${esc(statusLabels[c.status]||t('goals.remoteReview.needsCheck'))}`
    + (c.evidence??[]).map(e=>`<p>${esc(labels[e.source]||t('goals.remoteReview.evidence'))} · ${e.passed?t('goals.remoteReview.passed'):t('goals.remoteReview.notPassed')}`
      + `${e.source==='manual'&&e.detailIntegrity?.kind==='default'?t('goals.remoteReview.defaultText'):''}</p><pre class="prewrap">${esc(e.detail)}</pre>`).join('')
    + (!(c.evidence??[]).length?`<p class="hint">${t('goals.remoteReview.noEvidence')}</p>`:'')+'</li>').join('');
  return `<section class="card remote-result-review" data-remote-review>`
    + `<h2>${t('goals.remoteReview.title')}</h2><p>${esc(sourceName||packet.sourceNodeId?.slice(0,8))} › ${esc(projectName||packet.projectId?.slice(0,8))}</p>`
    + `<h3>${t('goals.remoteReview.goal')}</h3><p class="prewrap">${esc(packet.goal)}</p>`
    + `<h3>${t('goals.remoteReview.result')}</h3><pre class="prewrap">${esc(packet.result)}</pre>`
    + `<h3>${t('goals.remoteReview.criteria')}</h3><ul>${criteria}</ul>`
    + `<label><input type="checkbox" data-remote-reviewed> ${t('goals.remoteReview.reviewed')}</label>`
    + `<label>${t('goals.remoteReview.reason')} <textarea data-remote-detail maxlength="4000" rows="3"></textarea></label>`
    + `<div><button type="button" data-remote-action="approve" disabled>${t('goals.remoteReview.approve')}</button>`
    + `<button type="button" data-remote-action="reject" disabled>${t('goals.remoteReview.reject')}</button></div></section>`;
}
