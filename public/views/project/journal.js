// 프로젝트 기록(저널) 보기.
import { $, labels } from '../../shared/format.js';
import { ui } from '../../ui.js';
import { nodeFilter } from './common.js';
import { t } from '../../i18n/index.js';

export function currentJournal() {return (ui.state.journal||[]).find(e=>e.id==='project:'+ui.selectedProject);}

export function journalText() {
  const entry=currentJournal();
  const runs=ui.state.runs.filter(r=>r.projectId===ui.selectedProject).sort((a,b)=>b.createdAt-a.createdAt);
  const run=runs.find(r=>r.id===ui.selectedRun)||runs.find(r=>!['completed','cancelled','limit_reached'].includes(r.status))||runs[0];
  const lines=[];
  if(run){
    lines.push(t('chat.journal.status', labels[run.status]||run.status),(run.title||run.goal).split('\n')[0],run.reason||'');
    lines.push(t('chat.journal.checks', run.criteria.filter(c=>c.status==='passed').length, run.criteria.length, run.iteration));
    const evidence=run.criteria.flatMap(c=>c.evidence||[]).sort((a,b)=>b.at-a.at)[0];
    if(evidence?.detail)lines.push(t('chat.journal.evidence', evidence.detail.slice(0,1000)));
    for(const [role,key] of [[t('labels.role.coordinator'),run.sessionId],[t('labels.role.worker'),run.workerId],[t('labels.role.reviewer'),run.reviewerId]]){
      const actor=ui.state.sessions.find(s=>s.id===key);
      if(actor)lines.push(t('chat.journal.actor', role, actor.name, labels[actor.state]||actor.state));
    }
    const delivery=(ui.state.deliveries||[]).filter(d=>d.runId===run.id).at(-1);
    if(delivery)lines.push(t('chat.journal.delivery', `${labels[delivery.status]||delivery.status}${delivery.reason?' · '+delivery.reason:''}`));
  }
  lines.push('',t('chat.journal.memoHead'),entry?.notes||t('chat.journal.memoEmpty'));
  return lines.join('\n');
}

export function renderJournal() {
  const visible=ui.selectedProject && ui.selectedProject!=='unassigned' && ['all','local'].includes(nodeFilter());
  $('#project-journal').hidden=!visible;
  $('#advanced-journal').hidden=!visible;
  if(!visible)return;
  const content=journalText(),box=$('#journal-current');
  if(box.value!==content)box.value=content;
  $('#journal-storage').textContent=ui.state.journalStorage?.error
    ? t('chat.journal.storageDelayed', ui.state.journalStorage.error)
    : t('chat.journal.storage', ui.state.journalStorage?.directory||t('chat.journal.inMemory'));
}

export function openJournal(entry) {
  ui.journalTarget={id:entry?.id,revision:entry?.revision,projectId:ui.selectedProject};
  $('#journal-title').value=entry?.title||t('chat.journal.memoTitle');
  $('#journal-status').value=entry?.status||'backlog';
  $('#journal-notes').value=entry?.notes||'';
  $('#journal-dialog').showModal();
}
