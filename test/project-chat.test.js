import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { stateOverview } from '../src/web/state-summary.js';
import { projectItems } from '../src/memory/projector.js';
import { startServer } from '../src/web/server.js';
import { renderProjectChatFeed, chatEntrySnapshot } from '../public/views/render-project-chat.js';
import { PUBLIC_ACTOR, LOCAL_ACTOR } from '../src/core/actor.js';

const T0 = 1_792_551_600_000;

async function setupTestWorld(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-chat-test-')));
  const folder = path.join(root, 'work');
  await mkdir(folder);

  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({
    provider,
    canTest: true,
    checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready' }))
  });

  const streamEvents = [];
  adapters.deliver = async (session, delivery, { onEvent } = {}) => {
    if (onEvent) {
      onEvent({ kind: 'stream', entry: { type: 'text', text: `${session.name} 응답 본문입니다.` } });
    }
    return {
      status: 'succeeded',
      nativeId: session.nativeId || id(),
      result: `${session.name} 회신 완료: ${delivery.kind}`
    };
  };

  const store = new Store();
  const engine = new Engine(store, { adapters, now: () => T0 });
  engine.dataDir = path.join(root, 'data');
  await mkdir(engine.dataDir, { recursive: true, mode: 0o700 });

  t.after(async () => {
    await engine.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const project = engine.startIntakeSetup({ requirement: '실시간 통합 대화 및 감독기 스트림 테스트' });
  const coordSession = {
    id: 's_coord',
    name: '총괄 에이전트',
    provider: 'codex',
    role: 'coordinator',
    mode: 'read-only',
    state: 'idle',
    transport: 'managed',
    interface: 'cli',
    cwd: folder,
    instance: 'inst_c',
    createdAt: T0
  };
  const workerSession = {
    id: 's_worker',
    name: '실행 에이전트',
    provider: 'claude',
    role: 'actor',
    mode: 'read-write',
    state: 'idle',
    transport: 'managed',
    interface: 'cli',
    cwd: folder,
    instance: 'inst_w',
    createdAt: T0
  };
  const reviewerSession = {
    id: 's_reviewer',
    name: '리뷰 에이전트',
    provider: 'gemini',
    role: 'reviewer',
    mode: 'read-only',
    state: 'idle',
    transport: 'managed',
    interface: 'cli',
    cwd: folder,
    instance: 'inst_r',
    createdAt: T0
  };

  store.put('sessions', coordSession);
  store.put('sessions', workerSession);
  store.put('sessions', reviewerSession);

  project.roles = {
    preset: 'lead',
    leadSessionId: coordSession.id,
    workerSessionId: workerSession.id,
    reviewerSessionId: reviewerSession.id
  };
  project.intake = {
    status: 'confirmed',
    revision: 1,
    folder,
    lead: { sessionId: coordSession.id, provider: 'codex' },
    spec: { outcome: '통합 대화 검증 사양' },
    codebaseProfile: { summary: '프로젝트 프로필', verifyCommands: ['npm test'] },
    firstGoals: [{ title: '첫 후보', description: '첫 후보 설명' }],
    goalChoices: [{ index: 0, status: 'proposed', verifyCommand: 'npm test', files: ['a.js'], minutes: 20 }]
  };
  store.put('projects', project);

  const run = {
    id: 'run_1',
    projectId: project.id,
    version: 1,
    goal: '통합 대화와 비차단 큐 검증',
    status: 'working',
    sessionId: workerSession.id,
    coordinatorId: coordSession.id,
    reviewerId: reviewerSession.id,
    workerId: workerSession.id,
    criteria: [{ id: 'c1', label: '단위 검증', type: 'command', status: 'pending', evidence: [] }],
    nudge: { enabled: false },
    createdAt: T0
  };
  store.put('runs', run);

  return { root, folder, store, engine, project, run, coordSession, workerSession, reviewerSession, streamEvents };
}

test('chat roles use the historical delivery evidence before filtering and limiting', async t => {
  const {engine,store,project,run,coordSession}=await setupTestWorld(t);
  store.put('runs',{...run,id:'older',status:'completed',createdAt:T0-1000});
  const cases=[
    ['old-work','work',{},'worker'],['new-work','work',{},'worker'],['review','review',{},'reviewer'],
    ['decision','decision',{},'coordinator'],['intake','intake',{},'coordinator'],['suggest','intake_suggest',{},'coordinator'],
    ['goals','intake_goals',{},'coordinator'],['nudge','nudge',{},'worker'],
    ['plan-work','resource_plan',{plannedKind:'work'},'worker'],['plan-review','resource_plan',{plannedKind:'review'},'reviewer'],
    ['plan-unknown','resource_plan',{plannedKind:'decision'},null],['verify','verify',{},null],['prototype','toString',{},null],
    ['snapshot-wins','work',{targetRole:'worker',roleSnapshot:{role:'reviewer'}},'reviewer'],
    ['target-wins','decision',{targetRole:'worker',roleSnapshot:{role:'invalid'}},'worker'],
    ['kind-after-invalid','work',{targetRole:'invalid',roleSnapshot:{role:'invalid'}},'worker'],
    ['no-evidence','other',{targetRole:'invalid'},null]
  ];
  for(const [i,[key,kind,extra]] of cases.entries())store.put('deliveries',{id:key,kind,projectId:project.id,
    runId:i===0?'older':run.id,sessionId:coordSession.id,status:'succeeded',createdAt:T0+i,...extra});
  for(const publicReq of [false,true]) {
    const view=engine.projectChatView(project.id,{limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR});
    for(const [key,,extra,expected] of cases)assert.equal(view.deliveries.find(x=>x.id===key)?.targetRole,expected,key);
    for(const role of ['worker','coordinator','reviewer']) {
      const filtered=engine.projectChatView(project.id,{role,limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries;
      assert.deepEqual(filtered.map(x=>x.id).sort(),cases.filter(x=>x[3]===role).map(x=>x[0]).sort());
    }
    assert.equal(engine.projectChatView(project.id,{role:'reviewer',limit:1,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries[0].id,'snapshot-wins');
  }
  assert.equal(store.get('deliveries','old-work').targetRole,undefined,'stored delivery is unchanged');
  const changed=store.get('runs',run.id);changed.sessionId='different';changed.reviewerId=coordSession.id;store.put('runs',changed);
  assert.equal(engine.projectChatView(project.id,{limit:100}).deliveries.find(x=>x.id==='verify').targetRole,null);
});

test('legacy conversation provenance restores coordinator without current session guessing', async t => {
  const {engine,store,project,coordSession}=await setupTestWorld(t);
  const base={kind:'user_chat',projectId:project.id,sessionId:coordSession.id,status:'succeeded',createdAt:T0};
  store.put('deliveries',{...base,id:'origin',conversationOrigin:{role:'lead'}});
  store.put('deliveries',{...base,id:'linked'});
  store.put('deliveries',{...base,id:'explicit',targetRole:'worker',conversationOrigin:{role:'lead'}});
  store.put('deliveries',{...base,id:'unknown'});
  store.put('meta',{id:'legacy-linked',kind:'conversation-message',messageId:'m1',projectId:project.id,deliveryId:'linked',message:'옛 연결 질문',createdAt:T0,status:'sent'});
  store.put('meta',{id:'legacy-waiting',kind:'conversation-message',messageId:'m2',projectId:project.id,message:'옛 미발송 질문',createdAt:T0,status:'queued'});
  engine.recordStream('origin',{type:'user',text:'과거 질문'});engine.recordStream('origin',{type:'text',text:'과거 총괄 답'});
  engine.recordStream('linked',{type:'text',text:'연결 총괄 답'});
  for(const publicReq of [false,true]) {
    const view=engine.projectChatView(project.id,{role:'coordinator',limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR});
    assert.deepEqual(view.deliveries.map(d=>d.id).sort(),['legacy:m2','linked','origin']);
    const html=renderProjectChatFeed(view.deliveries,{tab:'coordinator'});
    assert.match(html,/나 → 총괄/);assert.match(html,/과거 총괄 답/);assert.match(html,/연결 총괄 답/);assert.match(html,/옛 미발송 질문/);
    assert.ok(chatEntrySnapshot(view.deliveries,{tab:'coordinator'}).seen.size>=4);
    assert.equal(engine.projectChatView(project.id,{role:'worker',actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries[0].id,'explicit');
    assert.equal(engine.projectChatView(project.id,{limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries.find(d=>d.id==='unknown').targetRole,null);
  }
});

test('a decision reply in the standard summary format (three summary lines, one fenced json) still yields the summary card and folds the json (I2)', async t => {
  const {engine,store,project,run,coordSession}=await setupTestWorld(t);
  const body=JSON.stringify({criteria:[],decision:{summary:'표준 형식 결론',reason:'근거',nextAction:'진행'}});
  const result=`결론: 표준 형식 결론\n다음 할 일: 에이전트가 진행\n근거: 확인함\n\n\`\`\`json\n${body}\n\`\`\``;
  store.put('deliveries',{id:'dstd',kind:'decision',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result,createdAt:T0});
  engine.recordStream('dstd',{type:'text',text:result});engine.recordStream('dstd',{type:'final',summary:{conclusion:'표준 형식 결론'},text:''});
  const d=engine.projectChatView(project.id,{limit:100}).deliveries.find(x=>x.id==='dstd');
  assert.match(d.decisionSummary,/표준 형식 결론/);
  assert.ok(d.entries.some(x=>x.entry.decisionJson),'the streamed text holding the fenced json is folded');
  // two fences are ambiguous and stay unparsed, as in report()
  const two=`${result}\n\n\`\`\`json\n{"criteria":[]}\n\`\`\``;
  store.put('deliveries',{id:'dtwo',kind:'decision',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:two,createdAt:T0});
  engine.recordStream('dtwo',{type:'text',text:two});
  assert.equal(engine.projectChatView(project.id,{limit:100}).deliveries.find(x=>x.id==='dtwo').decisionSummary,null);
});

test('completed decision JSON is folded and final displays its masked decision summary', async t => {
  const {engine,store,project,run,coordSession}=await setupTestWorld(t);
  const json=JSON.stringify({criteria:[],decision:{summary:'명확한 검토 결과 password=hunter2',reason:'근거'}});
  store.put('deliveries',{id:'djson',kind:'decision',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:json,createdAt:T0});
  engine.recordStream('djson',{type:'text',text:json});engine.recordStream('djson',{type:'final',summary:{conclusion:'{'},text:''});
  store.put('deliveries',{id:'normal',kind:'work',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:json,createdAt:T0});
  engine.recordStream('normal',{type:'text',text:'일반 대화'});
  for(const publicReq of [false,true]){
    const list=engine.projectChatView(project.id,{limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries,d=list.find(x=>x.id==='djson');
    assert.match(d.decisionSummary,/명확한 검토 결과/);assert.doesNotMatch(d.decisionSummary,/hunter2/);
    const html=renderProjectChatFeed([d]);assert.match(html,/원문 보기/);assert.match(html,/명확한 검토 결과/);assert.doesNotMatch(html,/hunter2/);
    assert.match(renderProjectChatFeed([list.find(x=>x.id==='normal')]),/일반 대화/);
  }
  store.put('deliveries',{id:'invalid-json',kind:'decision',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:'{broken',createdAt:T0});
  engine.recordStream('invalid-json',{type:'text',text:'{broken'});
  const invalid=engine.projectChatView(project.id,{limit:100}).deliveries.find(x=>x.id==='invalid-json');
  assert.equal(invalid.decisionSummary,null);assert.doesNotMatch(renderProjectChatFeed([invalid]), /형식 확인 불가/);
  store.put('deliveries',{id:'no-final',kind:'decision',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:json,createdAt:T0});
  engine.recordStream('no-final',{type:'text',text:json});
  const noFinal=engine.projectChatView(project.id,{limit:100}).deliveries.find(d=>d.id==='no-final');
  assert.equal(noFinal.entries.length,1);assert.equal(noFinal.entries[0].seq,store.streamSince('no-final',0,50)[0].seq);
  const noFinalHtml=renderProjectChatFeed([noFinal]);assert.match(noFinalHtml,/명확한 검토 결과/);assert.match(noFinalHtml,/원문 보기/);
  assert.equal(store.get('deliveries','djson').result,json,'raw result remains intact');
});

test('1. 프로젝트 진행 중(Worker 실행 중) 총괄에게 sendProjectChat 호출 시 차단 없이 즉시 응답하고 user -> text -> final 스트림 기록', async t => {
  const { engine, project, workerSession, coordSession, store } = await setupTestWorld(t);

  // Worker가 현재 작업 턴을 실행 중인 상태 시뮬레이션
  const workerDelivery = {
    id: 'd_work_active',
    runId: 'run_1',
    projectId: project.id,
    sessionId: workerSession.id,
    instance: workerSession.instance,
    kind: 'work',
    status: 'running',
    createdAt: T0
  };
  store.put('deliveries', workerDelivery);
  const workerController = new AbortController();
  engine.running.set(workerSession.id, {
    controller: workerController,
    promise: new Promise(resolve => workerController.signal.addEventListener('abort', resolve, { once: true })),
    runId: 'run_1',
    sessionId: workerSession.id,
    deliveryId: workerDelivery.id,
    kind: 'work',
    projectId: project.id
  });

  const reqId = id();
  const res = await engine.sendProjectChat(project.id, {
    requestId: reqId,
    targetRole: 'coordinator',
    text: '현재 작업 상황이 어떻게 되나요?'
  });

  assert.equal(res.status, 'running');
  assert.equal(res.queued, false);
  assert.equal(res.targetRole, 'coordinator');
  assert.notEqual(res.sessionId, coordSession.id, 'C4: the coordinator chat uses its own session, not the goal lead');
  assert.equal(store.get('sessions', res.sessionId).chatFor, project.id);assert.equal(store.get('sessions', res.sessionId).mode, 'read-only');

  // 멱등성 검증 (동일 requestId 재요청 시 캐시된 결과 반환)
  const dup = await engine.sendProjectChat(project.id, { requestId: reqId, text: '현재 작업 상황이 어떻게 되나요?' });
  assert.deepEqual(dup, res);
  await assert.rejects(engine.sendProjectChat(project.id, { requestId: reqId, text: '다른 메시지' }), {status:409});

  // 총괄 턴 완료 대기
  const deadline = Date.now() + 3000;
  while (store.get('deliveries', res.deliveryId)?.status === 'running' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 10));
  }

  const finished = store.get('deliveries', res.deliveryId);
  assert.equal(finished.status, 'succeeded');
  assert.ok(finished.result.includes('대화 전용 총괄 회신 완료'));

  // 스트림 검증: user -> text -> final 순서
  const rows = store.streamSince(res.deliveryId, 0, 50);
  assert.ok(rows.length >= 3);
  assert.equal(rows[0].entry.type, 'user');
  assert.equal(rows[0].entry.text, '현재 작업 상황이 어떻게 되나요?');
  assert.equal(rows[1].entry.type, 'text');
  assert.equal(rows.at(-1).entry.type, 'final');

  engine.running.delete(workerSession.id);
});

test('2. 실행 중인 세션에 sendProjectChat 호출 시 queued: true로 접수되고 턴 종료 후 자동 배수 완료 (run.status 불변)', async t => {
  const { engine, project, workerSession, store, run } = await setupTestWorld(t);

  // Worker 세션 점유
  const activeWorkDelivery = {
    id: 'd_worker_busy',
    runId: run.id,
    projectId: project.id,
    sessionId: workerSession.id,
    instance: workerSession.instance,
    kind: 'work',
    status: 'running',
    createdAt: T0
  };
  store.put('deliveries', activeWorkDelivery);
  const controller = new AbortController();
  engine.running.set(workerSession.id, {
    controller,
    promise: Promise.resolve(),
    runId: run.id,
    sessionId: workerSession.id,
    deliveryId: activeWorkDelivery.id,
    kind: 'work',
    projectId: project.id
  });

  // 실행 중인 Worker에게 채팅 발송
  const reqId = id();
  const res = await engine.sendProjectChat(project.id, {
    requestId: reqId,
    targetRole: 'worker',
    text: '작업 중인 파일이 무엇인가요?'
  });

  assert.equal(res.status, 'queued');
  assert.equal(res.queued, true);
  assert.equal(res.targetRole, 'worker');
  assert.equal(res.sessionId, workerSession.id);

  // user 스트림 항목이 즉시(0ms 지연) 기록되었는지 확인
  const queuedRows = store.streamSince(res.deliveryId, 0, 10);
  assert.equal(queuedRows.length, 1);
  assert.equal(queuedRows[0].entry.type, 'user');
  assert.equal(queuedRows[0].entry.text, '작업 중인 파일이 무엇인가요?');

  // 이전 작업 턴 종료 처리
  activeWorkDelivery.status = 'succeeded';
  store.put('deliveries', activeWorkDelivery);
  engine.running.delete(workerSession.id);

  // 자동 배수 실행
  await engine.tick();

  const deadline = Date.now() + 3000;
  while (store.get('deliveries', res.deliveryId)?.status !== 'succeeded' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 10));
  }

  const finishedChat = store.get('deliveries', res.deliveryId);
  assert.equal(finishedChat.status, 'succeeded');

  // 목표 상태 머신 불변 확인
  const currentRun = store.get('runs', run.id);
  assert.equal(currentRun.status, 'working', '사용자 채팅이 목표 완료 상태를 오염시키지 않음');
});

test('3. 라운드테이블 감독기 발송(supervisor) 기록 및 actor: PUBLIC_ACTOR 조회 시 비밀 경로/도구 세부 내용 은닉', async t => {
  const { engine, project, store } = await setupTestWorld(t);

  const deliveryId = id();
  store.put('deliveries', {
    id: deliveryId,
    projectId: project.id,
    runId: 'run_1',
    sessionId: 's_worker',
    kind: 'work',
    status: 'succeeded',
    createdAt: T0
  });

  // supervisor, tool, tool_result 스트림 기록
  engine.recordStream(deliveryId, {
    type: 'supervisor',
    subtype: 'work',
    summary: '실행에게 작업 지시 전달',
    text: '비밀 토큰 sk-supersecret-token 및 내부 경로 /private/secret.env 참조'
  });
  engine.recordStream(deliveryId, {
    type: 'tool',
    tool: 'Bash',
    target: 'cat /private/secret.env'
  });
  engine.recordStream(deliveryId, {
    type: 'tool_result',
    text: 'SECRET_API_KEY=123456789'
  });

  // 로컬 내부 조회 (streamView)
  const localView = engine.streamView(deliveryId, { actor: LOCAL_ACTOR });
  assert.equal(localView.entries[0].entry.type, 'supervisor');
  assert.ok(localView.entries[0].entry.text.length > 0);

  // 공개 요청(actor: PUBLIC_ACTOR) 조회
  const pubView = engine.streamView(deliveryId, { actor: PUBLIC_ACTOR });
  const supEntry = pubView.entries[0].entry;
  assert.equal(supEntry.type, 'supervisor');
  assert.equal(supEntry.summary, '실행에게 작업 지시 전달');
  assert.equal(supEntry.text, '', '공개 화면에서는 supervisor 본문 속 로컬 경로 노출을 위해 text가 비어 있어야 함');

  const toolEntry = pubView.entries[1].entry;
  assert.equal(toolEntry.type, 'tool');
  assert.equal(toolEntry.hidden, true);
  assert.equal(toolEntry.target, undefined);

  const resultEntry = pubView.entries[2].entry;
  assert.equal(resultEntry.type, 'tool_result');
  assert.equal(resultEntry.hidden, true);
  assert.equal(resultEntry.text, undefined);

  // projectChatView 검증
  const chatView = engine.projectChatView(project.id, { actor: PUBLIC_ACTOR });
  assert.equal(chatView.project.id, project.id);
  assert.ok(chatView.participants.coordinator);
  assert.ok(chatView.participants.worker);
  assert.ok(chatView.participants.reviewer);
  const matchedDelivery = chatView.deliveries.find(d => d.id === deliveryId);
  assert.ok(matchedDelivery);
  assert.equal(matchedDelivery.entries[0].entry.type, 'supervisor');
  assert.equal(matchedDelivery.entries[0].entry.text, '');
});

test('4. 대화가 지침을 변경하지 않고 코드베이스 맥락은 보존한다', async t => {
  const { engine, project, store } = await setupTestWorld(t);

  await engine.sendProjectChat(project.id, {
    requestId: id(),
    targetRole: 'coordinator',
    text: '테스트 가이드라인을 엄격히 준수해 주세요.'
  });

  while (engine.running.size > 0) await new Promise(r => setTimeout(r, 10));

  const updatedProject = store.get('projects', project.id);
  assert.equal(updatedProject.userGuidance, undefined);
  const summary = stateOverview({ projects: [updatedProject], runs: [], sessions: [], archivedSessions: [], deliveries: [] });
  const pSummary = summary.projects[0];
  assert.ok(pSummary.intake.codebaseProfile, 'INTAKE 허용 목록에 codebaseProfile이 포함되어야 함');
  assert.equal(pSummary.intake.codebaseProfile.summary, '프로젝트 프로필');

  // Memory Projector 검증
  const projected = projectItems({
    project: updatedProject,
    runs: [],
    deliveries: [],
    sourceInstanceId: 'inst_test'
  });
  assert.equal(projected.items.some(item => item.verification?.outcome === 'user_guidance'), false);

  const codebaseItem = projected.items.find(item => item.id.startsWith('m_') && item.kind === 'context' && item.verification?.limitations?.[0]?.includes('총괄 코드베이스'));
  assert.ok(codebaseItem, 'codebaseProfile이 메모리 context로 투영되어야 함');
});

test('5. 실제 startServer HTTP 경유로 POST /api/projects/:id/chat 및 POST /api/projects/:id/intake/plan-candidate/:index 200 처리 검증', async t => {
  const { engine, project, store, root } = await setupTestWorld(t);
  const web = await startServer({ store, engine, port: 0, defaultCwd: root, onDiagnostic: () => {} });
  t.after(async () => { await web.close(); });
  const authHeaders = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${web.adminToken}`,
    'Origin': web.origin
  };

  // 1) POST /api/projects/:id/chat 호출 검증
  const chatRes = await fetch(`${web.origin}/api/projects/${encodeURIComponent(project.id)}/chat`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: id(),
      targetRole: 'coordinator',
      text: 'HTTP 경유 실시간 대화 전송'
    })
  });
  assert.equal(chatRes.status, 200);
  const chatData = await chatRes.json();
  assert.ok(chatData.deliveryId);
  assert.equal(chatData.targetRole, 'coordinator');

  while (engine.running.size > 0) await new Promise(r => setTimeout(r, 10));

  // 2) POST /api/projects/:id/intake/plan-candidate/:index 호출 검증
  const snapshot = engine.intakePlanSnapshot(store.get('projects', project.id));
  const candidateRes = await fetch(`${web.origin}/api/projects/${encodeURIComponent(project.id)}/intake/plan-candidate/0`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      planDigest: snapshot.digest,
      title: 'HTTP로 변경된 후보 제목',
      verifyCommand: 'npm run test:fast',
      files: ['src/fast.js'],
      minutes: 60,
      delegateDecision: true
    })
  });
  assert.equal(candidateRes.status, 200);
  const candidateData = await candidateRes.json();
  assert.ok(candidateData.digest);

  const updatedProject = store.get('projects', project.id);
  assert.equal(updatedProject.intake.firstGoals[0].title, 'HTTP로 변경된 후보 제목');
  assert.equal(updatedProject.intake.goalChoices[0].verifyCommand, 'npm run test:fast');
  assert.deepEqual(updatedProject.intake.goalChoices[0].files, ['src/fast.js']);
  assert.equal(updatedProject.intake.goalChoices[0].minutes, 60);
  assert.equal(updatedProject.intake.goalChoices[0].delegateDecision, true);
});


test('같은 세션의 대화는 순차 실행되고 중지된 대기 요청은 전송하지 않는다', async t => {
  const {engine, project, store, coordSession} = await setupTestWorld(t);
  let release; const gate=new Promise(resolve=>{release=resolve;}); let calls=0;
  engine.adapters.deliver=async (_session,_delivery,{beforeDispatch})=>{calls++; await gate; beforeDispatch(); return {status:'succeeded',result:'ok'};};
  const first=await engine.sendProjectChat(project.id,{requestId:id(),text:'첫 번째'});
  const second=await engine.sendProjectChat(project.id,{requestId:id(),text:'두 번째'});
  assert.equal(calls,1);assert.equal(store.get('deliveries',second.deliveryId).status,'queued');
  const current=store.get('projects',project.id);current.stopGeneration=1;store.put('projects',current);
  release();while(engine.running.size)await new Promise(r=>setTimeout(r,5));
  assert.equal(store.get('deliveries',first.deliveryId).status,'not_sent');
  assert.equal(store.get('deliveries',second.deliveryId).status,'held');assert.equal(calls,1);
});

test('운영 대화 원문과 대기 상태를 통합 이력에 보존한다', async t => {
  const {engine, project, store, coordSession}=await setupTestWorld(t);
  store.put('meta',{id:'conversation:test',kind:'conversation-message',messageId:'old',projectId:project.id,sessionId:coordSession.id,message:'이전 질문',status:'queued',createdAt:T0});
  const entry=engine.projectChatView(project.id).deliveries.find(d=>d.id==='legacy:old');
  assert.equal(entry.status,'queued');assert.equal(entry.entries[0].entry.text,'이전 질문');
  store.recover(T0);assert.equal(store.get('meta','conversation:test').status,'held');
});

test('같은 총괄을 공유하는 프로젝트의 접수 준비 중에도 대화는 대화 전용 세션으로 바로 나간다', async t => {
  const {engine,project,store,coordSession}=await setupTestWorld(t);
  const other=engine.startIntakeSetup({requirement:'공유 총괄'});
  other.intake.lead={sessionId:coordSession.id};store.put('projects',other);
  engine.intakeJobs=new Map([[other.id,Promise.resolve()]]);
  let calls=0;engine.adapters.deliver=async()=>{calls++;return {status:'succeeded',result:'ok'};};
  const sent=await engine.sendProjectChat(project.id,{requestId:id(),text:'준비 중 질문'});
  // C4: the chat has its own session, so another project's intake round on the shared lead no longer holds it back.
  while(engine.running.size)await new Promise(r=>setTimeout(r,5));
  assert.equal(store.get('deliveries',sent.deliveryId).status,'succeeded');assert.equal(calls,1);
});

test('이전 버전에서 바인딩 대기였던 대화만 재시작 때 보류한다', async t => {
  const {store,project,coordSession}=await setupTestWorld(t);
  for(const kind of ['user_chat','work'])store.put('deliveries',{id:`old-${kind}`,kind,projectId:project.id,sessionId:coordSession.id,runId:null,status:'waiting_for_binding'});
  store.recover(T0);
  assert.equal(store.get('deliveries','old-user_chat').status,'held');
  assert.equal(store.get('deliveries','old-work').status,'waiting_for_binding');
});

test('첨부 읽기 중 접수가 총괄을 보유해도 대화는 대화 전용 세션으로 먼저 나간다', async t => {
  const {engine,project,store,run,coordSession}=await setupTestWorld(t);
  store.purge('runs',run.id);
  const intakeProject=store.get('projects',project.id);intakeProject.intake.questions=[];intakeProject.intake.round=0;intakeProject.intake.sources={};store.put('projects',intakeProject);
  const other=engine.startIntakeSetup({requirement:'같은 총괄'});other.intake.lead={sessionId:coordSession.id};store.put('projects',other);
  let release,entered;const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
  engine.readAttachments=async()=>{entered();await gate;return [];};
  const kinds=[];engine.adapters.deliver=async(_session,delivery)=>{kinds.push(delivery.kind);return {status:'succeeded',result:delivery.kind==='intake' ? JSON.stringify({fields:{},questions:[],complete:true}) : '답변'};};
  const intake=engine.intakeRound(project.id);await started;
  const chat=await engine.sendProjectChat(other.id,{requestId:id(),text:'문의'});
  for(let i=0;i<200&&store.get('deliveries',chat.deliveryId).status!=='succeeded';i++)await new Promise(r=>setTimeout(r,5));      // C4: the chat runs on its own session while the intake keeps the lead
  assert.ok(kinds.includes('user_chat'),'the chat did not wait for the intake');assert.equal(store.get('deliveries',chat.deliveryId).status,'succeeded');
  release();await intake;while(engine.running.size)await new Promise(r=>setTimeout(r,5));
  assert.deepEqual([...kinds].sort(),['intake','user_chat'],store.get('projects',project.id).intake.error);
  const d=store.where('deliveries','projectId',project.id).find(x=>x.kind==='intake');assert.ok(d.intakeAccepted?.bodyHash);
  engine.recordStream(d.id,{type:'text',text:d.result});
  const shown=()=>engine.projectChatView(project.id,{limit:100}).deliveries.find(x=>x.id===d.id);
  assert.match(shown().decisionCard.conclusion,/질문 0개/);assert.ok(shown().entries.some(x=>x.entry.decisionJson));
  const changed=store.get('deliveries',d.id);changed.result+=' ';store.put('deliveries',changed);
  assert.equal(shown().decisionCard,null);assert.ok(!shown().entries.some(x=>x.entry.decisionJson));
});

test('participant availability separates uncertain, disconnected, actual work and idle including reviewer', async t => {
  const w = await setupTestWorld(t);
  const project = w.store.get('projects', w.project.id);
  const reviewer = { ...w.coordSession, id:'availability-reviewer', state:'idle' };
  w.store.put('sessions',reviewer);
  const run=w.store.get('runs',w.run.id);run.reviewerId=reviewer.id;w.store.put('runs',run);
  project.roles = { ...(project.roles || {}), reviewerSessionId:reviewer.id };
  w.store.put('projects',project);
  const state = () => w.engine.projectChatView(project.id).participants.reviewer;
  assert.equal(state().availability,'idle');
  w.store.put('deliveries',{id:'availability-delivery',projectId:project.id,sessionId:reviewer.id,status:'uncertain',createdAt:T0,kind:'user_chat'});
  assert.equal(state().availability,'uncertain');
  assert.equal(state().busy,false);
  const d=w.store.get('deliveries','availability-delivery');d.status='running';w.store.put('deliveries',d);
  assert.equal(state().availability,'working');
  d.status='succeeded';w.store.put('deliveries',d);
  reviewer.state='disconnected';w.store.put('sessions',reviewer);
  assert.equal(state().availability,'disconnected');
  reviewer.state='unknown';w.store.put('sessions',reviewer);
  assert.equal(state().availability,'uncertain');
});

test('C4: an active user chat (own session) does not queue requestDecision on the lead: both run at the same time and finish', async t => {
  const {engine,store,run,coordSession,workerSession}=await setupTestWorld(t);
  const nativeId='11111111-1111-4111-8111-111111111111';
  coordSession.nativeId=nativeId;store.put('sessions',coordSession);
  let releaseChat, chatStarted;
  const gate=new Promise(r=>{releaseChat=r;}), entered=new Promise(r=>{chatStarted=r;});
  const kinds=[];
  engine.adapters.deliver=async(_session,delivery)=>{
    kinds.push(delivery.kind);
    if(delivery.kind==='user_chat'){chatStarted();await gate;return {status:'succeeded',nativeId:'22222222-2222-4222-8222-222222222222',result:'대화 답변'};}      // the chat session is a different agent with its own thread
    return {status:'succeeded',nativeId,result:JSON.stringify({decision:{action:'ask_user',summary:'결정 필요',reason:'확인',recommendation:'확인',nextAction:'확인',options:[{label:'계속',impact:'없음'}]},criteria:[]})};
  };
  const freshRun=store.get('runs',run.id);
  delete freshRun.coordinatorId;
  Object.assign(freshRun,{sessionId:coordSession.id,workerId:workerSession.id,cwd:coordSession.cwd,status:'evaluating',startedAt:T0,messages:0,iteration:0,
    limits:{durationMs:3600000,messages:30,iterations:10,noProgress:2}});
  store.put('runs',freshRun);
  const chat=await engine.sendProjectChat(run.projectId,{requestId:id(),text:'진행 상황?'});
  await entered;
  engine.requestDecision(freshRun);store.put('runs',freshRun);
  assert.ok(freshRun.decisionNotice?.deliveryId);
  const decisionId=freshRun.decisionNotice.deliveryId;
  try {
  await engine.tick();      // the scheduler sends the queued decision request (the lead is free: the chat is on its own session)
  for(let i=0;i<200&&['queued','claimed'].includes(store.get('deliveries',decisionId).status);i++)await new Promise(r=>setTimeout(r,10));
  assert.notEqual(store.get('deliveries',decisionId).status,'queued','the decision request is not held behind the chat (21:28 overlap)');
  assert.notEqual(store.get('deliveries',decisionId).sessionId,store.get('deliveries',chat.deliveryId).sessionId,'two different sessions');
  } finally { releaseChat(); }
  for(let i=0;i<200&&engine.running.size;i++)await new Promise(r=>setTimeout(r,10));
  assert.deepEqual([...kinds].sort(),['decision','user_chat']);
  assert.equal(store.get('deliveries',chat.deliveryId).status,'succeeded');
  assert.equal(store.get('deliveries',freshRun.decisionNotice.deliveryId).status,'succeeded');
});

test('queued chat dispatches when new session binds nativeId on its first turn without turning held', async t => {
  const {engine,store,project,coordSession}=await setupTestWorld(t);
  delete coordSession.nativeId;store.put('sessions',coordSession);
  engine.intakeJobs=new Map([[project.id,Promise.resolve()]]);
  let calls=0;
  engine.adapters.deliver=async()=>{calls++;return {status:'succeeded',nativeId:'11111111-1111-4111-8111-111111111111',result:'첫 답변'};};
  const chat=await engine.sendProjectChat(project.id,{requestId:id(),text:'첫 인사'});
  // C4: the chat has its own session (no nativeId yet), so the lead's intake round does not hold it
  while(engine.running.size)await new Promise(r=>setTimeout(r,5));
  assert.equal(calls,1);
  assert.equal(store.get('deliveries',chat.deliveryId).status,'succeeded');
});

test('work and review structured JSON is folded while verified fields and natural code remain visible',async t=>{
 const {engine,store,project,run,coordSession}=await setupTestWorld(t);
 for(const [kind,key] of [['work','worker-json'],['review','review-json']]){
  const body=JSON.stringify({criteria:[{id:'task',passed:true,reason:'명시 근거'}],resultPacket:{verification:['검증 확인']}});
  store.put('deliveries',{id:key,kind,projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:body,createdAt:T0});
  engine.recordStream(key,{type:'text',text:body});engine.recordStream(key,{type:'text',text:'자연어 설명\n```js\nconst x = 1;\n```'});engine.recordStream(key,{type:'final',text:'완료'});
 }
 for(const publicReq of [false,true])for(const id of ['worker-json','review-json']){
  const d=engine.projectChatView(project.id,{limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries.find(x=>x.id===id),html=renderProjectChatFeed([d]);
  assert.match(html,/원문 보기/);if(!publicReq){assert.match(html,/모델 보고: 항목 1개 · 통과 1개/);assert.match(html,/명시 근거/);}assert.match(html,/자연어 설명/);assert.match(html,/const x = 1;/);
 }
});

test('a JSON example not bound to the saved delivery stays readable as ordinary text',async t=>{
 const {engine,store,project,run,coordSession}=await setupTestWorld(t),example=JSON.stringify({criteria:[{id:'example',passed:true,reason:'예시'}]});
 store.put('deliveries',{id:'example-json',kind:'work',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:'다른 실제 결과',createdAt:T0});
 engine.recordStream('example-json',{type:'text',text:example});const d=engine.projectChatView(project.id,{limit:100}).deliveries.find(x=>x.id==='example-json');
 const html=renderProjectChatFeed([d]);assert.match(html,/&quot;example&quot;/);assert.doesNotMatch(html,/원문 보기/);
});

test('long bound JSON stays folded in public and local final rows while completion stays visible',async t=>{
 const {engine,store,project,run,coordSession}=await setupTestWorld(t),body=JSON.stringify({criteria:[],resultPacket:{verification:['x'.repeat(5000)]}});
 const delivery={id:'long-json-final',kind:'work',projectId:project.id,runId:run.id,sessionId:coordSession.id,status:'succeeded',result:body,createdAt:T0};store.put('deliveries',delivery);
 engine.recordStream(delivery.id,{type:'text',text:body});engine.finishStream(delivery.id,delivery);
 for(const publicReq of [false,true]){
  const d=engine.projectChatView(project.id,{limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries.find(x=>x.id===delivery.id),html=renderProjectChatFeed([d]);
  assert.match(html,/원문 보기 \(일부\)/);assert.match(html,/chat-final/);assert.match(html,/data-chat-row=.*long-json-final/);
  assert.doesNotMatch(html.split('chat-final').at(-1),/&quot;criteria&quot;/);
 }
});

test('historical single-round intake is summarized only when saved quote and question evidence match',async t=>{
 const {engine,store,project,run,coordSession}=await setupTestWorld(t);store.purge('runs',run.id);
 const p=store.get('projects',project.id),quote='결과를 확인할 수 있는 충분히 긴 사양입니다';
 Object.assign(p.intake,{status:'confirmed',round:1,requirement:quote,questions:[],spec:{outcome:quote},sources:{outcome:{kind:'quote',quote}},lead:{sessionId:coordSession.id}});delete p.intake.attachments;store.put('projects',p);
 const raw=JSON.stringify({fields:{outcome:{value:'모델이 임의로 쓴 다른 값',quote}},questions:[],complete:true});
 const original={id:'historic-intake',projectId:p.id,runId:null,sessionId:coordSession.id,kind:'intake',status:'succeeded',evaluated:true,result:raw,createdAt:T0};store.put('deliveries',original);engine.recordStream(original.id,{type:'text',text:raw});
 const view=(publicReq=false)=>engine.projectChatView(p.id,{limit:100,actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR}).deliveries.find(x=>x.id===original.id);
 assert.match(view().decisionCard.conclusion,/질문 0개/);assert.match(view().decisionCard.conclusion,/충분히 긴 사양/);assert.doesNotMatch(view().decisionCard.conclusion,/임의로 쓴/);
 assert.ok(view().entries.some(x=>x.entry.decisionJson));assert.match(renderProjectChatFeed([view()]),/원문 보기/);assert.equal(view(true).decisionCard,null);assert.equal(store.get('deliveries',original.id).intakeAccepted,undefined);
 const baseline=structuredClone(p),variants=[
  x=>{x.intake.round=2;},x=>{x.intake.spec.outcome+=' 변경';},x=>{x.intake.sources.outcome.quote+=' 변경';},
  x=>{x.intake.questions=[{id:'unexpected'}];},x=>{x.intake.attachments=[{id:'attachment'}];},x=>{x.intake.lead.sessionId='other';}
 ];
 for(const change of variants){const changed=structuredClone(baseline);change(changed);store.put('projects',changed);assert.equal(view().decisionCard,null);assert.ok(!view().entries.some(x=>x.entry.decisionJson));}
 store.put('projects',baseline);for(const changes of [{status:'abandoned'},{evaluated:false},{result:'{"unknown":true}'}]){store.put('deliveries',{...original,...changes});assert.equal(view().decisionCard,null);assert.ok(!view().entries.some(x=>x.entry.decisionJson));}
 store.put('deliveries',original);store.put('deliveries',{...original,id:'second-intake'});assert.equal(view().decisionCard,null);assert.ok(!view().entries.some(x=>x.entry.decisionJson));
});
