// 프로젝트·목표 목록 그리기.
import '../drop-candidate.js';
import { isEnded } from '../../shared/run-status.js';
import { deferWhileBusy } from '../model-field.js';
import { displaySessions } from '../render-agent-list.js';
import { refreshMemory } from '../memory.js';
import { $, badge, esc, folderText, labels, openAdvanced, restoreFolds } from '../../shared/format.js';
import { view } from '../../lib/bus.js';
import { remoteCards } from '../render-remote-cards.js';
import { paint } from '../../lib/region.js';
import { renderRun } from '../run.js';
import { goalStatus, idleSessions, projectStatus, renderAgentChips, renderCodexNetworkHint, renderIdleSessions, renderStatusBadge, runningGoal } from '../render-status.js';
import { folderLabels, folderName } from '../render-home.js';
import { renderDecisionCards } from '../render-decisions.js';
import { renderAutopilotCard } from '../render-autopilot.js';
import { refreshLive as paintLive } from '../live.js';
import { renderIntakeCard } from '../render-intake.js';
import { ui } from '../../ui.js';
import { loadPlans } from '../plans.js';
import { restorePlanDrafts, planFocusSelector } from '../decision-card.js';
import { renderPreparation } from '../render-preparation.js';
import { renderContinuation } from '../render-continuation.js';
import { renderWorkSummary } from '../work-summary.js';
import { mountProjectChat, unmountProjectChat } from '../project-chat.js';
import { syncIdeShell } from '../ui-layout.js';
import { pendingDecision } from '../../shared/decision-pending.js';
import { renderQuietTopbar } from '../quiet-topbar.js';
import { quietResumeBadge } from '../render-quiet-record.js';
import { nodeFilter } from './common.js';
import { renderJournal } from './journal.js';
import { renderLive, renderProjectExtras } from './live.js';
import { t, dateLocale } from '../../i18n/index.js';

export function goalCard(r,folder) {
  const passed=r.criteria.filter(c=>c.status==='passed').length;
  const s=ui.state.sessions.find(s=>s.id===r.sessionId);
  return `<button class="card goal-card full quiet" data-run="${esc(r.id)}"><span class="goal-symbol">◈</span><div class="goal-body"><h3>${esc(r.goal)}</h3>`
    + `<p class="goal-reason">${esc(r.reason)}</p>${renderCodexNetworkHint(r,{sessions:displaySessions(ui.state),deliveries:ui.state.deliveries||[]})}`
    + `${renderAgentChips(r,{sessions:displaySessions(ui.state),deliveries:ui.state.deliveries||[]})}<div class="meta"><span title="${esc(folderText(r))}">`
    + `${esc(s?.provider)} · ${esc(folder??folderName(folderText(r)))}</span>`
    + `<span>${t('chat.goals.round', r.iteration, r.limits.iterations)}</span></div>`
    + renderStatusBadge(goalStatus(r,{deliveries:ui.state.deliveries||[],sessions:displaySessions(ui.state)}))
    + `</div>${pendingDecision(r,ui.state.deliveries)?`<span class="badge working">${t('chat.goals.deciding')}</span>`:badge(r.status)}<div class="progress-mini">${t('chat.goals.criteria', passed, r.criteria.length)}<div class="progress-track">`
    + `<progress max="${r.criteria.length}" value="${passed}"></progress></div></div></button>`;
}

// 「지금 이 작업」만 다시 그린다(진행이 바뀔 때 화면 전체를 다시 그리지 않는다).
export function refreshWorkSummary() {
  const current=ui.currentView==='goals' && !ui.selectedRun ? ui.state?.projects.find(p=>p.id===ui.selectedProject) : null;
  if (!current) return;
  $('#work-summary').innerHTML=renderWorkSummary(current,{...ui.state,decisions:ui.decisions.items,connectionIssue:ui.apiIssue||ui.sseIssue,receivedAt:ui.stateAt});
}
export function renderGoals() {
  if(!ui.state||ui.currentView!=='goals')return;      // 프로젝트 화면을 보고 있을 때만 그린다(화면을 여는 순간 view()가 한 번 그린다)
  if(ui.selectedProject || ui.selectedRun) ui.remoteOnly=false;
  renderQuietTopbar();
  $('#node-filter-section').hidden=ui.remoteOnly===true || !(ui.state.observation?.peers||[]).some(p=>!p.stale&&!p.lastError);      // 지금 연결이 살아 있는 기기가 있을 때만 고를 것이 있다
  if(ui.remoteOnly){
    refreshMemory(null);
    $('#project-heading').textContent=t('chat.goals.remoteHeading');
    $('#project-list').hidden=false;
    $('#project-list').innerHTML=(ui.state.observation?.peers||[]).map(remoteCards).join('')
      || `<p class="hint">${t('chat.goals.remoteNone')}</p>`;
    for(const id of ['new-project','new-goal','project-management','project-status','pause-project','resume-project','project-pause',
      'role-change-panel','work-details','work-goals','goal-list','goal-summary','run-detail','project-quiet-mode']) $('#'+id).hidden=true;
    for(const id of ['work-summary','continuation-card','intake-card','live-card','spec-card']) { const el = $('#'+id); el.innerHTML=''; delete el.dataset.html; }
    unmountProjectChat($('#project-chat-panel'));
    paintLive();
    $('#view-goals')?.classList.remove('in-project');
    syncIdeShell();
    $('#back-projects').hidden=false;
    return;
  }
  if(ui.selectedRun) ui.selectedProject=ui.state.runs.find(r=>r.id===ui.selectedRun)?.projectId || 'unassigned';
  const projects=ui.state.projects||[];
  const inProject=Boolean(ui.selectedProject);
  renderJournal();
  $('#project-list').hidden=inProject;
  $('#new-project').hidden=inProject;
  $('#new-goal').hidden=!inProject || ui.selectedProject==='unassigned';
  $('#back-projects').hidden=!inProject;
  const statusBox=$('#project-status'),shown=inProject&&ui.selectedProject!=='unassigned'?projects.find(p=>p.id===ui.selectedProject):null;
  const context={deliveries:ui.state.deliveries||[],sessions:displaySessions(ui.state)};
  statusBox.innerHTML=shown?renderStatusBadge(projectStatus(shown,ui.state.runs,context),{large:true}):'';
  statusBox.hidden=!statusBox.innerHTML;
  const quiet=$('#project-quiet-mode');quiet.hidden=!shown;
  if(shown){const q=shown.quietMode,on=q?.enabled===true,stateText=t(`chat.quiet.${{running:'running',idle:'idle',stopped_by_user:'stopped'}[q?.state] || 'running'}`);
    quiet.innerHTML=`<button type="button" data-autonomy-open="${esc(shown.id)}">${t('chat.quiet.allowed')}</button> <button type="button" data-quiet-record-open="${esc(shown.id)}">${t('chat.quiet.record')}${quietResumeBadge(shown)?` <span class="badge" aria-label="${t('chat.goals.toResume', quietResumeBadge(shown))}">${quietResumeBadge(shown)}</span>`:''}</button> <span class="hint">${on?`${t('chat.quiet.on', esc(stateText))}${q.state==='idle' && q.idleReason?` · ${esc(q.idleReason)}`:''}`:t('chat.quiet.off')}</span>`;}
  $('#project-heading').textContent=inProject?(projects.find(p=>p.id===ui.selectedProject)?.name||t('chat.goals.unassigned')):t('chat.goals.projects');
  $('#project-list').innerHTML=(nodeFilter()==='all'||nodeFilter()==='local'?projects:[]).map(p=>{
    const runs=ui.state.runs.filter(r=>r.projectId===p.id);
    const done=runs.filter(r=>r.status==='completed').length;
    const running=runs.filter(r=>!isEnded(r.status)).length;
    const needsCheck=runs.filter(r=>r.status==='stopped_hard').length;
    return `<button class="card full quiet project-card" data-project="${esc(p.id)}"><h2>${esc(p.name)}</h2>`
      + `<p>${t('chat.goals.counts', runs.length, done, running)}${needsCheck?t('chat.goals.needsCheck', needsCheck):''}${quietResumeBadge(p)?` · <strong>${t('chat.goals.toResume', quietResumeBadge(p))}</strong>`:''}</p>`
      + `<p class="hint">${t('chat.goals.dates', p.createdAt ? esc(new Date(p.createdAt).toLocaleString(dateLocale())) : t('chat.goals.noDate'), p.lastActivityAt ? esc(new Date(p.lastActivityAt).toLocaleString(dateLocale())) : t('chat.goals.noDate'))}</p><span>${t('chat.goals.view')}</span></button>`;
  }).join('') + ((nodeFilter()==='all'||nodeFilter()==='local')
    &&ui.state.runs.some(r=>!r.projectId)
    ?`<button class="card full quiet" data-project="unassigned">${t('chat.goals.viewUnassigned')}</button>`
    :'');
  if(!projects.length&&(nodeFilter()==='all'||nodeFilter()==='local')) $('#project-list').innerHTML+=`<div class="empty"><h2>${t('chat.goals.firstProject')}</h2>`
    + `<p>${t('chat.goals.firstProjectHint')}</p><button data-new-project class="primary">${t('chat.goals.registerProject')}</button></div>`;
  if(!inProject){
    $('#intake-card').innerHTML=''; delete $('#intake-card').dataset.html;
    $('#live-card').innerHTML=''; delete $('#live-card').dataset.html;
    $('#work-summary').innerHTML='';
    $('#continuation-card').innerHTML='';
    unmountProjectChat($('#project-chat-panel'));
    $('#work-details').hidden=true;
    $('#spec-card').innerHTML='';
    paintLive();      // 목표 화면이 아니면 대화 창이 비워진다
    renderProjectExtras();
    $('#work-goals').hidden=true;
    $('#goal-list').hidden=true;
    $('#goal-summary').hidden=true;
    $('#run-detail').hidden=true;
    $('#project-list').innerHTML+=(ui.state.observation?.peers||[]).filter(p=>nodeFilter()==='all'||nodeFilter()===p.id).map(p=>remoteCards(p)).join('');
    $('#view-goals')?.classList.remove('in-project');
    syncIdeShell();
    return;
  }
  renderProjectExtras();
  const current=projects.find(p=>p.id===ui.selectedProject);
  $('#project-status').hidden=true;
  $('#work-details').hidden=false;
  refreshWorkSummary();
  const chatPanel = $('#project-chat-panel');
  if (current && ui.selectedProject !== 'unassigned') {
    chatPanel.hidden = false;
    mountProjectChat(chatPanel, current.id);
  } else {
    unmountProjectChat(chatPanel);
  }
  $('#continuation-card').innerHTML=current?renderContinuation(current,{runs:ui.state.runs})+renderPreparation(current):'';
  if(current) {
    const blocked=ui.state.runs.filter(r=>r.projectId===current.id&&['blocked','awaiting_user'].includes(r.status)&&r.handoffIssue);
    if(blocked.length) $('#continuation-card').insertAdjacentHTML('beforeend',blocked.map(r=>{
      const code=r.handoffIssue.code;
      if(code==='HANDOFF_CHECKPOINT_MISSING') return `<p>${t('chat.handoff.noRecord')}</p>`;
      if(code==='HANDOFF_SOURCE_CHANGED') return `<p>${t('chat.handoff.changed')}</p>`;
      if(code==='HANDOFF_TOO_LARGE') return `<p>${t('chat.handoff.tooLarge')} <button type="button" data-review-handoff="${esc(r.id)}" data-project-id="${esc(current.id)}">${t('chat.handoff.openSource')}</button></p>`;
      return `<p>${t('chat.handoff.check')} <button type="button" data-restore-handoff="${esc(r.id)}" data-project-id="${esc(current.id)}">${t('chat.handoff.restore')}</button></p>`;
    }).join(''));
  }
  restoreFolds($('#continuation-card'));
  const mine=(ui.decisions?.items||[]).filter(i=>i.projectId===current?.id);
  loadPlans(mine,renderGoals);
  const visibleGoals=mine.filter(i=>['intakegoal','intakenogoals','intakeplan'].includes(i.kind));
  const goalCards=current?.intake?renderDecisionCards(visibleGoals,{embedded:true,plans:ui.plans}):'';
  const busy=current?ui.state.runs.some(r=>r.projectId===current.id&&!['completed','cancelled','limit_reached'].includes(r.status)):false;
  const intakeCard = $('#intake-card');
  const focused = document.activeElement, planSelector = intakeCard.contains(focused) ? planFocusSelector(focused) : null;
  const planFocus = planSelector ? { selector: planSelector, start: focused.selectionStart, end: focused.selectionEnd } : null;
  const intakeHtml = current?.intake?goalCards+`<details class="advanced-fold" data-adv="work-autopilot"><summary>${t('chat.goals.autopilot')}</summary>${renderAutopilotCard(current)}</details>`:'';
  if (intakeCard.dataset.html !== intakeHtml && deferWhileBusy(renderGoals)) return;      // 모델 목록이 열려 있으면 미룬다
  paint(intakeCard, intakeHtml, { folds: true, around: draw => {
    draw();      // HTML 교체·접힘 복원·data-k 입력 복원(lib/region.js)
    restorePlanDrafts(intakeCard);
    if (planFocus) {
      const field = intakeCard.querySelector(planFocus.selector);
      if (field) {
        field.focus();
        try { field.setSelectionRange(planFocus.start, planFocus.end); } catch {}
      }
    }
  } });
  renderLive(current);      // 상단 배지·자동 진행 카드 아래에 현황창(지금 줄 + 최근 5항목)이 먼저 보이고, 요구사항·사양은 접혀 있다
  $('#spec-card').innerHTML=current?.intake?renderIntakeCard(current,{decisionCount:mine.length,busy,open:openAdvanced.has('card-spec')}):'';
  const projectRuns=ui.state.runs.filter(r=>ui.selectedProject==='unassigned'?!r.projectId:r.projectId===ui.selectedProject);
  const local=nodeFilter()==='all'||nodeFilter()==='local'?projectRuns:[];
  const remote=[];
  const remoteRuns=remote.flatMap(p=>(p.snapshot?.projects||[]).flatMap(project=>project.runs));
  const all=[...local,...remoteRuns];
  $('#goal-summary').innerHTML=`<div class="metric"><span>${t('chat.goals.total')}</span><b>${all.length}</b></div><div class="metric"><span>${t('chat.goals.active')}</span>`
    + `<b>${all.filter(r=>runningGoal(r,ui.state.deliveries)).length}</b></div>`
    + `<div class="metric"><span>${t('chat.goals.awaitingUser')}</span><b>${all.filter(r=>r.status==='awaiting_user'&&!pendingDecision(r,ui.state.deliveries)).length}</b></div><div class="metric"><span>${t('chat.goals.completed')}</span>`
    + `<b>${all.filter(r=>r.status==='completed').length}</b></div>`;
  $('#work-goals').hidden=!inProject;
  const activeGoals=local.filter(r=>!['completed','cancelled','limit_reached'].includes(r.status)).length;
  const blockedGoals=local.filter(r=>['blocked','awaiting_user','limit_reached'].includes(r.status)&&!pendingDecision(r,ui.state.deliveries)).length;
  $('#work-goals-label').textContent=t('chat.goals.byGoal', all.length, activeGoals, blockedGoals);
  $('#goal-list').hidden=Boolean(ui.selectedRun);
  $('#goal-summary').hidden=Boolean(ui.selectedRun);
  $('#run-detail').hidden=!ui.selectedRun;
  const labels=folderLabels(local.map(folderText));
  $('#goal-list').innerHTML=all.length?([...local].reverse().map(r=>goalCard(r,labels.get(folderText(r)))).join('')
    + renderIdleSessions(idleSessions(ui.selectedProject,projectRuns,ui.state.sessions||[]))
    + remote.map(p=>remoteCards(p)).join('')):`<div class="empty"><span>◈</span><h2>${t('chat.goals.firstGoal')}</h2>`
    + `<p>${t('chat.goals.firstGoalHint')}<br>${t('chat.goals.firstGoalHint2')}</p><button data-new-goal class="primary">${t('chat.goals.newGoal')}</button></div>`;
  if(ui.selectedRun){$('#work-goals').open=true;renderRun();}
  paintLive();      // 목표 화면의 대화 창(WO-16): 그리고 아직 못 읽은 전달의 대화를 읽는다
  $('#view-goals')?.classList.toggle('in-project', Boolean(current && ui.selectedProject !== 'unassigned' && !ui.remoteOnly));
  syncIdeShell();
}
