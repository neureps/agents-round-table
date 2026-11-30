// 참여 기기 화면 갱신.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { api } from '../shared/api.js';
import {
  defaultDeviceName,
  deviceLead,
  deviceRole,
  deviceVisibility,
  fingerprintTag,
  renderChoice,
  renderPublicNote,
  renderClient,
  renderHost
} from './render-devices.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { t } from '../i18n/index.js';
import { paint } from '../lib/region.js';
// 고급 접기에 저장된 인증서·개인 키 파일의 경로를 보여 주고, 관측 연결 입력칸이 비어 있으면 채운다(경로만이며 파일 내용은 아니다).
function showNetworkPaths(paths) {
  const line=$('#network-paths');
  if(!line)return;
  const shown=[];
  if(paths?.reservation.certPath)shown.push(t('devices.paths.reservation',paths.reservation.certPath,paths.reservation.keyPath));
  if(paths?.observation.certPath)shown.push(t('devices.paths.observation',paths.observation.certPath,paths.observation.keyPath));
  line.textContent=shown.join(' / ');
  if(ui.listenerDirty||!paths?.observation.certPath)return;
  if(!$('#peer-cert').value)$('#peer-cert').value=paths.observation.certPath;
  if(!$('#peer-cert-key').value)$('#peer-cert-key').value=paths.observation.keyPath||'';
}
// 이 기기 이름은 한 번만 묻는다. 정했는지는 이 브라우저에 기억한다(없으면 아직 안 정한 것).
const NAMED_KEY='roundtable-device-named';
const named=()=>ui.deviceNamed??=(()=>{
  try{
    return localStorage.getItem(NAMED_KEY)==='1';
  }catch{
    return false;
  }
})();
export function markNamed(){
  ui.deviceNamed=true;
  try{
    localStorage.setItem(NAMED_KEY,'1');
  }catch{}
}
// 주변 주관 기기 찾기: 화면을 열 때마다 한 번, "다시 찾기"를 누를 때 다시. 결과는 후보 표시일 뿐이고 자동으로 신뢰하지 않는다.
export function resetDiscovery(){
  if(ui.discovery?.state!=='loading')ui.discovery={state:'idle',found:[],selected:null};
}
async function runDiscovery(){
  ui.discovery={state:'loading',found:[],selected:null};
  let found=[];
  try{
    found=(await api('/join/discover',{})).found||[];
  }catch{}
  ui.discovery={state:'done',found,selected:found.length===1?`${found[0].address}:${found[0].port}`:null};
  refreshDevices().catch(()=>{});
}
export function selectFound(key){
  if(ui.discovery?.found?.some(item=>`${item.address}:${item.port}`===key))ui.discovery.selected=key;
  return refreshDevices();
}
// 공유할 하드웨어: 화면에 보이는 체크 상자만 보낸다(접힘 안 같은 보이지 않는 칸의 체크가 사용자 모르게 전송되지 않게 한다).
export const sharedLocal=()=>[...document.querySelectorAll('[data-share-local]:checked')]
  .filter(el=>(el.checkVisibility?el.checkVisibility():el.offsetParent!==null))
  .map(el=>el.dataset.shareLocal);
// 고른 주관 기기에 연결: 지문을 읽어 광고에 실린 식별 표시와 맞는지 보고(다르면 중단), 같은 참가 요청을 보낸다. 승인은 양쪽의 6자리 코드를 비교해야 끝난다.
export async function connectFound(){
  const item=(ui.discovery?.found||[]).find(found=>`${found.address}:${found.port}`===ui.discovery.selected);
  if(!item)throw new Error(t('devices.connect.pickFirst'));
  const url=`https://${item.address}:${item.port}`,probed=await api('/join/probe',{url});
  if(await fingerprintTag(probed.fingerprint)!==item.fingerprint8)throw new Error(t('devices.connect.mismatch'));
  const shared=sharedLocal();
  const name=$('#join-name').value.trim();
  await api('/join/start',{url,fingerprint:probed.fingerprint,name,shared});
  if(name)markNamed();
  ui.discovery={state:'idle',found:[],selected:null};
  ui.shareChoice=null;      // 보낸 뒤에는 다음 참가를 위해 미선택으로 돌아간다
  await refreshDevices();
}
const IDLE_PHASES=['idle','rejected','expired','failed','removed'];
export async function refreshDevices() {
  const [join,shared,devices,paths,setup]=await Promise.all([
    api('/join'),api('/shared-hardware').catch(()=>({hardware:[],candidates:[]})),api('/devices').catch(()=>({devices:[]})),
    api('/network/paths').catch(()=>null),      // 공개 주소에서는 막혀 있어 null이다
    api('/join/candidates').catch(()=>null),      // 원클릭 설정의 주소 후보(공개 주소에서는 막혀 있어 null이라 버튼을 보이지 않는다)
  ]);
  showNetworkPaths(paths);
  ui.homeDevices=join;      // 홈의 준비 상태 줄이 같은 값을 쓴다
  const joined=join.client?.phase==='joined';
  ui.joinPhase=join.client?.phase;
  const role=deviceRole({host:join.host,client:join.client,resources:ui.state?.resources,chosen:ui.devicesChosen});
  const vis=deviceVisibility({role,editingName:ui.editingName===true,publicOrigin:ui.publicOrigin===true});
  const nodeName=ui.state?.observation?.node?.name||'',defaultName=defaultDeviceName(ui.state?.platform?.os);
  const nameView={name:nodeName,named:named(),defaultName,readOnly:ui.publicOrigin===true};
  if(role==='participant'&&IDLE_PHASES.includes(join.client?.phase)&&(ui.discovery?.state??'idle')==='idle'){
    ui.discovery={state:'loading',found:[],selected:null};
    runDiscovery();      // 기다리지 않는다: 끝나면 화면을 다시 그린다
  }
  // 숨긴 쪽도 그려 두되, 주관 기기의 수동 합류는 고급 접기에서만 연다.
  const discovery=role==='host' && (!ui.discovery || ui.discovery.state==='idle') ? {state:'done',found:[],selected:null} : ui.discovery;
  const client=renderClient(join.client,{discovery,...nameView});
  const host=joined?'':renderHost(join.host,shared,Date.now(),devices.devices,setup,nameView,ui.publicOrigin===true);
  const show=(selector,on)=>{
    const el=$(selector);
    if(el)el.hidden=!on;
  };
  show('#devices-choice',vis.choice||vis.note);
  show('#devices-identity',vis.identity);
  show('#devices-reservations',vis.reservations);
  show('#devices-client-wrap',vis.client);
  const clientWrap=$('#devices-client-wrap');
  clientWrap.querySelector('summary').hidden=!vis.manualClient;
  if(clientWrap.dataset.manual!==String(vis.manualClient)){clientWrap.open=!vis.manualClient;clientWrap.dataset.manual=String(vis.manualClient);}
  show('#devices-host',vis.host);
  show('#advanced-observation',vis.observation);
  $('#devices-lead').textContent=deviceLead({role});
  const choiceHtml=vis.note?renderPublicNote():renderChoice();
  if(vis.choice||vis.note)paint($('#devices-choice'),choiceHtml);
  const folds=$('[data-adv="resource-host"]');
  if(folds)folds.hidden=ui.publicOrigin===true;      // 예약 주관 설정은 외부 주소에서 바꿀 수 없다
  // 고급 설정을 열고 닫는 것만으로는 다시 그리지 않는다(입력 중인 값이 지워지지 않게 open 속성은 비교에서 뺀다).
  const same=html=>html.replace(/(<details class="advanced-fold[^>]*?) open(?=[ >])/g,'$1');
  if(same(client)!==ui.shownClient){
    $('#devices-client').innerHTML=client;
    ui.shownClient=same(client);
    if(ui.deviceName!==undefined&&$('#join-name')&&$('#join-name').type!=='hidden')$('#join-name').value=ui.deviceName;      // 다시 그려도 쓰던 이름은 남긴다
    for(const box of document.querySelectorAll('[data-share-local]')){
      if(ui.shareChoice?.has(box.dataset.shareLocal))box.checked=ui.shareChoice.get(box.dataset.shareLocal);      // 사용자가 바꾼 체크는 다시 그려도 남긴다
    }
  }
  if(same(host)!==ui.shownHost){
    $('#devices-host').innerHTML=host;
    ui.shownHost=same(host);
  }
  // The host panel comes first on a host device; a device that is joining or has joined shows its own status first.
  const clientFirst=['waiting','joining','unjoining','joined','rejected','expired','failed','removed'].includes(join.client?.phase);
  $('#devices-client-wrap').style.order=clientFirst?'0':'2';
  $('#devices-host').style.order='1';
}
