import { esc, sameNative, time } from '../shared/format.js';
import { t } from '../i18n/index.js';

export function decisionText(r, { notificationPermission = 'default' } = {}) {
  const d=r.decisionNotice;
  if(!d)return `<p>${t('decisions.context.review')}</p>`;
  return `<h3>${esc(d.summary)}</h3><p>${esc(d.reason)}</p>`
    + `<p class="hint">${d.userNotification?.status==='requested'?t('decisions.context.asked'):t('decisions.context.notAsked')} `
    + `${notificationPermission==='granted'?t('decisions.context.notifyOn'):t('decisions.context.notifyOff')}</p>`
    + `${d.status==='pending'?`<p>${t('decisions.context.preparing')}</p>`:''}`
    + `${d.options?.length?`<ul>${d.options.map(o=>`<li><strong>${esc(o.label)}</strong> — ${esc(o.impact)}</li>`).join('')}</ul>`:''}`
    + `${d.recommendation?`<p><strong>${t('decisions.card.recommendation')}:</strong> ${esc(d.recommendation)}</p>`:''}${d.nextAction?`<p><strong>${t('decisions.card.nextAction')}:</strong> ${esc(d.nextAction)}</p>`:''}`;
}
export function reservationTable(rows, { sessions = [], runs = [], resources = [], now = Date.now() } = {}){
  const names=Object.fromEntries(['queued','reserved','running','uncertain','completed','failed','cancelled'].map(id=>[id,t(`decisions.context.booking.${id}`)]));
  return rows.length
    ?`<div class="table-scroll"><table class="criteria-table"><thead><tr><th>${t('decisions.context.head.owner')}</th><th>${t('decisions.context.head.hardware')}</th><th>${t('decisions.context.head.time')}</th><th>${t('decisions.context.head.status')}</th></tr></thead>`
      + `<tbody>`
      + `${
        rows.map(r=>{
          const s=sessions.find(s=>sameNative(s.nativeId,r.sessionId));
          const task=runs.find(t=>t.id===r.taskId);
          const resource=resources.find(x=>x.id===r.resourceId);
          return `<tr><td>${esc(s?.name||r.sessionId)}<span class="source">${esc(task?.goal||r.taskId)}</span><span class="source">${esc(r.purpose)}</span>`
            + `</td><td>${esc(resource?.name||r.resourceId)}</td><td>${time(r.startedAt||r.startAt)}<span class="source">${t('decisions.context.expected', time(r.estimatedEndAt))}</span>`
            + `</td>`
            + `<td>${esc(names[r.status]||r.status)}${r.status==='running'&&r.estimatedEndAt<now?`<span class="source">${t('decisions.context.overtime')}</span>`:''}`
            + `${r.evidence?`<details><summary>${t('decisions.context.checkRecord')}</summary><p>${esc(r.evidence)}</p></details>`:''}</td></tr>`;
        }).join('')
      }`
      + `</tbody></table></div>`
    :`<p class="hint">${t('decisions.context.noBookings')}</p>`;
}
