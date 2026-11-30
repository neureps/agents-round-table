import { criterionRecord, loadOpenCriterionRecords } from './criterion-records.js';
import { goalNo } from '../lib/goal-no.js';
import { deliveryHistory, loadOpenDeliveryRecords } from './delivery-records.js';
import { displaySessions } from './render-agent-list.js';
// 목표 실행 상세 화면과 목표 만들기 폼 도구.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { decisionText, reservationTable } from './render-run-context.js';
import { $, advanced, badge, esc, folderText, labels, sources, time } from '../shared/format.js';
import { ui } from '../ui.js';
import { timeLimitLabel } from './render-ide-shell.js';
import { approvalsPanel } from './render-approvals.js';
import { renderHandoff } from './render-roles.js';
import { renderAgentChips, renderCodexNetworkHint, runBusy } from './render-status.js';
import { renderSummaryBlock, summaryOf } from './reply-summary.js';
import { terminalButton } from './render-terminal.js';
import { pendingDecision } from '../shared/decision-pending.js';
import { paint } from '../lib/region.js';
import { t } from '../i18n/index.js';
let ports = { renderGoals:()=>{}, updateSessionOptions:()=>{} };
export function configureRun(next) { ports = next; }
export function renderRun() {
  const r=ui.state.runs.find(r=>r.id===ui.selectedRun);
  if(!r){
    ui.selectedRun=null;
    ports.renderGoals();
    return;
  }
  const s=displaySessions(ui.state).find(s=>s.id===r.sessionId);
  const reviewer=displaySessions(ui.state).find(s=>s.id===r.reviewerId);
  const passed=r.criteria.filter(c=>c.status==='passed').length;
  const ended=['completed','cancelled','limit_reached'].includes(r.status);
  const records=ui.state.deliveries.filter(d=>d.runId===r.id);
  const manualPending=r.criteria.filter(c=>c.type==='manual'&&c.status!=='passed');
  // 첫 작업 전 자동 연결 테스트: 실패하면 원인과 다시 시도 버튼을 보인다(전달 결과가 불확실하면 다시 보내지 않으므로 버튼이 없다).
  const retry=r.status==='blocked'&&r.connectionCheck==='failed'
    ?`<section class="card confirmation-notice" role="status"><h3>${t('goals.run.retryTitle')}</h3><p>${esc(r.reason)}</p>`
      + `${[s,reviewer].some(x=>x?.connectionTest?.status==='uncertain')?'':`<button class="primary" data-run-action="resume" data-run-id="${esc(r.id)}">${t('goals.run.retry')}</button>`}</section>`
    :'';
  const judging=pendingDecision(r,records);
  const externalPrior=r.quietActive && records.some(d=>['claimed','running','uncertain'].includes(d.status) && (()=>{const x=ui.state.sessions.find(s=>s.id===d.sessionId);return x?.interface==='app' && (x.provider==='claude' || (x.provider==='codex' && x.connection!=='app-server'));})());
  const externalNotice=externalPrior?`<section class="card" role="status"><p>${t('goals.run.externalNotice')}</p></section>`:'';
  const confirmation=retry||(judging
    ? `<section class="card" role="status"><h3>${t('goals.run.judging')}</h3><p>${t('goals.run.judging.wait')}</p></section>`
    :r.status==='awaiting_user'
    ?`<section class="card confirmation-notice" role="status">`
      + `<h3>${t('goals.run.waitingYou', manualPending.length)}</h3>${decisionText(r,{notificationPermission:globalThis.Notification?.permission})}`
      + `${manualPending.map(c=>`<p>${esc(c.label)}</p><button data-manual="${esc(c.id)}" data-run-id="${esc(r.id)}">${t('goals.run.decide')}</button>`).join('')}</section>`
    :r.decisionNotice
    ?`<section class="card"><h3>${t('goals.run.decisionRecord')}</h3>${decisionText(r,{notificationPermission:globalThis.Notification?.permission})}</section>`
    :'');
  const html=`<button id="back-goals" class="quiet">${t('goals.run.back')}</button>${confirmation}${externalNotice}`
    + `${
      r.requiresReservation&&!r.reservationSkipped?`<section class="card">`
        + `<h3>${t('goals.run.bookings')}</h3>${reservationTable((ui.state.resources?.scheduler.reservations||[]).filter(x=>x.taskId===r.id), {sessions:ui.state.sessions,runs:ui.state.runs,resources:ui.state.resources?.scheduler.resources||[]})}</section>`:''
    }`
    + `<section class="card" ><div class="detail-head"><div><div class="eyebrow">${t('goals.run.eyebrow',r.version)}</div>`
    + `<h2>${esc(goalNo(r) + r.goal)}</h2>${r.description?`<p class="task-description">${esc(r.description)}</p>`:''}${judging?`<span class="badge working">${t('goals.run.judging')}</span>`:badge(r.status)}`
    + `${r.connectionCheck==='running'?` <span class="badge working">${t('goals.run.testing')}</span>`:''}<p>${esc(r.reason)}</p>`
    + `${renderCodexNetworkHint(r,{sessions:displaySessions(ui.state),deliveries:ui.state.deliveries||[]})}`
    + `${renderAgentChips(r,{sessions:displaySessions(ui.state),deliveries:ui.state.deliveries||[]})}</div>`
    + `<div class="actions">`
    + `${
      !ended?`<button data-run-action="resume" data-run-id="${esc(r.id)}" `
        + `${['waiting_result','evaluating','waiting_review','ready','awaiting_user','pausing'].includes(r.status)?'disabled':''}>${t('goals.run.resume')}</button>`
        + `<button data-run-action="pause" data-run-id="${esc(r.id)}" ${r.status==='pausing'?'disabled':''}>${t('goals.run.pause')}</button><button data-run-action="stop" data-run-id="${esc(r.id)}">${t('goals.run.stop')}</button>`:''
    }${runBusy(r,ui.state.deliveries||[])?'':`<button class="quiet danger" data-run-delete="${esc(r.id)}">${t('goals.run.delete')}</button>`}`
    + `</div></div></section><div id="live-window"></div>${renderHandoff(r,{time})}`
    + `<div class="detail-grid"><div><section class="card"><div class="section-title"><h2>${t('goals.run.criteriaTitle')}</h2>`
    + `<span class="pill">${t('goals.run.criteriaMet', passed, r.criteria.length)}</span></div><table class="criteria-table"><thead><tr><th>${t('goals.run.column.criterion')}</th><th>${t('goals.run.column.verdict')}</th><th>${t('goals.run.column.evidence')}</th>`
    + `</tr></thead>`
    + `<tbody>`
    + `${
      r.criteria.map(c=>{
        const e=c.evidence.at(-1);
        return `<tr><td>${esc(c.label)}<span class="source">${esc(sources[c.type])} · ${esc(c.id)}</span></td>`
        + `<td>${badge(c.status)}`
        + `${
          c.type==='manual'&&!ended&&!judging?`<p>`
            + `<button data-manual="${esc(c.id)}" data-run-id="${esc(r.id)}" `
            + `${["waiting_result","evaluating","waiting_review","ready"].includes(r.status)||!r.lastDeliveryId?"disabled":""}`
            + `>${t('goals.run.recordCheck')}</button></p>`:''
        }`
        + `</td><td>`
        + `<div class="evidence-detail">${esc(e?.detail||t('goals.run.noEvidence'))}</div>`
        + `${e?`<span class="source">${esc(sources[e.source])} · ${time(e.at)} · v${e.version}</span>`:''}`
        + `${
          c.evidence.length>1?`<details>`
            + `<summary>${t('goals.run.earlierChecks', c.evidence.length-1)}</summary>`
            + `${
              c.evidence.slice(0,-1).map(old=>`<pre>${esc(sources[old.source])} · ${time(old.at)} · ${old.passed?t('goals.run.passed'):t('goals.run.failed')}\n${esc(old.detail)}</pre>`).join('')
            }`
            + `</details>`:''
        }`
        + criterionRecord(r,c) + `</td></tr>`;
      }).join('')
    }`
    + `</tbody></table></section><section class="card"><h2>${t('goals.run.recordsTitle')}</h2>`
    + `<p class="hint">${t('goals.run.recordsHint')}</p>`
    + `${
      deliveryHistory(r,records,ports.redraw)
    }`
    + `</section></div><aside><section class="card"><div class="eyebrow">${t('goals.run.controlEyebrow')}</div>`
    + `<div class="state-stat">${r.iteration}<span class="hint">${t('goals.run.ofRounds', r.limits.iterations)}</span></div><p>${t('goals.run.messages', r.messages, r.limits.messages)}</p>`
    + `<p>${t('goals.run.noProgress', r.noProgress, r.limits.noProgress)}</p><p>${t('goals.run.timeLimit', timeLimitLabel(r.limits.durationMs))}</p><hr>`
    + `<h3>${r.workMode==='general'?t('goals.run.ownerAgent'):t('goals.run.leadAgent')}</h3>`
    + `<div class="small-value">${esc(s?.name)}<br>${esc(s?.provider)} · ${s?.authMode==='api'?t('goals.run.authApi'):t('goals.run.authSubscription')}<br>${esc(s?.mode)}<br>${esc(folderText(s))}<br>`
    + `<code>${esc(s?.nativeId||t('goals.run.noUuid'))}</code>`
    + `</div>${badge(s?.state)}${s?.state==='disconnected'||s?.state==='approval_required'?`<p><button data-reconnect="${esc(s.id)}">${t('goals.run.reconnect')}</button></p>`:''}`
    + `${s?.state==='terminal'?`<p class="hint">${t('goals.run.terminal')}</p><p>${terminalButton(s)}</p>`:''}`
    + `${
      reviewer?`<hr><h3>${t('labels.role.reviewer')}</h3>`
        + `<div class="small-value">${esc(reviewer.name)} · ${esc(reviewer.provider)}<br>${esc(reviewer.nativeId||t('goals.run.newAgent'))}</div>${badge(reviewer.state)}`
        + `${reviewer.state==='disconnected'?`<p><button data-reconnect="${esc(reviewer.id)}">${t('goals.run.reviewerReconnect')}</button></p>`:''}`:''
    }`
    + `<hr><h3>${t('goals.run.authority')}</h3><p>${r.delegateDecisions?t('goals.run.delegated'):t('goals.run.userDecides')}</p>`
    + `${!ended?`<button data-tier="collab" data-delegation="${r.delegateDecisions?'false':'true'}" data-run-id="${esc(r.id)}">`
      + `${r.delegateDecisions?t('goals.run.undelegate'):t('goals.run.delegate')}</button>`:''}${approvalsPanel(r,displaySessions(ui.state).find(x=>x.id===(r.workerId||r.sessionId)),ended)}`
    + `</section>`
    + advanced('run-advanced', t('goals.run.advanced'),
      `<section class="card"><h3>${t('goals.run.nudge')}</h3><p>${r.nudge.enabled?t('goals.run.nudge.on'):t('goals.run.nudge.off')} · ${t('goals.run.nudge.minutes', r.nudge.intervalMs/60000)}</p><p>${t('goals.run.nudge.sends', r.nudge.sends, r.nudge.maxSends)}</p>`
      + `<p>${esc(r.nudge.lastDecision)}</p><p class="hint">${t('goals.run.nudge.hint')}</p></section><section class="card">`
      + `<h3>${t('goals.run.events')}</h3>`
      + `${
        ui.state.events.filter(e=>e.data.runId===r.id).slice(-8).reverse().map(e=>`<div class="timeline"><span class="time">${time(e.at)}</span>`
          + `<span class="event">${esc(e.kind)}${e.data.status?`<p>${esc(labels[e.data.status]||e.data.status)}</p>`:''}</span>`
          + `</div>`).join('')||`<p>${t('goals.run.noEvents')}</p>`
      }`
      + `</section>`)
    + `</aside></div>`;
  const root = $('#run-detail');
  const drew = paint(root, html, { around: draw => {
    const focused = document.activeElement?.matches('summary') ? document.activeElement.parentElement.dataset.deliveryRecord : null;
    draw();      // 기록 펼침은 data-k로 되돌아온다
    if (focused) root.querySelector(`[data-delivery-record="${CSS.escape(focused)}"]>summary`)?.focus({preventScroll:true});
  }, after: el => { loadOpenDeliveryRecords(el);loadOpenCriterionRecords(el); } });
  if (!drew) loadOpenCriterionRecords(root);
  ports.syncActions?.();
}
export function canRecover(d){
  const session=displaySessions(ui.state).find(s=>s.id===d.sessionId);
  return session?.connectionCapabilities?.replyRecovery
    ?? (['codex','claude'].includes(session?.provider)&&session?.interface==='app'&&session?.transport==='managed');
}
export function addCriterion() {
  const key=++ui.editorSeq, el=document.createElement('div');
  el.className='criterion-editor';
  el.dataset.criterion=String(key);
  el.innerHTML=`<div class="criterion-head"><span>${t('goals.editor.title', key)}</span><button type="button" data-remove-criterion aria-label="${t('goals.editor.remove')}">✕</button></div>`
    + `<div class="two-col"><label>${t('goals.editor.label')}<input data-field="label" required placeholder="${t('goals.editor.labelPlaceholder')}"></label><label>${t('goals.editor.method')}<select data-field="type">`
    + `<option value="file">${t('goals.editor.type.file')}</option><option value="command">${t('goals.editor.type.command')}</option><option value="numeric">${t('goals.editor.type.numeric')}</option>`
    + `<option value="manual">${t('goals.editor.type.manual')}</option><option value="actor">${t('goals.editor.type.actor')}</option><option value="reviewer">${t('goals.editor.type.reviewer')}</option></select></label></div>`
    + `<div class="editor-detail"></div>`;
  $('#criteria-editor').append(el);
  criterionFields(el);
}
export function criterionFields(el) {
  const type=el.querySelector('[data-field="type"]').value;
  const detail=el.querySelector('.editor-detail');
  detail.innerHTML=type==='file'
    ?`<label>${t('goals.editor.path')}<input data-field="path" required placeholder="README.md"></label>`
      + `<label>${t('goals.editor.contains')}<input data-field="contains" placeholder="${t('goals.editor.containsPlaceholder')}"></label>`
    :['command','numeric'].includes(type)
    ?`<div class="two-col"><label>${t('goals.editor.command')}<input data-field="command" required placeholder="${t('goals.editor.commandPlaceholder')}"></label>`
      + `<label>${t('goals.editor.args')}<input data-field="args" required value='["--version"]'></label></div>`
      + `<p class="hint">${t('goals.editor.commandHint')}</p>`
      + `${
        type==='numeric'?`<div class="two-col"><label>${t('goals.editor.operator')}<select data-field="operator"><option>&gt;=</option><option>&lt;=</option><option>==</option></select>`
          + `</label><label>${t('goals.editor.target')}<input data-field="target" type="number" step="any" required></label></div><label>${t('goals.editor.unit')}<input data-field="unit"></label>`
          + `<p class="hint">${t('goals.editor.numericHint')}</p>`:''
      }`
    :type==='manual'
    ?`<p class="hint">${t('goals.editor.manualHint')}</p>`
    :type==='actor'
    ?`<p class="hint">${t('goals.editor.actorHint')}</p>`
    :`<p class="hint">${t('goals.editor.reviewerHint')}</p>`;
}
export function readCriteria() {
  return [...document.querySelectorAll('[data-criterion]')].map(el=>{
    const result={id:`c${el.dataset.criterion}`};
    for(const field of el.querySelectorAll('[data-field]'))
      if(field.value||field.dataset.field==='target')
        result[field.dataset.field]=field.dataset.field==='args'?JSON.parse(field.value):field.dataset.field==='target'?Number(field.value):field.value;
    return result;
  });
}
export function updateTaskMode(){
  const general=$('#work-mode').value==='general';
  $('#goal-form').classList.toggle('general-mode',general);
  $('#task-agent-label').textContent=general?t('goals.run.ownerAgent'):t('goals.run.leadAgent');
  for(const box of document.querySelectorAll('[data-collaboration]')) {
    box.hidden=general;
    for(const field of box.querySelectorAll('input,select,textarea,button'))field.disabled=general;
  }
  if(ui.state)ports.updateSessionOptions();
}
