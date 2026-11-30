import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { taskInput } from '../src/goals/tasks.js';

async function fixture(t) {
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'roundtable-task-')));
  const store=new Store(),adapters=new CliAdapters();let sends=0;
  adapters.deliver=async()=>{sends++;throw new Error('unexpected dispatch');};
  const engine=new Engine(store,{adapters});
  const session=await engine.createSession({provider:'codex',cwd,mode:'read-only'});
  t.after(async()=>{await engine.shutdown();store.close();await rm(cwd,{recursive:true,force:true});});
  return{store,engine,session,sends:()=>sends};
}

test('general registration persists the three task fields without waking an agent; detail reaches every task prompt',async t=>{
  const f=await fixture(t);
  const run=await f.engine.createRun({workMode:'general',goal:'Check the evidence',description:'Read the report and explain the missing evidence.',sessionId:f.session.id});
  assert.equal(run.workMode,'general');assert.equal(run.goal,'Check the evidence');assert.equal(run.description,'Read the report and explain the missing evidence.');
  assert.equal(run.sessionId,f.session.id);assert.equal(run.reviewerId,null);assert.equal(run.workerId,null);assert.equal(run.decisionFlow,false);
  assert.equal(run.criteria.length,1);assert.equal(run.criteria[0].type,'actor');assert.equal(run.status,'paused');
  for(const kind of ['work','nudge','review','decision'])assert.match(f.engine.prompt(run,kind),/Read the report and explain the missing evidence\./);
  await f.engine.tick();assert.equal(f.sends(),0);assert.equal(f.store.all('deliveries').length,0);
  // Deliberate fail-closed staging boundary until the authenticated reservation
  // planner and dispatch admission path are connected. Never silently run it.
  assert.throws(()=>f.engine.change(run.id,'resume'),/주관 기기/);
  assert.equal(f.sends(),0);
});

test('general tasks reject hidden collaboration controls and require an actual detailed description',()=>{
  const input={workMode:'general',goal:'Task',description:'Detailed task'};
  for(const extra of [{reviewerId:'other'},{workerId:'other'},{delegateDecisions:true},{criteria:[{type:'manual',label:'Hidden condition'}]}])assert.throws(()=>taskInput({...input,...extra}));
  assert.throws(()=>taskInput({...input,description:' '}),/세부 설명/);
  assert.throws(()=>taskInput({...input,workMode:'unknown'}));
});

test('general task revision preserves description history, ownership and cumulative budgets',async t=>{
  const f=await fixture(t);
  const run=await f.engine.createRun({workMode:'general',goal:'Before',description:'Original detail',sessionId:f.session.id});
  const revised=await f.engine.revise(run.id,{goal:'After',description:'Revised detail'});
  assert.equal(revised.workMode,'general');assert.equal(revised.sessionId,run.sessionId);assert.equal(revised.description,'Revised detail');
  assert.equal(revised.history[0].description,'Original detail');assert.equal(revised.history[0].workMode,'general');
  assert.equal(revised.version,2);assert.deepEqual(revised.limits,run.limits);assert.equal(revised.startedAt,run.startedAt);
  const again=await f.engine.revise(run.id,{goal:'Title only'});assert.equal(again.description,'Revised detail');
  assert.equal(f.sends(),0);
});

test('existing API goal shape and collaboration criteria remain distinct',async t=>{
  const f=await fixture(t);
  const old=await f.engine.createRun({goal:'Legacy goal',sessionId:f.session.id,criteria:[{type:'manual',label:'Human evidence'}]});
  assert.equal(old.workMode,undefined);assert.equal(old.description,undefined);assert.equal(old.criteria[0].type,'manual');
  f.engine.change(old.id,'stop');
  const collaboration=await f.engine.createRun({workMode:'collaboration',goal:'Shared task',description:'Check separate evidence',sessionId:f.session.id,criteria:[{type:'file',label:'Artifact',path:'proof.txt'}]});
  assert.equal(collaboration.criteria[0].type,'file');assert.equal(collaboration.description,'Check separate evidence');
  assert.equal(collaboration.requiresReservation,true);assert.equal(f.sends(),0);
});
