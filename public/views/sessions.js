// 에이전트 화면: 목록, 새 에이전트·수정, 연결 진단, 직접 확인 등록, 폴더 고르기.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { agentGroups, agentDisplayName, agentStateText } from '../shared/agent-names.js';
import { modelDisplayName } from '../shared/model-names.js';
import { $, advanced, badge, esc, folderText, labels, time } from '../shared/format.js';
import { approvalNotice } from './render-approval.js';
import { renderDetect } from './render-agents.js';
import { modelHelp, modelPlaceholder } from './render-model-hint.js';
import { modelField, modelFieldFooter } from './render-model-field.js';
import { summaryAbandoned, summaryAbandonedNotice } from './render-roles.js';
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { terminalButton, testBusy } from './render-terminal.js';
import { updateSessionCard, updateAgentRows } from './session-list.js';
import { sessionProjects, modelCallLabel, route } from './render-agent-list.js';
import { createSessionDetail } from '../controllers/session-detail.js';
import { PROVIDER_NAMES, SESSION_ROLE_NAMES } from '../shared/labels.js';
import { t, currentLocale } from '../i18n/index.js';
export function sessionRoute(s) {
  return t(`agents.route.${route.kind(s)}`);
}
export function optionText(s) {
  return `${s.name} · ${SESSION_ROLE_NAMES[s.role]||t('agents.option.noRole')} · ${s.provider} · `
  + `${sessionRoute(s)} · ${(s.nativeId||s.id).slice(0,8)} · ${folderText(s)} · ${s.transport==='mailbox'?t('agents.option.manual'):labels[s.state]||s.state}`;
}
export function updateSessionOptions() {
  const general=$('#work-mode').value==='general';
  const available=ui.state.sessions.filter(s=>!s.archivedAt&&s.transport==='managed'&&(general||s.interface==='app'));
  const actor=$('#existing-session'), previous=actor.value;
  actor.innerHTML=`<option value="">${general?t('agents.select.assignee'):t('agents.select.coordinator')}</option>`+available.filter(
    s=>general||s.role!=='reviewer'
  ).map(s=>`<option value="${esc(s.id)}" ${!['prepared','idle'].includes(s.state)?'disabled':''}>${esc(optionText(s))}</option>`).join('');
  if([...actor.options].some(o=>o.value===previous))actor.value=previous;
  const selected=available.find(s=>s.id===actor.value);
  $('#cwd').value=selected?.cwd||'';
  $('#task-working-folder').textContent=selected?t('agents.select.folder', folderText(selected)):t('agents.select.folderHint');
  const worker=$('#worker-session'), previousWorker=worker.value;
  const workers=available.filter(
    s=>selected?.connection!=='app-server'&&s.connection!=='app-server'&&s.id!==selected?.id&&s.role==='actor'&&s.provider==='codex'&&s.cwd===selected?.cwd
  );
  worker.innerHTML=`<option value="">${t('agents.select.noWorker')}</option>`+workers.map(
    s=>`<option value="${esc(s.id)}" ${!['prepared','idle'].includes(s.state)?'disabled':''}>${esc(optionText(s))}</option>`
  ).join('');
  if(workers.some(s=>s.id===previousWorker))worker.value=previousWorker;
  const reviewer=$('#reviewer-session'), old=reviewer.value;
  reviewer.innerHTML=`<option value="">${t('agents.select.reviewer')}</option>`+available.filter(
    s=>s.role==='reviewer'&&s.cwd===selected?.cwd
  ).map(s=>`<option value="${esc(s.id)}" ${!['prepared','idle'].includes(s.state)?'disabled':''}>${esc(optionText(s))}</option>`).join('');
  if([...reviewer.options].some(o=>o.value===old))reviewer.value=old;
}
// 사용 가능한 에이전트 목록(모델 호출 0회). 서버가 30초 동안 캐시하고 다시 확인 버튼은 새로 읽는다.
export function showDetect() {
  $('#detect-list').innerHTML=renderDetect(ui.detect,ui.quickRole,{needsProject:ui.detectNeedsProject});
}
export async function refreshDetect(fresh=false) {
  if(!ui.detect||fresh){
    ui.detect=null;
    showDetect();
  }
  try{
    const found=await api(`/agents/detect${fresh?'?refresh=1':''}`);
    ui.detect=found.agents;ui.detectNeedsProject=Boolean(found.needsProject);
  }catch(error){
    $('#detect-list').innerHTML=`<p class="warning-box" role="status">${t('agents.detect.failed', esc(error.message))}</p>`;
    return;
  }
  showDetect();
}
export async function refreshConnections() {
  ui.appConnections=await api('/app-connections');
  $('#app-connections').innerHTML=ui.appConnections.map(c=>`<section class="card"><div class="section-title"><h2>${esc(c.label||c.provider)}</h2>`
    + `<span class="badge ${c.connected?'success':'warning'}">${c.connected?t('agents.app.connected'):t('agents.app.needed')}</span></div><p class="hint">${esc(c.reason)}</p>`
    + `<button data-create-provider="${c.provider}" data-create-connection="${esc(c.connection)}" ${c.connected?'':'disabled'}>${t('agents.app.create')}</button>`
    + `</section>`).join('');
  sessionProviderStatus();
}
export function sessionConnection(){return $('#session-provider').value==='codex'?$('#session-connection').value:'remote-control';}
// 연결 안내: Codex 앱 서버 연결은 ChatGPT 구독의 준비 응답이 들고, 그 밖은 앱 연결 안내를 보인다.
export function sessionProviderStatus(){
  const provider=$('#session-provider').value,connection=sessionConnection(),c=ui.appConnections.find(c=>c.provider===provider&&c.connection===connection);
  $('#session-connection-field').hidden=provider!=='codex';
  $('#session-advanced').hidden=provider!=='codex';
  $('#session-provider-status').textContent=c?.reason||t('agents.create.checkingConnection');
  $('#session-route-hint').textContent=connection==='app-server'?t('agents.create.hintAppServer'):t('agents.create.hintApp');
  $('#create-session').disabled=ui.sessionCreating||!c?.connected||Boolean(ui.failedSessionCreation?.creationId);
}
export function newSession(provider,connection){
  if(ui.sessionCreating){
    toast(t('agents.create.busy'));
    return;
  }
  $('#session-form').reset();
  ui.sessionCreationId=crypto.randomUUID();
  ui.failedSessionCreation=null;
  $('#recover-session-creation').hidden=true;
  if(provider)$('#session-provider').value=provider;
  if(['app-server','desktop'].includes(connection))$('#session-connection').value=connection;
  $('#session-create-status').textContent='';
  sessionProviderStatus();
  $('#session-dialog').showModal();
}
export function sessionEditReason(s){
  if(!s)return t('agents.edit.notFound');
  if(!(s.connectionCapabilities?.update ?? (s.provider==='codex'&&s.interface==='app'&&s.transport==='managed')))
    return t('agents.edit.unsupported');
  if(['working','unknown','approval_required'].includes(s.state))return t('agents.edit.busy');
  const d=ui.state.deliveries.find(d=>d.sessionId===s.id&&['queued','waiting_for_binding','claimed','running','uncertain'].includes(d.status));
  if(d)return t('agents.edit.delivery', labels[d.status]||d.status);
  const r=ui.state.runs.find(r=>!['completed','cancelled','limit_reached'].includes(r.status)&&[r.sessionId,r.reviewerId,r.workerId].includes(s.id));
  if(r)return t('agents.edit.openGoal', labels[r.status]||r.status);
  return '';
}
export function sessionEditStatus(){
  const s=ui.state.sessions.find(s=>s.id===ui.editingSessionId),reason=sessionEditReason(s);
  $('#save-session-edit').disabled=ui.sessionEditing||Boolean(reason);
  if(reason)$('#session-edit-status').textContent=reason;
}
export function editSessionConnection(){
  const s=ui.state.sessions.find(s=>s.id===ui.editingSessionId);
  if(!s)return;
  const desktop=$('#session-edit-connection').value==='desktop';
  $('#session-edit-name').readOnly=desktop;
  if(desktop)$('#session-edit-name').value=s.name;
  $('#session-edit-status').textContent=s.connection==='app-server'
    &&desktop
    ?t('agents.edit.toDesktop')
    :desktop
    ?t('agents.edit.appOnly')
    :t('agents.edit.update');
  sessionEditStatus();
}
export function editSession(key){
  if(ui.sessionEditing)return;
  const s=ui.state.sessions.find(s=>s.id===key);
  if(!s)throw new Error(t('agents.edit.notFound'));
  ui.editingSessionId=key;
  ui.editingSessionRevision=s.revision||0;
  $('#session-edit-name').value=s.name;
  $('#session-edit-role').value=s.role||'actor';
  $('#session-edit-instructions').value=s.instructions||'';
  $('#session-edit-connection-field').hidden=s.provider!=='codex';
  $('#session-edit-connection').value=s.connection==='app-server'?'app-server':'desktop';
  $('#session-edit-connection').disabled=s.connection!=='app-server';
  $('#session-edit-binding').textContent=`${s.provider} · ${folderText(s)} · ID ${s.nativeId||t('agents.edit.noNativeId')}`;
  editSessionConnection();
  $('#session-edit-dialog').showModal();
}
export function renderReadiness(data, test) {
  const checks = data.checks.map(
    c => test?.status === 'succeeded'
      && (c.id === 'roundtrip' || (c.id === 'login' && c.status === 'unknown'))
      ? {...c, status:'ready', detail:c.id==='roundtrip'?test.reason:t('agents.ready.loginByReply'), action:null}
      : c
  );
  const labels = { ready: t('agents.ready.ready'), blocked: t('agents.ready.blocked'), unknown: t('agents.ready.unknown') };
  return `<div class="readiness-grid">`
    + `${
      checks.map(c => `<div class="readiness-step"><strong>${esc(c.label)}</strong>`
        + `<span class="badge ${c.status === 'blocked' ? 'danger' : c.status === 'ready' ? 'success' : ''}">${labels[c.status] || t('agents.ready.unknown')}</span>`
        + `<p>${esc(c.detail)}</p>${c.action ? `<p class="next-action">${esc(c.action)}</p>` : ''}</div>`).join('')
    }`
    + `</div><p class="hint">${t('agents.ready.summary', time(data.checkedAt))}${test ? ` · ${modelCallLabel(test)}` : ''}</p>`;
}
export function manualStatus(s) {
  return ({
    registered: t('agents.manual.registered'),
    waiting: t('agents.manual.waiting'),
    expired: t('agents.manual.expired'),
    needs_invite: t('agents.manual.needsInvite')
  })[s.registration?.status]
    || t('agents.manual.default');
}
export function connectionDetails(s) {
  const c = s.connectionTest;
  if (s.connectionIssue?.message) return s.connectionIssue.message;
  if (c?.status === 'succeeded' && s.state === 'disconnected') return t('agents.connect.passedBefore', time(c.finishedAt));
  if (!c) return s.nativeId ? t('agents.connect.knownId') : t('agents.connect.fresh');
  const phase = { preflight: t('agents.connect.phase.preflight'), response: t('agents.connect.phase.response'), resume: t('agents.connect.phase.resume') };
  return `${c.status === 'running' ? phase[c.phase] || t('agents.connect.checking') : c.reason || t('agents.connect.unknown')} · ${modelCallLabel(c)}`;
}
// CLI connection tests and manual registration apply only to CLI-managed and mailbox sessions; app sessions keep their own controls.
export function sessionStatus(s) {
  if (s.state === 'approval_required') return approvalNotice(s, ui.state?.deliveries || [], ui.state?.projects || []) + (s.interface === 'app' || s.transport === 'mailbox' ? '' : `<p>${esc(connectionDetails(s))}</p>`);
  if (s.transport === 'mailbox') return `<p>${esc(manualStatus(s))}</p>`;
  if (s.interface === 'app') return '';
  return `<p>${esc(connectionDetails(s))}</p>`
    + `${
      s.connectionTest?.readiness
        ? `<details><summary>${t('agents.connect.readinessResult')}</summary>${renderReadiness(s.connectionTest.readiness, s.connectionTest)}</details>`
        : ''
    }`;
}
export function sessionTools(s) {
  if (s.transport === 'mailbox') return `<button data-invite="${esc(s.id)}">${s.registration?.status === 'expired' ? t('agents.tools.inviteAgain') : t('agents.tools.inviteOpen')}</button>`
    + `${s.registration?.status === 'registered' ? `<button data-copy-work="${esc(s.id)}">${t('agents.tools.copyWork')}</button>` : ''}<button data-focus-connect="${esc(s.id)}`
    + `">${t('agents.tools.useManaged')}</button>`;
  if (s.interface === 'app') return '';
  const used = ui.state.runs.some(r => !['completed','cancelled','limit_reached'].includes(r.status) && [r.sessionId, r.reviewerId, r.workerId].includes(s.id));
  const busy = testBusy(s, used);
  const ready = s.state === 'idle' && s.connectionTest?.status === 'succeeded';
  return `${ready ? `<button class="primary" data-use-session="${esc(s.id)}">${t('agents.tools.makeGoal')}</button>` : ''}`
    + advanced(`session-tools:${s.id}`, t('agents.tools.advanced'), `<button data-check-session="${esc(s.id)}">${t('agents.tools.check')}</button>`
      + `<button data-test-session="${esc(s.id)}" ${busy ? 'disabled' : ''}>${t('agents.tools.test')}</button>`);
}
// 파일 수정 허용 켜기·끄기 버튼(관리 에이전트만). 서버가 진행 중 목표가 있으면 거절한다.
const modeButton=s=>`<button data-session-mode="${esc(s.id)}" data-to="${s.mode==='read-only'?'workspace-write':'read-only'}">`
  + `${s.mode==='read-only'?t('agents.mode.allow'):t('agents.mode.disallow')}</button>`;
// 모델·추론 강도(WO-10): CLI 세션만 바꿀 수 있다. 앱 연결은 앱에서 정하므로 칸을 숨긴다. 선택지는 서버 카탈로그(/api/agents/models).
// 모델 칸과 목록 상태 한 줄(공용 모델 칸). 목록을 다시 불러오면 같은 칸을 새 목록으로 다시 그린다(입력 중인 값은 그대로 둔다).
function paintSessionModel(s, entry, { keepTyped = false } = {}) {
  const box = $('#session-model-field'), typed = keepTyped ? box.querySelector('#session-model')?.value : undefined;      // 창을 열 때는 그 에이전트의 값(s.model), 목록을 다시 그릴 때만 입력 중인 값을 유지한다
  box.innerHTML = modelField({ entry, attrs: 'id="session-model"', value: typed ?? (s.model || ''), catalog: ui.models, provider: s.provider, label: t('labels.model.label'), placeholder: entry.models.length ? t('agents.model.providerDefault') : modelPlaceholder(entry, { name: PROVIDER_NAMES[s.provider] }) })
    + modelFieldFooter(s.provider, entry);
}
document.addEventListener('models-updated', () => {
  const s = ui.modelSessionId && (ui.state?.sessions || []).find(x => x.id === ui.modelSessionId);
  if (s && $('#session-model-dialog')?.open) paintSessionModel(s, ui.models?.[s.provider] || { models: [], efforts: [] }, { keepTyped: true });
});
export function openSessionModel(key) {
  const s = ui.state.sessions.find(s => s.id === key);
  if (!s) throw new Error(t('agents.edit.notFound'));
  const entry = ui.models?.[s.provider] || { models: [], efforts: [] };
  ui.modelSessionId = key;
  $('#session-model-target').textContent = `${s.name} · ${s.provider}`;
  paintSessionModel(s, entry);
  $('#session-model-help').innerHTML = entry.models.length ? '' : modelHelp(PROVIDER_NAMES[s.provider] || t('agents.model.provider'), entry);
  const efforts = entry.efforts.length ? entry.efforts : (s.effort ? [s.effort] : []);
  $('#session-effort').innerHTML = `<option value="">${t('agents.model.providerDefault')}</option>` + efforts.map(e => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
  $('#session-effort').value = s.effort || '';
  $('#session-model-status').textContent = '';
  $('#session-model-dialog').showModal();
}
export async function loadModels() {
  if (ui.models) return ui.models;
  ui.models = (await api('/agents/models')).catalog;
  return ui.models;
}
// 목록·실행 화면용 모델 한 줄: 앱 연결은 "앱에서 정함", 값이 없으면 "공급자 기본".
export function sessionModelText(s) {
  if (s.interface === 'app') return t('agents.model.fromApp');
  if (!s.model && !s.effort) return t('agents.model.lineDefault');
  const label = s.model ? modelDisplayName(s.provider, s.model, ui.models?.[s.provider]?.models.find(m => m.id === s.model)?.label) : t('agents.model.providerDefault');
  return t('agents.model.line', label, s.effort);
}
export const sessionCard = s => `<section class="card session-row" data-session-id="${esc(s.id)}"><div><h3>${esc(s.name)}</h3>`
      + `<p class="hint">${esc(SESSION_ROLE_NAMES[s.role]||t('agents.card.earlier'))}${s.instructions?' · '+esc(s.instructions):''}`
      + `</p>${badge(s.state)} <span class="pill">${sessionRoute(s)}</span>${sessionStatus(s)}${summaryAbandonedNotice(s, ui.state.deliveries)}`
      + `<div class="small-value">${esc(s.provider)} · ${esc(sessionModelText(s))} · ${s.mode==='read-only'?t('agents.card.readOnly'):t('agents.card.canWrite')} · `
      + `${s.authMode==='api'?t('agents.card.api'):t('agents.card.subscription')}<br>${esc(folderText(s))}<br><code>${esc(s.nativeId||t('agents.card.noNativeId'))}</code></div>`
      + `<p class="hint">${t('agents.card.internal', esc(s.id.slice(0,8)), esc(s.instance.slice(0,8)))}${s.identitySource==='self_report'?t('agents.card.selfReport'):''}</p></div>`
      + `<div class="session-actions">`
      + `<button data-edit-session="${esc(s.id)}">${t('agents.card.edit')}</button>`
      + `${s.transport==='managed'?modeButton(s):''}`
      + `${(s.connectionCapabilities?.modelControl ?? (s.transport==='managed'&&s.interface!=='app'))?`<button data-session-model="${esc(s.id)}">${t('agents.card.changeModel')}</button>`:''}`
      + `${s.transport==='managed'?`<button data-reconnect="${esc(s.id)}"${s.state==='terminal'?' data-terminal-held':''} ${
        s.state==='working'||(s.state==='unknown'&&!summaryAbandoned(s, ui.state.deliveries))?'disabled':''}>${t('agents.card.checkConnection')}</button>`:''}`
      + terminalButton(s,{os:ui.state.platform?.os,publicOrigin:ui.publicOrigin===true,deliveries:ui.state.deliveries||[]})
      + `${sessionTools(s)}${s.appUrl?`<p><a href="${esc(s.appUrl)}" target="_blank" rel="noopener noreferrer">${t('agents.card.openApp')}</a></p>`:''}</div></section>`;
if (typeof document !== 'undefined') document.addEventListener('click', async event => {
  const button = event.target.closest('[data-clear-approval]');
  if (!button) return;
  button.disabled = true;
  try { await api(`/sessions/${encodeURIComponent(button.dataset.clearApproval)}/clear-approval`, {});toast(t('agents.approval.cleared')); } catch (error) { toast(error.message || t('agents.approval.clearFailed')); }
  await refresh();
});
// 모델 이름 표시용 카탈로그를 한 번 읽어 오고 다시 그린다(못 읽으면 ID로 보이고, 다음에 이 화면을 그릴 때 다시 읽는다).
export function ensureModels(redraw) {
  if (ui.models || ui.modelsLoading) return;
  ui.modelsLoading = true;
  loadModels().then(redraw, () => {}).finally(() => { ui.modelsLoading = false; });
}
export function renderSessions() {
  if (!ui.state || ui.currentView !== 'sessions') return;      // 에이전트 화면을 보고 있을 때만 그린다(화면을 여는 순간 view()가 한 번 그린다)
  ensureModels(renderSessions);
  const rows = [];
  const archived = ui.state.sessions.filter(s => s.archivedAt).length;      // 보관한 에이전트는 누를 때만 보인다
  const toggle = $('#session-archived-toggle');
  toggle.hidden = !archived;
  toggle.textContent = ui.showArchived ? t('agents.list.hideArchived') : t('agents.list.showArchived', archived);
  toggle.onclick = () => { ui.showArchived = !ui.showArchived; renderSessions(); };
  for (const group of agentGroups(ui.state.sessions.filter(s => ui.showArchived || !s.archivedAt), ui.state)) {      // 프로젝트별로 묶고 그 안에서 총괄 → 실행 → 리뷰
    rows.push({ id: `group:${group.id || 'none'}`, header: true, name: group.title });
    for (const { session: s } of group.items) rows.push({ id: s.id, name: agentDisplayName(s, ui.state), meta: `${PROVIDER_NAMES[s.provider] || s.provider} · ${s.archivedAt ? t('agents.list.archived') : agentStateText(s.state)}`, usage: '' });
  }
  updateAgentRows($('#session-list'), rows);
  detailController?.render();
  syncActions();
  if (ui.testedSessionId) {
    const s = ui.state.sessions.find(s => s.id === ui.testedSessionId);
    if (s) {
      $('#connection-diagnosis').hidden = false;
      $('#connection-diagnosis').innerHTML = `<p role="status"><strong>${esc(connectionDetails(s))}</strong>`
        + `</p>`
        + `${s.connectionTest?.status === 'succeeded' ? `<button type="button" class="primary" data-use-session="${esc(s.id)}">${t('agents.connect.useStep')}</button>` : ''}`
        + `${s.connectionTest?.readiness ? renderReadiness(s.connectionTest.readiness, s.connectionTest) : ''}`;
    }
  }
}
export function connectionInput() {
  return { provider: $('#connect-provider').value, cwd: $('#connect-cwd').value, authMode: $('#connect-auth').value, mode: $('#connect-mode').value, ...(currentLocale() === 'en' ? { language: 'en' } : {}) };
}
export function invalidateReadiness() {
  ui.diagnosisSeq++;
  ui.connectionReadiness = null;
  ui.testedSessionId = null;
  $('#create-tested-session').disabled = true;
  $('#connection-diagnosis').hidden = true;
}
export async function diagnoseConnection() {
  const button = $('#diagnose-connection'), input = connectionInput(), ticket = ++ui.diagnosisSeq;
  button.disabled = true;
  try {
    ui.testedSessionId = null;
    const result = await api('/diagnose', input);
    if (ticket !== ui.diagnosisSeq || JSON.stringify(input) !== JSON.stringify(connectionInput())) return;
    ui.connectionReadiness = { input, result };
    $('#connection-diagnosis').hidden = false;
    $('#connection-diagnosis').innerHTML = renderReadiness(ui.connectionReadiness.result);
    $('#create-tested-session').disabled = !ui.connectionReadiness.result.canTest;
  } finally {
    button.disabled = false;
  }
}
export function renderAdapters() {
  $('#adapter-list').innerHTML=`<div class="support-grid">`
    + `${
      ui.state.adapters.map(a=>`<section class="card"><div class="eyebrow">${esc(a.provider.toUpperCase())}</div>`
        + `<h2>${esc(a.provider==='claude'?'Claude Code':a.provider==='gemini'?'Gemini CLI':a.provider==='antigravity'?'Antigravity':'Codex')}</h2><p>${a.installed?t('agents.adapter.installed'):t('agents.adapter.missing')}</p>`
        + `<code>${esc(a.version||'—')}</code><hr><p>${esc(a.reason)}</p>`
        + `<p class="hint">${t('agents.adapter.existing', esc(a.existing))}<br>${t('agents.adapter.app', esc(a.app))}<br>${t('agents.adapter.remote', esc(a.remote))}</p></section>`).join('')
    }`
    + `</div>`;
}
export async function browseFolder(value) {
  const data=await api(`/folders?path=${encodeURIComponent(value)}`);
  ui.folderPath=data.cwd;
  $('#folder-path').value=ui.folderPath;
  $('#folder-list').innerHTML=`<button data-folder="${esc(data.parent)}">${t('agents.folder.up')}</button>`+data.folders.map(
    f=>`<button data-folder="${esc(f.path)}">▱ ${esc(f.name)}</button>`
  ).join('');
}
export function registration(info) {
  const sessionId = info.session?.id || info.sessionId;
  const session = info.session || ui.state.sessions.find(s => s.id === sessionId);
  const provider = info.provider || session.provider;
  $('#mailbox-provider').value = provider;
  $('#mailbox-cwd').value = info.cwd || session.cwd;
  $('#mailbox-interface').value = info.interface || session.interface;
  $('#registration-target').textContent = t('agents.register.target', provider, info.cwd || session.cwd);
  ui.registrationDraft = { ...info, sessionId, instance: info.session?.instance || info.instance, cwd: info.session?.cwd || info.cwd };
  $('#manual-connection').open = true;
  $('#registration-info').hidden = false;
  $('#registration-info').scrollIntoView({block:'start'});
  $('#registration-prompt').textContent = t('agents.register.promptIntro', provider, ui.state.helperPath)
    + `${JSON.stringify({ url: location.origin, code: info.code, provider, nativeId: t('agents.register.nativeIdSlot'), cwd: ui.registrationDraft.cwd }, null, 2)}`
    + t('agents.register.promptOutro');
  updateRegistrationStatus();
}
export function updateRegistrationStatus() {
  if (!ui.registrationDraft) return;
  const session = ui.state?.sessions.find(s => s.id === ui.registrationDraft.sessionId);
  const expired = Date.now() >= ui.registrationDraft.expiresAt;
  const success = session?.registration?.status === 'registered' && session.instance !== ui.registrationDraft.instance;
  $('#registration-status').textContent = success
    ? t('agents.register.success')
    : expired
    ? t('agents.register.expired')
    : t('agents.register.waiting', Math.max(1, Math.ceil((ui.registrationDraft.expiresAt - Date.now()) / 1000)));
  $('#copy-registration').disabled = expired || success;
}

let detailController = null, syncActions = () => {};
export function configureSessions({ refresh, syncActions:sync = () => {} }) {
  syncActions = sync;
  detailController?.dispose();
  const next = createSessionDetail({ document, window, $, ui, api, toast, refresh, esc, sessionCard, updateSessionCard, providerLabels:PROVIDER_NAMES });
  detailController = next;
  return () => { next.dispose(); if (detailController === next) detailController = null; };
}
