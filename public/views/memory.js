import {api} from '../shared/api.js';
import {esc} from '../shared/format.js';
import {authIdentity} from '../shared/auth-identity.js';
import {ui} from '../ui.js';
import {t,dateLocale} from '../i18n/index.js';

// Project-detail only: no memory content is added to state/summary or persistent browser storage.
let panelEpoch=0;
export function refreshMemory(projectId) {
  let host=document.querySelector('#project-memory');
  if(!host) { host=document.createElement('section');host.id='project-memory';host.className='memory-panel';document.querySelector('#continuation-card').after(host); }
  const identity=authIdentity(ui);
  if(!projectId) { panelEpoch++;host.replaceChildren();delete host.dataset.project;return; }
  if(host.dataset.project===projectId&&host.dataset.identity===identity) return;
  const panel=++panelEpoch;
  host.dataset.project=projectId;host.dataset.identity=identity;
  host.innerHTML=`<details data-memory-main><summary>${t('chat.memory.title')}</summary><p data-memory-status>${t('chat.memory.loading')}</p><button data-memory-refresh>${t('chat.memory.check')}</button><div data-memory-owner></div><div data-memory-content hidden></div></details>`
    +`<details data-memory-connect><summary>${t('chat.memory.external')}</summary><p>${t('chat.memory.externalNote')}</p><div data-memory-settings></div><div data-memory-processing></div><p data-memory-error role="status"></p></details>`;
  const valid=()=>panel===panelEpoch&&host.isConnected&&host.dataset.project===projectId&&host.dataset.identity===identity&&authIdentity(ui)===identity;
  const endpoint=`/projects/${encodeURIComponent(projectId)}/memory`;
  const showError=error=>{if(valid())host.querySelector('[data-memory-error]').textContent=error.message;};
  let generation=0,mutating=false;
  const busy=value=>host.querySelectorAll('button,input').forEach(el=>{el.disabled=value;});
  const status=async(force=false)=> {
    if(mutating&&!force)return false;
    const mine=++generation,state=await api(endpoint);if(!valid()||mine!==generation)return false;
    const labels={ready:t('chat.memory.state.ready'),not_built:t('chat.memory.state.notBuilt'),error:t('chat.memory.state.error'),building:t('chat.memory.state.building')};
    const updated=state.updatedAt?new Date(state.updatedAt).toLocaleString(dateLocale()):t('chat.memory.notUpdated');
    host.querySelector('[data-memory-main] > summary').textContent=t('chat.memory.summary', state.items, updated);
    host.querySelector('[data-memory-status]').textContent=t('chat.memory.status', labels[state.status]||t('chat.memory.state.unknown'), state.nextAction);
    host.querySelector('[data-memory-owner]').innerHTML=state.localOwner?`<button data-memory-preview>${t('chat.memory.preview')}</button> <button data-memory-archive>${t('chat.memory.archive')}</button> <button data-memory-export="json">${t('chat.memory.latestJson')}</button> <button data-memory-export="markdown">${t('chat.memory.latestMarkdown')}</button><p>${t('chat.memory.exportNote')}</p>`:'';
    host.querySelector('[data-memory-settings]').innerHTML=state.localOwner?
      `<h4>${t('chat.memory.settings')}</h4><label><input type="checkbox" data-memory-share ${state.policy.shareProjectMemory?'checked':''}> ${t('chat.memory.share')}</label>`
      +`<label><input type="checkbox" data-memory-reference ${state.policy.useExternalContext?'checked':''}> ${t('chat.memory.reference')}</label>`
      +`<p>${t('chat.memory.shareNote')}</p>`
      +`<button data-memory-policy>${t('chat.memory.savePolicy')}</button><details data-memory-add><summary>${t('chat.memory.add')}</summary><label>${t('chat.memory.name')}<input data-memory-name maxlength="80" placeholder="${t('chat.memory.namePlaceholder')}"></label>`
      +`<label><input type="checkbox" data-memory-read> ${t('chat.memory.allowRead')}</label><label><input type="checkbox" data-memory-write> ${t('chat.memory.allowWrite')}</label>`
      +`<button data-memory-create>${t('chat.memory.createKey')}</button></details><div data-memory-token></div>`
      +state.connections.map(c=>`<p>${esc(c.name)} · ${esc(c.scopes.map(s=>({'project:read':t('chat.memory.scope.read'),'context:write':t('chat.memory.scope.write')}[s]||t('chat.memory.scope.unknown'))).join(', '))} · ${c.revoked?t('chat.memory.revoked'):`<button data-memory-revoke="${esc(c.id)}">${t('chat.memory.revoke')}</button>`}</p>`).join('')
      :`<p>${t('chat.memory.remoteNote', state.policy.shareProjectMemory?t('chat.memory.on'):t('chat.memory.off'), state.policy.useExternalContext?t('chat.memory.on'):t('chat.memory.off'))}</p>`;
    const processing=Object.fromEntries(['collected','needs_review','exported','imported','accepted','rejected','deferred','superseded','withdrawn','failed'].map(id=>[id,t(`chat.memory.report.${id}`)]));
    host.querySelector('[data-memory-processing]').innerHTML=state.externalProcessing?`<h4>${t('chat.memory.reportTitle')}</h4><p>${t('chat.memory.reportNote')}</p>`
      +(state.externalProcessing.reports.length?state.externalProcessing.reports.map(r=>`<p>${esc(r.connectionName)} · ${esc(processing[r.status]||t('chat.memory.report.unknown'))} · ${esc(new Date(r.receivedAt||r.reportedAt).toLocaleString(dateLocale()))} · ${t('chat.memory.reportCounts', r.proposalCount||0, r.targetCount||0)}</p>`).join(''):`<p>${t('chat.memory.noReports')}</p>`):'';
    if(mutating)busy(true);
    return true;
  };
  host.querySelector('[data-memory-main]').addEventListener('toggle',()=>{if(host.querySelector('[data-memory-main]').open)status().catch(showError);});
  host.querySelector('[data-memory-connect]').addEventListener('toggle',()=>{if(host.querySelector('[data-memory-connect]').open)status().catch(showError);});
  host.onclick=async event=> {
    const b=event.target.closest('button');if(!b)return;
    if(mutating)return;
    const mutation=b.hasAttribute('data-memory-policy')||b.hasAttribute('data-memory-create')||Boolean(b.dataset.memoryRevoke);
    if(mutation){mutating=true;generation++;busy(true);}
    try {
      if(b.hasAttribute('data-memory-refresh')) await status();
      if(b.hasAttribute('data-memory-preview')) {
        const data=await api(endpoint+'/items?limit=20');if(!valid())return;
        const panel=host.querySelector('[data-memory-content]');panel.hidden=false;
        const kind={context:t('chat.memory.kind.context'),attempt:t('chat.memory.kind.attempt'),decision:t('chat.memory.kind.decision'),evidence:t('chat.memory.kind.evidence'),note:t('chat.memory.kind.note')};
        const list=(title,values)=>values?.length?`<h5>${title}</h5><ul>${values.map(v=>`<li>${esc(v.text)}</li>`).join('')}</ul>`:'';
        panel.innerHTML=data.items.slice(-20).map(item=>`<article><h4>${esc(kind[item.kind]||t('chat.memory.title'))} · ${t('chat.memory.revision', item.revision)}</h4>`
          +list(t('chat.memory.facts'),item.facts)+list(t('chat.memory.hypotheses'),item.hypotheses)+list(t('chat.memory.changed'),item.changedConditions)+list(t('chat.memory.next'),item.nextActions)
          +`<p>${t('chat.memory.limits', esc(item.verification.limitations.join(' / ')||t('chat.memory.noRecord')))}</p><details><summary>${t('chat.memory.sources')}</summary>`
          +item.sourceRefs.map(r=>`<p>${t('chat.memory.source', esc(r.runVersion??t('chat.memory.noVersion')), esc(r.sourceType), esc(r.deliveryId||r.entryId||r.evidenceId||t('chat.memory.projectRecord')))}</p>`).join('')+'</details></article>').join('')
          +(data.hasMore?`<p>${t('chat.memory.more')}</p>`:'');
      }
      if(b.hasAttribute('data-memory-archive')) {
        const pages=[];let token=null,total=0;
        for(let i=0;i<1000;i++) {
          const page=await api(endpoint+'/archive'+(token?'?pageToken='+encodeURIComponent(token):''));if(!valid())return;
          total+=JSON.stringify(page).length;if(total>64*1024*1024)throw Error(t('chat.memory.tooLarge'));
          pages.push(page);token=page.nextPageToken;if(!page.hasMore)break;
        }
        if(token)throw Error(t('chat.memory.pageLimit'));
        const url=URL.createObjectURL(new Blob([JSON.stringify({schemaVersion:1,pages},null,2)],{type:'application/json'})),link=document.createElement('a');
        link.href=url;link.download='project-memory-archive.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
      }
      if(b.dataset.memoryExport) {
        const format=b.dataset.memoryExport,data=await api(endpoint+`/export?format=${format}`);if(!valid())return;
        const blob=new Blob([format==='json'?JSON.stringify(data,null,2):data.markdown],{type:format==='json'?'application/json':'text/markdown'});
        const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`project-memory.${format==='json'?'json':'md'}`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
      }
      if(b.hasAttribute('data-memory-policy')) {
        await api(endpoint+'/policy',{shareProjectMemory:host.querySelector('[data-memory-share]').checked,useExternalContext:host.querySelector('[data-memory-reference]').checked},'PATCH');if(valid())await status(true);
      }
      if(b.hasAttribute('data-memory-create')) {
        const scopes=[];if(host.querySelector('[data-memory-read]').checked)scopes.push('project:read');if(host.querySelector('[data-memory-write]').checked)scopes.push('context:write');
        const response=await api(endpoint+'/connections',{name:host.querySelector('[data-memory-name]').value,scopes});if(!valid())return;
        await status(true);if(!valid())return;
        const box=host.querySelector('[data-memory-token]');box.textContent=t('chat.memory.keyNotice');
        const field=document.createElement('input');field.type='password';field.readOnly=true;field.value=response.token;field.setAttribute('aria-label',t('chat.memory.keyLabel'));box.append(field);
        const copy=document.createElement('button');copy.textContent=t('chat.memory.copyKey');copy.onclick=()=>navigator.clipboard.writeText(field.value).catch(showError);box.append(copy);
        const setup={...response.setup,endpoint:new URL(response.setup.endpointPath,location.origin).href,token:response.token,scopes:response.scopes};delete setup.endpointPath;
        const download=document.createElement('button');download.textContent=t('chat.memory.saveFile');download.dataset.memoryConnectionDownload='';download.onclick=()=>{
          if(!valid())return;
          const url=URL.createObjectURL(new Blob([JSON.stringify(setup,null,2)],{type:'application/json'})),link=document.createElement('a');
          link.href=url;link.download='roundtable-memory-connection.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
        };box.append(download);
        const help=document.createElement('p');help.textContent=t('chat.memory.fileNote');box.append(help);
      }
      if(b.dataset.memoryRevoke) { await api(endpoint+`/connections/${encodeURIComponent(b.dataset.memoryRevoke)}/revoke`,{});if(valid())await status(true); }
    } catch(error) { showError(error); }
    finally {if(mutation){mutating=false;if(valid())busy(false);}}
  };
  status().catch(showError);
}
