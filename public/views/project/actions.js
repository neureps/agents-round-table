// 프로젝트 화면의 방해금지·자동 진행 버튼 동작.
import { $ } from '../../shared/format.js';
import { api, toast } from '../../shared/api.js';
import { refresh } from '../../lib/bus.js';
import { ui } from '../../ui.js';
import { quietMissingGuide } from '../quiet-topbar.js';
import { t } from '../../i18n/index.js';

// 켜기·끄기(공개 주소 포함). 켜기 전제가 모자라면 부족한 항목을 알리고 정책 카드·역할 바꾸기로 안내한다.
export async function quietModeAction(button){
  const enabled=button.dataset.quietMode==='on',id=button.dataset.projectId || ui.selectedProject;button.disabled=true;
  try { await api(`/projects/${encodeURIComponent(id)}/quiet-mode`,{enabled}); }
  catch(error){
    if(Array.isArray(error.missing) && error.missing.length) {
      const guide=quietMissingGuide(error.missing);toast(guide.text,true);
      if(guide.target==='policy')(await import('../autonomy-policy.js')).openAutonomyDialog(id);
      else if(guide.target==='roles')(await import('../roles.js')).openRoles().catch(e=>toast(e.message,true));
    } else toast(error.message,true);
  } finally {await refresh();}
}

// 자동 진행 카드의 버튼: 멈추기·이어서·모드 전환(서버가 다시 검사한다).
export async function autopilotAction(button){
  const action=button.dataset.autoAction;
  const budgetOf=()=>Object.fromEntries([...button.closest('.autopilot-card').querySelectorAll('[data-auto-budget]')]
    .map(input=>[input.dataset.autoBudget,input.value.trim()===''?null:Number(input.value)]));
  const body=action==='night-on'||action==='night-off'?{action:'nightRun',enabled:action==='night-on'}:action==='stop'||action==='resume'?{action}:action==='budget'?{action,budget:budgetOf()}:action==='budget-off'?{action:'budget',budget:null}
    :{action:'mode',mode:action};
  button.disabled=true;
  try{
    await api(`/projects/${encodeURIComponent(ui.selectedProject)}/autopilot`,body);
    toast(action.startsWith('night')?(action==='night-on'?t('chat.autopilot.nightOn'):t('chat.autopilot.nightOff')):action.startsWith('budget')?t('chat.autopilot.budgetSaved')
    :action==='stop'?t('chat.autopilot.stopped'):action==='resume'?t('chat.autopilot.resumed'):action==='auto'?t('chat.autopilot.auto'):t('chat.autopilot.step'));
  }catch(error){
    toast(error.message,true);
  }finally{
    await refresh();
  }
}
