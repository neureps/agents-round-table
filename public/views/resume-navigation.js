// The status action only navigates; the existing resume control remains the sole submit path.
import { t } from '../i18n/index.js';
export async function openResumeScreen(target,{ui,refresh,view,status,document,toast,scrollBy}) {
  const matches=()=>ui.currentView==='goals' && !ui.remoteOnly && ui.selectedProject===target.projectId
    && (!ui.selectedRun || ui.selectedRun===target.runId);
  try {await refresh();} catch {toast(t('chat.resume.refreshFailed'),true);return;}
  const next=status()?.resume;
  if(!matches() || !next || next.runId!==target.runId || next.projectId!==target.projectId || String(next.version)!==target.version) {
    toast(t('chat.resume.changed'),true);return;
  }
  ui.selectedRun=target.runId;
  view('goals');
  const run=(ui.state?.runs || []).find(r=>r.id===target.runId && r.projectId===target.projectId);
  const control=document.querySelector('#run-detail [data-run-action="resume"]');
  if(!run || run.status!=='paused' || String(run.version)!==target.version || ui.currentView!=='goals' || ui.selectedProject!==target.projectId || ui.selectedRun!==target.runId
    || !control || control.disabled || !control.getClientRects().length) {
    toast(t('chat.resume.unavailable', run?.reason || t('chat.resume.check')),true);return;
  }
  control.scrollIntoView({block:'start'});
  const bottom=document.querySelector('#lifecycle-notice')?.getBoundingClientRect().bottom || 0;
  const delta=control.getBoundingClientRect().top-bottom-12;
  if(delta<0)scrollBy(0,delta);
  control.focus({preventScroll:true});
}
