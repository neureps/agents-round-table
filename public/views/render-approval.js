import { esc } from '../shared/format.js';
import { t } from '../i18n/index.js';
// 승인 필요: 그 이유(마지막으로 거절된 전달)와 「상태 풀기」. 진행 중인 전달이 있거나 방해금지 중이면 풀 수 없다(서버도 다시 막는다).
export function approvalNotice(s, deliveries = [], projects = []) {
  if (s.state !== 'approval_required') return '';
  const last = deliveries.filter(d => d.sessionId === s.id && d.status === 'refused').sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0];
  const busy = deliveries.some(d => d.sessionId === s.id && ['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain'].includes(d.status));
  const quiet = projects.some(p => p.quietMode?.enabled === true && [p.roles?.leadSessionId, p.roles?.workerSessionId, p.roles?.agentSessionId, p.roles?.reviewerSessionId].includes(s.id));
  const why = last?.reason || t('decisions.approval.defaultWhy');
  return `<div class="approval-notice" role="status"><p><strong>${t('decisions.approval.title')}</strong> · ${esc(why)}</p>`
    + `<button type="button" data-clear-approval="${esc(s.id)}"${busy || quiet ? ' disabled' : ''}>${t('decisions.approval.clear')}</button>`
    + `<p class="hint">${quiet ? t('decisions.approval.quiet') : busy ? t('decisions.approval.busy') : t('decisions.approval.idleOnly')}</p></div>`;
}
