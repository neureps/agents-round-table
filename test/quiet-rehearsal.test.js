import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { openJournaledStore } from '../src/journal/journal.js';
import { id } from '../src/core/util.js';

// 방해금지 v2 Q2-9: 장시간 리허설. 한 프로젝트를 접수부터 시작해 목표 11개를 사람 입력 없이 끝까지(진행·skip·idle) 돌리고, 그 사이에 실패를 주입한다.
// 모델 호출은 가짜 어댑터(종류별 대본 큐)뿐이고 시계는 시뮬레이션(틱마다 60초)이다. 목표 실행·리뷰·평가·결정 항목·루프·가드는 실제 엔진 코드다.
// 하드웨어 컨트롤러는 있지만 공유 하드웨어가 하나도 등록돼 있지 않아, 스케줄러가 목표의 예약 계획 단계를 건너뛴다(실제 경로, 방해금지 기록 none).
const noSharedHardware = () => ({ ready: () => true, loading: () => false, stage: () => 'plan', sharedRegistered: () => 0, cancel() {}, assertActive() {}, close() {}, config: () => ({ enabled: false }), snapshot: () => ({ resources: [], reservations: [] }) });
const MIN = 60_000;
const JSON_WORK = { criteria: [{ id: 'task', passed: true, reason: '끝냄', evidence: [] }], summary: '결과', blocked: false };
const NOTICE = { criteria: [], decision: { action: 'ask_user', summary: '결과를 확인하세요', reason: '검증 통과', options: [{ label: '승인', impact: '완료' }], recommendation: '승인', nextAction: '완료 처리' } };
const lead = (extra = {}) => ({ choice: 'approve', rationale: '근거', hardStop: null, followUp: 'none', ...extra });
const pass = { verdict: 'pass', alternatives: [], hardStopConcern: null, notes: '' };
const fail = alt => ({ verdict: 'fail', alternatives: [alt], hardStopConcern: null, notes: '반대' });
const goalsOf = (...titles) => titles.map(title => ({ title, description: `${title} 설명` }));

async function harness(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-rehearsal-'))), folder = path.join(root, 'proj');
  await mkdir(folder);
  const file = path.join(root, 'rehearsal.sqlite');
  const clock = { at: Date.UTC(2026, 10, 21, 3) };
  const queues = { intake: [], quiet_lead: [], quiet_review: [], autopilot_next: [], quiet_format: [], work: [], decision: [], review: [], user_chat: [] };
  const log = [], unscripted = [], hooks = { work: null };
  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(name => ({ id: name, status: 'ready' })) });
  const itemOf = delivery => delivery.quietItem ?? null;      // 요청문 글자를 자르지 않고 전달의 구조화된 필드를 읽는다
  let written = 0;
  const defaults = { work: async () => { await writeFile(path.join(folder, `out-${++written}.txt`), `결과 ${written}`);return JSON_WORK; },      // 목표가 폴더를 실제로 바꾼다(변경 없는 목표 3개는 쉼 가드가 본다)
    _unused: JSON_WORK, decision: NOTICE, review: { criteria: [], feedback: '문제 없음' }, user_chat: '확인했습니다',
    // 대본이 없는 총괄·리뷰 요청은 항목 종류로 기본 답을 한다(승인·통과). 주입한 실패는 큐(대본)가 먼저 쓰인다.
    quiet_lead: (session, delivery) => {
      if (String(delivery.body).includes('방해금지 요약')) return { narrative: '리허설 요약: 목표를 이어서 처리하고 쉬었습니다.' };      // idle 서술 요약 1회
      const item = itemOf(delivery);
      if (item?.kind === 'intakeround') return { answers: item.questions.map(q => ({ id: q.id, answer: q.recommended || '기본 답' })), rationale: '추천 위주', hardStop: null, followUp: 'confirm' };
      const option = item?.options?.find(o => o.id === 'approve') || item?.options?.[0];
      return lead({ choice: option?.id ?? 'approve' });
    },
    title_backfill: { titles: [] }, card_cleanup: { closable: [] },      // 목표 짧은 제목·카드 정리 요청(사용자 요구 housekeeping): 시나리오와 무관해 빈 답으로 둔다
    quiet_review: (session, delivery) => (String(delivery.body).includes('남은 일 없음 검토') ? { agree: true, notes: '동의' } : pass) };
  adapters.deliver = async (session, delivery) => {
    const kind = delivery.kind;
    log.push({ kind, id: delivery.id, sessionId: session.id, role: session.role, quietGeneration: delivery.quietGeneration ?? null, mode: session.mode });
    const queue = queues[kind];
    let next = queue?.shift();
    if (next === undefined && kind in defaults) next = typeof defaults[kind] === 'function' ? await defaults[kind](session, delivery) : defaults[kind];
    else if (next === undefined) { unscripted.push(`${kind}: ${String(delivery.body).slice(0, 90).replace(/\n/g, ' ')}`);next = 'ok'; }
    if (typeof next === 'function') return next(session, delivery);
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: typeof next === 'string' ? next : JSON.stringify(next) };
  };
  const world = { root, folder, file, clock, queues, log, unscripted, adapters, hooks, userInputs: { on: 0, off: 0, chat: 0, answerDecision: 0 }, restarts: 0, ticks: 0 };
  const wire = engine => {
    engine.dataDir = path.join(root, 'data');
    const answer = engine.answerDecision.bind(engine);
    engine.answerDecision = async (input, services = {}) => { if (!services.quietLead) world.userInputs.answerDecision++;return answer(input, services); };
  };
  world.open = (store = new Store(file)) => {
    world.store = store;world.engine = new Engine(store, { adapters, now: () => clock.at, resources: noSharedHardware() });wire(world.engine);return world.engine;
  };
  world.open(openJournaledStore(file));
  t.after(async () => { await world.engine.shutdown();world.store.close();await rm(root, { recursive: true, force: true }); });
  world.project = () => world.store.get('projects', world.projectId);
  world.rows = () => world.store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === world.projectId).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  world.runs = () => world.store.all('runs').filter(r => r.projectId === world.projectId).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  world.runOf = title => world.runs().find(r => r.goal.includes(title));
  // 한 틱: 시계 60초 → 엔진 tick → 루프·가드 작업과 접수 작업이 끝날 때까지
  world.tick = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      clock.at += MIN;world.ticks++;
      await world.engine.tick();
      for (let k = 0; k < 4; k++) {
        await world.engine.quietSettle();await world.engine.intakeJobs?.get(world.projectId);
        await new Promise(resolve => setTimeout(resolve, 2));
      }
    }
  };
  world.quiet = async n => { for (let i = 0; i < n; i++) { clock.at += MIN;world.ticks++;await world.engine.tick();if (i % 50 === 0) await new Promise(resolve => setTimeout(resolve, 1)); } };      // 쉬는 동안의 빠른 틱(작업이 없다)
  world.until = async (label, predicate, { max = 80 } = {}) => {
    for (let i = 0; i < max; i++) { if (predicate()) return i;await world.tick(); }
    const runs = world.runs().map(r => `${r.goal.slice(0, 12)}:${r.status}:${String(r.reason).slice(0, 30)}`);
    assert.fail(`${label}: not reached in ${max} ticks (intake ${world.project().intake.status}, runs ${JSON.stringify(runs)}, unscripted ${JSON.stringify(world.unscripted)}, rows ${JSON.stringify(world.rows().map(r => [r.decisionKind, r.summary.slice(0, 40)]))})`);
  };
  world.restart = async () => {      // 서버 재시작: 엔진·저장소를 닫고 같은 파일을 다시 연다(recover 포함)
    await world.engine.shutdown();world.store.close();world.open(openJournaledStore(file));world.restarts++;
  };
  return world;
}

// 기본은 쉬는 동안 600+400틱(수 분이 아니라 1분 안팎), REHEARSAL_LONG=1이면 3000+2000틱으로 길게 돈다(총 5천 틱 이상).
const IDLE_TICKS = process.env.REHEARSAL_LONG === '1' ? [3000, 2000] : [600, 400];
test('Q2-9 rehearsal: one project from intake through eleven goals with injected failures, restart, idle, wake and off — no person input, every path ends, idle costs no model calls', { timeout: 900_000 }, async t => {
  const w = await harness(t);
  const started = Date.now();
  // ---- 접수: 프로젝트와 역할(총괄·실행·리뷰 서로 다른 세션), 접수 질문 라운드 ----
  w.queues.intake.push({ fields: {}, questions: [{ field: 'scope_in', question: '범위는?', options: [], blocking: true }, { field: 'constraints', question: '제약은?', options: ['없음', '있음'], blocking: false, recommended: '없음' }], keyword: 'rehearsal', complete: false },
    { fields: {}, questions: [], keyword: 'rehearsal', complete: true, firstGoals: goalsOf('목표 알파', '목표 베타', '목표 감마', '목표 델타', '목표 엡실론') },
    ...Array.from({ length: 6 }, () => ({ fields: {}, questions: [], keyword: 'rehearsal', complete: true, firstGoals: goalsOf('목표 알파', '목표 베타', '목표 감마', '목표 델타', '목표 엡실론') })));
  const project = w.engine.startIntakeSetup({ requirement: '문서 정리 프로젝트' });w.projectId = project.id;
  await w.engine.finishIntakeSetup(project.id, { lead: { provider: 'claude', model: 'opus', effort: 'high' }, roles: { workMode: 'solo' }, folder: w.folder }, { defaultCwd: w.folder });
  while (w.engine.intakeJobs?.get(project.id)) await w.engine.intakeJobs.get(project.id);
  let p = w.project();const leadId = p.roles.leadSessionId;
  const worker = await w.engine.createSession({ provider: 'codex', cwd: w.folder, mode: 'workspace-write', role: 'actor' });
  const reviewer = await w.engine.createSession({ provider: 'codex', cwd: w.folder, mode: 'read-only', role: 'reviewer' });
  p.roles = { preset: 'lead', lead: p.roles.lead, worker: { provider: 'codex' }, reviewer: { provider: 'codex' }, leadSessionId: leadId, workerSessionId: worker.id, reviewerSessionId: reviewer.id };
  p.autonomyPolicy = { revision: 1, updatedAt: 1, folder: w.folder, leadMayDecide: [], mustAsk: [], tools: { writeInFolder: true, safeCommands: ['ls'], testCommands: [] }, network: { grantIds: [] }, reviewRounds: 2, sameFailureLimit: 3 };
  w.store.put('projects', p);
  assert.equal(p.intake.status, 'waiting');
  w.seats = { lead: leadId, worker: worker.id, reviewer: reviewer.id };

  // 켜기(사람 입력 1)
  w.engine.setProjectQuietMode(project.id, true);w.userInputs.on++;
  assert.equal(w.project().quietMode.state, 'running');

  // 접수 질문: 리뷰 1차 반대(대안 포함) → 총괄 수정안 → 2차 통과
  const answers = () => w.project().intake.questions.map(x => ({ id: x.id, answer: x.recommended || '이 문서 폴더 전체' }));
  w.queues.quiet_lead.push(session => ({ status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({ answers: answers(), rationale: '추천값 위주', hardStop: null, followUp: 'confirm' }) }),
    session => ({ status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify({ answers: answers().map(a => ({ ...a, answer: `${a.answer} (범위 한정)` })), rationale: '대안 반영', hardStop: null, followUp: 'confirm' }) }));
  w.queues.quiet_review.push(fail('범위를 문서 폴더로 한정'), pass);
  w.queues.quiet_lead.push(lead(), lead({ rationale: '수정안' }), lead({ rationale: '그래도 승인' }));      // 계획 승인(다음 단계): 1차·2차 모두 반대 → 불일치
  w.queues.quiet_review.push(fail('목표 순서를 바꾸자'), fail('범위를 줄이자'));
  await w.until('intake confirmed', () => w.project().intake.status === 'confirmed');
  assert.equal(w.rows().filter(r => r.decisionKind === 'review_resolution').length, 1, 'round-1 objection with an alternative, resolved in round 2');

  // 계획 승인: 1차·2차 모두 반대 → 불일치 기록(두 안 함께)
  await w.until('plan approved + first goal started', () => Boolean(w.runOf('목표 알파')?.startedAt));
  const disagreement = w.rows().find(r => r.decisionKind === 'disagreement');
  assert.ok(disagreement && disagreement.followUp === 'confirm' && disagreement.review.length === 2 && /총괄 안/.test(disagreement.rationale));
  const done = title => () => w.runOf(title)?.status === 'completed';
  const settled = title => () => ['completed', 'skipped', 'stopped_hard', 'cancelled'].includes(w.runOf(title)?.status);

  // 불확실한 전달 3가지(아래 베타·감마·델타)의 대본은 미리 건다: 앞 목표가 끝나자마자 다음 목표의 첫 작업이 나가므로, 끝난 뒤에 대본을 넣으면 바쁜 기기에서 늦는다(2026-11-30 간헐 실패).
  const traces = ['replied', 'absent', 'unknown'], resent = [], uncertainFirst = new Set(['목표 베타', '목표 감마', '목표 델타']), seenRuns = new Set();
  w.adapters.deliveryTrace = async (session, delivery) => { const state = traces.shift();return state === 'replied' ? { state, reply: { status: 'succeeded', result: 'x', nativeId: session.nativeId } } : { state }; };
  w.adapters.recoverReply = async session => ({ status: 'succeeded', nativeId: session.nativeId, remoteTurnId: `turn-${id().slice(0, 6)}`, result: JSON.stringify(JSON_WORK) });
  const scripted = w.adapters.deliver;
  w.adapters.deliver = async (session, delivery) => {
    const title = [...uncertainFirst].find(t => w.runOf(t)?.id === delivery.runId);
    if (delivery.kind === 'work' && title && !seenRuns.has(delivery.runId)) { seenRuns.add(delivery.runId);return { status: 'uncertain', reason: '응답을 확인하지 못했습니다' }; }
    return scripted(session, delivery);
  };

  // ---- 목표 알파: 평범한 진행. 시작 직전 체크포인트와 끝 상태 측정이 붙는다 ----
  await w.until('alpha completed', done('목표 알파'));
  const alpha = w.runOf('목표 알파');
  assert.ok(alpha.quietCheckpoint?.ref, 'a checkpoint was taken before the goal was created');await w.tick(2);
  assert.equal(typeof w.runOf('목표 알파').quietDiff?.empty, 'boolean', 'the end state was measured at completion');

  // ---- 불확실한 전달 3가지(replied · absent · unknown): 각 목표의 첫 전달이 불확실하게 끝난다(앞에서 목표별로 걸어 두었다) ----
  for (const title of ['목표 베타', '목표 감마', '목표 델타']) {
    await w.until(`${title} completed`, done(title), { max: 120 });
    const uncertainIds = w.store.all('deliveries').filter(d => d.runId === w.runOf(title).id && d.quietResolved).map(d => d.id);
    assert.equal(uncertainIds.length, 1, `${title}: exactly one uncertain delivery was resolved`);resent.push(...uncertainIds);
  }
  assert.deepEqual(w.rows().filter(r => /회신을 대화 기록에서 찾아|새 전달 ID로 한 번|현재 작업 상태와 함께/.test(r.summary)).map(r => r.decisionKind), ['recovery', 'retry', 'recovery']);

  // ---- 목표 엡실론: 연결 끊김 → 30초·2분·5분 재시험 → 재연결 실패 → 새 에이전트 교체 + 인계 ----
  await w.until('epsilon exists', () => Boolean(w.runOf('목표 엡실론')));
  const eps = w.runOf('목표 엡실론'), oldWorker = eps.workerId || eps.sessionId;
  { const s0 = w.store.get('sessions', oldWorker);s0.state = 'disconnected';w.store.put('sessions', s0);
    const r0 = w.store.get('runs', eps.id);Object.assign(r0, { status: 'blocked', reason: '연결 테스트 실패: 앱 연결이 끊겼습니다.', connectionCheck: 'failed', connectionFailedId: 'x' });w.store.put('runs', r0); }
  const realReconnect = w.engine.reconnect.bind(w.engine);w.engine.reconnect = async () => { throw new Error('재연결 실패'); };
  await w.until('epsilon completed on a new worker session', done('목표 엡실론'), { max: 200 });
  w.engine.reconnect = realReconnect;
  const replacedWorker = w.engine.workSession(w.runOf('목표 엡실론'));
  assert.notEqual(replacedWorker, oldWorker, 'the goal\'s worker session was replaced by a new session');assert.equal(w.store.get('sessions', replacedWorker).mode, 'workspace-write');
  const epsRun = w.runOf('목표 엡실론');
  assert.equal(new Set([epsRun.coordinatorId || epsRun.sessionId, replacedWorker, epsRun.reviewerId]).size, 3, 'three different sessions');
  assert.equal(w.store.get('sessions', epsRun.reviewerId).mode, 'read-only');assert.equal(w.store.get('sessions', w.project().roles.leadSessionId).mode, 'read-only');
  const connRows = w.rows().filter(r => /연결 테스트를 다시 시도|재연결을 시도|새 에이전트로 바꾸고/.test(r.summary));
  assert.deepEqual(connRows.map(r => r.decisionKind), ['retry', 'retry', 'retry', 'recovery', 'recovery']);
  assert.ok(w.log.some(x => x.kind === 'work' && x.sessionId === replacedWorker), 'the goal went on with the new session');

  // 남은 일 확인(autopilot_next) 대본: 엡실론 뒤로 목표 5개가 차례로 나오고, 그다음에는 「남은 일 없음」이다.
  const nextGoal = title => ({ done: false, reason: '검증이 남음', goals: goalsOf(title) });
  w.queues.autopilot_next.push(nextGoal('목표 제타'), nextGoal('목표 에타'), nextGoal('목표 세타'), nextGoal('목표 이오타'), nextGoal('목표 카파'), { done: true, reason: '사양의 목표를 모두 이뤘습니다' });
  const prose = async session => { await writeFile(path.join(w.folder, `prose-${w.ticks}.txt`), 'x');return { status: 'succeeded', nativeId: session.nativeId || id(), result: '작업을 마쳤습니다(JSON이 아닌 서술).' }; };

  // ---- 목표 제타: 목표 결과가 JSON이 아니다 → 형식 수정 요청 2회(첫 시도는 여전히 서술) → 고쳐 받음 ----
  w.queues.work.push(prose);w.queues.quiet_format.push('여전히 서술입니다', JSON.stringify(JSON_WORK));
  await w.until('zeta completed', done('목표 제타'), { max: 120 });
  const formatted = w.store.all('deliveries').filter(d => d.kind === 'quiet_format');
  assert.equal(formatted.length, 2, 'exactly two format requests');assert.ok(w.rows().some(r => /형식을 고쳐 받음\(형식 수정 2회\)/.test(r.summary)));
  assert.ok(formatted.every(d => d.sessionId === w.runOf('목표 제타').sessionId || d.sessionId === w.engine.workSession(w.runOf('목표 제타'))), 'asked of the session that wrote the reply');

  // ---- 목표 에타: 같은 실패 3번 → 건너뜀(다른 목표는 계속) ----
  await w.until('eta started', () => Boolean(w.runOf('목표 에타')?.startedAt));
  const eta = w.runOf('목표 에타'), realChange = w.engine.change.bind(w.engine), resumes = [];
  const REASON = '패키지 서버에 닿지 않아 설치할 수 없습니다.';
  const block = key => { const r = w.store.get('runs', key);Object.assign(r, { status: 'blocked', reason: REASON, iteration: (r.iteration || 0) + 1 });w.store.put('runs', r); };
  block(eta.id);w.engine.change = (key, action) => { if (key === eta.id && action === 'resume') { resumes.push(key);block(key);return w.store.get('runs', key); }return realChange(key, action); };
  await w.until('eta skipped', () => w.runOf('목표 에타').status === 'skipped', { max: 60 });
  w.engine.change = realChange;
  assert.equal(resumes.length, 2, 'two retries, the third sighting skips');
  assert.deepEqual(w.rows().filter(r => /막힌 목표|같은 실패/.test(r.summary)).map(r => [r.decisionKind, r.followUp]), [['retry', 'none'], ['retry', 'none'], ['skipped', 'resume']]);

  // ---- 목표 세타: 접근 거절 → 결정 루프가 대안을 찾는다(리뷰 통과) → 대안으로 이어 가 완료 ----
  await w.until('theta started', () => Boolean(w.runOf('목표 세타')?.startedAt));
  const theta = w.runOf('목표 세타');
  { const r = w.store.get('runs', theta.id);Object.assign(r, { status: 'blocked', reason: '접근 거부: 외부 패키지 서버 권한이 없습니다.', iteration: (r.iteration || 0) + 1 });w.store.put('runs', r); }
  w.queues.quiet_lead.push(lead({ choice: 'fix', answer: '외부 서버 대신 로컬 캐시의 패키지로 진행하세요', rationale: '접근 없이 가능한 대안이 있다' }));
  await w.until('theta completed through the alternative', done('목표 세타'), { max: 120 });
  assert.ok(w.rows().some(r => r.decisionKind === 'review_resolution' && /처리함/.test(r.summary) && r.goalTitle.includes('세타')), 'the alternative was decided and reviewed');

  // ---- 목표 이오타: 반드시 멈출 일(push) → 그 목표만 서고, 다음 목표는 계속 ----
  await w.until('iota started', () => Boolean(w.runOf('목표 이오타')?.startedAt));
  const iota = w.runOf('목표 이오타');
  w.engine.approvalTokens = new Map([['tok-iota', { runId: iota.id, deliveryId: 'd-iota', sessionId: iota.sessionId, pid: 1 }]]);
  const verdict = await (await w.engine.requestAgentApproval('tok-iota', { tool_name: 'Bash', input: { command: 'git push origin main' }, pid: 1 })).answer;
  assert.equal(verdict.behavior, 'deny');assert.equal(w.runOf('목표 이오타').status, 'stopped_hard');
  const hard = w.rows().filter(r => r.decisionKind === 'hard_stop');assert.equal(hard.length, 1);assert.equal(hard[0].followUp, 'resume');assert.match(hard[0].summary, /실행 전에 거절/);
  await w.until('kappa exists (the stopped goal did not stop the others)', () => Boolean(w.runOf('목표 카파')));

  // ---- 서버 재시작(Store 재오픈): 방해금지는 그대로 켜져 있고 이어서 진행 ----
  const before = { generation: w.project().quietMode.generation, enabled: w.project().quietMode.enabled, rows: w.rows().length };
  await w.restart();
  assert.deepEqual([w.project().quietMode.enabled, w.project().quietMode.generation, w.project().quietMode.state], [true, before.generation, 'running'], 'quiet mode survives the restart');
  assert.equal(w.rows().length, before.rows, 'records survive');
  await w.until('kappa completed after the restart', done('목표 카파'), { max: 120 });

  // ---- 남은 일 없음 → 리뷰 동의 → idle(+ 서술 요약 1회), 그 뒤 수천 틱 동안 모델 호출이 늘지 않는다 ----
  await w.until('idle: nothing left', () => w.project().quietMode.state === 'idle', { max: 120 });
  assert.equal(w.project().quietMode.idleReason, '남은 일 없음');await w.tick(3);
  const narrative = w.project().quietNarrative;assert.ok(narrative?.text && narrative.generation === w.project().quietMode.generation, 'one narrative summary was requested at idle');
  const idleCalls = w.log.length, idleAt = w.clock.at;
  await w.quiet(IDLE_TICKS[0]);
  assert.equal(w.log.length, idleCalls, `no model call during ${IDLE_TICKS[0]} idle ticks`);assert.equal(w.project().quietMode.state, 'idle');
  const afterIdleRows = w.rows().length;

  // ---- 사용자 대화로 깨우기(사람 입력 1) → 새 목표 → 다시 idle ----
  w.queues.autopilot_next.push(nextGoal('목표 람다'), { done: true, reason: '새 요청까지 모두 처리했습니다' });
  w.userInputs.chat++;await w.engine.sendProjectChat(w.projectId, { requestId: id(), text: '새로 부탁할 일이 생겼어요' });
  assert.equal(w.project().quietMode.state, 'running', 'the chat message woke the project');
  await w.until('lambda completed after the wake', done('목표 람다'), { max: 160 });
  await w.until('idle again', () => w.project().quietMode.state === 'idle', { max: 120 });await w.tick(3);
  const idleCalls2 = w.log.length;await w.quiet(IDLE_TICKS[1]);
  assert.equal(w.log.length, idleCalls2, `no model call during ${IDLE_TICKS[1]} more idle ticks`);
  assert.ok(w.rows().length > afterIdleRows);

  // ---- 끄기(사람 입력 마지막): 요약 카드 ----
  w.userInputs.off++;w.engine.setProjectQuietMode(w.projectId, false);
  const card = w.store.get('meta', `quiet-summary:${w.projectId}:1`), rows = w.rows();

  // ---- 확인 ----
  // 사람 입력은 켜기·끄기·깨우기 메시지뿐이고, 결정함 답은 한 번도 사용자가 하지 않았다.
  assert.deepEqual(w.userInputs, { on: 1, off: 1, chat: 1, answerDecision: 0 });
  // 모든 목표가 진행(completed)·skip·반드시 멈출 일로 끝났고, 반드시 멈출 일·skip 목표 말고는 전부 끝까지 갔다.
  const finalStates = Object.fromEntries(w.runs().map(r => [r.goal.slice(3, 6), r.status]));
  assert.deepEqual(finalStates, { 알파: 'completed', 베타: 'completed', 감마: 'completed', 델타: 'completed', 엡실론: 'completed', 제타: 'completed', 에타: 'skipped', 세타: 'completed', 이오타: 'stopped_hard', 카파: 'completed', 람다: 'completed' });
  assert.equal(w.runs().length, 11);
  // 같은 전달 ID를 다시 보낸 적이 없다(모든 모델 전달 ID가 서로 다르다).
  assert.equal(new Set(w.log.map(x => x.id)).size, w.log.length, 'no delivery ID was sent twice');
  // 총괄·리뷰(·형식 수정) 요청은 모두 읽기 전용이고 현재 generation을 달고 있다.
  assert.ok(w.log.filter(x => ['quiet_lead', 'quiet_review', 'quiet_format'].includes(x.kind)).every(x => x.mode === 'read-only' && x.quietGeneration === 1));
  assert.equal(w.unscripted.length, 0);
  // 기록 목록: 그룹·개수·요약 카드가 기대값과 정확히 일치한다.
  const by = key => rows.filter(r => `${r.decisionKind}/${r.followUp}` === key);
  assert.deepEqual(w.rows().filter(r => r.followUp === 'resume').map(r => [r.decisionKind, r.goalTitle.slice(3, 6)]), [['skipped', '에타'], ['hard_stop', '이오타']], 'resume group: the skipped goal and the hard-stopped goal');
  assert.deepEqual(w.rows().filter(r => r.followUp === 'confirm').map(r => r.decisionKind), ['review_resolution', 'disagreement'], 'confirm group: the intake round the lead decided after an objection, and the plan the reviewer still opposed');
  assert.equal(by('idle/none').length, 4, 'two idle periods: the reviewer\'s agreement and the rest record each');
  assert.equal(rows.filter(r => r.decisionKind === 'access_denied').length, 0);assert.ok(by('retry/none').length >= 6, 'connection retests, a resend and the blocked-goal retries');
  assert.deepEqual(card.counts, { completed: 9, skipped: 1, hardStops: 1, assumptions: 0, resumeOpen: 2, confirmOpen: 2, decisions: rows.length });
  assert.deepEqual(card.resume.map(x => x.kind).sort(), ['hard_stop', 'skipped']);assert.deepEqual(card.confirm.map(x => x.kind).sort(), ['disagreement', 'review_resolution']);
  assert.equal(card.leadNarrative, w.project().quietNarrative.text);assert.ok(card.checkpoints.length >= 1);assert.equal(card.generation, 1);
  assert.equal(w.engine.quietDecisionList(w.projectId, { group: 'resume' }).items.length, 2);assert.equal(w.engine.quietDecisionList(w.projectId, { group: 'confirm' }).items.length, 2);
  console.log('REHEARSAL', JSON.stringify({ ticks: w.ticks, simulatedHours: Math.round((w.clock.at - Date.UTC(2026, 10, 21, 3)) / 3_600_000), modelCalls: w.log.length, quietRecords: rows.length, restarts: w.restarts, elapsedSeconds: Math.round((Date.now() - started) / 1000) }));
  assert.equal(w.unscripted.length, 0, `unscripted model calls so far: ${w.unscripted}`);
});
