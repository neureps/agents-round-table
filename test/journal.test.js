import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/core/store.js';
import {attachJournal, openJournaledStore} from '../src/journal/journal.js';
import {id} from '../src/core/util.js';

const folderFor=t=>{const folder=mkdtempSync(path.join(os.tmpdir(),'roundtable-journal-'));t.after(()=>rmSync(folder,{recursive:true,force:true}));return folder;};

test('journal writes ordered history files and a restart handoff; failed exports retry from durable DB', async t => {
  const folder=folderFor(t),filename=path.join(folder,'state.sqlite');
  let store=new Store(filename),journal=attachJournal(store,{retryMs:20});
  const projectId=id(), sessionId=id(), runId=id();
  store.put('projects',{id:projectId,name:'research'});
  store.put('sessions',{id:sessionId,name:'executor',nativeId:'native',credentialHash:'do-not-export'});
  const run={id:runId,projectId,sessionId,goal:'continue later',criteria:[],status:'ready'};
  store.put('runs',run);
  store.put('deliveries',{id:id(),runId,result:'raw result',status:'succeeded'});
  store.put('runs',{...run,status:'paused',reason:'user stop'});
  await journal.flush();
  const historyDir=path.join(journal.directory,projectId);
  let files=readdirSync(historyDir).filter(n=>/^\d/.test(n)).sort();
  assert.ok(files.length>=5);
  const records=files.map(n=>JSON.parse(readFileSync(path.join(historyDir,n))));
  assert.ok(records.some(r=>r.delivery?.result==='raw result'));
  assert.ok(records.some(r=>r.run?.status==='paused'));
  const handoff=JSON.parse(readFileSync(path.join(historyDir,'current-handoff.json')));
  assert.equal(handoff.runs[0].status,'paused');
  assert.equal(handoff.roles[0].nativeId,'native');
  assert.equal(JSON.stringify(handoff).includes('do-not-export'),false);
  for(const name of [...files,'current-handoff.json'])assert.equal(statSync(path.join(historyDir,name)).mode&0o777,0o600,name);
  const count=store.all('journal_history').length;
  assert.throws(()=>store.transaction(()=>{store.put('runs',{...run,status:'completed'});throw Error('rollback');}));
  assert.equal(store.all('journal_history').length,count);
  await journal.flush();assert.equal(readdirSync(historyDir).filter(n=>/^\d/.test(n)).length,files.length,'a rolled-back change exports nothing');
  store.close();store=new Store(filename);journal=attachJournal(store,{retryMs:20});
  assert.equal(store.get('runs',runId).status,'paused');
  const blocked=path.join(folder,'blocked');writeFileSync(blocked,'not a folder');
  journal.directory=blocked;
  store.put('runs',{...run,status:'cancelled',reason:'stopped'});
  await journal.flush();
  assert.ok(journal.error,'the failure is reported');assert.equal(journal.status().error,journal.error);
  assert.equal(store.get('runs',runId).status,'cancelled','the database keeps the change');
  store.close();store=new Store(filename);journal=attachJournal(store);
  await journal.flush();
  assert.equal(journal.error,null);
  assert.equal(JSON.parse(readFileSync(path.join(historyDir,'current-handoff.json'))).runs[0].status,'cancelled');
  store.close();
});

test('masking: files hide secrets (and only secrets) while the database keeps the original text', async t => {
  const folder=folderFor(t),store=new Store(path.join(folder,'state.sqlite')),journal=attachJournal(store);
  const projectId=id(),runId=id(),deliveryId=id();
  store.put('projects',{id:projectId,name:'masking'});
  const body='first line\nsecond line with api_key=sk-live-123456789 and header Bearer abc.def-ghi\nmail me at person@example.test please — 한글도 그대로';
  const run={id:runId,projectId,sessionId:id(),goal:'mask',criteria:[],status:'ready',lastResult:'result password: hunter2 done',reviewFeedback:'token=zzz999 ok'};
  store.put('runs',run);
  store.put('deliveries',{id:deliveryId,runId,body,sentBody:body,result:body,status:'succeeded'});
  journal.save({id:'project:'+projectId,projectId,title:'memo',notes:'notes with secret=hidden-value and bob@example.test',status:'in_progress',revision:1,createdAt:1,updatedAt:1},'created');
  await journal.flush();
  const dir=path.join(journal.directory,projectId),files=readdirSync(dir),text=files.map(n=>readFileSync(path.join(dir,n),'utf8')).join('\n');
  for(const leaked of ['sk-live-123456789','abc.def-ghi','person@example.test','hunter2','zzz999','hidden-value','bob@example.test'])assert.equal(text.includes(leaked),false,`${leaked} is not in any file`);
  assert.match(text,/api_key=\[redacted\]/);assert.match(text,/Bearer \[redacted\]/);assert.match(text,/\[redacted-email\]/);assert.match(text,/password: \[redacted\]/);
  const record=JSON.parse(readFileSync(path.join(dir,files.filter(n=>/^\d/.test(n)).find(n=>JSON.parse(readFileSync(path.join(dir,n))).delivery)),'utf8'));
  assert.match(record.delivery.body,/^first line\nsecond line with api_key=\[redacted\] and header Bearer \[redacted\]\nmail me at \[redacted-email\] please — 한글도 그대로$/,'newlines, length and everything else are preserved');
  assert.equal(store.get('deliveries',deliveryId).body,body,'the database keeps the original');assert.equal(store.get('runs',runId).lastResult,'result password: hunter2 done');
  assert.equal(store.get('journal','project:'+projectId).notes,'notes with secret=hidden-value and bob@example.test');
  const long='x'.repeat(5000),again=id();store.put('deliveries',{id:again,runId,body:long,status:'queued'});await journal.flush();
  assert.equal(readdirSync(dir).map(n=>readFileSync(path.join(dir,n),'utf8')).join('').includes(long),true,'long bodies are not truncated');
  store.close();
});

test('exports are coalesced, run after commit (never inside a transaction) and a shutdown flush leaves nothing behind', async t => {
  const folder=folderFor(t),store=new Store(path.join(folder,'state.sqlite')),journal=attachJournal(store);
  const projectId=id(),runId=id();store.put('projects',{id:projectId,name:'coalesce'});
  const run={id:runId,projectId,sessionId:id(),goal:'many',criteria:[],status:'ready'};
  store.put('runs',run);await journal.flush();
  const before=journal.exporter.runs;
  for(let i=1;i<=100;i++)store.put('runs',{...run,iteration:i,reason:`step ${i}`});
  assert.equal(journal.exporter.runs,before,'nothing is exported synchronously, inside the puts');
  assert.ok(journal.exporter.hasPending(),'rows wait for the export');
  await journal.flush();
  assert.ok(journal.exporter.runs-before<=3,`100 puts caused only ${journal.exporter.runs-before} export run(s)`);
  const dir=path.join(journal.directory,projectId);
  assert.equal(readdirSync(dir).filter(n=>/^\d/.test(n)).length,store.all('journal_history').length,'every history row became a file');
  assert.equal(JSON.parse(readFileSync(path.join(dir,'current-handoff.json'))).runs[0].iteration,100,'the handoff shows the latest state');
  // closing the store exports what is still waiting (a synchronous safety net for paths that cannot await)
  store.put('runs',{...run,iteration:101,status:'paused'});assert.equal(journal.exporter.hasPending(),true);
  store.close();
  assert.equal(JSON.parse(readFileSync(path.join(dir,'current-handoff.json'))).runs[0].iteration,101,'close flushed the last change');
  const reopened=new Store(path.join(folder,'state.sqlite'));t.after(()=>reopened.close());const second=attachJournal(reopened);
  assert.equal(second.exporter.hasPending(),false,'nothing is left after a flushed close');
});

test('a failing export is retried on its own and on the next change, without losing or duplicating files', async t => {
  const folder=folderFor(t),store=new Store(path.join(folder,'state.sqlite')),journal=attachJournal(store,{retryMs:30});t.after(()=>journal.exporter.flushSync());
  const projectId=id(),runId=id();store.put('projects',{id:projectId,name:'retry'});
  const good=journal.directory,blocked=path.join(folder,'blocked-file');writeFileSync(blocked,'x');
  journal.directory=blocked;
  const run={id:runId,projectId,sessionId:id(),goal:'retry',criteria:[],status:'ready'};
  store.put('runs',run);await journal.flush();
  assert.ok(journal.error);assert.equal(journal.exporter.cursor(),0,'the cursor did not move');
  journal.directory=good;
  for(let i=0;i<50&&journal.error;i++)await new Promise(r=>setTimeout(r,20));        // 재시도 타이머가 스스로 내보낸다
  assert.equal(journal.error,null,'the retry timer exported by itself');
  const dir=path.join(good,projectId),names=readdirSync(dir).filter(n=>/^\d/.test(n));
  assert.equal(names.length,store.all('journal_history').length);assert.equal(new Set(names).size,names.length);
});

test('the server opens its store with the journal attached before recovery, so goals changed by a restart recovery are in the history', t => {
  const folder = folderFor(t), file = path.join(folder, 'roundtable.sqlite');
  const first = new Store(file), project = {id: id(), name: 'p', createdAt: 1};
  first.put('projects', project);
  first.put('runs', {
    id: id(), projectId: project.id, sessionId: id(), cwd: folder, goal: 'g', version: 1,
    status: 'waiting_result', criteria: [], iteration: 1, limits: {iterations: 3}
  });
  first.close();
  const store = openJournaledStore(file);
  t.after(() => store.close());
  const entries = store.all('journal_history').filter(entry => entry.action === 'run_snapshot');
  assert.equal(entries.length, 1, 'the recovery change was recorded');
  assert.equal(entries[0].run.status, 'paused');
  assert.match(entries[0].run.reason, /서버 재시작/);
});

test('on the first upgrade a delivery that the restart recovery already recorded is not imported a second time', t => {
  const folder = folderFor(t), file = path.join(folder, 'roundtable.sqlite');
  const first = new Store(file), project = {id: id(), name: 'p', createdAt: 1}, runId = id();
  first.put('projects', project);
  first.put('runs', {
    id: runId, projectId: project.id, sessionId: id(), cwd: folder, goal: 'g', version: 1,
    status: 'paused', criteria: [], iteration: 1, limits: {iterations: 3}
  });
  first.put('deliveries', {id: 'running-one', runId, version: 1, status: 'running', kind: 'work', sessionId: id()});
  first.put('deliveries', {id: 'done-one', runId, version: 1, status: 'succeeded', kind: 'work', sessionId: id()});
  first.close();
  const store = openJournaledStore(file);
  t.after(() => store.close());
  return attachJournal(store).startup().then(() => {
    const entries = store.all('journal_history').filter(entry => entry.delivery);
    const count = deliveryId => entries.filter(entry => entry.delivery.id === deliveryId).length;
    assert.equal(count('running-one'), 1, 'recovered by the restart and recorded once, not imported again');
    assert.equal(count('done-one'), 1, 'an untouched delivery is imported once');
  });
});
