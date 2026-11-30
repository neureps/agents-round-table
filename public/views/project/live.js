// 프로젝트 대화 창과 현황 카드, 추가 카드.
import { displaySessions } from '../render-agent-list.js';
import { refreshMemory } from '../memory.js';
import { $, labels } from '../../shared/format.js';
import { api, toast } from '../../shared/api.js';
import { refresh } from '../../lib/bus.js';
import { mergeActivity, renderLiveCard, sinceOf } from '../render-activity.js';
import { handoffTemplate, checkpointRows, pauseBanner, pauseMemoText, projectPauseSummary, renderCheckpoint, renderResumeResults, currentResumeResults } from '../render-project.js';
import { ui } from '../../ui.js';
import { refreshRoles } from '../roles.js';
import { refreshGrants } from '../grants.js';
import { refreshRelayConsent } from '../relay-consent.js';
import { planFilesSaved, planCandidateSaved } from '../decision-card.js';
import { refreshDelete } from '../project-delete.js';
import { refreshTitle } from '../project-title.js';
import { nodeFilter } from './common.js';
import { currentJournal, openJournal } from './journal.js';
import { paint } from '../../lib/region.js';
import { t } from '../../i18n/index.js';

// 프로젝트 화면의 현황 카드: 최근 활동은 서버에서 10초마다 읽는다(상태를 읽을 때 같이).
export function renderLive(current){
  const el=$('#live-card');
  if(!el)return;
  const real=current&&ui.selectedProject&&ui.selectedProject!=='unassigned'&&ui.state;
  const html=real?renderLiveCard(current,{runs:ui.state.runs,sessions:displaySessions(ui.state),deliveries:ui.state.deliveries||[],
    items:ui.live?.projectId===current.id?ui.live.items:[]}):'';
  paint(el,html);
}

export async function loadProjectLive(){
  const id=ui.selectedProject;
  if(!id||id==='unassigned'||ui.currentView!=='goals'||!ui.state||document.hidden)return;      // 숨은 탭은 읽지 않는다
  try{
    const kept=ui.live?.projectId===id?ui.live.items:[],since=sinceOf(kept);
    const done=await api(`/projects/${encodeURIComponent(id)}/activity?summary=1${since?`&since=${since}`:''}`);
    ui.live={projectId:id,items:mergeActivity(kept,done.items,5)};
  }catch{
    return;
  }
  renderLive((ui.state.projects||[]).find(p=>p.id===id));
}

export function renderProjectExtras() {
  refreshRoles();      // 역할 바꾸기 버튼과 진행 패널
  refreshGrants();      // 허용된 접근 카드
  refreshDelete();      // 중지·프로젝트 지우기 버튼
  refreshTitle();      // 제목 고치기
  const local=Boolean(ui.selectedProject)&&ui.selectedProject!=='unassigned'&&(nodeFilter()==='all'||nodeFilter()==='local');
  refreshRelayConsent(local?ui.selectedProject:null);
  refreshMemory(local?ui.selectedProject:null);
  $('#open-activity').hidden=!(ui.selectedProject&&ui.selectedProject!=='unassigned');      // 활동 페이지로 가는 버튼
  const boxesEl=$('#session-boxes');      // 프로젝트 상단의 평평한 세션 칩 줄은 없앴다: 에이전트는 목표 상자 안의 칩과 「대기 중 에이전트」 접힘에 보인다
  boxesEl.innerHTML='';
  boxesEl.hidden=true;
  const summary=local?projectPauseSummary(ui.state,ui.selectedProject):null, panel=$('#project-pause');
  $('#pause-project').hidden=!summary?.canPause;
  const resume=$('#resume-project');
  resume.hidden=!summary?.targets&&!summary?.held;
  resume.disabled=Boolean(summary?.resumeWaits);
  resume.textContent=summary?.resumeWaits?t('chat.pause.resumeLater'):t('chat.pause.resume');
  const rows=summary?.targets
    ?checkpointRows(ui.state,ui.selectedProject,labels)
    :[], results=ui.lastProjectResumeFor===ui.selectedProject
    ?renderResumeResults(currentResumeResults(ui.lastProjectResume,ui.state.runs||[]))
    :'';
  const body=summary?.targets?`<p>${pauseBanner(summary)}</p>${renderCheckpoint(rows)}`:summary?.held?`<p>${pauseBanner(summary)}</p>`:'';
  panel.innerHTML=body+results;
  panel.hidden=!panel.innerHTML;
  // Once the pause is confirmed, open the handoff memo with where each agent stopped (same flow as a goal pause/stop).
  if(ui.pendingPauseMemo===ui.selectedProject&&summary?.targets&&!summary.pausing){
    ui.pendingPauseMemo=null;
    if(!$('#journal-dialog').open){
      const entry=currentJournal(),head=pauseMemoText(ui.state,ui.selectedProject,labels);
      openJournal(entry);
      $('#journal-notes').value=entry?.notes?`${head}\n\n${entry.notes}`:`${head}\n\n${handoffTemplate()}`;
      toast(t('chat.pause.paused'));
    }
  }
}

document.addEventListener('click', event => {
  if (!event.target.closest('[data-preparation-access]')) return;
  const card = document.getElementById('access-card');
  for (let el = card; el; el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true;
  const fold = card?.querySelector('details');
  if (fold) fold.open = true;
  card?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
document.addEventListener('click',async event=>{
  const button=event.target.closest('[data-restore-handoff]');if(!button) return;
  button.disabled=true;
  try {await api(`/projects/${encodeURIComponent(button.dataset.projectId)}/handoff/regenerate`,{runId:button.dataset.restoreHandoff});
    toast(t('chat.handoff.restored'));await refresh();}
  catch(error) {toast(error.message,true);} finally {button.disabled=false;}
});
document.addEventListener('click',async event=>{
  const button=event.target.closest('[data-review-handoff]');if(!button)return;
  button.disabled=true;
  try {
    const project=encodeURIComponent(button.dataset.projectId),run=button.dataset.reviewHandoff;
    const source=await api(`/projects/${project}/handoff/source/${encodeURIComponent(run)}`);
    const dialog=document.createElement('dialog'),heading=document.createElement('h2'),notice=document.createElement('p'),pre=document.createElement('pre');
    dialog.className='handoff-review-dialog';
    const textarea=document.createElement('textarea'),save=document.createElement('button'),close=document.createElement('button');
    heading.textContent=t('chat.handoff.reviewTitle');notice.textContent=t('chat.handoff.reviewNotice');
    pre.textContent=JSON.stringify(source,null,2);textarea.placeholder=t('chat.handoff.summaryPlaceholder');textarea.rows=10;save.textContent=t('chat.handoff.saveSummary');close.textContent=t('chat.handoff.close');
    dialog.append(heading,notice,pre,textarea,save,close);document.body.append(dialog);close.onclick=()=>dialog.close();
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    save.onclick=async()=>{save.disabled=true;try{await api(`/projects/${project}/handoff/summary`,{runId:run,sourceBasisDigest:source.sourceBasisDigest,
      expectedSummaryRevision:source.summaryRevision,expectedSummaryHash:source.summaryHash,summary:textarea.value});
      toast(t('chat.handoff.saved'));dialog.close();await refresh();}catch(error){toast(error.message,true);}finally{save.disabled=false;}};
    dialog.showModal();
  } catch(error){toast(error.message,true);} finally{button.disabled=false;}
});
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-save-plan-files]');
  if (!button) return;
  const card = button.closest('[data-plan-digest]'), index = button.dataset.savePlanFiles;
  const field = card?.querySelector(`[data-plan-files="${index}"]`);
  if (!field) return;
  button.disabled = true;
  try {
    const saved = await api(`/projects/${encodeURIComponent(button.dataset.planProject)}/intake/plan-files/${encodeURIComponent(index)}`,
      { planDigest: card.dataset.planDigest, files: field.value.split('\n').map(s => s.trim()).filter(Boolean) });
    planFilesSaved(card,index,saved.files,saved.digest);
    toast(t('chat.plan.filesSaved'));
    await refresh();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-save-plan-candidate]');
  if (!button) return;
  const card = button.closest('[data-plan-digest]'), index = button.dataset.savePlanCandidate;
  const projectId = button.dataset.planProject;
  const title = card?.querySelector(`[data-plan-title="${index}"]`)?.value;
  const description = card?.querySelector(`[data-plan-desc="${index}"]`)?.value;
  const verifyCommand = card?.querySelector(`[data-plan-verify="${index}"]`)?.value;
  const minutes = card?.querySelector(`[data-plan-minutes="${index}"]`)?.value;
  const skip = card?.querySelector(`[data-plan-skip="${index}"]`)?.checked;
  const delegateDecision = card?.querySelector(`[data-plan-cand-delegate="${index}"]`)?.checked;
  const filesRaw = card?.querySelector(`[data-plan-files="${index}"]`)?.value;
  const files = filesRaw !== undefined ? filesRaw.split('\n').map(s => s.trim()).filter(Boolean) : undefined;
  button.disabled = true;
  try {
    const payload = {
      planDigest: card.dataset.planDigest,
      ...(title !== undefined ? { title: title.trim() } : {}),
      ...(description !== undefined ? { description: description.trim() } : {}),
      ...(files !== undefined ? { files } : {}),
      ...(verifyCommand !== undefined ? { verifyCommand: verifyCommand.trim() } : {}),
      ...(minutes ? { minutes: Number(minutes) } : {}),
      ...(skip !== undefined ? { skip: Boolean(skip) } : {}),
      ...(delegateDecision !== undefined ? { delegateDecision: Boolean(delegateDecision) } : {})
    };
    const saved = await api(`/projects/${encodeURIComponent(projectId)}/intake/plan-candidate/${encodeURIComponent(index)}`, payload);
    if (saved?.digest) {
      card.dataset.planDigest = saved.digest;
      planCandidateSaved(card, index, saved.digest);
    }
    for (const sel of [
      `[data-plan-title="${index}"]`,
      `[data-plan-desc="${index}"]`,
      `[data-plan-verify="${index}"]`,
      `[data-plan-minutes="${index}"]`,
      `[data-plan-files="${index}"]`
    ]) {
      const el = card?.querySelector(sel);
      if (el) el.defaultValue = el.value;
    }
    toast(t('chat.plan.candidateSaved'));
    await refresh();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
