import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.js';
import { Store } from '../src/core/store.js';
import { requestBytes } from '../src/agents/request-metrics.js';

test('UTF-8 byte parts include Korean, emoji and attachments without overlap',()=>{
  const base='질문📦첨부',memory='기억🙂',m=requestBytes(base+memory,{base,memory});
  assert.equal(m.total,Buffer.byteLength(base+memory));assert.equal(m.parts.base+m.parts.memory,m.total);
  assert.equal(requestBytes(base+memory,{base:'다른 값',memory}).parts,null);
  assert.equal(requestBytes('\ud83d\ude42',{base:'\ud83d',memory:'\ude42'}).parts,null);
});

test('prepared measurement is persisted before dispatch; provider failure and exception do not change dispatch semantics',async t=>{
  const store=new Store();t.after(()=>store.close());let calls=0;
  const adapters={deliver:async()=>{calls++;assert.equal(store.get('deliveries','d').telemetry.dispatchStatus,'prepared');
    if(calls===1)return {status:'refused',usage:{input_tokens:1,output_tokens:2,cache_read_input_tokens:0,cache_creation_input_tokens:0},usageScope:'delivery'};
    throw Error('adapter failed');}};
  const engine=new Engine(store,{adapters}),session={id:'s',provider:'claude',interface:'cli',transport:'managed',role:'reviewer'},delivery={id:'d',body:'질문🙂'};
  store.put('deliveries',{id:'d'});const result=await engine.deliverAgent(session,delivery);
  assert.equal(result.status,'refused');assert.equal(store.get('deliveries','d').telemetry.usageEvidence.total,3);
  assert.equal(store.get('deliveries','d').telemetry.requestBytes.total,Buffer.byteLength(delivery.body));
  await assert.rejects(engine.deliverAgent(session,delivery),/adapter failed/);
  assert.equal(store.get('deliveries','d').telemetry.dispatchStatus,'uncertain');
});

test('telemetry storage failures do not change adapter result or thrown error',async t=>{
  const store=new Store();t.after(()=>store.close());let fail=false;
  const adapters={deliver:async()=>{if(fail)throw Error('provider error');return {status:'succeeded',result:'ok'};}};
  const engine=new Engine(store,{adapters});store.get=()=>{throw Error('telemetry unavailable');};
  const session={provider:'claude',interface:'cli'},delivery={id:'d',body:'example'};
  assert.equal((await engine.deliverAgent(session,delivery)).status,'succeeded');
  fail=true;await assert.rejects(engine.deliverAgent(session,delivery),/provider error/);
});


test('accounting does not replace a non-object adapter return',async t=>{
  const store=new Store();t.after(()=>store.close());const engine=new Engine(store,{adapters:{deliver:async()=>undefined}});
  store.put('deliveries',{id:'d'});
  assert.equal(await engine.deliverAgent({provider:'claude',interface:'cli'},{id:'d',body:'text'}),undefined);
  assert.equal(store.get('deliveries','d').telemetry.dispatchStatus,'unknown');
});
