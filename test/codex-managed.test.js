import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServer, CodexManagedSessions, refusalResult } from '../src/agents/providers/codex-managed.js';
import { CliAdapters } from '../src/agents/adapters.js';

async function sessionFixture(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-managed-test-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return { nativeId: randomUUID(), name: 'Managed test', role: 'reviewer', instructions: 'Review the evidence.', cwd, provider: 'codex',
    interface: 'app', connection: 'app-server', transport: 'managed', mode: 'read-only', authMode: 'subscription' };
}
function fakeClient(session, override = () => undefined) {
  const calls = [],listeners=new Set(); let marker, turnId;
  const announce=result=>{
    for(const turn of result?.data||[])if(turn.status==='completed')for(const listener of listeners)
      listener({method:'turn/completed',params:{threadId:session.nativeId,turn}});
    return result;
  };
  return { calls,listeners,close() {}, async request(method, params, {beforeDispatch}={}) {
    beforeDispatch?.();
    calls.push({ method, params });
    const custom = await override(method, params); if (custom !== undefined) return method==='thread/turns/list'?announce(custom):custom;
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (method === 'project/list') return { data: [{ id: 'canonical-project', name: 'Test project', roots: [{ path: session.cwd }] }] };
    if (['thread/start', 'thread/read', 'thread/resume'].includes(method)) return { thread: { id: session.nativeId, name: session.name, cwd: session.cwd, projectId: 'canonical-project', modelProvider: 'openai', status: { type: 'idle' } } };
    if (method === 'thread/name/set') return {};
    if (method === 'turn/start') { marker = params.input[0].text.match(/\[Roundtable delivery: [^\]]+\]/)[0]; turnId = randomUUID(); return { turn: { id: turnId } }; }
    if (method === 'thread/turns/list') return announce({ data: [{ id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: `${marker}\nVerified` }] }] });
    throw new Error(`Unexpected method: ${method}`);
  } };
}

test('managed turn checks the final dispatch guard after reconnect before turn/start',async t=>{
  const session=await sessionFixture(t);let invalid=false,checks=0;
  const client=fakeClient(session,method=>{if(method==='thread/resume')invalid=true;});
  const apps=new CodexManagedSessions({client}),delivery={id:'boundary',body:'fixture'};
  const stopped=await apps.deliver(session,delivery,{beforeDispatch:()=>{checks++;if(invalid)throw Error('changed');}});
  assert.equal(stopped.status,'not_sent');assert.equal(checks,1);assert.equal(client.calls.filter(c=>c.method==='turn/start').length,0);
  invalid=false;const normal=fakeClient(session),result=await new CodexManagedSessions({client:normal}).deliver(session,delivery,{beforeDispatch:()=>checks++});
  assert.equal(result.status,'succeeded');assert.equal(normal.calls.filter(c=>c.method==='turn/start').length,1);
});

test('managed creation binds the selected name/role/folder and persists a read-only preparation turn', async t => {
  const session = await sessionFixture(t), client = fakeClient(session), apps = new CodexManagedSessions({ client });
  const created = await apps.create(session);
  assert.equal(created.nativeId, session.nativeId); assert.equal(created.connection, 'app-server'); assert.equal(created.appUrl, `codex://threads/${session.nativeId}`); assert.equal(created.appProjectId, 'canonical-project');
  const start = client.calls.find(c => c.method === 'thread/start').params;
  assert.equal(start.cwd, session.cwd); assert.equal(start.sandbox, 'read-only'); assert.equal(start.approvalPolicy, 'never'); assert.equal(start.modelProvider, 'openai');
  assert.equal(start.projectId, 'canonical-project');
  assert.match(start.developerInstructions, /reviewer.*Review the evidence/);
  assert.deepEqual(start.config, { forced_login_method: 'chatgpt', model_provider: 'openai' });
  assert.deepEqual(client.calls.find(c => c.method === 'thread/name/set').params, { threadId: session.nativeId, name: session.name });
  assert.equal(client.calls.filter(c => c.method === 'turn/start').length, 1);
  assert.equal(client.calls.some(c => c.method === 'thread/resume'), false);
});

test('an unregistered or ambiguous app project refuses before thread creation', async t => {
  const session = await sessionFixture(t);
  for (const projects of [[], [{ id: 'one', roots: [{ path: session.cwd }] }, { id: 'two', roots: [{ path: session.cwd }] }]]) {
    const client = fakeClient(session, method => method === 'project/list' ? { data: projects } : undefined);
    await assert.rejects(new CodexManagedSessions({ client }).create(session), error => {
      assert.equal(error.stage, 'project/list'); assert.equal(error.nativeId, undefined); return true;
    });
    assert.equal(client.calls.some(c => c.method === 'thread/start'), false);
  }
});

test('a project assignment must persist on read-back before creation succeeds', async t => {
  const session = await sessionFixture(t);
  const client = fakeClient(session, method => method === 'thread/read' ? { thread: { id: session.nativeId, name: session.name, cwd: session.cwd, modelProvider: 'openai', projectId: null } } : undefined);
  await assert.rejects(new CodexManagedSessions({ client }).create(session), error => {
    assert.equal(error.stage, 'project/verify'); assert.equal(error.nativeId, session.nativeId); return true;
  });
  assert.equal(client.calls.filter(c => c.method === 'thread/start').length, 1);
});

test('a managed turn resumes only its exact identity and returns its correlated final reply', async t => {
  const session = await sessionFixture(t), client = fakeClient(session), apps = new CodexManagedSessions({ client });
  const result = await apps.deliver(session, { id: 'delivery-1', body: 'Only verify this test.' });
  assert.equal(result.status, 'succeeded'); assert.equal(result.nativeId, session.nativeId); assert.equal(result.result, 'Verified'); assert.equal(result.authSource, 'chatgpt-app-server');
  assert.equal(result.resultIntegrity?.terminal,'turn/completed');assert.equal(result.resultIntegrity?.charLength,8);
  assert.equal(client.calls.some(c => c.method === 'thread/start'), false);
  const resume = client.calls.find(c => c.method === 'thread/resume').params;
  assert.equal(resume.threadId, session.nativeId); assert.equal(resume.cwd, session.cwd); assert.equal(resume.sandbox, 'read-only');
  assert.equal(client.calls.filter(c => c.method === 'turn/start').length, 1);
});

test('integrity proof requires exactly one bound final answer and preserves multilingual bytes',async t=>{
  const session=await sessionFixture(t),delivery={id:'proof-delivery',body:'test'},marker=`[Roundtable delivery: ${delivery.id}]`;
  for(const [items,proof] of [
    [[{type:'agentMessage',phase:'final_answer',text:`${marker}\n완료 ✅`}],true],
    [[{type:'agentMessage',phase:'final_answer',text:'표지 없음'},{type:'agentMessage',text:`${marker}\n대체`}],false],
    [[{type:'agentMessage',phase:'final_answer',text:`${marker}\n하나`},{type:'agentMessage',phase:'final_answer',text:`${marker}\n둘`}],false],
    [[{type:'agentMessage',phase:'final_answer',text:`${marker}\n${'가'.repeat(48000)}`}],false]
  ]){
    const client=fakeClient(session,method=>method==='turn/start'?{turn:{id:'integrity-turn'}}
      :method==='thread/turns/list'?{data:[{id:'integrity-turn',status:'completed',items}]}:undefined);
    const result=await new CodexManagedSessions({client}).deliver(session,delivery);
    assert.equal(result.status,'succeeded');assert.equal(Boolean(result.resultIntegrity),proof);
    if(proof){assert.equal(result.result,'완료 ✅');assert.equal(result.resultIntegrity.utf8Bytes,Buffer.byteLength('완료 ✅'));}
  }
});
test('completed history without the matching live terminal event succeeds normally but has no integrity proof',async t=>{
  const session=await sessionFixture(t),client=fakeClient(session);
  // The transport never delivers the notification to this set of listeners.
  client.listeners=new Set();
  const result=await new CodexManagedSessions({client}).deliver(session,{id:'no-terminal-event',body:'test'});
  assert.equal(result.status,'succeeded');assert.equal(result.result,'Verified');assert.equal(result.resultIntegrity,undefined);
});
test('a protocol parse fault during a turn prevents a preservation proof',async t=>{
  const session=await sessionFixture(t),delivery={id:'protocol-fault',body:'test'};let client;
  client=fakeClient(session,method=>{
    if(method==='turn/start')return {turn:{id:'fault-turn'}};
    if(method==='thread/turns/list'){
      client.protocolFaultEpoch++;
      return {data:[{id:'fault-turn',status:'completed',items:[{type:'agentMessage',phase:'final_answer',text:`[Roundtable delivery: ${delivery.id}]\n완료`}]}]};
    }
  });client.protocolFaultEpoch=0;
  const result=await new CodexManagedSessions({client}).deliver(session,delivery);
  assert.equal(result.status,'succeeded');assert.equal(result.resultIntegrity,undefined);
});
test('terminal notification and persisted history must both be complete for a proof',async t=>{
  const session=await sessionFixture(t),delivery={id:'terminal-conflict',body:'test'},marker=`[Roundtable delivery: ${delivery.id}]`;
  for(const [eventPatch,historyPatch] of [[{outputLimit:true},{}],[{}, {itemsView:'summary'}],[{cancelled:true},{}],[{}, {incompleteDetails:{reason:'output_limit'}}],
    [{items:[{type:'agentMessage',phase:'final_answer',text:`${marker}\n다른 결과`}]},{}],[{items:[]},{}]]){
    let client;
    client=fakeClient(session,method=>{
      if(method==='turn/start')return {turn:{id:'terminal-turn'}};
      if(method==='thread/turns/list'){
        const turn={id:'terminal-turn',status:'completed',items:[{type:'agentMessage',phase:'final_answer',text:`${marker}\n완료`}]};
        for(const listener of client.listeners)listener({method:'turn/completed',params:{threadId:session.nativeId,turn:{...turn,...eventPatch}}});
        return {data:[{...turn,...historyPatch}]};
      }
    });
    client.listeners=new Set(); // avoid the fixture's automatic history-as-event shortcut
    const result=await new CodexManagedSessions({client}).deliver(session,delivery);
    assert.equal(result.status,'succeeded');assert.equal(result.resultIntegrity,undefined);
  }
});

test('API account, a different identity/folder/provider, and a busy thread refuse before dispatch', async t => {
  const session = await sessionFixture(t);
  for (const invalid of [{ id: randomUUID() }, { cwd: os.homedir() }, { modelProvider: 'other' }, { status: { type: 'active' } }]) {
    const client = fakeClient(session, method => method === 'thread/read' ? { thread: { id: session.nativeId, cwd: session.cwd, modelProvider: 'openai', status: { type: 'idle' }, ...invalid } } : undefined);
    const result = await new CodexManagedSessions({ client }).deliver(session, { id: 'd', body: 'test' });
    assert.equal(result.status, 'not_sent'); assert.equal(client.calls.some(c => c.method === 'turn/start'), false);
  }
  const client = fakeClient(session, method => method === 'account/read' ? { account: { type: 'apiKey' } } : undefined);
  const apps = new CodexManagedSessions({ client });
  await assert.rejects(apps.probe(), /ChatGPT.*API/);
  await assert.rejects(apps.create(session), /ChatGPT.*API/);
  assert.equal(client.calls.some(c => c.method === 'thread/start'), false);
});

test('a mismatched resume response, explicit API mode, and cancellation never start a turn', async t => {
  const session = await sessionFixture(t);
  for (const kind of ['identity', 'api', 'abort']) {
    const client = fakeClient(session, method => kind === 'identity' && method === 'thread/resume' ? { thread: { id: 'wrong' } } : undefined);
    const result = await new CodexManagedSessions({ client }).deliver({ ...session, ...(kind === 'api' ? { authMode: 'api' } : {}) }, { id: 'd', body: 'test' }, kind === 'abort' ? { signal: AbortSignal.abort() } : {});
    assert.equal(result.status, 'not_sent'); assert.equal(client.calls.some(c => c.method === 'turn/start'), false);
  }
});

test('transport loss after dispatch is uncertain; recovery only reads the original marked result', async t => {
  const session = await sessionFixture(t), delivery = { id: 'correlated', body: 'test' };
  let recovery = false;
  const client = fakeClient(session, method => {
    if (method !== 'thread/turns/list') return undefined;
    if (!recovery) throw new Error('connection lost');
    return { data: [
      { id: 'unrelated', status: 'completed', items: [{ type: 'agentMessage', text: 'Some other task' }] },
      { id: 'original', status: 'completed', items: [{ type: 'agentMessage', text: '[Roundtable delivery: correlated]\nOriginal reply' }] }
    ] };
  });
  const apps = new CodexManagedSessions({ client });
  assert.equal((await apps.deliver(session, delivery)).status, 'uncertain');
  assert.equal(client.calls.filter(c => c.method === 'turn/start').length, 1);
  recovery = true; const before = client.calls.length;
  assert.equal((await apps.recover(session, delivery)).result, 'Original reply');
  assert.ok(client.calls.slice(before).every(c => ['account/read', 'thread/read', 'thread/turns/list'].includes(c.method)));
});

test('an unrelated completed reply never passes the managed request', async t => {
  const session = await sessionFixture(t);
  let started;
  const client = fakeClient(session, (method, params) => {
    if (method === 'turn/start') { started = { id: 'turn-exact' }; return { turn: started }; }
    if (method === 'thread/turns/list') return { data: [{ ...started, status: 'completed', items: [{ type: 'agentMessage', text: 'unmarked result' }] }] };
  });
  let clock = 0;
  const result = await new CodexManagedSessions({ client, now: () => clock, sleep: async ms => { clock += ms; } }).deliver(session, { id: 'd', body: 'test' });
  assert.equal(result.status, 'uncertain'); assert.equal(result.result, undefined);
});

test('creation tolerates empty rollout and partially committed completion without another model request', async t => {
  const session = await sessionFixture(t); let reads = 0, marker, clock = 0;
  const client = fakeClient(session, (method, params) => {
    if (method === 'turn/start') { marker = params.input[0].text.match(/\[Roundtable delivery: [^\]]+\]/)[0]; return { turn: { id: 'persisted-turn' } }; }
    if (method !== 'thread/turns/list') return undefined;
    reads++;
    if (reads === 1) throw new Error('failed to read session metadata: rollout at /test/thread.jsonl is empty');
    return { data: [{ id: 'persisted-turn', status: 'completed', items: reads === 2 ? [] : [{ type: 'agentMessage', text: `${marker}\nReady` }] }] };
  });
  const apps = new CodexManagedSessions({ client, now: () => clock, sleep: async ms => { clock += ms; } });
  assert.equal((await apps.create(session)).nativeId, session.nativeId);
  assert.equal(reads, 3); assert.equal(client.calls.filter(c => c.method === 'thread/start').length, 1); assert.equal(client.calls.filter(c => c.method === 'turn/start').length, 1);
});

test('permanent creation errors retain their stage and native ID with credentials redacted', async t => {
  const session = await sessionFixture(t), progress = [];
  const client = fakeClient(session, method => { if (method === 'thread/turns/list') throw new Error('permission denied token=private-test-token'); });
  await assert.rejects(new CodexManagedSessions({ client }).create(session, { onProgress: item => progress.push(item) }), error => {
    assert.equal(error.stage, 'preparation/wait'); assert.equal(error.nativeId, session.nativeId);
    assert.equal(error.message.includes('private-test-token'), false); assert.match(error.message, /permission denied/); return true;
  });
  assert.equal(progress.at(-1).nativeId, session.nativeId);
  assert.equal(client.calls.filter(c => c.method === 'turn/start').length, 1);
});

test('creation recovery verifies the original name and preparation reply with read-only requests', async t => {
  const session = await sessionFixture(t);
  const client = fakeClient(session, method => method === 'thread/turns/list' ? { data: [{ id: 'original-preparation', status: 'completed', items: [{ type: 'agentMessage', text: `[Roundtable delivery: prepare-${session.nativeId}]\nReady` }] }] } : undefined);
  assert.equal((await new CodexManagedSessions({ client }).recoverCreation(session)).nativeId, session.nativeId);
  assert.ok(client.calls.every(c => ['account/read', 'thread/read', 'thread/turns/list', 'project/list'].includes(c.method)));
  await assert.rejects(new CodexManagedSessions({ client }).recoverCreation({ ...session, name: 'different' }), /이름/);
});

test('recovering an unassigned creation links only its exact ID to the matching canonical project', async t => {
  const session = await sessionFixture(t);
  const client = fakeClient(session, (method, params) => {
    const thread = { id: session.nativeId, name: session.name, cwd: session.cwd, modelProvider: 'openai', projectId: null, status: { type: 'notLoaded' } };
    if (method === 'thread/read') return { thread };
    if (method === 'thread/metadata/update') {
      assert.deepEqual(params, { threadId: session.nativeId, projectId: 'canonical-project' });
      return { thread: { ...thread, projectId: params.projectId } };
    }
    if (method === 'thread/turns/list') return { data: [{ id: 'prep', status: 'completed', items: [{ type: 'agentMessage', text: `[Roundtable delivery: prepare-${session.nativeId}]\nReady` }] }] };
  });
  const result = await new CodexManagedSessions({ client }).recoverCreation(session);
  assert.equal(result.appProjectId, 'canonical-project'); assert.equal(result.appUrl, `codex://threads/${session.nativeId}`);
  assert.equal(client.calls.some(c => ['thread/start', 'turn/start', 'thread/resume'].includes(c.method)), false);
});

test('idle edits rename the exact thread without a model turn and the next resume uses the latest role', async t => {
  const session = await sessionFixture(t); let name = session.name;
  const client = fakeClient(session, (method, params) => {
    if (method === 'thread/name/set') { assert.equal(params.threadId, session.nativeId); name = params.name; return {}; }
    if (method === 'thread/read') return { thread: { id: session.nativeId, name, cwd: session.cwd, modelProvider: 'openai', projectId: 'canonical-project', status: { type: 'idle' } } };
  });
  const apps = new CodexManagedSessions({ client }), changes = { name: 'Renamed coordinator', role: 'coordinator', instructions: 'Use the new coordination role.' };
  assert.equal((await apps.update(session, changes)).state, 'idle');
  assert.equal(client.calls.some(c => ['thread/start', 'turn/start', 'thread/resume'].includes(c.method)), false);
  const updated = { ...session, ...changes };
  assert.equal((await apps.deliver(updated, { id: 'after-edit', body: 'A new task.' })).status, 'succeeded');
  const resume = client.calls.find(c => c.method === 'thread/resume').params;
  assert.equal(resume.threadId, session.nativeId); assert.match(resume.developerInstructions, /coordinator.*Use the new coordination role/);
  const request = client.calls.find(c => c.method === 'turn/start').params.input[0].text;
  assert.match(request, /현재 요청의 역할: coordinator/); assert.match(request, /Use the new coordination role/);
  assert.equal(resume.cwd, session.cwd); assert.equal(resume.sandbox, session.mode);
});

test('a provider-side name conflict refuses an edit instead of overwriting it silently', async t => {
  const session = await sessionFixture(t);
  const client = fakeClient(session, method => method === 'thread/read' ? { thread: { id: session.nativeId, name: 'Changed in app', cwd: session.cwd, modelProvider: 'openai', status: { type: 'idle' } } } : undefined);
  await assert.rejects(new CodexManagedSessions({ client }).update(session, { name: 'Another new name', role: 'actor', instructions: '' }), /앱에서 이름이 변경/);
  assert.equal(client.calls.some(c => c.method === 'thread/name/set'), false);
});

test('the selected managed connection is retained and routed without the desktop bridge', async t => {
  const session = await sessionFixture(t); let creates = 0;
  const adapters = new CliAdapters({ codexManaged: { create: async s => { creates++; assert.equal(s.connection, 'app-server'); return { nativeId: session.nativeId }; }, close() {} } });
  const selected = adapters.session(session); await adapters.createApp(selected);
  assert.equal(creates, 1); assert.equal(selected.nativeId, session.nativeId); assert.equal(selected.connection, 'app-server');
  assert.equal(adapters.session({ ...session, connection: undefined }).connection, 'desktop');
  assert.throws(() => adapters.session({ ...session, provider: 'claude' }), /연결 경로/);
});

test('owned app-server transport initializes, strips API sources, and declines server approval requests', async t => {
  const helper = `
    const readline=require('node:readline');let pending,decision,unknown;
    const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
    readline.createInterface({input:process.stdin}).on('line',line=>{
      const x=JSON.parse(line);
      if(x.method==='initialize')send({id:x.id,result:{}});
      else if(x.method==='account/read'){pending=x.id;send({id:x.id,method:'item/commandExecution/requestApproval',params:{}});}
      else if(x.id===pending&&x.result?.decision){decision=x.result.decision;send({id:'unknown',method:'attestation/generate',params:{}});}
      else if(x.id==='unknown'){unknown=x.error?.code;send({id:pending,result:{account:{type:'chatgpt'},decision,unknown,apiEmpty:process.env.OPENAI_API_KEY===''&&process.env.CODEX_API_KEY===''}});}
    });`;
  const client = new CodexAppServer({ env: { ...process.env, OPENAI_API_KEY: 'test-key', CODEX_API_KEY: 'test-key' }, spawnProcess: (command, args, options) => {
    assert.equal(command, 'codex'); assert.ok(args.includes('forced_login_method="chatgpt"')); assert.ok(args.includes('model_provider="openai"'));
    return spawn(process.execPath, ['-e', helper], options);
  } });
  t.after(() => client.close());
  const result = await client.request('account/read', { refreshToken: false });
  assert.equal(result.decision, 'decline'); assert.equal(result.unknown, -32601); assert.equal(result.apiEmpty, true);
});

test('each server approval method gets a refusal in its own response shape, and unknown methods get none', () => {
  assert.deepEqual(refusalResult('item/commandExecution/requestApproval'), { decision: 'decline' });
  assert.deepEqual(refusalResult('item/fileChange/requestApproval'), { decision: 'decline' });
  assert.deepEqual(refusalResult('item/permissions/requestApproval'), { permissions: {}, scope: 'turn' });
  assert.deepEqual(refusalResult('item/tool/requestUserInput'), { answers: {} });
  assert.deepEqual(refusalResult('mcpServer/elicitation/request'), { action: 'decline' });
  for (const method of ['attestation/generate', 'item/tool/call', 'unknown/requestApproval'])
    assert.equal(refusalResult(method), null);
});

test('writer release accepts confirmed unsubscribe or already unloaded without starting or resuming a turn',async t=>{
  const session=await sessionFixture(t);
  for(const status of ['unsubscribed','notLoaded','notSubscribed']){
    const client=fakeClient(session,method=>method==='thread/unsubscribe'?{status}:undefined);
    let closed=false,replaced=0;client.closeAndWait=async()=>{closed=true;};await new CodexManagedSessions({client,createClient:()=>{replaced++;return fakeClient(session);}}).release(session);assert.equal(closed,true);assert.equal(replaced,1);
    assert.equal(client.calls.filter(x=>x.method==='thread/unsubscribe').length,1);
    assert.equal(client.calls.some(x=>['thread/start','thread/resume','turn/start'].includes(x.method)),false);
  }
});

test('writer release rejects active or unconfirmed responses',async t=>{
  const session=await sessionFixture(t);
  const active=fakeClient(session,method=>method==='thread/read'?{thread:{id:session.nativeId,cwd:session.cwd,modelProvider:'openai',status:{type:'active'}}}:undefined);
  await assert.rejects(new CodexManagedSessions({client:active}).release(session),/작업 중/);
  assert.equal(active.calls.some(x=>x.method==='thread/unsubscribe'),false);
  const unknown=fakeClient(session,method=>method==='thread/unsubscribe'?{status:'unknown'}:undefined);
  await assert.rejects(new CodexManagedSessions({client:unknown}).release(session),/확인하지 못/);
});

test('writer transfer refuses another running model operation and blocks new operations while closing the old runtime',async t=>{
 const session=await sessionFixture(t),client=fakeClient(session,method=>method==='thread/unsubscribe'?{status:'unsubscribed'}:undefined);
 let exit;client.closeAndWait=()=>new Promise(resolve=>{exit=resolve;});
 const next=fakeClient(session),apps=new CodexManagedSessions({client,createClient:()=>next});
 apps.activeOperations=1;await assert.rejects(apps.release(session),/다른 관리 세션/);assert.equal(client.calls.length,0);apps.activeOperations=0;
 const transfer=apps.release(session);while(!exit)await new Promise(r=>setImmediate(r));
 await assert.rejects(apps.create(session),/전환 중/);
 const refused=await apps.deliver(session,{id:'blocked-during-transfer',body:'Do not send'});assert.equal(refused.status,'not_sent');
 assert.equal(client.calls.some(x=>x.method==='turn/start'),false);exit();await transfer;assert.equal(apps.client,next);
 await apps.inspect(session);assert.equal(next.calls.some(x=>x.method==='thread/read'),true);assert.equal(next.calls.some(x=>x.method==='turn/start'),false);
});

test('transient interrupted rollout becomes its original completed turn without a second start',async t=>{
  const session=await sessionFixture(t);let clock=0,reads=0,marker;
  const client=fakeClient(session,(method,params)=>{
    if(method==='turn/start'){marker=params.input[0].text.match(/\[Roundtable delivery: [^\]]+\]/)[0];return{turn:{id:'same-turn'}};}
    if(method==='thread/turns/list'){reads++;return{data:[{id:'same-turn',status:reads<4?'interrupted':'completed',items:reads<4?[]:[{type:'agentMessage',text:`${marker}\nOriginal completion`,phase:'final_answer'}]}]};}
  });
  const apps=new CodexManagedSessions({client,now:()=>clock,sleep:async ms=>{clock+=ms;}}),outcome=await apps.deliver(session,{id:'transient-d',body:'Virtual no-load test'});
  assert.equal(outcome.status,'succeeded');assert.equal(outcome.remoteTurnId,'same-turn');assert.equal(outcome.result,'Original completion');assert.equal(client.calls.filter(c=>c.method==='turn/start').length,1);
});

test('managed polling follows a live goal deadline extension without resending',async t=>{
  const session=await sessionFixture(t);let clock=0,limit=100,marker;
  const client=fakeClient(session,(method,params)=>{
    if(method==='turn/start'){marker=params.input[0].text.match(/\[Roundtable delivery: [^\]]+\]/)[0];return{turn:{id:'budget-turn'}};}
    if(method==='thread/turns/list')return{data:[{id:'budget-turn',status:clock>=300?'completed':'inProgress',items:clock>=300?[{type:'agentMessage',text:`${marker}\nDone`,phase:'final_answer'}]:[]}]};
  });
  const apps=new CodexManagedSessions({client,now:()=>clock,sleep:async ms=>{clock+=Math.min(ms,50);if(clock>=50)limit=400;}});
  const result=await apps.deliver(session,{id:'budget',body:'test'},{timeoutMs:100,goalRemaining:()=>Math.max(0,limit-clock)});
  assert.equal(result.status,'succeeded');assert.ok(clock>=300);assert.equal(client.calls.filter(c=>c.method==='turn/start').length,1);
});

test('persistent interrupted state remains uncertain and later native completion is read without resending',async t=>{
  const session=await sessionFixture(t);let clock=0,marker,recovered=false;
  const client=fakeClient(session,(method,params)=>{
    if(method==='turn/start'){marker=params.input[0].text.match(/\[Roundtable delivery: [^\]]+\]/)[0];return{turn:{id:'uncertain-turn'}};}
    if(method==='thread/turns/list')return{data:[{id:'uncertain-turn',status:recovered?'completed':'interrupted',items:recovered?[{type:'agentMessage',text:`${marker}\nOriginal result`,phase:'final_answer'}]:[]}]};
  });
  const apps=new CodexManagedSessions({client,now:()=>clock,sleep:async ms=>{clock+=ms;}}),delivery={id:'uncertain-d',body:'Virtual no-load test'},outcome=await apps.deliver(session,delivery);
  assert.equal(outcome.status,'uncertain');assert.equal(outcome.remoteTurnId,'uncertain-turn');recovered=true;
  assert.equal((await apps.recover(session,delivery)).status,'succeeded');assert.equal(client.calls.filter(c=>c.method==='turn/start').length,1);
});
