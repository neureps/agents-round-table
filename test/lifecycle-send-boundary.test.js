import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { hostRequest } from '../src/agents/providers/claude-host.js';
import net from 'node:net';
import { id } from '../src/core/util.js';

for(const change of ['spec','stop']) test(`CLI checks ${change} after authentication and before runner`,async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'rt-boundary-'))),store=new Store();let release,entered;
  const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);let calls=0;
  const adapters=new CliAdapters({runner:async()=>{calls++;return {spawned:false,reason:'fixture'};}});
  adapters.authenticate=async()=>{entered();await gate;return {env:{}};};
  const engine=new Engine(store,{adapters});t.after(async()=>{await engine.shutdown();store.close();await rm(root,{recursive:true,force:true});});
  const project=engine.createProject({name:'test'});project.intake={spec:{outcome:'before'},questions:[]};store.put('projects',project);
  const session=await engine.createSession({provider:'codex',cwd:root,mode:'workspace-write'});
  const run=await engine.createRun({projectId:project.id,sessionId:session.id,goal:'test',decisionFlow:false,criteria:[{type:'manual',label:'check'}]});
  engine.change(run.id,'resume');await engine.tick();await started;
  if(change==='spec') {const p=store.get('projects',project.id);p.intake.spec.outcome='after';store.put('projects',p);}
  else engine.change(run.id,'stop');
  release();await Promise.all([...engine.running.values()].map(job=>job.promise));
  assert.equal(calls,0);assert.equal(store.where('deliveries','runId',run.id)[0].status,'not_sent');
});

test('completed goal permits confirmation dispatch but an aborted confirmation sends nothing',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'rt-confirm-boundary-'))),store=new Store();let calls=0;
  const adapters=new CliAdapters({authenticate:async()=>({env:{}}),runner:async()=>{calls++;return {spawned:false,reason:'synthetic'};}});
  const engine=new Engine(store,{adapters});t.after(async()=>{await engine.shutdown();store.close();await rm(root,{recursive:true,force:true});});
  const session=await engine.createSession({provider:'codex',cwd:root,mode:'workspace-write'});
  const run=await engine.createRun({sessionId:session.id,goal:'완료',criteria:[{type:'manual',label:'확인'}]});
  run.status='completed';store.put('runs',run);
  const first=engine.enqueue(run,session.id,'timetable_confirm',undefined,'반납 확인');await engine.dispatch(first.id,new AbortController().signal);
  assert.equal(calls,1);
  const second=engine.enqueue(run,session.id,'timetable_confirm',undefined,'다시 확인');await engine.dispatch(second.id,AbortSignal.abort());
  assert.equal(calls,1);assert.equal(store.get('deliveries',second.id).status,'not_sent');
});

test('Claude host checks guard after socket connect and before writing prompt',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'rt-claude-boundary-')),socketPath=path.join(root,'host.sock');let prompts=0;
  const server=net.createServer(socket=>socket.on('data',()=>{prompts++;socket.end('{"ok":true}\n');}));
  await new Promise((resolve,reject)=>server.listen(socketPath,resolve).once('error',reject));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
  await assert.rejects(hostRequest(socketPath,{op:'prompt',prompt:'fixture'},5000,()=>{throw Error('changed');}),/changed/);
  assert.equal(prompts,0);await hostRequest(socketPath,{op:'prompt',prompt:'fixture'},5000,()=>{});assert.equal(prompts,1);
});

test('a follow-up without repeated handoff still rechecks spec after authentication',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'rt-followup-boundary-'))),store=new Store();
  let release,entered,auths=0,sends=0;const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r),native=id();
  const adapters=new CliAdapters({authenticate:async()=>{if(++auths===2){entered();await gate;}return {env:{}};},runner:async(_cmd,_args,opts)=>{
    sends++;for(const event of [{type:'thread.started',thread_id:native},{type:'item.completed',item:{type:'agent_message',text:'done'}},
      {type:'turn.completed',usage:{input_tokens:1}}]) opts.onLine(JSON.stringify(event));return {spawned:true,code:0,stderr:''};}});
  const engine=new Engine(store,{adapters});t.after(async()=>{await engine.shutdown();store.close();await rm(root,{recursive:true,force:true});});
  const project=engine.createProject({name:'fixture'});project.intake={spec:{outcome:'before'},questions:[]};store.put('projects',project);
  const session=await engine.createSession({provider:'codex',cwd:root,mode:'workspace-write'});
  const run=await engine.createRun({projectId:project.id,sessionId:session.id,goal:'fixture',decisionFlow:false,criteria:[{type:'manual',label:'confirm'}]});
  engine.change(run.id,'resume');await engine.tick();await Promise.all([...engine.running.values()].map(job=>job.promise));
  const first=store.where('deliveries','runId',run.id)[0];assert.equal(first.status,'succeeded');assert.equal(first.handoffManifest.included,true);assert.equal(sends,1);
  const current=engine.run(run.id);current.status='ready';store.put('runs',current);
  const next=engine.enqueue(current,session.id,'work',id(),'후속 요청'),promise=engine.dispatch(next.id,new AbortController().signal);
  await started;assert.equal(store.get('deliveries',next.id).handoffManifest.included,false);
  const changed=store.get('projects',project.id);changed.intake.spec.outcome='after';store.put('projects',changed);
  release();await promise;assert.equal(sends,1);assert.equal(store.get('deliveries',next.id).status,'not_sent');
});
