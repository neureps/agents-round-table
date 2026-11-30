import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { execute } from '../src/agents/process.js';
import { seatRun, timeLimitLabel } from '../public/views/render-ide-shell.js';
import { startServer } from '../src/web/server.js';

const minute=60000;
function fixture(t, overrides={}) {
  const clock={now:1e12},store=new Store(),engine=new Engine(store,{now:()=>clock.now});
  const run={id:'goal',projectId:'project',version:1,status:'paused',goal:'목표',startedAt:clock.now-193*minute,pausedAt:clock.now,
    pausedMs:0,iteration:1,messages:1,limits:{durationMs:60*minute,iterations:10,messages:10,noProgress:2},...overrides};
  store.put('runs',run);t.after(async()=>{await engine.shutdown();store.close();});return {clock,store,engine,run};
}
test('time-only CAS adds 30 minutes beyond elapsed while keeping a paused goal stopped',t=>{
  const f=fixture(t,{reason:'목표를 고쳤습니다. 자동 재개하지 못했습니다: 시간 상한에 도달했습니다.'});
  const res=f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute});
  assert.equal(res.elapsed,193*minute);assert.equal(res.adjustment,133*minute);assert.equal(res.after,223*minute);
  const run=f.engine.run('goal');assert.equal(run.status,'paused');assert.equal(run.pausedAt,f.clock.now);assert.match(run.reason,/재개/);
  assert.deepEqual({...run.limits,durationMs:0},{durationMs:0,iterations:10,messages:10,noProgress:2});
  assert.throws(()=>f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute}),e=>e.status===409);
  assert.throws(()=>f.engine.addRunTime('goal',{expectedVersion:2,expectedDuration:223*minute}),e=>e.status===409);
  assert.equal(f.store.latestEvents(1)[0].kind,'run.time_added');
});
test('time limit can become paused without resuming, but other reached limits stay stopped',t=>{
  const f=fixture(t,{status:'limit_reached',startedAt:1e12-60*minute,reason:'시간 상한'});
  assert.equal(f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute}).status,'paused');
  const run=f.engine.run('goal');run.status='limit_reached';run.iteration=run.limits.iterations;f.store.put('runs',run);
  assert.equal(f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:90*minute}).status,'limit_reached');
});
test('24-hour cap, stopped states, and invalid recovery bindings do not bypass checks',t=>{
  const f=fixture(t,{startedAt:null,pausedAt:null,limits:{durationMs:1430*minute,iterations:10,messages:10,noProgress:2}});
  assert.throws(()=>f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:1430*minute}),e=>e.status===409);
  const run=f.engine.run('goal');run.limits.durationMs=60*minute;run.status='completed';f.store.put('runs',run);
  assert.throws(()=>f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute}),e=>e.status===409);
  run.status='blocked';run.noProgressReview={stage:'review',scopeHash:'invalid'};f.store.put('runs',run);
  f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute});assert.equal(f.engine.run('goal').noProgressReview.scopeHash,'invalid');
});
test('in-flight goal budget uses wall time during pause and only grows by new duration',t=>{
  const f=fixture(t,{status:'waiting_result',startedAt:1e12-20*minute,pausedAt:null});
  const budget=f.engine.goalBudget('goal',1);assert.equal(budget(),40*minute);
  f.clock.now+=10*minute;const run=f.engine.run('goal');run.status='paused';run.pausedAt=f.clock.now;f.store.put('runs',run);
  f.clock.now+=5*minute;assert.equal(budget(),25*minute);
  f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute});assert.equal(budget(),55*minute);
  f.clock.now+=56*minute;assert.equal(budget(),0);
});
test('adding time to active work preserves its state and delivery',t=>{
  const f=fixture(t,{status:'waiting_result',startedAt:1e12-20*minute,pausedAt:null,sessionId:'agent'});
  f.store.put('sessions',{id:'agent',transport:'managed'});
  f.store.put('deliveries',{id:'delivery',runId:'goal',sessionId:'agent',version:1,status:'running',kind:'work'});
  f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute});
  assert.equal(f.engine.run('goal').status,'waiting_result');assert.equal(f.store.get('deliveries','delivery').status,'running');
});
test('sequential evaluation uses the current extended budget rather than its initial snapshot',async t=>{
  const f=fixture(t,{status:'evaluating',startedAt:1e12-20*minute,pausedAt:null,
    criteria:[{id:'one',type:'file'},{id:'two',type:'file'},{id:'three',type:'file'}]});
  f.store.put('deliveries',{id:'check',runId:'goal',version:1,status:'succeeded',kind:'work',result:''});
  const controller=new AbortController(),seen=[];
  f.engine.verifier=async (_criterion,_cwd,options)=>{
    seen.push(options.goalRemaining());
    if(seen.length===1){f.clock.now+=10*minute;f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute});f.clock.now+=35*minute;}
    else controller.abort();
    return null;
  };
  await f.engine.evaluate('check',controller.signal);
  assert.deepEqual(seen,[40*minute,25*minute]);
});
test('a limited goal cannot reclaim an agent used by another goal',t=>{
  const f=fixture(t,{status:'limit_reached',sessionId:'agent',startedAt:1e12-60*minute});
  f.store.put('sessions',{id:'agent'});f.store.put('runs',{id:'other',sessionId:'agent',status:'ready'});
  assert.throws(()=>f.engine.addRunTime('goal',{expectedVersion:1,expectedDuration:60*minute}),e=>e.status===409);
  assert.equal(f.engine.run('goal').limits.durationMs,60*minute);
});
test('process can extend goal deadline without extending independent technical timeout',async()=>{
  const started=Date.now();let extension=0;const remaining=()=>Math.max(0,400+extension-(Date.now()-started));
  setTimeout(()=>{extension=800;},80);
  const outcome=await execute(process.execPath,['-e','setTimeout(()=>console.log("ok"),550)'],{timeoutMs:900,goalRemaining:remaining});
  assert.equal(outcome.code,0);assert.match(outcome.stdout,/ok/);
  const next=Date.now();const stopped=await execute(process.execPath,['-e','setTimeout(()=>{},1500)'],{timeoutMs:80,goalRemaining:()=>2000-(Date.now()-next)});
  assert.equal(stopped.reason,'timeout');
});
test('selected goal and seats share selection and time-limit formatting',()=>{
  const state={runs:[{id:'limited',projectId:'p',status:'limit_reached'},{id:'active',projectId:'p',status:'blocked'}]};
  assert.equal(seatRun(state,'p').id,'active');assert.equal(seatRun(state,'p','limited').id,'limited');
  assert.equal(seatRun(state,'p','missing'),null);assert.equal(timeLimitLabel(223.07*minute),'3시간 44분');
});
// 시간 칸의 상태 이름: 일하는 상태에서는 「+30분」이 눌리고, 멈추는 중은 「진행 중」이라고 하지 않는다(서버도 그 상태에서는 시간을 받지 않는다).
test('timer offers +30 in every working state and names a pausing goal as pausing',async t=>{
  const {ui}=await import('../public/ui.js'),{syncGoalTimer}=await import('../public/views/goal-timer.js');
  const before={document:globalThis.document,state:ui.state,stateAt:ui.stateAt};
  t.after(()=>{globalThis.document=before.document;ui.state=before.state;ui.stateAt=before.stateAt;});
  const show=status=>{
    const output={textContent:''},reason={textContent:''},button={disabled:false,setAttribute(){}};
    globalThis.document={querySelector:()=>({dataset:{goalTimer:'goal'},querySelector:s=>s.includes('left')?output:s.includes('add')?button:reason})};
    ui.state={runs:[{id:'goal',status,startedAt:1,limits:{durationMs:60*minute}}],runInfo:{goal:{elapsedMs:10*minute}},deliveries:[]};ui.stateAt=Date.now();
    syncGoalTimer();return {text:output.textContent,reason:reason.textContent,disabled:button.disabled};
  };
  for(const status of ['ready','waiting_result','evaluating','waiting_review','monitoring'])assert.deepEqual(show(status),{text:'50분 · 진행 중',reason:'',disabled:false},status);
  assert.deepEqual(show('pausing'),{text:'50분 · 정지하는 중',reason:'지금 목표 상태(정지하는 중)에서는 시간을 추가할 수 없습니다.',disabled:true});
});
test('time route requires authentication and rejects a repeated stale request',async t=>{
  const f=fixture(t,{startedAt:null,pausedAt:null});
  const web=await startServer({store:f.store,engine:f.engine,port:0,onDiagnostic:()=>{}});t.after(()=>web.close());
  const post=(token)=>fetch(`${web.origin}/api/runs/goal/add-time`,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},
    body:JSON.stringify({expectedVersion:1,expectedDuration:60*minute})});
  assert.equal((await post(null)).status,401);
  const login=await fetch(`${web.origin}/api/local-session`,{method:'POST',headers:{Origin:web.origin}});
  const cookie=login.headers.get('set-cookie').split(';')[0],csrf=(await login.json()).csrf;
  const browserPost=token=>fetch(`${web.origin}/api/runs/goal/add-time`,{method:'POST',headers:{Cookie:cookie,Origin:web.origin,'Content-Type':'application/json',...(token?{'X-CSRF-Token':token}:{})},
    body:JSON.stringify({expectedVersion:1,expectedDuration:60*minute})});
  assert.equal((await browserPost(null)).status,403);
  const result=await browserPost(csrf);assert.equal(result.status,200);assert.equal((await result.json()).after,90*minute);
  assert.equal((await post(web.adminToken)).status,409);
  const missing=await fetch(`${web.origin}/api/runs/remote-goal/add-time`,{method:'POST',headers:{Authorization:`Bearer ${web.adminToken}`,'Content-Type':'application/json'},
    body:JSON.stringify({expectedVersion:1,expectedDuration:60*minute})});assert.equal(missing.status,404);
});
