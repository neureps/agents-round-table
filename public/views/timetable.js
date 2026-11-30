import { authIdentity } from '../shared/auth-identity.js';
// 시간표 화면 갱신.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { api } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { applyPositions, fromEpoch, hardwareOptions, renderTimetable, renderTimetableNow, timetableNotice, timetableNow } from './render-timetable.js';
import { openReservations, releaseWaits } from './render-releases.js';
import { ui } from '../ui.js';
import { t } from '../i18n/index.js';
// ---- 시간표와 참여 기기 화면 ------------------------------------------------------------
// 반납 확인 대기와 열린 예약 수를 읽는다. 결정 패널·홈 카드·시간표에서 쓴다. 주관·참여 기기가 아니면 읽지 않는다.
let releaseSeq=0;
export async function loadReleases() {
  const seq=++releaseSeq,auth=authIdentity(ui);
  let timetable=null;
  if(['local-ready','remote-ready'].includes(ui.state?.resources?.phase)){
    try{
      timetable=await api('/timetable');
    }catch{}
  }
  if(seq!==releaseSeq||auth!==authIdentity(ui))return false;      // 더 새로운 읽기가 이미 시작됐다
  ui.homeTimetable=timetable;      // 홈의 통합 시간표가 같은 응답을 쓴다
  ui.releaseWaits=releaseWaits(timetable);
  ui.openReservations=openReservations(timetable);
  document.body.dataset.reservations=ui.openReservations?'open':'none';
  return true;
}
export async function refreshTimetable() {
  ui.timetableView=await api('/timetable');
  const view=ui.timetableView,readOnly=view.readOnly;
  $('#timetable-notice').textContent=timetableNotice();
  $('#timetable-role').textContent=readOnly?t('devices.tt.roleReadOnly'):t('devices.tt.roleHost');
  document.querySelectorAll('[data-range]').forEach(b=>b.classList.toggle('active',b.dataset.range===ui.timetableRange));
  $('#block-form-card').hidden=readOnly;
  $('#timetable-settings').hidden=readOnly;
  $('#advanced-timetable').hidden=readOnly;
  if(!readOnly){
    const select=$('#block-resource'),previous=select.value;
    select.innerHTML=hardwareOptions(view);
    if([...select.options].some(o=>o.value===previous))select.value=previous;
    if(!$('#block-start').value) {
      const start=Math.ceil((Date.now()+30*60000)/(15*60000))*15*60000;
      $('#block-start').value=fromEpoch(start);
      $('#block-end').value=fromEpoch(start+2*3600000);
    }
    const editing=document.activeElement?.closest?.('#timetable-settings-form');
    if(!editing) {
      $('#setting-memory').value=(view.settings.memoryBytes/1073741824).toString();
      $('#setting-utilization').value=String(view.settings.utilizationPercent);
      $('#setting-late').value=String(view.settings.lateStartMs/60000);
      $('#setting-confirm').value=String(view.settings.confirmMs/60000);
      $('#setting-asks').value=String(view.settings.confirmMaxAsks);
      $('#setting-gap').value=String(view.settings.confirmGapMs/60000);
    }
  }
  const open=new Set((ui.state?.runs||[]).filter(r=>!['completed','cancelled','limit_reached'].includes(r.status)).map(r=>r.id));
  $('#timetable-now').innerHTML=renderTimetableNow(timetableNow(view,view.now,{mineTaskIds:open}));
  const html=renderTimetable(view,{range:ui.timetableRange,readOnly});
  if(html!==ui.shownTimetable){
    $('#timetable-body').innerHTML=html;
    ui.shownTimetable=html;
    applyPositions($('#timetable-body'));
  }
}
