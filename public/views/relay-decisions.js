import { api } from '../shared/api.js';
import { authIdentity } from '../shared/auth-identity.js';
import { ui } from '../ui.js';
import { renderRelayDecisions } from './render-relay-decisions.js';
import { renderRemoteReview } from './render-remote-review.js';
import { t } from '../i18n/index.js';
let generation=0,state={identity:null,projects:[],failed:false,last:0,loading:false};
let selectedNode='all',review=null,reviewSequence=0,reviewTimer=null,expiryTimer=null;
const dialog=()=>document.querySelector('#relay-review-dialog'),body=()=>document.querySelector('#relay-review-body');
function currentReview(r){
  if(!r||review!==r||r.identity!==authIdentity(ui)||r.view!==ui.currentView||(r.expiresAt&&Date.now()>=r.expiresAt)
    ||selectedNode==='local'||(selectedNode!=='all'&&selectedNode!==r.sourceNodeId))return false;
  const p=state.projects.find(p=>p.sourceNodeId===r.sourceNodeId&&p.projectId===r.projectId&&p.grantId===r.grantId&&p.grantRevision===r.grantRevision);
  if(r.submitted)return Boolean(p);
  const item=p?.items?.find(i=>i.id===r.decisionId);
  return Boolean(p&&!p.offline&&!p.stale&&item?.response==='review'&&item.decisionDigest===r.decisionDigest);
}
function clearReview({notify=true}={}){
  const old=review;review=null;reviewSequence++;clearTimeout(reviewTimer);clearTimeout(expiryTimer);reviewTimer=null;expiryTimer=null;
  if(old)old.packet=null;
  if(body())body().textContent='';
  if(notify&&old?.requestId&&old.identity===authIdentity(ui))void api(`/relay/review/${encodeURIComponent(old.requestId)}/close`,{}).catch(()=>{});
}
export function invalidateRelayReview(message=''){
  if(!review)return;
  clearReview();
  if(message&&dialog()?.open)body().textContent=message;
  else if(dialog()?.open)dialog().close();
}
async function pollReview(r){
  if(!currentReview(r)||!r.requestId){if(review===r)invalidateRelayReview(t('decisions.relay.changed'));return;}
  try {
    const result=await api(`/relay/review/${encodeURIComponent(r.requestId)}`);
    if(!currentReview(r)){if(review===r)invalidateRelayReview(t('decisions.relay.changed'));return;}
    if(result.status==='ready'){
      const p=result.packet;
      if(!p||p.sourceNodeId!==r.sourceNodeId||p.projectId!==r.projectId||p.grantId!==r.grantId
        ||p.grantRevision!==r.grantRevision||p.decisionVersion!==r.decisionVersion){body().textContent=t('decisions.relay.materialChanged');return;}
      if(!Number.isSafeInteger(p.expiresAt)||p.expiresAt<=Date.now()){invalidateRelayReview(t('decisions.relay.expired'));return;}
      r.packet=p;r.expiresAt=p.expiresAt;body().innerHTML=renderRemoteReview(p,{sourceName:r.sourceName,projectName:r.projectName});
      expiryTimer=setTimeout(()=>{if(review===r)invalidateRelayReview(t('decisions.relay.expired'));},Math.max(0,p.expiresAt-Date.now()));return;
    }
    if(result.status==='source-only'){body().textContent=t('decisions.relay.sourceOnly');return;}
    if(result.status==='submitted'){
      const labels=Object.fromEntries(['queued','claimed','applied','rejected','invalidated','uncertain'].map(id=>[id,t(`decisions.relay.status.${id}`)]));
      const status=result.receipt?.status;body().textContent=labels[status]||t('decisions.relay.checking');
      if(['applied','rejected','invalidated','uncertain'].includes(status))return;
    }
    reviewTimer=setTimeout(()=>void pollReview(r),2000);
  } catch {if(currentReview(r))body().textContent=t('decisions.relay.connectionUnknown');}
}
export function relayDecisionHtml(node){return renderRelayDecisions(state.projects,node);}
export function refreshRelayDecisions(onChange,node='all'){
  selectedNode=node;if(review&&!currentReview(review)){clearReview();if(dialog()?.open)dialog().close();}
  const identity=authIdentity(ui);
  if(identity!==state.identity){generation++;state={identity,projects:[],failed:false,last:0,loading:false};}
  if(state.loading||Date.now()-state.last<10000)return;
  const current=++generation;state.loading=true;state.last=Date.now();
  api('/relay/remote').then(value=>{
    if(current!==generation||identity!==authIdentity(ui))return;
    state.projects=Array.isArray(value.projects)?value.projects:[];state.failed=false;
  },()=>{if(current===generation&&identity===authIdentity(ui)){state.projects=state.projects.map(project=>({...project,offline:true}));state.failed=true;}})
    .finally(()=>{if(current===generation){state.loading=false;onChange();}});
}
document.addEventListener('click',async event=>{
  const button=event.target.closest?.('[data-relay-review]');if(!button)return;
  const project=state.projects.find(p=>p.sourceNodeId===button.dataset.relaySource&&p.projectId===button.dataset.relayProject
    &&p.grantId===button.dataset.relayGrant&&p.grantRevision===Number(button.dataset.relayRevision));
  const item=project?.items?.find(i=>i.id===button.dataset.relayReview);if(!project||!item||item.response!=='review'||project.offline||project.stale)return;
  clearReview();const r={identity:authIdentity(ui),view:ui.currentView,sourceNodeId:project.sourceNodeId,projectId:project.projectId,
    sourceName:project.sourceName,projectName:project.projectName,grantId:project.grantId,
    grantRevision:project.grantRevision,decisionId:item.id,decisionDigest:item.decisionDigest,decisionVersion:item.decisionVersion,sequence:++reviewSequence};
  review=r;body().textContent=t('decisions.relay.requesting');if(!dialog().open)dialog().showModal();
  try{
    const result=await api('/relay/review',{sourceNodeId:r.sourceNodeId,projectId:r.projectId,grantId:r.grantId,
      grantRevision:r.grantRevision,decisionId:r.decisionId});
    if(!currentReview(r)){
      if(result.requestId&&r.identity===authIdentity(ui))void api(`/relay/review/${encodeURIComponent(result.requestId)}/close`,{}).catch(()=>{});
      return;
    }
    r.requestId=result.requestId;void pollReview(r);
  }catch{if(currentReview(r))body().textContent=t('decisions.relay.requestFailed');}
});
document.addEventListener('change',event=>{
  if(!event.target.matches?.('[data-remote-reviewed]'))return;
  const allowed=event.target.checked&&currentReview(review)&&Boolean(review.packet);
  body()?.querySelectorAll('[data-remote-action]').forEach(button=>{button.disabled=!allowed;});
});
document.addEventListener('click',async event=>{
  if(event.target.closest?.('[data-remote-close]')){dialog()?.close();return;}
  const button=event.target.closest?.('[data-remote-action]');if(!button)return;
  const r=review,checked=body()?.querySelector('[data-remote-reviewed]')?.checked;
  if(!currentReview(r)||!r.packet||!checked){if(review===r&&!currentReview(r))invalidateRelayReview(t('decisions.relay.changed'));return;}
  const action=button.dataset.remoteAction,detail=body()?.querySelector('[data-remote-detail]')?.value||'';
  if(action==='reject'&&!detail.trim()){body().querySelector('[data-remote-detail]')?.focus();return;}
  body().querySelectorAll('[data-remote-action]').forEach(item=>{item.disabled=true;});
  try{
    await api(`/relay/review/${encodeURIComponent(r.requestId)}/answer`,{packetHash:r.packet.packetHash,action,detail,confirmed:true});
    if(!currentReview(r))return;r.submitted=true;r.packet=null;r.expiresAt=null;clearTimeout(expiryTimer);expiryTimer=null;body().textContent=t('decisions.relay.status.queued');reviewTimer=setTimeout(()=>void pollReview(r),2000);
  } catch {if(currentReview(r))body().textContent=t('decisions.relay.answerFailed');}
});
document.querySelector('#relay-review-dialog')?.addEventListener('close',()=>clearReview());
window.addEventListener('pagehide',()=>invalidateRelayReview());
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)invalidateRelayReview();
  else if(review&&!currentReview(review))invalidateRelayReview(t('decisions.relay.changed'));
});
