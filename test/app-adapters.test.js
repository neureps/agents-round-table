import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { deliverCodexApp, probeCodexApp, inspectCodexApp, STALE_APP_CONTEXT } from '../src/agents/providers/codex-desktop.js';

const session = { nativeId: 'thread-1', appHostId: 'local', role: 'actor', mode: 'read-only' };
const delivery = { id: 'delivery-1', body: 'Read the requested file.' };
const idle = { thread: { status: { type: 'idle' } }, turns: [{ id: 'previous', status: 'completed', items: [] }] };

test('Codex connection probe only reads projects and requires a successful response', async () => {
  const result = await probeCodexApp({ tool: async name => {
    assert.equal(name, 'list_projects'); return { projects: [] };
  } });
  assert.equal(result.connected, true);
  await assert.rejects(probeCodexApp({ tool: async () => { throw new Error('Codex app tools pipe closed'); } }), /Mac.*\.\/roundtable.*자동 전환하지/);
  const other = new Error('a distinct connection error');
  await assert.rejects(probeCodexApp({ tool: async () => { throw other; } }), error => error === other);
});

test('Codex app sends to its exact thread and only accepts the correlated final reply', async () => {
  let sent = false;
  const result = await deliverCodexApp(session, delivery, { tool: async (name, args) => {
    assert.equal(args.threadId, session.nativeId);
    if (name === 'send_message_to_thread') { assert.match(args.prompt, /\[Roundtable delivery: delivery-1\]/); sent = true; return {}; }
    assert.ok(args.maxOutputCharsPerItem <= 20000);
    return sent ? { thread: idle.thread, turns: [{ id: 'new', status: 'completed', items: [
      { type: 'agentMessage', phase: 'commentary', text: 'Working.' },
      { type: 'agentMessage', phase: 'final_answer', text: '[Roundtable delivery: delivery-1]\n{"summary":"done"}' }
    ] }] } : idle;
  } });
  assert.equal(result.status, 'succeeded'); assert.equal(result.result, '{"summary":"done"}');
});

test('unrelated manual app reply is uncertain and is never accepted as task evidence', async () => {
  let sent = false;
  const result = await deliverCodexApp(session, delivery, { tool: async name => {
    if (name === 'send_message_to_thread') { sent = true; return {}; }
    return sent ? { thread: idle.thread, turns: [{ id: 'manual', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Some other user task finished.' }] }] } : idle;
  } });
  assert.equal(result.status, 'uncertain'); assert.equal(result.result, undefined);
});

test('app dispatch failure is uncertain; cancelled before dispatch is not sent', async () => {
  const failed = await deliverCodexApp(session, delivery, { tool: async name => {
    if (name === 'send_message_to_thread') throw new Error('connection lost');
    return idle;
  } });
  assert.equal(failed.status, 'uncertain');
  const cancelled = await deliverCodexApp(session, delivery, { signal: AbortSignal.abort(), tool: async name => {
    assert.equal(name, 'read_thread'); return idle;
  } });
  assert.equal(cancelled.status, 'not_sent');
});

test('intermediate final question does not hide a correctly marked final reply', async () => {
  let sent = false;
  const result = await deliverCodexApp(session, delivery, { tool: async name => {
    if (name === 'send_message_to_thread') { sent = true; return {}; }
    return sent ? { thread: idle.thread, turns: [{ id: 'new', status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: 'Which reviewer should I use?' },
      { type: 'agentMessage', phase: 'final_answer', text: '[Roundtable delivery: delivery-1]\n{"summary":"finished work"}' }
    ] }] } : idle;
  } });
  assert.equal(result.status, 'succeeded'); assert.equal(result.remoteTurnId, 'new');
  assert.equal(result.result, '{"summary":"finished work"}');
});

test('recovering a completed app reply reads history only and searches older turns', async () => {
  const { recoverCodexAppReply } = await import('../src/agents/providers/codex-desktop.js');
  let calls = 0;
  const result = await recoverCodexAppReply(session, delivery, { tool: async (name, args) => {
    assert.equal(name, 'read_thread'); assert.equal(args.threadId, session.nativeId); calls++;
    if (!args.cursor) return { thread: { id: 'thread-1' }, page: { nextCursor: 'older' }, turns: [{ id: 'manual', status: 'completed', items: [] }] };
    assert.equal(args.cursor, 'older');
    return { thread: { id: 'thread-1' }, turns: [{ id: 'original-work', status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: 'An intermediate question.' },
      { type: 'agentMessage', phase: 'final_answer', text: '[Roundtable delivery: delivery-1]\noriginal result' }
    ] }] };
  } });
  assert.equal(result.result, 'original result'); assert.equal(calls, 2);
  await assert.rejects(() => recoverCodexAppReply(session, delivery, { tool: async () => ({ thread: { id: 'wrong-thread' }, turns: [] }) }), /대상 세션/);
});

test('long app work and transient read failures do not resend or stop at fifteen minutes', async () => {
  let time = 1000, sends = 0, polls = 0;
  const result = await deliverCodexApp(session, delivery, { timeoutMs: 2 * 60 * 60 * 1000, now: () => time,
    sleep: async () => { time += 20 * 60 * 1000; }, tool: async name => {
      if (name === 'send_message_to_thread') { sends++; return {}; }
      if (!sends) return idle;
      polls++;
      if (polls === 1) throw new Error('temporary read connection failure');
      if (polls === 2) return { thread: { status: { type: 'active' } }, turns: [{ id: 'new', status: 'inProgress', items: [] }] };
      return { thread: idle.thread, turns: [{ id: 'new', status: 'completed', items: [
        { type: 'agentMessage', phase: 'final_answer', text: '[Roundtable delivery: delivery-1]\nlong task result' }
      ] }] };
    } });
  assert.equal(result.status, 'succeeded'); assert.equal(sends, 1);
  assert.ok(time > 15 * 60 * 1000); assert.equal(result.result, 'long task result');
});

test('desktop and Claude polling follow an extended goal budget without duplicate sends', async () => {
  let time=0,limit=1000,sends=0;
  const result=await deliverCodexApp(session,delivery,{timeoutMs:1000,now:()=>time,goalRemaining:()=>Math.max(0,limit-time),
    sleep:async()=>{time+=1500;limit=4000;},tool:async name=>{
      if(name==='send_message_to_thread'){sends++;return {};}
      if(!sends)return idle;
      return time>=3000 ? {thread:idle.thread,turns:[{id:'new',status:'completed',items:[{type:'agentMessage',phase:'final_answer',text:'[Roundtable delivery: delivery-1]\nDone'}]}]}
        : {thread:idle.thread,turns:[{id:'new',status:'inProgress',items:[]}]};
    }});
  assert.equal(result.status,'succeeded');assert.equal(sends,1);
  const {ClaudeApps}=await import('../src/agents/providers/claude-app.js');time=0;limit=400;sends=0;
  const apps=new ClaudeApps({now:()=>time,sleep:async ms=>{time+=ms;limit=1200;}}),s={id:'claude-budget',nativeId:'native'};
  apps.sessions.set(s.id,{status:async()=>({alive:true}),send:async()=>{sends++;},kill:()=>{}});
  apps.transcript=async()=> time>=1000 ? [{type:'assistant',message:{id:'x',content:[{type:'text',text:'[Roundtable delivery: delivery-1]\nDone'}],stop_reason:'end_turn'}}] : [];
  apps.permissionState=async()=>false;
  const claude=await apps.deliver(s,delivery,{timeoutMs:400,goalRemaining:()=>Math.max(0,limit-time)});
  assert.equal(claude.status,'succeeded');assert.equal(sends,1);apps.close();
});

test('Claude waits for visible text after a thinking-only end_turn fragment', async () => {
  const { claudeReply } = await import('../src/agents/providers/claude-app.js');
  const { deliveryMarker } = await import('../src/agents/providers/binding.js'), marker = deliveryMarker(delivery);
  const rows = [
    { type: 'user', message: { content: delivery.body } },
    { type: 'assistant', message: { id: 'reply', content: [{ type: 'thinking', thinking: '' }], stop_reason: 'end_turn' } }
  ];
  assert.equal(claudeReply(rows, delivery), null);
  rows.push({ type: 'assistant',
    message: { id: 'reply', content: [{ type: 'text', text: `${marker}\n{"criteria":[{"id":"c1","passed":true,"reason":"verified"}]}` }],
      stop_reason: 'end_turn' } });
  assert.equal(claudeReply(rows, delivery).result, '{"criteria":[{"id":"c1","passed":true,"reason":"verified"}]}');
  assert.equal(claudeReply(rows, { id: 'some-other-delivery', body: delivery.body }), null);
});

test('Claude joins visible fragments only within the same completed message', async () => {
  const { claudeReply } = await import('../src/agents/providers/claude-app.js');
  const { deliveryMarker } = await import('../src/agents/providers/binding.js'), marker = deliveryMarker(delivery);
  const rows = [
    { type: 'assistant', message: { id: 'old', content: [{ type: 'text', text: 'Old answer' }], stop_reason: 'end_turn' } },
    { type: 'user', message: { content: [{ type: 'text', text: delivery.body }] } },
    { type: 'assistant', message: { id: 'intermediate', content: [{ type: 'text', text: 'Reading evidence.' }], stop_reason: 'tool_use' } },
    { type: 'assistant', message: { id: 'answer', content: [{ type: 'text', text: `${marker}\nfirst` }] } },
    { type: 'assistant', message: { id: 'answer', content: [{ type: 'text', text: 'second' }], stop_reason: 'end_turn' } }
  ];
  assert.equal(claudeReply(rows, delivery).result, 'first\nsecond');
});

test('Claude binds a reply to its delivery id: an earlier, unmarked or mid-text-marked answer is never the result (R4)', async () => {
  const { claudeReply } = await import('../src/agents/providers/claude-app.js');
  const { deliveryMarker, boundReply } = await import('../src/agents/providers/binding.js');
  const same = { id: 'delivery-new', body: 'same task' }, old = { id: 'delivery-old', body: 'same task' };
  const answer = (id, text) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
  const user = { type: 'user', message: { content: 'same task' } };
  // the transcript does not yet hold the new request: only the old identical request and its answer
  const before = [user, answer('a1', `${deliveryMarker(old)}\nOLD RESULT`)];
  assert.equal(claudeReply(before, same), null, 'the old answer is not the new request\'s result');
  assert.equal(claudeReply([...before, user], same), null, 'a new user line with the same text does not make the old answer valid');
  assert.equal(claudeReply([user, answer('a2', 'OLD RESULT without any marker')], same), null);
  assert.equal(claudeReply([user, answer('a3', `note\n${deliveryMarker(same)}\nNOT FIRST LINE`)], same), null);
  assert.equal(claudeReply([...before, user, answer('a4', `${deliveryMarker(same)}\nNEW RESULT`)], same).result, 'NEW RESULT');
  assert.equal(claudeReply([...before, user, answer('a4', `${deliveryMarker(same)}\nNEW RESULT`)], old).result, 'OLD RESULT',
    'each request finds its own answer');
  assert.equal(boundReply('no marker', same), null);
  assert.equal(boundReply(`${deliveryMarker(same)}\n  body  `, same), 'body');
});

test('a decorated marker line is recognised, a marker anywhere else or of another delivery is not (S-2), for Claude and for both Codex paths', async () => {
  const { boundReply, deliveryMarker } = await import('../src/agents/providers/binding.js');
  const mine = { id: 'delivery-new' }, other = { id: 'delivery-old' }, M = deliveryMarker(mine);
  for (const decorated of [`**${M}**`, `\`${M}\``, `> ${M}`, `  ${M}  `, `_${M}_`, `> **${M}**`, `***${M}***`, `\`\`${M}\`\``])
    assert.equal(boundReply(`${decorated}\nBODY`, mine), 'BODY', decorated);
  assert.equal(boundReply(`\n\n${M}\nBODY`, mine), 'BODY', 'leading blank lines');
  assert.equal(boundReply(`${M}\nline one\nline two`, mine), 'line one\nline two', 'the body is everything after the marker line');
  assert.equal(boundReply(M, mine), '', 'a marker alone is a bound but empty reply (callers refuse empty results)');
  for (const bad of [`Here is the answer.\n${M}\nBODY`, `BODY\n${M}`, `text ${M}\nBODY`, `${M} trailing\nBODY`, `${deliveryMarker(other)}\nBODY`,
    `[Roundtable delivery: delivery-new-extra]\nBODY`,
    `The marker is ${M} in the middle`, '', '   ', `${M.slice(0, -1)}\nBODY`])
    assert.equal(boundReply(bad, mine), null, JSON.stringify(bad));
  assert.equal(boundReply(null, mine), null);
  // the three providers use this one function
  const { claudeReply } = await import('../src/agents/providers/claude-app.js');
  const row = (id, text) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
  assert.equal(claudeReply([row('a', `**${M}**\nDONE`)], mine).result, 'DONE');
  assert.equal(claudeReply([row('b', `Intro\n${M}\nDONE`)], mine), null);
  const { recoverCodexAppReply } = await import('../src/agents/providers/codex-desktop.js');
  const session = { nativeId: 'thread-1', appHostId: 'local' };
  const snapshot = text => ({ thread: { id: 'thread-1' },
    turns: [{ id: 't1', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text }] }] });
  const tool = text => async () => snapshot(text);
  assert.equal((await recoverCodexAppReply(session, mine, { tool: tool(`> ${M}\nCODEX BODY`) })).result, 'CODEX BODY');
  await assert.rejects(recoverCodexAppReply(session, mine, { tool: tool(`Intro\n${M}\nCODEX BODY`) }), /대응하는 완료 회신이 앱에 아직 없습니다/);
  assert.match(await readFile(new URL('../src/agents/providers/codex-managed.js', import.meta.url), 'utf8'),
    /boundReply\(item\.text, delivery\) !== null/, 'the managed Codex path uses it too');
});

test('Claude sends the delivery marker instruction with the request and recovery uses the same binding', async () => {
  const { ClaudeApps } = await import('../src/agents/providers/claude-app.js');
  const { deliveryMarker } = await import('../src/agents/providers/binding.js');
  const apps = new ClaudeApps(); let sent = null;
  const s = { id: 'claude-bind', nativeId: 'native' };
  apps.sessions.set(s.id, { status: async () => ({ alive: true }), send: async (id, body) => { sent = { id, body }; }, kill: () => {} });
  const rows = [{ type: 'assistant', message: { id: 'r', content: [{ type: 'text', text: `${deliveryMarker(delivery)}\nDONE` }], stop_reason: 'end_turn' } }];
  apps.transcript = async () => rows;
  apps.permissionState = async () => false;
  const result = await apps.deliver(s, delivery);
  assert.equal(result.status, 'succeeded'); assert.equal(result.result, 'DONE');
  assert.equal(sent.id, delivery.id); assert.ok(sent.body.startsWith(delivery.body));
    assert.ok(sent.body.includes(deliveryMarker(delivery)), 'the instruction names this delivery\'s marker');
  assert.equal((await apps.recoverReply(s, delivery)).result, 'DONE');
  apps.transcript = async () => [];
  await assert.rejects(apps.recoverReply(s, delivery), /대응하는 Claude 완료 회신이 아직 없습니다/);
  apps.close();
});

test('Claude observation errors preserve the session and do not resend a prompt', async () => {
  const { ClaudeApps } = await import('../src/agents/providers/claude-app.js');
  const apps = new ClaudeApps(); let sends=0, kills=0;
  const s={id:'claude-test',nativeId:'native'};
  apps.sessions.set(s.id,{status:async()=>({alive:true}),send:async()=>{sends++;},kill:()=>{kills++;}});
  apps.transcript=async()=>{throw new Error('temporary transcript read failure');};
  const result=await apps.deliver(s,delivery);
  assert.equal(result.status,'uncertain');assert.equal(sends,1);assert.equal(kills,0);
  apps.close();assert.equal(kills,0);
});

test('native Windows rejects the POSIX Claude host before attempting to launch it', async () => {
  const { ClaudeHost } = await import('../src/agents/providers/claude-host.js');
  assert.throws(() => new ClaudeHost({ cwd: 'C:\\project', nativeId: 'native' }, { platform: 'win32' }), /네이티브 Windows.*WSL/);
});

test('persistent Claude PTY accepts reconnecting clients, deduplicates sends, and verifies session identity', {
  skip: process.platform === 'win32' ? 'This host uses POSIX PTY/fcntl; native Windows is explicitly rejected above. WSL runs the Linux test.' : false
}, async t => {
  const { mkdtemp, writeFile, readFile, rm }=await import('node:fs/promises');
  const { spawn }=await import('node:child_process');
  const { once }=await import('node:events');
  const { tmpdir }=await import('node:os');
  const { join }=await import('node:path');
  const { hostRequest, ClaudeHost }=await import('../src/agents/providers/claude-host.js');
  // 소켓 경로는 플랫폼마다 104자 안팎으로 제한되므로 긴 TMPDIR(macOS의 /var/folders/…)이 아니라 짧은 /tmp 아래에 만든다.
  const dir=await mkdtemp(join(process.platform==='win32'?tmpdir():'/tmp','rt-host-')),endpoint=join(dir,'host.sock'),output=join(dir,'received.txt'),ready=join(dir,'ready');
  const fake=`import os,termios,tty,time\ntty.setraw(0,termios.TCSANOW)\nf=open(${JSON.stringify(output)},'ab',buffering=0)\nopen(${JSON.stringify(ready)},'w').close()\nwhile True:\n b=os.read(0,65536)\n if not b: break\n f.write(b)\n`;
  const config=join(dir,'config.json');await writeFile(config,JSON.stringify({socket:endpoint,cwd:dir,nativeId:'native',command:'python3',args:['-u','-c',fake]}));
  const child=spawn('python3',['scripts/claude-host.py',config],{stdio:'ignore'});
  const exited=once(child,'exit');t.after(async()=>{await hostRequest(endpoint,{op:'stop'}).catch(()=>{});await exited;await rm(dir,{recursive:true,force:true});});
  let state;for(let i=0;i<500;i++){try{state=await hostRequest(endpoint,{op:'status'});break;}catch{await new Promise(r=>setTimeout(r,20));}}      // 부하가 큰 전체 실행에서도 기다리도록 최대 10초까지 확인한다
  assert.ok(state, 'The POSIX Claude PTY host did not become ready');
  assert.equal(state.nativeId,'native');
  for(let i=0;i<500;i++){try{await readFile(ready);break;}catch{await new Promise(r=>setTimeout(r,20));}}
  const first=await hostRequest(endpoint,{op:'prompt',id:'d1',prompt:'one task'});assert.equal(first.duplicate,false);
  const second=await hostRequest(endpoint,{op:'prompt',id:'d1',prompt:'one task'});assert.equal(second.duplicate,true);
  await assert.rejects(()=>hostRequest(endpoint,{op:'prompt',id:'d1',prompt:'different'}),/failed/);
  const received=async()=>readFile(output,'utf8').catch(()=>'');
  for(let i=0;i<1000&&!(await received()).includes('one task');i++)await new Promise(r=>setTimeout(r,20));       // 받은 내용이 나타날 때까지 기다린다(고정 대기 아님, 20초까지)
  await new Promise(r=>setTimeout(r,150));assert.equal((await received()).split('one task').length-1,1,'the duplicate is not typed again');
  const client=new ClaudeHost({nativeId:'native',cwd:dir});client.endpoint=endpoint;assert.equal((await client.status()).pid,state.pid);
  const wrong=new ClaudeHost({nativeId:'different',cwd:dir});wrong.endpoint=endpoint;await assert.rejects(()=>wrong.status(),/대상 세션/);
  assert.equal((await hostRequest(endpoint,{op:'status'})).pid,state.pid);
});

test('Claude permission status is read from the exact existing session without answering the prompt',async()=>{
  const {ClaudeApps}=await import('../src/agents/providers/claude-app.js');let calls=0;
  const s={nativeId:'chosen',cwd:'/project'};
  const apps=new ClaudeApps({runner:async(command,args)=>{calls++;assert.equal(command,'claude');assert.deepEqual(args,['agents','--json','--cwd','/project']);return {code:0,stdout:JSON.stringify([{sessionId:'other',cwd:'/project',status:'idle'},{sessionId:'chosen',cwd:'/project',status:'waiting',waitingFor:'permission prompt'}])};}});
  assert.equal(await apps.permissionState(s),true);assert.equal(calls,1);
  await assert.rejects(()=>apps.permissionState({...s,nativeId:'missing'}),/찾지 못/);
});

test('Codex restart inspection verifies identity and only reads the existing thread',async()=>{
  const {inspectCodexApp}=await import('../src/agents/providers/codex-desktop.js');
  const result=await inspectCodexApp(session,{tool:async(name,args)=>{assert.equal(name,'read_thread');assert.equal(args.threadId,session.nativeId);return {thread:{id:session.nativeId,status:{type:'active'}}};}});
  assert.equal(result.state,'working');
  await assert.rejects(()=>inspectCodexApp(session,{tool:async()=>({thread:{id:'wrong',status:{type:'idle'}}})}),/대상 세션/);
});

test('decision JSON is not proof of a user notification; only a completed question tool is recorded',async()=>{
  for(const withQuestion of [false,true]) {
    let sent=false;
    const result=await deliverCodexApp(session,{...delivery,kind:'decision'},{tool:async name=>{
      if(name==='send_message_to_thread'){sent=true;return {};}
      if(!sent)return idle;
      return {thread:idle.thread,turns:[{id:'decision-turn',status:'completed',items:[
        ...(withQuestion?[{type:'mcpToolCall',tool:'request_user_input_async',status:'completed',id:'question-call'}]:[]),
        {type:'agentMessage',phase:'final_answer',text:'[Roundtable delivery: delivery-1]\n{"criteria":[],"decision":{"action":"ask_user"},"notificationSent":true}'}
      ]}]};
    }});
    assert.equal(result.userNotification.status,withQuestion?'requested':'unverified');
    assert.equal(result.userNotification.callId,withQuestion?'question-call':undefined);
  }
});

const pipeGone = () => Object.assign(new Error('connect ENOENT /tmp/codex-app-tools.sock'), { stage: 'desktop/tools/call' });

test('a vanished app tools pipe (ENOENT) is reported as a stale app context with the refresh command, never retried or auto-refreshed', async () => {
  let calls = 0;
  await assert.rejects(inspectCodexApp({ ...session, cwd: '/x' }, { tool: async () => { calls++; throw pipeGone(); } }), error => {
    assert.equal(error.message, STALE_APP_CONTEXT);
    assert.equal(error.staleAppContext, true);
    assert.equal(error.stage, 'desktop/tools/call');
    assert.equal(error.status, 409);
    return true;
  });
  assert.match(STALE_APP_CONTEXT, /roundtable context refresh/); assert.equal(calls, 1);
  await assert.rejects(probeCodexApp({ tool: async () => { throw pipeGone(); } }), error => error.staleAppContext === true);
  const other = new Error('a distinct connection error');
  await assert.rejects(inspectCodexApp(session, { tool: async () => { throw other; } }), error => error === other && !error.staleAppContext);
});

test('a delivery that fails on the vanished pipe before sending is not_sent with the stale flag; after sending it stays uncertain', async () => {
  const before = await deliverCodexApp(session, delivery, { tool: async () => { throw pipeGone(); } });
  assert.deepEqual([before.status, before.reason, before.staleAppContext], ['not_sent', STALE_APP_CONTEXT, true]);
  let sent = false;
  const after = await deliverCodexApp(session, delivery,
  { timeoutMs: 50, sleep: async () => {}, now: (() => { let t = 0; return () => (t += 20); })(), tool: async name => {
    if (name === 'send_message_to_thread') { sent = true; return {}; }
    if (sent) throw pipeGone(); return idle;
  } });
  assert.equal(after.status, 'uncertain'); assert.equal(after.staleAppContext, true);
});
