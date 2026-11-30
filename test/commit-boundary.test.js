import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
const exists = file => access(file).then(() => true, () => false);
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'rt-commit-')),store = new Store(path.join(root,'state.sqlite'));
  const engine = new Engine(store); engine.dataDir = path.join(root,'data'); await mkdir(engine.dataDir);
  engine.adapters.deliver = async () => { throw Error('model must not be called'); };
  const project = engine.createProject({ name: 'commit fixture' });
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root,{recursive:true,force:true}); });
  const delivery = { id:'delivery-fixture',projectId:project.id,sessionId:'fixture',status:'succeeded',kind:'intake',
    finishedAt:100,body:'committed request',result:'committed result' };
  return {root,store,engine,project,delivery,file:path.join(engine.dataDir,'projects',project.id,'deliveries',delivery.id+'.md')};
}
test('nested outer rollback discards files, journal changes, event notifications and commit callbacks',async t=>{
  const w = await fixture(t),history=w.store.all('journal_history'),events=w.store.events(); let commits=0,callbacks=0;
  w.store.on('committed',()=>{commits++;});
  assert.throws(()=>w.store.transaction(()=>{
    w.store.transaction(()=>{w.store.put('deliveries',w.delivery);w.store.afterCommit(()=>{callbacks++;});w.store.event('fixture',{});});
    assert.equal(w.engine.recordQueue.length,0,'no record job escapes before COMMIT');throw Error('outer rollback');
  }),/outer rollback/);
  await w.engine.recordsFlush();
  assert.equal(w.store.get('deliveries',w.delivery.id),null);assert.equal(await exists(w.file),false);
  assert.deepEqual(w.store.all('journal_history'),history);assert.deepEqual(w.store.events(),events);
  assert.equal(commits,0);assert.equal(callbacks,0);assert.equal(w.store.depth,0);
});
test('nested commit enqueues one immutable record only after the outer transaction succeeds',async t=>{
  const w=await fixture(t);let commits=0,copies=0;const original=w.engine.recordDelivery.bind(w.engine);
  w.engine.recordDelivery=async delivery=>{copies++;return original(delivery);};w.store.on('committed',()=>{commits++;});
  const result=w.store.transaction(()=>{
    w.store.transaction(()=>w.store.put('deliveries',w.delivery));
    w.delivery.result='mutated object after serialization';assert.equal(w.engine.recordQueue.length,0);return 42;
  });
  assert.equal(result,42);assert.equal(commits,1);assert.equal(w.engine.recordQueue.length,1);
  await w.engine.recordsFlush();assert.equal(copies,1);assert.match(await readFile(w.file,'utf8'),/committed result/);
  assert.doesNotMatch(await readFile(w.file,'utf8'),/mutated object/);assert.equal(w.store.depth,0);
});
test('postcommit listener failures keep persistence, depth, other listeners and later transactions intact',async t=>{
  const w=await fixture(t),seen=[];
  w.store.on('committed',()=>{throw Error('SECRET_PAYLOAD');});
  w.store.on('committed',()=>seen.push('committed'));
  w.store.on('event',()=>{throw Error('SECRET_EVENT');});
  w.store.on('event',event=>seen.push(event.kind));let once=0;w.store.once('event',()=>{once++;throw Error('once failure');});
  const result=w.store.transaction(()=>{
    w.store.put('meta',{id:'persisted',value:1});w.store.event('first',{});w.store.event('second',{});
    w.store.afterCommit(()=>{throw Error('SECRET_CALLBACK');});w.store.afterCommit(()=>seen.push('callback'));return 'success';
  });
  assert.equal(result,'success');assert.equal(w.store.depth,0);assert.equal(w.store.get('meta','persisted').value,1);
  assert.deepEqual(seen,['committed','first','second','callback']);assert.equal(once,1);
  w.store.transaction(()=>{w.store.put('meta',{id:'persisted',value:2});w.store.event('later',{});});
  assert.equal(w.store.depth,0);assert.equal(w.store.get('meta','persisted').value,2);assert.ok(seen.includes('later'));
  const reopened=new Store(w.store.filename);assert.equal(reopened.get('meta','persisted').value,2);reopened.close();
  assert.equal(w.store.diagnostics.some(d=>d.includes('SECRET')),false);
});
test('reentrant commits and standalone events are published in complete original batches',()=>{
  const store=new Store(),seen=[];let reentered=false,commits=0;
  store.on('committed',()=>{
    commits++;
    if(!reentered){reentered=true;store.transaction(()=>{store.event('new-transaction',{});store.afterCommit(()=>seen.push('new-callback'));});store.event('new-outside',{});}
  });
  store.on('event',event=>seen.push(event.kind));
  store.transaction(()=>{store.event('old-first',{});store.event('old-second',{});store.afterCommit(()=>seen.push('old-callback'));});
  assert.deepEqual(seen,['old-first','old-second','old-callback','new-transaction','new-callback','new-outside']);
  assert.equal(commits,2);assert.equal(store.depth,0);assert.deepEqual(store.pending,[]);assert.deepEqual(store.commitBatches,[]);store.close();
});
test('postcommit diagnostics are bounded and async listener rejection cannot become an unhandled rejection',async()=>{
  const store=new Store();store.on('event',async()=>{throw Error('PRIVATE');});let delivered=0;store.on('event',()=>{delivered++;});
  for(let n=0;n<80;n++)store.event('fixture',{});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(delivered,80);assert.equal(store.diagnostics.length,50);assert.equal(JSON.stringify(store.diagnostics).includes('PRIVATE'),false);store.close();
});
test('both nested and outer transaction callbacks must be synchronous',()=>{
  const store=new Store();
  assert.throws(()=>store.transaction(()=>{store.put('meta',{id:'outer'});return Promise.resolve();}),/비동기 작업 불가/);
  assert.throws(()=>store.transaction(()=>{store.put('meta',{id:'nested'});store.transaction(()=>Promise.resolve());}),/비동기 작업 불가/);
  assert.equal(store.get('meta','outer'),null);assert.equal(store.get('meta','nested'),null);assert.equal(store.depth,0);store.close();
});
