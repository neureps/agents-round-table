import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,stat,symlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../src/core/store.js';
import {Engine} from '../src/engine.js';
import {execFileSync} from 'node:child_process';
import {hash} from '../src/core/util.js';

async function fixture(t){
 const dir=await mkdtemp(path.join(os.tmpdir(),'rt-decisions-')),store=new Store(),engine=new Engine(store,{now:()=>1792551600000});engine.dataDir=dir;
 t.after(async()=>{await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});});
 const project=engine.createProject({name:'fixture'});return {dir,store,engine,project,path:path.join(dir,'projects',project.id)};
}
async function flush(f){clearImmediate(f.engine.decisionTimer);f.engine.decisionTimer=null;await f.engine.drainDecisionExports();await Promise.all([...(f.engine.decisionChains?.values() || [])]);}
test('commit-bound records roll back, deduplicate and restore both files without exposing sensitive text',async t=>{
 const f=await fixture(t),p=f.store.get('projects',f.project.id),d='a'.repeat(64);
 assert.throws(()=>f.store.transaction(()=>{p.intake={status:'confirmed',revision:1};f.store.put('projects',p);throw Error('rollback');}),/rollback/);
 assert.equal(f.store.all('meta').filter(x=>x.kind==='decision-record').length,0);
 const fresh=f.store.get('projects',p.id);fresh.intake={status:'confirmed',revision:1,confirmedAt:1,planApproval:{approvalDigest:d,approvedAt:2,by:'local',delegateDecisions:true,candidates:[{id:'candidate-1',digest:'b'.repeat(64),approvalId:'approval-1',delegateDecisions:false}]}};
 fresh.continuation={items:[{id:'entry',status:'excluded',exclusion:{at:4,by:'local',contentDigest:d,contractDigest:d}}]};
 await mkdir(f.path,{recursive:true,mode:0o700});await writeFile(path.join(f.path,'decisions.md'),'# 기존 이력\n직접 작성\n',{mode:0o600});      // 내보내기가 예약되기 전에 기존 파일을 둔다(경쟁 방지)
 f.store.put('projects',fresh);
 await flush(f);let current=JSON.parse(await readFile(path.join(f.path,'decisions.current.json'),'utf8')),md=await readFile(path.join(f.path,'decisions.md'),'utf8');
 assert.match(md,/# 기존 이력\n직접 작성/);assert.equal(md.includes('/secret/path'),false);assert.equal(md.includes('private-host'),false);assert.equal(current.current.workOrder,undefined,'the work-order block is gone (v2)');
 assert.ok(current.decisions.some(x=>x.decisionKind==='scope_exclusion'));assert.match(md,new RegExp(current.generation));
 assert.equal(current.decisions.find(x=>x.decisionKind==='plan').details.candidates[0].delegateDecisions,false);
 const count=current.decisions.length;f.store.put('projects',fresh);await flush(f);current=JSON.parse(await readFile(path.join(f.path,'decisions.current.json'),'utf8'));assert.equal(current.decisions.length,count);
 await rm(path.join(f.path,'decisions.current.json'));f.engine.scheduleDecisionExport(f.project.id);await flush(f);assert.equal(JSON.parse(await readFile(path.join(f.path,'decisions.current.json'),'utf8')).generation,current.generation);
 assert.equal((await stat(path.join(f.path,'decisions.current.json'))).mode & 0o777,0o600);
});
test('manual and delegated evidence are captured without request bodies or inferred channels',async t=>{
 const f=await fixture(t),run={id:'run-1',projectId:f.project.id,version:1,status:'awaiting_user',criteria:[],delegateDecisions:false};f.store.put('runs',run);
 run.criteria=[{id:'confirm',type:'manual',evidence:[{id:1,version:1,source:'manual',passed:true,at:9,detail:'secret /private/path',deliveryId:'work-1'}]}];f.store.put('runs',run);
 run.criteria[0].evidence.push({id:2,version:1,source:'coordinator',delegated:true,passed:false,at:10,detail:'do not export',deliveryId:'decision-1'});f.store.put('runs',run);await flush(f);
 const output=await readFile(path.join(f.path,'decisions.current.json'),'utf8'),current=JSON.parse(output);
 assert.equal(output.includes('/private/path'),false);assert.equal(output.includes('do not export'),false);
 assert.ok(current.decisions.some(x=>x.decisionKind==='manual_result' && x.action==='approved' && x.actor.channel==='unknown'));
 assert.ok(current.decisions.some(x=>x.decisionKind==='delegated_result' && x.action==='rejected' && x.actor.role==='coordinator'));
});
test('repeated delegation changes have separate durable IDs even with unchanged evidence',async t=>{
 const f=await fixture(t),r={id:'run-toggle',projectId:f.project.id,version:1,status:'paused',criteria:[],evidenceSeq:0,delegateDecisions:false};f.store.put('runs',r);
 for(const enabled of [true,false,true]){r.delegateDecisions=enabled;f.store.put('runs',r);}
 const records=f.store.where('meta','projectId',f.project.id).filter(x=>x.kind==='decision-record' && x.decisionKind==='delegation');
 assert.equal(records.length,3);assert.equal(new Set(records.map(x=>x.id)).size,3);
});
test('grant files remain authoritative and projection contains only redacted references',async t=>{
 const f=await fixture(t);await f.engine.writeAccessGrants(f.project.id,{version:1,grants:[{id:'grant-1',kind:'ssh',value:'private-host',status:'granted',source:'manual',proposedAt:1,decidedAt:2,decidedBy:'local',revokedAt:null}]});
 await flush(f);let current=JSON.parse(await readFile(path.join(f.path,'decisions.current.json'),'utf8'));
 assert.equal(current.current.access[0].status,'granted');assert.ok(current.decisions.some(x=>x.decisionKind==='access' && x.action==='granted'));
 assert.equal(JSON.stringify(current).includes('private-host'),false);assert.equal((await f.engine.readAccessGrants(f.project.id)).grants[0].value,'private-host');
 await rm(path.join(f.path,'decisions.current.json'));f.engine.startDecisionRecords();await flush(f);
 current=JSON.parse(await readFile(path.join(f.path,'decisions.current.json'),'utf8'));assert.equal(current.current.access[0].status,'granted');
 const grants=await f.engine.readAccessGrants(f.project.id);Object.assign(grants.grants[0],{status:'revoked',revokedAt:4,revokedBy:'public'});await f.engine.writeAccessGrants(f.project.id,grants);await flush(f);
 current=JSON.parse(await readFile(path.join(f.path,'decisions.current.json'),'utf8'));
 assert.equal(current.current.access[0].approvedBy,'local');assert.equal(current.current.access[0].revokedBy,'public');
 assert.ok(current.decisions.some(x=>x.decisionKind==='access' && x.action==='revoked' && x.actor.channel==='public'));
});
test('unchanged projection does not consume size budget repeatedly',async t=>{
 const f=await fixture(t);f.engine.scheduleDecisionExport(f.project.id);await flush(f);
 const before=await f.engine.recordBytes(f.project.id,{fresh:true});
 for(let n=0;n<5;n++){f.engine.scheduleDecisionExport(f.project.id);await flush(f);}
 assert.equal(await f.engine.recordBytes(f.project.id,{fresh:true}),before);assert.equal(f.engine.recordErrors.has(f.project.id),false);
});
test('project deletion drains pending exports and prevents later regeneration',async t=>{
 const f=await fixture(t),project=f.store.get('projects',f.project.id);project.intake={status:'confirmed',revision:1};f.store.put('projects',project);
 f.engine.scheduleDecisionExport(project.id);await f.engine.deleteProject(project.id);await flush(f);
 f.engine.scheduleDecisionExport(project.id);await flush(f);
 await assert.rejects(stat(f.path),e=>e.code==='ENOENT');assert.equal(f.store.get('projects',project.id),null);
 assert.equal(f.store.all('meta').some(x=>x.projectId===project.id && ['decision-record','decision-access'].includes(x.kind)),false);
});
test('a persistent deletion tombstone cleans up a previously unremovable project folder',async t=>{
 const f=await fixture(t),id=f.project.id;await f.engine.deleteProject(id);
 await mkdir(f.path,{recursive:true});await writeFile(path.join(f.path,'old.txt'),'old');
 f.store.put('meta',{id:`decision-delete:${id}`,kind:'decision-tombstone',projectId:id,at:1});
 await f.engine.cleanupDecisionTombstones();await assert.rejects(stat(f.path),e=>e.code==='ENOENT');
 assert.equal(f.store.get('meta',`decision-delete:${id}`),null);
});
test('a failed second file is retried and both files converge on the same generation',async t=>{
 const f=await fixture(t);f.engine.scheduleDecisionExport(f.project.id);await flush(f);
 const current=path.join(f.path,'decisions.current.json'),outside=path.join(f.dir,'outside');await writeFile(outside,'unchanged',{mode:0o600});
 await rm(current);await symlink(outside,current);
 const p=f.store.get('projects',f.project.id);p.intake={status:'confirmed',revision:1};f.store.put('projects',p);await flush(f);
 assert.equal(await readFile(outside,'utf8'),'unchanged');assert.equal(f.engine.recordErrors.get(p.id)?.what,'decision_snapshot');
 await rm(current);f.engine.scheduleDecisionExport(p.id);await flush(f);
 const data=JSON.parse(await readFile(current,'utf8')),md=await readFile(path.join(f.path,'decisions.md'),'utf8');assert.match(md,new RegExp(data.generation));
});
test('FIFO decision files are rejected without blocking decisions',async t=>{
 const f=await fixture(t);await mkdir(f.path,{recursive:true,mode:0o700});execFileSync('mkfifo',[path.join(f.path,'decisions.md')]);
 f.engine.scheduleDecisionExport(f.project.id);await flush(f);assert.equal(f.engine.recordErrors.get(f.project.id)?.what,'decision_snapshot');
});
test('a stalled project export does not hold another project',async t=>{
 const f=await fixture(t),other=f.engine.createProject({name:'other'});let release,entered;
 const enteredPromise=new Promise(resolve=>{entered=resolve;}),hold=new Promise(resolve=>{release=resolve;});
 const original=f.engine.exportDecisionSnapshot.bind(f.engine);f.engine.exportDecisionSnapshot=async id=>{if(id===f.project.id){entered();await hold;}return original(id);};
 f.engine.scheduleDecisionExport(f.project.id);const blocked=f.engine.drainDecisionExports();await enteredPromise;
 f.engine.scheduleDecisionExport(other.id);await f.engine.drainDecisionExports();
 assert.ok(await stat(path.join(f.dir,'projects',other.id,'decisions.current.json')));release();await blocked;
});
test('restart rebuilds deleted exports from the same database decisions without duplicates',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'rt-decisions-restart-')),db=path.join(dir,'state.sqlite'),data=path.join(dir,'data');await mkdir(data);
 let store=new Store(db),engine=new Engine(store,{now:()=>12345});engine.dataDir=data;
 const p=engine.createProject({name:'fixture'});p.intake={status:'confirmed',revision:1,confirmedAt:12000};store.put('projects',p);engine.startDecisionRecords();await engine.recordsFlush();
 const root=path.join(data,'projects',p.id),before=JSON.parse(await readFile(path.join(root,'decisions.current.json'),'utf8'));
 await engine.shutdown();store.close();await rm(path.join(root,'decisions.md'));await rm(path.join(root,'decisions.current.json'));
 store=new Store(db);engine=new Engine(store,{now:()=>99999});engine.dataDir=data;engine.startDecisionRecords();await engine.recordsFlush();
 const after=JSON.parse(await readFile(path.join(root,'decisions.current.json'),'utf8'));assert.deepEqual(after.decisions,before.decisions);
 assert.match(await readFile(path.join(root,'decisions.md'),'utf8'),new RegExp(after.generation));
 await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});
});

test('the structured list in decisions.md prints times in KST like the text records below it (the json keeps epoch ms)',async t=>{
 const f=await fixture(t),p=f.store.get('projects',f.project.id),d='a'.repeat(64),at=Date.UTC(2026,10,22,1,17,55);      // 01:17:55 UTC = 10:17:55 KST
 const fresh=f.store.get('projects',p.id);fresh.intake={status:'confirmed',revision:1,confirmedAt:at,planApproval:{approvalDigest:d,approvedAt:at,by:'local',delegateDecisions:false,candidates:[]}};
 await mkdir(f.path,{recursive:true,mode:0o700});f.store.put('projects',fresh);
 await flush(f);
 const md=await readFile(path.join(f.path,'decisions.md'),'utf8'),current=JSON.parse(await readFile(path.join(f.path,'decisions.current.json'),'utf8'));
 assert.match(md,/\* 2026-11-22 10:17:55 KST · /);
 assert.doesNotMatch(md,/\* \d{4}-\d\d-\d\dT[\d:.]+Z · /,'no UTC timestamps in the readable list');
 assert.equal(current.decisions.find(x=>x.decisionKind==='plan').at,at,'the json still carries epoch ms');
});
