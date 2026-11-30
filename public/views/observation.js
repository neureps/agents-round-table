// 참여 기기·관측과 예약 서버·호스팅 설정 화면.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { $, badge, esc, labels, resourceAmount, sameNative, sources, time } from '../shared/format.js';
import { renderGoals } from './project.js';
import { reservationTable } from './render-run-context.js';
import { ui } from '../ui.js';
import { dateLocale, t } from '../i18n/index.js';
export { remoteCards } from './render-remote-cards.js';
export function renderObservation(){
  const o=ui.state.observation;
  if(!o)return;
  renderListenerSettings();
  renderResources();
  const filter=$('#node-filter'),previous=ui.nodeFilter;
  filter.innerHTML=`<option value="all">${t('devices.obs.allNodes')}</option>`+`<option value="local">${esc(o.node.name)}${t('devices.obs.thisDevice')}</option>`+o.peers.map(
    p=>`<option value="${esc(p.id)}">${esc(p.name)}${t('devices.obs.readOnly')}</option>`
  ).join('');
  if([...filter.options].some(p=>p.value===previous))filter.value=previous;
  else{
    filter.value='all';
    ui.nodeFilter='all';
    renderGoals();
  }
  $('#node-identity').innerHTML=`<p><strong>${esc(o.node.name)}</strong> · node_id <code>${esc(o.node.id)}</code></p>`
    + `<p class="hint">${t('devices.obs.identity',esc(o.node.epoch.slice(0,8)))}</p>`;
  if(!$('#node-name').value)$('#node-name').value=o.node.name;
  $('#peer-list').innerHTML=o.peers.length
    ?o.peers.map(p=>`<section class="card"><div class="detail-head"><div><h3>${esc(p.name)}</h3>`
      + `<p>${p.lastError||p.stale?t('devices.obs.lost'):t('devices.obs.connected')} · ${t('devices.lastReceived',p.receivedAt?new Date(p.receivedAt).toLocaleString(dateLocale()):t('devices.obs.never'))}</p>`
      + `<p class="hint">${esc(p.url||t('devices.obs.outbound'))} · ${esc(p.id)}</p><p>${esc(p.lastError||'')}</p>`
      + `${p.shareLimit?`<p class="hint">${esc(p.shareLimit)}</p>`:''}</div>`
      + `<button data-revoke-peer="${esc(p.id)}">${t('devices.obs.revoke')}</button></div></section>`).join('')
    :`<section class="card"><p>${t('devices.obs.empty')}</p></section>`;
  if(o.listener.enabled){
    $('#peer-listener-info').hidden=false;
    $('#peer-listener-info').textContent=JSON.stringify(o.listener,null,2);
  }
  for(const box of document.querySelectorAll('.peer-project-options')) {
    const checked=new Set([...box.querySelectorAll('input:checked')].map(el=>el.value));
    box.innerHTML=o.projects.map(p=>`<label class="check-label">`
      + `<input type="checkbox" value="${esc(p.id)}" ${checked.has(p.id)?'checked':''}> `
      + `${esc(p.kind==='folder'?t('devices.obs.folder',p.name):p.name)} · ${esc(p.cwd)}</label>`).join('')||`<p class="hint">${t('devices.obs.noProjects')}</p>`;
  }
}
export function shares(form){return [...form.querySelectorAll('.peer-project-options input:checked')].map(el=>el.value);}
export function hostingNodes(){
  const o=ui.state.observation;
  return[
    {id:o.node.id,name:o.node.name,local:true,projects:o.projects},
    ...o.peers.map(p=>({id:p.id,name:p.name,local:false,projects:p.snapshot?.projects||[]}))
  ];
}
export function renderListenerSettings(){
  const o=ui.state.observation;
  if(!o)return;
  const l=o.listener;
  if(!ui.listenerDirty) {
    $('#listener-enabled').checked=l.saved===true;
    if(l.host){
      $('#peer-host').value=l.host;
      $('#peer-port').value=l.port;
    }
  }
  $('#peer-cert').required=$('#peer-cert-key').required=$('#listener-enabled').checked;
  $('#listener-settings-status').textContent=l.error||(l.enabled?t('devices.listener.open'):l.saved?t('devices.listener.saved'):t('devices.listener.off'));
}
export function renderResources(){
  const r=ui.state.resources,form=$('#resource-host-form');
  if(!form)return;
  $('#save-resource-host').disabled=!r||ui.state.lifecycle!=='running';
  if(!r) {
    $('#resource-host-status').textContent=t('devices.resource.prepareFirst');
    return;
  }
  const select=$('#resource-host-node'),previous=ui.resourceDirty?select.value:r.config.hostNodeId||r.nodeId;
  select.innerHTML=hostingNodes().map(n=>`<option value="${esc(n.id)}">${esc(n.name)}${n.local?t('devices.obs.thisDevice'):''}</option>`).join('');
  if(![...select.options].some(o=>o.value===previous))
    select.insertAdjacentHTML('beforeend',`<option value="${esc(previous)}" disabled>${t('devices.resource.needsCheck')}</option>`);
  select.value=previous;
  if(!ui.resourceDirty)$('#resource-enabled').checked=r.config.enabled;
  $('#resource-host-status').textContent=({
    disabled:t('devices.resource.disabled'),
    'local-ready':t('devices.resource.localReady'),
    'remote-ready':t('devices.resource.remoteReady'),
    'remote-unavailable':t('devices.resource.remoteUnavailable'),
    'remote-credentials-required':t('devices.resource.credentials'),
    'inventory-required':t('devices.resource.inventory')
  })[r.phase]
    ||t('devices.resource.unknown');
  $('#hardware-inventory').innerHTML=`<div class="table-scroll"><table class="criteria-table"><thead><tr><th>${t('devices.hw.name')}</th><th>${t('devices.hw.details')}</th><th>${t('devices.hw.observed')}</th></tr></thead>`
    + `<tbody>`
    + `${
      (r.inventory?.resources||[]).map(x=>`<tr><td>${esc(x.name)}<span class="source">${esc(x.kind)}</span></td>`
        + `<td>${esc(x.details.model||'')}${x.details.cores?` · ${t('devices.hw.cores',x.details.cores)}`:''}`
        + `${
          x.kind==='gpu'
            ?`<span class="source">${t('devices.hw.vram',resourceAmount(x.details.memoryBytes))}</span>`
            :x.details.memoryBytes
            ?`<span class="source">${resourceAmount(x.details.memoryBytes)}</span>`
            :x.details.capacityBytes
            ?`<span class="source">${resourceAmount(x.details.capacityBytes)}</span>`
            :''
        }`
        + `</td><td>${esc(x.details.backend||x.details.os||t('devices.hw.localObserved'))}</td></tr>`).join('')
    }`
    + `</tbody></table></div><p class="hint">${t('devices.hw.gpuNote',r.inventory?.observations.gpuInventory==='observed'?t('devices.hw.gpuSeen'):t('devices.hw.gpuUnknown'))}</p>`;
  $('#resource-reservations').innerHTML=reservationTable(r.scheduler.reservations, { sessions:ui.state.sessions, runs:ui.state.runs, resources:r.scheduler.resources });
}
