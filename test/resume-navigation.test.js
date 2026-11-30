import test from 'node:test';
import assert from 'node:assert/strict';
import { openResumeScreen } from '../public/views/resume-navigation.js';

const target={runId:'r',projectId:'p',version:'2'};
function fixture() {
  const ui={currentView:'goals',selectedProject:'p',selectedRun:null,remoteOnly:false,state:{runs:[{id:'r',projectId:'p',version:2,status:'paused',reason:'연결 확인 필요'}]}};
  const calls=[],control={disabled:false,getClientRects:()=>[{}],scrollIntoView:()=>calls.push('scroll'),getBoundingClientRect:()=>({top:30}),focus:()=>calls.push('focus')};
  const document={querySelector:s=>s.startsWith('#run-detail')?control:{getBoundingClientRect:()=>({bottom:50})}};
  const ports={ui,document,refresh:async()=>calls.push('refresh'),view:()=>calls.push('view'),status:()=>({resume:{runId:'r',projectId:'p',version:2}}),
    toast:(message)=>calls.push(message),scrollBy:(_x,y)=>calls.push(['offset',y])};
  return {ui,ports,control,calls};
}
test('resume action refreshes then navigates and focuses the existing control without submitting',async()=>{
  const f=fixture();await openResumeScreen(target,f.ports);
  assert.equal(f.ui.selectedRun,'r');assert.deepEqual(f.calls,['refresh','view','scroll',['offset',-32],'focus']);
});
test('a changed goal, decision, project, connection or version does not navigate',async()=>{
  for(const change of [f=>{f.ports.status=()=>({});},f=>{f.ports.status=()=>({resume:{runId:'r',projectId:'p',version:3}});},
    f=>{f.ports.refresh=async()=>{f.ui.selectedProject='other';};},f=>{f.ports.refresh=async()=>{f.ui.remoteOnly=true;};}]) {
    const f=fixture();change(f);await openResumeScreen(target,f.ports);assert.equal(f.ui.selectedRun,null);assert.ok(!f.calls.includes('view'));
  }
});
test('an unavailable resume control reports the same goal reason without focusing it',async()=>{
  const f=fixture();f.control.disabled=true;await openResumeScreen(target,f.ports);
  assert.ok(f.calls.some(x=>typeof x==='string'&&x.includes('연결 확인 필요')));assert.ok(!f.calls.includes('focus'));
});
