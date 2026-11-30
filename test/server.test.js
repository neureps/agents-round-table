import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer, localSessionRequest } from '../src/web/server.js';
import { mkdtemp, writeFile, readFile, realpath } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { id, hash } from '../src/core/util.js';
import { quietReady } from './helpers/quiet-v2.js';
import http from 'node:http';

async function webFixture(t, options = {}) {
  const cwd=await mkdtemp(path.join(os.tmpdir(),'roundtable-api-'));
  const store=new Store(),adapters=new CliAdapters();adapters.probes=[{provider:'codex',installed:true,managed:true}];let calls=0;
  adapters.deliver=async()=>{calls++;return{status:'succeeded',nativeId:id(),result:'answer'};};
  const engine=new Engine(store,{adapters});let shutdowns=[];
  const diagnostics=[];
  const web=await startServer({store,engine,port:0,defaultCwd:cwd,onShutdown:mode=>{shutdowns.push(mode);},onDiagnostic:value=>diagnostics.push(value),...options});
  t.after(async()=>{await engine.shutdown();await web.close();store.close();});
  const request=async(endpoint,{method='GET',body,headers={}}={})=>fetch(`${web.origin}/api${endpoint}`,{method,headers:{...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const admin=async(endpoint,body)=>request(endpoint,{method:body===undefined?'GET':'POST',body,headers:{Authorization:`Bearer ${web.adminToken}`}});
  return{cwd,store,engine,web,request,admin,shutdowns,diagnostics,get calls(){return calls;}};
}

test('bootstrap is one-use, origin-restricted, HttpOnly/SameSite, and CSRF-protected',async t=>{
  const f=await webFixture(t),token=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  assert.equal((await f.request('/state')).status,401);
  assert.equal((await f.request('/bootstrap',{method:'POST',body:{token},headers:{Origin:'https://evil.example'}})).status,403);
  const response=await f.request('/bootstrap',{method:'POST',body:{token},headers:{Origin:f.web.origin}});assert.equal(response.status,200);const cookie=response.headers.get('set-cookie').split(';')[0],{csrf}=await response.json();assert.match(response.headers.get('set-cookie'),/HttpOnly; SameSite=Strict/);
  assert.equal((await f.request('/bootstrap',{method:'POST',body:{token},headers:{Origin:f.web.origin}})).status,401);
  assert.equal((await f.request('/state',{headers:{Cookie:cookie}})).status,200);
  assert.equal((await f.request('/sessions',{method:'POST',body:{},headers:{Cookie:cookie,Origin:f.web.origin}})).status,403);
  assert.equal((await f.request('/sessions',{method:'POST',body:{provider:'codex',cwd:f.cwd},headers:{Cookie:cookie,Origin:f.web.origin,'X-CSRF-Token':csrf}})).status,201);
  assert.equal(f.calls,0);
});

test('Host/Origin/credentials restrictions apply to reads, files, mutation and shutdown',async t=>{
  const f=await webFixture(t);
  const wrongHost=await new Promise(resolve=>{http.get(`${f.web.origin}/api/state`,{headers:{Host:'evil.example',Authorization:`Bearer ${f.web.adminToken}`}},res=>{res.resume();resolve(res.statusCode);});});
  assert.equal(wrongHost,403);
  assert.equal((await f.request('/state',{headers:{Origin:'null',Authorization:`Bearer ${f.web.adminToken}`}})).status,403);
  assert.equal((await f.request('/folders?path=%2Ftmp')).status,401);
  assert.equal((await f.request('/shutdown',{method:'POST',body:{}})).status,401);assert.equal(f.engine.draining,false);
  const staticResponse=await fetch(f.web.origin);assert.match(staticResponse.headers.get('content-security-policy'),/frame-ancestors 'none'/);assert.match(await staticResponse.text(),/<title data-i18n="common\.appName">원탁의 AI<\/title>/);
  assert.equal((await fetch(`${f.web.origin}/../src/cli.js`)).status,404);
});

test('relay-enabled local manual and decision APIs use the reviewed version and idempotent receipts',async t=>{
  const f=await webFixture(t),project=f.engine.createProject({name:'P'}),session=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  const grantId=id();f.store.put('meta',{id:'decision-grant:'+grantId,kind:'decision-grant',projectId:project.id,
    revokedAt:null,expiresAt:Date.now()+60000,scopes:['result:review','result:confirm']});
  const run=await f.engine.createRun({sessionId:session.id,projectId:project.id,goal:'검토',decisionFlow:false,criteria:[{type:'manual',label:'확인'}]});
  f.engine.change(run.id,'resume');await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const current=f.engine.run(run.id),criterionId=current.criteria[0].id,seen=current.lastDeliveryId;
  const gate=await(await f.admin(`/relay/manual-version?runId=${run.id}&criterionId=${criterionId}`)).json();assert.equal(gate.required,true);
  const body={criterionId,passed:false,detail:'수정 요청',seen,decisionVersion:gate.decisionVersion};
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{...body,decisionVersion:undefined})).status,409);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,body)).status,200);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,body)).status,200,'same viewed version and note returns the receipt');
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{...body,passed:true,detail:''})).status,409);
  assert.equal(f.engine.run(run.id).criteria[0].evidence.filter(e=>e.source==='manual').length,1);
  const fresh=await(await f.admin(`/relay/manual-version?runId=${run.id}&criterionId=${criterionId}`)).json();
  assert.notEqual(fresh.decisionVersion,gate.decisionVersion);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{...body,passed:true,detail:'',decisionVersion:fresh.decisionVersion})).status,200);
  assert.equal(f.engine.run(run.id).criteria[0].evidence.filter(e=>e.source==='manual').length,2);
  const second=await f.engine.createRun({sessionId:session.id,projectId:project.id,goal:'다음 검토',decisionFlow:false,criteria:[{type:'manual',label:'확인'}]});
  f.engine.change(second.id,'resume');await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const current2=f.engine.run(second.id),criterion2=current2.criteria[0].id;
  const gate2=await(await f.admin(`/relay/manual-version?runId=${second.id}&criterionId=${criterion2}`)).json();
  const item=f.engine.decisions().items.find(x=>x.runId===second.id&&x.kind==='confirm');assert.ok(item);
  const answer={id:item.id,option:'reject',text:'수정해 주세요',seen:current2.lastDeliveryId,decisionVersion:gate2.decisionVersion};
  assert.equal((await f.admin('/decisions/answer',answer)).status,200);
  assert.equal((await f.admin('/decisions/answer',answer)).status,200);
  assert.equal((await f.admin('/decisions/answer',{...answer,option:'approve',text:''})).status,409);
  assert.equal(f.engine.run(second.id).criteria[0].evidence.filter(e=>e.source==='manual').length,1);
});

test('admin API creates paused goal, performs real verification, SSE hints and zero-model state reads',async t=>{
  const f=await webFixture(t);const session=await(await f.admin('/sessions',{provider:'codex',cwd:f.cwd})).json();
  await writeFile(path.join(f.cwd,'proof.txt'),'proof');const run=await(await f.admin('/runs',{sessionId:session.id,goal:'read-only proof',criteria:[{type:'file',label:'exists',path:'proof.txt'}]})).json();assert.equal(run.status,'paused');
  const controller=new AbortController();const stream=await fetch(`${f.web.origin}/api/events`,{headers:{Authorization:`Bearer ${f.web.adminToken}`},signal:controller.signal});assert.equal(stream.status,200);const reader=stream.body.getReader();const chunk=await reader.read();assert.match(new TextDecoder().decode(chunk.value),/retry:/);controller.abort();
  for(let n=0;n<4;n++)assert.equal((await f.admin('/state')).status,200);assert.equal(f.calls,0);
  assert.equal((await f.admin(`/runs/${run.id}/resume`,{})).status,200);await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const snapshot=await(await f.admin('/state')).json();assert.equal(snapshot.runs[0].status,'completed');assert.equal(snapshot.runs[0].criteria[0].evidence[0].source,'file');assert.equal(f.calls,1);
});

test('helper token can only read/reply its binding and cannot manage sessions or shutdown',async t=>{
  const f=await webFixture(t);const mailbox=await(await f.admin('/mailbox',{provider:'claude',cwd:f.cwd})).json();
  const registered=await(await f.request('/register',{method:'POST',body:{code:mailbox.code,nativeId:id(),cwd:f.cwd}})).json();
  const headers={Authorization:`Bearer ${registered.token}`};
  assert.equal((await f.request('/helper/read',{headers})).status,200);assert.equal((await f.request('/state',{headers})).status,401);assert.equal((await f.request('/shutdown',{method:'POST',body:{},headers})).status,401);
  const snapshot=await(await f.admin('/state')).json();assert.ok(!('credentialHash'in snapshot.sessions[0]));assert.ok(!JSON.stringify(snapshot).includes(registered.token));assert.ok(!JSON.stringify(snapshot).includes(mailbox.code));
});

test('shutdown announces draining through authenticated POST; no new goal allowed',async t=>{
  const f=await webFixture(t);assert.equal((await f.admin('/shutdown',{mode:'wait'})).status,200);await new Promise(resolve=>setImmediate(resolve));assert.equal(f.engine.draining,true);assert.deepEqual(f.shutdowns,['wait']);const snapshot=await(await f.admin('/state')).json();assert.equal(snapshot.lifecycle,'draining');assert.equal((await f.admin('/sessions',{provider:'codex',cwd:f.cwd})).status,409);
});

test('CLI one-command startup reuses verified same-user daemon and shutdown removes connection',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'roundtable-daemon-'));const env={...process.env,ROUNDTABLE_DATA_DIR:dataDir,ROUNDTABLE_PORT:'0'};
  delete env.CODEX_APP_TOOLS_PIPE_PATH;delete env.CODEX_THREAD_ID;delete env.CODEX_SESSION_ID;
  const child=spawn(process.execPath,['src/cli.js','serve','--no-open'],{env,stdio:['ignore','pipe','pipe']});let stderr='',stdout='';child.stderr.on('data',b=>stderr+=b);child.stdout.on('data',b=>stdout+=b);const exit=new Promise(resolve=>child.on('exit',resolve));
  t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM');});
  // 전체 테스트가 병렬로 돌 때 서버 기동이 느릴 수 있어 횟수가 아니라 20초 마감 시각까지 기다린다. 실패하면 출력 마지막 줄을 함께 보인다.
  const tail=()=>`${stderr}${stdout}`.split('\n').filter(Boolean).slice(-8).join('\n');
  let connection;
  const connectionFile=path.join(dataDir,'connection.json');
  for(const deadline=Date.now()+20000;Date.now()<deadline;){
    try{connection=JSON.parse(await readFile(connectionFile,'utf8'));break;}catch{}
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.ok(connection,`no connection file within 20 s\n${tail()}`);assert.equal(connection.pid,child.pid);
  // The file only says the process wrote it: wait until the server really answers with the written token.
  const answers=async()=>{try{return (await fetch(`${connection.url}/api/state`,{headers:{Authorization:`Bearer ${connection.token}`}})).status===200;}catch{return false;}};
  for(const deadline=Date.now()+20000;Date.now()<deadline&&!await answers();)await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(await answers(),true,`the daemon answers authenticated requests\n${tail()}`);
  const duplicate=spawn(process.execPath,['src/cli.js','serve','--no-open'],{env,stdio:['ignore','pipe','pipe']});let duplicateOutput='';duplicate.stdout.on('data',b=>duplicateOutput+=b);const duplicateExit=await new Promise(resolve=>duplicate.on('exit',resolve));assert.equal(duplicateExit,0);assert.match(duplicateOutput,/실행 중인 서버/);assert.equal(JSON.parse(await readFile(path.join(dataDir,'connection.json'),'utf8')).pid,child.pid);
  const response=await fetch(`${connection.url}/api/shutdown`,{method:'POST',headers:{Authorization:`Bearer ${connection.token}`,'Content-Type':'application/json'},body:JSON.stringify({mode:'wait'})});assert.equal(response.status,200);assert.equal(await exit,0);
  await assert.rejects(()=>readFile(path.join(dataDir,'connection.json')));
  assert.equal(await answers(),false,'after the shutdown nothing answers on the old address any more');
});

test('fresh snapshot cursor prevents replaying old program shutdown into a restarted UI',async t=>{
  const f=await webFixture(t);f.store.event('program.stopped',{});for(let n=0;n<250;n++)f.store.event('old.progress',{n});const snapshot=await(await f.admin('/state')).json();assert.equal(snapshot.cursor,f.store.sequence());assert.equal(snapshot.events.length,200);assert.equal(snapshot.events.at(-1).seq,snapshot.cursor);assert.ok(!snapshot.events.some(e=>e.kind==='program.stopped'));
  const controller=new AbortController();const stream=await fetch(`${f.web.origin}/api/events?after=${snapshot.cursor}`,{headers:{Authorization:`Bearer ${f.web.adminToken}`},signal:controller.signal});const reader=stream.body.getReader();let first=new TextDecoder().decode((await reader.read()).value);assert.ok(!first.includes('program.stopped'));f.store.event('new.progress',{});const next=new TextDecoder().decode((await reader.read()).value);assert.match(next,/new.progress/);controller.abort();
});

test('remembered browser survives server/store restart, renews and can be revoked', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-browser-'));
  const filename = path.join(dir, 'state.sqlite');
  let store = new Store(filename), engine = new Engine(store), web = await startServer({ store, engine, port: 0 });
  t.after(async () => { await web.close(); await engine.shutdown(); store.close(); });
  const token = new URLSearchParams(new URL(web.makeLink()).hash.slice(1)).get('bootstrap');
  const login = await fetch(`${web.origin}/api/bootstrap`, { method: 'POST', headers: { Origin: web.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  const cookie = login.headers.get('set-cookie').split(';')[0], { csrf,draftScope } = await login.json();
  assert.match(draftScope,/^[a-f0-9]{64}$/);assert.notEqual(draftScope,csrf);
  assert.match(login.headers.get('set-cookie'), /Max-Age=31536000/);
  assert.ok(!JSON.stringify(store.get('meta', 'browser-sessions')).includes(cookie.slice(11)));
  const saved = store.get('meta', 'browser-sessions'); saved.sessions[0][1].expiresAt = Date.now() + 10000; store.put('meta', saved);
  await web.close(); await engine.shutdown(); store.close();
  store = new Store(filename); engine = new Engine(store); web = await startServer({ store, engine, port: 0 });
  assert.equal((await fetch(`${web.origin}/api/auth`)).status, 401);
  const resumed = await fetch(`${web.origin}/api/auth`, { headers: { Cookie: cookie } });
  assert.equal(resumed.status, 200); const auth=await resumed.json();assert.equal(auth.csrf, csrf);assert.equal(auth.draftScope,draftScope);
  assert.ok(store.get('meta', 'browser-sessions').sessions[0][1].expiresAt > Date.now() + 300 * 86400000);
  const logout = data => fetch(`${web.origin}/api/logout`, { method: 'POST', headers: { Cookie: cookie, Origin: web.origin, 'Content-Type': 'application/json', 'X-CSRF-Token': data }, body: '{}' });
  assert.equal((await logout('wrong')).status, 403);
  assert.equal((await logout(csrf)).status, 200);
  await web.close(); await engine.shutdown(); store.close();
  store = new Store(filename); engine = new Engine(store); web = await startServer({ store, engine, port: 0 });
  assert.equal((await fetch(`${web.origin}/api/auth`, { headers: { Cookie: cookie } })).status, 401);
});

test('new app session stores name, role and chosen folder; a reviewer is always read-only, other roles keep the chosen mode and default to writing',
  async t => {
  const f = await webFixture(t); let received;
  f.engine.adapters.createApp = async session => { received = { ...session }; return Object.assign(session, { nativeId: id(), state: 'idle', appUrl: 'https://claude.ai/code/session_test' }); };
  const refused = await f.admin('/sessions', { provider: 'claude', interface: 'app', cwd: f.cwd, name: '쓰기 리뷰', role: 'reviewer', mode: 'workspace-write' });
  assert.equal(refused.status, 400); assert.match((await refused.json()).error, /리뷰는 읽기 전용입니다/);
    assert.equal(received, undefined, 'the provider was not called');
  assert.equal(f.store.all('sessions').length, 0);
  const response = await f.admin('/sessions',
    { provider: 'claude', interface: 'app', cwd: f.cwd, name: '독립 리뷰', role: 'reviewer', instructions: '근거를 확인합니다.', mode: 'read-only' });
  assert.equal(response.status, 201); const session = await response.json();
  assert.equal(received.mode, 'read-only'); assert.equal(session.mode, 'read-only'); assert.equal(session.interface, 'app');
    assert.equal(session.name, '독립 리뷰'); assert.equal(session.cwd, await realpath(f.cwd)); assert.equal(received.cwd, session.cwd);
      assert.equal(session.instructions, '근거를 확인합니다.'); assert.ok(session.nativeId);
  for (const role of ['actor', 'coordinator']) {
    const response = await f.admin('/sessions', { provider: 'codex', interface: 'app', cwd: f.cwd, name: role, role, mode: 'read-only' });
    assert.equal(response.status, 201); const created = await response.json();
    assert.equal(created.role, role); assert.equal(created.mode, 'read-only', 'a chosen read-only mode is kept'); assert.ok(created.instructions);
  }
  const defaulted = await f.admin('/sessions', { provider: 'codex', interface: 'app', cwd: f.cwd, name: 'default-mode', role: 'actor' });
  assert.equal(defaulted.status, 201); assert.equal((await defaulted.json()).mode, 'workspace-write', 'the app default is writing');
  const actor = f.store.all('sessions').find(s => s.role === 'actor');
  const run = await f.engine.createRun({ sessionId: actor.id, reviewerId: session.id, goal: 'Review and fix', criteria: [{ type: 'reviewer', label: 'reviewed' }] });
  assert.match(f.engine.prompt(run, 'review'), /파일을 수정하지 마세요/);
  assert.doesNotMatch(f.engine.prompt(run, 'review'), /필요한 파일 수정도 수행/);
  f.engine.adapters.createApp = async () => { throw new Error('앱 연결 실패'); };
  const failed = await f.admin('/sessions', { provider: 'codex', interface: 'app', cwd: f.cwd, name: '실행자' });
  assert.notEqual(failed.status, 201); assert.equal(f.store.all('sessions').length, 4, 'a failed creation leaves nothing behind');
});

test('managed Codex HTTP creation retains the selected route and reconnect only inspects that session', async t => {
  const f = await webFixture(t); const nativeId = id(); let creates = 0, inspections = 0;
  f.engine.adapters.codexManaged = { close() {}, create: async session => {
    creates++; assert.equal(session.connection, 'app-server'); assert.equal(session.role, 'coordinator'); assert.equal(session.name, 'Managed coordinator'); assert.equal(session.cwd, await realpath(f.cwd));
    return { nativeId, connection: 'app-server', state: 'prepared' };
  }, inspect: async session => { inspections++; assert.equal(session.nativeId, nativeId); return { nativeId, state: 'idle' }; } };
  const response = await f.admin('/sessions', { provider: 'codex', interface: 'app', connection: 'app-server', role: 'coordinator', name: 'Managed coordinator', instructions: 'Only this test.', cwd: f.cwd, authMode: 'subscription' });
  assert.equal(response.status, 201); const session = await response.json();
  assert.equal(session.connection, 'app-server'); assert.equal(session.mode, 'workspace-write'); assert.equal(session.appUrl, `codex://threads/${nativeId}`); assert.equal(session.nativeId, nativeId);
  assert.equal((await f.admin(`/sessions/${session.id}/reconnect`, {})).status, 200);
  assert.equal(creates, 1); assert.equal(inspections, 1);
  assert.equal((await f.admin('/sessions', { provider: 'claude', interface: 'app', connection: 'app-server', cwd: f.cwd })).status, 400);
  assert.equal((await f.admin('/sessions', { provider: 'codex', interface: 'app', connection: 'app-server', cwd: f.cwd, authMode: 'api' })).status, 400);
});

test('failed creation preserves identity and diagnostics, refuses duplicate dispatch, and recovers without a new thread', async t => {
  const f = await webFixture(t), nativeId = id(), creationId = id(); let creates = 0, recoveries = 0;
  f.engine.adapters.codexManaged = { close() {}, create: async (session, { onProgress }) => {
    creates++; onProgress({ nativeId, stage: 'preparation/wait' });
    const error = new Error('준비 조회 오류 token=private-test-token'); error.status = 502; throw error;
  }, recoverCreation: async session => { recoveries++; assert.equal(session.nativeId, nativeId); return { nativeId, connection: 'app-server', state: 'prepared' }; } };
  const input = { provider: 'codex', interface: 'app', connection: 'app-server', creationId, name: 'recover me', role: 'actor', instructions: 'private-role-body', cwd: f.cwd };
  const failed = await f.admin('/sessions', input); assert.equal(failed.status, 502); const problem = await failed.json();
  assert.equal(problem.creationId, creationId); assert.equal(problem.nativeId, nativeId); assert.equal(problem.stage, 'preparation/wait'); assert.ok(problem.requestId);
  assert.equal(f.diagnostics[0].requestId, problem.requestId); assert.equal(JSON.stringify(f.diagnostics).includes('private-test-token'), false); assert.equal(JSON.stringify(f.diagnostics).includes('private-role-body'), false);
  assert.equal(f.store.all('sessions').length, 0);
  assert.equal((await f.admin('/sessions', input)).status, 409); assert.equal(creates, 1);
  const recovered = await f.admin('/session-creations/recover', { creationId }); assert.equal(recovered.status, 200); const session = await recovered.json();
  assert.equal(session.nativeId, nativeId); assert.equal(session.role, 'actor'); assert.equal(session.instructions, input.instructions);
  assert.equal(creates, 1); assert.equal(recoveries, 1); assert.equal(f.store.all('sessions').length, 1);
  assert.equal((await f.admin('/sessions', input)).status, 201); assert.equal(creates, 1);
  assert.equal((await f.admin('/session-creations/recover', { creationId })).status, 200); assert.equal(recoveries, 1);
});

test('explicit recovery of a pre-journal creation only registers its known identity once', async t => {
  const f = await webFixture(t), nativeId = id(); let recoveries = 0;
  f.engine.adapters.codexManaged = { close() {}, recoverCreation: async session => { recoveries++; return { nativeId: session.nativeId, connection: 'app-server', state: 'prepared' }; } };
  const input = { nativeId, name: 'original', role: 'actor', instructions: 'original role', cwd: f.cwd };
  const first = await f.admin('/session-creations/recover', input); assert.equal(first.status, 200); const session = await first.json();
  const again = await f.admin('/session-creations/recover', input); assert.equal((await again.json()).id, session.id);
  assert.equal(recoveries, 1); assert.equal(f.store.all('sessions').length, 1);
  assert.equal((await f.admin('/session-creations/recover', { ...input, role: 'reviewer' })).status, 409);
});

test('a verified authentication failure before thread creation can be retried under the same request ID', async t => {
  const f = await webFixture(t), creationId = id(); let calls = 0, starts = 0;
  f.engine.adapters.codexManaged = { close() {}, create: async (session, { onProgress }) => {
    calls++; onProgress({ stage: 'authentication' });
    if (calls === 1) throw Object.assign(new Error('ChatGPT login required'), { status: 401 });
    starts++; return { nativeId: id(), connection: 'app-server', state: 'prepared' };
  } };
  const input = { creationId, provider: 'codex', interface: 'app', connection: 'app-server', name: 'authenticate first', role: 'actor', cwd: f.cwd };
  const failed = await f.admin('/sessions', input); assert.equal(failed.status, 401); assert.equal((await failed.json()).stage, 'authentication');
  assert.equal(starts, 0); assert.equal((await f.admin('/sessions', input)).status, 201); assert.equal(starts, 1);
});

test('idle session edits preserve the native binding and reject stale revisions or immutable fields', async t => {
  const f = await webFixture(t), nativeId = id();
  f.engine.adapters.createApp = async session => Object.assign(session, { nativeId, state: 'idle' });
  let updates = 0;
  f.engine.adapters.updateSession = async (session, changes) => { updates++; assert.equal(session.nativeId, nativeId); assert.equal(changes.role, 'coordinator'); return { state: 'idle' }; };
  const created = await (await f.admin('/sessions', { provider: 'codex', interface: 'app', connection: 'app-server', name: 'original actor', cwd: f.cwd, role: 'actor' })).json();
  const endpoint = `/sessions/${created.id}/edit`;
  const response = await f.admin(endpoint, { name: 'coordinator', role: 'coordinator', instructions: 'New role', revision: 0 });
  assert.equal(response.status, 200); const updated = await response.json();
  for (const field of ['id', 'instance', 'nativeId', 'cwd', 'connection', 'provider', 'authMode', 'mode']) assert.equal(updated[field], created[field]);
  assert.equal(updated.role, 'coordinator'); assert.equal(updated.instructions, 'New role'); assert.equal(updated.revision, 1);
  assert.equal(f.store.all('runs').length, 0); assert.equal(f.store.all('deliveries').length, 0);
  assert.equal((await f.admin(endpoint, { role: 'actor', revision: 0 })).status, 409);
  assert.equal((await f.admin(endpoint, { nativeId: id() })).status, 400);
  assert.equal((await f.admin(endpoint, { role: 'invalid' })).status, 400);
  assert.equal((await f.admin(endpoint, { name: 'with\nnewline' })).status, 400);
  assert.equal(updates, 1);
});

test('session edits are blocked by live, uncertain, queued, and goal-bound work', async t => {
  const f = await webFixture(t);
  f.engine.adapters.createApp = async session => Object.assign(session, { nativeId: id(), state: 'idle' });
  f.engine.adapters.updateSession = async () => { throw new Error('must not reach provider'); };
  const session = await f.engine.createSession({ provider: 'codex', interface: 'app', connection: 'app-server', name: 'busy', cwd: f.cwd });
  const input = { role: 'coordinator' }, endpoint = `/sessions/${session.id}/edit`;
  for (const state of ['working', 'unknown', 'approval_required']) { f.store.put('sessions', { ...session, state }); assert.equal((await f.admin(endpoint, input)).status, 409); }
  f.store.put('sessions', session);
  for (const status of ['queued', 'running', 'uncertain', 'waiting_for_binding']) {
    const delivery = { id: id(), sessionId: session.id, status }; f.store.put('deliveries', delivery);
    assert.equal((await f.admin(endpoint, input)).status, 409); f.store.put('deliveries', { ...delivery, status: 'cancelled' });
  }
  const run = await f.engine.createRun({ sessionId: session.id, goal: 'Bound goal', criteria: [{ type: 'manual', label: 'proof' }], decisionFlow: false });
  assert.equal((await f.admin(endpoint, input)).status, 409); assert.equal(f.engine.session(session.id).role, 'actor');
  f.engine.change(run.id, 'stop');
});

test('an edit locks the binding against reconnect and goal creation until provider validation completes', async t => {
  const f = await webFixture(t); let finish;
  f.engine.adapters.createApp = async session => Object.assign(session, { nativeId: id(), state: 'idle' });
  f.engine.adapters.updateSession = async () => new Promise(resolve => { finish = resolve; });
  const session = await f.engine.createSession({ provider: 'codex', interface: 'app', connection: 'app-server', name: 'locked', cwd: f.cwd });
  const pending = f.engine.updateSession(session.id, { role: 'coordinator' });
  await assert.rejects(f.engine.reconnect(session.id), /수정 중/);
  await assert.rejects(f.engine.createRun({ sessionId: session.id }), /수정 중/);
  finish({ state: 'idle' }); assert.equal((await pending).role, 'coordinator');
});

test('a fixed-system-role provider refuses a cosmetic edit and preserves its connection', async t => {
  const f = await webFixture(t);
  f.engine.adapters.createApp = async session => Object.assign(session, { nativeId: id(), state: 'idle' });
  const session = await f.engine.createSession({ provider: 'claude', interface: 'app', name: 'fixed role', role: 'reviewer', cwd: f.cwd });
  const response = await f.admin(`/sessions/${session.id}/edit`, { role: 'coordinator', instructions: 'new' });
  assert.equal(response.status, 409); assert.match((await response.json()).error, /표시만 바꾸지/);
  const retained = f.engine.session(session.id); assert.equal(retained.role, 'reviewer'); assert.equal(retained.nativeId, session.nativeId); assert.equal(retained.connection, session.connection);
});

test('checking an existing Claude binding never recreates a provider or sends a preparation turn', async t => {
  const f = await webFixture(t); let creates = 0, checks = 0;
  f.engine.adapters.createApp = async session => { creates++; return Object.assign(session, { nativeId: id(), state: 'idle' }); };
  const s = await f.engine.createSession({ provider: 'claude', interface: 'app', name: 'check only', cwd: f.cwd });
  f.store.put('sessions', { ...s, state: 'disconnected' });
  f.engine.adapters.inspectExisting = async session => { checks++; assert.equal(session.nativeId, s.nativeId); return { nativeId: s.nativeId, state: 'idle' }; };
  const response = await f.admin(`/sessions/${s.id}/reconnect`, {}); assert.equal(response.status, 200);
  const reconnected = await response.json(); assert.equal(reconnected.nativeId, s.nativeId); assert.equal(reconnected.role, s.role); assert.equal(reconnected.state, 'idle');
  assert.equal(creates, 1); assert.equal(checks, 1);
});

test('logout prevents an existing browser event stream from receiving later events', async t => {
  const f = await webFixture(t), token = new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const login = await f.request('/bootstrap', { method: 'POST', body: { token }, headers: { Origin: f.web.origin } });
  const cookie = login.headers.get('set-cookie').split(';')[0], { csrf } = await login.json();
  const stream = await f.request('/events', { headers: { Cookie: cookie } }), reader = stream.body.getReader();
  await reader.read();
  assert.equal((await f.request('/logout', { method: 'POST', body: {}, headers: { Cookie: cookie, Origin: f.web.origin, 'X-CSRF-Token': csrf } })).status, 200);
  f.store.event('private.after.logout', { secret: 'must not reach revoked browser' });
  assert.equal((await reader.read()).done, true);
});

test('projects group existing goals without changing execution or evidence and validate membership', async t => {
  const f=await webFixture(t);
  const session=await(await f.admin('/sessions',{provider:'codex',cwd:f.cwd})).json();
  const run=await(await f.admin('/runs',{sessionId:session.id,goal:'existing goal',criteria:[{type:'manual',label:'confirm'}]})).json();
  assert.equal((await f.admin('/projects',{name:'invalid',runIds:[run.id,'missing']})).status,404);
  assert.equal(f.store.all('projects').length,0);
  const response=await f.admin('/projects',{name:'Depth Anything 자체 학습',runIds:[run.id]});
  assert.equal(response.status,201);const project=await response.json();
  assert.deepEqual(f.store.get('runs',run.id),{...run,projectId:project.id});
  const snapshot=await(await f.admin('/state')).json();assert.equal(snapshot.projects[0].id,project.id);assert.equal(f.calls,0);
  const second=await(await f.admin('/sessions',{provider:'codex',cwd:f.cwd})).json();
  f.store.put('runs',{...f.store.get('runs',run.id),startedAt:1});      // 시작한 목표만 프로젝트의 자리를 차지한다
  assert.equal((await f.admin('/runs',{projectId:'missing',sessionId:second.id,goal:'bad',criteria:[{type:'manual',label:'confirm'}]})).status,404);
  assert.equal((await f.admin('/runs',{projectId:project.id,sessionId:second.id,goal:'next',criteria:[{type:'manual',label:'confirm'}]})).status,409,
    'one goal at a time: the project still has a running goal');
  f.store.put('runs',{...f.store.get('runs',run.id),status:'completed'});
  const next=await(await f.admin('/runs',{projectId:project.id,sessionId:second.id,goal:'next',criteria:[{type:'manual',label:'confirm'}]})).json();
  assert.equal(next.projectId,project.id);assert.equal(next.status,'paused');
});

test('project membership persists across database reopen',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'roundtable-project-'));const filename=path.join(dir,'state.sqlite');
  let store=new Store(filename);store.put('projects',{id:'project',name:'학습'});store.put('runs',{id:'goal',projectId:'project',status:'completed'});store.close();
  store=new Store(filename);t.after(()=>store.close());assert.equal(store.get('projects','project').name,'학습');assert.equal(store.get('runs','goal').projectId,'project');
});

test('explicit desktop transfer preserves native identity and changes the registration generation without model work',async t=>{
 const f=await webFixture(t),nativeId=id();f.engine.adapters.createApp=async s=>Object.assign(s,{nativeId,state:'idle'});
 const original=await(await f.admin('/sessions',{provider:'codex',interface:'app',connection:'app-server',cwd:f.cwd,name:'Transfer test',role:'actor'})).json();
 let updates=0;f.engine.adapters.updateSession=async(s,c)=>{updates++;assert.equal(s.nativeId,nativeId);assert.equal(c.connection,'desktop');return{state:'idle'};};
 const response=await f.admin(`/sessions/${original.id}/edit`,{connection:'desktop',role:'coordinator',instructions:'Updated',revision:0});assert.equal(response.status,200);const updated=await response.json();
 for(const k of ['id','nativeId','cwd','provider','authMode','mode'])assert.equal(updated[k],original[k]);
 assert.notEqual(updated.instance,original.instance);assert.equal(updated.connection,'desktop');assert.equal(updated.role,'coordinator');assert.equal(updated.revision,1);assert.equal(updated.appHostId,'local');
 assert.equal(f.store.all('deliveries').length,0);assert.equal(f.store.all('runs').length,0);
 assert.equal((await f.admin(`/sessions/${original.id}/edit`,{connection:'app-server',revision:1})).status,409);assert.equal(updates,1);
});

test('failed desktop transfer preserves the persisted route, generation, role and revision',async t=>{
 const f=await webFixture(t);f.engine.adapters.createApp=async s=>Object.assign(s,{nativeId:id(),state:'idle'});
 const original=await(await f.admin('/sessions',{provider:'codex',interface:'app',connection:'app-server',cwd:f.cwd,name:'Transfer failure',role:'actor'})).json();
 f.engine.adapters.updateSession=async()=>{throw Error('release failed');};
 assert.equal((await f.admin(`/sessions/${original.id}/edit`,{connection:'desktop',role:'coordinator',revision:0})).status,502);
 const {appUrl,...persistedExpected}=original;assert.deepEqual(f.store.get('sessions',original.id),persistedExpected);assert.equal(f.store.all('deliveries').length,0);
});

test('desktop transfer refuses other unresolved managed work before touching the provider',async t=>{
 const f=await webFixture(t);f.engine.adapters.createApp=async s=>Object.assign(s,{nativeId:id(),state:'idle'});
 const first=await f.engine.createSession({provider:'codex',interface:'app',connection:'app-server',cwd:f.cwd,name:'First'});
 const other=await f.engine.createSession({provider:'codex',interface:'app',connection:'app-server',cwd:f.cwd,name:'Other'});
 f.engine.adapters.updateSession=async()=>{throw Error('provider must not be touched');};
 f.store.put('deliveries',{id:id(),sessionId:other.id,status:'uncertain'});
 await assert.rejects(f.engine.updateSession(first.id,{connection:'desktop'}),/결과를 모르는 요청/);
 assert.equal(f.store.get('sessions',first.id).connection,'app-server');assert.equal(f.engine.switchingConnection,false);
});


test('reservation hub settings stay local and authenticated; observation-style browser access cannot become an agent reservation',async t=>{
  const f=await webFixture(t);
  const resources=new TaskResourceController({store:f.store,nodeId:'api-test-node',inventory:async()=>({resources:[{localId:'virtual-cpu',kind:'cpu',name:'Virtual CPU metadata',details:{cores:1}}],observations:{gpuInventory:'unavailable'}})});
  await resources.initialize();f.engine.resources=resources;
  assert.equal((await f.request('/resources/config',{method:'POST',body:{enabled:true,hostNodeId:'api-test-node'}})).status,401);
  const bootstrap=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const login=await f.request('/bootstrap',{method:'POST',body:{token:bootstrap},headers:{Origin:f.web.origin}}),cookie=login.headers.get('set-cookie').split(';')[0],{csrf}=await login.json();
  assert.equal((await f.request('/resources/config',{method:'POST',body:{enabled:true,hostNodeId:'api-test-node'},headers:{Origin:f.web.origin,Cookie:cookie}})).status,403);
  const saved=await f.request('/resources/config',{method:'POST',body:{enabled:true,hostNodeId:'api-test-node'},headers:{Origin:f.web.origin,Cookie:cookie,'X-CSRF-Token':csrf}});
  assert.equal(saved.status,200);assert.equal((await saved.json()).phase,'local-ready');
  const session=await(await f.admin('/sessions',{provider:'codex',cwd:f.cwd})).json();
  const goal=await(await f.admin('/runs',{sessionId:session.id,goal:'Old client request',criteria:[{type:'manual',label:'Human check'}]})).json();
  assert.equal(goal.requiresReservation,true);assert.equal(goal.status,'paused');
  assert.equal((await f.admin('/resources/reserve',{actor:{kind:'agent',nodeId:'spoofed',sessionId:session.id}})).status,404);
  assert.equal(f.calls,0);assert.equal(resources.scheduler.snapshot().reservations.length,0);
});


test('runtime context refresh is admin-only and wakes passive collection without creating a new delivery',async t=>{
  let refreshes=0;
  const f=await webFixture(t,{refreshRuntime:async input=>{refreshes++;assert.equal(input.CODEX_THREAD_ID,'test-current-thread');return{canRefresh:true,available:true,generation:1,verifiedAt:1};}});
  const bootstrap=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const login=await f.request('/bootstrap',{method:'POST',body:{token:bootstrap},headers:{Origin:f.web.origin}}),cookie=login.headers.get('set-cookie').split(';')[0],{csrf}=await login.json();
  assert.equal((await f.request('/runtime-context',{method:'POST',body:{CODEX_THREAD_ID:'test-current-thread'},headers:{Origin:f.web.origin,Cookie:cookie,'X-CSRF-Token':csrf}})).status,403);
  assert.equal(refreshes,0);
  const changed=await f.admin('/runtime-context',{CODEX_THREAD_ID:'test-current-thread'});assert.equal(changed.status,200);assert.equal((await changed.json()).generation,1);
  assert.equal(refreshes,1);assert.equal(f.store.all('deliveries').length,0);assert.equal(f.calls,0);assert.ok(f.store.events().some(e=>e.kind==='runtime.context_updated'));
});

test('attaching an explicitly chosen existing native session verifies cwd and idle state with no creation or send',async t=>{
 const f=await webFixture(t),nativeId=id();let inspections=0,creates=0;
 f.engine.adapters.createApp=async()=>{creates++;throw new Error('must not create');};
 f.engine.adapters.inspectExisting=async(s,options)=>{inspections++;assert.equal(options.requireCwd,true);return{nativeId:s.nativeId,cwd:s.cwd,state:'idle',appHostId:'local'};};
 const input={provider:'codex',interface:'app',connection:'desktop',nativeId,cwd:await realpath(f.cwd),mode:'read-only',role:'actor',name:'Existing dedicated fixture'};
 let response=await f.admin('/sessions/attach',input);assert.equal(response.status,200);const attached=await response.json();assert.equal(attached.nativeId,nativeId);assert.equal(attached.cwd,input.cwd);assert.equal(attached.connection,'desktop');assert.equal(attached.mode,'read-only');
 response=await f.admin('/sessions/attach',input);assert.equal(response.status,200);assert.equal((await response.json()).id,attached.id);assert.equal(f.store.all('sessions').length,1);
 assert.equal((await f.admin('/sessions/attach',{...input,role:'reviewer'})).status,409);assert.equal(f.engine.session(attached.id).role,'actor');
 f.engine.adapters.inspectExisting=async s=>({nativeId:s.nativeId,cwd:'unverified-folder',state:'idle'});
 assert.equal((await f.admin('/sessions/attach',{...input,nativeId:id()})).status,409);assert.equal(f.store.all('sessions').length,1);assert.equal(creates,0);assert.equal(f.calls,0);assert.ok(inspections>=2);
});

test('diagnosis and dedicated connection test require admin; mailbox registration status expires and succeeds',async t=>{
  const f=await webFixture(t);f.engine.adapters.diagnose=async input=>({provider:input.provider,canTest:false,modelCalls:0,checks:[{id:'trust',status:'blocked',detail:'untrusted'}]});
  assert.equal((await f.request('/diagnose',{method:'POST',body:{provider:'claude',cwd:f.cwd}})).status,401);
  assert.equal((await f.admin('/diagnose',{provider:'claude',cwd:f.cwd})).status,200);assert.equal(f.calls,0);
  const s=await(await f.admin('/sessions',{provider:'claude',cwd:f.cwd})).json();assert.equal((await f.admin(`/sessions/${s.id}/test`,{})).status,202);await Promise.all([...f.engine.running.values()].map(j=>j.promise));assert.equal(f.calls,0);assert.equal(f.engine.session(s.id).connectionTest.status,'blocked');
  const mailbox=await(await f.admin('/mailbox',{provider:'claude',cwd:f.cwd})).json();let state=await(await f.admin('/state')).json();assert.equal(state.sessions.find(s=>s.id===mailbox.session.id).registration.status,'waiting');assert.ok(!JSON.stringify(state).includes(mailbox.code));
  const invite=f.store.all('invites').at(-1);invite.expiresAt=Date.now()-1;f.store.put('invites',invite);state=await(await f.admin('/state')).json();assert.equal(state.sessions.find(s=>s.id===mailbox.session.id).registration.status,'expired');
  const fresh=await(await f.admin(`/sessions/${mailbox.session.id}/invite`,{})).json();assert.equal(fresh.sessionId,mailbox.session.id);assert.equal(fresh.cwd,mailbox.session.cwd);assert.equal(fresh.provider,'claude');assert.equal((await f.request('/register',{method:'POST',body:{code:fresh.code,provider:'gemini',nativeId:id(),cwd:f.cwd}})).status,400);await f.request('/register',{method:'POST',body:{code:fresh.code,nativeId:id(),cwd:f.cwd}});state=await(await f.admin('/state')).json();assert.equal(state.sessions.find(s=>s.id===mailbox.session.id).registration.status,'registered');
});

test('project pause and resume are admin/CSRF-protected API actions that report per-goal outcomes and expose pause state',async t=>{
  const f=await webFixture(t),token=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const session=await(await f.admin('/sessions',{provider:'codex',cwd:f.cwd,mode:'read-only'})).json();
  const project=await(await f.admin('/projects',{name:'Pause API'})).json();
  const run=await(await f.admin('/runs',{projectId:project.id,sessionId:session.id,goal:'pause api goal',criteria:[{type:'manual',label:'confirm'}]})).json();
  assert.equal((await f.request(`/projects/${project.id}/pause`,{method:'POST',body:{}})).status,401);
  const login=await f.request('/bootstrap',{method:'POST',body:{token},headers:{Origin:f.web.origin}}),cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await f.request(`/projects/${project.id}/pause`,{method:'POST',body:{},headers:{Cookie:cookie,Origin:f.web.origin}})).status,403,'browser sessions need the CSRF token');
  assert.equal((await f.admin('/projects/missing/pause',{})).status,404);assert.equal((await f.admin('/projects/missing/resume',{})).status,404);
  assert.equal((await f.admin(`/projects/${project.id}/pause`,{})).status,409,'nothing is running yet');
  await f.admin(`/runs/${run.id}/resume`,{});await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const paused=await f.admin(`/projects/${project.id}/pause`,{});assert.equal(paused.status,200);
  const body=await paused.json();assert.equal(body.projectId,project.id);assert.ok(['paused','pausing'].includes(body.results[0].outcome));
  const state=await(await f.admin('/state')).json();assert.ok(state.pauses[run.id]);assert.equal(state.pauses[run.id].pauseId,body.pauseId);assert.equal(state.runs.find(r=>r.id===run.id).projectPause.id,body.pauseId);
  assert.equal((await f.admin(`/runs/${run.id}/pause`,{})).status,state.runs.find(r=>r.id===run.id).status==='pausing'?409:200);
  await f.engine.tick();
  const resumed=await f.admin(`/projects/${project.id}/resume`,{});assert.equal(resumed.status,200);assert.equal((await resumed.json()).results[0].outcome,'resumed');
  assert.equal((await f.admin(`/projects/${project.id}/resume`,{})).status,409,'nothing left to resume');
  const view=await fetch(`${f.web.origin}/views/render-project.js`);assert.equal(view.status,200);assert.match(view.headers.get('content-type'),/javascript/);
});

test('project journal preserves edits, rejects stale writers, and exposes handoff without starting work', async t => {
  const f = await webFixture(t);
  const project = await (await f.admin('/projects', {name:'journal'})).json();
  const other = await (await f.admin('/projects', {name:'other'})).json();
  const endpoint = `/projects/${project.id}/journal`;
  assert.equal((await f.request(endpoint)).status, 401);
  const entry = await (await f.admin(endpoint, {title:'handoff',notes:'executor stopped; next: review',status:'paused'})).json();
  const edited = await (await f.admin(endpoint, {revision:entry.revision,notes:'review done; wait for user'})).json();
  assert.equal((await f.admin(endpoint, {revision:entry.revision,notes:'stale overwrite'})).status, 409);
  assert.equal((await f.admin(`/projects/${other.id}/journal/${entry.id}`, {revision:edited.revision,notes:'wrong project'})).status, 404);
  assert.equal((await f.admin(endpoint, {revision:edited.revision,notes:123})).status, 400);
  const history = await (await f.admin(endpoint+'?history')).json();
  assert.deepEqual(history.map(h=>h.entry.notes), ['executor stopped; next: review','review done; wait for user']);
  const snapshot = await (await f.admin('/state')).json();
  assert.equal(snapshot.journal.find(e=>e.id===entry.id).notes, 'review done; wait for user');
  assert.equal('journal_history' in snapshot, false);
  const handoff = await (await f.admin(`/projects/${project.id}/handoff`)).json();
  assert.equal(handoff.journal[0].notes, 'review done; wait for user');
  assert.equal(f.calls, 0);
});

test('timetable API: the host device writes, a participant device only reads, and every write is authenticated',async t=>{
  const f=await webFixture(t),MIN=60000,now=Date.now();
  const resources=new TaskResourceController({store:f.store,nodeId:'host-node',inventory:async()=>({resources:[{localId:'cpu',kind:'cpu',name:'CPU',details:{cores:2}}],observations:{}})});
  await resources.initialize();resources.configure({enabled:true,hostNodeId:'host-node'});f.engine.resources=resources;
  const gpu=resources.scheduler.register({kind:'agent',nodeId:'wsl-node',sessionId:'native-wsl'},{localId:'GPU-3080',kind:'gpu',name:'RTX 3080 Laptop',details:{memoryBytes:17179869184}});
  const bootstrap=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const login=await f.request('/bootstrap',{method:'POST',body:{token:bootstrap},headers:{Origin:f.web.origin}}),cookie=login.headers.get('set-cookie').split(';')[0],{csrf}=await login.json();
  assert.equal((await f.request('/timetable')).status,401);
  assert.equal((await f.request('/timetable/blocks',{method:'POST',body:{},headers:{Cookie:cookie,Origin:f.web.origin}})).status,403,'browser writes need the CSRF token');
  let view=await(await f.admin('/timetable')).json();assert.equal(view.role,'host');assert.equal(view.readOnly,false);assert.deepEqual(view.hardware,[],'nothing is shared yet');
  const block={resourceId:gpu.id,startAt:now+30*MIN,endAt:now+90*MIN,purpose:'Manual training window'};
  assert.equal((await f.admin('/timetable/blocks',block)).status,404,'unshared hardware cannot be scheduled');
  const shared=await(await f.admin('/shared-hardware',{resourceId:gpu.id,shared:true})).json();assert.equal(shared.shared,true);
  let created=await f.admin('/timetable/blocks',block);assert.equal(created.status,201);const made=await created.json();assert.equal(made.block.phase,'scheduled');assert.deepEqual(made.warnings,[]);
  assert.equal((await f.admin('/timetable/blocks',{...block,startAt:now+60*MIN})).status,409,'overlapping manual blocks are refused');
  assert.equal((await f.admin('/timetable/blocks',{...block,startAt:now-MIN})).status,400,'a past start is refused');
  view=await(await f.admin('/timetable')).json();assert.equal(view.hardware.length,1);assert.equal(view.hardware[0].name,'RTX 3080 Laptop');assert.equal(view.hardware[0].status,'online');assert.equal(view.hardware[0].entries[0].purpose,'Manual training window');
  assert.equal((await f.admin(`/timetable/blocks/${made.block.id}/release`,{})).status,409,'not started yet');
  assert.equal((await f.admin('/timetable/settings',{memoryBytes:2*1073741824})).status,200);assert.equal((await f.admin('/timetable/settings',{utilizationPercent:500})).status,400);
  const list=await(await f.admin('/shared-hardware')).json();assert.equal(list.hardware.length,1);assert.ok(list.candidates.some(c=>c.localId==='GPU-3080'&&c.shared));
  const reset=await f.admin('/timetable/baseline',{});
  assert.equal(reset.status,200);
  assert.deepEqual((await reset.json()).reset,[gpu.id]);
  assert.equal((await f.admin('/timetable/baseline',{resourceId:'missing'})).status,404);
  assert.equal((await f.admin(`/timetable/blocks/${made.block.id}/cancel`,{})).status,200);
  assert.equal((await f.admin('/timetable/nope',{})).status,404);
  // The same server now acts as a participant device: it keeps showing the table but cannot change it.
  resources.store.put('meta',{id:'task-resource-config',enabled:true,hostNodeId:'another-host'});
  view=await(await f.admin('/timetable')).json();assert.equal(view.role,'participant');assert.equal(view.readOnly,true);assert.equal(view.hardware.length,1);
  assert.equal((await f.admin('/timetable/blocks',block)).status,403);assert.equal((await f.admin(`/timetable/blocks/${made.block.id}/cancel`,{})).status,403);
  assert.equal((await f.admin('/shared-hardware',{resourceId:gpu.id,shared:false})).status,403);
  assert.equal((await f.admin('/timetable/settings',{memoryBytes:1})).status,403);
  assert.equal((await f.admin('/timetable/baseline',{})).status,403);
  assert.equal((await f.request('/timetable',{headers:{Cookie:cookie}})).status,200,'a logged-in browser can read');
});
test('the user return button route: host-only, CSRF-protected, only for an in-use promise-based reservation that is waiting for confirmation',async t=>{
  const f=await webFixture(t),MIN=60000,GIB=1073741824;let skew=0;const now=()=>Date.now()+skew;
  const resources=new TaskResourceController({store:f.store,nodeId:'host-node',now,inventory:async()=>({resources:[{localId:'cpu',kind:'cpu',name:'CPU',details:{cores:2}}],observations:{}})});
  await resources.initialize();resources.configure({enabled:true,hostNodeId:'host-node'});f.engine.resources=resources;
  const agent={kind:'agent',nodeId:'host-node',sessionId:'native-agent'};
  const gpu=resources.scheduler.register({kind:'agent',nodeId:'wsl-node',sessionId:'native-wsl'},{localId:'GPU-3080',kind:'gpu',name:'RTX 3080 Laptop',details:{memoryBytes:16*GIB}});
  resources.sharedHardware.share(gpu.id,true,'Mac');
  const reserved=resources.scheduler.reserve(agent,{requestId:'honor-1',resourceId:gpu.id,taskId:'honor-1',purpose:'training',startAt:now(),durationMs:30*MIN,mode:'honor'});
  resources.scheduler.start(agent,reserved.id,'exec-honor-1');resources.scheduler.honorEvent(agent,reserved.id,'started');
  const bootstrap=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const login=await f.request('/bootstrap',{method:'POST',body:{token:bootstrap},headers:{Origin:f.web.origin}}),cookie=login.headers.get('set-cookie').split(';')[0],{csrf}=await login.json();
  const path=`/timetable/reservations/${reserved.id}/release`;
  assert.equal((await f.request(path,{method:'POST',body:{},headers:{Origin:f.web.origin}})).status,401,'authentication is required');
  assert.equal((await f.request(path,{method:'POST',body:{},headers:{Cookie:cookie,Origin:f.web.origin}})).status,403,'a browser needs the CSRF token');
  assert.equal((await f.admin('/timetable/reservations/missing/release',{})).status,404);
  assert.ok((await f.admin(path,{})).status>=400,'a reservation that is simply in use cannot be released by the user');
  resources.scheduler.honorEvent(agent,reserved.id,'finish_reported');skew=35*MIN;resources.scheduler.tick();
  assert.equal(resources.scheduler.snapshot().reservations.find(r=>r.id===reserved.id).honor.state,'unconfirmed');
  const released=await f.request(path,{method:'POST',body:{},headers:{Cookie:cookie,Origin:f.web.origin,'X-CSRF-Token':csrf}});assert.equal(released.status,200);
  const body=await released.json();assert.equal(body.status,'completed');assert.equal(body.honor.releasedBy,'user');
  resources.store.put('meta',{id:'task-resource-config',enabled:true,hostNodeId:'another-host'});
  assert.equal((await f.admin(path,{})).status,403,'a participant device cannot return anything');
});
test('API shape: the top-level keys of the state, timetable, external and handoff responses stay fixed (keys only, not values)',async t=>{
  const f=await webFixture(t),keys=async endpoint=>Object.keys(await(await f.admin(endpoint)).json()).sort();
  const resources=new TaskResourceController({store:f.store,nodeId:'host-node',inventory:async()=>({resources:[{localId:'cpu',kind:'cpu',name:'CPU',details:{cores:2}}],observations:{}})});
  await resources.initialize();resources.configure({enabled:true,hostNodeId:'host-node'});f.engine.resources=resources;
  const session=await(await f.admin('/sessions',{provider:'codex',cwd:f.cwd,mode:'read-only'})).json(),project=await(await f.admin('/projects',{name:'Shape project'})).json();
  await f.admin('/runs',{sessionId:session.id,projectId:project.id,goal:'shape',criteria:[{type:'file',label:'exists',path:'proof.txt'}]});
  assert.deepEqual(await keys('/state'),['adapters','archivedSessions','capacity','cursor','decisionSnapshot','defaultCwd','deliveries','disabledProviders','events','helperPath','home','journal','journalStorage','lastStop','lifecycle',
    'observation','pauses','platform','progress','projects','resourceHost','resources','runInfo','runs','runtimeContext','sessions'],'/api/state');
  assert.deepEqual(await keys('/timetable'),['hardware','now','readOnly','role','settings'],'/api/timetable');
  assert.deepEqual(await keys('/external'),['cloudflared','configError','enabled','locks','login','recent'],'/api/external without the external-access module');
  assert.deepEqual(await keys(`/projects/${project.id}/handoff`),['deliveries','historyDirectory','journal','pauseCheckpoints','project','runs','sessions'],'/api/projects/:id/handoff');
});
test('screen files: the page and public/*.js|css modules are served, nothing else (no parent paths, no source files)',async t=>{
  const f=await webFixture(t),get=async path=>fetch(`${f.web.origin}${path}`);
  const page=await get('/');assert.equal(page.status,200);assert.match(page.headers.get('content-type'),/text\/html/);
  for(const file of ['/app.js','/ui.js','/style.css','/views/render-project.js'])assert.equal((await get(file)).status,200,file);
  assert.match((await get('/ui.js')).headers.get('content-type'),/text\/javascript/);assert.match((await get('/style.css')).headers.get('content-type'),/text\/css/);
  for(const file of ['/src/server.js','/server.js','/../src/server.js','/%2e%2e/src/server.js','/dashboard/app.js','/dashboard/index.html','/index.html','/nope.js','/app.js.map','/package.json'])assert.equal((await get(file)).status,404,file);
  assert.equal((await fetch(`${f.web.origin}/app.js`,{method:'POST'})).status,404);
});


test('the saved certificate and private key paths (never their contents) are shown on the device itself and refused on the public origin',async t=>{
  const { PeerObserver } = await import('../src/devices/observation.js');
  const observerStore=new Store(),observer=new PeerObserver(observerStore);
  observer.listenerConfig={enabled:true,certPath:'/keys/obs-cert.pem',keyPath:'/keys/obs-key.pem',host:'127.0.0.1',port:4318};
  const resourceHost={config:{certPath:'/keys/res-cert.pem',keyPath:'/keys/res-key.pem',credentialsPath:'/keys/creds.json',host:'127.0.0.1',port:4320},status:()=>null};
  const f=await webFixture(t,{observer,resourceHost});
  t.after(async()=>{await observer.close();observerStore.close();});
  const response=await f.admin('/network/paths');assert.equal(response.status,200);
  const paths=await response.json();
  assert.deepEqual(paths,{observation:{certPath:'/keys/obs-cert.pem',keyPath:'/keys/obs-key.pem'},reservation:{certPath:'/keys/res-cert.pem',keyPath:'/keys/res-key.pem'}});
  assert.equal(JSON.stringify(paths).includes('creds.json'),false,'only the certificate and key paths, not the credentials file');
  assert.equal((await f.request('/network/paths')).status,401,'unauthenticated requests are refused');
});

test('agent detection and one-click creation are admin API calls that use the prepared checks and never call a model', async t => {
  const f = await webFixture(t);
  const checks = [{ id: 'installed', status: 'ready', detail: '9.9' }, { id: 'cwd', status: 'ready' }, { id: 'login', status: 'ready' }];
  const asked = [];
  f.engine.adapters.diagnose = async input => { asked.push(input.provider); return { checks }; };
  assert.equal((await f.request('/agents/detect')).status, 401, 'detection needs the admin token or a login');
  const detect = await (await f.admin('/agents/detect')).json();
  const rows = detect.agents.map(a => [a.provider, a.state, a.usable, a.version]);
  assert.deepEqual(rows, [['codex', 'ready', true, '9.9'], ['claude', 'ready', true, '9.9'], ['antigravity', 'disabled', false, '9.9']]);      // 기본은 꺼짐
  assert.ok(Number.isFinite(detect.checkedAt));
  await f.admin('/agents/detect');
  assert.equal(asked.length, 3, 'the second call comes from the 30 second cache');
  await f.admin('/agents/detect?refresh=1');
  assert.equal(asked.length, 6);
  const created = await f.admin('/agents/quick', { provider: 'claude', role: 'reviewer' });
  assert.equal(created.status, 201);
  const session = await created.json();
  assert.deepEqual([session.provider, session.role, session.mode, session.cwd], ['claude', 'reviewer', 'read-only', await realpath(f.cwd)]);
  assert.equal(f.calls, 0, 'creation did not deliver any request to a model');
  assert.equal((await f.admin('/agents/quick', { provider: 'nope' })).status, 400);
});

test('POST /api/join/discover returns the participant\'s discovery result (administrator only here, blocked on the public origin elsewhere)',async t=>{
  let asked=0;
  const found=[{address:'10.0.0.5',port:4321,name:'작업실 Mac',fingerprint8:'abcd1234',source:'lan'}];
  const join={host:{status:()=>({requests:[],devices:[]})},client:{status:async()=>({phase:'idle'}),discover:async()=>{asked++;return{found};}}};
  const f=await webFixture(t,{join});
  const response=await f.admin('/join/discover',{});
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).found.map(x=>x.address),['10.0.0.5']);
  assert.equal(asked,1);
  assert.equal((await f.request('/join/discover',{method:'POST',body:{}})).status>=400,true,'no credentials, no discovery');
});

test('POST /api/join/reconnect goes through the same serialized retry as the decision button and the timer',async t=>{
  const calls=[];
  const client={status:async()=>({phase:'joined'}),retryNow:async()=>{calls.push('retryNow');return{phase:'joined'};},
    reconnectObservation:async()=>{calls.push('direct');return{phase:'joined'};}};
  const join={host:{status:()=>({requests:[],devices:[]})},client};
  const f=await webFixture(t,{join});
  const response=await f.admin('/join/reconnect',{});
  assert.equal(response.status,200);
  assert.deepEqual(calls,['retryNow'],'never the unguarded observation reconnect');
});

test('a failing session-origin backfill does not stop the server: it starts, answers, reports a diagnostic, retries next start, '
  + 'and closes its port', async t => {
  const store = new Store(), engine = new Engine(store);
  const real = store.put.bind(store);
  store.put = (table, object) => {
    if (table === 'meta' && object.id === 'migration:created-for-1') throw new Error('SQLITE_BUSY: database is locked');
    return real(table, object);
  };
  const diagnostics = [];
  const web = await startServer({ store, engine, port: 0, onDiagnostic: value => diagnostics.push(value) });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const state = await fetch(`${web.origin}/api/state`, { headers: { Authorization: `Bearer ${web.adminToken}` } });
  assert.equal(state.status, 200, 'the server is up');
  assert.deepEqual(diagnostics.filter(d => d.event === 'backfill.failed').map(d => /SQLITE_BUSY/.test(d.message)), [true], 'one diagnostic, no throw');
  assert.equal(store.get('meta', 'migration:created-for-1'), null, 'no marker: it is tried again at the next start');
  store.put = real;
  assert.equal(engine.backfillSessionOrigins().skipped, false, 'and it works then');
  await web.close();
  await assert.rejects(fetch(`${web.origin}/api/state`), 'the port is closed after close');
});

test('a leftover approval file that cannot be removed does not stop the server: it starts, reports one diagnostic, and closes its port', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-sweep-'));
  const store = new Store(), engine = new Engine(store);
  engine.dataDir = dataDir;
  const { mkdir: makeDir, writeFile: write } = await import('node:fs/promises');
  await makeDir(path.join(dataDir, 'agent-approvals', 'a-folder-where-a-file-should-be'), { recursive: true });      // rm이 EISDIR로 실패한다
  await write(path.join(dataDir, 'agent-approvals', 'leftover.json'), '{}');
  const diagnostics = [];
  const web = await startServer({ store, engine, port: 0, onDiagnostic: value => diagnostics.push(value) });
  t.after(async () => { await engine.shutdown(); store.close(); });
  assert.equal((await fetch(`${web.origin}/api/state`, { headers: { Authorization: `Bearer ${web.adminToken}` } })).status, 200, 'the server is up');
  assert.deepEqual(diagnostics.filter(d => d.event === 'approvals.sweep_failed').length, 1, 'one diagnostic');
  const { readdir } = await import('node:fs/promises');
  const rest = await readdir(path.join(dataDir, 'agent-approvals'));
  assert.deepEqual(rest, ['a-folder-where-a-file-should-be'], 'the file that could be removed was removed, the rest stays');
  await web.close();
  await assert.rejects(fetch(`${web.origin}/api/state`), 'the port is closed after close');
});

test('the start line written to a file or pipe (server.log) masks the login token; the open command still prints the full link', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-logmask-'));
  const env = { ...process.env, ROUNDTABLE_DATA_DIR: dataDir, ROUNDTABLE_PORT: '0', ROUNDTABLE_ENV_FILE: path.join(dataDir, 'none.env') };
  delete env.CODEX_APP_TOOLS_PIPE_PATH; delete env.CODEX_THREAD_ID; delete env.CODEX_SESSION_ID;
  const child = spawn(process.execPath, ['src/cli.js', 'serve', '--no-open'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  for (const deadline = Date.now() + 20000; Date.now() < deadline && !/종료:/.test(stdout);) await new Promise(resolve => setTimeout(resolve, 30));
  assert.match(stdout, /로그인\(5분·1회\): http:\/\/127\.0\.0\.1:\d+\/#bootstrap=\*\*\*\*/, stdout);
  assert.equal(/#bootstrap=[A-Za-z0-9_-]{16,}/.test(stdout), false, 'no token in what a log file would hold');
  const opened = spawnSync(process.execPath, ['src/cli.js', 'open'], { env: { ...env, ROUNDTABLE_NO_OPEN: '1' }, encoding: 'utf8' });
  assert.match(opened.stdout, /#bootstrap=[A-Za-z0-9_-]{16,}/, 'the open command prints the whole one-time link');
});

test('the browser is never opened by tests or automation: `open` and `serve` call the opener zero times under ROUNDTABLE_NO_OPEN or node --test, and ' +
  'still call it when allowed', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-noopen-'));
  const bin = path.join(dataDir, 'bin'), log = path.join(dataDir, 'opened.log');
  const { mkdir: makeDir, writeFile: write, chmod: mode, readFile: read } = await import('node:fs/promises');
  await makeDir(bin);
  for (const name of ['open', 'xdg-open']) {      // 브라우저 열기 스텁: 호출을 기록만 한다(실제 브라우저는 열리지 않는다)
    await write(path.join(bin, name), `#!/bin/bash\necho "$1" >> "${log}"\n`);
    await mode(path.join(bin, name), 0o755);
  }
  const base = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ROUNDTABLE_DATA_DIR: dataDir, ROUNDTABLE_PORT: '0',
    ROUNDTABLE_ENV_FILE: path.join(dataDir, 'none.env') };
  for (const key of ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'ROUNDTABLE_NO_OPEN', 'NODE_TEST_CONTEXT']) delete base[key];
  const child = spawn(process.execPath, ['src/cli.js', 'serve', '--no-open'], { env: base, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  const connectionFile = path.join(dataDir, 'connection.json');
  for (const deadline = Date.now() + 20000; Date.now() < deadline;) {
    if (await read(connectionFile, 'utf8').then(() => true, () => false)) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  const opens = async () => (await read(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  for (const guard of [{ ROUNDTABLE_NO_OPEN: '1' }, { NODE_TEST_CONTEXT: 'child-v8' }]) {
    const result = spawnSync(process.execPath, ['src/cli.js', 'open'], { env: { ...base, ...guard }, encoding: 'utf8' });
    assert.match(result.stdout, /#bootstrap=/, 'the link is still printed');
    assert.equal(await opens(), 0, `the opener was not called with ${Object.keys(guard)[0]}`);
  }
  spawnSync(process.execPath, ['src/cli.js', 'open'], { env: base, encoding: 'utf8' });
  for (let waited = 0; await opens() < 1 && waited < 3000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));      // 열기는 떼어 낸 프로세스다
  assert.equal(await opens(), 1, 'allowed, the opener is called once (the guard is the only thing that stops it)');
});

test('manual report is admin-registered, snapshot-bound and read separately before an approval', async t => {
  const f=await webFixture(t), project=f.engine.createProject({name:'P'}), session=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  const run=await f.engine.createRun({sessionId:session.id,projectId:project.id,goal:'검토',decisionFlow:false,criteria:[{type:'manual',label:'확인'}]});
  f.engine.change(run.id,'resume');await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const current=f.engine.run(run.id), criterionId=current.criteria[0].id, seen=current.lastDeliveryId;
  const report={version:current.version,deliveryId:seen,summary:'요약',text:'본문 /Users/private/path.txt'};
  report.sourceHash=hash(report.text);
  assert.equal((await f.request(`/runs/${run.id}/manual-report`,{method:'POST',body:report})).status,401);
  assert.equal((await f.admin(`/runs/${run.id}/manual-report`,{...report,version:current.version+1})).status,409);
  assert.equal((await f.admin(`/runs/${run.id}/manual-report`,{...report,sourceHash:'a'.repeat(64)})).status,409);
  assert.equal((await f.admin(`/runs/${run.id}/manual-report`,report)).status,201);
  const bootstrap=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const login=await f.request('/bootstrap',{method:'POST',body:{token:bootstrap},headers:{Origin:f.web.origin}});
  const cookie=login.headers.get('set-cookie').split(';')[0], csrf=(await login.json()).csrf;
  assert.equal((await f.request(`/runs/${run.id}/manual-report`,{headers:{Cookie:cookie}})).status,200);
  assert.equal((await f.request(`/runs/${run.id}/manual-report`,{method:'POST',body:report,headers:{Cookie:cookie,Origin:f.web.origin,'X-CSRF-Token':csrf}})).status,403);
  const metadata=await(await f.admin(`/runs/${run.id}/manual-report`)).json();
  assert.equal(metadata.report.summary,'요약');assert.equal(metadata.report.text,undefined);
  for (const endpoint of ['/state','/state/summary']) {
    const snapshot=JSON.stringify(await(await f.admin(endpoint)).json());
    assert.equal(snapshot.includes('본문 /Users/private/path.txt'),false);
    assert.equal(snapshot.includes('본문 [경로 가림]'),false);
  }
  const full=await(await f.admin(`/runs/${run.id}/manual-report/full`)).json();
  assert.match(full.report.text,/\[경로 가림\]/);assert.doesNotMatch(full.report.text,/\/Users\/private/);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{criterionId,passed:true,seen})).status,409);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{criterionId,passed:true,seen,reportHash:'b'.repeat(64)})).status,409);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{criterionId,passed:true,seen,reportHash:metadata.report.hash})).status,200);
  assert.equal(f.calls,1);
});

test('relay-enabled manual approval also binds the currently registered report', async t => {
  const f=await webFixture(t),project=f.engine.createProject({name:'P'}),session=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  const grantId=id(); f.store.put('meta',{id:'decision-grant:'+grantId,kind:'decision-grant',projectId:project.id,
    revokedAt:null,expiresAt:Date.now()+60000,scopes:['result:review','result:confirm']});
  const run=await f.engine.createRun({sessionId:session.id,projectId:project.id,goal:'검토',decisionFlow:false,criteria:[{type:'manual',label:'확인'}]});
  f.engine.change(run.id,'resume'); await f.engine.tick(); await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const current=f.engine.run(run.id), criterionId=current.criteria[0].id, seen=current.lastDeliveryId;
  const before=await(await f.admin(`/relay/manual-version?runId=${run.id}&criterionId=${criterionId}`)).json();
  const text='보고서 본문', report={version:current.version,deliveryId:seen,sourceHash:hash(text),summary:'요약',text};
  assert.equal((await f.admin(`/runs/${run.id}/manual-report`,report)).status,201);
  const after=await(await f.admin(`/relay/manual-version?runId=${run.id}&criterionId=${criterionId}`)).json();
  assert.notEqual(after.decisionVersion,before.decisionVersion);
  const base={criterionId,passed:true,seen,decisionVersion:after.decisionVersion};
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{...base,decisionVersion:before.decisionVersion})).status,409);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,base)).status,409);
  const metadata=await(await f.admin(`/runs/${run.id}/manual-report`)).json();
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{...base,reportHash:metadata.report.hash})).status,200);
});

test('deleting a run or project also removes its registered report snapshots', async t => {
  for (const target of ['run','project']) {
    const f=await webFixture(t),project=f.engine.createProject({name:'P'}),session=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
    const run=await f.engine.createRun({sessionId:session.id,projectId:project.id,goal:'검토',decisionFlow:false,criteria:[{type:'manual',label:'확인'}]});
    f.engine.change(run.id,'resume');await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
    const current=f.engine.run(run.id), text='삭제 대상 보고서';
    assert.equal((await f.admin(`/runs/${run.id}/manual-report`,{version:current.version,deliveryId:current.lastDeliveryId,sourceHash:hash(text),summary:'요약',text})).status,201);
    assert.equal(f.store.all('meta').filter(x=>x.kind==='manual-report').length,1);
    if(target==='run') await f.engine.deleteRun(run.id); else await f.engine.deleteProject(project.id);
    assert.equal(f.store.all('meta').filter(x=>x.kind==='manual-report').length,0);
  }
});

test('manual decision reads only approved verified current files and rejects stale or changed file approvals', async t => {
  const f=await webFixture(t), project=f.engine.createProject({name:'P'}), other=f.engine.createProject({name:'Other'});
  const session=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  const text='결과 내용 /tmp/private.txt'; await writeFile(path.join(f.cwd,'result.md'),text);
  const run=await f.engine.createRun({sessionId:session.id,projectId:project.id,goal:'검토',decisionFlow:false,
    criteria:[{type:'file',label:'파일',path:'result.md'},{type:'manual',label:'확인'}]});
  f.engine.change(run.id,'resume');await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const current=f.engine.run(run.id), file=current.criteria.find(c=>c.type==='file'), manual=current.criteria.find(c=>c.type==='manual');
  file.status='passed'; file.evidence=[{source:'file',passed:true,version:current.version,hash:hash(text)}];
  current.planBasis={approvalId:id(),approvedFiles:['result.md']}; f.store.put('runs',current);
  const base=`/projects/${project.id}/runs/${run.id}/manual-artifacts`;
  assert.equal((await f.request(base)).status,401);
  assert.equal((await f.admin(`/projects/${other.id}/runs/${run.id}/manual-artifacts`)).status,404);
  const manifest=await(await f.admin(base)).json(); assert.deepEqual(manifest.files,[{id:file.id,name:'result.md'}]);
  const full=await(await f.admin(`${base}/${file.id}`)).json(); assert.match(full.text,/\[경로 가림\]/);
  assert.equal((await f.admin(`${base}/unknown`)).status,404);
  const approval={criterionId:manual.id,passed:true,seen:current.lastDeliveryId};
  assert.equal((await f.admin(`/runs/${run.id}/manual`,approval)).status,409);
  await writeFile(path.join(f.cwd,'result.md'),'changed');
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{...approval,artifactHash:manifest.hash})).status,409);
  await writeFile(path.join(f.cwd,'result.md'),text);
  assert.equal((await f.admin(`/runs/${run.id}/manual`,{...approval,artifactHash:manifest.hash})).status,200);
});
test('unified project chat requires authentication and idempotently preserves history', async t => {
  const f=await webFixture(t),p=f.engine.createProject({name:'P'}),other=f.engine.createProject({name:'Other'});
  const s=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  p.intake={lead:{sessionId:s.id},spec:{outcome:'일'},questions:[]}; f.store.put('projects',p);
  const endpoint=`/projects/${p.id}/chat`, requestId=id();
  assert.equal((await f.request(endpoint)).status,401);assert.equal((await f.admin(endpoint)).status,200);assert.equal(f.calls,0);
  assert.equal((await f.admin(endpoint,{requestId,text:'어디까지 됐나요?'})).status,200);
  assert.equal((await f.admin(endpoint,{requestId,text:'어디까지 됐나요?'})).status,200);
  await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  assert.equal(f.calls,1); const chat=await(await f.admin(endpoint)).json();assert.ok(chat.deliveries.some(d=>d.entries.some(e=>e.entry.type==='user')));
  assert.equal(f.store.all('runs').length,0);
  assert.equal((await(await f.admin(`/projects/${other.id}/chat`)).json()).deliveries.length,0);
  await f.engine.deleteProject(p.id);assert.equal(f.store.get('meta',`project-chat:${requestId}`),null);
  assert.equal(f.store.all('deliveries').some(d=>d.projectId===p.id&&d.kind==='user_chat'),false);
});
test('legacy paused result without approved files still opens the manual view', async t => {
  const f=await webFixture(t),p=f.engine.createProject({name:'P'}),s=await f.engine.createSession({provider:'codex',cwd:f.cwd,mode:'workspace-write'});
  const run=await f.engine.createRun({sessionId:s.id,projectId:p.id,goal:'일',decisionFlow:false,criteria:[{type:'manual',label:'확인'}]});
  f.engine.change(run.id,'resume');await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j=>j.promise));
  const current=f.engine.run(run.id);current.status='paused';f.store.put('runs',current);
  const response=await f.admin(`/projects/${p.id}/runs/${run.id}/manual-artifacts`);
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{hash:null,files:[]});
});


function localSessionPost(origin, headers={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request(`${origin}/api/local-session`,{method:'POST',headers},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:{get:name=>name.toLowerCase()==='set-cookie'?res.headers['set-cookie']?.[0] ?? null:null},json:async()=>JSON.parse(Buffer.concat(chunks).toString())}));
    });req.on('error',reject);req.end();
  });
}

test('local automatic session requires direct canonical same-origin request and retains CSRF protection', async t=>{
  const f=await webFixture(t), origin=f.web.origin, host=new URL(origin).host;
  const post=(headers={})=>localSessionPost(origin,headers);
  assert.equal((await f.request('/auth')).status,401);
  assert.equal((await f.request('/state')).status,401);
  for(const headers of [ {}, {Origin:'null'}, {Origin:'https://evil.example'}, {Origin:origin,Host:'127.0.0.1:9'},
    {Origin:origin,Host:`localhost:${new URL(origin).port}`}, {Origin:origin,'Sec-Fetch-Site':'cross-site'},
    {Origin:origin,'Sec-Fetch-Site':'same-site'}, {Origin:origin,Forwarded:'for=127.0.0.1'},
    {Origin:origin,'X-Forwarded-Host':host}, {Origin:origin,'X-Forwarded-For':'127.0.0.1'},
    {Origin:origin,'Cf-Connecting-Ip':'127.0.0.1'}, {Origin:origin,'Cf-Access-Jwt-Assertion':'fake'},
    {Origin:origin,'X-Real-Ip':'127.0.0.1'} ]) assert.equal((await post(headers)).status,403,JSON.stringify(headers));
  const res=await post({Origin:origin,'Sec-Fetch-Site':'same-origin'});assert.equal(res.status,200);
  const setCookie=res.headers.get('set-cookie');assert.match(setCookie,/HttpOnly; SameSite=Strict/);
  const cookie=setCookie.split(';')[0],{csrf}=await res.json();
  assert.equal((await f.request('/auth',{headers:{Cookie:cookie}})).status,200);
  assert.equal((await f.request('/sessions',{method:'POST',body:{provider:'codex',cwd:f.cwd},headers:{Origin:origin,Cookie:cookie}})).status,403);
  assert.equal((await f.request('/sessions',{method:'POST',body:{provider:'codex',cwd:f.cwd},headers:{Origin:origin,Cookie:cookie,'X-CSRF-Token':csrf}})).status,201);
  assert.equal(f.calls,0);
  const headers={host,origin,'sec-fetch-site':'same-origin'};
  assert.equal(localSessionRequest({headers,remoteAddress:'192.0.2.1',origin,publicReq:false}),false);
  assert.equal(localSessionRequest({headers,remoteAddress:'127.0.0.1',origin,publicReq:true}),false);
  assert.equal(localSessionRequest({headers,remoteAddress:'127.0.0.1',origin,publicReq:false}),true);
});

test('public Host on loopback cannot create a local session even with valid public origin',async t=>{
  const external={isPublicHost:host=>host==='table.example',originOf:()=> 'https://table.example',refresh:async()=>{}};
  const f=await webFixture(t,{external});
  const response=await localSessionPost(f.web.origin,{Host:'table.example',Origin:'https://table.example','Sec-Fetch-Site':'same-origin'});
  assert.equal(response.status,403);assert.equal(response.headers.get('set-cookie'),null);
  const local=await localSessionPost(f.web.origin,{Origin:f.web.origin}), cookie=local.headers.get('set-cookie').split(';')[0];
  const status=await new Promise((resolve,reject)=>{const req=http.get(`${f.web.origin}/api/auth`,{headers:{Host:'table.example',Origin:'https://table.example',Cookie:cookie}},res=>{res.resume();resolve(res.statusCode)});req.on('error',reject);});
  assert.equal(status,401,'local cookie is never accepted as a public session');
});

test('port-bound local sessions coexist in one jar and logout revokes only this port and legacy local session',async t=>{
  const f=await webFixture(t), a=await localSessionPost(f.web.origin,{Origin:f.web.origin});
  const second=await startServer({store:f.store,engine:f.engine,port:0,onDiagnostic:()=>{}});
  t.after(()=>second.close());
  const b=await localSessionPost(second.origin,{Origin:second.origin});
  const ac=a.headers.get('set-cookie').split(';')[0],bc=b.headers.get('set-cookie').split(';')[0];
  const acsrf=(await a.json()).csrf,bcsrf=(await b.json()).csrf;
  assert.match(ac,new RegExp(`^roundtable-local-${new URL(f.web.origin).port}=`));
  assert.match(bc,new RegExp(`^roundtable-local-${new URL(second.origin).port}=`));
  const jar=`${ac}; ${bc}`;
  assert.equal((await (await f.request('/auth',{headers:{Cookie:jar}})).json()).csrf,acsrf);
  assert.equal((await (await fetch(`${second.origin}/api/auth`,{headers:{Cookie:jar}})).json()).csrf,bcsrf);
  const forged=`roundtable-local-${new URL(second.origin).port}=${ac.slice(ac.indexOf('=')+1)}`;
  assert.equal((await fetch(`${second.origin}/api/auth`,{headers:{Cookie:forged}})).status,401,'known token cannot be renamed for another port');
  const disguised=`roundtable=${ac.slice(ac.indexOf('=')+1)}`;
  assert.equal((await f.request('/auth',{headers:{Cookie:disguised}})).status,401,'port-bound token cannot be renamed into legacy cookie');
  const token=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const legacy=await f.request('/bootstrap',{method:'POST',body:{token},headers:{Origin:f.web.origin}});
  const legacyCookie=legacy.headers.get('set-cookie').split(';')[0], legacyCsrf=(await legacy.json()).csrf;
  const combined=`${jar}; ${legacyCookie}`;
  assert.equal((await (await f.request('/auth',{headers:{Cookie:combined}})).json()).csrf,acsrf,'new cookie takes precedence');
  const invalid=`roundtable-local-${new URL(f.web.origin).port}=invalid; ${legacyCookie}`;
  assert.equal((await (await f.request('/auth',{headers:{Cookie:invalid}})).json()).csrf,legacyCsrf,'invalid new cookie falls back to valid legacy');
  const out=await f.request('/logout',{method:'POST',body:{},headers:{Cookie:combined,Origin:f.web.origin,'X-CSRF-Token':acsrf}});
  assert.equal(out.status,200);
  const removed=out.headers.getSetCookie();assert.equal(removed.length,2);
  assert.ok(removed.some(s=>s.startsWith(`roundtable-local-${new URL(f.web.origin).port}=`)));
  assert.ok(removed.some(s=>s.startsWith('roundtable=')));
  assert.equal((await f.request('/auth',{headers:{Cookie:combined}})).status,401);
  assert.equal((await fetch(`${second.origin}/api/auth`,{headers:{Cookie:bc}})).status,200,'other port remains logged in');
});

test('expired port cookie falls back to a fresh legacy local session',async t=>{
  const f=await webFixture(t), clock=t.mock.method(Date,'now',()=>1_800_000_000_000);
  const old=await localSessionPost(f.web.origin,{Origin:f.web.origin}),oldCookie=old.headers.get('set-cookie').split(';')[0];
  clock.mock.mockImplementation(()=>1_800_000_000_000+366*86400*1000);
  const token=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const legacy=await f.request('/bootstrap',{method:'POST',body:{token},headers:{Origin:f.web.origin}}),legacyCookie=legacy.headers.get('set-cookie').split(';')[0];
  const csrf=(await legacy.json()).csrf;
  assert.equal((await (await f.request('/auth',{headers:{Cookie:`${oldCookie}; ${legacyCookie}`}})).json()).csrf,csrf);
});

test('port session refresh and event stream use that same session and stop after logout',async t=>{
  const f=await webFixture(t),login=await localSessionPost(f.web.origin,{Origin:f.web.origin});
  const cookie=login.headers.get('set-cookie').split(';')[0],{csrf}=await login.json();
  const auth=await f.request('/auth',{headers:{Cookie:cookie}});
  assert.ok(auth.headers.get('set-cookie').startsWith(cookie.split('=')[0]+'='));
  const stream=await f.request('/events',{headers:{Cookie:cookie}}),reader=stream.body.getReader();await reader.read();
  assert.equal((await f.request('/logout',{method:'POST',body:{},headers:{Cookie:cookie,Origin:f.web.origin,'X-CSRF-Token':csrf}})).status,200);
  f.store.event('private.after.logout',{secret:'must not reach revoked browser'});
  assert.equal((await reader.read()).done,true);
});

test('local session enforces sec-fetch-dest and caps stored local sessions per port at 8',async t=>{
  const f=await webFixture(t);
  for(const dest of ['document','iframe','script'])
    assert.equal((await localSessionPost(f.web.origin,{Origin:f.web.origin,'Sec-Fetch-Dest':dest})).status,403);
  const cookies=[];
  for(let i=0;i<10;i++){
    const res=await localSessionPost(f.web.origin,{Origin:f.web.origin,'Sec-Fetch-Dest':'empty'});
    assert.equal(res.status,200);
    cookies.push(res.headers.get('set-cookie').split(';')[0]);
  }
  const stored=(f.store.get('meta','browser-sessions')?.sessions||[]).filter(([,v])=>v.via==='local');
  assert.equal(stored.length,8);
  assert.equal((await f.request('/auth',{headers:{Cookie:cookies[0]}})).status,401);
  assert.equal((await f.request('/auth',{headers:{Cookie:cookies[9]}})).status,200);
});

test('the public address can switch quiet mode on and off; a missing prerequisite is a 400 with the missing fields; quiet-start is gone (v2)',async t=>{
  const external={isPublicHost:host=>host==='table.example',originOf:()=>'https://table.example',loginReady:()=>true,accessEnabled:()=>true,publicClosed:()=>false,
    refresh:async()=>{},generationsSnapshot:()=>({}),verifyAccess:async()=>({email:'u@example.com',tokenHash:'h',exp:Math.floor(Date.now()/1000)+3600}),
    generationOf:()=>0,recordAccessLogin:()=>{},cred:{state:'ok'},access:{stillAllowed:()=>true,modeGeneration:()=>0,sessionSeconds:()=>3600}};
  const f=await webFixture(t,{external});
  const p=f.engine.createProject({name:'Q'});
  p.intake={status:'confirmed',spec:{},sources:{},folder:f.cwd,questions:[],firstGoals:[],goalChoices:[],revision:1};
  f.store.put('projects',p);
  const bare=f.engine.createProject({name:'bare'});bare.intake={status:'confirmed',spec:{},sources:{},folder:f.cwd,questions:[],firstGoals:[],goalChoices:[],revision:1};f.store.put('projects',bare);
  await quietReady(f.engine,f.store,p.id,{folder:f.cwd});
  const req=(pathname,headers={},bodyObj)=>{
    const data=bodyObj===undefined?undefined:JSON.stringify(bodyObj);
    return new Promise((resolve,reject)=>{
      const r=http.request(`${f.web.origin}/api${pathname}`,{method:'POST',headers:{Host:'table.example',Origin:'https://table.example',
        ...(data!==undefined?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...headers}},res=>{
        const parts=[];res.on('data',c=>parts.push(c));
        res.on('end',()=>resolve({status:res.statusCode,cookie:res.headers['set-cookie']?.[0]?.split(';')[0]||null,json:async()=>JSON.parse(Buffer.concat(parts).toString()||'null')}));
      });
      r.on('error',reject);r.end(data);
    });
  };
  const login=await req('/access/login',{Cookie:'CF_Authorization=t'});
  assert.equal(login.status,200);
  const {csrf}=await login.json();
  const hdrs={Cookie:login.cookie,'X-CSRF-Token':csrf};
  const refused=await req(`/projects/${bare.id}/quiet-mode`,hdrs,{enabled:true});assert.equal(refused.status,400);
  const refusedBody=await refused.json();assert.ok(refusedBody.missing.some(m=>m.field==='autonomyPolicy'),'the policy is missing');assert.ok(refusedBody.missing.some(m=>m.field.startsWith('roles')),'the roles are missing');
  assert.equal(f.store.get('projects',bare.id).quietMode,undefined,'nothing was switched on');
  const on=await req(`/projects/${p.id}/quiet-mode`,hdrs,{enabled:true});assert.equal(on.status,200);
  const onBody=await on.json();assert.equal(onBody.quietMode.state,'running');assert.equal(onBody.quietMode.policyRevision,1);assert.equal(onBody.quietMode.generation,1);
  assert.equal(f.store.get('projects',p.id).autopilot.mode,'auto','quiet carries the project on automatically');
  const off=await req(`/projects/${p.id}/quiet-mode`,hdrs,{enabled:false});assert.equal(off.status,200);
  assert.equal(f.store.get('projects',p.id).quietMode.enabled,false);assert.equal(f.store.get('projects',p.id).quietMode.generation,2);
  assert.equal((await req(`/projects/${p.id}/quiet-start`,hdrs,{})).status,404,'the old explicit start route is gone');
});

test('quiet decision records are readable through the public address (GET), resolve is refused while quiet is on, and a bad cursor or group is a 400',async t=>{
  const external={isPublicHost:host=>host==='table.example',originOf:()=>'https://table.example',loginReady:()=>true,accessEnabled:()=>true,publicClosed:()=>false,
    refresh:async()=>{},generationsSnapshot:()=>({}),verifyAccess:async()=>({email:'u@example.com',tokenHash:'h',exp:Math.floor(Date.now()/1000)+3600}),
    generationOf:()=>0,recordAccessLogin:()=>{},cred:{state:'ok'},access:{stillAllowed:()=>true,modeGeneration:()=>0,sessionSeconds:()=>3600}};
  const f=await webFixture(t,{external});
  const p=f.engine.createProject({name:'Q'});
  p.intake={status:'confirmed',spec:{},sources:{},folder:f.cwd,questions:[],firstGoals:[],goalChoices:[],revision:1};f.store.put('projects',p);
  await quietReady(f.engine,f.store,p.id,{folder:f.cwd});f.engine.setProjectQuietMode(p.id,true);
  const first=f.engine.recordQuietDecision(p.id,{kind:'assumption',decidedBy:'lead',followUp:'confirm',summary:'추천안으로 진행',rationale:'근거 token=abc999xyz',at:3000});
  f.engine.recordQuietDecision(p.id,{kind:'retry',decidedBy:'system',summary:'재시도',at:2000});f.engine.recordQuietDecision(p.id,{kind:'retry',decidedBy:'system',summary:'재시도',at:1000});
  const req=(pathname,headers={},bodyObj,method='POST')=>{
    const data=bodyObj===undefined?undefined:JSON.stringify(bodyObj);
    return new Promise((resolve,reject)=>{
      const r=http.request(`${f.web.origin}/api${pathname}`,{method,headers:{Host:'table.example',Origin:'https://table.example',
        ...(data!==undefined?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...headers}},res=>{
        const parts=[];res.on('data',c=>parts.push(c));
        res.on('end',()=>resolve({status:res.statusCode,cookie:res.headers['set-cookie']?.[0]?.split(';')[0]||null,json:async()=>JSON.parse(Buffer.concat(parts).toString()||'null')}));
      });
      r.on('error',reject);r.end(data);
    });
  };
  const login=await req('/access/login',{Cookie:'CF_Authorization=t'});assert.equal(login.status,200);
  const {csrf}=await login.json();const hdrs={Cookie:login.cookie,'X-CSRF-Token':csrf};
  const list=await req(`/projects/${p.id}/quiet-decisions`,hdrs,undefined,'GET');assert.equal(list.status,200);
  const body=await list.json();assert.equal(body.items.length,2,'one assumption and one folded retry row');assert.equal(body.items.some(r=>r.collapsed&&r.count===2),true);
  assert.equal(body.quietOn,true);assert.deepEqual(body.counts,{resumeOpen:0,confirmOpen:1});assert.equal(JSON.stringify(body).includes('abc999xyz'),false);
  const only=await(await req(`/projects/${p.id}/quiet-decisions?group=confirm&generation=1`,hdrs,undefined,'GET')).json();assert.deepEqual(only.items.map(r=>r.id),[first.id]);
  assert.equal((await req(`/projects/${p.id}/quiet-decisions?group=weird`,hdrs,undefined,'GET')).status,400);
  assert.equal((await req(`/projects/${p.id}/quiet-decisions?cursor=bogus`,hdrs,undefined,'GET')).status,400);
  assert.equal((await req(`/projects/nope/quiet-decisions`,hdrs,undefined,'GET')).status,404);
  assert.equal((await req(`/projects/${p.id}/quiet-decisions`,{},undefined,'GET')).status,401,'not readable without login');
  const refused=await req(`/projects/${p.id}/quiet-decisions/${first.id}/resolve`,hdrs,{action:'confirm'});assert.equal(refused.status,409);
  f.engine.setProjectQuietMode(p.id,false);
  const done=await req(`/projects/${p.id}/quiet-decisions/${first.id}/resolve`,hdrs,{action:'confirm'});assert.equal(done.status,200);
  assert.ok((await done.json()).decision.resolvedAt);
  assert.equal((await req(`/projects/${p.id}/quiet-decisions/${first.id}/resolve`,{Cookie:login.cookie},{action:'confirm'})).status,403,'no CSRF token');
  const state=await(await f.request('/state/summary',{headers:{Authorization:`Bearer ${f.web.adminToken}`}})).json();
  assert.deepEqual(state.projects.find(x=>x.id===p.id).quietRecord,{resumeOpen:0,confirmOpen:0});
});

test('autonomy policy API: view and save need the shown revision, refuse a stale one and refuse edits while quiet mode is on, and a browser PUT needs CSRF',async t=>{
  const f=await webFixture(t),project=f.engine.createProject({name:'P'}),auth={Authorization:`Bearer ${f.web.adminToken}`};
  const endpoint=`/projects/${project.id}/autonomy-policy`,put=(body,headers=auth)=>f.request(endpoint,{method:'PUT',body,headers});
  const view=await(await f.request(endpoint,{headers:auth})).json();
  assert.equal(view.stored,false);assert.equal(view.policy.revision,0);assert.equal(view.editable,true);assert.equal(view.hardStops.length,4);
  assert.equal((await f.request('/projects/nope/autonomy-policy',{headers:auth})).status,404);
  assert.equal((await f.request(endpoint)).status,401,'the policy is not readable without login');
  const saved=await put({expectedRevision:0,mustAsk:['배포는 사람이 정한다'],tools:{writeInFolder:false}});assert.equal(saved.status,200);
  const body=await saved.json();assert.equal(body.policy.revision,1);assert.deepEqual(body.policy.mustAsk,['배포는 사람이 정한다']);assert.equal(body.policy.tools.writeInFolder,false);assert.equal(body.stored,true);
  assert.equal((await put({expectedRevision:0,mustAsk:['x']})).status,409,'stale revision');
  assert.equal((await put({expectedRevision:1,mustAsk:['x'],folder:'/etc'})).status,400,'unknown field');
  const stored=f.store.get('projects',project.id);stored.quietMode={enabled:true,policyRevision:1,startedAt:1,endedAt:null,state:'running',idleReason:null,generation:1};f.store.put('projects',stored);
  const refused=await put({expectedRevision:1,mustAsk:['x']});assert.equal(refused.status,409);assert.match((await refused.json()).error||'',/방해금지 중/);
  assert.equal((await(await f.request(endpoint,{headers:auth})).json()).editable,false);
  const state=await(await f.request('/state/summary',{headers:auth})).json();
  const shown=state.projects.find(p=>p.id===project.id);assert.deepEqual(shown.autonomyPolicy,{revision:1,leadMayDecide:0,mustAsk:1});
  assert.equal(JSON.stringify(state).includes('배포는 사람이 정한다'),false,'the summary never carries the sentences');
  const token=new URLSearchParams(new URL(f.web.makeLink()).hash.slice(1)).get('bootstrap');
  const login=await f.request('/bootstrap',{method:'POST',body:{token},headers:{Origin:f.web.origin}}),cookie=login.headers.get('set-cookie').split(';')[0],{csrf}=await login.json();
  assert.equal((await put({expectedRevision:1,mustAsk:['x']},{Cookie:cookie,Origin:f.web.origin})).status,403,'no CSRF token');
});
