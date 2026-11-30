import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile, symlink, link } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { id, hash } from '../src/core/util.js';
import { overviewDeliveries, deliveryPage } from '../src/core/delivery-queries.js';
import { deliverySummary, stateOverview, runSummary } from '../src/web/state-summary.js';
import { codexNetworkHint } from '../public/views/render-status.js';
import { finalizeCompletion } from '../src/goals/lifecycle/checkpoint.js';
import { TOOL_METHOD } from '../src/agents/approvals.js';
import { publicState, publicJson, onlyKnownKeys } from '../src/web/public-state.js';
const previousDocument = globalThis.document;
globalThis.document = { addEventListener() {} };
const { modelEvidence } = await import('../public/views/delivery-records.js');
if (previousDocument === undefined) delete globalThis.document;
else globalThis.document = previousDocument;
async function fixture(t) {
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'rt-summary-'))),cwd=path.join(root,'work');await mkdir(cwd);
  const store=new Store(),adapters=new CliAdapters(),engine=new Engine(store,{adapters});engine.dataDir=path.join(root,'data');
  adapters.deliver=async()=>{throw Error('no model calls allowed');};
  const session=await engine.createSession({provider:'codex',cwd,authMode:'api',model:'gpt-6-sol'});
  session.identitySource='self-report';
  session.connectionTest={status:'blocked',modelCalls:0,readiness:{checks:[{id:'login',status:'ready'}]}};store.put('sessions',session);
  const project=engine.createProject({name:'fixture summary'});
  const run=await engine.createRun({projectId:project.id,sessionId:session.id,goal:'승인할 fixture',criteria:[{id:'confirm',type:'manual',label:'사용자 확인'}]});
  const delivery={id:id(),runId:run.id,projectId:project.id,sessionId:session.id,version:1,kind:'work',status:'succeeded',createdAt:1,finishedAt:2,
    body:'PRIVATE_BODY_'+'.'.repeat(3000),sentBody:'PRIVATE_SENT',result:'응답 요약입니다.\nPRIVATE_RESULT_'+'.'.repeat(3000),diagnostic:'PRIVATE_DIAGNOSTIC',commandLog:['ssh host'],attempts:[]};
  store.put('deliveries',delivery);Object.assign(run,{status:'awaiting_user',lastDeliveryId:delivery.id,lastResult:'PRIVATE_RUN_RESULT',roguePayload:'PRIVATE_ROGUE'});store.put('runs',run);
  const web=await startServer({store,engine,port:0,defaultCwd:cwd});
  const get=async target=>{const r=await fetch(web.origin+'/api'+target,{headers:{Authorization:'Bearer '+web.adminToken}});return{status:r.status,value:await r.json()};};
  t.after(async()=>{await web.close();await engine.shutdown();store.close();await rm(root,{recursive:true,force:true});});
  return{root,store,engine,session,project,run,delivery,web,get};
}
test('artifact download requires current verified file evidence and returns only matching bytes', async t => {
  const w=await fixture(t), file=path.join(w.session.cwd,'hello.py'), bytes=Buffer.from('print("hello")\n');
  await writeFile(file,bytes);
  const c={id:'file1',type:'file',label:'hello',path:'hello.py',status:'passed',evidence:[{source:'file',passed:true,version:1,hash:hash(bytes)}]};
  Object.assign(w.run,{status:'completed',criteria:[c]});w.store.put('runs',w.run);
  w.project.continuation={items:[{status:'verified',runId:w.run.id,runVersion:1}]};w.store.put('projects',w.project);
  const url=`${w.web.origin}/api/projects/${w.project.id}/runs/${w.run.id}/artifacts/${c.id}`;
  const get=()=>fetch(url,{headers:{Authorization:'Bearer '+w.web.adminToken}});
  assert.equal((await fetch(url)).status,401);
  let response=await get();assert.equal(response.status,200);assert.match(response.headers.get('content-disposition'),/attachment/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
  assert.equal((await fetch(url.replace(w.project.id,id()),{headers:{Authorization:'Bearer '+w.web.adminToken}})).status,404);
  c.evidence[0].version=0;w.store.put('runs',w.run);assert.equal((await get()).status,404);
  c.evidence[0].version=1;w.store.put('runs',w.run);
  await writeFile(file,'changed');assert.equal((await get()).status,409);
  await writeFile(file,Buffer.alloc(2*1024*1024+1));assert.equal((await get()).status,409);
  await writeFile(file,bytes);await link(file,path.join(w.session.cwd,'linked.txt'));assert.equal((await get()).status,409);
  await rm(path.join(w.session.cwd,'linked.txt'));
  await rm(file);await symlink(path.join(w.root,'outside'),file);assert.equal((await get()).status,404);
  c.path='.roundtable-owner';w.store.put('runs',w.run);assert.equal((await get()).status,404);
  c.path='hello.py';w.run.status='cancelled';w.store.put('runs',w.run);assert.equal((await get()).status,404);
});
test('legacy state stays compatible, browser summary excludes raw delivery and bypass run fields but keeps auth/readiness and result presence',async t=>{
  const w=await fixture(t),legacy=(await w.get('/state')).value,summary=(await w.get('/state/summary')).value;
  assert.equal(legacy.deliveries[0].body,w.delivery.body);assert.equal(legacy.runs[0].lastResult,'PRIVATE_RUN_RESULT');
  const text=JSON.stringify(summary);for(const value of ['PRIVATE_BODY','PRIVATE_SENT','PRIVATE_DIAGNOSTIC','PRIVATE_RUN_RESULT','PRIVATE_ROGUE'])assert.equal(text.includes(value),false,value);
  for(const key of ['body','sentBody','result','diagnostic','commandLog'])assert.equal(key in summary.deliveries[0],false,key);
  assert.equal(summary.deliveries[0].hasResult,true);assert.ok(summary.deliveries[0].summary.conclusion);
  assert.equal(summary.sessions[0].connectionCapabilities.modelControl,true);assert.equal(summary.sessions[0].connectionCapabilities.replyRecovery,false);
  assert.equal(summary.sessions[0].identitySource,'self-report');assert.equal(summary.sessions[0].authMode,'api');assert.equal(summary.sessions[0].connectionTest.readiness.checks[0].id,'login');
  assert.equal((await fetch(w.web.origin+'/api/state/summary')).status,401);assert.equal((await fetch(w.web.origin+`/api/deliveries/${w.delivery.id}`)).status,401);
});

test('summary pairs decision list with the same state and normalizes evaluated without exposing delivery bodies',async t=>{
  const w=await fixture(t),d={id:id(),runId:w.run.id,sessionId:w.session.id,version:w.run.version,kind:'decision',status:'succeeded',evaluated:false,
    result:'PRIVATE_DECISION_RESULT',body:'PRIVATE_DECISION_BODY'};
  w.store.put('deliveries',d);w.run.decisionNotice={status:'pending',deliveryId:d.id,id:'notice'};w.store.put('runs',w.run);
  let state=(await w.get('/state/summary')).value,shown=state.deliveries.find(x=>x.id===d.id);
  assert.equal(shown.evaluated,false);assert.equal(state.decisionSnapshot.counts.here,0);assert.equal(state.decisionSnapshot.items.some(x=>x.kind==='confirm'),false);
  assert.doesNotMatch(JSON.stringify(state),/PRIVATE_DECISION_BODY/);assert.equal('body' in shown,false);assert.equal('result' in shown,false);
  d.evaluated=true;w.store.put('deliveries',d);w.run.decisionNotice.status='ready';w.store.put('runs',w.run);
  state=(await w.get('/state/summary')).value;shown=state.deliveries.find(x=>x.id===d.id);
  assert.equal(shown.evaluated,true);assert.equal(state.decisionSnapshot.counts.here,1);assert.equal(state.decisionSnapshot.items.filter(x=>x.kind==='confirm').length,1);
});

test('summary decision snapshot preserves full single and grouped approval commands and public redaction',async t=>{
  const w=await fixture(t),command='x'.repeat(7900),request=(deliveryId,text)=>w.engine.approvals.request({runId:w.run.id,deliveryId,sessionId:w.session.id,
    method:TOOL_METHOD,params:{tool:'Bash',command:text,cwd:w.session.cwd,always:true}});
  request('single',command);request('group',command+'A');request('group',command+'B');
  const decisions=(await w.get('/decisions')).value,summary=(await w.get('/state/summary')).value;
  const single=summary.decisionSnapshot.items.find(x=>x.kind==='approval'),group=summary.decisionSnapshot.items.find(x=>x.kind==='approvalgroup');
  assert.equal(single.command.length,7900);assert.deepEqual(group.requests.map(x=>x.command.length),[7901,7901]);
  assert.deepEqual(summary.decisionSnapshot.items,decisions.items);
  const token=()=> 'folder-token';
  assert.deepEqual(publicState(summary,token).decisionSnapshot.items,onlyKnownKeys(publicJson(decisions,token)).items);
});
test('ID detail is masked, has a cache version, and unknown/deleted IDs return 404',async t=>{
  const w=await fixture(t);w.delivery.result+='\nOPENAI_API_KEY=sk-proj-'+ 'A'.repeat(64);w.delivery.token='PRIVATE_TOKEN';
  w.delivery.usage={token:'PRIVATE_NESTED',output:1};w.store.put('deliveries',w.delivery);
  const detail=(await w.get(`/deliveries/${w.delivery.id}`)).value.delivery;
  assert.equal(detail.body,w.delivery.body);assert.equal(detail.token,undefined);assert.equal(detail.usage.token,undefined);
  assert.equal(detail.result.includes('A'.repeat(64)),false);assert.match(detail.detailVersion,/^[a-f0-9]{64}$/);
  const overview=(await w.get('/state/summary')).value;assert.equal(overview.deliveries[0].detailVersion,detail.detailVersion);
  assert.equal((await w.get('/deliveries/missing')).status,404);w.store.purge('deliveries',w.delivery.id);
  assert.equal((await w.get(`/deliveries/${w.delivery.id}`)).status,404);
});
test('bounded network evidence is equivalent for space/tab/newline SSH and distinguishes system failures from agent claims',async t=>{
  const w=await fixture(t);
  for(const command of ['ssh host','\tssh\thost','x\nssh\nhost','ssh'])for(const system of [true,false]){
    Object.assign(w.delivery,{commandLog:[command],reason:'',diagnostic:system?'Operation not permitted':'',result:system?'done':'EPERM while connecting'});w.store.put('deliveries',w.delivery);
    const rows=overviewDeliveries(w.store,[w.run],[w.session]).map(deliverySummary);
    const args={sessions:[w.session],deliveries:rows},legacy={sessions:[w.session],deliveries:[w.delivery]};
    assert.equal(codexNetworkHint(w.run,args),codexNetworkHint(w.run,legacy),command);
    assert.equal(rows[0].networkEvidence.toolBlocked,system);assert.equal(rows[0].networkEvidence.agentClaim,!system);
  }
});
test('all older records remain reachable through stable paged metadata and ID details',async t=>{
  const w=await fixture(t),ids=[];
  for(let n=0;n<105;n++){const d={...w.delivery,id:id(),createdAt:n+5};ids.push(d.id);w.store.put('deliveries',d);}
  const state=(await w.get('/state/summary')).value;assert.ok(state.deliveries.length<=9,'recent plus explicit last result only');
  const seen=new Set();let before='';do{const page=(await w.get(`/runs/${w.run.id}/deliveries?limit=40${before?'&before='+before:''}`)).value;
    for(const d of page.deliveries){assert.equal(seen.has(d.id),false);seen.add(d.id);assert.equal(d.body,undefined);}before=page.next;
  }while(before);
  assert.equal(seen.size,106);assert.ok(ids.every(id=>seen.has(id)));assert.equal((await w.get(`/deliveries/${ids[0]}`)).value.delivery.body,w.delivery.body);
  assert.equal((await w.get(`/runs/${w.run.id}/deliveries?limit=99999`)).status,400);
});
test('criterion lazy detail preserves every historical evidence row and complete condition configuration',async t=>{
  const w=await fixture(t);w.run.criteria[0].evidence=Array.from({length:19},(_,n)=>({source:'manual',at:n,detail:'evidence '+n,version:1}));
  Object.assign(w.run.criteria[0],{operator:'>=',target:42,unit:'points',sha256:'fixture-sha'});
  w.run.criteria[0].command='node';w.run.criteria[0].args=['verify.js'];w.store.put('runs',w.run);
  const summary=(await w.get('/state/summary')).value.runs[0].criteria[0];assert.equal(summary.evidenceCount,19);assert.equal(summary.evidence.length,8);
  const response=(await w.get(`/runs/${w.run.id}/criteria/${summary.id}`)).value,full=response.criterion;
  assert.equal(response.detailVersion,summary.detailVersion);assert.equal(full.operator,'>=');assert.equal(full.target,42);assert.equal(full.unit,'points');assert.equal(full.sha256,'fixture-sha');
  w.run.criteria[0].evidence.push({source:'manual',at:30,detail:'new evidence',version:1});w.store.put('runs',w.run);
  const changed=(await w.get('/state/summary')).value.runs[0];assert.equal(changed.version,w.run.version);assert.notEqual(changed.criteria[0].detailVersion,summary.detailVersion);
  assert.equal(full.evidence.length,19);assert.equal(full.evidence[0].detail,'evidence 0');assert.equal(full.command,'node');
});
test('manual approval still enforces the exact seen ID independently of summary or cached UI',async t=>{
  const w=await fixture(t);assert.throws(()=>w.engine.manual(w.run.id,'confirm',true,'','old-id'),e=>e.status===409);
  const loaded=(await w.get(`/deliveries/${w.delivery.id}`)).value.delivery;
  const response=await fetch(w.web.origin+`/api/runs/${w.run.id}/manual`,{method:'POST',headers:{Authorization:'Bearer '+w.web.adminToken,'Content-Type':'application/json'},
    body:JSON.stringify({criterionId:'confirm',passed:true,seen:loaded.id})});assert.equal(response.status,200);assert.equal(w.engine.run(w.run.id).status,'completed');
});

test('manual completion saves final checkpoint atomically and rolls back a checkpoint failure',async t=>{
  const w=await fixture(t),before=structuredClone(w.store.get('runs',w.run.id)),put=w.store.put.bind(w.store);
  w.store.put=(table,value)=>{if(table==='meta'&&value.kind==='goal-checkpoint') throw Error('synthetic checkpoint failure');return put(table,value);};
  assert.throws(()=>w.engine.manual(w.run.id,'confirm',true,'',w.delivery.id),/synthetic checkpoint failure/);
  assert.deepEqual(w.store.get('runs',w.run.id),before);assert.equal(w.store.get('meta',`goal-checkpoint:${w.run.id}:1`),null);
  w.store.put=put;w.engine.manual(w.run.id,'confirm',true,'',w.delivery.id);
  const checkpoint=w.store.get('meta',`goal-checkpoint:${w.run.id}:1`);
  assert.equal(checkpoint.snapshot.run.status,'completed');assert.equal(checkpoint.snapshot.run.criteria[0].status,'passed');
  assert.equal(checkpoint.snapshot.deliveries[0].id,w.delivery.id);assert.equal(w.store.get('meta',`goal-handoff-pending:${w.run.id}:1`).status,'pending');
  assert.equal(w.store.get('meta',`goal-cleanup:${w.run.id}:1`).status,'pending');
  assert.equal(w.store.transaction(()=>finalizeCompletion(w.engine,w.run.id,1)).digest,checkpoint.digest);
  const project=w.store.get('projects',w.project.id);project.name='변경된 사양';project.intake={spec:{outcome:'변경'}};w.store.put('projects',project);
  const session=w.store.get('sessions',w.session.id);session.model='changed';w.store.put('sessions',session);
  assert.equal(w.store.transaction(()=>finalizeCompletion(w.engine,w.run.id,1)).digest,checkpoint.digest);
  w.store.purge('sessions',w.session.id);
  assert.equal(w.store.transaction(()=>finalizeCompletion(w.engine,w.run.id,1)).digest,checkpoint.digest);
  const tampered=structuredClone(checkpoint);tampered.snapshot.run.goal='altered';w.store.put('meta',tampered);
  assert.throws(()=>w.store.transaction(()=>finalizeCompletion(w.engine,w.run.id,1)),/무결성/);w.store.put('meta',checkpoint);
  const altered=w.store.get('runs',w.run.id);altered.criteria[0].evidence[0].detail='altered';w.store.put('runs',altered);
  assert.throws(()=>w.store.transaction(()=>finalizeCompletion(w.engine,w.run.id,1)),/완료 근거/);
});

test('legacy state preserves mixed connection test entries while removing telemetry',async t=>{
  const w=await fixture(t), entries=[null,'legacy',42,false,['nested'],{status:'succeeded',telemetry:{marker:'PRIVATE_TELEMETRY'}}];
  w.session.connectionTest.responses=entries;w.session.connectionTest.passes=entries;w.store.put('sessions',w.session);
  const response=await w.get('/state');assert.equal(response.status,200);
  const expected=[null,'legacy',42,false,['nested'],{status:'succeeded'}];
  assert.deepEqual(response.value.sessions[0].connectionTest.responses,expected);
  assert.deepEqual(response.value.sessions[0].connectionTest.passes,expected);
});
test('new telemetry and packet stay behind local explicit delivery detail',async t=>{
  const w=await fixture(t);
  Object.assign(w.delivery,{telemetry:{requestBytes:{total:7}},resultPacket:{kind:'model_claim',claim:{changes:['synthetic']}},resultSource:{truncated:false}});
  w.store.put('deliveries',w.delivery);w.session.connectionTest.responses=[{status:'succeeded',telemetry:{marker:'PRIVATE_TELEMETRY'}}];w.store.put('sessions',w.session);
  for(const target of ['/state','/state/summary']){
    const value=(await w.get(target)).value,text=JSON.stringify(value);
    for(const marker of ['resultPacket','resultSource','telemetry','PRIVATE_TELEMETRY'])assert.equal(text.includes(marker),false,target+' '+marker);
  }
  const detail=(await w.get(`/deliveries/${w.delivery.id}`)).value.delivery;
  assert.equal(detail.telemetry.requestBytes.total,7);assert.equal(detail.resultPacket.kind,'model_claim');assert.equal(detail.resultSource.truncated,false);
});
test('encoded journal source reference resolves its actual revision over HTTP',async t=>{
  const w=await fixture(t),entry={id:`project:${w.project.id}`,projectId:w.project.id,revision:3,notes:'검토 메모',status:'in_progress'};
  w.engine.journal.save(entry,'edited');
  const response=await w.get(`/projects/${w.project.id}/journal/${encodeURIComponent(entry.id)}?history=1`);
  assert.equal(response.status,200);assert.equal(response.value.at(-1).entry.revision,3);
});
test('reviewed handoff summary uses local source revision CAS and does not approve or resume',async t=>{
  const w=await fixture(t),entry={id:`project:${w.project.id}`,projectId:w.project.id,revision:1,notes:'긴 기록 🧪'.repeat(8000),status:'in_progress'};
  w.engine.journal.save(entry,'edited');
  const source=await w.get(`/projects/${w.project.id}/handoff/source/${w.run.id}`);assert.equal(source.status,200);
  const post=async data=>fetch(w.web.origin+`/api/projects/${w.project.id}/handoff/summary`,{method:'POST',
    headers:{Authorization:'Bearer '+w.web.adminToken,'Content-Type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await post({runId:w.run.id,sourceBasisDigest:'wrong',summary:'검토'})).status,409);
  const data={runId:w.run.id,sourceBasisDigest:source.value.sourceBasisDigest,expectedSummaryRevision:0,expectedSummaryHash:null,summary:'사용자가 검토한 요약'};
  assert.equal((await post(data)).status,200);assert.equal(w.engine.run(w.run.id).status,'awaiting_user');
  assert.equal((await post({...data,summary:'다른 요약'})).status,409);
  const next=await w.get(`/projects/${w.project.id}/handoff/source/${w.run.id}`);
  assert.equal((await post({...data,expectedSummaryRevision:next.value.summaryRevision,expectedSummaryHash:next.value.summaryHash,summary:'🧪'.repeat(9000)})).status,409);
  assert.equal((await post({...data,expectedSummaryRevision:next.value.summaryRevision,expectedSummaryHash:next.value.summaryHash,summary:'더 짧은 요약'})).status,200);
  w.engine.journal.save({...entry,revision:2,notes:'변경'},'edited');assert.equal((await post(data)).status,409);
});
test('public detail keeps the manual result but strips structured tool, diagnostic and nested credential data',async t=>{
  const w=await fixture(t);const{writeFile}=await import('node:fs/promises');const{ExternalAccess,setUser}=await import('../src/web/external-access.js');const http=await import('node:http');
  const dataDir=w.engine.dataDir;await mkdir(path.join(dataDir,'auth'),{recursive:true,mode:0o700});
  await writeFile(path.join(dataDir,'auth/public.json'),JSON.stringify({publicOrigins:['https://table.example.com']}),{mode:0o600});
  await setUser(dataDir,'fixture-user','fixture-password-1');const external=await new ExternalAccess({store:w.store,dataDir}).init();
  const web=await startServer({store:w.store,engine:w.engine,port:0,defaultCwd:w.session.cwd,external,dataDir});t.after(async()=>{external.close();await web.close();});
  w.delivery.hardwareExecution={state:'completed',executionId:'exec',commandLog:['PRIVATE_NESTED_COMMAND'],token:'PRIVATE_NESTED_TOKEN'};
  w.delivery.usage={input_tokens:1,Authorization:'PRIVATE_AUTH',accessToken:'PRIVATE_ACCESS'};
  Object.assign(w.delivery,{telemetry:{requestBytes:{total:7}},resultPacket:{kind:'model_claim'},resultSource:{truncated:true},
    handoffManifest:{docId:'PRIVATE_HANDOFF_ID'},sentBody:'PRIVATE_HANDOFF_BODY',mailboxExposure:{sentHash:'PRIVATE_HASH'}});w.store.put('deliveries',w.delivery);
  w.session.connectionTest.responses=[{status:'succeeded',telemetry:{marker:'PRIVATE_TELEMETRY'}}];w.store.put('sessions',w.session);
  let cookie='';const request=(method,target,body)=>new Promise((resolve,reject)=>{
    const req=http.request(web.origin+target,{method,headers:{Host:'table.example.com',Origin:'https://table.example.com',Cookie:cookie,'Content-Type':'application/json'}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,cookie:res.headers['set-cookie']?.[0]?.split(';')[0],text:Buffer.concat(chunks).toString()}));
    });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  assert.equal((await request('GET',`/api/deliveries/${w.delivery.id}`)).status,401);
  for(const endpoint of [`/api/runs/${w.run.id}/criteria/confirm`,`/api/runs/${w.run.id}/deliveries?limit=10`])
    assert.equal((await request('GET',endpoint)).status,401);
  const login=await request('POST','/api/login',{username:'fixture-user',password:'fixture-password-1'});assert.equal(login.status,200);cookie=login.cookie;
  const response=await request('GET',`/api/deliveries/${w.delivery.id}`);assert.equal(response.status,200);
  const d=JSON.parse(response.text).delivery;assert.equal(d.result,w.delivery.result);assert.equal(d.body,w.delivery.body);
  for(const key of ['diagnostic','commandLog','authSource','hardwareVerification'])assert.equal(key in d,false);
  for(const value of ['PRIVATE_DIAGNOSTIC','PRIVATE_NESTED_COMMAND','PRIVATE_NESTED_TOKEN','PRIVATE_AUTH','PRIVATE_ACCESS'])assert.equal(response.text.includes(value),false,value);
  for(const target of [`/api/deliveries/${w.delivery.id}`,`/api/projects/${w.project.id}/handoff`,`/api/projects/${w.project.id}/journal?history=1`]) {
    const result=await request('GET',target);assert.equal(result.status,200);
    for(const marker of ['PRIVATE_HANDOFF_BODY','PRIVATE_HANDOFF_ID','PRIVATE_HASH','handoffManifest','mailboxExposure'])assert.equal(result.text.includes(marker),false,target+' '+marker);
  }
  const history=await request('GET',`/api/runs/${w.run.id}/deliveries?limit=10`);assert.equal(history.status,200);
  const item=JSON.parse(history.text).deliveries[0];for(const key of ['body','sentBody','result','diagnostic','commandLog'])assert.equal(key in item,false);
  Object.assign(w.run.criteria[0],{cwd:w.session.cwd,token:'PRIVATE_CRITERION_TOKEN',evidence:[{detail:'OPENAI_API_KEY=sk-proj-'+ 'B'.repeat(64)}]});w.store.put('runs',w.run);
  const criterion=await request('GET',`/api/runs/${w.run.id}/criteria/confirm`);assert.equal(criterion.status,200);
  const full=JSON.parse(criterion.text).criterion;assert.equal(full.cwdName,'work');assert.equal(full.token,undefined);
  assert.equal(criterion.text.includes(w.root),false);assert.equal(criterion.text.includes('B'.repeat(64)),false);
  for(const target of ['/api/state','/api/state/summary',`/api/deliveries/${w.delivery.id}`]){
    const body=(await request('GET',target)).text;for(const marker of ['resultPacket','resultSource','telemetry','PRIVATE_TELEMETRY'])assert.equal(body.includes(marker),false,target+' '+marker);
  }
  const state=JSON.parse((await request('GET','/api/state/summary')).text);assert.equal(state.sessions[0].cwdName,'work');
  assert.equal(JSON.stringify(state).includes(w.root),false);
  const requestedModel={provider:'claude',controlled:true,model:'claude-opus-5-5',effort:'medium',token:'PRIVATE_MODEL_TOKEN'};
  for(const actualModel of [{model:'claude-opus-5-5',source:'assistant.message.model'},null]) {
    Object.assign(w.delivery,{requestedModel,actualModel,authSource:'PRIVATE_AUTH_SOURCE'});w.store.put('deliveries',w.delivery);
    const detail=await request('GET',`/api/deliveries/${w.delivery.id}`),delivery=JSON.parse(detail.text).delivery;
    assert.equal(delivery.requestedModel.model,'claude-opus-5-5');assert.equal(delivery.requestedModel.token,undefined);
    assert.deepEqual(delivery.actualModel,actualModel);
    assert.match(modelEvidence(delivery),/요청 모델 · 추론 강도: Opus 5\.5 · medium/);
    assert.match(modelEvidence(delivery),actualModel ? /실제 응답 모델: Opus 5\.5/ : /실제 응답 모델: 미확인/);
    for(const value of ['PRIVATE_MODEL_TOKEN','PRIVATE_AUTH_SOURCE','PRIVATE_DIAGNOSTIC','PRIVATE_NESTED_COMMAND'])assert.equal(detail.text.includes(value),false,value);
  }
  delete w.delivery.requestedModel;delete w.delivery.actualModel;w.store.put('deliveries',w.delivery);
  const legacy=JSON.parse((await request('GET',`/api/deliveries/${w.delivery.id}`)).text).delivery;
  assert.match(modelEvidence(legacy),/모델 요청 기록: 미확인/);
  const artifactPath=path.join(w.session.cwd,'public.txt'), artifactBody='verified content';await writeFile(artifactPath,artifactBody);
  const proof={source:'file',passed:true,version:1,hash:hash(artifactBody)}, artifact={id:'artifact',type:'file',path:'public.txt',status:'passed',evidence:[proof]};
  Object.assign(w.run,{status:'completed',criteria:[artifact]});w.store.put('runs',w.run);
  w.project.continuation={items:[{status:'verified',runId:w.run.id,runVersion:1}]};w.store.put('projects',w.project);
  const target=`/api/projects/${w.project.id}/runs/${w.run.id}/artifacts/artifact`, savedCookie=cookie;cookie='';
  assert.equal((await request('GET',target)).status,401);cookie=savedCookie;
  assert.equal((await request('GET',target)).text,artifactBody);
  assert.equal((await request('GET',target.replace(w.project.id,id()))).status,404);
  proof.passed=false;w.store.put('runs',w.run);assert.equal((await request('GET',target)).status,404);
  proof.passed=true;w.store.put('runs',w.run);await rm(artifactPath);assert.equal((await request('GET',target)).status,404);
});

test('run summary includes review iteration used to bind the coordinator judgment', () => {
  const run={id:'run',version:3,iteration:4,reviewedIteration:2,lastDeliveryId:'d',criteria:[]};
  const view=runSummary(run);assert.equal(view.reviewedIteration,2);assert.equal(view.iteration,4);
});
