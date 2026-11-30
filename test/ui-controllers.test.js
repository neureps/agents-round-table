import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalController, configureTerminal } from '../public/views/terminal.js';
import { createSessionDetail } from '../public/controllers/session-detail.js';

class Target {
  constructor() { this.handlers=new Map(); this.dataset={}; this.textContent=''; this.disabled=false; this.isConnected=true; }
  addEventListener(type,fn) { const list=this.handlers.get(type)||[];list.push(fn);this.handlers.set(type,list); }
  removeEventListener(type,fn) { this.handlers.set(type,(this.handlers.get(type)||[]).filter(x=>x!==fn)); }
  fire(type,event={}) { return Promise.all((this.handlers.get(type)||[]).map(fn=>fn(event))); }
  querySelectorAll(){return this.nodes||[];}
  closest(){return this;} focus(){this.focused=true;} scrollIntoView(){} querySelector(){return null;}
  showModal(){this.open=true;} close(){this.open=false;}
}
const defer=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};

test('terminal reconfiguration has one listener; release needs two clicks and timers are disposed', async()=>{
  const document=new Target(),calls=[],timers=new Map();let seq=0;
  const ports={document,businessDisabled:b=>Boolean(b.businessDisabled),api:async(...args)=>calls.push(args),refresh:async()=>{},toast:()=>{},
    setTimer:(fn,ms)=>{assert.equal(ms,6000);timers.set(++seq,fn);return seq;},clearTimer:id=>timers.delete(id)};
  const old=configureTerminal(ports),dispose=configureTerminal(ports),button=new Target();button.dataset.terminalRelease='a b';button.textContent='돌려받기';document.nodes=[button];
  await document.fire('click',{target:button});assert.equal(calls.length,0);assert.equal(timers.size,1);
  await document.fire('click',{target:button});assert.deepEqual(calls,[['/sessions/a%20b/terminal/release',{}]]);assert.equal(timers.size,0);
  await document.fire('click',{target:button});[...timers.values()][0]();assert.equal(button.dataset.armed,'');assert.equal(button.textContent,'돌려받기');
  await document.fire('click',{target:button});assert.equal(timers.size,1);old();assert.equal((document.handlers.get('click')||[]).length,1);
  dispose();assert.equal(timers.size,0);assert.equal(button.dataset.armed,'');assert.equal((document.handlers.get('click')||[]).length,0);
});

test('terminal reconnect failure reports error; disposed pending work cannot refresh the new screen',async()=>{
  const document=new Target(),requests=[],notices=[],wait=defer();let refreshed=0;
  const controller=createTerminalController({document,businessDisabled:b=>Boolean(b.businessDisabled),api:(url,body)=>{requests.push([url,body]);return wait.promise;},refresh:async()=>{refreshed++;},toast:(...args)=>notices.push(args)});
  const button=new Target();button.dataset.reconnect='abc';document.nodes=[button];const pending=document.fire('click',{target:button});
  assert.deepEqual(requests,[['/sessions/abc/reconnect',{}]]);controller.dispose();wait.reject(new Error('offline'));await pending;
  assert.equal(refreshed,0);assert.deepEqual(notices,[]);
  button.disabled=false;const controller2=createTerminalController({document,businessDisabled:b=>Boolean(b.businessDisabled),api:async()=>{throw Error('offline');},refresh:async()=>{refreshed++;},toast:(...a)=>notices.push(a)});
  await document.fire('click',{target:button});assert.deepEqual(notices,[['offline',true]]);assert.equal(refreshed,0);controller2.dispose();
});

test('session switching and disposal reject late delete checks; delete uses checked identity',async()=>{
  const document=new Target(),elements=new Map(),get=key=>{if(!elements.has(key))elements.set(key,new Target());return elements.get(key);};
  const window={scrollY:42,scrollTo(){}},one=defer(),two=defer(),requests=[];
  const ui={state:{sessions:[{id:'one',provider:'x'},{id:'two',provider:'x'}]}};
  let responses=[one.promise,two.promise];const api=(url,body)=>{requests.push([url,body]);return responses.shift();};
  const create=()=>createSessionDetail({document,window,$:get,ui,api,toast:()=>{},refresh:async()=>{},esc:x=>x,sessionRoute:()=>'',sessionCard:s=>s.id,updateSessionCard:()=>{},providerLabels:{}});
  const controller=create(),a=new Target(),b=new Target();a.dataset.sessionDetail='one';b.dataset.sessionDetail='two';
  await document.fire('click',{target:a});await document.fire('click',{target:b});
  one.resolve({canDelete:true,blockers:[]});await Promise.resolve();assert.equal(get('#session-delete-open').disabled,true);
  two.resolve({canDelete:false,blockers:[{reason:'busy'}]});await Promise.resolve();assert.equal(get('#session-delete-open').disabled,true);
  assert.match(get('#session-delete-reasons').innerHTML,/busy/);
  const check=defer();responses=[check.promise];const pending=get('#session-delete-open').fire('click');
  controller.dispose();check.resolve({sessionId:'two',name:'B',provider:'x',canDelete:true,scope:'ok',blockers:[]});await pending;
  assert.equal(get('#session-delete-dialog').open,undefined);assert.equal((document.handlers.get('click')||[]).length,0);
  const second=create();responses=[Promise.resolve({canDelete:true,blockers:[]})];await document.fire('click',{target:b});await Promise.resolve();
  responses=[Promise.resolve({sessionId:'two',instance:'v1',name:'B',provider:'x',canDelete:true,scope:'ok',blockers:[]})];
  await get('#session-delete-open').fire('click');responses=[Promise.resolve({})];await get('#session-delete-confirm').fire('click');
  assert.deepEqual(requests.at(-1),['/sessions/two/delete',{instance:'v1',name:'B',confirm:true}]);second.dispose();
});

test('same-session renders do not cancel a delete preview or in-flight delete',async()=>{
  const document=new Target(),elements=new Map(),get=key=>{if(!elements.has(key))elements.set(key,new Target());return elements.get(key);};
  const ui={state:{sessions:[{id:'one',provider:'x'}]}},preview=defer(),deletion=defer(),calls=[];let phase='check';
  const found={sessionId:'one',instance:'v1',name:'A',provider:'x',canDelete:true,scope:'ok',blockers:[]};
  const api=(url,body)=>{calls.push([url,body]);if(url.endsWith('/delete'))return deletion.promise;if(phase==='preview'){phase='check';return preview.promise;}return Promise.resolve(found);};
  const controller=createSessionDetail({document,window:{scrollY:0,scrollTo(){}},$:get,ui,api,toast:()=>{},refresh:async()=>{},esc:x=>x,sessionRoute:()=>'',sessionCard:()=>'',updateSessionCard:()=>{},providerLabels:{}});
  const a=new Target();a.dataset.sessionDetail='one';await document.fire('click',{target:a});await Promise.resolve();
  phase='preview';const opening=get('#session-delete-open').fire('click');controller.render();preview.resolve(found);await opening;
  assert.equal(get('#session-delete-dialog').open,true);const deleting=get('#session-delete-confirm').fire('click');controller.render();
  deletion.resolve({});await deleting;assert.equal(get('#session-delete-dialog').open,false);
  assert.equal(calls.filter(([url])=>url.endsWith('/delete')).length,1);controller.dispose();
});

test('terminal pending follows session across reconfiguration and DOM replacement; business disabled wins',async()=>{
  const document=new Target(),wait=defer(),calls=[],notices=[];let business=false;
  const ports={document,businessDisabled:()=>business,api:(...args)=>{calls.push(args);return wait.promise;},refresh:async()=>{},toast:(...args)=>notices.push(args)};
  const first=new Target();first.dataset.terminalOpen='one';document.nodes=[first];const dispose1=configureTerminal(ports);
  const pending=document.fire('click',{target:first});assert.equal(calls.length,1);assert.equal(first.disabled,true);
  dispose1();const replacement=new Target();replacement.dataset.terminalOpen='one';document.nodes=[replacement];const dispose2=configureTerminal(ports);
  assert.equal(replacement.disabled,true);await document.fire('click',{target:replacement});assert.equal(calls.length,1);
  business=true;wait.resolve({});await pending;assert.equal(replacement.disabled,true);assert.deepEqual(notices,[]);
  business=false;const other=new Target();other.dataset.terminalOpen='two';document.nodes=[other];dispose2();const dispose3=configureTerminal(ports);assert.equal(other.disabled,false);dispose3();
});

test('SSE removal closes the owned delete dialog, and a late POST cannot close a new dialog',async()=>{
  const document=new Target(),elements=new Map(),get=key=>{if(!elements.has(key))elements.set(key,new Target());return elements.get(key);};
  const ui={state:{sessions:[{id:'one',provider:'x'},{id:'two',provider:'x'}]}},post=defer(),calls=[];
  const api=(url,body)=>{calls.push([url,body]);if(url.endsWith('/delete'))return post.promise;const id=url.includes('/one/')?'one':'two';
    return Promise.resolve({sessionId:id,instance:'v',name:id,provider:'x',canDelete:true,scope:'ok',blockers:[]});};
  const make=()=>createSessionDetail({document,window:{scrollY:0,scrollTo(){}},$:get,ui,api,toast:()=>{},refresh:async()=>{},esc:x=>x,sessionRoute:()=>'',sessionCard:()=>'',updateSessionCard:()=>{},providerLabels:{}});
  const controller=make(),a=new Target(),b=new Target();a.dataset.sessionDetail='one';b.dataset.sessionDetail='two';
  await document.fire('click',{target:a});await get('#session-delete-open').fire('click');assert.equal(get('#session-delete-dialog').open,true);
  const pending=get('#session-delete-confirm').fire('click');ui.state.sessions=ui.state.sessions.filter(s=>s.id!=='one');controller.render();
  assert.equal(get('#session-delete-dialog').open,false);
  await document.fire('click',{target:b});await get('#session-delete-open').fire('click');assert.equal(get('#session-delete-dialog').open,true);
  await get('#session-delete-dialog').fire('close'); // delayed close from the previous dialog
  post.resolve({});await pending;assert.equal(get('#session-delete-dialog').open,true);
  // The new preview remains live after the delayed event.
  const after=get('#session-delete-confirm').fire('click');await after;
  assert.equal(calls.filter(([url])=>url.endsWith('/two/delete')).length,1);
  controller.dispose();assert.equal(get('#session-delete-dialog').open,false);
});

test('terminal failed request releases the lock only after refresh and allows a retry',async()=>{
  const document=new Target(),refreshWait=defer(),calls=[],messages=[];const button=new Target();button.dataset.terminalOpen='x';document.nodes=[button];
  const controller=createTerminalController({document,businessDisabled:()=>false,api:async(...args)=>{calls.push(args);throw Error('failed');},
    refresh:()=>refreshWait.promise,toast:(...a)=>messages.push(a)});
  const first=document.fire('click',{target:button});await Promise.resolve();assert.equal(button.disabled,true);
  const replacement=new Target();replacement.dataset.terminalOpen='x';document.nodes=[replacement];controller.sync();assert.equal(replacement.disabled,true);
  await document.fire('click',{target:replacement});assert.equal(calls.length,1);
  refreshWait.resolve();await first;assert.equal(replacement.disabled,false);assert.deepEqual(messages,[['failed',true]]);controller.dispose();
});

test('seat and other reconnect buttons share pending state across rerender and refresh once',async()=>{
  const document=new Target(),wait=defer(),calls=[];let refreshes=0;
  const ports={document,businessDisabled:b=>Boolean(b.businessDisabled),api:(...args)=>{calls.push(args);return wait.promise;},refresh:async()=>{refreshes++;},toast:()=>{}};
  const lead=new Target(),review=new Target(),detail=new Target();
  for(const button of [lead,review,detail]) button.dataset.reconnect='shared';
  const other=new Target();other.dataset.reconnect='other';document.nodes=[lead,review,detail,other];
  const dispose=configureTerminal(ports),pending=document.fire('click',{target:lead});
  assert.deepEqual([lead.disabled,review.disabled,detail.disabled,other.disabled],[true,true,true,false]);
  const replacement=new Target();replacement.dataset.reconnect='shared';document.nodes=[replacement,review,detail,other];
  const {syncTerminal}=await import('../public/views/terminal.js');syncTerminal();assert.equal(replacement.disabled,true);
  await document.fire('click',{target:replacement});assert.deepEqual(calls,[['/sessions/shared/reconnect',{}]]);
  wait.resolve({});await pending;assert.equal(refreshes,1);assert.equal(replacement.disabled,false);dispose();
});
