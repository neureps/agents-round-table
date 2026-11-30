// 1-Depth 프로젝트 실시간 통합 대화방 컨트롤러 (상태, 이벤트, 증분 스트림 연동).
// 타이핑 무간섭 불변식 준수: textarea DOM은 마운트 후 절대 재생성·덮어쓰지 않는다.
// 한글 IME 조합 중(isComposing, keyCode 229) 전송 방지.

import { renderProgressLine, projectProgress, planPosition } from './render-progress.js';
import { api, apiRevalidated, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { authIdentity } from '../shared/auth-identity.js';
import {
  chatEntrySnapshot,
  renderProjectChatHeader,
  renderProjectChatFeed,
  renderProjectChatComposer
} from './render-project-chat.js';
import { t } from '../i18n/index.js';
import { confirmChatCancel } from './chat-cancel-confirm.js';

function genUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

const state = {
  projectId: null,
  tab: 'all',
  paused: false,
  sending: false,
  targetRole: 'coordinator',
  viewData: null,
  snapshot: null, unread: 0, panel: null, generation:0, sequence:0, timer:null, auth:null, refreshPromise:null, refreshAgain:false
};
const drafts=new Map(),requests=new Map();
const key=(auth,project)=>JSON.stringify([auth,project]);
let statusObserver, summaryObserver;

function syncSummaryButton() {
  const button=state.panel?.querySelector('[data-chat-summary]');
  const summary=globalThis.document?.querySelector('#work-summary');
  if (button) button.hidden=!(summary?.children?.length && summary.getClientRects?.().length);
}

function observeChatLayout() {
  const doc=globalThis.document, notice=doc?.querySelector('#lifecycle-notice');
  if (notice && !statusObserver && globalThis.ResizeObserver) {
    const update=()=>doc.documentElement.style.setProperty('--work-status-height', `${notice.hidden ? 0 : notice.getBoundingClientRect().height}px`);
    statusObserver=new ResizeObserver(update);statusObserver.observe(notice);update();
  }
  const summary=doc?.querySelector('#work-summary');
  if (summary && !summaryObserver && globalThis.MutationObserver) {
    summaryObserver=new MutationObserver(syncSummaryButton);
    summaryObserver.observe(summary,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden']});
  }
  syncSummaryButton();
}

export async function fetchProjectChat(projectId) {
  if (!projectId) return null;
  try {
    return await apiRevalidated(`/projects/${encodeURIComponent(projectId)}/chat?role=all&limit=50`);
  } catch {
    return null;
  }
}

function updateHeaderAndFeed() {
  if (!state.panel || !state.viewData) return;
  const headerBox = state.panel.querySelector('[data-chat-header-box]');
  const feedBox = state.panel.querySelector('[data-chat-feed-box]');

  if (headerBox) {
    const active=globalThis.document?.activeElement;
    const focusSelector=headerBox.contains?.(active) ? (active.matches?.('[data-chat-tab]') ? `[data-chat-tab="${active.dataset.chatTab}"]`
      : active.matches?.('[data-chat-pause]') ? '[data-chat-pause]' : active.matches?.('[data-chat-summary]') ? '[data-chat-summary]' : null) : null;
    headerBox.innerHTML = renderProjectChatHeader(state.viewData, {
      activeTab: state.tab,
      paused: state.paused
    });
    syncSummaryButton();
    paintNow();
    if (focusSelector) headerBox.querySelector(focusSelector)?.focus({preventScroll:true});
  }
  if (feedBox) {
    const bottom = feedBox.scrollHeight - feedBox.scrollTop - feedBox.clientHeight < 3;
    const rows = [...(feedBox.querySelectorAll?.('[data-chat-row]') || [])];
    const top = feedBox.getBoundingClientRect?.().top || 0;
    const anchor = rows.find(row => row.getBoundingClientRect().bottom > top);
    const anchorKey = anchor?.dataset.chatRow, offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
    const open = new Set(rows.filter(row => row.querySelector('details')?.open).map(row => row.dataset.chatRow));
    const focusedKey = rows.find(row => row.contains?.(globalThis.document?.activeElement))?.dataset.chatRow;
    feedBox.innerHTML = renderProjectChatFeed(state.viewData.deliveries, {
      tab: state.tab, bundles: state.viewData.bundles || [], notes: state.viewData.notes || []
    });
    const nextRows = [...(feedBox.querySelectorAll?.('[data-chat-row]') || [])];
    for (const row of nextRows) if (open.has(row.dataset.chatRow)) { const detail = row.querySelector('details'); if (detail) detail.open = true; }
    const snapshot = chatEntrySnapshot(state.viewData.deliveries, {tab:state.tab}, state.snapshot);
    if (state.snapshot && (state.paused || !bottom)) state.unread += snapshot.added;
    state.snapshot = snapshot;
    if (!state.paused && bottom) { feedBox.scrollTop = feedBox.scrollHeight; state.unread = 0; }
    else if (anchorKey) { const replacement = nextRows.find(row => row.dataset.chatRow === anchorKey);
      if (replacement) feedBox.scrollTop += replacement.getBoundingClientRect().top - top - offset; }
    if (focusedKey) nextRows.find(row => row.dataset.chatRow === focusedKey)?.querySelector('summary')?.focus({preventScroll:true});
    updateJump(feedBox);
  }
}

// 대화 맨 위에 고정한 「지금 하는 일」 한 줄. 스트림 신호로 진행이 바뀌면 이 줄만 다시 그린다.
export function paintNow() {
  const box = state.panel?.querySelector('[data-chat-now]');
  if (!box) return;
  const html = renderProgressLine(projectProgress(ui.state, state.projectId), planPosition(ui.state?.projects?.find(p => p.id === state.projectId), ui.state?.runs || []));
  box.hidden = !html;
  if (box.innerHTML !== html) box.innerHTML = html;
}
// 화면을 떠났다가 다시 열면 필터는 「전체」다(고른 필터는 그 화면을 보는 동안만 남는다).
export function resetChatFilter() {
  if (state.tab === 'all') return;
  state.tab = 'all';state.snapshot = null;state.unread = 0;
  updateHeaderAndFeed();
}

function updateJump(feedBox) {
  const button = state.panel?.querySelector('[data-chat-jump]');
  if (!button || !feedBox) return;
  const bottom = feedBox.scrollHeight - feedBox.scrollTop - feedBox.clientHeight < 3;
  if (bottom) state.unread = 0;
  button.hidden = bottom;
  button.textContent = state.unread ? `${t('chat.panel.latest')} (${state.unread})` : t('chat.panel.latest');
}

export function unmountProjectChat(panel) {
  if (!panel) return;
  const input=panel.querySelector('[data-chat-input]');
  if(input && state.projectId)drafts.set(key(state.auth,state.projectId),input.value);
  state.generation++;delete panel.dataset.mountedProjectId;panel.innerHTML='';panel.hidden=true;
  state.projectId=null;state.panel=null;state.viewData=null;
}
export async function mountProjectChat(panel, projectId) {
  if(!panel||!projectId)return;
  const auth=authIdentity(ui), changed=state.projectId!==projectId || state.panel!==panel || state.auth!==auth
    || panel.dataset.mountedProjectId!==projectId || !panel.querySelector('[data-chat-composer-box]');
  if(changed){
    const old=state.panel?.querySelector('[data-chat-input]');if(old && state.projectId)drafts.set(key(state.auth,state.projectId),old.value);
    state.generation++;state.projectId=projectId;state.panel=panel;state.auth=auth;state.tab='all';state.paused=false;state.targetRole='coordinator';state.viewData=null;state.snapshot=null;state.unread=0;
    panel.dataset.mountedProjectId=projectId;
    panel.innerHTML=`<div data-chat-header-box></div><div class="chat-now" data-chat-now role="status" aria-live="polite" hidden></div><div class="chat-feed-wrap"><div data-chat-feed-box class="chat-feed-box" tabindex="0" aria-label="${t('chat.panel.feed')}"></div><div class="chat-jump"><button type="button" data-chat-jump hidden>${t('chat.panel.latest')}</button></div></div><div data-chat-composer-box></div>`;
    if(!panel.dataset.chatEventsBound){panel.dataset.chatEventsBound='1';setupEvents(panel);}
    const composer=panel.querySelector('[data-chat-composer-box]');
    if(composer){composer.innerHTML=renderProjectChatComposer({participants:{}},{targetRole:state.targetRole});
      const input=composer.querySelector('[data-chat-input]');if(input){input.value=drafts.get(key(auth,projectId)) || '';input.disabled=true;}
      const send=composer.querySelector('[data-chat-send]');if(send)send.disabled=true;}
  }
  observeChatLayout();
  await refreshProjectChat();
}
async function refreshProjectChat() {
  if(state.refreshPromise){state.refreshAgain=true;return state.refreshPromise;}
  state.refreshPromise=(async()=>{do {state.refreshAgain=false;await refreshProjectChatOnce();} while(state.refreshAgain);})();
  try {await state.refreshPromise;} finally {state.refreshPromise=null;}
}
async function refreshProjectChatOnce() {
  const projectId=state.projectId, panel=state.panel, auth=state.auth, generation=state.generation, seq=++state.sequence;
  if(!projectId || !panel)return;
  if(auth!==authIdentity(ui)){unmountProjectChat(panel);return;}
  const data=await fetchProjectChat(projectId);
  if(!data || generation!==state.generation || seq!==state.sequence || panel!==state.panel || projectId!==state.projectId
    || auth!==state.auth || auth!==authIdentity(ui))return;
  state.viewData=data;updateHeaderAndFeed();
  const worker=panel.querySelector('[data-chat-target] option[value="worker"]');
  if(worker){const p=data.participants?.worker;worker.disabled=!p || p.chatSupported===false;worker.textContent=!p?t('chat.composer.workerLater'):p.chatSupported===false?t('chat.composer.workerNoChat'):t('chat.composer.toWorker');}
  const coord=panel.querySelector('[data-chat-target] option[value="coordinator"]');
  if(coord){const p=data.participants?.coordinator;coord.disabled=!p || p.chatSupported===false;coord.textContent=p && p.chatSupported!==false?t('chat.composer.toCoordinator'):t('chat.composer.coordinatorNoChat');}
  const select=panel.querySelector('[data-chat-target]');
  if(select?.selectedOptions?.[0]?.disabled) {const available=[...select.options].find(option=>!option.disabled);if(available){select.value=available.value;state.targetRole=available.value;}}
  const input=panel.querySelector('[data-chat-input]'),send=panel.querySelector('[data-chat-send]');
  const supported=data.participants?.[state.targetRole]?.chatSupported !== false && Boolean(data.participants?.[state.targetRole]);
  if(input)input.disabled=!supported;if(send)send.disabled=!supported || state.sending;
}

function setupEvents(panel) {
  panel.addEventListener('click', async e => {
    const summaryButton=e.target.closest('[data-chat-summary]');
    if (summaryButton) {
      const summary=globalThis.document?.querySelector('#work-summary');
      if (summary?.children?.length && summary.getClientRects().length) {
        summary.scrollIntoView({block:'start'});summary.focus({preventScroll:true});
      }
      return;
    }
    const jump=e.target.closest('[data-chat-jump]');
    if (jump) { const feed=panel.querySelector('[data-chat-feed-box]'); if(feed){feed.scrollTop=feed.scrollHeight;state.unread=0;feed.focus?.({preventScroll:true});updateJump(feed);} return; }
    const close=e.target.closest('[data-chat-close]');
    if(close && state.projectId){close.disabled=true;try{await api(`/projects/${encodeURIComponent(state.projectId)}/chat/${encodeURIComponent(close.dataset.chatClose)}/close`,{});await refreshProjectChat();}catch(error){toast(error.message || t('chat.panel.closeFailed'),true);close.disabled=false;}return;}
    const resend = e.target.closest('[data-chat-resend]');
    if (resend && state.projectId) {      // 전송되지 않은 내 메시지를 같은 대상에게 새 요청으로 다시 보낸다(원문 그대로)
      const text = resend.dataset.chatResendText || resend.closest('.chat-msg')?.querySelector('.chat-msg-body')?.textContent?.trim(), role = resend.dataset.chatResendRole || state.targetRole;
      if (!text) return;
      resend.disabled = true;
      try { await api(`/projects/${encodeURIComponent(state.projectId)}/chat`, { requestId: genUUID(), targetRole: role, text }); toast(t('chat.panel.resent')); }
      catch (error) { toast(error.message || t('chat.panel.resendFailed'), true); resend.disabled = false; }
      await refreshProjectChat();
      return;
    }
    const actionButton = e.target.closest('[data-chat-action-apply], [data-chat-action-cancel]');
    if (actionButton && state.projectId) {
      const applying = actionButton.dataset.chatActionApply !== undefined, actionId = actionButton.dataset.chatActionApply ?? actionButton.dataset.chatActionCancel;
      if (!applying && actionButton.dataset.chatActionConfirm !== undefined && !confirmChatCancel(actionButton)) return;      // 기다리는 지시 취소는 두 번 눌러야 한다
      actionButton.disabled = true;
      try { await api(`/projects/${encodeURIComponent(state.projectId)}/chat/actions/${encodeURIComponent(actionId)}`, { decision: applying ? 'apply' : 'cancel' }); }
      catch (error) { toast(error.message, true); }
      finally { actionButton.disabled = false; }
      await refreshProjectChat();
      return;
    }
    const tabBtn = e.target.closest('[data-chat-tab]');
    if (tabBtn) {
      if (state.tab !== tabBtn.dataset.chatTab) { state.tab = tabBtn.dataset.chatTab; state.snapshot=null;state.unread=0; }
      updateHeaderAndFeed();
      return;
    }

    const pauseBtn = e.target.closest('[data-chat-pause]');
    if (pauseBtn) {
      state.paused = !state.paused;
      updateHeaderAndFeed();
      return;
    }
  });

  panel.addEventListener('scroll', e => { if (e.target.matches?.('[data-chat-feed-box]')) updateJump(e.target); }, true);

  panel.addEventListener('input', e => {
    if(e.target.matches?.('[data-chat-input]') && state.projectId) {const k=key(state.auth,state.projectId);drafts.set(k,e.target.value);
      if(requests.get(k)?.text!==e.target.value.trim())requests.delete(k);}
  });
  panel.addEventListener('change', e => {
    const targetSelect = e.target.closest('[data-chat-target]');
    if (targetSelect) {
      state.targetRole = targetSelect.value;
      void refreshProjectChat();
    }
  });

  panel.addEventListener('submit', async e => {
    const form = e.target.closest('[data-chat-form]');
    if (!form) return;
    e.preventDefault();
    await sendChat();
  });

  panel.addEventListener('keydown', async e => {
    const input = e.target.closest('[data-chat-input]');
    if (input && e.key === 'Enter' && !e.shiftKey) {
      // 한국어 IME 조합 중복 전송 방지
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      await sendChat();
    }
  });
}

async function sendChat() {
  if(!state.panel || state.sending || !state.projectId || state.auth!==authIdentity(ui))return;
  const panel=state.panel,input=panel.querySelector('[data-chat-input]'),button=panel.querySelector('[data-chat-send]');
  const message=(input?.value || '').trim(),projectId=state.projectId,auth=state.auth,generation=state.generation,role=state.targetRole,k=key(auth,projectId);
  if(!message || input.disabled)return;
  let request=requests.get(k);if(!request || request.text!==message || request.targetRole!==role) {
    request={requestId:genUUID(),targetRole:role,text:message};requests.set(k,request);
  }
  state.sending=true;if(button){button.disabled=true;button.textContent=t('chat.composer.sending');}
  try {
    await api(`/projects/${encodeURIComponent(projectId)}/chat`,request);
    panel.querySelector('[data-chat-send-error]')?.remove();
    if(requests.get(k)===request)requests.delete(k);
    if((drafts.get(k)||'').trim()===message)drafts.delete(k);
    if(state.projectId===projectId && state.auth===auth && state.panel?.querySelector('[data-chat-input]')?.value.trim()===message) state.panel.querySelector('[data-chat-input]').value='';
    if(state.generation===generation && state.panel===panel && auth===authIdentity(ui)) {
      if(input.value.trim()===message)input.value='';await refreshProjectChat();
    }
  } catch(error){
    if(state.generation===generation && auth===authIdentity(ui)) {
      const reason=error.message || t('chat.panel.sendFailed');toast(reason,true);
      // 토스트는 곧 사라진다: 입력칸 아래에 「전송되지 않음」을 남기고 글은 그대로 둔다(보내기를 다시 누르면 같은 요청 번호로 다시 보낸다).
      let note=panel.querySelector('[data-chat-send-error]');
      if(!note && input){note=document.createElement('p');note.className='hint';note.setAttribute('data-chat-send-error','');note.setAttribute('role','alert');input.insertAdjacentElement('afterend',note);}
      if(note)note.textContent=t('chat.panel.notSentNote', reason);
    }
  }
  finally {state.sending=false;if(button?.isConnected){button.disabled=!state.viewData?.participants?.[state.targetRole] || state.viewData.participants[state.targetRole].chatSupported===false;button.textContent=t('chat.composer.send');}}
}
export function projectChatSignal(signal) {
  if(signal?.kind!=='delivery.event' || !state.projectId || state.timer)return;
  state.timer=setTimeout(()=>{state.timer=null;void refreshProjectChat();},250);
}
