import { esc } from '../shared/esc.js';
import { t, dateLocale } from '../i18n/index.js';
export function renderRelayDecisions(projects=[],node='all') {
  return projects.filter(p=>node!=='local'&&(node==='all'||node===p.sourceNodeId)).map(p=>{
    const items=(p.items||[]).map(item=>`<li>${esc(item.summary)}${item.response==='review'
      ?` <button type="button" data-relay-review="${esc(item.id)}" data-relay-source="${esc(p.sourceNodeId)}" data-relay-project="${esc(p.projectId)}"`
        + ` data-relay-grant="${esc(p.grantId)}" data-relay-revision="${esc(p.grantRevision)}"${p.offline||p.stale?' disabled':''}>${t('decisions.relay.view')}</button>`:''}</li>`).join('');
    const labels=Object.fromEntries(['queued','claimed','applied','rejected','invalidated','uncertain'].map(id=>[id,t(`decisions.relay.status.${id}`)]));
    const receipts=(p.receipts||[]).map(r=>`<li>${esc(labels[r.status]||t('decisions.relay.unknown'))}</li>`).join('');
    if(!items&&!receipts)return '';
    return `<section class="card confirmation-notice"><strong>${t('decisions.relay.heading', esc(p.sourceName))}</strong>`
      + `<p class="hint">${esc(p.projectName||t('decisions.relay.project'))} · ${p.offline?t('decisions.relay.offline'):''}${t('decisions.relay.seen', esc(new Date(p.receivedAt).toLocaleString(dateLocale())))}`
      + `${p.stale?t('decisions.relay.stale'):''}${p.completeness==='partial'?t('decisions.relay.partial'):''}</p><ul>${items}${receipts}</ul></section>`;
  }).join('');
}
