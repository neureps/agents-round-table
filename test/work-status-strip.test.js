import test from 'node:test';
import assert from 'node:assert/strict';
import { workStatusStrip } from '../public/views/work-status-strip.js';
import { syncWorkStatus } from '../public/views/sync-work-status.js';
import { ui } from '../public/ui.js';
import { readFile } from 'node:fs/promises';
const project={id:'p',name:'프로젝트'},other={id:'q',name:'다른 프로젝트'};
const run=(over={})=>({id:'r',projectId:'p',version:2,goal:'선택 목표',status:'waiting_result',startedAt:1,createdAt:20,...over});
const base=(over={})=>({view:'goals',selectedProject:'p',state:{projects:[project,other],runs:[run()],deliveries:[],sessions:[]},decisions:[],...over});
test('strip has explicit lifecycle and connection precedence and hides on unscoped home',()=>{
  assert.equal(workStatusStrip(base({view:'home'})),null);
  assert.match(workStatusStrip(base({view:'home',programStopped:true,programExiting:true,apiIssue:true})).label,/프로그램 종료/);
  assert.match(workStatusStrip(base({programExiting:true,apiIssue:true})).label,/종료 대기/);
  assert.match(workStatusStrip(base({apiIssue:true})).text,/최신 상태/);
  assert.match(workStatusStrip(base({receivedAt:1,now:31002})).text,/최신 상태/);
  assert.match(workStatusStrip(base({decisionsFailed:true})).text,/결정 목록/);
  assert.match(workStatusStrip(base({remoteOnly:true})).label,/다른 기기.*읽기 전용/);
});
test('selected goal, warning and only a current matching decision are shown',()=>{
  const blocked=run({status:'blocked',reason:'접근 권한 확인 필요'}), unrelated=run({id:'other',projectId:'q',status:'blocked',goal:'다른 목표'});
  const decision={id:'blocked:r:v2:i1',runId:'r',kind:'blocked',here:true,options:[{id:'fix'}]};
  const data=base({selectedRun:'r',state:{projects:[project,other],runs:[blocked,unrelated],sessions:[],deliveries:[]},decisions:[decision]});
  const result=workStatusStrip(data);assert.equal(result.tone,'warning');assert.equal(result.label,'목표 멈춤');assert.match(result.text,/접근 권한.*선택 목표/);assert.equal(result.decision,decision);
  assert.equal(workStatusStrip({...data,decisions:[{...decision,id:'blocked:r:v1:i1'}]}).decision,null);
  assert.equal(workStatusStrip({...data,decisions:[{...decision,runId:'other'}]}).decision,null);
  assert.match(workStatusStrip({...data,selectedRun:'missing'}).text,/선택한 목표.*확인할 수 없습니다/);
});
test('coordinator decision pending outranks user turn only for active bound delivery of current version',()=>{
  const r=run({status:'awaiting_user',reason:'사용자 결정',decisionNotice:{status:'pending',deliveryId:'d'}});
  const d={id:'d',runId:'r',version:2,kind:'decision',status:'running'};
  const context=base({selectedRun:'r',state:{projects:[project],runs:[r],deliveries:[d],sessions:[]}});
  assert.match(workStatusStrip(context).label,/총괄 판단 중/);assert.equal(workStatusStrip(context).tone,'normal');
  assert.match(workStatusStrip({...context,state:{...context.state,runs:[{...r,decisionNotice:null}]}}).label,/총괄 판단 중/);
  assert.match(workStatusStrip({...context,state:{...context.state,deliveries:[{...d,status:'queued'}]}}).label,/총괄 판단 대기 중/);
  assert.match(workStatusStrip({...context,state:{...context.state,deliveries:[{...d,status:'succeeded',evaluated:false}]}}).label,/총괄 판단/);
  for(const changed of [{...d,version:1},{...d,runId:'else'},{...d,status:'succeeded',evaluated:true},{...d,id:'old'}]) {
    const result=workStatusStrip({...context,state:{...context.state,deliveries:[changed]}});assert.equal(result.tone,'warning');assert.doesNotMatch(result.label,/총괄 판단 중/);
  }
});
test('project chooses actionable goal and progress uses current version and distinct completion',()=>{
  const blocked=run({id:'b',goal:'막힌 목표',status:'blocked',reason:'리뷰 결과 확인'}),working=run({id:'w',goal:'실행 목표',status:'waiting_result'});
  const state={projects:[project],runs:[working,blocked],deliveries:[],sessions:[]};
  assert.match(workStatusStrip(base({state})).text,/막힌 목표/);
  const delivery={id:'new',runId:'w',version:2,kind:'review',status:'running'};
  assert.match(workStatusStrip(base({state:{...state,runs:[working],deliveries:[delivery]}})).label,/독립 리뷰 중/);
  assert.doesNotMatch(workStatusStrip(base({state:{...state,runs:[working],deliveries:[{...delivery,version:1}]}})).label,/독립 리뷰 중/);
  assert.match(workStatusStrip(base({selectedRun:'w',state:{...state,runs:[{...working,status:'completed'}]}})).label,/목표 완료/);
});
test('intake status belongs to its project and unrelated old decisions cannot create an action',()=>{
  const intake={...project,intake:{status:'waiting'}},decision={id:'intake:p',projectId:'p',kind:'intake',here:true,options:[{id:'x'}]};
  const result=workStatusStrip(base({view:'intake',intakeProject:'p',state:{projects:[intake,other],runs:[],deliveries:[],sessions:[]},decisions:[decision]}));
  assert.equal(result.tone,'warning');assert.equal(result.decision,decision);assert.equal(result.label,'답 기다리는 중');assert.match(result.text,/프로젝트/);
  assert.equal(workStatusStrip(base({view:'intake',intakeProject:'q',state:{projects:[intake,other],runs:[],deliveries:[],sessions:[]},decisions:[decision]})).decision,undefined);
});


test('decision lookup failure preserves current goal status but hides unconfirmed actions',()=>{
  const blocked=run({status:'blocked',reason:'구체적인 원인'}), item={id:'blocked:r:v2:i1',runId:'r',here:true,options:[{id:'fix'}]};
  const result=workStatusStrip(base({decisionsFailed:true,decisions:[item],state:{projects:[project],runs:[blocked],deliveries:[],sessions:[]}}));
  assert.equal(result.label,'목표 멈춤');assert.match(result.text,/구체적인 원인.*결정 목록/);assert.equal(result.decision,null);
  const active=workStatusStrip(base({decisionsFailed:true}));assert.match(active.label,/대기|실행/);assert.match(active.text,/결정 목록/);
  const noRun=workStatusStrip(base({state:{projects:[project],runs:[],deliveries:[],sessions:[]},decisionsFailed:true}));assert.match(noRun.text,/결정 목록/);
});

test('resume navigation is offered only for the started local paused goal without a related decision',()=>{
  const paused=run({status:'paused'}),data=base({receivedAt:1000,now:1000,selectedRun:'r',state:{projects:[project],runs:[paused],deliveries:[],sessions:[]}});
  assert.deepEqual(workStatusStrip(data).resume,{runId:'r',projectId:'p',version:2});
  for(const change of [{decisionsFailed:true},{remoteOnly:true},{apiIssue:true},{sseIssue:true},{programExiting:true},
    {receivedAt:null},{receivedAt:1,now:40000},{view:'intake',intakeProject:'p'}]) assert.ok(!workStatusStrip({...data,...change})?.resume);
  for(const change of [{startedAt:null},{status:'blocked'},{connectionCheck:'failed'},{connectionCheck:'running'},{projectId:'q'}])
    assert.ok(!workStatusStrip({...data,state:{...data.state,runs:[{...paused,...change}]}})?.resume);
  const decision={id:'blocked:r:v2:i1',runId:'r',here:true,options:[{id:'fix'}]};
  const withDecision=workStatusStrip({...data,decisions:[decision]});assert.equal(withDecision.decision,decision);assert.equal(withDecision.resume,null);
});
test('only an actively running connection check is described as ongoing',()=>{
  for(const [status,expected] of [['running',true],['failed',false]]) {
    const r=run({status:'ready',connectionCheck:status});
    const result=workStatusStrip(base({state:{projects:[project],runs:[r],deliveries:[{id:'d',runId:'r',version:2,kind:'work',status:'queued'}],sessions:[]}}));
    assert.equal(result.label==='연결 확인 중',expected);
  }
});


test('queued work shows why a role is waiting without treating an older turn as current',()=>{
  const r=run({sessionId:'s'}),d={id:'d',runId:'r',version:2,sessionId:'s',kind:'work',status:'queued'};
  const result=workStatusStrip(base({state:{projects:[project],runs:[r],deliveries:[d],sessions:[{id:'s',state:'terminal'}]}}));
  assert.match(result.label,/대기/);assert.match(result.text,/터미널/);
});


test('live status only writes changed text and retains the existing decision action', t=>{
  const beforeDocument=globalThis.document, fields=['state','currentView','selectedProject','selectedRun','decisions','decisionsFailed','apiIssue','sseIssue','stateAt','programStopped','programExiting','remoteOnly'];
  const before=Object.fromEntries(fields.map(k=>[k,ui[k]]));t.after(()=>{globalThis.document=beforeDocument;Object.assign(ui,before);});
  function textNode(){let text='', writes=0;return {get textContent(){return text;},set textContent(value){text=value;writes++;},get writes(){return writes;}};}
  const label=textNode(),detail=textNode(),button={hidden:true,dataset:{}},panel={hidden:true,dataset:{},querySelector(s){return s==='[data-work-status-label]'?label:s==='[data-work-status-text]'?detail:button;}};
  globalThis.document={querySelector(s){return s==='#lifecycle-notice'?panel:null;}};
  const r=run({status:'blocked',reason:'검증 실패'}),decision={id:'blocked:r:v2:i1',runId:'r',kind:'blocked',here:true,options:[{id:'fix'}]};
  Object.assign(ui,{state:{projects:[project],runs:[r],sessions:[],deliveries:[]},currentView:'goals',selectedProject:'p',selectedRun:'r',decisions:{items:[decision]},decisionsFailed:false,apiIssue:false,sseIssue:false,stateAt:null,programStopped:false,programExiting:false,remoteOnly:false});
  syncWorkStatus();assert.equal(panel.hidden,false);assert.equal(label.textContent,'목표 멈춤');assert.equal(button.dataset.homeDecision,decision.id);
  const writes=[label.writes,detail.writes];syncWorkStatus();assert.deepEqual([label.writes,detail.writes],writes,'unchanged snapshots do not reannounce');
  ui.decisionsFailed=true;syncWorkStatus();assert.equal(label.textContent,'목표 멈춤');assert.equal(button.hidden,true);
  ui.decisionsFailed=false;ui.state.runs=[{...r,status:'paused'}];ui.decisions.items=[];ui.stateAt=Date.now();syncWorkStatus();
  assert.equal(button.hidden,false);assert.equal(button.textContent,'재개 화면으로');assert.equal(button.dataset.resumeScreen,'r');assert.equal(button.dataset.resumeVersion,'2');
  assert.equal(button.dataset.homeDecision,undefined);
  ui.decisions.items=[decision];syncWorkStatus();assert.equal(button.textContent,'결정함 보기');assert.equal(button.dataset.homeDecision,decision.id);assert.equal(button.dataset.resumeScreen,undefined);
});

test('chat placeholder shares the body font variable while input size stays independent',async()=>{
  const style=await readFile(new URL('../public/style.css',import.meta.url),'utf8'),ide=await readFile(new URL('../public/ui-layouts.css',import.meta.url),'utf8');
  assert.match(style,/--chat-body-size:14px/);assert.match(style,/\[data-chat-input\]::placeholder\{font-size:var\(--chat-body-size\)\}/);
  assert.match(style,/\.chat-msg-body\{font-size:var\(--chat-body-size\)\}/);assert.match(ide,/--chat-body-size: 13px/);
  assert.match(ide,/grid-template-columns:\s*72px minmax\(0, 1fr\)/);
  assert.match(ide,/\.chat-sender\s*\{\s*font-size:\s*14\.4px;\s*font-weight:\s*700;/);
});


test('confirmed intake follows only its own started goal through work, review, and blocked decision',()=>{
  const p={...project,intake:{status:'confirmed',goalChoices:[]}}, r=run({status:'waiting_result'});
  const otherRun=run({id:'other',projectId:'q',status:'blocked',goal:'다른 프로젝트 목표'});
  const data=base({view:'intake',intakeProject:'p',state:{projects:[p,other],runs:[r,otherRun],sessions:[],deliveries:[{id:'w',runId:'r',version:2,kind:'work',status:'running'}]}});
  assert.equal(workStatusStrip(data).label,'실행 중');assert.match(workStatusStrip(data).text,/선택 목표/);
  const review={id:'review',runId:'r',version:2,kind:'review',status:'running'};
  assert.equal(workStatusStrip({...data,state:{...data.state,runs:[{...r,status:'waiting_review'},otherRun],deliveries:[review]}}).label,'독립 리뷰 중');
  const item={id:'blocked:r:v2:i1',runId:'r',kind:'blocked',here:true,options:[{id:'fix'}]};
  const blocked=workStatusStrip({...data,state:{...data.state,runs:[{...r,status:'blocked',reason:'검증 실패'},otherRun],deliveries:[]},decisions:[item]});
  assert.equal(blocked.label,'목표 멈춤');assert.match(blocked.text,/검증 실패/);assert.equal(blocked.decision,item);
  const otherStatus=workStatusStrip({...data,intakeProject:'q',state:{...data.state,projects:[p,{...other,intake:{status:'waiting'}}]}});
  assert.equal(otherStatus.label,'답 기다리는 중');assert.doesNotMatch(otherStatus.text,/선택 목표/);
});


test('activity page uses its project rather than a previous selection',()=>{
  const qrun=run({id:'qrun',projectId:'q',goal:'다른 기기 목표',status:'blocked',reason:'활동 상태'});
  const state={projects:[project,other],runs:[run(),qrun],deliveries:[],sessions:[]};
  const result=workStatusStrip(base({view:'activity',activityProject:'q',state}));
  assert.equal(result.label,'목표 멈춤');assert.match(result.text,/활동 상태/);assert.doesNotMatch(result.text,/선택 목표/);
});


test('port from the 11-20 release: quiet transition shows on the status line (only while the state is fresh), the status line wraps, the header history icon has mobile touch targets and no old reason text',async t=>{
 const priorDocument=globalThis.document,keys=['state','currentView','selectedProject','selectedRun','decisions','decisionsFailed','apiIssue','sseIssue','stateAt','programStopped','programExiting','remoteOnly'],prior=Object.fromEntries(keys.map(k=>[k,ui[k]]));
 t.after(()=>{globalThis.document=priorDocument;Object.assign(ui,prior);});
 const label={textContent:''},detail={textContent:''},button={hidden:true,dataset:{},textContent:''},panel={hidden:true,dataset:{},querySelector(s){return s==='[data-work-status-label]'?label:s==='[data-work-status-text]'?detail:s==='[data-work-status-decision]'?button:null;}};
 globalThis.document={querySelector:s=>s==='#lifecycle-notice'?panel:null};
 const p={...project,quietMode:{enabled:true,state:'running',generation:1,policyRevision:1,startedAt:1,endedAt:null},quietTransition:{}},r=run();
 Object.assign(ui,{state:{projects:[p],runs:[r],sessions:[],deliveries:[]},currentView:'goals',selectedProject:'p',selectedRun:'r',decisions:{items:[],errors:[]},decisionsFailed:false,apiIssue:false,sseIssue:false,stateAt:Date.now(),programStopped:false,programExiting:false,remoteOnly:false});
 syncWorkStatus();assert.equal(label.textContent,'방해금지 · 전환 중');assert.match(detail.textContent,/이전에 보낸 앱 작업 종료 확인 중/);assert.equal(button.hidden,true);
 // M7: a held goal (warning with its own action), a failed decision list, another project and a read-only view keep their own status; the overlay never removes the decision button
 const blockedRun=run({status:'blocked',reason:'검증 실패'});ui.state={projects:[p],runs:[blockedRun],sessions:[],deliveries:[]};syncWorkStatus();assert.notEqual(label.textContent,'방해금지 · 전환 중','a higher-priority warning stays');ui.state={projects:[p],runs:[r],sessions:[],deliveries:[]};
 ui.decisionsFailed=true;syncWorkStatus();assert.notEqual(label.textContent,'방해금지 · 전환 중');ui.decisionsFailed=false;
 ui.state={projects:[{...p,id:'q'},{...project,id:'p',quietMode:{...p.quietMode,enabled:false}}],runs:[r],sessions:[],deliveries:[]};syncWorkStatus();assert.notEqual(label.textContent,'방해금지 · 전환 중','quiet is off in the shown project');ui.state={projects:[p],runs:[r],sessions:[],deliveries:[]};
 ui.stateAt=Date.now()-31000;syncWorkStatus();assert.notEqual(label.textContent,'방해금지 · 전환 중','a state older than 30 s is not overlaid');
 ui.stateAt=Date.now();ui.apiIssue=true;syncWorkStatus();assert.equal(label.textContent,'연결 확인 필요');
 const css=await readFile(new URL('../public/style.css',import.meta.url),'utf8'),html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
 assert.match(css,/\.lifecycle-notice\{[^}]*flex-wrap:wrap/);assert.match(css,/\.work-status-message\{[^}]*flex:1 1 20rem[^}]*min-width:0/);
 assert.match(css,/#quiet-history\{[^}]*width:32px;height:32px/);assert.match(css,/#quiet-history:disabled/);assert.match(css,/#quiet-history:focus-visible\{[^}]*outline/);assert.match(css,/@media\(max-width:800px\)\{#quiet-topbar,#theme-toggle\{height:44px;min-height:44px\}#quiet-history\{width:44px;height:44px;min-width:44px\}\}/);
 assert.doesNotMatch(css,/#quiet-reason/);assert.doesNotMatch(html,/quiet-reason/);assert.match(html,/id="quiet-history"[^>]*aria-label="방해금지 기록 보기"[^>]*title="방해금지 기록 보기"[^>]*disabled hidden/);
});

import { partialDecisionsLine } from '../public/views/render-home-view.js';
test('a partial decision-source failure keeps the strip and the home banner usable: a note is added, the decision list is not replaced by a failure', () => {
  const state = { runs: [], projects: [{ id: 'p', name: '프로젝트' }], sessions: [] };
  const base = workStatusStrip({ state, view: 'goals', selectedProject: 'p', decisions: [] });
  const partial = workStatusStrip({ state, view: 'goals', selectedProject: 'p', decisions: [], decisionsPartial: true });
  const failed = workStatusStrip({ state, view: 'goals', selectedProject: 'p', decisions: [], decisionsFailed: true });
  assert.match(partial.text, /일부 결정 항목을 불러오지 못했습니다/);assert.equal(partial.tone, 'warning');
  assert.doesNotMatch(partial.text, /결정 목록을 확인할 수 없습니다/, 'not the whole-list failure text');
  assert.match(failed.text, /결정 목록을 확인할 수 없습니다/, 'a hard failure still says so');
  assert.equal(workStatusStrip({ state, view: 'goals', selectedProject: 'p', decisions: [], decisionsPartial: true, decisionsFailed: true }).text.includes('일부 결정 항목'), false);
  assert.equal(base.text.includes('일부'), false);
  assert.match(partialDecisionsLine(['join']), /일부\(join\)를 불러오지 못했습니다/);assert.equal(partialDecisionsLine([]), '');assert.equal(partialDecisionsLine(undefined), '');
});

import { renderDecisionCard, optionName, optionContent } from '../public/views/render-decisions.js';
test('decision card buttons: the action name is bold and the explanation is small text inside the button; a recommendation that is an option id never shows as an id; the reason field has a hint', () => {
  assert.equal(optionName('다시 하기 — 총괄이 이 일을 다시 계획에 넣습니다'), '다시 하기');
  assert.match(optionContent('다시 하기 — 총괄이 이 일을 다시 계획에 넣습니다'), /<span class="opt-name">다시 하기<\/span><small class="opt-desc">총괄이 이 일을 다시 계획에 넣습니다<\/small>/);
  assert.equal(optionContent('확인'), '확인');
  const item = { id: 'continuation:p:a', kind: 'continuationitem', projectId: 'p', title: '아침 보고 요약', summary: 's', here: true, ledgerItemId: 'a', ledgerDigest: 'd',
    detail: '작업: 아침 보고 요약\n제안: 빼기 — 같은 내용이 이미 끝났습니다.', recommendation: 'exclude',
    options: [{ id: 'recheck', label: '다시 하기 — 총괄이 이 일을 다시 계획에 넣습니다', text: 'none' }, { id: 'exclude', label: '빼기 — 이 일은 안 해도 완료로 볼 수 있습니다', text: 'required', hint: '이 일을 빼는 이유를 한 줄로 적어 주세요', confirm: true }] };
  const html = renderDecisionCard(item, {});
  assert.match(html, /class="decision-option primary"/);assert.match(html, /<span class="opt-name">빼기<\/span>/);
  assert.doesNotMatch(html, /권장안|recommendation|>exclude</, 'no internal option id as text');
  assert.match(html, /placeholder="이 일을 빼는 이유를 한 줄로 적어 주세요"/);
  assert.equal((html.match(/끝내지 못한 일 정리/g) || []).length, 1, 'the kind name appears once (the head), not again in the title');
  const noDetail = renderDecisionCard({ ...item, detail: '작업: 아침 보고 요약' }, {});
  assert.match(noDetail, /<strong>제안:<\/strong> 빼기/, 'without a proposal line the option name is shown, not its id');
});
