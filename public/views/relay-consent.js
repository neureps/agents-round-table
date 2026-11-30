import { api,toast } from '../shared/api.js';
import { authIdentity } from '../shared/auth-identity.js';
import { ui } from '../ui.js';
import { renderRelayConsent } from './render-relay-consent.js';
import { paint as paintRegion } from '../lib/region.js';
import { t } from '../i18n/index.js';

let sequence=0,state={key:null,setup:null,grants:[],error:null,loading:false,last:0,notApplicable:false};
const card=()=>document.querySelector('#relay-consent-card');
const keyOf=projectId=>JSON.stringify([authIdentity(ui),projectId]);
function paint(){const el=card();if(!el)return;el.hidden=!state.key||state.notApplicable;if(!state.key||state.notApplicable){el.innerHTML='';delete el.dataset.html;return;}
  const html=renderRelayConsent(state);paintRegion(el,html);}
async function load(projectId,key,{refresh=false}={}){
  if(refresh&&state.loading)return;
  const current=++sequence;
  if(refresh){state.loading=true;state.last=Date.now();}
  else {state={key,projectId,setup:null,grants:[],error:null,loading:true,last:Date.now(),notApplicable:false};paint();}
  const [setup,list]=await Promise.allSettled([api(`/relay/setup?projectId=${encodeURIComponent(projectId)}`),api(`/relay/grants?projectId=${encodeURIComponent(projectId)}`)]);
  if(current!==sequence||state.key!==key||keyOf(ui.selectedProject)!==key)return;
  state.loading=false;
  const validList=list.status==='fulfilled'&&Array.isArray(list.value?.grants);
  if(validList)state.grants=list.value.grants;
  state.notApplicable=setup.status==='fulfilled'&&setup.value?.applicability==='not_applicable'&&validList
    &&!state.grants.some(g=>!g.revokedAt&&g.expiresAt>Date.now());
  state.setup=setup.status==='fulfilled'&&setup.value?.applicability!=='not_applicable'&&validList?setup.value:null;
  state.error=setup.status==='rejected'?setup.reason.message:!validList?(list.status==='rejected'?list.reason.message:t('decisions.consent.listFailed')):null;paint();
}
export function refreshRelayConsent(projectId){
  if(!projectId){++sequence;state={key:null};paint();return;}
  const key=keyOf(projectId);if(state.key!==key){void load(projectId,key);return;}
  if(!state.loading&&Date.now()-state.last>=5000)void load(projectId,key,{refresh:true});paint();
}
document.addEventListener('submit',async event=>{
  if(event.target.id!=='relay-consent-form')return;event.preventDefault();
  const form=event.target,key=state.key,projectId=state.projectId;
  if(!key||keyOf(ui.selectedProject)!==key||!form.elements.review.checked||!form.elements.confirm.checked)return;
  const duration=Number(form.elements.duration.value);if(![86400000,604800000].includes(duration))return;
  const button=form.querySelector('button[type="submit"]');button.disabled=true;
  try {const result=await api('/relay/grants',{projectId,expectedHubNodeId:state.setup.hubNodeId,expectedJoinRequestId:state.setup.joinRequestId,
    scopes:['result:review','result:confirm'],expiresAt:Date.now()+duration,publicAudience:false});
    if(state.key!==key||keyOf(ui.selectedProject)!==key)return;
    try{await api(`/relay/grants/${encodeURIComponent(result.grant.id)}/connect`,{});if(state.key===key)toast(t('decisions.consent.recorded'));}
    catch{if(state.key===key)toast(t('decisions.consent.recordedNoConnect'),true);}}
  catch(error){if(state.key===key)toast(error.message,true);}
  finally {if(state.key===key)await load(projectId,key);}
});
document.addEventListener('click',async event=>{
  const connect=event.target.closest?.('[data-relay-connect]');
  if(connect){
    const key=state.key;if(!key||keyOf(ui.selectedProject)!==key)return;connect.disabled=true;
    try{await api(`/relay/grants/${encodeURIComponent(connect.dataset.relayConnect)}/connect`,{});if(state.key===key)toast(t('decisions.consent.connected'));}
    catch(error){if(state.key===key)toast(error.message,true);}
    finally{if(connect.isConnected)connect.disabled=false;}return;
  }
  const button=event.target.closest?.('[data-relay-revoke]');if(!button)return;
  const key=state.key,projectId=state.projectId;if(!key||keyOf(ui.selectedProject)!==key)return;
  button.disabled=true;
  try{const result=await api(`/relay/grants/${encodeURIComponent(button.dataset.relayRevoke)}/revoke`,{});
    if(state.key===key)toast(result.remoteNotified?t('decisions.consent.revoked'):t('decisions.consent.revokedLocal'),!result.remoteNotified);}
  catch(error){if(state.key===key)toast(error.message,true);}
  finally{if(state.key===key)await load(projectId,key);}
});
