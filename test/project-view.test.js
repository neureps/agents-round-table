import test from 'node:test';
import assert from 'node:assert/strict';
import { pauseMemoText, handoffTemplate, sessionBoxes, renderSessionBoxes, remoteSessionBoxes, renderRemoteSessionBoxes, projectPauseSummary, pauseBanner, checkpointRows, renderCheckpoint, renderResumeResults } from '../public/views/render-project.js';
import { remoteCards } from '../public/views/render-remote-cards.js';

test('remote project with no goals remains visible as a read-only received bundle', () => {
  const html = remoteCards({id:'device-id',name:'<WSL>',stale:true,receivedAt:1,snapshot:{projects:[{id:'project-id',name:'<new>',runs:[]}]}});
  assert.match(html, /&lt;WSL&gt;/); assert.match(html, /&lt;new&gt;/); assert.match(html, /관측 목표 0개/);
  assert.match(html, /오래된 상태/); assert.match(html, /device-id/); assert.match(html, /project-id/);
  assert.doesNotMatch(html, /<button|data-project=|<WSL>/);
  assert.equal(remoteCards({id:'none',name:'none',snapshot:null}), '');
  const collision = remoteCards({id:'other-device',name:'other',snapshot:{projects:[{id:'project-id',name:'same',runs:[]}]}});
  assert.match(html, /data-remote-peer="device-id" data-remote-project="project-id"/);
  assert.match(collision, /data-remote-peer="other-device" data-remote-project="project-id"/);
  assert.doesNotMatch(collision, /data-project=|data-new-goal/);
});

const labels = { prepared: '시작 준비', idle: '유휴 · 수신 가능', working: '작업 중', disconnected: '끊김 · 재연결 필요', unknown: '확인 불가', approval_required: '권한 확인 필요' };
const uuid = n => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const session = (n, extra = {}) => ({ id: uuid(n), name: `session-${n}`, provider: 'codex', role: 'coordinator', state: 'idle', nativeId: uuid(n + 1), connection: 'app-server', transport: 'managed', ...extra });
const run = (n, extra = {}) => ({ id: uuid(`r${n}`.length > 1 ? n : n), projectId: 'p1', goal: `goal ${n}`, status: 'waiting_result', sessionId: uuid(1), reviewerId: null, workerId: null, ...extra });

test('boxes read "role/name (provider)", dedupe sessions and skip ended goals', () => {
  const state = {
    sessions: [
      session(1, { name: 'ar-lab-box' }),
      session(2, { name: 'review-gpu-box', provider: 'claude', role: 'reviewer' }),
      session(3, { name: 'gone' }),
      session(4, { name: 'gem', provider: 'gemini', role: 'actor' })
    ],
    runs: [
      run(1, { sessionId: uuid(1), reviewerId: uuid(2) }),
      run(2, { id: uuid(9), sessionId: uuid(1), reviewerId: uuid(2) }),
      run(3, { id: uuid(8), status: 'completed', sessionId: uuid(3) }),
      run(4, { id: uuid(7), status: 'paused', sessionId: uuid(4) }),
      run(5, { id: uuid(6), projectId: 'other', sessionId: uuid(3) })
    ],
    deliveries: []
  };
  const boxes = sessionBoxes(state, 'p1', labels);
  assert.deepEqual(boxes.map(b => b.text), ['총괄/ar-lab-box (Codex)', '리뷰/review-gpu-box (Claude)', '실행/gem (Gemini)']);
  assert.equal(sessionBoxes(state, 'nope', labels).length, 0);
  assert.equal(renderSessionBoxes([]), '');
});

test('worker of a goal is labelled 실행 even when its own role says otherwise', () => {
  const state = { sessions: [session(1), session(2, { name: 'worker', role: 'custom' })], runs: [run(1, { sessionId: uuid(1), workerId: uuid(2) })], deliveries: [] };
  assert.deepEqual(sessionBoxes(state, 'p1', labels).map(b => b.text), ['총괄/session-1 (Codex)', '실행/worker (Codex)']);
});

test('green only for prepared/idle/working; every other state is red; symbols and exact labels accompany colour', () => {
  const states = ['prepared', 'idle', 'working', 'disconnected', 'unknown', 'approval_required', 'something_new'];
  const sessions = states.map((state, i) => session(i + 1, { state, name: `s${i}` }));
  const boxes = sessionBoxes({ sessions, runs: sessions.map((s, i) => run(i + 1, { id: uuid(`${i}`), sessionId: s.id })), deliveries: [] }, 'p1', labels);
  assert.deepEqual(boxes.map(b => b.alive), [true, true, true, false, false, false, false]);
  const html = renderSessionBoxes(boxes);
  assert.equal((html.match(/session-box alive/g) || []).length, 3);assert.equal((html.match(/session-box down/g) || []).length, 4);
  assert.equal((html.match(/>●</g) || []).length, 3);assert.equal((html.match(/>✕</g) || []).length, 4);
  assert.match(html, /title="[^"]*끊김 · 재연결 필요 · 55555555/);assert.match(html, /aria-label="에이전트 [^"]*app-server/);
  assert.match(boxes[5].detail, /권한 확인 필요/);assert.match(boxes[6].detail, /something_new/);
});

test('working mark follows claimed/running deliveries or a running execution, not idle sessions', () => {
  const sessions = [session(1, { name: 'busy' }), session(2, { name: 'exec', role: 'actor' }), session(3, { name: 'quiet', role: 'reviewer' })];
  const state = { sessions, runs: [run(1, { sessionId: uuid(1), workerId: uuid(2), reviewerId: uuid(3) })],
    deliveries: [{ sessionId: uuid(1), status: 'running' }, { sessionId: uuid(3), status: 'succeeded' }],
    resources: { scheduler: { reservations: [{ status: 'running', sessionId: uuid(3) }, { status: 'queued', sessionId: uuid(4) }] } } };
  const boxes = sessionBoxes(state, 'p1', labels);
  assert.deepEqual(boxes.map(b => [b.name, b.working]), [['busy', true], ['exec', true], ['quiet', false]]);
  const html = renderSessionBoxes(boxes);assert.equal((html.match(/work-tag/g) || []).length, 2);assert.match(html, /session-box alive working/);
  const claimed = sessionBoxes({ ...state, deliveries: [{ sessionId: uuid(3), status: 'claimed' }], resources: null }, 'p1', labels);
  assert.equal(claimed.find(b => b.name === 'quiet').working, true);
});

test('names and details are HTML-escaped', () => {
  const html = renderSessionBoxes(sessionBoxes({ sessions: [session(1, { name: '<img src=x onerror=alert(1)>' })], runs: [run(1)], deliveries: [] }, 'p1', labels));
  assert.doesNotMatch(html, /<img/);assert.match(html, /&lt;img/);
});

test('unassigned goals are shown for the unassigned view only', () => {
  const state = { sessions: [session(1)], runs: [run(1, { projectId: null })], deliveries: [] };
  assert.equal(sessionBoxes(state, 'unassigned', labels).length, 1);assert.equal(sessionBoxes(state, 'p1', labels).length, 0);
});

test('remote boxes are read-only, red when the peer is stale, and omitted without snapshot sessions', () => {
  const project = { runs: [{ id: uuid(1), status: 'waiting_result', sessionId: uuid(5) }, { id: uuid(2), status: 'completed', sessionId: uuid(6) }], sessions: [{ id: uuid(5), nativeId: uuid(7), provider: 'claude', interface: 'app', state: 'idle' }, { id: uuid(6), nativeId: uuid(8), provider: 'codex', state: 'idle' }] };
  const live = remoteSessionBoxes({ receivedAt: Date.now(), stale: false }, project, labels);
  assert.equal(live.length, 1);assert.equal(live[0].alive, true);assert.match(live[0].text, /^참여 기기의 에이전트 77777777 \(Claude\)$/);assert.match(live[0].detail, /보기 전용/);
  const html = renderRemoteSessionBoxes(live);assert.match(html, /session-box alive remote/);assert.doesNotMatch(html, /button|onclick|href/);
  const stale = remoteSessionBoxes({ receivedAt: 1760000000000, stale: true }, project, labels);
  assert.equal(stale[0].alive, false);assert.match(renderRemoteSessionBoxes(stale), /session-box down remote[\s\S]*✕[\s\S]*연결 끊김 · 마지막 확인/);
  const named = remoteSessionBoxes({ receivedAt: Date.now(), stale: false }, { ...project, sessions: [{ ...project.sessions[0], name: 'review-gpu-box', role: 'reviewer' }, project.sessions[1]] }, labels);
  assert.equal(named[0].text, '리뷰/review-gpu-box (Claude)', 'a newer peer shows role and name');
  assert.equal(remoteSessionBoxes({ receivedAt: Date.now(), stale: false }, { ...project, sessions: [{ ...project.sessions[0], name: '', role: null }] }, labels)[0].text, '참여 기기의 에이전트 77777777 (Claude)', 'an older peer falls back to the ID');
  assert.equal(remoteSessionBoxes({ stale: false }, { runs: project.runs, sessions: [] }, labels).length, 0);
  assert.equal(remoteSessionBoxes({ stale: false }, { runs: [] }, labels).length, 0);
});

const paused = (n, extra = {}) => run(n, { id: uuid(`${n}`), status: 'paused', projectPause: { id: 'pause-1', at: 1760000000000, resumeAs: 'resume' }, ...extra });
test('pause summary offers pause only for pausable goals and blocks resume while finishing', () => {
  const idle = { runs: [run(1)], sessions: [], deliveries: [], pauses: {} };
  assert.deepEqual([projectPauseSummary(idle, 'p1').canPause, projectPauseSummary(idle, 'p1').canResume], [true, false]);
  const finished = { runs: [run(1, { status: 'completed' }), run(2, { id: uuid(2), status: 'paused' })] };
  assert.equal(projectPauseSummary(finished, 'p1').canPause, false);
  const pausing = { runs: [paused(1, { status: 'pausing' }), paused(2)], pauses: { [uuid('1')]: { inflight: [{}, {}] } } };
  const summary = projectPauseSummary(pausing, 'p1');
  assert.equal(summary.pausing, 1);assert.equal(summary.inflight, 2);assert.equal(summary.resumeWaits, true);assert.equal(summary.canResume, false);
  assert.match(pauseBanner(summary, 1760000000000 + 83000), /일시정지 중[\s\S]*마무리 2건[\s\S]*1분 23초/);
  const done = projectPauseSummary({ runs: [paused(1), paused(2)] }, 'p1');
  assert.deepEqual([done.canResume, done.paused], [true, 2]);assert.match(pauseBanner(done), /일시정지됨[\s\S]*목표 2개/);
  assert.equal(pauseBanner(projectPauseSummary(idle, 'p1')), '');
  assert.equal(projectPauseSummary({ runs: [run(1, { projectId: null })] }, 'unassigned').canPause, false);
});

test('checkpoint table shows where each session stopped, release state and resume target', () => {
  const run1 = paused(1,
    { goal: 'Train <model>',
      pauseCheckpoint: { resumeAs: 'resume',
        goal: {
          passed: 1,
          total: 3,
          iteration: 2,
          messages: 4,
          remaining: ['cond B', 'cond C'],
          savedResult: true,
          reviewPending: true,
          uncertain: 1,
          reservations: [{ id: 'a', release: 'pending' }]
        },
        sessions: [{ sessionId: uuid(1), name: 'ar-mac', provider: 'codex', role: 'primary', lastDelivery: { kind: 'work', status: 'succeeded', at: 1760000100000, summary: 'wrote part one' }, lastTurnId: 'abcdef1234567890', finishedDuringPause: [{ id: 'd1' }] },
      { sessionId: uuid(2), name: 'rev', provider: 'claude', role: 'reviewer', lastDelivery: null, lastTurnId: null, finishedDuringPause: [] }] } });
  const state = { runs: [run1], sessions: [session(1, { role: 'coordinator', state: 'idle' }), session(2, { state: 'disconnected', role: 'reviewer' })], pauses: { [run1.id]: { release: [{ id: 'a', release: 'released' }] } } };
  const rows = checkpointRows(state, 'p1', labels);
  assert.deepEqual(rows.map(r => r.type), ['goal', 'session', 'session']);
  assert.deepEqual(rows.filter(r => r.type === 'goal')[0].reservations, ['해제 완료'], 'live release state wins over the saved one');
  assert.match(rows[1].where, /작업 완료 · .*wrote part one/);assert.equal(rows[2].where, '아직 완료한 작업 없음');assert.equal(rows[2].role, '리뷰');assert.equal(rows[2].status, '끊김 · 재연결 필요');
  const html = renderCheckpoint(rows);
  assert.match(html, /에이전트[\s\S]*역할[\s\S]*어디까지[\s\S]*상태/);assert.match(html, /Train &lt;model&gt;/);assert.match(html, /마지막 turn abcdef12/);assert.match(html, /저장된 결과를 재개 후 먼저 검증/);assert.match(html, /리뷰 요청은 재개 후 진행/);assert.match(html, /결과를 모르는 요청 1건/);
  const pending = checkpointRows({ ...state, pauses: {} }, 'p1', labels).find(r => r.type === 'goal');assert.deepEqual(pending.reservations, ['참여 기기에 해제 전달 대기']);
  assert.equal(renderCheckpoint([]), '');assert.equal(checkpointRows({ runs: [paused(1)] }, 'p1').length, 0, 'no table until a checkpoint exists');
});

test('resume results list held goals with their reasons', () => {
  const html = renderResumeResults([{ goal: 'A', outcome: 'resumed' }, { goal: 'B <x>', outcome: 'held', reason: '담당 에이전트를 먼저 재연결하세요.' }]);
  assert.match(html, /A — <span class="badge success">재개됨/);assert.match(html, /B &lt;x&gt; — <span class="badge warning">보류<\/span> 담당 에이전트/);
  assert.equal(renderResumeResults([]), '');
});

test('the pause memo head lists where every agent stopped and keeps the journal template for the user below it',()=>{
  const run1=paused(
    1,
    {
      goal:'Train model',
      pauseCheckpoint:{
        at:1760000200000,
        resumeAs:'awaiting_user',
        goal:{
          passed:1,
          total:3,
          iteration:2,
          messages:4,
          remaining:['cond B'],
          savedResult:false,
          reviewPending:true,
          uncertain:0,
          reservations:[{id:'a',release:'released'}]
        },
        sessions:[
          {
            sessionId:uuid(1),
            name:'ar-mac',
            provider:'codex',
            role:'primary',
            lastDelivery:{kind:'work',status:'succeeded',at:1760000100000,summary:'wrote part one'},
            finishedDuringPause:[]
          }
        ]
      }
    }
  );
  const state={runs:[run1],sessions:[session(1)],pauses:{}};
  const memo=pauseMemoText(state,'p1',labels);
  assert.match(memo,/^\[프로젝트 일시정지 지점 · /);assert.match(memo,/- Train model · 조건 1\/3 · 회차 2 · 요청 4회 · 재개 시 사용자 결정 대기로 복귀/);
  assert.match(memo,/남은 조건: cond B/);assert.match(memo,/예약: 해제 완료/);assert.match(memo,/리뷰 요청은 재개 후 진행/);assert.match(memo,/· ar-mac \(총괄\): 작업 완료 · .*wrote part one/);
  assert.equal(pauseMemoText({runs:[],sessions:[]},'p1',labels),'');
  assert.match(handoffTemplate(),/^완료 지점:\n남은 작업:\n역할별 다음 행동:\n근거 파일·커밋:\n재개 조건·금지 사항:$/);
});

test('an agent box notes the hardware it currently uses under a promise-based reservation', () => {
  const sessions = [session(1, { name: 'user-agent', nativeId: 'native-1' }), session(2, { name: 'idle-agent', role: 'actor', nativeId: 'native-2' })];
  const state = { sessions, runs: [run(1, { sessionId: uuid(1), workerId: uuid(2) })], deliveries: [],
    resources: { scheduler: { resources: [{ id: 'hw1', name: 'RTX 3080 Laptop' }], reservations: [
      { id: 'r1', mode: 'honor', status: 'running', honor: { state: 'in_use' }, sessionId: 'native-1', resourceId: 'hw1' },
      { id: 'r2', mode: 'honor', status: 'running', honor: { state: 'granted' }, sessionId: 'native-2', resourceId: 'hw1' }] } } };
  const boxes = sessionBoxes(state, 'p1', labels);
  assert.deepEqual(boxes.map(b => b.inUse), [['RTX 3080 Laptop'], []], 'only an in_use reservation counts');
  const html = renderSessionBoxes(boxes);assert.match(html, /<span class="hw-note">RTX 3080 Laptop 사용 중<\/span>/);assert.match(boxes[0].detail, /사용 중: RTX 3080 Laptop/);
  assert.equal((html.match(/hw-note/g) || []).length, 1);
});
