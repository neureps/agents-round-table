import test from 'node:test';
import assert from 'node:assert/strict';
import { quietTarget, renderQuietTopbar, toggleQuietTopbar, quietMissingGuide } from '../public/views/quiet-topbar.js';
import { ui } from '../public/ui.js';
const on=(extra={})=>({enabled:true,policyRevision:1,startedAt:1,endedAt:null,state:'running',idleReason:null,generation:1,...extra});
const state={projects:[{id:'a',quietMode:{...on(),enabled:false}},{id:'b',quietMode:on()}],runs:[{id:'r',projectId:'b'}]};
test('only an open local project in the current view is targeted',()=>{
 assert.equal(quietTarget(state,{view:'intake',intakeProject:'a'}).id,'a');
 assert.equal(quietTarget(state,{view:'activity',activityProject:'b'}).id,'b');
 assert.equal(quietTarget(state,{view:'goals',selectedProject:'a',selectedRun:'r'}).id,'b');
 for(const options of [{view:'home',selectedProject:'a'},{view:'goals'},{view:'goals',selectedProject:'a',remoteOnly:true},
   {view:'goals',selectedRun:'missing',selectedProject:'a'},{view:'intake',intakeProject:'a',authenticated:false}]) assert.equal(quietTarget(state,options),null);
});
test('project switches cannot redirect or duplicate an in-flight change; the public address can switch quiet on and off too (v2)',async()=>{
 const originalDoc=globalThis.document,originalFetch=globalThis.fetch,original={...ui};
 const attrs={},button={hidden:true,dataset:{},setAttribute:(k,v)=>attrs[k]=v},history={hidden:true,disabled:true,dataset:{},setAttribute:(k,v)=>hattrs[k]=v},hattrs={};
 globalThis.document={querySelector:s=>s==='#quiet-topbar'?button:s==='#workspace'?{hidden:false}:s==='#quiet-history'?history:null};
 let finish;const requests=[];globalThis.fetch=(url,opts)=>{requests.push({url,body:JSON.parse(opts.body)});return new Promise(r=>finish=()=>r({ok:true,json:async()=>({})}));};
 try {
  Object.assign(ui,{state:structuredClone(state),currentView:'intake',intakeProject:'a',remoteOnly:false,publicOrigin:false});renderQuietTopbar();
  assert.equal(button.dataset.projectId,'a');assert.equal(attrs['aria-pressed'],'false');
  await toggleQuietTopbar(async()=>{});assert.equal(requests.length,0,'the first click on a quiet-off project only asks for confirmation');
  assert.equal(button.dataset.armed,'1');assert.match(button.dataset.armedNote,/켜면 총괄이 사용자 대신 결정합니다/);
  const changing=toggleQuietTopbar(async()=>{});await Promise.resolve();
  assert.equal(requests.length,1);assert.deepEqual(requests[0],{url:'/api/projects/a/quiet-mode',body:{enabled:true}});
  await toggleQuietTopbar(async()=>{});assert.equal(requests.length,1,'a second click while the change is in flight does nothing');
  ui.intakeProject='b';renderQuietTopbar();assert.equal(button.dataset.projectId,'b');assert.equal(attrs['aria-pressed'],'true');assert.match(button.textContent,/켜짐/);
  finish();await changing;assert.equal(button.dataset.projectId,'b');
  ui.publicOrigin=true;ui.intakeProject='a';renderQuietTopbar();assert.equal(attrs['aria-disabled'],'false','the public address is not blocked');
  await toggleQuietTopbar(async()=>{});const publicOn=toggleQuietTopbar(async()=>{});await Promise.resolve();assert.deepEqual(requests[1],{url:'/api/projects/a/quiet-mode',body:{enabled:true}});finish();await publicOn;
  ui.intakeProject='b';renderQuietTopbar();assert.equal(history.hidden,false);assert.equal(history.disabled,false);assert.equal(history.dataset.quietRecordOpen,'b');assert.match(attrs['aria-label'],/켜짐 · 자동 진행 중/);
  const stopping=toggleQuietTopbar(async()=>{});await Promise.resolve();
  assert.deepEqual(requests[2],{url:'/api/projects/b/quiet-mode',body:{enabled:false}});finish();await stopping;
 } finally {globalThis.document=originalDoc;globalThis.fetch=originalFetch;Object.assign(ui,original);}
});
test('the topbar shows the v2 state: running, idle with its reason, and stopped by the user',()=>{
 const originalDoc=globalThis.document,original={...ui};
 const button={hidden:true,dataset:{},setAttribute(){}},history={hidden:true,disabled:true,dataset:{},setAttribute(){}};
 globalThis.document={querySelector:s=>s==='#quiet-topbar'?button:s==='#workspace'?{hidden:false}:s==='#quiet-history'?history:null};
 try {
  for(const [quietMode,pattern] of [[on(),/자동 진행 중/],[on({state:'idle',idleReason:'일이 없음'}),/쉬는 중.*일이 없음/],[on({state:'stopped_by_user'}),/사용자가 멈춤/]]) {
   Object.assign(ui,{state:{projects:[{id:'x',quietMode}],runs:[]},currentView:'intake',intakeProject:'x',publicOrigin:true});renderQuietTopbar();
   assert.match(button.title,pattern);assert.equal(button.textContent,'방해금지 · 켜짐');
  }
 } finally {globalThis.document=originalDoc;Object.assign(ui,original);}
});
test('a refused turn-on names what is missing and points to the policy card or the role dialog',()=>{
 const policy=quietMissingGuide([{field:'autonomyPolicy',reason:'자율 정책을 한 번 저장해야 합니다.'},{field:'roles.lead',reason:'총괄 역할이 연결돼 있지 않습니다.'}]);
 assert.match(policy.text,/자율 정책을 한 번 저장해야 합니다.*총괄 역할이/);assert.equal(policy.target,'policy','the policy comes first');
 assert.equal(quietMissingGuide([{field:'roles.distinct',reason:'서로 다른 세션이어야 합니다.'}]).target,'roles');
 assert.equal(quietMissingGuide([{field:'folder',reason:'작업 폴더가 없습니다.'}]).target,'policy');
 assert.equal(quietMissingGuide([]).target,null);
});

test('the history icon: hidden without a target project, disabled until quiet is on or the project has a past period, opens the same record panel, shows the resume badge only while quiet is off',()=>{
 const originalDoc=globalThis.document,original={...ui};
 const button={hidden:true,dataset:{},setAttribute(){}},attrs={},history={hidden:true,disabled:true,dataset:{},setAttribute:(k,v)=>attrs[k]=v};
 globalThis.document={querySelector:s=>s==='#quiet-topbar'?button:s==='#workspace'?{hidden:false}:s==='#quiet-history'?history:null};
 try {
  const never={id:'n',quietMode:undefined}, past={id:'p',quietMode:{...on(),enabled:false,state:'stopped_by_user',endedAt:5},quietRecord:{resumeOpen:3,confirmOpen:0}}, running={id:'r',quietMode:on(),quietRecord:{resumeOpen:2}};
  const show=(project,view='intake')=>{Object.assign(ui,{state:{projects:[project],runs:[]},currentView:view,intakeProject:project.id,publicOrigin:false});renderQuietTopbar();};
  show(never);assert.equal(history.hidden,false);assert.equal(history.disabled,true,'no quiet period yet');assert.equal(history.dataset.quietRecordOpen,undefined);
  show(past);assert.equal(history.disabled,false);assert.equal(history.dataset.quietRecordOpen,'p');assert.equal(history.dataset.badge,'3');assert.match(attrs['aria-label'],/다시 진행할 것 3건/);
  show(running);assert.equal(history.disabled,false);assert.equal(history.dataset.badge,undefined,'no badge while quiet runs');assert.equal(attrs['aria-label'],'방해금지 기록 보기');
  show(running,'home');assert.equal(history.hidden,true);assert.equal(history.disabled,true);assert.equal(history.dataset.quietRecordOpen,undefined);
 } finally {globalThis.document=originalDoc;Object.assign(ui,original);}
});
// 2026-11-29 실사용: 프로젝트를 일시정지했는데 위쪽 방해금지 단추가 「켜짐 · 자동 진행 중」이었다.
test('a paused project shows Quiet Mode as on and paused, and as pausing while work is still finishing',()=>{
 const originalDoc=globalThis.document,original={...ui};
 const attrs={},button={hidden:true,dataset:{},setAttribute:(k,v)=>attrs[k]=v},history={hidden:true,disabled:true,dataset:{},setAttribute(){}};
 globalThis.document={querySelector:s=>s==='#quiet-topbar'?button:s==='#workspace'?{hidden:false}:s==='#quiet-history'?history:null};
 try {
  for(const [status,text,pattern] of [['paused','방해금지 · 켜짐 · 일시정지됨',/켜짐 · 일시정지됨/],['pausing','방해금지 · 켜짐 · 정지하는 중',/켜짐 · 정지하는 중/]]) {
   Object.assign(ui,{state:{projects:[{id:'x',quietMode:on()}],runs:[{id:'done',projectId:'x',status:'completed'},{id:'r',projectId:'x',status,projectPause:{id:'p',at:1}}]},currentView:'intake',intakeProject:'x',publicOrigin:false});renderQuietTopbar();
   assert.equal(button.textContent,text);assert.match(button.title,pattern);assert.doesNotMatch(button.title,/자동 진행 중/);
  }
  ui.state.runs[1]={id:'r',projectId:'x',status:'waiting_result'};renderQuietTopbar();assert.equal(button.textContent,'방해금지 · 켜짐');assert.match(button.title,/자동 진행 중/);
 } finally {globalThis.document=originalDoc;Object.assign(ui,original);}
});
