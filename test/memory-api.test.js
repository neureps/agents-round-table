import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {backup,DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../src/core/store.js';
import {Engine} from '../src/engine.js';
import {startServer} from '../src/web/server.js';
import {digest} from '../src/memory/protocol.js';
import {prepareMemoryDelivery} from '../src/memory/context.js';
import {ExternalAccess,setUser} from '../src/web/external-access.js';
import http from 'node:http';
import {CliAdapters} from '../src/agents/adapters.js';
import {id} from '../src/core/util.js';

const tick=()=>new Promise(r=>setImmediate(r));
async function world(t) {
  const store=new Store(),engine=new Engine(store),web=await startServer({store,engine,port:0});
  t.after(async()=>{await web.close();await engine.shutdown();store.close();});
  store.put('projects',{id:'project-a',name:'합성 API 프로젝트',intake:{spec:{outcome:'합성 목표'},questions:[]}});await tick();
  const call=async(endpoint,{token=web.adminToken,method='GET',body,headers={}}={})=> {
    const r=await fetch(web.origin+endpoint,{method,headers:{...(token?{Authorization:`Bearer ${token}`} : {}),...(body?{'Content-Type':'application/json'}:{}),...headers},body:body?JSON.stringify(body):undefined});
    return {status:r.status,body:await r.json(),headers:r.headers};
  };
  return {store,engine,web,call};
}

test('scoped HTTP matrix: independent permissions, private scope metadata, cursor isolation, revocation/deletion and no overview body leak',async t=> {
  const w=await world(t),owner='/api/projects/project-a/memory',base='/api/memory/v1/projects/project-a';
  assert.equal((await w.call(owner+'/connections',{method:'POST',body:{name:'기본 꺼짐',scopes:['project:read']}})).status,403);
  await w.call(owner+'/policy',{method:'PATCH',body:{useExternalContext:true}});
  const issue=(await w.call(owner+'/connections',{method:'POST',body:{name:'참고만',scopes:['context:write']}})).body,token=issue.token;
  const scope=await w.call(base+'/context',{token});assert.equal(scope.status,200);assert(scope.body.specDigest);assert(!JSON.stringify(scope.body).includes('합성 목표'));
  assert.equal((await w.call(base+'/snapshot',{token})).status,403);
  assert.equal((await w.call('/api/state/summary',{token})).status,401);
  assert.equal((await w.call(base+'/context',{token,headers:{Origin:'https://evil.invalid'}})).status,403);
  assert.equal((await w.call(base+'/context',{token,headers:{Cookie:'roundtable=fixture'}})).status,403);
  assert.equal((await w.call(base+'/context',{token:w.web.adminToken})).status,401);
  const raw={schemaVersion:1,id:'packet-a',revision:1,projectId:'project-a',createdAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
    applicability:{scope:'project',runId:null,runVersion:null,specDigest:scope.body.specDigest,purposes:['work'],conditions:[],exclusions:{runIds:[],purposes:[]}},
    items:[{id:'advice-a',revision:1,text:'ADVISORY_BODY_CANARY',epistemicStatus:'hypothesis',sourceRefs:['s1'],limitations:[]}],sourceRefs:[{id:'s1',repo:'fixture/domain'}]};
  const packet={...raw,contentHash:digest(raw)};
  assert.equal((await w.call(base+'/context',{token,method:'PUT',body:packet})).status,200);
  const d={id:'delivery-a',projectId:'project-a',runId:null,version:0,kind:'work',body:'합성 요청',status:'not_sent',attempts:[]};
  const first=prepareMemoryDelivery(w.engine.memory,d,{projectId:'project-a'});w.store.put('deliveries',d);
  assert(first.body.includes('ADVISORY_BODY_CANARY'));assert(first.memoryContext.items.some(i=>i.id==='advice-a'));
  for(const endpoint of ['/api/state','/api/state/summary']) {
    const view=await w.call(endpoint);assert.equal(JSON.stringify(view.body).includes('ADVISORY_BODY_CANARY'),false);
    assert.equal(JSON.stringify(view.body).includes(token),false);assert.equal(JSON.stringify(view.body).includes(w.engine.memory.repo.meta().signingKey),false);
  }
  await w.call(owner+`/connections/${issue.id}/revoke`,{method:'POST',body:{}});
  const retry=prepareMemoryDelivery(w.engine.memory,d,{projectId:'project-a'});
  assert(!retry.body.includes('ADVISORY_BODY_CANARY'));assert(!retry.memoryContext.items.some(i=>i.id==='advice-a'));
  assert.equal((await w.call(base+'/context',{token})).status,401);
  await w.call(owner+'/policy',{method:'PATCH',body:{shareProjectMemory:true}});
  const read1=(await w.call(owner+'/connections',{method:'POST',body:{name:'조회',scopes:['project:read']}})).body;
  const read2=(await w.call(owner+'/connections',{method:'POST',body:{name:'다른 조회',scopes:['project:read']}})).body;
  const page=(await w.call(base+'/snapshot?limit=1',{token:read1.token})).body;
  const snapshot=page.hasMore?(await w.call(base+'/snapshot?pageToken='+encodeURIComponent(page.nextPageToken),{token:read1.token})).body:page;
  assert(snapshot.cursor);
  assert.equal((await w.call(base+'/changes?cursor='+encodeURIComponent(snapshot.cursor),{token:read1.token})).body.changes.length,0);
  assert.equal((await w.call(base+'/changes?cursor='+encodeURIComponent(snapshot.cursor),{token:read2.token})).status,400);
  assert.equal((await w.call(base+'/changes?cursor=bad',{token:read1.token})).status,400);
  assert.equal((await w.call('/api/memory/v1/projects/project-b/context',{token:read1.token})).status,401);
  w.engine.memory.policy('project-a',{shareProjectMemory:false});
  assert.equal((await w.call(base+'/snapshot',{token:read1.token})).status,403);
  w.engine.memory.policy('project-a',{shareProjectMemory:true});
  await w.engine.deleteProject('project-a');await tick();
  assert.equal((await w.call(base+'/snapshot',{token})).status,401,'previously revoked credential stays invalid after deletion');
  assert.equal((await w.call(base+'/snapshot',{token:read1.token})).status,410);
  assert.equal(w.engine.memory.repo.count('items','project-a'),0);assert.equal(w.engine.memory.repo.count('contexts','project-a'),0);
});

test('browser settings retain CSRF and local owner gates',async t=> {
  const w=await world(t),loginToken=new URL(w.web.makeLink()).hash.slice('#bootstrap='.length);
  const login=await w.call('/api/bootstrap',{token:null,method:'POST',headers:{Origin:w.web.origin},body:{token:loginToken}});
  const cookie=login.headers.get('set-cookie').split(';')[0],endpoint='/api/projects/project-a/memory/policy';
  assert.equal((await w.call(endpoint,{token:null,method:'PATCH',body:{shareProjectMemory:true},headers:{Origin:w.web.origin,Cookie:cookie}})).status,403);
  assert.equal((await w.call(endpoint,{token:null,method:'PATCH',body:{shareProjectMemory:true},headers:{Origin:w.web.origin,Cookie:cookie,'X-CSRF-Token':login.body.csrf}})).status,200);
});

test('file close/reopen and actual SQLite backup/restore preserve long history but explicit restore rotates all external identity',async t=> {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-memory-backup-')),file=path.join(dir,'roundtable.sqlite'),copy=path.join(dir,'backup.sqlite');
  let store=new Store(file),engine=new Engine(store),sends=0;engine.adapters.deliver=async()=>{sends++;throw Error('must not send');};
  t.after(async()=>{await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});});
  store.put('projects',{id:'project-a',name:'합성 복원',intake:{spec:{outcome:'합성'},questions:[]},completion:{status:'verified',ledgerDigest:'fixture'}});await tick();
  engine.memory.policy('project-a',{shareProjectMemory:true});const credential=engine.memoryConnections.create('project-a',{name:'조회',scopes:['project:read']});
  const snapshot=engine.memory.snapshot('project-a','owner'),old=engine.memory.repo.meta(),revisions=engine.memory.repo.count('revisions','project-a'),completed=engine.memory.repo.count('snapshots','project-a');
  await engine.shutdown();store.close();
  store=new Store(file);engine=new Engine(store);engine.adapters.deliver=async()=>{sends++;throw Error('must not send');};await tick();
  assert.deepEqual(engine.memory.repo.meta(),old);assert.equal(engine.memory.changes('project-a','owner',{cursor:snapshot.cursor}).changes.length,0);
  assert(engine.memoryConnections.authenticate(credential.token,'project-a'));
  await backup(store.db,copy);
  store.put('projects',{...store.get('projects','project-a'),name:'백업 이후 분기'});await tick();
  await engine.shutdown();store.close();
  const restored=new DatabaseSync(copy);assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');restored.close();
  store=new Store(copy);engine=new Engine(store);engine.adapters.deliver=async()=>{sends++;throw Error('must not send');};
  engine.memory.repo.reset('restore',Date.now());
  assert.equal(engine.memory.repo.count('revisions','project-a'),revisions);assert.equal(engine.memory.repo.count('snapshots','project-a'),completed);
  assert.notEqual(engine.memory.repo.meta().sourceInstanceId,old.sourceInstanceId);assert.notEqual(engine.memory.repo.meta().feedEpoch,old.feedEpoch);
  assert.throws(()=>engine.memoryConnections.authenticate(credential.token,'project-a'));
  assert.throws(()=>engine.memory.changes('project-a','owner',{cursor:snapshot.cursor}),e=>e.status===409);await tick();assert.equal(sends,0);
  let pageToken=null;const sections=new Map();
  do {
    const page=engine.memory.archive('project-a',{pageToken,limit:1});sections.set(page.section,[...(sections.get(page.section)||[]),...page.items]);pageToken=page.nextPageToken;
  } while(pageToken);
  assert(sections.get('revisions').some(i=>i.sourceInstanceId===old.sourceInstanceId));assert(sections.get('snapshots').length>=completed);
});

test('startup repairs a lost first-projection notification without backfilling the legacy baseline',async t=> {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-memory-first-crash-')),file=path.join(dir,'fixture.sqlite');
  let store=new Store(file);store.put('projects',{id:'legacy',name:'이전 프로젝트'});
  let engine=new Engine(store);await engine.shutdown();
  store.put('projects',{id:'new-before-crash',name:'첫 projection 전 중단'});store.close();
  store=new Store(file);engine=new Engine(store);await tick();
  t.after(async()=>{await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});});
  assert.equal(engine.memory.status('legacy').status,'not_built');assert.equal(engine.memory.status('new-before-crash').status,'ready');
});

test('public machine connector never bypasses closed/broken or Access-required public authentication',async t=> {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-memory-public-'));await mkdir(path.join(dir,'auth'),{mode:0o700});
  await writeFile(path.join(dir,'auth','public.json'),JSON.stringify({publicOrigin:'https://memory.example.test'}),{mode:0o600});
  await setUser(dir,'fixture-user','fixture-memory-password');
  const store=new Store(),engine=new Engine(store),external=await new ExternalAccess({store,dataDir:dir}).init();
  const web=await startServer({store,engine,external,port:0,onDiagnostic(){}});
  t.after(async()=>{await web.close();external.close();await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});});
  store.put('projects',{id:'project-a',name:'합성 공개 연결',intake:{spec:{outcome:'합성'},questions:[]}});await tick();
  engine.memory.policy('project-a',{useExternalContext:true});const issued=engine.memoryConnections.create('project-a',{name:'합성 참고',scopes:['context:write']});
  const call=()=>new Promise((resolve,reject)=>{
    const request=http.get(web.origin+'/api/memory/v1/projects/project-a/context',{headers:{Host:'memory.example.test',Origin:'https://memory.example.test',Authorization:`Bearer ${issued.token}`}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});request.on('error',reject);
  });
  assert.equal(await call(),200);
  const file=path.join(dir,'auth','access.json');
  await writeFile(file,'{broken',{mode:0o600});assert.equal(await call(),403);
  await writeFile(file,JSON.stringify({version:1,enabled:true,teamDomain:'fixture.cloudflareaccess.com',aud:'c'.repeat(64),emails:['owner@example.test']}));assert.equal(await call(),403);
  await rm(file);await writeFile(path.join(dir,'auth','login.json'),'{broken');assert.equal(await call(),403);
});

test('actual dispatch binds sent body and manifest; explicit retry after not_sent and revoke never repeats external context',async t=> {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-memory-dispatch-')),store=new Store(),adapters=new CliAdapters(),calls=[];
  let goal;
  adapters.deliver=async(session,delivery)=>{
    calls.push(structuredClone(delivery));
    return calls.length===1?{status:'not_sent',reason:'fixture before send'}:{status:'succeeded',nativeId:session.nativeId||id(),
      result:JSON.stringify({criteria:goal.criteria.map(c=>({id:c.id,passed:true,reason:'합성 확인'}))})};
  };
  const engine=new Engine(store,{adapters});t.after(async()=>{await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});});
  const project=engine.createProject({name:'합성 재시도'}),session=await engine.createSession({provider:'codex',cwd:dir,mode:'workspace-write'});
  goal=await engine.createRun({projectId:project.id,sessionId:session.id,decisionFlow:false,goal:'합성 요청',criteria:[{label:'합성 확인',type:'actor'}]});await tick();
  engine.memory.policy(project.id,{useExternalContext:true});const issued=engine.memoryConnections.create(project.id,{name:'참고',scopes:['context:write']}),connection=engine.memoryConnections.authenticate(issued.token,project.id);
  const scope=engine.memoryConnections.contextScope(connection),raw={schemaVersion:1,id:'packet',revision:1,projectId:project.id,createdAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
    applicability:{scope:'run',runId:goal.id,runVersion:goal.version,specDigest:scope.specDigest,purposes:['work'],conditions:[],exclusions:{runIds:[],purposes:[]}},
    items:[{id:'advice',revision:1,text:'REVOKED_ADVISORY_CANARY',epistemicStatus:'hypothesis',sourceRefs:['s'],limitations:[]}],sourceRefs:[{id:'s',repo:'fixture/domain'}]};
  engine.memoryConnections.context(connection,{...raw,contentHash:digest(raw)});
  const cycle=async()=>{await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise));};
  engine.change(goal.id,'resume');await cycle();
  assert.equal(calls.length,1);assert(calls[0].body.includes('REVOKED_ADVISORY_CANARY'));assert(calls[0].memoryContext.items.some(i=>i.id==='advice'));
  const saved=store.get('deliveries',calls[0].id);assert.equal(saved.sentBody,calls[0].body);assert.deepEqual(saved.memoryContext,calls[0].memoryContext);
  engine.memoryConnections.revoke(project.id,issued.id);engine.change(goal.id,'resume');await cycle();
  assert.equal(calls.length,2);assert(!calls[1].body.includes('REVOKED_ADVISORY_CANARY'));assert(!calls[1].memoryContext.items.some(i=>i.id==='advice'));
  assert.equal(engine.run(goal.id).status,'completed');
});

test('server dispatch chooses profiles for work, nudge, review and decision without changing the base body',async t=> {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-memory-profiles-')),store=new Store(),adapters=new CliAdapters(),calls=[];
  adapters.deliver=async(session,delivery)=>{calls.push(structuredClone(delivery));return {status:'not_sent',reason:'synthetic'};};
  const engine=new Engine(store,{adapters});t.after(async()=>{await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});});
  for(const kind of ['work','nudge','review','decision']) {
    const project=engine.createProject({name:'합성'}),session=await engine.createSession({provider:'codex',cwd:dir,mode:'workspace-write'});
    const run=await engine.createRun({projectId:project.id,sessionId:session.id,decisionFlow:false,goal:'합성',criteria:[{label:'합성',type:'actor'}]});
    run.status='ready';run.startedAt=Date.now();store.put('runs',run);await tick();
    const body='필수 본문 🧪',delivery=engine.enqueue(run,session.id,kind,id(),body);
    await engine.dispatch(delivery.id,new AbortController().signal);
    const sent=calls.at(-1),saved=store.get('deliveries',delivery.id);
    assert.equal(sent.kind,kind);assert.equal(sent.memoryContext.profile,kind==='nudge'?'work':kind);
    assert(sent.body.startsWith(body));assert.equal(saved.memoryBaseBody,body);assert.equal(saved.sentBody,sent.body);
    const marker=sent.body.indexOf('\n[프로젝트 기억 참고 시작 ');
    assert.equal(sent.memoryContext.bytes,marker<0?0:Buffer.byteLength(sent.body.slice(marker),'utf8'));
  }
});

test('one-time setup includes scope identity and recent processing summary stays limited and explicitly unverified',async t=> {
  const w=await world(t),owner='/api/projects/project-a/memory',base='/api/memory/v1/projects/project-a';
  await w.call(owner+'/policy',{method:'PATCH',body:{shareProjectMemory:true,useExternalContext:true}});
  const issue=(await w.call(owner+'/connections',{method:'POST',body:{name:'합성 전파',scopes:['project:read','context:write']}})).body;
  assert.equal(issue.setup.projectId,'project-a');assert.equal(issue.setup.endpointPath,base);assert.equal(issue.setup.sourceInstanceId,w.engine.memory.repo.meta().sourceInstanceId);
  const before=(await w.call(base+'/context',{token:issue.token})).body;
  await w.call(owner+'/policy',{method:'PATCH',body:{useExternalContext:false}});await w.call(owner+'/policy',{method:'PATCH',body:{useExternalContext:true}});
  assert.notEqual((await w.call(base+'/context',{token:issue.token})).body.referenceEpoch,before.referenceEpoch);
  for(let i=0;i<7;i++) {
    const report={schemaVersion:1,id:`fixture-receipt-${i}`,revision:1,projectId:'project-a',status:'accepted',memoryRefs:[],proposalRefs:[{id:'PRIVATE_PROPOSAL_CANARY',revision:1}],targetRefs:[],at:new Date().toISOString(),limitations:['PRIVATE_REPORT_BODY_CANARY']};
    assert.equal((await w.call(base+'/receipts',{token:issue.token,method:'POST',body:report})).status,200);
  }
  const status=(await w.call(owner)).body;
  assert.equal(status.externalProcessing.independentlyVerified,false);assert.equal(status.externalProcessing.reports.length,5);
  assert.equal(status.externalProcessing.reports[0].status,'accepted');assert.equal(status.externalProcessing.reports[0].proposalCount,1);
  for(const endpoint of [owner,'/api/state/summary','/api/state']) {
    const response=JSON.stringify((await w.call(endpoint)).body);
    assert(!response.includes(issue.token));assert(!response.includes('PRIVATE_REPORT_BODY_CANARY'));assert(!response.includes('PRIVATE_PROPOSAL_CANARY'));
  }
});

test('authenticated public project view sees a limited external report summary with owner mutations closed',async t=> {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-memory-report-mobile-'));await mkdir(path.join(dir,'auth'),{mode:0o700});
  await writeFile(path.join(dir,'auth','public.json'),JSON.stringify({publicOrigin:'https://memory.example.test'}),{mode:0o600});
  await setUser(dir,'fixture-user','fixture-memory-password');
  const store=new Store(),engine=new Engine(store),external=await new ExternalAccess({store,dataDir:dir}).init(),web=await startServer({store,engine,external,port:0,onDiagnostic(){}});
  t.after(async()=>{await web.close();external.close();await engine.shutdown();store.close();await rm(dir,{recursive:true,force:true});});
  store.put('projects',{id:'project-a',name:'합성 모바일 신고',intake:{spec:{outcome:'합성'},questions:[]}});await tick();
  engine.memory.policy('project-a',{useExternalContext:true});const issued=engine.memoryConnections.create('project-a',{name:'합성 외부 도구',scopes:['context:write']}),connection=engine.memoryConnections.authenticate(issued.token,'project-a');
  engine.memoryConnections.receipt(connection,{schemaVersion:1,id:'report-a',revision:1,projectId:'project-a',status:'accepted',memoryRefs:[],proposalRefs:[{id:'PRIVATE_MOBILE_ID',revision:1}],targetRefs:[],at:new Date().toISOString(),limitations:['PRIVATE_MOBILE_BODY']});
  const call=(target,{method='GET',body,cookie,csrf}={})=>new Promise((resolve,reject)=>{
    const payload=body?JSON.stringify(body):null,req=http.request(web.origin+target,{method,headers:{Host:'memory.example.test',Origin:'https://memory.example.test',...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...(payload?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}:{})}},response=>{
      const chunks=[];response.on('data',c=>chunks.push(c));response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:JSON.parse(Buffer.concat(chunks))}));
    });req.on('error',reject);req.end(payload);
  });
  assert.equal((await call('/api/projects/project-a/memory')).status,401);
  const login=await call('/api/login',{method:'POST',body:{username:'fixture-user',password:'fixture-memory-password'}});assert.equal(login.status,200);
  const cookie=login.headers['set-cookie'][0].split(';')[0],status=await call('/api/projects/project-a/memory',{cookie});assert.equal(status.status,200);assert.equal(status.body.localOwner,false);
  assert.equal(status.body.externalProcessing.reports.length,1);assert.equal(status.body.externalProcessing.independentlyVerified,false);
  for(const target of ['/api/projects/project-a/memory','/api/state/summary','/api/state']) {
    const response=JSON.stringify((await call(target,{cookie})).body);assert(!response.includes(issued.token));assert(!response.includes('PRIVATE_MOBILE_ID'));assert(!response.includes('PRIVATE_MOBILE_BODY'));
  }
  for(const target of ['/connections','/policy'])assert.equal((await call('/api/projects/project-a/memory'+target,{cookie,method:target==='/policy'?'PATCH':'POST',csrf:login.body.csrf,body:{}})).status,403);
  assert.equal((await call('/api/projects/project-a/memory/export',{cookie})).status,403);
});

test('managed intake sends memory context and retains the same delivery model and diagnostics', async t => {
  const w=await world(t), root=await (await import('node:fs/promises')).realpath(await mkdtemp(path.join(os.tmpdir(),'rt-memory-managed-')));
  const prior=process.env.ROUNDTABLE_MANAGED_ROOT;process.env.ROUNDTABLE_MANAGED_ROOT=root;
  t.after(async()=>{if(prior===undefined)delete process.env.ROUNDTABLE_MANAGED_ROOT;else process.env.ROUNDTABLE_MANAGED_ROOT=prior;await rm(root,{recursive:true,force:true});});
  const project=w.engine.startIntakeSetup({requirement:'관리 프로젝트 기억 결합'});w.engine.createManagedFolder(project.id);
  const cwd=w.engine.managedFolderPath(project.id), sid=id(), p=w.store.get('projects',project.id);
  p.intake.status='waiting';p.intake.lead={sessionId:sid};p.intake.questions=[{id:'q1',question:'확인할 것은?',options:[]}];w.store.put('projects',p);
  w.store.put('sessions',{id:sid,instance:id(),provider:'codex',cwd,mode:'read-only',model:'gpt-6-sol',effort:'high',state:'prepared'});
  const owner=`/api/projects/${project.id}/memory`,base=`/api/memory/v1/projects/${project.id}`;
  assert.equal((await w.call(owner+'/policy',{method:'PATCH',body:{useExternalContext:true}})).status,200);
  const issue=(await w.call(owner+'/connections',{method:'POST',body:{name:'fixture',scopes:['context:write']}})).body;
  const scope=(await w.call(base+'/context',{token:issue.token})).body;
  const raw={schemaVersion:1,id:'packet-intake',revision:1,projectId:project.id,createdAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
    applicability:{scope:'project',runId:null,runVersion:null,specDigest:scope.specDigest,purposes:['intake'],conditions:[],exclusions:{runIds:[],purposes:[]}},
    items:[{id:'advice-intake',revision:1,text:'INTEGRATED_MEMORY_CANARY',epistemicStatus:'hypothesis',sourceRefs:['s1'],limitations:[]}],sourceRefs:[{id:'s1',repo:'fixture/domain'}]};
  assert.equal((await w.call(base+'/context',{token:issue.token,method:'PUT',body:{...raw,contentHash:digest(raw)}})).status,200);
  let captured;w.engine.adapters.deliver=async(session,delivery,options)=>{captured={delivery,options};return {status:'uncertain',reason:'fixture',diagnostic:'MASKED_DETAIL'};};
  await assert.rejects(w.engine.suggestIntakeNow(project.id,'q1'));
  const stored=w.store.get('deliveries',captured.delivery.id);
  assert.match(captured.delivery.body,/INTEGRATED_MEMORY_CANARY/);assert.equal(captured.options.skipGitRepoCheck,true);
  assert.equal(stored.sentBody,captured.delivery.body);assert.ok(stored.memoryContext.items.some(x=>x.id==='advice-intake'));
  assert.deepEqual(stored.requestedModel,{provider:'codex',controlled:true,model:'gpt-6-sol',effort:'high'});
  assert.equal(stored.diagnostic,'MASKED_DETAIL');assert.equal(stored.actualModel,null);
});
