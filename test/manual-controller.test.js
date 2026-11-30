import test from 'node:test';
import assert from 'node:assert/strict';
import { createManualController } from '../public/controllers/manual.js';
import { manualRequest } from '../public/views/render-manual.js';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
function fixture() {
  const handlers=new Map(),dialogHandlers=new Map(),listeners=new Map(),approve={disabled:true,dataset:{manualDecide:'approve'}},seen={checked:false,disabled:false};
  const add=(map,kind,handler)=>{const key=(map===handlers?'document:':'dialog:')+kind;
    if(!listeners.has(key))listeners.set(key,new Set());listeners.get(key).add(handler);map.set(kind,handler);};
  const remove=(map,kind,handler)=>{const key=(map===handlers?'document:':'dialog:')+kind;
    listeners.get(key)?.delete(handler);if(map.get(kind)===handler)map.delete(kind);};
  const body={textContent:'',innerHTML:'',prepend(){}},note={value:'',focus(){this.focused=true;}};
  const dialog={open:false,showModal(){this.open=true;},close(){this.open=false;dialogHandlers.get('close')?.();},
    addEventListener:(kind,handler)=>add(dialogHandlers,kind,handler),removeEventListener:(kind,handler)=>remove(dialogHandlers,kind,handler)};
  const nodes={'#manual-dialog':dialog,'#manual-body':body,'[data-manual-seen]':seen,'[data-manual-decide="approve"]':approve,'#manual-detail':note};
  const document={querySelectorAll:()=>[approve,seen],createElement:()=>({dataset:{}}),
    addEventListener:(kind,handler)=>add(handlers,kind,handler),removeEventListener:(kind,handler)=>remove(handlers,kind,handler)};
  const run={id:'run',version:1,lastDeliveryId:'reply',status:'awaiting_user',criteria:[{id:'confirm',type:'manual'}]};
  const ui={state:{runs:[run]},selectedRun:'run',currentView:'goals',csrf:'auth-A'},get=deferred(),requests=[];let refreshes=0;
  const api=async(endpoint,input)=>{requests.push({endpoint,input});return endpoint.startsWith('/relay/manual-version')?{required:false}:input===undefined?get.promise:{};};
  const dependencies={document,ui,$:selector=>nodes[selector],api,toast:()=>{},identity:()=>ui.csrf,manualRequest,
    manualSuggestion:()=> '초안',renderManualBody:({deliveries})=>'loaded '+deliveries[0].result,refresh:async()=>{refreshes++;}};
  const controller=createManualController(dependencies);
  const delivery={id:'reply',runId:'run',version:1,status:'succeeded',result:'EXACT_RESULT'};
  return{controller,dependencies,listeners,ui,run,get,delivery,body,dialog,handlers,approve,seen,note,requests,refreshes:()=>refreshes};
}
test('standalone manual controller loads the exact result and uses injected refresh after its guarded POST',async()=>{
  const w=fixture(),opening=w.controller.openManual('confirm');assert.match(w.body.textContent,/읽는 중/);
  w.get.resolve({delivery:w.delivery});await opening;assert.equal(w.body.innerHTML,'loaded EXACT_RESULT');
  w.seen.checked=true;await w.handlers.get('click')({target:{closest:selector=>selector==="[data-manual-decide]"?w.approve:null}});
  const post=w.requests.find(x=>x.input!==undefined);assert.equal(post.endpoint,'/runs/run/manual');assert.equal(post.input.seen,'reply');assert.equal(post.input.detail,'','approval needs no reason');
  assert.equal(w.refreshes(),1);assert.equal(w.dialog.open,false);w.controller.dispose();assert.equal(w.handlers.size,0);
});
test('standalone controller invalidates pending auth/navigation and ready auth without importing core state',async()=>{
  for(const change of ['auth','view']){
    const w=fixture(),opening=w.controller.openManual('confirm');
    if(change==='auth')w.ui.csrf='auth-B';else w.ui.currentView='home';
    w.controller.validateManual();w.get.resolve({delivery:w.delivery});await opening;
    assert.equal(w.body.innerHTML,'');assert.equal(w.approve.disabled,true);if(change==='view')assert.equal(w.dialog.open,false);w.controller.dispose();
  }
  const w=fixture(),opening=w.controller.openManual('confirm');w.get.resolve({delivery:w.delivery});await opening;
  w.seen.checked=true;w.ui.csrf='auth-B';w.controller.validateManual();await w.handlers.get('click')({target:{closest:selector=>selector==="[data-manual-decide]"?w.approve:null}});
  assert.equal(w.requests.filter(request=>request.input!==undefined).length,0);assert.equal(w.refreshes(),0);assert.equal(w.approve.disabled,true);w.controller.dispose();
});

test('dispose cancels pending reads and reconfiguration installs exactly one handler per event',async()=>{
  const w=fixture(),oldOpening=w.controller.openManual('confirm');w.controller.dispose();w.controller.dispose();
  assert.equal(w.dialog.open,false);assert.ok([...w.listeners.values()].every(set=>set.size===0));
  const replacement=createManualController(w.dependencies),opening=replacement.openManual('confirm');
  assert.ok([...w.listeners.values()].every(set=>set.size===1));w.get.resolve({delivery:w.delivery});await Promise.all([oldOpening,opening]);
  assert.equal(w.body.innerHTML,'loaded EXACT_RESULT');w.seen.checked=true;await w.handlers.get('click')({target:{closest:selector=>selector==="[data-manual-decide]"?w.approve:null}});
  assert.equal(w.requests.filter(request=>request.input!==undefined).length,1);assert.equal(w.refreshes(),1);
  replacement.dispose();assert.ok([...w.listeners.values()].every(set=>set.size===0));
});

test('an open manual dialog is invalidated while the bound coordinator judgment is pending',async()=>{
  const w=fixture(),opening=w.controller.openManual('confirm');w.get.resolve({delivery:w.delivery});await opening;
  w.seen.checked=true;w.run.decisionNotice={status:'pending',deliveryId:'decision'};
  w.ui.state.deliveries=[{id:'decision',runId:'run',version:1,kind:'decision',status:'running'}];
  w.controller.validateManual();await w.handlers.get('click')({target:{closest:selector=>selector==='[data-manual-decide]'?w.approve:null}});
  assert.equal(w.requests.filter(request=>request.input!==undefined).length,0);assert.equal(w.approve.disabled,true);w.controller.dispose();
  const next=fixture();next.run.decisionNotice={status:'pending',deliveryId:'decision'};
  next.ui.state.deliveries=[{id:'decision',runId:'run',version:1,kind:'decision',status:'queued'}];
  await next.controller.openManual('confirm');assert.equal(next.requests.length,0);assert.match(next.body.textContent,/총괄 판단/);next.controller.dispose();
});


test('manual suggestion fills only an empty field without approval or network and stops on stale evidence',async()=>{
  const w=fixture(),opening=w.controller.openManual('confirm');w.get.resolve({delivery:w.delivery});await opening;
  const click=()=>w.handlers.get('click')({target:{closest:selector=>selector==='[data-manual-suggest]'?{}:null}});
  const count=w.requests.length;await click();assert.equal(w.note.value,'초안');assert.equal(w.note.focused,true);
  assert.equal(w.seen.checked,false);assert.equal(w.approve.disabled,true);assert.equal(w.requests.length,count);
  w.note.value='내 입력';await click();assert.equal(w.note.value,'내 입력');
  w.note.value='';w.run.decisionNotice={id:'new',status:'ready'};await click();assert.equal(w.note.value,'');assert.equal(w.requests.length,count);w.controller.dispose();
});

test('a changed criteria revision or decision request invalidates an open manual suggestion',async()=>{
  for(const mutate of [r=>{r.criteria[0].detailVersion='new';},r=>{r.decisionRequested='new';},r=>{r.iteration=2;}]){
    const w=fixture(),opening=w.controller.openManual('confirm');w.get.resolve({delivery:w.delivery});await opening;mutate(w.run);
    await w.handlers.get('click')({target:{closest:selector=>selector==='[data-manual-suggest]'?{}:null}});
    assert.equal(w.note.value,'');assert.equal(w.approve.disabled,true);w.controller.dispose();
  }
});

test('irrelevant notice metadata does not invalidate a suggestion',async()=>{
  const w=fixture();w.run.decisionNotice={id:'n',deliveryId:'d',status:'ready',reason:'r',recommendation:'p',at:1};
  const opening=w.controller.openManual('confirm');w.get.resolve({delivery:w.delivery});await opening;
  w.run.decisionNotice.at=2;
  await w.handlers.get('click')({target:{closest:selector=>selector==='[data-manual-suggest]'?{}:null}});
  assert.equal(w.note.value,'초안');w.controller.dispose();
});
