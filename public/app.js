import { flashAttachConfirm } from './views/attachments.js';
import { setModelFieldValue } from './views/model-field.js';
import { sessionDialogMode, quickAgentRequest } from './views/render-agents.js';
import { workDecisions } from './views/work-summary.js';
import { ui } from './ui.js';
import { $, esc } from './shared/format.js';

import {
  browseFolder,
  configureSessions,
  connectionInput,
  diagnoseConnection,
  editSessionConnection,
  invalidateReadiness,
  refreshDetect,
  registration,
  showDetect,
  sessionConnection,
  sessionEditReason,
  sessionEditStatus,
  sessionProviderStatus,
  updateRegistrationStatus,
  updateSessionOptions
} from './views/sessions.js';
import { api, copyText, safe, toast } from './shared/api.js';
import { init, refresh, view, openProjectFromHash } from './core.js';
import { refreshTimetable } from './views/timetable.js';
import { markNamed, refreshDevices, sharedLocal } from './views/devices.js';
import { devicesClicks } from './views/devices-actions.js';
import { timetableClicks } from './views/timetable-actions.js';
import { agentClicks } from './views/agent-actions.js';
import { goalClicks } from './views/goal-actions.js';
import { toEpoch } from './views/render-timetable.js';
import { autopilotAction, quietModeAction, answerDecision, currentJournal, intakeCheck, openIntake, openJournal, renderAttention, renderGoals, submitIntake } from './views/project.js';
import { toggleQuietTopbar } from './views/quiet-topbar.js';
import './views/autonomy-policy.js';
import './views/quiet-record.js';
import './views/access-offer.js';
import { currentWorkStatus } from './views/sync-work-status.js';
import { openResumeScreen } from './views/resume-navigation.js';
import { answerSetup, setupFolderChip, setupManagedFolder, setupInput, setupRoleInput, setupRoleChange, setupWorkMode } from './views/intake-setup.js';
import { configureRun, criterionFields, readCriteria, renderRun, updateTaskMode } from './views/run.js';
import { shares } from './views/observation.js';
import { refreshExternal } from './views/login.js';
import { quickChoice, quickFolderInput, quickModelInput, quickInput, showQuick, startQuick, startSpecGoal } from './views/quick.js';
import { homeAction, homeInput, startHomeQuick } from './views/home.js';
import { createPeerRevoke } from './controllers/peer-revoke.js';
import { disablePush, enablePush, testPush } from './views/push.js';
import { closeSheet, openFromHash, openSheet, toggleSheet } from './views/sheet.js';
import { openIntakeFromHash } from './views/intake-page.js';
import { openActivityFromHash } from './views/activity-page.js';
import { configureTerminal, syncTerminal } from './views/terminal.js';
import { terminalAction } from './views/render-terminal.js';
import { summaryAbandoned } from './views/render-roles.js';
import { configureManual, openManual } from './views/manual.js';
import { openConfirmedManual } from './controllers/confirm-navigation.js';
import { attachDismiss, attachFileList, attachFiles, attachPath, attachPendingRemove, attachRemove, attachRefresh } from './views/attachments.js';
import { closedAdvanced, openAdvanced, rememberFolds } from './shared/format.js';
import { applyLayout, applyTheme, readLayout, readTheme, setupLayoutEvents } from './views/ui-layout.js';
import { t, applyStaticText, currentLocale, chosenLocale, chooseLocale } from './i18n/index.js';
import { setupLanguageToggle } from './views/language-toggle.js';
applyStaticText();      // index.html의 고정 문구를 화면 언어로(한국어는 그대로)
setupLanguageToggle();

configureManual({ refresh });
configureRun({ renderGoals, updateSessionOptions, redraw:renderRun, syncActions:syncTerminal });
configureSessions({ refresh, syncActions:syncTerminal });
configureTerminal({ document, api, refresh, toast, businessDisabled:button=>{
  const id=button.dataset.reconnect ?? button.dataset.terminalOpen ?? button.dataset.terminalRelease;
  const session=ui.state?.sessions.find(s=>s.id===id);if(!session)return true;
  if(button.dataset.seatReconnect!==undefined)return ui.remoteOnly===true || session.transport!=='managed' || session.state!=='disconnected'
    || (ui.state.deliveries||[]).some(d=>d.sessionId===id && d.status==='uncertain');
  if(button.dataset.reconnect!==undefined)return session.state==='working'
    || (session.state==='unknown'&&!summaryAbandoned(session,ui.state.deliveries));
  const action=terminalAction(session,{os:ui.state.platform?.os,publicOrigin:ui.publicOrigin===true,deliveries:ui.state.deliveries||[]});
  return action!==(button.dataset.terminalOpen!==undefined?'open':'release');
} });

$('#session-edit-connection').addEventListener('change',editSessionConnection);
$('#quick-text').addEventListener('input',quickInput);
$('#quick-command').addEventListener('input',quickInput);
$('#home-quick-text').addEventListener('input',homeInput);
updateTaskMode();
// 고급 설정 접기: 사용자가 연 것은 화면을 다시 그려도 열려 있게 키로 기억한다.
document.addEventListener('toggle',event=>{
  const key=event.target.dataset?.adv;
  if(key===undefined)return;
  if(event.target.open){
    openAdvanced.add(key);
    closedAdvanced.delete(key);
  }else{
    openAdvanced.delete(key);
    closedAdvanced.add(key);
  }
  if(key.startsWith('card-'))rememberFolds();
},true);

// 좁은 화면(720px 이하)에서 사이드바는 접히는 메뉴다. ☰로 열고, 메뉴 항목·바깥 영역·Esc로 닫는다.
const setMenu=open=>{
  document.body.classList.toggle('menu-open',open);
  $('#menu-toggle').setAttribute('aria-expanded',String(open));
  $('#menu-toggle').setAttribute('aria-label',open?t('common.menu.close'):t('common.menu.open'));
};
const languageChoice=$('#language-choice');      // 설정의 화면 언어(고르면 화면을 다시 연다)
if(languageChoice){languageChoice.value=chosenLocale();languageChoice.addEventListener('change',()=>chooseLocale(languageChoice.value));}
$('#menu-toggle').addEventListener('click',()=>setMenu(!document.body.classList.contains('menu-open')));
document.addEventListener('click',event=>{
  if(event.target.closest('.nav')||event.target===document.body)setMenu(false);
});
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'){
    if(document.querySelector('dialog[open]'))return;      // 대화상자가 떠 있으면 대화상자만 닫힌다(뒤의 결정함을 닫지 않는다, D25)
    setMenu(false);
    closeSheet();
  }
});
// 시트 바깥(배경)이나 닫기 버튼을 누르면 닫는다. 카드 안의 버튼은 그대로 동작한다.
document.addEventListener('click',event=>{
  if(event.target.closest('[data-sheet-close]'))closeSheet();
});
// 푸시 알림을 눌러 열린 주소(/#decision=<id>): 로그인 뒤 화면이 그려지면 시트를 연다.
window.addEventListener('hashchange',()=>{if(ui.state){openProjectFromHash()||openIntakeFromHash()||openActivityFromHash();openFromHash();}});
window.matchMedia('(min-width:721px)').addEventListener('change',()=>setMenu(false));

$('#journal-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(async()=>{
    const button=event.submitter;
    button.disabled=true;
    try{
      await api(
        `/projects/${ui.journalTarget.projectId}/journal${ui.journalTarget.id?'/'+ui.journalTarget.id:''}`,
        {revision:ui.journalTarget.revision,title:$('#journal-title').value,status:$('#journal-status').value,notes:$('#journal-notes').value}
      );
      $('#journal-dialog').close();
      await refresh();
    }finally{
      button.disabled=false;
    }
  });
});

setInterval(()=>{
  if(!ui.state||document.hidden)return;
  if(ui.currentView==='timetable')refreshTimetable().catch(()=>{});
  if(ui.currentView==='devices'){
    const waiting=['waiting','joining'].includes(ui.joinPhase);
    (waiting?api('/join/poll',{}).catch(()=>{}):Promise.resolve()).then(()=>refreshDevices()).catch(()=>{});
  }
},3000);
const revokePeer = createPeerRevoke({ peers: () => ui.state?.observation?.peers || [], api, refresh, toast });
document.addEventListener('click',event=>safe(async()=>{
  const el=event.target.closest('button');
  if(!el)return;
  if(el.id==='home-quick-start'){
    await startHomeQuick();
    return;
  }
  if(homeAction(el))return;
  if(el.dataset.revokePeer!==undefined){
    await revokePeer(el.dataset.revokePeer);
    return;
  }
  if(el.id==='decision-bell'){
    toggleSheet();
    return;
  }
  if(el.id==='quiet-topbar'){
    await toggleQuietTopbar(refresh);
    return;
  }
  if(el.dataset.openDecisions!==undefined){
    openSheet();
    return;
  }
  if(el.id==='decisions-retry'){
    await refresh();
    return;
  }
  if(el.dataset.setupStart!==undefined){
    await answerSetup(el);
    return;
  }
  if(el.dataset.nextAccess!==undefined){      // 회신의 「다음 할 일」에서 허용된 접근 카드를 연다
    const details=document.getElementById('work-details');
    if(details)details.open=true;
    const fold=document.querySelector('#access-card details.card-fold');
    if(fold){
      fold.open=true;
      fold.scrollIntoView({block:'start'});
    }
    return;
  }
  if(el.dataset.fillModel!==undefined){      // 「현재 설정: 모델」 칩: 가까운 모델 칸에 그 이름을 넣는다
    let box=el.parentElement;
    while(box&&!box.querySelector('[data-model-field]'))box=box.parentElement;
    const field=box?.querySelector('[data-model-field]');
    if(field)setModelFieldValue(field,el.dataset.fillModel);
    return;
  }
  if(el.dataset.quietMode){
    await quietModeAction(el);
    return;
  }
  if(el.dataset.autoAction){
    await autopilotAction(el);
    return;
  }
  if(el.dataset.setupManaged!==undefined){
    await setupManagedFolder(el);
    return;
  }
  if(el.dataset.setupFolder!==undefined){
    setupFolderChip(el);
    return;
  }
  if(el.dataset.decision!==undefined){
    await answerDecision(el);
    return;
  }
  if(el.id==='quick-start'){
    await startQuick();
    return;
  }
  if(quickChoice(el))return;
  if(el.dataset.attachRefresh){
    await attachRefresh(el.dataset.attachRefresh);
    return;
  }
  if(el.dataset.attachPathAdd){
    await attachPath(el);
    return;
  }
  if(el.dataset.attachRemove){
    await attachRemove(el.dataset.attachRemove);
    return;
  }
  if(el.dataset.attachPendingRemove){
    attachPendingRemove(el.dataset.attachPendingRemove);
    return;
  }
  if(el.dataset.attachDismiss!==undefined){
    await attachDismiss(el.dataset.attachDismiss);
    return;
  }
  if(el.dataset.setupWorkmode){      // 접수 setup의 작업 방식 선택
    setupWorkMode(el);
    return;
  }
  if(el.dataset.specGoal!==undefined){
    await startSpecGoal(el);
    return;
  }
  if(el.dataset.quick){
    // 이 에이전트 사용: 최근 폴더·고른 역할·자동 이름으로 바로 만든다. 모델은 부르지 않고 연결은 첫 목표에서 확인한다.
    el.disabled=true;
    try{
      const role=ui.quickRole;
      const session=await api('/agents/quick',quickAgentRequest(el.dataset.quick,role));
      const rule={reviewer:t('labels.agent.ruleReviewer'),actor:t('labels.agent.ruleActor')}[role]||'';
      toast(t('settings.app.quickCreated', session.name, rule));
      ui.selectedProject=null;
      ui.selectedRun=null;
      await refresh();
      view('goals');
    }finally{
      el.disabled=false;
    }
    return;
  }
  if(el.dataset.quickRole){
    ui.quickRole=el.dataset.quickRole;
    showDetect();
    return;
  }
  if(el.dataset.copyCommand){
    await copyText(el.dataset.copyCommand);
    toast(t('settings.copy.run'));
    return;
  }
  if(el.id==='refresh-detect'){
    await refreshDetect(true);
    return;
  }
  if(await timetableClicks.handle(el))return;      // 시간표 화면의 버튼(views/timetable-actions.js)
  if(await devicesClicks.handle(el))return;      // 참여 기기 화면의 버튼(views/devices-actions.js)
}));
document.addEventListener('submit',event=>{
  const form=event.target;
  if(form.id==='block-form'){
    event.preventDefault();
    safe(async()=>{
      const startAt=toEpoch($('#block-start').value,Date.now());
      const result=await api(
        '/timetable/blocks',
        {resourceId:$('#block-resource').value,startAt,endAt:toEpoch($('#block-end').value,startAt+1),purpose:$('#block-purpose').value}
      );
      $('#block-status').textContent=result.warnings.length?t('settings.app.blockWarned'):t('settings.app.blockSaved');
      $('#block-purpose').value='';
      await refreshTimetable();
    });
  }
  else if(form.id==='timetable-settings-form'){
    event.preventDefault();
    safe(async()=>{
      await api(
        '/timetable/settings',
        {
          memoryBytes:Math.round(Number($('#setting-memory').value)*1073741824),
          utilizationPercent:Number($('#setting-utilization').value),
          lateStartMs:Math.round(Number($('#setting-late').value)*60000),
          confirmMs:Math.round(Number($('#setting-confirm').value)*60000),
          confirmMaxAsks:Number($('#setting-asks').value),
          confirmGapMs:Math.round(Number($('#setting-gap').value)*60000)
        }
      );
      toast(t('settings.app.limitsSaved'));
      await refreshTimetable();
    });
  }
  else if(form.id==='join-server-form'){
    event.preventDefault();
    safe(async()=>{
      await api('/join/server',{host:$('#join-server-host').value,certPath:$('#join-server-cert').value,keyPath:$('#join-server-key').value});
      toast(t('settings.app.serverOn'));
      await refreshDevices();
    });
  }
  else if(form.dataset.devicesName!==undefined){
    event.preventDefault();      // 이 기기 이름은 한 번만 묻는다(기본 "이 Mac"/"이 PC")
    safe(async()=>{
      const name=$('#device-name-input').value.trim();
      if(name)await api('/peers/rename',{name});
      markNamed();
      await refresh();
      await refreshDevices();
    });
  }
  else if(form.id==='join-client-form'){
    event.preventDefault();
    safe(async()=>{
      const shared=sharedLocal();
      await api('/join/start',{url:$('#join-url').value,fingerprint:$('#join-fingerprint').value,name:$('#join-name').value,shared});
      if($('#join-name').value.trim())markNamed();
      ui.shareChoice=null;
      await refreshDevices();
    });
  }
});
document.addEventListener('input',event=>{
  if(event.target.dataset?.setupField)setupInput(event.target);      // 결정함 setup 카드의 값을 고르는 대로 시작 버튼을 켠다
  if(event.target.dataset?.setupRoleField==='model')setupRoleInput(event.target);
  if(event.target.id==='qs-folder-input')quickFolderInput(event.target);
  if(event.target.dataset?.qsModelInput)quickModelInput(event.target);
  if(event.target.id==='join-name')ui.deviceName=event.target.value;      // 목록이 다시 그려져도 쓰던 이름을 남긴다
});
document.addEventListener('dragover',event=>{ if(event.target.closest?.('[data-attach-drop]')) event.preventDefault(); });
document.addEventListener('drop',event=>{
  const box=event.target.closest?.('[data-attach-drop]'); if(!box)return; event.preventDefault();
  if(ui.homeBusy || ui.intakeSending || !event.dataTransfer?.files?.length)return;
  if(!box.querySelector('[data-attach-confirm]')?.checked){toast(t('settings.app.consentFirst',t('attach.consent')),true);flashAttachConfirm(box);return;}
  const projectId=ui.intakeProject, files=[...event.dataTransfer.files], scope=box.dataset.attachDrop;
  safe(()=>attachFileList(files,scope,projectId));
});
document.addEventListener('change',event=>{
  if(event.target.id==='node-filter'){ ui.nodeFilter=event.target.value; ui.selectedProject=null; ui.selectedRun=null; renderGoals(); return; }
  if(event.target.dataset?.setupField)setupInput(event.target);
  if(event.target.dataset?.setupRole)setupRoleChange(event.target);
  if(event.target.dataset?.attachFile)safe(()=>attachFiles(event.target));      // 접수 첨부 파일 선택      // 접수 setup의 실행·리뷰 칸
  const own=event.target.closest?.('[data-share-local]');
  if(own){
    (ui.shareChoice??=new Map()).set(own.dataset.shareLocal,own.checked);      // 목록이 다시 그려져도 사용자가 바꾼 공유 선택을 남긴다
    return;
  }
  const box=event.target.closest?.('[data-share]');
  if(!box)return;
  safe(async()=>{
    try{
      await api('/shared-hardware',{resourceId:box.dataset.share,shared:box.checked});
    }catch(error){
      box.checked=!box.checked;
      throw error;
    }
    await refreshDevices();
  });
});

setInterval(
  ()=>{
    for(const el of document.querySelectorAll('[data-intake-elapsed]')) {
      const sec=Math.max(0,Math.floor((Date.now()-Number(el.dataset.intakeElapsed))/1000));
      el.textContent=t('settings.elapsed.long',Math.floor(sec/60),String(sec%60).padStart(2,'0'));
    }
    for(const el of document.querySelectorAll('[data-quiet-elapsed]')) {      // 방해금지 대신 결정 진행 표시의 경과 시간
      const sec=Math.max(0,Math.floor((Date.now()-Number(el.dataset.since))/1000));
      el.textContent=sec<60?t('settings.elapsed.short',sec):t('settings.elapsed.long',Math.floor(sec/60),String(sec%60).padStart(2,'0'));
    }
    for(const el of document.querySelectorAll('[data-pause-elapsed]')) {
      const sec=Math.max(0,Math.floor((Date.now()-Number(el.dataset.pauseElapsed))/1000));
      el.textContent=t('settings.elapsed.long',Math.floor(sec/60),String(sec%60).padStart(2,'0'));
    }
  },
  1000
);

// Form contents are kept in the DOM while background snapshots refresh.
document.addEventListener('click',event=>safe(async()=>{
  const el=event.target.closest('button');
  if(!el)return;
  if(el.id==='go-managed'){
    $('#manual-connection').open=false;
    view('sessions');
    $('#connect-form').scrollIntoView({block:'start'});
    return;
  }
  if(el.id==='new-journal'){
    openJournal(currentJournal());
    return;
  }
  if(el.dataset.view){
    if(el.classList.contains('nav')&&el.dataset.view==='goals'){
      ui.remoteOnly=false;
      ui.selectedProject=null;
      ui.selectedRun=null;
    }
    view(el.dataset.view);
    return;
  }
  if(el.dataset.close){
    $(`#${el.dataset.close}`).close();
    return;
  }
  if(el.id==='new-project'||el.dataset.newProject!==undefined){
    await openIntake();      // 요구사항 접수 양식(WO-10c). 이름만 등록은 고급 접힘에 남아 있다
    return;
  }
  if(el.dataset.homeDecision){
    openSheet(el.dataset.homeDecision);
    return;
  }
  if(el.dataset.resumeScreen){
    await openResumeScreen({runId:el.dataset.resumeScreen,projectId:el.dataset.resumeProject,version:el.dataset.resumeVersion},
      {ui,refresh,view,status:currentWorkStatus,document,toast,scrollBy:(x,y)=>window.scrollBy(x,y)});
    return;
  }
  if(el.dataset.workDecisions){
    ui.selectedProject=el.dataset.workDecisions;
    ui.selectedRun=null;
    view('goals');
    const first=workDecisions(ui.selectedProject,ui.state.runs,ui.decisions.items)[0];
    openSheet(first?.id);
    return;
  }
  if(el.dataset.openProjectChat){
    ui.selectedProject=el.dataset.openProjectChat;ui.selectedRun=null;view('goals');
    document.querySelector('#project-chat-panel')?.scrollIntoView({block:'start'});
    return;
  }
  if(el.dataset.project){
    ui.selectedProject=el.dataset.project;
    ui.selectedRun=null;
    view('goals');
    return;
  }
  if(el.id==='back-projects'){
    ui.remoteOnly=false;
    ui.selectedProject=null;
    ui.selectedRun=null;
    renderGoals();
    return;
  }
  if(await goalClicks.handle(el))return;      // 목표 열기·일시정지·기준 줄 편집·실행 동작(views/goal-actions.js)
  if (el.dataset.manualDecision) {
    await openConfirmedManual(ui, el.dataset.manualDecision, { toast, refresh, view, closeSheet, openManual });
    return;
  }
  if(await agentClicks.handle(el))return;      // 에이전트 만들기·고치기 대화상자와 폴더 고르기(views/agent-actions.js)
  if(el.id==='push-on'){
    await enablePush();
    return;
  }
  if(el.id==='push-off'){
    await disablePush();
    return;
  }
  if(el.id==='push-test'){
    await testPush();
    return;
  }
  if(el.id==='enable-notifications') {
    if(!('Notification' in window)){
      toast(t('settings.app.screenOnly'));
      return;
    }
    const permission=await Notification.requestPermission();
    renderAttention();
    toast(permission==='granted'?t('settings.app.browserOn'):t('settings.app.browserOff'));
    return;
  }
  if(el.dataset.approvals){
    await api(`/runs/${el.dataset.runId}/approvals`,{enabled:el.dataset.approvals==='true'});
    await refresh();
    toast(el.dataset.approvals==='true'?t('settings.app.approvalsOn'):t('settings.app.approvalsOff'));
    return;
  }
  if(el.dataset.delegation) {
    await api(`/runs/${el.dataset.runId || ui.selectedRun}/delegation`,{enabled:el.dataset.delegation==='true'});
    await refresh();
    toast(t('settings.app.delegationSaved'));
    return;
  }
  if(el.id === 'copy-registration'){
    await copyText($('#registration-prompt').textContent);
    return;
  }
  if(el.dataset.copyWork){
    await copyText(t('settings.copy.readWork', ui.state.helperPath));
    return;
  }
  if(el.dataset.checkSession||el.dataset.focusConnect){
    const s=ui.state.sessions.find(s=>s.id===(el.dataset.checkSession||el.dataset.focusConnect));
    $('#connect-provider').value=s.provider;
    $('#connect-cwd').value=s.cwd;
    $('#connect-auth').value=s.authMode||'subscription';
    $('#connect-mode').value=s.mode;
    invalidateReadiness();
    view('sessions');
    if(el.dataset.checkSession)await diagnoseConnection();
    else $('#connect-form').scrollIntoView({block:'start'});
    return;
  }
  if(el.dataset.testSession){
    ui.testedSessionId=el.dataset.testSession;
    await api(`/sessions/${ui.testedSessionId}/test`,{});
    await refresh();
    return;
  }
  if(el.dataset.useSession){
    if(!ui.selectedProject||ui.selectedProject==='unassigned')throw new Error(t('settings.app.projectFirst'));
    $('#work-mode').value='general';
    updateTaskMode();
    view('create');
    $('#goal-detail').open=true;
    updateSessionOptions();
    $('#existing-session').value=el.dataset.useSession;
    updateSessionOptions();
    return;
  }
  if(el.id === 'create-tested-session'){
    if(!ui.connectionReadiness?.result.canTest||JSON.stringify(connectionInput())!==JSON.stringify(ui.connectionReadiness.input))
      throw Error(t('settings.app.checkReadiness'));
    el.disabled=true;
    let created=false;
    try{
      const s=await api('/sessions',connectionInput());
      ui.testedSessionId=s.id;
      await api(`/sessions/${s.id}/test`,{});
      created=true;
      await refresh();
    }finally{
      el.disabled=created;      // 실패하면 다시 누를 수 있게 풀고(전에는 계속 잠겨 있었다, D21), 만들었으면 같은 에이전트를 또 만들지 않게 다음 준비 상태 검사가 풀 때까지 둔다
    }
    return;
  }
  if(el.dataset.invite){
    registration(await api(`/sessions/${el.dataset.invite}/invite`,{}));
    return;
  }
  if(el.id==='refresh-discovery'){
    const data=await api('/discover',{provider:$('#mailbox-provider').value});
    $('#discovery').hidden=false;
    $('#discovery').innerHTML=`<h2>${t('settings.app.candidates', esc($('#mailbox-provider').value))}</h2>`
      + `<p>${esc(data.reason)}</p>`
      + `${
        data.sessions.map(s=>`<div class="small-value">${esc(s.name)} · ${esc(s.nativeId)}<br>${esc(s.cwd)} · ${esc(s.state)} · ${t('settings.app.receiveUnverified')}</div>`).join('')
          ||`<p>${t('settings.app.noCandidates')}</p>`
      }`;
    return;
  }
  if(el.dataset.manual){
    if (el.dataset.runId) ui.selectedRun = el.dataset.runId;      // 확인 창도 단추를 그린 목표의 것
    openManual(el.dataset.manual);      // 판단할 결과를 보이고 승인은 확인 표시 뒤에만 켠다
    return;
  }
  if(el.dataset.recover) {
    el.disabled=true;
    try{
      await api(`/deliveries/${el.dataset.recover}/recover`,{});
      toast(t('settings.app.recovered'));
      await refresh();
    }finally{
      el.disabled=false;
    }
    return;
  }
  if(el.dataset.reconcile){
    ui.reconcileTarget=el.dataset.reconcile;
    $('#reconcile-note').value='';
    $('#reconcile-dialog').showModal();
    return;
  }
  if(el.id==='probe'){
    await api('/probe',{});
    await refresh();
    toast(t('settings.app.probed'));
    return;
  }
  if(el.id==='start-run'){
    el.disabled=true;
    try {
      await api(`/runs/${ui.pendingRun.id}/resume`,{});
      ui.selectedRun=ui.pendingRun.id;
      $('#review-dialog').close();
      view('goals');
      await refresh();
    }
    finally{
      el.disabled=false;
    }
    return;
  }
}));
document.addEventListener('change',event=>{
  const el=event.target;
  if(['connect-provider','connect-auth','connect-mode','connect-cwd'].includes(el.id))invalidateReadiness();
  if(el.dataset.field==='type')criterionFields(el.closest('[data-criterion]'));
  if(el.id==='work-mode')updateTaskMode();
  if(el.id==='existing-session')updateSessionOptions();
  if(el.id==='session-provider'||el.id==='session-connection')sessionProviderStatus();
  if(el.id==='reviewer-enabled')$('#reviewer-fields').hidden=!el.checked;
  if(el.id==='nudge-enabled')$('#nudge-fields').hidden=!el.checked;
});
$('#connect-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(diagnoseConnection);
});
$('#mailbox-form').addEventListener(
  'submit',
  event=>{
    event.preventDefault();
    safe(async()=>{
      registration(await api('/mailbox',{provider:$('#mailbox-provider').value,cwd:$('#mailbox-cwd').value,interface:$('#mailbox-interface').value}));
      await refresh();
    });
  }
);
$('#connect-cwd').addEventListener('input',invalidateReadiness);
setInterval(updateRegistrationStatus,1000);
$('#folder-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(()=>browseFolder($('#folder-path').value));
});
$('#intake-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(submitIntake);
});
$('#intake-form').addEventListener('input',intakeCheck);
$('#project-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(async()=>{
    const button=event.submitter;
    button.disabled=true;
    try{
      const project=await api('/projects',{name:$('#project-name').value,...(currentLocale()==='en'?{currentLocale:'en'}:{})});
      ui.selectedProject=project.id;
      ui.selectedRun=null;
      $('#project-dialog').close();
      await refresh();
      view('goals');
    }finally{
      button.disabled=false;
    }
  });
});
$('#goal-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(async()=>{
    const general=$('#work-mode').value==='general';
    const definitions=general?undefined:readCriteria();
    if(!general&&!definitions.length)throw new Error(t('settings.goal.needCriteria'));
    if(!general&&definitions.some(c=>c.type==='reviewer')&&!$('#reviewer-enabled').checked)throw new Error(t('settings.goal.needReviewer'));
    const submit=event.submitter;
    submit.disabled=true;
    try {
      const actor=ui.state.sessions.find(s=>s.id===$('#existing-session').value);
      if(!actor)throw new Error(general?t('settings.goal.pickAgent'):t('settings.goal.pickLead'));
      const reviewer=!general&&$('#reviewer-enabled').checked?ui.state.sessions.find(s=>s.id===$('#reviewer-session').value):null;
      if(!general&&$('#reviewer-enabled').checked&&!reviewer)throw new Error(t('settings.goal.pickReviewer'));
      const collaboration=general
        ?{}
        :{
          workerId:$('#worker-session').value||undefined,
          reviewerId:reviewer?.id,
          reviewPolicy:$('#review-policy').value,
          criteria:definitions,
          maxIterations:Number($('#iterations').value),
          maxMinutes:Number($('#minutes').value),
          maxNoProgress:Number($('#no-progress').value),
          autoContinue:$('#auto-continue').checked,
          delegateDecisions:$('#delegate-decisions').checked,
          nudge:{
            enabled:$('#nudge-enabled').checked,
            mode:$('#nudge-mode').value,
            intervalMinutes:Number($('#nudge-interval').value),
            maxSends:Number($('#nudge-max').value),
            expiryMinutes:Number($('#nudge-expiry').value)
          }
        };
      ui.pendingRun=await api(
        '/runs',
        {
          projectId:ui.selectedProject,
          workMode:$('#work-mode').value,
          goal:$('#goal').value,
          description:$('#task-description').value,
          sessionId:actor.id,
          ...collaboration
        }
      );
      $('#review-summary').innerHTML=`<h3>${esc(ui.pendingRun.goal)}</h3><p class="task-description">${esc(ui.pendingRun.description)}</p>`
        + `<p>${general?t('settings.review.general'):t('settings.review.team')}: ${esc(actor.name)} · ${esc(actor.provider)}</p>`
        + `<p>${t('settings.review.folder', esc(actor.cwd))}</p>`
        + `${
          general?`<p class="hint">${t('settings.review.selfReport')}</p>`:`<p>${t('settings.review.limits', ui.pendingRun.criteria.length, ui.pendingRun.limits.iterations, ui.pendingRun.limits.durationMs/60000)}</p>`
            + `<p>${t('settings.review.roles', esc(ui.state.sessions.find(s=>s.id===ui.pendingRun.workerId)?.name||t('settings.review.leadWorks')), reviewer?esc(reviewer.name):t('settings.review.noReviewer'))}</p>`
        }`
        + `<p class="hint">${t('settings.review.saved')}</p>`;
      $('#task-launch-status').textContent=['local-ready','remote-ready'].includes(ui.state.resources?.phase)
        ?t('settings.launch.plan')
        :t('settings.launch.needHost');
      $('#start-run').disabled=ui.pendingRun.requiresReservation===true&&!['local-ready','remote-ready'].includes(ui.state.resources?.phase);
      await refresh();
      $('#review-dialog').showModal();
    }finally{
      submit.disabled=false;
    }
  });
});
$('#reconcile-form').addEventListener(
  'submit',
  event=>{
    event.preventDefault();
    safe(async()=>{
      await api(`/deliveries/${ui.reconcileTarget}/reconcile`,{decision:'abandon',note:$('#reconcile-note').value});
      $('#reconcile-dialog').close();
      await refresh();
    });
  }
);
$('#session-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(async()=>{
    if(ui.sessionCreating)return;
    if(!$('#session-cwd').value)throw new Error(t('settings.session.pickFolder'));
    ui.sessionCreating=true;
    const button=$('#create-session');
    button.disabled=true;
    $('#session-create-status').textContent=t('settings.session.creating');
    ui.sessionCreationId??=crypto.randomUUID();
    try{
      const created=await api(
        '/sessions',
        {
          creationId:ui.sessionCreationId,
          provider:$('#session-provider').value,
          connection:sessionConnection(),
          interface:'app',
          name:$('#session-name').value,
          role:$('#session-role').value,
          instructions:$('#session-instructions').value,
          cwd:$('#session-cwd').value,
          mode:sessionDialogMode($('#session-role').value),
          authMode:'subscription'
        }
      );
      await refresh();
      $('#session-dialog').close();
      toast(t('settings.session.created', created.name));
    }
    catch(error){
      ui.failedSessionCreation=error.creationId
        &&!(['authentication','project/list'].includes(error.stage)&&!error.nativeId)
        ?{creationId:error.creationId,nativeId:error.nativeId}
        :null;
      $('#recover-session-creation').hidden=!ui.failedSessionCreation?.nativeId;
      $('#session-create-status').textContent=`${error.message}${error.requestId?t('settings.session.diagnostic', error.requestId):''}`;
      throw error;
    }
    finally{
      ui.sessionCreating=false;
      sessionProviderStatus();
    }
  });
});
$('#session-model-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(async()=>{
    $('#save-session-model').disabled=true;
    try{
      await api(`/sessions/${ui.modelSessionId}/model`,{model:$('#session-model').value.trim()||null,effort:$('#session-effort').value||null});
      $('#session-model-dialog').close();
      toast(t('settings.session.modelChanged'));
      await refresh();
    }finally{
      $('#save-session-model').disabled=false;
    }
  });
});
$('#session-edit-form').addEventListener('submit',event=>{
  event.preventDefault();
  safe(async()=>{
    if(ui.sessionEditing)return;
    const reason=sessionEditReason(ui.state.sessions.find(s=>s.id===ui.editingSessionId));
    if(reason)throw new Error(reason);
    ui.sessionEditing=true;
    $('#save-session-edit').disabled=true;
    $('#session-edit-status').textContent=t('settings.session.saving');
    try{
      await api(
        `/sessions/${ui.editingSessionId}/edit`,
        {
          name:$('#session-edit-name').value,
          role:$('#session-edit-role').value,
          instructions:$('#session-edit-instructions').value,
          revision:ui.editingSessionRevision,
          ...(ui.state.sessions.find(s=>s.id===ui.editingSessionId)?.connection==='app-server'?{connection:$('#session-edit-connection').value}:{})
        }
      );
      await refresh();
      $('#session-edit-dialog').close();
      toast(t('settings.session.updated'));
    }
    catch(error){
      $('#session-edit-status').textContent=`${error.message}${error.requestId?t('settings.session.diagnostic', error.requestId):''}`;
      throw error;
    }
    finally{
      ui.sessionEditing=false;
      sessionEditStatus();
    }
  });
});

$('#node-name-form').addEventListener(
  'submit',
  event=>{
    event.preventDefault();
    safe(async()=>{
      await api('/peers/rename',{name:$('#node-name').value});
      markNamed();
      ui.editingName=false;
      await refresh();
      await refreshDevices();
    });
  }
);
$('#peer-listen-form').addEventListener(
  'submit',
  event=>{
    event.preventDefault();
    safe(async()=>{
      const enabled=$('#listener-enabled').checked;
      await api(
        '/peers/listen',
        {
          enabled,
          ...(enabled?{certPath:$('#peer-cert').value,keyPath:$('#peer-cert-key').value,host:$('#peer-host').value,port:Number($('#peer-port').value)}:{})
        }
      );
      ui.listenerDirty=false;
      await refresh();
      toast(t('settings.peer.listenSaved'));
    });
  }
);
$('#peer-grant-form').addEventListener(
  'submit',
  event=>{
    event.preventDefault();
    safe(async()=>{
      const result=await api('/peers/grant',{nodeId:$('#grant-node-id').value,name:$('#grant-name').value,sharedProjects:shares(event.target)});
      $('#peer-grant-info').hidden=false;
      $('#peer-grant-info').textContent=t('settings.peer.grant', JSON.stringify(result,null,2));
      await refresh();
    });
  }
);
$('#peer-connect-form').addEventListener(
  'submit',
  event=>{
    event.preventDefault();
    safe(async()=>{
      await api(
        '/peers/connect',
        {
          nodeId:$('#connect-node-id').value,
          name:$('#connect-name').value,
          url:$('#peer-url').value,
          fingerprint:$('#peer-fingerprint').value,
          key:$('#peer-key').value,
          sharedProjects:shares(event.target)
        }
      );
      $('#peer-key').value='';
      await refresh();
      toast(t('settings.peer.connected'));
    });
  }
);

document.addEventListener(
  'click',
  event=>safe(async()=>{
    const el=event.target.closest('button[data-external-action]');
    if(!el||el.dataset.externalAction!=='unlock')return;
    await api('/login/unlock',{});
    toast(t('settings.lock.released'));
    await refreshExternal();
  })
);

applyTheme(readTheme(), false);
applyLayout(readLayout(), false);
setupLayoutEvents({ view, openIntake });

await init();
updateTaskMode();
// A reopened one-time link can be a same-document fragment navigation.
window.addEventListener('hashchange',()=>{if(new URLSearchParams(location.hash.slice(1)).has('bootstrap'))location.reload();});

$('#peer-listen-form').addEventListener(
  'input',
  ()=>{
    ui.listenerDirty=true;
    $('#peer-cert').required=$('#listener-enabled').checked;
    $('#peer-cert-key').required=$('#listener-enabled').checked;
  }
);

$('#resource-host-form').addEventListener('input',()=>{ui.resourceDirty=true;});
$('#resource-host-form').addEventListener(
  'submit',
  event=>{
    event.preventDefault();
    safe(async()=>{
      await api('/resources/config',{enabled:$('#resource-enabled').checked,hostNodeId:$('#resource-host-node').value});
      ui.resourceDirty=false;
      await refresh();
      toast(t('settings.peer.hostSaved'));
    });
  }
);
