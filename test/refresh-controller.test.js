import test from 'node:test';
import assert from 'node:assert/strict';
import { createRefreshController } from '../public/controllers/refresh.js';
const deferred = () => { let resolve,reject; const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject}; };
const turn = () => new Promise(resolve=>setImmediate(resolve));
function fixture() {
  const pending=[],applied=[],failed=[];let auth='A',inflight=0,max=0;
  const controller=createRefreshController({identity:()=>auth,load:()=>{const next=deferred();pending.push(next);inflight++;max=Math.max(max,inflight);
    return next.promise.finally(()=>{inflight--;});},apply:value=>applied.push(value),failed:error=>failed.push(error.message)});
  return{controller,pending,applied,failed,auth:value=>{auth=value;},max:()=>max};
}
test('concurrent callers share one HTTP reader and await their own ticket follow-up',async()=>{
  const w=fixture(),first=w.controller.refresh();await turn();
  const second=w.controller.refresh(),third=w.controller.refresh();assert.notEqual(first,second);assert.equal(w.pending.length,1);
  w.pending[0].resolve({state:{cursor:1},old:true});await turn();assert.equal(w.pending.length,2);assert.equal(w.applied.length,1);await first;
  w.pending[1].resolve({state:{cursor:2}});await Promise.all([first,second,third]);assert.deepEqual(w.applied,[{state:{cursor:1},old:true},{state:{cursor:2}}]);assert.equal(w.max(),1);
});
test('an old failure with a queued successor neither marks the connection failed nor rejects successful callers',async()=>{
  const w=fixture(),first=w.controller.refresh();await turn();const second=w.controller.refresh();w.pending[0].reject(Error('old failure'));await turn();
  assert.equal(w.failed.length,0);w.pending[1].resolve({state:{cursor:2}});await Promise.all([first,second]);assert.equal(w.failed.length,0);assert.equal(w.applied.length,1);
});
test('auth changes discard pending data/failures and read the current identity before applying',async()=>{
  for(const outcome of ['success','failure']){
    const w=fixture(),pending=w.controller.refresh();await turn();w.auth('B');
    if(outcome==='success')w.pending[0].resolve({state:{cursor:999},secret:'A'});else w.pending[0].reject(Error('auth A failure'));
    await turn();assert.equal(w.applied.length,0);assert.equal(w.failed.length,0);assert.equal(w.pending.length,2);
    w.pending[1].resolve({state:{cursor:1},identity:'B'});await pending;assert.deepEqual(w.applied,[{state:{cursor:1},identity:'B'}]);
  }
});
test('explicit auth generations reject a reused credential response and revision guards reject older state',async()=>{
  const w=fixture(),first=w.controller.refresh();await turn();w.controller.invalidate();w.pending[0].resolve({state:{cursor:10},oldGeneration:true});await turn();
  w.pending[1].resolve({state:{cursor:12}});await first;
  const stale=w.controller.refresh();await turn();w.pending[2].resolve({state:{cursor:11}});await stale;assert.equal(w.applied.length,1);
  const equal=w.controller.refresh();await turn();w.pending[3].resolve({state:{cursor:12},sameCursorNewSummary:true});await equal;assert.equal(w.applied.length,2);
  w.auth('new-auth');const next=w.controller.refresh();await turn();w.pending[4].resolve({state:{cursor:1}});await next;assert.equal(w.applied.length,3);
});
test('the current failure is reported once, is retryable, and renderer exceptions do not become connection failures',async()=>{
  const w=fixture(),pending=w.controller.refresh();await turn();w.pending[0].reject(Error('current'));await assert.rejects(pending,/current/);assert.deepEqual(w.failed,['current']);
  const retry=w.controller.refresh();await turn();w.pending[1].resolve({state:{cursor:2}});await retry;assert.equal(w.applied.length,1);
  let failures=0,loads=0;
  const renderer=createRefreshController({identity:()=>1,load:()=>{loads++;if(loads===1)throw Error('sync load');return{};},
    apply:()=>{throw Error('render');},failed:()=>{failures++;}});
  await assert.rejects(renderer.refresh(),/sync load/);await assert.rejects(renderer.refresh(),/render/);assert.equal(loads,2);assert.equal(failures,1);
});
test('a refresh requested from apply runs after that publication and a microtask request cannot be lost',async()=>{
  let count=0,controller,followup;const applied=[];
  controller=createRefreshController({identity:()=>1,load:async()=>({n:++count}),apply:value=>{applied.push(value.n);if(value.n===1)followup=controller.refresh();}});
  await controller.refresh();await followup;assert.deepEqual(applied,[1,2]);
  let late;controller=createRefreshController({identity:()=>1,load:async()=>({n:++count}),apply:value=>{if(value.n===3)queueMicrotask(()=>{late=controller.refresh();});}});
  await controller.refresh();await late;assert.equal(count,4);
});

test('continuous SSE refreshes publish every valid snapshot and settle old/middle tickets without waiting for quiet',async()=>{
  const w=fixture(),settled=[];
  w.controller.refresh().then(()=>settled.push(1));await turn();
  for(let n=1;n<=8;n++){
    w.controller.refresh().then(()=>settled.push(n+1));
    w.pending[n-1].resolve({state:{cursor:n},n});await turn();
    assert.equal(w.applied.length,n);assert.ok(settled.includes(n),`ticket ${n} settled while a successor remains pending`);
    assert.equal(w.pending.length,n+1);assert.equal(w.max(),1);
  }
  w.pending[8].resolve({state:{cursor:9},n:9});await turn();assert.equal(settled.length,9);assert.equal(w.applied.length,9);
});
test('repeated failures under continuous notifications bound the older tickets to one recovery read',async()=>{
  const w=fixture();let firstError;
  w.controller.refresh().catch(error=>{firstError=error.message;});await turn();
  const middle=w.controller.refresh().catch(()=>{});w.pending[0].reject(Error('first'));await turn();assert.equal(firstError,undefined);
  const last=w.controller.refresh();w.pending[1].reject(Error('second'));await turn();assert.equal(firstError,'second');
  w.pending[2].resolve({state:{cursor:3}});await Promise.all([middle,last]);assert.equal(w.failed.length,0);
});
