import { setDisabledProviders, providerDisabled, providerNote } from './shared/labels.js';
import { createRefreshGate } from './lib/refresh-gate.js';
import { newVersionAvailable } from './shared/run-status.js';
import { showNewVersion } from './lib/new-version.js';
import { createRefreshController } from './controllers/refresh.js';
import { renderQuietTopbar } from './views/quiet-topbar.js';
import { snapshotDecisions } from './controllers/decision-snapshot.js';
import { authIdentity } from './shared/auth-identity.js';
import { authenticateBrowser } from './shared/browser-auth.js';
// 화면 생명주기: 화면 전환, 상태 갱신, 이벤트 스트림, 시작, 종료 표시.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { $ } from './shared/format.js';
import { loadProjectLive, renderAttention, renderGoals } from './views/project.js';
import { loadReleases, refreshTimetable } from './views/timetable.js';
import { api, toast } from './shared/api.js';
import { refreshDevices, resetDiscovery } from './views/devices.js';
import { refreshExternal, showLogin } from './views/login.js';

import {
  refreshConnections,
  refreshDetect,
  renderAdapters,
  renderSessions,
  sessionEditStatus,
  updateRegistrationStatus,
  updateSessionOptions
} from './views/sessions.js';
import { renderObservation } from './views/observation.js';
import { addCriterion } from './views/run.js';
import { openQuick } from './views/quick.js';
import { refreshPush, updateBadge } from './views/push.js';
import { refreshMaintenance } from './views/maintenance.js';
import { refreshAccess } from './views/access.js';
import { openFromHash } from './views/sheet.js';
import { openIntakeFromHash, renderIntakeView } from './views/intake-page.js';
import { loadActivity, openActivityFromHash, renderActivityView } from './views/activity-page.js';
import { projectChatSignal, resetChatFilter } from './views/project-chat.js';
import { progressSignal } from './views/progress-live.js';
import { liveSignal, refreshLive } from './views/live.js';
import { validateManual } from './views/manual.js';
import { invalidateRelayReview } from './views/relay-decisions.js';
import { renderHome } from './views/home.js';
import { syncIdeShell } from './views/ui-layout.js';
import { syncWorkStatus } from './views/sync-work-status.js';
import { ui } from './ui.js';
import { provide } from './lib/bus.js';
import { drafts } from './lib/drafts.js';
import { routeProjectHash } from './lib/project-hash.js';
import { restoreAfterSwitch } from './views/language-toggle.js';
import { t } from './i18n/index.js';
export function view(name) {
  if(ui.currentView!==name)invalidateRelayReview();
  if(name!=='goals')resetChatFilter();
  ui.currentView=name;
  validateManual();
  document.querySelectorAll('.view').forEach(el=>el.hidden=el.id!==`view-${name}`);
  document.querySelectorAll('.nav').forEach(el=>{
    const current=el.dataset.view===({create:'goals',timetable:'home',intake:'goals',activity:'goals'}[name]??name);
    el.classList.toggle('active',current);
    if(current)el.setAttribute('aria-current','page');
    else el.removeAttribute('aria-current');
  });
  const crumbs={home:'common.nav.home',goals:'common.nav.projects',create:'common.crumb.newGoal',sessions:'common.nav.agents',settings:'common.nav.settings',timetable:'common.crumb.timetable',devices:'common.nav.devices',intake:'common.crumb.intake',activity:'common.crumb.activity'};
  $('#crumb-name').textContent=crumbs[name]?t(crumbs[name]):'';
  if(!['intake','activity'].includes(name)&&location.hash.startsWith('#project/'))history.replaceState(null,'',location.pathname+location.search);
  if(name==='home')renderHome();
  if(name==='goals') renderGoals();
  if(name==='intake') renderIntakeView();
  if(name==='activity') renderActivityView();
  if(name==='create')openQuick().catch(e=>toast(e.message,true));
  if(name==='timetable')refreshTimetable().catch(e=>toast(e.message,true));
  if(name==='devices'){
    resetDiscovery();      // 화면을 열 때마다 주변 주관 기기를 새로 찾는다
    refreshDevices().catch(e=>toast(e.message,true));
  }
  if(name==='settings'){
    refreshExternal().catch(()=>{});
    refreshPush().catch(()=>{});
    refreshMaintenance();
    refreshAccess().catch(()=>{});
  }
  if(name==='sessions'){
    renderSessions();
    refreshDetect().catch(()=>{});
    refreshConnections().catch(e=>toast(e.message,true));
  }
  syncIdeShell();
  renderQuietTopbar();
}
const refreshController = createRefreshController({
  identity: () => authIdentity(ui),
  load: async () => {
    const started=Date.now();
    const state = await api('/state/summary'), decisions=snapshotDecisions(state);
    ui.lastLoadMs=Date.now()-started;      // 응답이 느리면 다음 읽기 간격을 그만큼 늘린다(서버를 계속 붙잡지 않는다)
    return {state,decisions};
  },
  apply: ({state,decisions}) => { ui.apiIssue=false; applyRefresh(state,decisions); },
  failed: () => { ui.apiIssue=true; $('#connection-status').textContent=t('common.connection.check'); renderHome(); renderGoals(); syncWorkStatus(); }
});
export const refresh = () => refreshController.refresh();
provide({ refresh, view });      // 화면 모듈은 lib/bus.js로 이 둘을 부른다(core.js를 import하지 않는다)
function applyRefresh(state,decisions) {
  ui.state=state;
  setDisabledProviders(state.disabledProviders);
  const experimental=globalThis.document?.querySelector?.('#connect-provider option[value="antigravity"]');
  if(experimental){experimental.disabled=providerDisabled('antigravity');experimental.textContent=`Antigravity${providerNote('antigravity')}`;}
  if(state.serverBuild){ui.serverBuild??=state.serverBuild;showNewVersion(newVersionAvailable(ui.serverBuild,state.serverBuild),{label:t('settings.page.newVersion'),reload:()=>location.reload()});}      // 서버가 새로 배포되면 위쪽에 알림(눌러야 새로고침한다)
  validateManual();
  ui.stateAt=Date.now();      // 홈의 경과 시간은 이 시각부터 흐른 만큼 늘려 보인다
  ui.decisionsFailed=decisions.failed;
  ui.decisions=decisions.decisions;
  updateBadge(ui.decisions.counts.here);
  if(!ui.pushLoaded){
    ui.pushLoaded=true;
    refreshPush().catch(()=>{}).finally(()=>renderAttention());      // 구독 확인 실패도 대체 알림 경로를 다시 그린다
  }
  renderAttention();
  renderHome();
  renderGoals();
  renderIntakeView();
  if(ui.currentView==='goals'){
    loadProjectLive();
    refreshLive();      // 목표 화면의 대화 창
  }      // 프로젝트 화면의 현황 카드도 상태를 읽을 때마다 최근 활동을 새로 읽는다
  if(ui.currentView==='activity')loadActivity();      // 현황창은 열려 있는 동안 상태를 읽을 때마다(10초) 목록도 새로 읽는다
  renderSessions();
  renderAdapters();
  renderObservation();
  updateSessionOptions();
  if($('#session-edit-dialog').open)sessionEditStatus();
  if(ui.state.lifecycle==='running'&&(ui.programStopped||ui.programExiting)) {
    ui.programStopped=false;
    ui.programExiting=false;
    $('#program-exit').disabled=false;
    connectEvents();
  }
  $('#connection-status').textContent=ui.state.lifecycle==='draining'?t('common.connection.draining'):t('common.connection.local');
  if(ui.state.lifecycle==='draining') {
    ui.programExiting=true;
  }
  if(!$('#mailbox-cwd').value) $('#mailbox-cwd').value=ui.state.defaultCwd;
  if(!$('#connect-cwd').value) $('#connect-cwd').value=ui.state.defaultCwd;
  updateRegistrationStatus();
  // 반납 확인 대기는 시간표 응답이 오면 결정 패널과 홈에 더한다(화면을 먼저 그리고 기다리지 않는다).
  // 시간표 응답이 이전과 같으면 다시 그리지 않는다: 상태를 읽을 때마다 목표 화면을 두 번 그려 대화·삭제 확인 요청이 두 번씩 나갔다(D44).
  const releaseBefore=JSON.stringify([ui.releaseWaits,ui.openReservations]);
  loadReleases().then(fresh=>{
    if(!fresh||!ui.state)return;
    if(JSON.stringify([ui.releaseWaits,ui.openReservations])===releaseBefore){      // 반납·예약 상태가 그대로면 결정함과 목표 화면은 이미 맞다. 홈의 시간표만 새 응답으로 그린다
      renderHome();
      return;
    }
    renderAttention();
    renderHome();
    if(ui.currentView==='goals')renderGoals();
  }).catch(()=>{});
  syncIdeShell();
  renderQuietTopbar();
}
const refreshGate=createRefreshGate({isHidden:()=>document.hidden,run:()=>refresh().catch(()=>{})});
document.addEventListener('visibilitychange',()=>{refreshGate.visible();});      // 가려진 동안 밀린 갱신은 다시 보일 때 한 번만 읽는다
export function refreshSoon() {
  if(!refreshGate.allow())return;      // 가려진 탭은 서버 이벤트마다 요약(약 1MB)을 다시 읽지 않는다
  clearTimeout(ui.refreshTimer);
  ui.refreshTimer=setTimeout(()=>refresh().catch(e=>toast(e.message,true)),Math.min(10000,Math.max(100,Math.round((ui.lastLoadMs||0)*2))));      // 간격 = 직전 응답 시간의 2배(최소 0.1초, 최대 10초)
}
export function connectEvents(){
  ui.eventSource?.close();
  ui.eventSource=new EventSource(`/api/events?after=${ui.state.cursor??ui.state.events.at(-1)?.seq??0}`);
  ui.eventSource.onopen=()=>{ui.sseIssue=false;renderHome();renderGoals();syncWorkStatus();};
  ui.eventSource.onmessage=event=>{
    const message=JSON.parse(event.data);
    if(message.kind==='delivery.event'){      // 현황창의 실시간 대화 신호(본문 없음): 전체 새로고침 없이 그 전달의 새 항목만 읽는다
      liveSignal(message);
      projectChatSignal(message);
      progressSignal();
      return;
    }
    if(message.kind==='program.draining'){ui.programExiting=true;syncWorkStatus();}
    if(message.kind==='program.stopped')showStopped();
    else refreshSoon();
  };
  ui.eventSource.onerror=()=>{
    ui.sseIssue=true;renderHome();renderGoals();syncWorkStatus();
    if(ui.programExiting)showStopped(false);
  else $('#connection-status').textContent=t('common.connection.retrying');
  };
}
// 프로젝트 주소(#project/<id>)로 들어오면 그 프로젝트 화면을, 없는 프로젝트면 홈을 연다.
export const openProjectFromHash = () => routeProjectHash({
  hash: location.hash, projects: ui.state?.projects,
  open: id => { ui.selectedProject = id;ui.selectedRun = null;ui.remoteOnly = false;view('goals'); },
  home: () => { history.replaceState(null, '', location.pathname + location.search);view('home'); }
});
export async function init() {
  invalidateRelayReview();
  const authentication = ++ui.authGeneration;
  document.querySelector('#activity-details')?.replaceChildren();
  document.querySelector('#project-memory')?.replaceChildren();      // No old project's body or one-time key survives reauthentication.
  refreshController.invalidate();
  validateManual();
  try {
    const fragment=new URLSearchParams(location.hash.slice(1)), token=fragment.get('bootstrap');
    if(token)history.replaceState(null,'',location.pathname);
    const response=await authenticateBrowser({api,location,token,isCurrent:()=>authentication===ui.authGeneration});
    if(authentication!==ui.authGeneration)return;
    if(ui.setupDraftScope && ui.setupDraftScope!==response.draftScope) drafts.clear();
    ui.csrf=response.csrf;
    const firstScope=!ui.setupDraftScope;
    ui.setupDraftScope=response.draftScope || null;
    if(firstScope && ui.setupDraftScope)document.dispatchEvent(new CustomEvent('setup-draft-scope'));      // 화면이 먼저 그려졌으면 저장해 둔 초안(폴더·총괄·모델)을 이제 다시 읽는다
    $('#workspace').hidden=false;
    const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname);      // 프로그램 종료는 이 기기에서만 쓴다(외부 주소에서는 서버도 막는다)
    ui.publicOrigin=!local;      // 외부 주소로 연 화면: 기기 역할·이름·예약 주관 설정은 그 기기 앞에서만 바꾼다(서버도 막는다)
    $('#program-exit').hidden=!local;
    $('#program-card').hidden=!local;
    await refresh();
    if(authentication!==ui.authGeneration)return;
    openProjectFromHash()||openIntakeFromHash()||openActivityFromHash();      // 프로젝트 주소를 먼저 본다: 접수·활동 쪽이 화면을 바꾸면 해시가 지워진다
    openFromHash();      // 푸시 알림을 눌러 열었다면(#decision=<id>) 결정함을 연다
    addCriterion();
    restoreAfterSwitch(view).catch(()=>{});      // 언어를 바꾼 직후면 쓰던 화면과 입력을 되돌린다
    refreshConnections().catch(e=>toast(e.message,true));
    connectEvents();
    setInterval(
      ()=>{
        if(refreshGate.allow())refresh().catch(()=>{
          if(ui.programExiting)showStopped(false);
      else $('#connection-status').textContent=t('common.connection.check');
        });
      },
      10000
    );
  }catch(e){
    if(authentication!==ui.authGeneration)return;
    $('#workspace').hidden=true;
    renderQuietTopbar();
    $('#login').hidden=false;
    $('#login-title').textContent=e.status===401
    ?t('settings.page.connectLocal')
    :t('settings.page.checkServer');
    $('#login-message').textContent=e.status===401?e.message:t('settings.page.reloadHint', e.message);
    if(e.status!==401)showRetry();
    $('#connection-status').textContent=e.status===401
    ?t('settings.page.signInNeeded')
    :t('common.connection.check');
    if(e.status===401)showLogin().catch(()=>{});
  }
}
// 오류 화면에는 다음 행동 버튼을 둔다: 새로 고침, 그리고 공개 주소에 http로 열렸다면 https 주소 링크.
export function showRetry(){
  $('#login-actions').hidden=false;
  const insecure=location.protocol==='http:'&&!['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  $('#https-link').hidden=!insecure;
  if(insecure)$('#https-link').href=`https://${location.host}${location.pathname}`;
}
export function showStopped(confirmed=true){
  ui.programStopped=true;
  ui.eventSource?.close();
  clearTimeout(ui.refreshTimer);
  $('#connection-status').textContent=confirmed?t('settings.page.stopped'):t('settings.page.stopRequested');
  $('#program-exit').disabled=true;
  ui.stopConfirmed=confirmed;
  syncWorkStatus();
}
