import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { goalFromAttachment } from '../src/goals/intake.js';
import { specDefaults } from '../src/goals/spec-goal.js';
import { specSource } from '../src/goals/spec-block.js';
import { AUTOPILOT, autopilot, autopilotStage, nextPrompt } from '../src/goals/autopilot.js';

process.env.ROUNDTABLE_TZ = 'Asia/Seoul';      // 이 시험의 시각은 한국 기준이다(밤 규칙은 서버 컴퓨터의 시간대를 쓴다)

// WO-14 자동 진행: 한 걸음씩(autoAdvance를 직접 부른다), 가짜 어댑터, 모델 호출은 시험이 정한 회신뿐. 새 권한은 어떤 걸음도 만들지 않는다.
const REQ = '사진 앨범 앱의 업로드 오류를 고쳐 주세요. 서버 코드는 건드리지 마세요.';
const lead = { provider: 'claude', model: 'opus', effort: 'high' };
async function world(t, { rounds = [], nexts = [], mode, attach, roles = { workMode: 'solo' }, workReply } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-auto-')));
  const folder = path.join(root, 'album');
  await mkdir(folder);
  const adapters = new CliAdapters(), seen = [], intakeQueue = [...rounds], nextQueue = [...nexts];
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
    .map(name => ({ id: name, status: 'ready', ...(name === 'installed' ? { detail: '1.0' } : {}) })) });
  adapters.deliver = async (session, delivery) => {
    seen.push(delivery.kind);
    const queue = delivery.kind === 'intake' ? intakeQueue : delivery.kind === 'autopilot_next' ? nextQueue : null;
    if (workReply && !queue) return { status: 'succeeded', nativeId: session.nativeId || id(), result: workReply };
    const next = queue?.shift();
    if (typeof next === 'function') return next(session, delivery);
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: next ? JSON.stringify(next) : 'ok' };
  };
  const clock = { at: Date.UTC(2026, 9, 21, 3, 0, 0) };      // 한국 시간 낮 12시(밤 규칙에 걸리지 않게 시계를 고정한다)
  const store = new Store(), engine = new Engine(store, { adapters, now: () => clock.at });
  engine.dataDir = path.join(root, 'data');
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.startIntakeSetup({ requirement: REQ });
  // 이 파일은 WO-14 legacy 자동 진행 계약을 검증한다. WO-17 계획 가드는 intake-plan.test.js에서 별도 검증한다.
  const legacy = store.get('projects', project.id);
  legacy.intake.planApprovalRequired = false;
  store.put('projects', legacy);
  if (attach) await engine.addAttachment(project.id, { name: 'notes.md', text: attach }, {});
  await engine.finishIntakeSetup(project.id, { lead, folder, roles, ...(mode ? { mode } : {}) }, { defaultCwd: folder });
  const settle = async () => { while (engine.intakeJobs?.get(project.id)) await engine.intakeJobs.get(project.id); };
  await settle();
  const now = () => store.get('projects', project.id), step = async () => { const out = await engine.autoAdvance(project.id); await settle(); return out; };
  const finish = (status = 'completed') => {      // 시작된 목표를 끝낸 것으로 만든다(진행 도구는 돌리지 않는다)
    for (const run of store.all('runs').filter(r => r.projectId === project.id && !['completed', 'cancelled', 'limit_reached'].includes(r.status))) {
      if (status === 'completed') for (const c of run.criteria) engine.record(run, c, { source: c.type === 'manual' ? 'manual' : c.type === 'reviewer' ? 'reviewer' : 'actor',
        passed: true, detail: 'legacy chain fixture proof' });
      store.put('runs', { ...run, status });
    }
  };
  const runs = () => store.all('runs').filter(r => r.projectId === project.id);
  const ready = async list => {      // 접수를 확정한 상태에서 후보 목록을 넣는다
    await settle();const saved = now();saved.intake.firstGoals = list;saved.intake.goalChoices = list.map((_, index) => ({ id: id(), index, status: 'proposed' }));saved.intake.status = 'confirmed';store.put('projects', saved);
  };
  return { engine, store, project, now, step, settle, finish, seen, folder, clock, runs, ready };
}
const q = (field, extra = {}) => ({ field, question: `${field} 질문`, options: [], blocking: false, ...extra });
const round = (questions, extra = {}) => ({ fields: {}, questions, keyword: 'photo-upload', complete: false, ...extra });
const goals = (...titles) => titles.map(title => ({ title, description: `${title} 설명` }));

test('the mode defaults to auto when roles are chosen at setup, step when asked, and absent for the old setup without roles', async t => {
  const auto = await world(t);
  assert.equal(auto.now().autopilot.mode, 'auto');
  const step = await world(t, { mode: 'step' });
  assert.equal(step.now().autopilot.mode, 'step');
  const legacy = await world(t);
  const bare = legacy.engine.startIntakeSetup({ requirement: REQ });
  await legacy.engine.finishIntakeSetup(bare.id, { lead, folder: legacy.folder }, { defaultCwd: legacy.folder });
  assert.equal(legacy.store.get('projects', bare.id).autopilot, undefined);
  assert.equal(await legacy.engine.autoAdvance(bare.id), null, 'no autopilot, no step');
  assert.throws(() => auto.engine.setAutopilotMode(auto.project.id, 'bogus'), /모드는/);
  assert.equal(auto.engine.setAutopilotMode(auto.project.id, 'step').mode, 'step');
});

test('a whole run: non-required questions are filled from the recommendation (or postponed) and sent, the spec confirms itself, the first goal starts, ' +
  'and the chain asks what is left', async t => {
  const w = await world(t, {
    rounds: [round([q('scope_in', { recommended: '업로드 오류 수정', options: ['업로드 오류 수정', '전체 리팩터링'] }), q('constraints')]),
      round([], { complete: true, firstGoals: goals('업로드 오류 재현') })],
    nexts: [{ done: false, reason: '검증이 남음', goals: goals('회귀 시험 추가') }, { done: true, reason: '사양의 목표를 모두 이뤘습니다' }] });
  assert.equal(w.now().intake.status, 'waiting');
  await w.step();      // 채우고 보낸다 → 두 번째 회차가 돈다
  let intake = w.now().intake;
  assert.deepEqual(intake.questions.map(x => [x.field, x.status, x.answeredBy ?? null]), [['scope_in', 'answered', 'auto'], ['constraints', 'later', null]]);
  assert.deepEqual([intake.spec.scope_in, intake.sources.scope_in], ['업로드 오류 수정', { kind: 'answer', questionId: intake.questions[0].id, auto: true }]);
  assert.equal(intake.status, 'review');
  await w.step();      // 사양 확정
  assert.equal(w.now().intake.status, 'confirmed');
  await w.step();      // 첫 목표 시작
  const first = w.store.all('runs').find(r => r.projectId === w.project.id);
  assert.match(first.goal, /업로드 오류 재현/);
  assert.equal(await w.step(), null, 'one goal at a time: nothing while it runs');
  w.finish();
  await w.step();      // 끝난 목표 뒤: 남은 일을 묻는다
  assert.equal(w.seen.filter(kind => kind === 'autopilot_next').length, 1);
  assert.deepEqual(w.now().intake.goalChoices.map(c => [c.index, c.status]), [[0, 'created'], [1, 'proposed']]);
  await w.step();
  assert.match(w.store.all('runs').find(r => /회귀 시험 추가/.test(r.goal)).goal, /회귀 시험 추가/);
  w.finish();
  await w.step();
  assert.equal(w.now().autopilot.done, true);
  assert.equal(w.seen.filter(kind => kind === 'autopilot_next').length, 2);
  assert.equal(await w.step(), null, 'nothing after done');
  const steps = w.now().autopilot.log.map(entry => entry.step);
  for (const expected of ['fill:2', 'submit-round', 'confirm-spec', 'start-goal:0', 'ask-next', 'next-goals:1', 'start-goal:1',
    'done']) assert.ok(steps.includes(expected), expected);
  assert.equal(w.store.all('deliveries').filter(d => d.kind === 'autopilot_next').every(d => d.runId === null && d.status === 'succeeded'), true);
  await w.engine.recordsFlush();      // 결정 기록 파일에도 자동 단계와 자동 시작이 같은 출처(by auto)로 남는다
  const decisions = await readFile(path.join(w.engine.dataDir, 'projects', w.project.id, 'decisions.md'), 'utf8');
  assert.match(decisions, /자동 진행 · fill:2 · auto/);
  assert.match(decisions, /자동 진행 · confirm-spec · auto/);
  assert.match(decisions, /첫 목표 · 이 목표 시작 · auto · 업로드 오류 재현/);
});

test('a required question is left for the person: the others are filled, nothing is sent, saving the person\'s answer still sends nothing (2026-11-21 user decision), and the round goes only when the person presses 진행', async t => {
  const w = await world(t, { rounds: [round([q('scope_in', { blocking: true }), q('constraints', { recommended: '서버 금지' }), q('done')]), round([],
    { complete: true })] });
  await w.step();
  let intake = w.now().intake;
  assert.equal(intake.status, 'waiting', 'not sent: a required question is open');
  assert.deepEqual(intake.questions.map(x => [x.field, x.draft?.by ?? null, Boolean(x.draft?.later)]), [['scope_in', null, false],
    ['constraints', 'auto', false], ['done', null, true]]);
  assert.equal(autopilotStage(w.now(), []).next, '꼭 필요한 질문 1개에 답하세요');
  w.engine.draftIntake(w.project.id, intake.questions[0].id, { answer: '업로드 오류' });
  const deliveriesBefore = w.store.all('deliveries').length;
  await w.step();await w.step();
  intake = w.now().intake;
  assert.equal(intake.status, 'waiting', 'saving the answer does not send the round, even in auto mode');
  assert.equal(w.store.all('deliveries').length, deliveriesBefore, 'no delivery came from the save');
  assert.equal(intake.questions[0].draft.by, 'typed');
  await w.engine.submitIntake(w.project.id);      // 「진행」
  await w.step();
  intake = w.now().intake;
  assert.equal(intake.status, 'review', 'pressing 진행 sends the round');
  assert.equal(intake.questions[0].answeredBy, 'typed', 'the person\'s answer stays theirs');
});

test('step mode does nothing by itself, and a person can stop and resume the auto run', async t => {
  const w = await world(t, { mode: 'step', rounds: [round([q('scope_in', { recommended: 'x' })])] });
  assert.equal(await w.step(), null);
  assert.equal(w.now().intake.questions[0].status, 'open', 'nothing was filled in step mode');
  const auto = await world(t, { rounds: [round([q('scope_in', { recommended: '업로드 오류' })]), round([], { complete: true })] });
  auto.engine.stopAutopilot(auto.project.id, { by: 'public' });
  assert.equal(await auto.step(), null, 'a stopped run does not move');
  assert.equal(auto.now().autopilot.stopped.reason, '사용자가 멈췄습니다.');
  auto.engine.resumeAutopilot(auto.project.id);
  assert.equal(auto.now().autopilot.stopped, null);
  assert.throws(() => auto.engine.resumeAutopilot(auto.project.id), /멈춘 상태가 아닙니다/);
  await auto.step();
  assert.equal(auto.now().intake.status, 'review', 'after resuming it moves on');
});

test('goals that end without completing stop the chain after three in a row with the reason, a person resumes it, a completed goal resets', async t => {
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('목표 하나입니다', '목표 둘입니다', '목표 셋입니다', '목표 넷입니다', '목표 다섯입니다') })],
    nexts: [{ done: true, reason: '끝' }] });
  await w.step();      // 확정
  await w.step();      // 첫 목표 시작
  w.finish('cancelled');
  await w.step();
  assert.equal(w.now().autopilot.failures, 1);
  assert.equal(w.now().autopilot.stopped, null, 'one failure does not stop it');
  assert.match(w.store.all('runs').at(-1).goal, /목표 둘입니다/, 'the next candidate started');
  w.finish('limit_reached');
  await w.step();
  assert.equal(w.now().autopilot.stopped, null, 'two failures do not stop it either');
  w.finish('cancelled');
  await w.step();
  const stopped = w.now().autopilot.stopped;
  assert.match(stopped.reason, /3번 연속 끝내 완료되지 못했습니다\(마지막: cancelled\)/);
  assert.match(stopped.hint, /이어서 자동 진행/);
  assert.equal(w.store.all('runs').length, 3, 'no fourth goal was started');
  assert.equal(autopilotStage(w.now(), []).stage, '멈춤');
  w.engine.resumeAutopilot(w.project.id);
  await w.step();
  assert.equal(w.store.all('runs').length, 4, 'resumed: the fourth goal starts');
  w.finish('completed');
  await w.step();
  assert.equal(w.now().autopilot.failures, 0, 'a completed goal resets the count');
});

test('a user-made goal is waited for, a failed "what is left" request is counted and stops after three, and an interrupted one stops after a restart ' +
  'without sending again', async t => {
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('목표 하나입니다') })],
    nexts: [() => ({ status: 'refused', reason: '거절' }), () => ({ status: 'refused', reason: '거절' })] });
  await w.step();
  await w.step();
  const own = w.store.all('runs').find(r => r.projectId === w.project.id);
  w.finish();
  const session = w.store.get('sessions', own.sessionId);
  const mine = await w.engine.createRun({ sessionId: session.id, projectId: w.project.id, decisionFlow: false, goal: '내가 직접 만든 목표', description: 'd',
    criteria: [{ label: 'c', type: 'manual' }] });
  assert.equal(await w.step(), null, 'the person\'s goal runs first: the chain waits');
  assert.equal(w.seen.includes('autopilot_next'), false);
  w.store.put('runs', { ...w.engine.run(mine.id), status: 'completed' });
  await assert.rejects(w.step(), /남은 일 확인 요청이 실패했습니다/);
  w.engine.autopilotFail(w.project.id, new Error('거절'));
  assert.equal(w.now().autopilot.failures, 1);
  w.engine.autopilotFail(w.project.id, new Error('거절'));
  assert.equal(w.now().autopilot.stopped, null);
  w.engine.autopilotFail(w.project.id, new Error('거절'));
  assert.match(w.now().autopilot.stopped.reason, /3번 연속 실패했습니다/);
  assert.equal(AUTOPILOT.maxFailures, 3);
  const restarted = await world(t);
  const saved = restarted.now();
  Object.assign(saved.autopilot, { asking: true });
  restarted.store.put('projects', saved);
  restarted.engine.autopilotTick();      // 다시 뜬 서버의 첫 tick: 끊긴 확인은 다시 보내지 않고 멈춘다
  assert.equal(restarted.now().autopilot.asking, false);
  assert.match(restarted.now().autopilot.stopped.reason, /다시 시작돼 남은 일 확인이 중단/);
  assert.equal(restarted.seen.includes('autopilot_next'), false, 'nothing was sent again');
});

test('nothing here grants anything: no access grant, approval or test command appears from an automatic run, and the prompts carry no way to ask for them',
  async t => {
  const w = await world(t, { rounds: [round([q('constraints', { recommended: 'ssh evilbox 에 접속해 인터넷으로 받는다' })]),
    round([], { complete: true, firstGoals: goals('목표 하나입니다') })] });
  await w.step();
  await w.step();
  await w.step();
  assert.deepEqual((await w.engine.listAccessGrants(w.project.id)).filter(g => g.status !== 'denied'), [], 'no access was proposed or granted');
  const run = w.store.all('runs').find(r => r.projectId === w.project.id);
  assert.equal(run.criteria.some(c => c.type === 'command'), false, 'no test command');
  assert.equal(w.engine.approvals.list().length, 0);
  const prompt = nextPrompt(w.now(), [run]);
  assert.match(prompt, /접근 허용·권한·테스트 명령은 요청하지 않습니다/);
  assert.match(prompt, /읽기/.test('읽기') ? /작업하지 말고/ : /x/);
});

const oneGoal = title => [round([], { complete: true, firstGoals: goals(title) })];

test('a goal that came from an attachment or an external link is never started by the chain: the person approves it, and an ordinary goal records who ' +
  'started it', async t => {
  const a = await world(t, { rounds: oneGoal('첨부에서 나온 목표입니다') });
  await a.step();
  const marked = a.now();
  marked.intake.firstGoals[0].fromAttachment = { n: 1, name: 'brief.md' };
  a.store.put('projects', marked);
  assert.equal(await a.step(), null);
  assert.equal(a.store.all('runs').length, 0, 'not started');
  assert.deepEqual(a.now().autopilot.needsPerson, { index: 0, reason: '첨부 자료에서 나온 목표' });
  assert.match(autopilotStage(a.now(), []).next, /결정함에서 직접 진행/);
  const link = await world(t, { rounds: oneGoal('링크에서 나온 목표입니다') });
  await link.step();
  const quoted = link.now();
  quoted.intake.spec.scope_in = '링크의 글';
  quoted.intake.sources.scope_in = { kind: 'quote', attachment: 2, attachmentName: 'page', host: 'example.org' };
  link.store.put('projects', quoted);
  await link.step();
  assert.equal(link.store.all('runs').length, 0);
  assert.match(link.now().autopilot.needsPerson.reason, /외부 링크/);
  await a.engine.decideIntakeGoal(a.project.id, 0, 'create');      // 사람이 승인하면 시작된다
  assert.equal(a.store.all('runs').length, 1);
  const plain = await world(t, { rounds: oneGoal('평범한 목표입니다') });
  await plain.step();
  await plain.step();
  const run = plain.store.all('runs')[0];
  assert.deepEqual([run.startedBy, run.startBasis], ['auto', { goalIndex: 0, title: '평범한 목표입니다' }]);
  assert.equal(plain.now().autopilot.started, 1);
});

test('repeat detection: the same goal ending twice in a row, or the lead proposing a finished goal again twice, stops the chain with the reason', async t => {
  const w = await world(t, { rounds: oneGoal('같은 목표입니다'),
    nexts: [{ done: false, reason: 'r', goals: goals('같은 목표입니다') }, { done: false, reason: 'r', goals: goals('같은 목표입니다') }] });
  await w.step();
  await w.step();
  w.finish();
  await w.step();      // 남은 일: 이미 한 목표를 또 제안(1번째)
  assert.equal(w.now().autopilot.stopped, null);
  assert.equal(w.now().autopilot.repeats, 1);
  await w.step();      // 2번째 → 멈춤
  assert.match(w.now().autopilot.stopped.reason, /이미 한 목표를 두 번 연속/);
  assert.equal(w.store.all('runs').length, 1, 'nothing new started');
  const same = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('똑같은 목표 A', '똑같은 목표 a') })] });
  await same.step();
  await same.step();
  same.finish('cancelled');
  await same.step();
  same.finish('cancelled');
  await same.step();
  assert.match(same.now().autopilot.stopped.reason, /같은 목표가 두 번 연속/);
});

test('at night (00–07 KST) no new goal starts and the stage says so; in the morning it goes on; the budget stops it and asks, and resuming counts again',
  async t => {
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('목표 하나입니다', '목표 둘입니다', '목표 셋입니다') })] });
  await w.step();
  w.clock.at = Date.UTC(2026, 9, 20, 16, 0, 0);      // 01:00 KST
  assert.equal(await w.step(), null);
  assert.equal(w.store.all('runs').length, 0);
  assert.equal(w.now().autopilot.nightHold, true);
  assert.equal(w.now().autopilot.stage, '밤 동안 대기');
  w.clock.at = Date.UTC(2026, 9, 20, 22, 0, 0);      // 07:00 KST
  await w.step();
  assert.equal(w.store.all('runs').length, 1, 'morning: it starts');
  assert.equal(w.now().autopilot.nightHold, false);
  w.engine.setAutopilotBudget(w.project.id, { goals: 1 });
  w.finish();
  await w.step();
  assert.equal(w.store.all('runs').length, 2, 'the budget allows one more goal');
  w.finish();
  await w.step();
  assert.match(w.now().autopilot.stopped.reason, /예산\(자동 목표 1개\)/);
  assert.equal(w.store.all('runs').length, 2);
  w.engine.resumeAutopilot(w.project.id);
  await w.step();
  assert.equal(w.store.all('runs').length, 3, 'resumed: the budget counts again');
  w.engine.setAutopilotBudget(w.project.id, null);
  assert.equal(w.now().autopilot.budget, null, 'no budget by default and it can be removed');
  assert.throws(() => w.engine.setAutopilotBudget(w.project.id, { goals: 0 }), /예산은/);
});

test('the chain waits while roles are being changed or a delivery is uncertain, and stays idle once the person switches to step mode', async t => {
  const w = await world(t, { rounds: oneGoal('목표 하나입니다') });
  await w.step();
  w.engine.roleJobs = new Map([[w.project.id, Promise.resolve()]]);
  assert.equal(await w.step(), null);
  assert.equal(w.store.all('runs').length, 0, 'roles are being changed');
  w.engine.roleJobs.clear();
  w.engine.setAutopilotMode(w.project.id, 'step', { by: 'voice' });
  assert.equal(await w.step(), null, 'after the switch no automatic step happens');
  assert.equal(w.store.all('runs').length, 0);
  assert.deepEqual(w.now().autopilot.log.at(-1).by, 'voice');
  w.engine.setAutopilotMode(w.project.id, 'auto', { by: 'public' });
  await w.step();
  const run = w.store.all('runs')[0];
  w.finish();
  w.store.put('deliveries', { id: id(), runId: run.id, projectId: w.project.id, sessionId: run.sessionId, kind: 'work', status: 'uncertain', version: 1 });
  assert.equal(await w.step(), null);
  assert.equal(w.seen.includes('autopilot_next'), false, 'an uncertain delivery holds the chain');
});

test('auto writes the default safe set once and respects what the person turned off; switching the mode itself changes nothing; only the allowed calls',
  async t => {
  const w = await world(t, { mode: 'step' });
  const grants = async () => (await w.engine.readAccessGrants(w.project.id)).safe;
  assert.equal(await grants(), undefined, 'nothing written yet');
  w.engine.setAutopilotMode(w.project.id, 'auto');
  w.engine.setAutopilotMode(w.project.id, 'step');
  assert.equal(await grants(), undefined, 'switching the mode itself changes nothing');
  assert.equal(await w.engine.autopilotSafeDefaults(w.project.id), true);
  assert.deepEqual(await grants(), { enabled: true, off: [], on: [], extra: [] },
    'the default set is explicit and the default-off items (npm test, git log) stay off');
  assert.equal(await w.engine.autopilotSafeDefaults(w.project.id), false, 'a second call changes nothing');
  await w.engine.setSafeCommands(w.project.id, { item: { id: 'cat', on: false } });
  await w.engine.setSafeCommands(w.project.id, { item: { id: 'npm-test', on: true } });
  const mine = JSON.stringify(await grants());
  assert.equal(await w.engine.autopilotSafeDefaults(w.project.id), false);
  assert.equal(JSON.stringify(await grants()), mine, 'items the person turned off or on are respected');
  await w.engine.setSafeCommands(w.project.id, { enabled: false });
  assert.equal(await w.engine.autopilotSafeDefaults(w.project.id), false);
  assert.equal((await grants()).enabled, false, 'a person who turned the whole set off keeps it off');
  const before = JSON.stringify(await w.engine.readAccessGrants(w.project.id));
  w.engine.setAutopilotMode(w.project.id, 'auto');
  assert.equal(JSON.stringify(await w.engine.readAccessGrants(w.project.id)), before);
  const { readdir } = await import('node:fs/promises');
  const dir = new URL('../src/goals/autopilot/', import.meta.url), source = (await Promise.all((await readdir(dir)).map(name => readFile(new URL(name, dir), 'utf8')))).join('\n');
  for (const name of ['decidedBy', "kind: 'manual'"]) assert.equal(source.includes(name), false, `the autopilot modules must not use ${name}`);
  const decided = (await w.engine.listAccessGrants(w.project.id)).filter(g => g.decidedBy === 'auto');
  assert.equal(decided.length, 0, 'decidedBy auto never appears');
});

test('the default budget is on (5 rounds, 3 goals, 6 hours); reaching it asks "continue?" and answering counts again', async t => {
  const w = await world(t, { rounds: [round([q('constraints')]), round([q('scope_out')]), round([], { complete: true, firstGoals: goals('목표 하나입니다') })] });
  assert.deepEqual(w.now().autopilot.budget, { rounds: 5, goals: 3, minutes: 360 });
  const own = w.engine.setAutopilotBudget(w.project.id, { rounds: 1 });
  assert.deepEqual(own.budget, { rounds: 1, goals: null, minutes: null });
  await w.step();      // 첫 회차를 보낸다(1/1)
  assert.equal(w.now().autopilot.autoRounds, 1);
  await w.step();      // 두 번째 회차: 예산 도달
  const stopped = w.now().autopilot.stopped;
  assert.match(stopped.reason, /예산\(자동 질문 회차 1회\)/);
  assert.equal(stopped.budget, true);
  const item = w.engine.decisions().items.find(i => i.kind === 'autocontinue');
  assert.deepEqual(item.options.map(o => o.id), ['continue', 'stop']);
  await w.engine.answerDecision({ id: item.id, option: 'stop' });
  assert.equal(w.now().autopilot.stopped.declined, true);
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'autocontinue'), false, 'declined: no more asking');
  w.engine.stopAutopilot(w.project.id);      // 이미 멈춘 상태: 변화 없음
  const again = w.now().autopilot;
  w.engine.resumeAutopilot(w.project.id);
  assert.equal(w.now().autopilot.stopped, null);
  await w.step();
  assert.equal(w.now().autopilot.autoRounds, 2, 'resumed: the count starts again');
  assert.equal(again.stopped.declined, true);
  w.clock.at = Date.UTC(2026, 9, 20, 16, 0, 0);
  await w.step();
  const night = w.engine.decisions().items.find(i => i.kind === 'autonight');
  if (night) assert.equal(night.info, true);
});

test('"run at night" is a per-project setting (off by default): on, a new goal starts at 01:00 KST; it is logged on and off, and the card shows it', async t => {
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('목표 하나입니다', '목표 둘입니다', '목표 셋입니다') })] });
  await w.step();
  w.clock.at = Date.UTC(2026, 9, 20, 16, 0, 0);      // 01:00 KST
  assert.equal(w.now().autopilot.nightRun ?? false, false, 'off by default');
  assert.equal(await w.step(), null);assert.equal(w.store.all('runs').length, 0, 'held at night by default');
  w.engine.setAutopilotNightRun(w.project.id, true, { by: 'local' });
  await w.step();
  assert.equal(w.store.all('runs').length, 1, 'with night run on the goal starts at night');
  assert.equal(w.now().autopilot.nightHold, false);
  w.engine.setAutopilotNightRun(w.project.id, false, { by: 'local' });
  assert.deepEqual(w.now().autopilot.log.filter(e => e.step.startsWith('night-run')).map(e => [e.step, e.by]), [['night-run:on', 'local'], ['night-run:off', 'local']]);
  assert.throws(() => w.engine.setAutopilotNightRun(w.project.id, 'yes'), /켜기 또는 끄기/);
  const { renderAutopilotCard } = await import('../public/views/render-autopilot.js');
  assert.match(renderAutopilotCard({ ...w.now(), autopilot: { ...w.now().autopilot, nightRun: true } }), /밤에도 진행: 켜짐/);
  assert.match(renderAutopilotCard(w.now()), /밤에도 진행: 꺼짐/);
});
test('a night hold is a quiet decision-box item that can be acknowledged, and it goes away when the hold ends', async t => {
  const w = await world(t, { rounds: oneGoal('목표 하나입니다') });
  await w.step();
  w.clock.at = Date.UTC(2026, 9, 20, 16, 0, 0);
  await w.step();
  const night = w.engine.decisions().items.find(i => i.kind === 'autonight');
  assert.deepEqual([night.info, night.notify, night.options.map(o => o.id)], [false, false, ['run', 'ok']]);
  const list = w.engine.decisions();
  assert.equal(list.counts.notify, list.items.filter(i => i.kind !== 'autonight' && i.here && i.notify).length, 'the night item never rings the bell');
  await w.engine.answerDecision({ id: night.id, option: 'ok' });
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'autonight'), false, 'acknowledged: gone for this hold');
  w.clock.at = Date.UTC(2026, 9, 20, 22, 0, 0);
  await w.step();
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'autonight'), false);
  w.finish();
  w.clock.at = Date.UTC(2026, 9, 21, 16, 0, 0);      // 다음 밤: 새 보류는 새 항목
  await w.step();
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'autonight'), true);
});

test('while the chain runs it only reaches the fixed list of engine methods and none of the forbidden ones (every engine method access is recorded)',
  async t => {
  const w = await world(t, { rounds: [round([q('constraints', { recommended: '서버 코드는 건드리지 않기' })]), round([],
    { complete: true, firstGoals: goals('목표 하나입니다') })],
    nexts: [{ done: false, reason: 'r', goals: goals('회귀 시험 추가') }, { done: true, reason: '끝' }] });
  const touched = new Set(), own = new Set(Object.keys(autopilot));
  const proxy = new Proxy(w.engine, { get(target, name) {
    const value = Reflect.get(target, name, target);
    if (typeof value !== 'function') return value;
    touched.add(String(name));
    return value.bind(own.has(name) ? proxy : target);      // 자동 진행 자신의 메서드는 안의 호출도 기록하고, 엔진의 나머지는 한 겹만 본다
  } });
  const step = async () => { await Engine.prototype.autoAdvance.call(proxy, w.project.id); await w.settle(); };
  await step();
  await step();
  await step();
  w.finish();
  await step();
  await step();
  w.finish();
  await step();
  assert.equal(w.now().autopilot.done, true, 'the whole chain ran through the proxy');
  const userOnly = ['resumeAutopilot', 'stopAutopilot', 'setAutopilotBudget', 'setAutopilotMode', 'applyAutopilotDecision', 'autopilotSafeDefaults'];
  const allowed = new Set([...own].filter(name => !userOnly.includes(name)).concat(['now', 'chatFailedActions', 'accessChangedSince', 'goalAccessContext', 'quietUserNotes', 'draftIntake', 'submitIntake', 'confirmIntake', 'decideIntakeGoal',
    'intakeSessionFree', 'session', 'intakeBind', 'deliverAgent', 'planGoalAuthorization', 'planGrants', 'syncContinuation', 'finalizeContinuation',
    'continuationEligibility', 'intakePlanSnapshot', 'completionContractDigest', 'planCandidateDigest',
    'roleChangeBusy', 'recordAuto', 'recordAutoGoalStart', 'startBusyReason', 'deliverAgent', 'recordStream', 'finishStream', 'drainProjectChatQueue', 'oneShotSend', 'oneShotClose',
    'quietCounterReset', 'quietIdleCheck', 'quietRepairJson', 'quietAskFormatFailed', 'quietRecordDuplicates', 'quietConsultDone']));      // 방해금지 v2(Q2-5) 가드: 방해금지가 꺼져 있으면 아무것도 하지 않는다
  assert.deepEqual([...touched].filter(name => !allowed.has(name)), [], 'only the fixed list is reached');
  const forbidden = ['decideAccess', 'addAccessGrant', 'approveAlways', 'persistAlways', 'revokeAccessGrant', 'applyDecision', 'finishDecision',
    'answerDecision',
    'requestRoleChange', 'cancelRoleChange', 'applyRoleChangeDecision', 'stopProject', 'pauseProject', 'deleteProject', 'deleteRun', 'extend', 'resumeAfter',
    'fixGoal', 'setOutcome', 'issueApproval', 'setSafeCommands', 'revise'];
  for (const name of forbidden) {
    assert.equal(typeof Engine.prototype[name], 'function', `${name} exists on the engine (the list is not vacuous)`);
    assert.equal(touched.has(name), false, `${name} must not be reached`);
  }
});

test('an attachment sentence only in a description is found, and a goal from a spec with auto-filled values is goal-model', async t => {
  const phrase = '업로드 실패는 서버가 413을 돌려줄 때 생기며 클라이언트 재시도 로직을 먼저 고쳐야 한다';
  const attached = [{ n: 1, name: 'notes.md', text: `배경 설명. ${phrase}. 그 밖의 내용.` }];
  assert.equal(goalFromAttachment('업로드 문제 정리', '사진 앨범 요구사항', attached), null, 'the title alone is not in the attachment');
  assert.equal(goalFromAttachment(phrase, '사진 앨범 요구사항', attached)?.name, 'notes.md', 'a description phrase is found');
  const w = await world(t, { rounds: [round([q('scope_in', { recommended: '업로드 오류 수정', options: ['업로드 오류 수정'] })]),
    round([], { complete: true, firstGoals: [{ title: '업로드 문제 정리', description: `${phrase}.` }] })] });
  await w.step();
  await w.step();
  const confirmed = specDefaults(w.now());
  assert.deepEqual([confirmed.fromAuto, confirmed.fromAttachment], [true, false]);
  const sources = [], propose = w.engine.proposeAccess.bind(w.engine);
  w.engine.proposeAccess = (projectId, text, source) => { sources.push(source); return propose(projectId, text, source); };
  await w.engine.goalFromSpec(w.project.id, { requestId: id() });
  assert.deepEqual(sources, ['goal-model'], 'auto-filled values are the model\'s words, not the person\'s');
});

test('with attachments every candidate needs a person, a review without the lead\'s completion signal is never confirmed, and role changes only hold ' +
  'while busy', async t => {
  const w = await world(t, { rounds: oneGoal('평범한 목표입니다') });
  await w.step();
  const withFiles = w.now();
  withFiles.intake.attachments = [{ n: 1, name: 'notes.md', kind: 'upload', size: 10 }];
  w.store.put('projects', withFiles);
  await w.step();
  assert.equal(w.store.all('runs').length, 0);
  assert.match(w.now().autopilot.needsPerson.reason, /첨부 자료가 있는 프로젝트/);
  const open = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('목표 하나입니다') })] });
  assert.equal(open.now().intake.status, 'review');
  const noSignal = open.now();noSignal.intake.complete = false;open.store.put('projects', noSignal);      // 질문 0개·미완료 회신은 이제 사양 검토로 가지 못한다: 완료 신호가 없는 검토 상태는 직접 만든다
  assert.equal(open.now().intake.complete, false);
  await open.step();
  assert.equal(open.now().intake.status, 'review', 'not confirmed without the completion signal');
  assert.match(autopilotStage(open.now(), []).next, /완료 신호 없이 사양 검토/);
  const busy = await world(t, { rounds: oneGoal('역할 목표입니다') });
  await busy.step();
  const held = busy.now();
  held.roleChange = { status: 'finishing' };
  busy.store.put('projects', held);
  assert.equal(await busy.step(), null);
  assert.equal(busy.store.all('runs').length, 0, 'held while the roles are being saved');
  held.roleChange = { status: 'done' };
  busy.store.put('projects', held);
  await busy.step();
  assert.equal(busy.store.all('runs').length, 1, 'a finished role change no longer holds the chain');
  assert.equal(busy.engine.setAutopilotMode(busy.project.id, 'step').mode, 'step', 'step is always allowed');
});

test('a title with a number or ordinal suffix is the same goal, and the same reply twice is a repeat even with new titles', async t => {
  const w = await world(t, { rounds: oneGoal('업로드 오류 수정'),
    nexts: [{ done: false, reason: 'r', goals: goals('업로드 오류 수정 2차') }, { done: false, reason: 'r', goals: goals('다른 목표입니다') },
      { done: false, reason: 'r', goals: goals('다른 목표입니다') }] });
  await w.step();
  await w.step();
  w.finish();
  await w.step();
  assert.equal(w.now().autopilot.repeats, 1, 'the "2차" variant is the same goal');
  await w.step();
  assert.equal(w.now().autopilot.repeats, 0, 'a new goal resets the count');
  await w.step();      // 새 목표를 시작한다
  w.finish();
  await w.step();
  assert.equal(w.now().autopilot.repeats, 1, 'the same reply as the one before is a repeat');
});

test('the call count and the token sum cover the lead\'s deliveries (intake rounds, requests) and the goals\' deliveries', async t => {
  const w = await world(t, { rounds: oneGoal('목표 하나입니다') });
  await w.step();
  await w.step();
  const run = w.store.all('runs')[0], project = w.now();
  w.store.put('deliveries', { id: id(), runId: run.id, projectId: w.project.id, sessionId: run.sessionId, kind: 'work', status: 'succeeded', version: 1,
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, telemetry:{dispatchStatus:'succeeded',usageEvidence:{scope:'delivery',status:'measured',total:15}} });
  w.store.put('deliveries', { id: id(), runId: null, projectId: w.project.id, sessionId: project.intake.lead.sessionId, kind: 'intake_suggest',
    status: 'succeeded', version: 0, usage: { inputTokens: 3, outputTokens: 4 }, telemetry:{dispatchStatus:'succeeded',usageEvidence:{scope:'delivery',status:'partial',total:null}} });
  const before = w.engine.autopilotTotals(w.now(), [run]);
  assert.ok(before.calls >= 3, `calls ${before.calls} include the intake round, the work and the request`);
  assert.equal(before.tokens, 15, 'only a measured delivery total is included');
  assert.ok(before.usageCoverage.partial >= 1);
});

test('the autopilot keeps its small guards: the lead request is read-only, auto values never count as direct evidence, an interrupted request is abandoned',
  async t => {
  const modes = [];
  const w = await world(t, { rounds: oneGoal('목표 하나입니다'),
    nexts: [(session) => { modes.push(session.mode); return { status: 'succeeded', nativeId: session.nativeId, result: '{"done":true,"reason":"끝"}' }; }] });
  await w.step();
  await w.step();
  w.finish();
  const lead = w.store.get('sessions', w.now().intake.lead.sessionId);
  w.store.put('sessions', { ...lead, mode: 'workspace-write' });      // 총괄 세션이 쓰기 가능이어도 이 요청은 읽기 전용으로 보낸다
  await w.step();
  assert.deepEqual(modes, ['read-only'], 'the remaining-work request is sent read-only');
  const intake = { sources: { scope_in: { kind: 'answer', questionId: 'q', auto: true } }, spec: { scope_in: 'x' },
    questions: [{ id: 'q', answeredBy: 'auto' }] };
  assert.deepEqual([specSource(intake, 'scope_in').kind, specSource(intake, 'scope_in').direct], ['auto', false]);
  assert.equal(specSource({ ...intake, questions: [] }, 'scope_in').kind, 'auto', 'the source mark alone is enough');
  const store = new Store();
  store.put('deliveries', { id: id(), kind: 'autopilot_next', status: 'running', runId: null });
  store.recover(1);
  assert.equal(store.all('deliveries')[0].status, 'abandoned');
  store.close();
});

test('through a real round a candidate whose description (not the title) quotes an attachment gets the attachment mark', async t => {
  const phrase = '업로드 실패는 서버가 413을 돌려줄 때 생기며 클라이언트 재시도 로직을 먼저 고쳐야 한다';
  const w = await world(t, { attach: `배경 설명입니다. ${phrase}. 그 밖의 내용입니다.`,
    rounds: [round([], { complete: true, firstGoals: [{ title: '업로드 문제 정리', description: `${phrase}.` }] })] });
  assert.deepEqual(w.now().intake.firstGoals[0].fromAttachment, { n: 1, name: 'notes.md' });
});

test('an autopilot without a budget field (an old project, or auto chosen later) gets the default, null stays off, and a missing value is refused', async t => {
  const w = await world(t, { rounds: oneGoal('목표 하나입니다') });
  const old = w.now();
  delete old.autopilot.budget;
  delete old.autopilot.budgetBase;
  w.store.put('projects', old);
  await w.step();
  assert.deepEqual(w.now().autopilot.budget, { rounds: 5, goals: 3, minutes: 360 }, 'the first step fills the default');
  assert.equal(w.now().autopilot.budgetBase.at, w.clock.at);
  assert.equal(w.engine.setAutopilotBudget(w.project.id, null).budget, null);
  w.engine.setAutopilotMode(w.project.id, 'step');
  w.engine.setAutopilotMode(w.project.id, 'auto');
  assert.equal(w.now().autopilot.budget, null, 'null is the person\'s choice and stays');
  assert.throws(() => w.engine.setAutopilotBudget(w.project.id, undefined), /예산 값을 확인/);
  const later = await world(t, { rounds: oneGoal('목표 둘입니다') });
  const bare = later.now();
  delete bare.autopilot.budget;
  bare.autopilot.mode = 'step';
  later.store.put('projects', bare);
  later.engine.setAutopilotMode(later.project.id, 'auto');
  assert.deepEqual(later.now().autopilot.budget, { rounds: 5, goals: 3, minutes: 360 }, 'switching to auto fills it too');
});

test('auto cannot be chosen for a project without roles, and the same reply twice is a repeat even when the titles are new', async t => {
  const w = await world(t, { rounds: oneGoal('역할 없는 목표입니다') });
  const bare = w.now();
  delete bare.roles;
  w.store.put('projects', bare);
  assert.throws(() => w.engine.setAutopilotMode(w.project.id, 'auto'), error => error.status === 409 && /역할 구성/.test(error.message));
  const same = await world(t, { rounds: oneGoal('같은 회신 목표입니다'), nexts: [{ done: false, reason: 'r', goals: goals('완전히 새로운 첫 제안') },
    { done: false, reason: 'r', goals: goals('완전히 새로운 첫 제안') }] });
  await same.step();
  await same.step();
  same.finish();
  await same.step();
  const mark = same.now();
  mark.intake.firstGoals = mark.intake.firstGoals.filter(g => g.title !== '완전히 새로운 첫 제안');
  mark.intake.goalChoices = mark.intake.goalChoices.filter(c => c.index < mark.intake.firstGoals.length);
  same.store.put('projects', mark);
  await same.step();      // 같은 회신이 다시 왔고 제목은 목록에 없다: 그래도 반복으로 센다
  assert.equal(same.now().autopilot.repeats, 1);
});

test('the event for writing the safe default set records who chose auto (local or public), never a fixed "auto"', async t => {
  for (const by of ['local', 'public']) {
    const w = await world(t, { mode: 'step' });
    assert.equal(await w.engine.autopilotSafeDefaults(w.project.id, { by }), true);
    const event = w.store.latestEvents(50).filter(e => e.kind === 'project.safe_commands' && e.data.what === 'auto-default').at(-1);
    assert.equal(event.data.by, by);
  }
});

// ---- 한 번에 목표 하나(2026-10-20 실사용 사고): 후보 여러 개를 연달아 승인해도 동시에 시작하지 않고, 세션은 프로젝트에 묶여 다시 쓴다 ----
const three = () => [round([], { complete: true, firstGoals: goals('목표 하나입니다', '목표 둘입니다', '목표 셋입니다') })];

test('approval cards come one at a time and never while a goal runs; a second approval, even at the same moment, is refused (409)', async t => {
  const w = await world(t, { rounds: three() });
  await w.step();
  const cards = () => w.engine.decisions().items.filter(i => i.kind === 'intakegoal');
  assert.equal(cards().length, 1, 'only the first candidate has a card');
  assert.equal(cards()[0].goalIndex, 0);
  const both = await Promise.allSettled([w.engine.decideIntakeGoal(w.project.id, 0, 'create'), w.engine.decideIntakeGoal(w.project.id, 1, 'create')]);
  assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected'], 'two taps at once start exactly one goal');
  assert.equal(both[1].reason.status, 409);
  assert.match(both[1].reason.message, /앞 목표가 끝난 뒤 승인할 수 있습니다|시작하는 중/);
  assert.equal(w.store.all('runs').length, 1);
  assert.equal(cards().length, 0, 'while a goal runs no approval card is shown');
  await assert.rejects(w.engine.decideIntakeGoal(w.project.id, 2, 'create'), error => error.status === 409);
  w.finish();
  assert.deepEqual(cards().map(c => c.goalIndex), [1], 'when it has ended the next candidate gets the card');
  const items = w.engine.decisions();
  assert.equal(items.items.filter(i => i.kind === 'intakegoal' && i.options.length === 0).length, 0, 'no button-less waiting cards');
});

test('a goal in a folder where another goal is still running is refused before anything is created (409), until that one has ended', async t => {
  const w = await world(t, { rounds: oneGoal('목표 하나입니다') });
  await w.step();
  await w.step();
  const live = w.store.all('runs')[0], sessions = w.store.all('sessions').length;
  await assert.rejects(w.engine.quickGoal({ requestId: id(), text: '다른 목표를 같은 폴더에서' }, { defaultCwd: w.folder }),
    error => error.status === 409 && /같은 폴더에서 다른 목표가 실행 중/.test(error.message));
  assert.equal(w.store.all('runs').length, 1);
  assert.equal(w.store.all('sessions').length, sessions, 'no agent was created for the refused goal');
  w.store.put('runs', { ...live, status: 'cancelled' });
  const next = await w.engine.quickGoal({ requestId: id(), text: '앞 목표가 끝난 뒤의 목표' }, { defaultCwd: w.folder });
  assert.ok(next.run.id);
});

test('goal-exclusive sessions stay out of project role template and later goals get new teams',
  async t => {
  const w = await world(t, { rounds: three(), roles: { workMode: 'review', reviewer: { provider: 'codex', model: null, effort: null } } });
  await w.step();
  await w.engine.decideIntakeGoal(w.project.id, 0, 'create');
  const first = w.store.all('runs')[0], roles = w.now().roles;
  assert.notEqual(roles.agentSessionId,first.sessionId);assert.notEqual(roles.reviewerSessionId,first.reviewerId);
  const created = w.store.all('sessions').length;
  w.finish();
  await w.engine.decideIntakeGoal(w.project.id, 1, 'create');
  const second = w.store.all('runs')[1];
  assert.notEqual(second.sessionId,first.sessionId);assert.notEqual(second.reviewerId,first.reviewerId);
  assert.equal(w.store.all('sessions').length, created+2, 'a new goal gets a new executor and reviewer');
  w.finish();
  const actor = w.store.get('sessions', first.sessionId);
  w.store.put('sessions', { ...actor, state: 'unknown' });      // 쓸 수 없는 에이전트
  await w.engine.decideIntakeGoal(w.project.id, 2, 'create');
  const third = w.store.all('runs')[2], bound = w.now().roles;
  assert.notEqual(third.sessionId, first.sessionId, 'an unusable session is replaced');
  assert.notEqual(third.reviewerId, first.reviewerId);assert.notEqual(bound.agentSessionId,third.sessionId);
  const decoy = { ...w.store.get('sessions', first.reviewerId), id: id(), name: 'decoy-reviewer' };
  w.store.put('sessions', decoy);
  w.finish();
  const pick = options => w.engine.quickReviewerCandidate('codex', w.folder, [], options)?.id ?? null;
  assert.equal(pick({ bound: decoy.id }), decoy.id, 'the bound session is the one used even when another idle reviewer exists');
  assert.equal(pick({ bound: first.reviewerId }), first.reviewerId);
  assert.equal(pick({ bound: 'missing' }), null, 'a bound session that cannot be used is never replaced by a guess');
});

test('starts that arrive at the same moment through different paths produce exactly one goal (quick start x2, approval + quick start, approval + spec ' +
  'goal, API x2)', async t => {
  const count = settled => settled.filter(r => r.status === 'fulfilled').length;
  const quick = (w, text) => w.engine.quickGoal({ requestId: id(), text }, { defaultCwd: w.folder });
  // 1) 같은 폴더에 requestId가 다른 빠른 시작 두 건
  const a = await world(t, { rounds: oneGoal('목표 하나입니다') });
  const two = await Promise.allSettled([quick(a, '첫 번째 목표입니다'), quick(a, '두 번째 목표입니다')]);
  assert.equal(count(two), 1);
  assert.equal(two.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal(a.store.all('runs').length, 1);
  // 1b) 폴더가 다르고 프로젝트를 고르지 않은 두 빠른 시작: 둘 다 같은 프로젝트로 가므로 프로젝트 표시로 하나만 통과한다
  const e = await world(t, { rounds: oneGoal('다른 폴더 목표입니다') });
  const other = path.join(path.dirname(e.folder), 'second'), third = path.join(path.dirname(e.folder), 'third');
  await mkdir(other);
  await mkdir(third);
  const split = await Promise.allSettled([e.engine.quickGoal({ requestId: id(), text: '둘째 폴더의 목표', folder: other }, { defaultCwd: e.folder }),
    e.engine.quickGoal({ requestId: id(), text: '셋째 폴더의 목표', folder: third }, { defaultCwd: e.folder })]);
  assert.equal(count(split), 1, 'different folders, same project: one start');
  assert.equal(e.store.all('runs').length, 1);
  // 2) 첫 목표 승인 + 빠른 시작
  const b = await world(t, { rounds: oneGoal('승인 목표입니다') });
  await b.step();
  const mixed = await Promise.allSettled([b.engine.decideIntakeGoal(b.project.id, 0, 'create'), quick(b, '승인과 동시에 누른 빠른 시작')]);
  assert.equal(count(mixed), 1);
  assert.equal(b.store.all('runs').length, 1);
  // 3) 첫 목표 승인 + 사양 기반 목표
  const c = await world(t, { rounds: [round([q('scope_in', { recommended: '업로드 오류 수정' })]), round([], { complete: true, firstGoals: goals('사양 목표입니다') })] });
  await c.step();
  await c.step();
  const spec = await Promise.allSettled([c.engine.decideIntakeGoal(c.project.id, 0, 'create'), c.engine.goalFromSpec(c.project.id, { requestId: id() })]);
  assert.equal(count(spec), 1);
  assert.equal(c.store.all('runs').length, 1);
  // 4) POST /api/runs(createRunGuarded) 두 건: 세션은 다르고 폴더·프로젝트가 같다
  const d = await world(t, { rounds: oneGoal('API 목표입니다') });
  await d.step();
  const sessions = ['s1', 's2'].map(name => {
    const session = { id: id(), name, provider: 'codex', interface: 'cli', transport: 'managed', mode: 'workspace-write', role: 'actor', state: 'idle',
      cwd: d.folder,
      instance: 'i', createdAt: d.clock.at };
    d.store.put('sessions', session);
    return session;
  });
  const api = await Promise.allSettled(sessions.map(s => d.engine.createRunGuarded({ sessionId: s.id, projectId: d.project.id, goal: `API ${s.name}`,
    criteria: [{ type: 'manual', label: 'c' }] })));
  assert.equal(count(api), 1);
  assert.equal(d.store.all('runs').length, 1);
  assert.equal(d.engine.startSlots.projects.size + d.engine.startSlots.folders.size, 0, 'every slot is released when the start has finished');
  await assert.rejects(d.engine.createRunGuarded({ sessionId: sessions[0].id, projectId: 'missing', goal: 'x', criteria: [] }), error => error.status === 404);
});

test('the chain waits (no failure counted) while another project\'s goal runs in the same folder or another start holds the slot', async t => {
  const w = await world(t, { rounds: oneGoal('같은 폴더 목표입니다') });
  await w.step();
  const other = { id: id(), projectId: 'other-project', goal: '다른 프로젝트의 목표', status: 'monitoring', cwd: w.folder, createdAt: 1, sessionId: 's', criteria: [],
    limits: {} };
  w.store.put('runs', other);
  assert.equal(await w.step(), null);
  assert.equal(w.now().autopilot.failures, 0, 'waiting is not a failure');
  assert.match(w.now().autopilot.waitReason, /같은 폴더에서 다른 목표가 실행 중이거나 시작하는 중입니다\(다른 프로젝트의 목표\)/, 'the screen is told why it waits');
  assert.match(w.now().autopilot.next, /같은 폴더에서 다른 목표/);
  assert.equal(w.store.all('runs').length, 1, 'nothing was started');
  w.store.put('runs', { ...other, status: 'completed' });
  const held = w.engine.claimStart({ folder: w.folder });      // 다른 시작이 폴더를 잡고 있다
  assert.equal(await w.step(), null);
  assert.equal(w.now().autopilot.failures, 0);
  held();
  await w.step();
  assert.equal(w.store.all('runs').length, 2, 'the slot is free: the chain starts its goal');
  assert.equal(w.now().autopilot.waitReason ?? null, null, 'the reason goes away when nothing blocks');
  w.engine.autopilotFail(w.project.id, Object.assign(new Error('겹침'), { startBusy: true }));
  assert.equal(w.now().autopilot.failures, 0, 'an overlapping start is never counted');
  assert.throws(() => w.engine.claimStart({ folder: `${w.folder}/../${path.basename(w.folder)}` }), error => error.status === 409 && error.startBusy === true,
    'paths are compared normalized');
});

test('a session that is running a turn is not reused, and a session made for another project is not bound to this one', async t => {
  const w = await world(t, { rounds: three(), roles: { workMode: 'review', reviewer: { provider: 'codex', model: null, effort: null } } });
  await w.step();
  await w.engine.decideIntakeGoal(w.project.id, 0, 'create');
  const first = w.store.all('runs')[0];
  w.finish();
  w.engine.running.set(first.reviewerId, { deliveryId: 'x' });      // 지금 턴을 도는 중인 세션
  assert.equal(w.engine.quickReviewerCandidate('codex', w.folder, [], {})?.id ?? null, null, 'a running session is not a candidate');
  w.engine.running.delete(first.reviewerId);
  assert.equal(w.engine.quickReviewerCandidate('codex', w.folder, [], {})?.id, first.reviewerId);
  const foreign = { ...w.store.get('sessions', first.sessionId), id: id(), createdFor: 'another-project' };
  w.store.put('sessions', foreign);
  const project = w.now();
  project.roles = { ...project.roles, agentSessionId: undefined };
  delete project.roles.agentSessionId;
  w.store.put('projects', project);
  w.engine.quickBindRoles(w.project.id, { agent: { session: foreign, created: false } });
  assert.equal(w.now().roles.agentSessionId, undefined, 'a foreign session is not bound');
  w.engine.quickBindRoles(w.project.id, { agent: { session: w.store.get('sessions', first.sessionId), created: false } });
  assert.equal(w.now().roles.agentSessionId, first.sessionId);
});

test('a work reply with the three summary lines gets a stored summary (masked), one without gets null; the work and review prompts ask for the format and ' +
  'the decision prompt does not', async t => {
  const reply = '결론: 업로드 한도를 20MB로 올렸습니다. token=abc123secret\n다음 할 일: 사용자: 결과를 확인하고 승인해 주세요.\n상태: 완료\n\n상세 설명입니다.';
  const finishWith = async (rounds, result) => {
    const w = await world(t, { rounds });
    await w.step();
    await w.step();
    const run = w.store.all('runs')[0], session = w.store.get('sessions', run.sessionId);
    w.store.put('sessions', { ...session, state: 'idle' });
    const sent = { id: id(), runId: run.id, projectId: run.projectId, sessionId: run.sessionId, kind: 'work', status: 'running', version: run.version,
      createdAt: w.clock.at,
      body: '요청', attempts: [], result: null };
    w.store.put('deliveries', sent);
    w.engine.finish(sent.id, { status: 'succeeded', result });      // 서버가 전달을 끝낼 때와 같은 경로(finish)로 회신을 받는다
    return { w, run, delivery: w.store.get('deliveries', sent.id) };
  };
  const { w, run, delivery } = await finishWith(oneGoal('요약 목표입니다'), reply);
  assert.deepEqual(delivery.summary, { conclusion: '업로드 한도를 20MB로 올렸습니다. token=[redacted]', next: '사용자: 결과를 확인하고 승인해 주세요.', state: '완료' });
  assert.match(w.engine.promptBody(run, 'work'), /\[응답 형식\] 응답 맨 위에 요약 세 줄[\s\S]*「결론: …」[\s\S]*「다음 할 일: …」[\s\S]*「상태: 완료」/);
  assert.match(w.engine.promptBody(run, 'review'), /\[응답 형식\]/);
  assert.equal(w.engine.promptBody(run, 'decision').includes('[응답 형식]'), false, 'the decision prompt keeps its own JSON format');
  const plain = await finishWith(oneGoal('요약 없는 목표입니다'), '그냥 끝났습니다.');
  assert.equal(plain.delivery.summary, null);
});

test('project stop fences an automatic start still preparing and survives repeated stop', async t => {
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('준비 중인 목표') })] });
  await w.step();
  let entered; const ready = new Promise(r => { entered = r; });
  let release; const gate = new Promise(r => { release = r; });
  const original = w.engine.quickGoal.bind(w.engine);
  w.engine.quickGoal = async (request, options) => { entered(); await gate; options.planGuard(); return original(request, options); };
  const pending = w.step(); await ready;
  assert.equal(w.engine.deletionCheck(w.project.id).canStop, true);
  w.engine.stopProject(w.project.id); w.engine.stopProject(w.project.id);
  assert.match(w.engine.deletionCheck(w.project.id).reason, /정리/);
  assert.throws(() => w.engine.resumeAutopilot(w.project.id), /정리/);
  release(); await assert.rejects(pending, /중지/);
  assert.equal(w.store.all('runs').filter(r => r.projectId === w.project.id).length, 0);
  await w.step(); assert.ok(w.now().autopilot.stopped);
  w.engine.resumeAutopilot(w.project.id); await w.step();
  assert.equal(w.store.all('runs').filter(r => r.projectId === w.project.id).length, 1);
});

test('project stop discards late automatic followup and blocks deletion until it settles', async t => {
  let entered; const ready = new Promise(r => { entered = r; });
  let release; const gate = new Promise(r => { release = r; });
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('첫 목표') })], nexts: [async session => {
    entered(); await gate; return { status: 'succeeded', nativeId: session.nativeId, result: JSON.stringify({ done: false, goals: goals('늦은 목표') }) };
  }] });
  await w.step(); await w.step(); w.finish();
  const pending = w.step(); await ready; assert.equal(w.engine.deletionCheck(w.project.id).canStop, true); w.engine.stopProject(w.project.id);
  assert.match(w.engine.deletionCheck(w.project.id).reason, /정리/);
  release(); await pending;
  assert.ok(w.now().autopilot.stopped);
  assert.equal(w.now().intake.firstGoals.some(g => g.title === '늦은 목표'), false);
  const record = w.store.all('deliveries').find(d => d.kind === 'autopilot_next');
  assert.equal(record.status, 'abandoned'); assert.equal(record.result, null);
  await w.step(); assert.equal(w.now().intake.firstGoals.length, 1);
});

test('attachment read cannot restore a stopped or changed project after an automatic reply', async t => {
  const w = await world(t, {attach:'참고 문서', rounds:[round([], {complete:true,firstGoals:goals('기존 목표')})], nexts:[{done:false, goals:goals('새 목표')}]});
  const project=w.now();project.intake.status='confirmed';project.intake.firstGoals=goals('기존 목표');project.intake.goalChoices=[];w.store.put('projects',project);
  let entered, release; const started=new Promise(r=>{entered=r;}), gate=new Promise(r=>{release=r;});
  w.engine.readAttachments=async()=>{entered();await gate;return [];};
  const pending=w.engine.autoAskNext(project.id,[]);await started;
  const stopped=w.now();stopped.stopGeneration=(stopped.stopGeneration||0)+1;stopped.autopilot.stopped={reason:'사용자 중지'};w.store.put('projects',stopped);
  release();await pending;
  const after=w.now();assert.equal(after.autopilot.stopped.reason,'사용자 중지');assert.deepEqual(after.intake.firstGoals.map(g=>g.title),['기존 목표']);
});

// 결함 47 후속: 목표 50개·장부 항목이 큰 프로젝트도 남은 일 확인 요청이 상한을 넘지 않고, 열린 항목·최근 목표의 근거는 남는다.
test('nextPrompt compacts old goals and closed ledger items deterministically so a large project stays under the cap',()=>{
  const big='가'.repeat(5000);
  const runs=Array.from({length:50},(_,i)=>({id:`r${i}`,version:1,goal:`목표 ${i}`,status:'completed',reason:big,createdAt:i,criteria:[{id:'c',type:'actor',label:'x',status:'passed',evidence:[{detail:big}]}]}));
  const items=Array.from({length:55},(_,i)=>({id:`i${i}`,title:`항목 ${i}`,description:big,status:i===54?'unresolved':'verified',verification:{x:big},approval:{x:big},reason:big,runId:`r${i%50}`}));
  const body=nextPrompt({intake:{spec:{a:'b'},folder:'/w',questions:[]},continuation:{items}},runs);
  assert.ok(body.length<240000);assert.match(body,/오래된 목표/);assert.match(body,/"id":"r49"/);
  assert.ok(body.includes('"id":"i54"')&&body.includes('unresolved'),'the open item stays');
});

// 결함 90: 멈춰 있는(반드시 멈춤·건너뜀) 목표를 다시 제안한 것은 반복이 아니고, 사람의 계획 승인은 멈춘 자동 진행을 이어 간다.
test('a re-proposal of a goal that is stopped waiting for the user is not counted as a repeat, and approving the plan resumes the autopilot', async t => {
  const w = await world(t, { rounds: [round([], { complete: true })], nexts: [{ done: false, goals: goals('올리기') }] });
  await w.ready(goals('만들기', '올리기'));
  await w.step();w.finish('completed');await w.step();w.finish('stopped_hard');
  for (let i = 0; i < 4 && !w.now().autopilot.stopped; i++) await w.step();
  const stopped = w.now().autopilot.stopped;
  assert.ok(stopped, 'it waits for the user');assert.match(stopped.reason, /「올리기」.*결정을 기다립니다/);
  assert.equal(w.now().autopilot.log.some(e => e.step === 'stopped-by-repeat'), false);
  assert.equal(w.runs().length, 2, 'no new goal and no revival by the app');
});
test('approving a plan while the autopilot is stopped starts the goal; a budget stop still asks first', async t => {
  const w = await world(t, { rounds: [round([], { complete: true })] });
  await w.ready(goals('이어서 할 일'));
  const p = w.now();p.intake.planApprovalRequired = true;w.store.put('projects', p);
  const approve = () => w.engine.approveIntakePlan(w.project.id, 'approve', { planDigest: w.engine.intakePlanSnapshot(w.now()).digest });
  w.engine.autoStopNow(w.now(), '총괄이 이미 한 목표를 두 번 연속 다시 제안해 더 진행하지 않습니다.', 'stopped-by-repeat');
  await w.step();assert.equal(w.runs().length, 0);
  approve();
  assert.equal(w.now().autopilot.stopped, null);
  await w.step();assert.equal(w.runs().length, 1, 'the approved goal started');
  const c = await world(t, { rounds: [round([], { complete: true })] });
  await c.ready(goals('직접 시작'));
  c.engine.autoStopNow(c.now(), '반복', 'stopped-by-repeat');
  await c.engine.decideIntakeGoal(c.project.id, 0, 'create');
  assert.equal(c.now().autopilot.stopped, null, 'a person starting the goal clears that stop');
  const b = await world(t, { rounds: [round([], { complete: true })] });
  await b.ready(goals('예산 일'));
  const bp = b.now();bp.intake.planApprovalRequired = true;b.store.put('projects', bp);
  b.engine.autoStopNow(b.now(), '예산', 'stopped-by-budget', undefined, { budget: true });
  b.engine.approveIntakePlan(b.project.id, 'approve', { planDigest: b.engine.intakePlanSnapshot(b.now()).digest });
  assert.ok(b.now().autopilot.stopped?.budget);
});

// 결함 92: 「이어서 자동 진행」을 누르면 옛 기록으로 바로 다시 서지 않고 총괄에게 다시 묻는다. 그 뒤 같은 제안이 두 번이면 서는 것은 맞다.
test('resuming an autopilot stopped for repeating asks the lead again before it can stop', async t => {
  const again = { done: false, reason: 'r', goals: goals('같은 일') };
  const w = await world(t, { rounds: [round([], { complete: true })], nexts: [again, again, again, again] });
  await w.ready(goals('같은 일'));
  await w.step();w.finish('completed');
  for (let i = 0; i < 4 && !w.now().autopilot.stopped; i++) await w.step();
  assert.ok(w.now().autopilot.stopped);const asked = () => w.seen.filter(k => k === 'autopilot_next').length, before = asked();
  const p = w.now();p.autopilot.seenRun = null;p.autopilot.repeats = 1;w.store.put('projects', p);
  w.engine.resumeAutopilot(w.project.id);
  await w.step();
  assert.equal(w.now().autopilot.stopped, null, 'not stopped right after the click');assert.equal(asked(), before + 1, 'the lead was asked again');
  await w.step();
  assert.match(w.now().autopilot.stopped.reason, /이미 한 목표를 두 번 연속/);assert.equal(asked(), before + 2);
});

// 결함 104: 밤 쉼은 앱이 스스로 시작하는 목표에만. 사람의 승인·「지금 이어서 진행」은 막지 않는다.
test('104: a plan a person approves at night starts at once; the next automatic goal still waits for the morning', async t => {
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('목표 하나입니다', '목표 둘입니다', '목표 셋입니다') })] });
  const p = w.now();p.intake && (p.intake.planApprovalRequired = true);w.store.put('projects', p);
  w.clock.at = Date.UTC(2026, 9, 20, 16, 0, 0);      // 01:00 KST
  await w.step();
  const held = w.now();held.intake.planApprovalRequired = true;w.store.put('projects', held);
  await w.step();
  assert.equal(w.store.all('runs').length, 0);
  w.engine.approveIntakePlan(w.project.id, 'approve', { planDigest: w.engine.intakePlanSnapshot(w.now()).digest });
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'intakeplan' || i.kind === 'autonight'), false, 'nothing left to press');
  await w.step();
  assert.equal(w.store.all('runs').length, 1, 'the approved goal starts at night');
  assert.equal(w.now().autopilot.nightPass, null);
  w.finish();
  await w.step();
  assert.equal(w.store.all('runs').length, 1, 'the next one is held');
  assert.equal(w.now().autopilot.nightHold, true);
});
test('104: "go on now" on the night card runs for this night only, and only a person can press it', async t => {
  const w = await world(t, { rounds: [round([], { complete: true, firstGoals: goals('목표 하나입니다', '목표 둘입니다', '목표 셋입니다') })] });
  await w.step();
  w.clock.at = Date.UTC(2026, 9, 20, 16, 0, 0);
  await w.step();
  const night = w.engine.decisions().items.find(i => i.kind === 'autonight');
  for (const services of [{ viaChat: true }, { quietLead: true }]) assert.throws(() => w.engine.applyAutopilotDecision(night, 'run', services), error => error.status === 403);
  await w.engine.answerDecision({ id: night.id, option: 'run' });
  await w.step();
  assert.equal(w.store.all('runs').length, 1);
  w.finish();
  await w.step();
  assert.equal(w.store.all('runs').length, 2, 'goes on during this night');
  w.finish();
  w.clock.at = Date.UTC(2026, 9, 21, 16, 0, 0);
  await w.step();
  assert.equal(w.store.all('runs').length, 2, 'the next night rests again');
});
