// A topbar switch targets only the project actually open in this view.
import { renderAccessOffer, accessChoice } from './render-access-offer.js';
import { stallLine } from './render-decisions.js';
import { armButton, disarmButton } from '../lib/confirm-button.js';
import { ui } from '../ui.js';
import { api, toast } from '../shared/api.js';
import { authIdentity } from '../shared/auth-identity.js';
import { quietResumeBadge } from './render-quiet-record.js';
import { t } from '../i18n/index.js';
const pending = new Set();
export const QUIET_ON_NOTE = () => t('quiet.topbar.onNote');
export function quietTarget(state, { view, selectedProject, selectedRun, intakeProject, activityProject, remoteOnly = false, authenticated = true } = {}) {
  if (!authenticated || !state || (view === 'goals' && remoteOnly) || !['goals','intake','activity'].includes(view)) return null;
  let id = view === 'intake' ? intakeProject : view === 'activity' ? activityProject : selectedProject;
  if (view === 'goals' && selectedRun) {
    const run = (state.runs || []).find(item => item.id === selectedRun);
    if (!run?.projectId) return null;
    id = run.projectId;
  }
  return (state.projects || []).find(project => project.id === id) || null;
}
const target = () => quietTarget(ui.state, { view:ui.currentView, selectedProject:ui.selectedProject, selectedRun:ui.selectedRun,
  intakeProject:ui.intakeProject, activityProject:ui.activity?.projectId, remoteOnly:ui.remoteOnly,
  authenticated:!document.querySelector('#workspace')?.hidden });
const STATE_TEXT = ['running', 'idle', 'stopped_by_user'];
// 방해금지 기록 아이콘: 방해금지 대상 프로젝트가 있을 때만 보이고, 켜져 있거나 이 프로젝트에 방해금지 기간(이전 기간 포함)이 있었을 때만 누를 수 있다.
export const quietHasHistory = project => project?.quietMode?.enabled === true || (project?.quietMode && (Number.isFinite(project.quietMode.startedAt) || project.quietMode.generation > 0));
export function renderQuietTopbar() {
  const button=document.querySelector('#quiet-topbar');if(!button)return;
  const history=document.querySelector('#quiet-history');
  const project=target();button.hidden=!project;
  if(history){
    history.hidden=!project;history.disabled=!quietHasHistory(project);
    delete history.dataset.quietRecordOpen;delete history.dataset.badge;
    if(project && !history.disabled) {
      history.dataset.quietRecordOpen=project.id;
      const open=quietResumeBadge(project);      // 방해금지 중에는 0이다(알림·배지만 끈다)
      if(open>0)history.dataset.badge=String(open);
      history.setAttribute?.('aria-label',open>0?t('quiet.topbar.historyOpen',open):t('quiet.topbar.history'));
    } else history.setAttribute?.('aria-label',t('quiet.topbar.history'));
  }
  if(!project){delete button.dataset.projectId;return;}
  const on=project.quietMode?.enabled===true,busy=pending.has(project.id);
  const kept=project.quietMode?.state,state=t(`quiet.topbar.state.${STATE_TEXT.includes(kept)?kept:'running'}`),idle=project.quietMode?.state==='idle' && project.quietMode.idleReason ? ` · ${project.quietMode.idleReason}` : '';
  // 프로젝트를 일시정지했으면 켜져 있어도 자동 진행 중이 아니다.
  const held=on?(ui.state?.runs||[]).filter(r=>r.projectId===project.id&&r.projectPause&&['pausing','paused'].includes(r.status)):[];
  const pause=held.some(r=>r.status==='pausing')?'pausing':held.length||on&&project.userPause?'paused':null;
  button.textContent=pause?t(`quiet.topbar.button.${pause}`):on?t('quiet.topbar.buttonOn'):t('quiet.topbar.button');
  if(button.dataset.armed==='1' && (on || button.dataset.armedFor!==project.id))disarmButton(button);      // 다른 프로젝트로 옮기면 확인 대기는 풀린다
  button.dataset.projectId=project.id;button.setAttribute('aria-pressed',String(on));
  button.setAttribute('aria-disabled',String(busy));
  const stallText=on&&project.quietStall?stallLine(project):'',stall=stallText?` · ${stallText}`:'';
  const reason=busy?t('quiet.topbar.changing'):on?(project.quietTransition?t('quiet.topbar.switching'):t('quiet.topbar.on',pause?t(`quiet.topbar.state.${pause}`):`${state}${idle}${stall}`)):t('quiet.topbar.off');
  button.setAttribute('aria-label',t('quiet.topbar.label',reason));button.title=reason;
}
// 켜기 전제가 모자라면 서버가 400과 부족한 항목(missing)을 준다: 무엇이 부족한지 알리고 그 항목의 입력(정책 카드, 역할 바꾸기)으로 안내한다.
export function quietMissingGuide(missing = []) {
  const fields = missing.map(item => String(item.field || ''));
  const text = t('quiet.topbar.missing', missing.map(item => item.reason).filter(Boolean).join(' · ') || t('quiet.topbar.missingDefault'));
  const target = fields.some(f => f === 'autonomyPolicy' || f === 'folder') ? 'policy' : fields.some(f => f.startsWith('roles')) ? 'roles' : null;
  return { text, target };
}
async function missingAccess(projectId) {
  try { const done=await api(`/projects/${encodeURIComponent(projectId)}/access-offer`);return done?.offer?.pick?.length?done.offer:null; }
  catch { return null; }      // 목록을 못 받아도 켜기는 막지 않는다(켜기 전제는 서버가 따로 확인한다)
}
function openQuietAccess(projectId,offer,refresh) {
  if(document.querySelector('dialog.quiet-access-dialog'))return;
  const dialog=document.createElement('dialog');
  dialog.className='quiet-access-dialog';
  dialog.innerHTML=renderQuietAccess(offer,projectId);
  const turnOn=async()=>{try{await api(`/projects/${encodeURIComponent(projectId)}/quiet-mode`,{enabled:true});dialog.close();await refresh();}catch(error){toast(error.message,true);}};
  dialog.addEventListener('click',async event=>{
    const pressed=event.target.closest('[data-quiet-access]');
    if(!pressed)return;
    if(pressed.dataset.quietAccess==='cancel')return dialog.close();
    pressed.disabled=true;
    const choice=accessChoice(dialog);
    if(pressed.dataset.quietAccess==='allow'&&choice){
      try{await api(`/projects/${encodeURIComponent(projectId)}/autonomy-policy/allow-needs`,{...choice,scope:'quiet'});}
      catch(error){toast(error.message,true);pressed.disabled=false;return;}
    }
    await turnOn();pressed.disabled=false;
  });
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  document.body.append(dialog);dialog.showModal();
}
export const renderQuietAccess=(offer,projectId)=>`<h2>${t('quiet.access.title')}</h2>${renderAccessOffer(offer,projectId,{form:true})}`
  + `<p class="warning-box" role="note">${t('quiet.access.warning')}</p>`
  + `<div class="btn-row"><button type="button" class="primary" data-quiet-access="allow">${t('quiet.access.allowOn')}</button>`
  + `<button type="button" data-quiet-access="without">${t('quiet.access.without')}</button><button type="button" class="quiet" data-quiet-access="cancel">${t('quiet.access.cancel')}</button></div>`;
export async function toggleQuietTopbar(refresh) {
  const button=document.querySelector('#quiet-topbar'),project=target();
  if (!button || button.hidden || !project || button.dataset.projectId!==project.id || pending.has(project.id)) return;
  const on=project.quietMode?.enabled===true;
  // 결함 101: 켜는 것은 두 번 눌러 확인한다(켜면 총괄이 대신 결정하기 시작한다). 끄는 것은 한 번이다.
  if(!on && !(button.dataset.armed==='1' && button.dataset.armedFor===project.id)){
    // 빠진 접근이 있을 때만 목록을 보여 준다(시작할 때 다 허용했으면 아무것도 묻지 않는다).
    const offer=await missingAccess(project.id);
    if(offer){openQuietAccess(project.id,offer,refresh);return;}
    if(target()?.id!==project.id)return;
    armButton(button,QUIET_ON_NOTE(),{action:t('common.confirm.turnOn'),onCancel:()=>{button.dataset.armedFor='';}});button.dataset.armedFor=project.id;
    return;
  }
  disarmButton(button);
  const id=project.id,identity=authIdentity(ui);pending.add(id);renderQuietTopbar();
  try {await api(`/projects/${encodeURIComponent(id)}/quiet-mode`,{enabled:!on});await refresh();}
  catch(error){
    if(identity!==authIdentity(ui))return;
    if(Array.isArray(error.missing) && error.missing.length) {
      const guide=quietMissingGuide(error.missing);toast(guide.text,true);
      if(guide.target==='policy')(await import('./autonomy-policy.js')).openAutonomyDialog(id);      // 화면 모듈은 필요할 때만 읽는다
      else if(guide.target==='roles')(await import('./roles.js')).openRoles().catch(e=>toast(e.message,true));
    } else toast(error.message,true);
  }
  finally {pending.delete(id);renderQuietTopbar();}
}
