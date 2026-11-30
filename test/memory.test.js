import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { ProjectMemory } from '../src/memory/service.js';
import { MemoryConnections } from '../src/memory/connections.js';
import { buildMemoryContext } from '../src/memory/context.js';
import { canonical,digest } from '../src/memory/protocol.js';
import { LIMITS } from '../src/memory/protocol.js';
import { specDigest } from '../src/memory/projector.js';

const tick=()=>new Promise(r=>setImmediate(r));
async function world(t,{file=false,existing=false}={}) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-memory-')), filename=file?path.join(dir,'roundtable.sqlite'):':memory:';
  const store=new Store(filename), project={id:'project-a',name:'합성 프로젝트',createdAt:1000,intake:{spec:{outcome:'합성 목표',quality:0.5},sources:{},questions:[]}};
  if(existing) store.put('projects',project);
  const engine=new Engine(store,{now:()=>1800000000000});
  if(!existing) store.put('projects',project);
  await tick();
  t.after(async()=>{ await engine.shutdown();store.close(); await rm(dir,{recursive:true,force:true}); });
  return {dir,filename,store,engine,project,memory:engine.memory,connections:engine.memoryConnections};
}
const run=(extra={})=>({id:'run-a',projectId:'project-a',version:1,goal:'합성 목표',status:'blocked',reason:'합성 실패',iteration:1,createdAt:1000,
  criteria:[{id:'c1',label:'합성 검증',status:'failed',type:'command',evidence:[{id:1,version:1,at:1100,source:'command',passed:false,detail:'실패 관찰',deliveryId:'delivery-a'}]}],...extra});
const delivery=(extra={})=>({id:'delivery-a',runId:'run-a',projectId:'project-a',version:1,kind:'work',status:'succeeded',result:'검증은 별도',createdAt:1000,finishedAt:1200,evaluated:false,...extra});
function packet(w,extra={}) {
  const value={schemaVersion:1,id:'context-a',revision:1,projectId:w.project.id,createdAt:new Date(1799999990000).toISOString(),expiresAt:new Date(1800000010000).toISOString(),
    applicability:{scope:'project',runId:null,runVersion:null,specDigest:specDigest(w.project),purposes:['work'],conditions:['자연어 조건은 보고일 뿐'],exclusions:{runIds:[],purposes:[]}},
    items:[{id:'lesson-a',revision:1,text:'고정 근거를 다시 확인하세요.',epistemicStatus:'validated_scoped',sourceRefs:['s1'],limitations:['합성 검증만']}],
    sourceRefs:[{id:'s1',repo:'fixture/domain',commit:'abc123',path:'knowledge.md',sha256:'fixture'}],...extra};
  return {...value,contentHash:digest(value)};
}

test('canonical JSON matches independent Python for Korean, emoji, Unicode key order, integer boundaries and escapes',async()=> {
  const file=new URL('./fixtures/memory-canonical.json',import.meta.url), values=JSON.parse(await readFile(file,'utf8'));
  const python=spawnSync('python3',['-c',String.raw`
import json,sys,hashlib,math
def normalize(v):
 if isinstance(v,str):
  v.encode('utf-8','strict'); return v
 if v is None or isinstance(v,bool): return v
 if isinstance(v,(int,float)):
  assert math.isfinite(v) and v==int(v) and abs(v)<=9007199254740991
  return int(v)
 if isinstance(v,list): return [normalize(x) for x in v]
 return {normalize(k):normalize(x) for k,x in v.items()}
for row in json.load(open(sys.argv[1],encoding='utf-8')):
 text=json.dumps(normalize(row['value']),ensure_ascii=False,sort_keys=True,separators=(',',':'))
 assert text==row['canonical']
 print(hashlib.sha256(text.encode()).hexdigest())
`,file.pathname],{encoding:'utf8'});
  assert.equal(python.status,0,python.stderr);
  assert.deepEqual(values.map(v=>{assert.equal(canonical(v.value),v.canonical);return digest(v.value).slice(7);}),python.stdout.trim().split('\n'));
  for(const v of [0.5,NaN,Infinity,9007199254740992,'\ud800']) assert.throws(()=>canonical(v));
  assert.equal(createHash('sha256').update(values[0].canonical).digest('hex'),digest(values[0].value).slice(7));
});

test('new project builds automatically; existing project stays lazy; fractional source spec is valid',async t=> {
  const a=await world(t),b=await world(t,{existing:true});
  assert.equal(a.memory.status(a.project.id).status,'ready'); assert.equal(b.memory.status(b.project.id).status,'not_built');
  assert.equal(b.memory.export(b.project.id).items.length,1);
});

test('profile selection binds actual text, conservatively deduplicates verified source order, and preserves export',async t=> {
  const w=await world(t), current=run();
  current.criteria[0].evidence.push({...current.criteria[0].evidence[0],id:2,at:1100,deliveryId:'delivery-b'});
  w.store.put('runs',current);await tick();w.memory.ensure(w.project.id);
  const before=w.memory.export(w.project.id), args={projectId:w.project.id,runId:current.id,runVersion:1,purpose:'work'};
  const legacy=buildMemoryContext(w.memory,args), selected=buildMemoryContext(w.memory,{...args,profile:'work'});
  assert.equal(selected.manifest.duplicateEvidenceCount,1);assert.equal(selected.manifest.selectedCount+selected.manifest.omittedCount,selected.manifest.candidateCount);
  assert.equal(selected.manifest.bytes,Buffer.byteLength(selected.text,'utf8'));assert(Buffer.byteLength(selected.text)<Buffer.byteLength(legacy.text));
  t.diagnostic(`합성 동일 fixture 기억 블록: 기존 ${Buffer.byteLength(legacy.text)} bytes, work ${Buffer.byteLength(selected.text)} bytes`);
  const ids=new Set(selected.manifest.items.map(i=>i.id));assert(!ids.has(before.items.find(i=>i.sourceRefs[0]?.evidenceId===1)?.id));
  assert(ids.has(before.items.find(i=>i.sourceRefs[0]?.evidenceId===2)?.id));assert.deepEqual(w.memory.export(w.project.id),before);
  for(const purpose of ['intake','handoff','autopilot_next','unknown']) {
    const plain=buildMemoryContext(w.memory,{...args,purpose});assert.equal(plain.manifest.profile,null);assert.equal(plain.manifest.duplicateEvidenceCount,0);
  }
  assert.equal(buildMemoryContext(w.memory,{...args,runVersion:2,profile:'work'}).manifest.duplicateEvidenceCount,0);
});

test('finished and evaluated are separate; re-evaluation is idempotent; spec and later completion cannot relabel old failures',async t=> {
  const w=await world(t); w.store.put('runs',run());w.store.put('deliveries',delivery());await tick();
  let attempt=w.memory.export(w.project.id).items.find(i=>i.kind==='attempt');assert.equal(attempt.verification.state,'not_evaluated');
  w.store.put('deliveries',delivery({evaluated:true}));await tick();
  attempt=w.memory.export(w.project.id).items.find(i=>i.kind==='attempt');assert.equal(attempt.verification.state,'failed');
  const revision=attempt.revision,contract=attempt.applicability.specDigest,head=w.memory.repo.head(w.project.id);
  w.memory.ensure(w.project.id);assert.equal(w.memory.repo.head(w.project.id).seq,head.seq);
  w.store.put('projects',{...w.project,intake:{...w.project.intake,spec:{outcome:'전혀 다른 사양'}}});
  w.store.put('runs',run({status:'completed',reason:'후속 시도 완료'}));await tick();
  attempt=w.memory.export(w.project.id).items.find(i=>i.kind==='attempt');
  assert.equal(attempt.verification.outcome,'succeeded');assert.equal(attempt.applicability.specDigest,contract);assert.equal(attempt.revision,revision);
  assert(!buildMemoryContext(w.memory,{projectId:w.project.id,runId:'run-a',runVersion:1}).manifest.items.some(i=>i.id===attempt.id));
});

test('unchanged paged polling never scans source history or all change rows',async t=> {
  const w=await world(t), snapshot=w.memory.snapshot(w.project.id,'owner');
  const all=w.store.all.bind(w.store), repoAll=w.memory.repo.all.bind(w.memory.repo);
  w.store.all=table=>{ assert(!['runs','deliveries','journal_history'].includes(table));return all(table); };
  w.memory.repo.all=(table,...args)=>{assert.notEqual(table,'changes');return repoAll(table,...args);};
  for(let i=0;i<10;i++) { const page=w.memory.changes(w.project.id,'owner',{cursor:snapshot.cursor});assert.equal(page.changes.length,0);assert.equal(page.nextCursor,snapshot.cursor); }
  w.store.all=all;w.memory.repo.all=repoAll;
});

test('normal restart preserves identity and cursor; explicit restore separates lineage and retains history/completion snapshots',async t=> {
  const w=await world(t,{file:true});w.store.put('runs',run());w.store.put('deliveries',delivery({evaluated:true}));
  w.store.put('projects',{...w.project,completion:{status:'verified',ledgerDigest:'fixture'}});await tick();
  const snapshot=w.memory.snapshot(w.project.id,'owner'),meta=w.memory.repo.meta();
  w.memory.close();const restarted=new ProjectMemory({store:w.store,now:()=>1800000000000});t.after(()=>restarted.close());await tick();
  assert.deepEqual(restarted.repo.meta(),meta);assert.equal(restarted.changes(w.project.id,'owner',{cursor:snapshot.cursor}).changes.length,0);
  const history=restarted.repo.count('revisions',w.project.id),completed=restarted.repo.count('snapshots',w.project.id);
  const reset=restarted.repo.reset('restore',1800000000000);
  assert.notEqual(reset.sourceInstanceId,meta.sourceInstanceId);assert.notEqual(restarted.repo.meta().signingKey,meta.signingKey);
  assert.equal(restarted.repo.count('revisions',w.project.id),history);assert.equal(restarted.repo.count('snapshots',w.project.id),completed);
  assert.throws(()=>restarted.changes(w.project.id,'owner',{cursor:snapshot.cursor}));
  assert.equal(restarted.repo.meta().lineage.at(-1).sourceInstanceId,meta.sourceInstanceId);
});

test('context-only permission works without memory backfill, filters run/version/exclusions, and OFF/revoke removes supply',async t=> {
  const w=await world(t,{existing:true});w.memory.policy(w.project.id,{useExternalContext:true});
  const issued=w.connections.create(w.project.id,{name:'합성 참고',scopes:['context:write']}),c=w.connections.authenticate(issued.token,w.project.id);
  assert.throws(()=>w.connections.require(c,'project:read'),/scope_denied/);
  w.connections.context(c,packet(w));
  assert(buildMemoryContext(w.memory,{projectId:w.project.id,purpose:'work'}).manifest.items.some(i=>i.source==='external_advisory'));
  w.store.put('runs',run());await tick();
  const scoped=packet(w,{revision:2,applicability:{...packet(w).applicability,scope:'run',runId:'run-a',runVersion:1}});w.connections.context(c,scoped);
  assert.equal(buildMemoryContext(w.memory,{projectId:w.project.id,runId:'run-a',runVersion:2}).manifest.items.length,0);
  assert.equal(buildMemoryContext(w.memory,{projectId:w.project.id,runId:'run-a',runVersion:1}).manifest.items.length,1);
  w.memory.policy(w.project.id,{useExternalContext:false});assert.equal(buildMemoryContext(w.memory,{projectId:w.project.id}).manifest.items.length,0);
  w.memory.policy(w.project.id,{useExternalContext:true});assert.equal(w.memory.repo.count('contexts',w.project.id),0);
  w.connections.revoke(w.project.id,c.id);assert.throws(()=>w.connections.authenticate(issued.token,w.project.id),/invalid_connector/);
});

test('known secrets are rejected before context/receipt storage and receipt isolation does not grant project read',async t=> {
  const w=await world(t);w.memory.policy(w.project.id,{useExternalContext:true});
  const issue=()=>w.connections.create(w.project.id,{name:'합성',scopes:['context:write']});
  const first=issue(),second=issue(),c=w.connections.authenticate(first.token,w.project.id),other=w.connections.authenticate(second.token,w.project.id);
  const bad=packet(w,{items:[{...packet(w).items[0],text:'Authorization: Bearer secret-token-here'}]});
  assert.throws(()=>w.connections.context(c,bad),/known_secret/);assert.equal(w.memory.repo.count('contexts',w.project.id),0);
  const receipt={schemaVersion:1,id:'receipt-a',revision:1,projectId:w.project.id,status:'needs_review',memoryRefs:[],proposalRefs:[],targetRefs:[],at:'2026-10-28',limitations:[]};
  w.connections.receipt(c,receipt);assert.equal(w.connections.receipts(c).length,1);assert.equal(w.connections.receipts(other).length,0);
  assert.throws(()=>w.connections.authenticate(first.token,'project-b'),/invalid_connector/);
});

test('projection failure is visible and repairable; watched provisional project rollback remains safe',async t=> {
  const w=await world(t), original=w.memory.repo.upsert.bind(w.memory.repo);
  w.memory.repo.upsert=()=>{throw Error('fixture failure');};w.store.put('runs',run());await tick();
  assert.equal(w.store.get('runs','run-a').status,'blocked');assert.equal(w.memory.status(w.project.id).status,'error');
  w.memory.repo.upsert=original;w.memory.ensure(w.project.id);assert.equal(w.memory.status(w.project.id).status,'ready');
  assert.throws(()=>w.store.transaction(()=>{w.store.put('projects',{id:'failed-project',name:'실패'});throw Error('creation failed');}));
  assert.equal(w.store.get('projects','failed-project'),null);
  w.store.put('projects',{id:'provisional',name:'실패 뒤 정리'});w.store.remove('projects','provisional');await tick();assert.equal(w.store.get('projects','provisional'),null);
  assert.throws(()=>w.store.remove('projects',w.project.id));
});

test('optional agent hypotheses/change/next-action and journal notes stay unverified; malformed memory does not change criteria',async t=> {
  const w=await world(t);w.store.put('runs',run());
  const memory={observations:['첫 시도 실패'],hypotheses:['가설: 입력 조건 문제'],changedConditions:['입력 하나만 변경'],nextActions:['같은 기준으로 다음 결과 비교']};
  w.store.put('deliveries',delivery({result:JSON.stringify({criteria:[{id:'c1',passed:false,reason:'합성 실패'}],memory}),evaluated:true,memoryContractDigest:specDigest(w.project)}));await tick();
  const note=w.memory.export(w.project.id).items.find(i=>i.kind==='note');
  assert.equal(note.hypotheses[0].text,memory.hypotheses[0]);assert.equal(note.changedConditions[0].text,memory.changedConditions[0]);assert.equal(note.nextActions[0].text,memory.nextActions[0]);
  const md=w.memory.export(w.project.id,'markdown');assert(md.includes('당시 변경 조건(보고): '+memory.changedConditions[0]));assert(md.includes('당시 다음 행동 제안(현재 실행 허가 아님): '+memory.nextActions[0]));
  assert.equal(note.sourceRefs[0].sourceType,'agent_report');assert.equal(note.verification.state,'not_evaluated');assert.equal(note.epistemicStatus,'hypothesis');
  w.store.put('deliveries',delivery({result:JSON.stringify({criteria:[{id:'c1',passed:false}],memory:{hypotheses:'invalid'}}),evaluated:true}));await tick();
  assert.equal(w.store.get('runs','run-a').criteria[0].status,'failed');assert(w.memory.status(w.project.id).warnings.some(v=>v.code==='invalid_agent_memory_notes'));
  assert(w.memory.export(w.project.id).items.find(i=>i.id===note.id).withdrawn);assert(!buildMemoryContext(w.memory,{projectId:w.project.id}).manifest.items.some(i=>i.id===note.id));
  w.store.put('journal',{id:'project:project-a',projectId:'project-a',revision:1,createdAt:1000,notes:'저널 참고 관찰. 새 실행 허가가 아닙니다.'});await tick();
  assert(w.memory.export(w.project.id).items.some(i=>i.kind==='note'&&i.sourceRefs[0]?.sourceType==='user_note'));
  const journalNote=w.memory.export(w.project.id).items.find(i=>i.sourceRefs[0]?.sourceType==='user_note');
  const changed={...w.project,intake:{...w.project.intake,spec:{outcome:'새로운 계약'}}};w.store.put('projects',changed);
  w.store.put('journal',{id:'project:project-a',projectId:'project-a',revision:2,createdAt:1000,notes:'새로운 계약에서 수정한 참고'});await tick();
  const edited=w.memory.export(w.project.id).items.find(i=>i.id===journalNote.id);assert.equal(edited.applicability.specDigest,specDigest(changed));
  assert.equal(edited.sourceRefs[0].entryRevision,2);assert.notEqual(edited.applicability.specDigest,journalNote.applicability.specDigest);
  w.store.put('journal',{id:'project:project-a',projectId:'project-a',revision:3,createdAt:1000,notes:''});await tick();
  assert(w.memory.export(w.project.id).items.find(i=>i.id===journalNote.id).withdrawn);
});

test('snapshot, changes and archive token kinds cannot be mixed; snapshot mutation and byte boundaries are explicit',async t=> {
  const w=await world(t),base=w.memory.export(w.project.id).items[0];
  w.memory.repo.transaction(()=>{for(let i=0;i<12;i++)w.memory.repo.upsert(w.project.id,{...base,id:`large-${i}`,lifetime:'history',kind:'note',facts:[{text:'가'.repeat(10000),sourceRefs:[]}]},base.updatedAt);});
  const page=w.memory.snapshot(w.project.id,'owner',{limit:100});assert(page.hasMore);assert(Buffer.byteLength(JSON.stringify(page))<=LIMITS.response);
  assert.throws(()=>w.memory.changes(w.project.id,'owner',{cursor:page.nextPageToken}),e=>e.status===400);
  let current=page,total=page.items.length;
  while(current.hasMore) {current=w.memory.snapshot(w.project.id,'owner',{pageToken:current.nextPageToken});assert(Buffer.byteLength(JSON.stringify(current))<=LIMITS.response);total+=current.items.length;}
  assert.equal(total,13);assert.throws(()=>w.memory.snapshot(w.project.id,'owner',{pageToken:current.cursor}),e=>e.status===400);
  const before=w.memory.snapshot(w.project.id,'owner',{limit:1});
  w.memory.repo.transaction(()=>w.memory.repo.upsert(w.project.id,{...base,id:'mutation',facts:[{text:'새 기억',sourceRefs:[]}]},base.updatedAt));
  assert.throws(()=>w.memory.snapshot(w.project.id,'owner',{pageToken:before.nextPageToken}),e=>e.status===409&&e.data.code==='snapshot_changed');
  assert.throws(()=>w.memory.archive(w.project.id,{pageToken:before.nextPageToken}),e=>e.status===400);
});
