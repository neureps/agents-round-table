// 결정함 패널과 답 보내기.
import { accessChoice } from '../render-access-offer.js';
import { armButton, disarmButton, CONFIRM_MS } from '../../lib/confirm-button.js';
import { $ } from '../../shared/format.js';
import { paint, refocus } from '../../lib/region.js';
import { api, toast } from '../../shared/api.js';
import { refresh, view } from '../../lib/bus.js';
import { KIND_TITLE, decisionLine, renderDecisionCards, renderDecisionNotice, renderStallNotes, sheetOrder } from '../render-decisions.js';
import { restoreSetup } from '../intake-setup.js';
import { ui } from '../../ui.js';
import { relayDecisionHtml, refreshRelayDecisions } from '../relay-decisions.js';
import { lockCard, unlockCard, restorePlanDrafts, decisionFieldBox } from '../decision-card.js';
import { cancelAutoClose, closeWhenDone, openSheet, sheetOpen, updateBell } from '../sheet.js';
import { nodeFilter } from './common.js';
import { deferWhileBusy } from '../model-field.js';
import { t } from '../../i18n/index.js';

export const notifiedDecisions=new Set();

export function renderAttention(){
  refreshRelayDecisions(renderAttention,nodeFilter());
  const failed=ui.decisionsFailed===true,items=failed?[]:ui.decisions.items;      // 불러오지 못했으면 이전 목록 대신 오류를 보인다
  const panel=$('#decision-alerts'),notice={failed,errors:ui.decisions.errors||[]};
  if(items.some(i=>i.kind==='intakesetup')&&!ui.models&&!ui.modelsLoading){      // 총괄 모델 선택지(카탈로그)를 한 번 읽어 와 다시 그린다
    ui.modelsLoading=true;
    api('/agents/models').then(done=>{ui.models=done.catalog;},()=>{ui.models=Object.fromEntries(['codex','claude','antigravity','gemini'].map(provider=>[provider,{models:[],efforts:[],defaults:{},status:'failed'}]));}).finally(()=>{ui.modelsLoading=false;renderAttention();});
  }
  const html=renderDecisionNotice(notice)+renderDecisionCards(sheetOrder(items),{catalog:ui.models})+relayDecisionHtml(nodeFilter())+renderStallNotes(ui.state?.projects);
  $('#sheet-empty').hidden=Boolean(html);
  updateBell();
  if(ui.decisions.counts.here>0)cancelAutoClose();
  const deferPaint=panel.dataset.html!==html&&deferWhileBusy(renderAttention);      // 모델 목록이 열려 있거나 직접 입력 중이면 칸을 다시 그리지 않는다(닫히면 한 번 그린다, D23)
  if(!deferPaint)paint(panel,html,{folds:true,around:draw=>{
    // 입력 중인 글과 열린 입력칸은 목록이 새로 그려져도 남긴다(10초마다 다시 읽는다).
    const boxes=[...panel.querySelectorAll('[data-decision-text]')];
    const active=document.activeElement;
    const activeCard=active?.closest?.('[data-decision-card]');
    const activeButton=activeCard && panel.contains(activeCard) && active?.matches?.('[data-decision-suggest], [data-decision-option], [data-scope-toggle], [data-scope-suggestion]')
      ? { card:activeCard.dataset.decisionCard, suggestion:active.matches('[data-decision-suggest]'), option:active.dataset.decisionOption,
        scopeToggle:active.matches('[data-scope-toggle]'),scopeChoice:active.dataset.scopeSuggestion } : null;
    // 글·커서·포커스는 data-k(lib/region.js)가 지키고, 입력칸을 연 것과 추천 목록을 연 것만 여기서 지킨다.
    const kept=new Map(boxes.map(el=>[el.dataset.decisionText,{open:!decisionFieldBox(el).hidden,
      scopeOpen:el.closest('[data-decision-card]')?.querySelector('[data-scope-list]')?.hidden===false}]));
    const activeSetup=active?.closest?.('[data-setup]');
    const setupSelector=active?.dataset?.setupField ? `[data-setup-field="${CSS.escape(active.dataset.setupField)}"]`
      : active?.dataset?.setupRole && active?.dataset?.setupRoleField ? `[data-setup-role="${CSS.escape(active.dataset.setupRole)}"][data-setup-role-field="${CSS.escape(active.dataset.setupRoleField)}"]`
      : active?.dataset?.setupWorkmode ? `[data-setup-workmode="${CSS.escape(active.dataset.setupWorkmode)}"]`
      : active?.dataset?.setupKind ? `[data-setup-kind="${CSS.escape(active.dataset.setupKind)}"]`
      : active?.matches?.('[data-models-refresh]') ? '[data-models-refresh]'
      : active?.matches?.('[data-setup-refresh]') ? '[data-setup-refresh]' : null;
    const setupFocus=activeSetup && panel.contains(activeSetup) && setupSelector ? {id:activeSetup.dataset.setup,selector:setupSelector,
      start:active.selectionStart,end:active.selectionEnd} : null;
    draw();      // HTML 교체와 접힘 복원(lib/region.js)
    restorePlanDrafts(panel);
    restoreArmed(panel);
    for(const card of panel.querySelectorAll('[data-setup]'))restoreSetup(card);
    if(setupFocus){
      const card=[...panel.querySelectorAll('[data-setup]')].find(el=>el.dataset.setup===setupFocus.id), field=card?.querySelector(setupFocus.selector);
      if(field){field.focus({preventScroll:true});try{field.setSelectionRange(setupFocus.start,setupFocus.end);}catch{}}
    }
    for(const el of panel.querySelectorAll('[data-decision-text]')){
      const was=kept.get(el.dataset.decisionText);
      if(!was)continue;
      if(was.open)decisionFieldBox(el).hidden=false;
      const card=el.closest('[data-decision-card]'),list=card?.querySelector('[data-scope-list]');
      if(list && was.scopeOpen){list.hidden=false;card.querySelector('[data-scope-toggle]')?.setAttribute('aria-expanded','true');}
    }
    refocus(panel);      // 칸을 다시 보이게 한 뒤에야 포커스를 받을 수 있다
    if(activeButton){
      const card=[...panel.querySelectorAll('[data-decision-card]')].find(el=>el.dataset.decisionCard===activeButton.card);
      const button=activeButton.suggestion ? card?.querySelector('[data-decision-suggest]')
        : activeButton.scopeToggle ? card?.querySelector('[data-scope-toggle]')
        : activeButton.scopeChoice!==undefined ? [...(card?.querySelectorAll('[data-scope-suggestion]') || [])].find(el=>el.dataset.scopeSuggestion===activeButton.scopeChoice)
        : [...(card?.querySelectorAll('[data-decision-option]') || [])].find(el=>el.dataset.decisionOption===activeButton.option);
      button?.focus({preventScroll:true});
    }
  }});
  for(const item of items){
    if(!item.here||!item.notify)continue;
    const key=`roundtable-decision:${item.id}`;
    let seen=notifiedDecisions.has(key);
    try{seen ||= localStorage.getItem(key)==='seen';}catch{}
    if(!seen){
      notifiedDecisions.add(key);try{localStorage.setItem(key,'seen');}catch{}
      if(!sheetOpen())toast(decisionLine(item),false,()=>openSheet(item.id));
    }
    const nativeKey=`${key}:native`;
    let nativeSeen=notifiedDecisions.has(nativeKey);
    try{nativeSeen ||= localStorage.getItem(nativeKey)==='requested';}catch{}
    if(!nativeSeen&&'Notification' in window&&Notification.permission==='granted'){
      try{
        const n=new Notification(`${t('common.appName')} · ${KIND_TITLE[item.kind]||t('chat.decide.needed')}`,{body:decisionLine(item),tag:item.runId||item.id});
        notifiedDecisions.add(nativeKey);try{localStorage.setItem(nativeKey,'requested');}catch{}
        n.onclick=()=>{window.focus();if(item.runId)ui.selectedRun=item.runId;view('goals');n.close();};
      }catch{}
    }
  }
}

let armedConfirm=null;
function showArmed(button,until=null){
  const name=String(button.querySelector?.('.opt-name')?.textContent||button.textContent||'').trim();
  armButton(button,t('chat.decide.pressAgain'),{action:name.length<=10?name:'',until,onCancel:()=>{armedConfirm=null;}});      // 긴 선택지 이름은 「확인」만
}
// 다시 그린 뒤에도 확인 대기 중인 단추는 같은 문구로 돌려 놓는다.
function restoreArmed(panel){
  if(!armedConfirm||Date.now()>=armedConfirm.until)return;
  for(const b of panel.querySelectorAll('[data-decision-option]'))
    if(b.dataset.decision===armedConfirm.id&&b.dataset.decisionOption===armedConfirm.option&&b.dataset.confirm)showArmed(b,armedConfirm.until);
}

// 결정 카드의 선택지 하나를 보낸다. 이미 처리된 결정(409)은 서버가 준 현재 목록으로 바로 새로 그린다.
export async function answerDecision(button){
  const card=button.closest('[data-decision-card]'),id=button.dataset.decision,option=button.dataset.decisionOption;
  if (option === 'approve') {
    const candFields = [...(card?.querySelectorAll('[data-plan-files], [data-plan-title], [data-plan-desc], [data-plan-verify], [data-plan-minutes]') || [])];
    if (candFields.some(field => field.value !== field.defaultValue)) {
      toast(t('chat.decide.saveFirst'), true); return;
    }
  }
  const field=card?.querySelector('[data-decision-text]'),text=field?field.value.trim():'';
  const box=decisionFieldBox(field);
  if(button.dataset.text==='required'&&box?.hidden){
    box.hidden=false;      // 말이 필요한 선택지는 첫 클릭에서 입력칸을 열고, 적은 뒤 다시 누르면 보낸다
    field.focus();
    return;
  }
  // 확인 대기는 화면(단추)이 아니라 모듈에 둔다: 10초마다·상태가 바뀔 때마다 목록이 다시 그려져 단추가 새로 만들어져도 두 번째 클릭이 실행된다(결함 72).
  const armedNow=armedConfirm&&armedConfirm.id===id&&armedConfirm.option===option&&Date.now()<armedConfirm.until;
  if(button.dataset.confirm&&!armedNow){
    armedConfirm={id,option,until:Date.now()+CONFIRM_MS};      // 되돌릴 수 없는 선택지는 한 번 더 확인한다
    showArmed(button);
    return;
  }
  armedConfirm=null;disarmButton(button);
  if(button.dataset.text==='required'&&!text){
    toast(t('chat.decide.needText'),true);
    field?.focus();
    return;
  }
  lockCard(card);
  try{
    const pick=[...card?.querySelectorAll('[data-group-pick]:checked')||[]].map(b=>b.dataset.groupPick);
    const always=[...card?.querySelectorAll('[data-group-always]:checked')||[]].map(b=>b.dataset.groupAlways);
    if(option==='accept_selected'&&!pick.length&&!always.length){
      unlockCard(card);
      toast(t('chat.decide.needPick'),true);
      return;
    }
    const done=await api('/decisions/answer',{id,option,
      ...(card?.dataset.ledgerDigest?{ledgerDigest:card.dataset.ledgerDigest}:{}),
      ...(card?.dataset.goalDigest?{goalDigest:card.dataset.goalDigest}:{}),
      ...(card?.dataset.planDigest ? {
        planDigest: card.dataset.planDigest,
        delegateDecisions: card.querySelector('[data-plan-delegate]')?.checked === true,
        candidateDecisions: (() => {
          const cd = {};
          for (const cb of card.querySelectorAll('[data-plan-cand-delegate]')) {
            cd[Number(cb.dataset.planCandDelegate)] = cb.checked === true;
          }
          return Object.keys(cd).length ? cd : undefined;
        })()
      } : {}),
      ...(option==='approve'&&accessChoice(card)?{access:accessChoice(card)}:{}),
      ...(text?{text}:{}),...(card?.querySelector('[data-group-pick]')?{ids:pick,always}:{}),...(card?.querySelector('[data-need-write]')?{writes:[...card.querySelectorAll('[data-need-write]:checked')].map(b=>b.dataset.needWrite)}:{})});
    const note=done.result?.reason;
    toast(note?t('chat.decide.handledNote', note):t('chat.decide.handled'));
  }catch(error){
    unlockCard(card,error.message);      // 실패하면 버튼을 풀고 이유를 카드 안에 보인다(같은 화면이 다시 그려지지 않아도)
    toast(error.message,true);
  }finally{
    await refresh();
    closeWhenDone();      // 최신 상태와 같은 스냅샷의 결정 목록을 확인한 뒤 닫는다
  }
}
