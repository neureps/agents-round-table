import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { QUICK_COMPLETIONS, QUICK_MINUTES, completionDefinitions, goalTitle, splitCommand, isDefaultResultConfirmation, allowsDefaultResultDelegation } from '../src/goals/tasks.js';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';
import { leadBlocked, quickRoles, quickPlanRequest, quickStartRequest } from '../public/views/render-quick.js';
import { defaultAgentMode } from '../src/agents/detect.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';
const defaultMode = () => defaultAgentMode('actor');

const readyChecks = [
  { id: 'installed', status: 'ready', detail: '1.0' }, { id: 'cwd', status: 'ready' }, { id: 'login', status: 'ready' }, { id: 'auth', status: 'ready' }
];
const checks = { ok: readyChecks };
const inventory = async () => ({ resources: [{ localId: 'cpu', kind: 'cpu', name: 'CPU', details: { cores: 4 } }], observations: {} });
const UUID = () => id();

// 빠른 시작을 시험하는 엔진: 가짜 준비 검사·전달기, 로컬 예약 컨트롤러(옵션으로 하드웨어 정보 읽기를 늦춘다).
async function quick(t, { diagnose, inventoryRead = inventory, config, initialize = true, clock, guard = false } = {}) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-quick-goal-')));
  const store = new Store(), calls = [], adapters = new CliAdapters();
  adapters.diagnose = diagnose ?? (async ({ provider }) => ({ provider, checks: checks.ok, canTest: true }));
  adapters.deliver = async (session, delivery) => {
    calls.push({ session, delivery });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: 'done' };
  };
  if (config) store.put('meta', { id: 'task-resource-config', ...config });
  const resources = new TaskResourceController({ store, nodeId: 'this-node', inventory: inventoryRead });
  const ready = initialize ? resources.initialize() : null;
  if (initialize) await ready.catch(() => {});
  const engine = new Engine(store, { adapters, resources, ...(clock ? { now: clock } : {}) });
  engine.quickInventoryWaitMs = 300;
  engine.quickFolderGuardOff = !guard;      // 한 폴더 한 목표 가드: 가드를 시험하는 곳만 켠다(다른 시험은 같은 폴더에서 여러 목표를 만든다)
  t.after(async () => { await engine.shutdown(); store.close(); });
  const sentence = '로그인 오류 문구를 고쳐 주세요\n자세한 설명';
  const ask = (extra = {}, context = {}) => engine.quickGoal({ requestId: UUID(), text: sentence, ...extra }, { defaultCwd: folder, ...context });
  return { folder, store, engine, resources, adapters, calls, ask, ready };
}

test('goal titles, commands and completion choices are built by pure rules', () => {
  assert.equal(goalTitle('\n  첫 줄  \n둘째 줄'), '첫 줄');
  assert.equal(goalTitle(''), '');
  const long = `${'단어 '.repeat(60)}끝`;
  assert.ok(goalTitle(long).length <= 120 && !goalTitle(long).endsWith(' '), 'cut at a word boundary within 120 characters');
  assert.equal(goalTitle('가'.repeat(130)).length, 120, 'no space to cut at: hard cut');
  assert.deepEqual(splitCommand('  npm   test -- --run '), { command: 'npm', args: ['test', '--', '--run'] });
  assert.throws(() => splitCommand('   '), /한 줄/);
  assert.throws(() => splitCommand(`a${'\0'}b`), /한 줄/);
  assert.deepEqual(QUICK_MINUTES, [30, 60, 180]);
  assert.deepEqual(QUICK_COMPLETIONS, ['confirm', 'command', 'both']);
  assert.deepEqual(completionDefinitions('confirm').map(c => c.type), ['actor', 'manual']);
  assert.deepEqual(completionDefinitions('command', 'npm test').map(c => c.type), ['actor', 'command']);
  const both = completionDefinitions('both', 'npm test -- --run');
  assert.deepEqual(both.map(c => c.type), ['actor', 'command', 'manual']);
  assert.deepEqual([both[1].command, both[1].args], ['npm', ['test', '--', '--run']]);
  assert.throws(() => completionDefinitions('command', ''), /한 줄/, 'the test command is required when it is chosen');
  assert.throws(() => completionDefinitions('none'), /완료 조건/);
});

test('one request creates the project, the agent and the goal, turns local mode on without opening the network, and starts', async t => {
  const f = await quick(t);
  const result = await f.ask();
  assert.equal(result.started, true);
  // 2026-11-30 사용자 결정(「클로드」): 공급자를 적지 않으면 Claude가 먼저다(전에는 감지 목록의 첫째 Codex였다).
  assert.deepEqual(result.notes, [`Claude Code · ${path.basename(f.folder)} 에이전트를 만들었습니다. 모델 Sonnet 5.5 · 추론 강도 medium. 실행은 이 프로젝트 폴더 안에서만 파일을 고칠 수 있습니다.`,
    '프로젝트를 만들었습니다.',
    '이 기기를 주관 기기로 켰습니다(네트워크는 열지 않았습니다).']);
  const run = f.engine.run(result.run.id);
  assert.deepEqual([run.workMode, run.goal, run.description, run.cwd], ['general', '로그인 오류 문구를 고쳐 주세요', '로그인 오류 문구를 고쳐 주세요\n자세한 설명', f.folder]);
  assert.equal(run.limits.durationMs, 60 * 60000);
  assert.deepEqual(run.criteria.map(c => c.type), ['actor', 'manual'], 'default completion: the agent report plus one user confirmation');
  assert.equal(f.engine.store.get('projects', run.projectId).name, path.basename(f.folder));
  assert.equal(f.engine.session(run.sessionId).mode, 'workspace-write');
  assert.equal(f.resources.status().phase, 'local-ready');
  assert.deepEqual(f.resources.config(), { id: 'task-resource-config', enabled: true, hostNodeId: 'this-node' });
  assert.equal(f.calls.length, 0, 'registering and starting call no model before the first tick');
  await f.engine.tick();
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
  assert.equal(f.calls[0].delivery.kind, 'work', 'no shared hardware is registered, so there is no hardware plan: the first request is the work (WO-7a)');
});

test('the same request id returns the same goal and creates nothing twice, even when two taps arrive together', async t => {
  const f = await quick(t), requestId = UUID();
  const [first, second] = await Promise.all([f.ask({ requestId }), f.ask({ requestId })]);
  assert.equal(first.run.id, second.run.id);
  const third = await f.ask({ requestId });
  assert.equal(third.run.id, first.run.id);
  assert.equal(third.repeated, true);
  assert.equal(f.store.all('runs').length, 1);
  assert.equal(f.store.all('sessions').length, 1);
  assert.equal(f.store.all('projects').length, 1);
  assert.equal((await f.ask()).run.id === first.run.id, false, 'a new request id makes a new goal');
});

test('an idle agent of the same folder and provider is reused; a busy one makes a new numbered agent', async t => {
  const f = await quick(t);
  const agent = await f.engine.quickAgent({ provider: 'codex' }, f.folder);
  const first = await f.ask({ requestId: UUID() });
  assert.equal(first.agent.created, false);
  assert.equal(first.agent.id, agent.id, 'the idle agent is reused');
  assert.equal(f.store.all('sessions').length, 1);
  const second = await f.ask({ requestId: UUID() });
  assert.equal(second.agent.created, true, 'the first agent now has an open goal');
  assert.equal(second.agent.name, `Codex · ${path.basename(f.folder)} 2`);
  assert.equal(f.store.all('projects').length, 1, 'the project is reused too');
  assert.equal(f.store.get('sessions', agent.id).createdFor ?? null, null, 'a session made by hand has no project origin');
  assert.equal(f.store.get('sessions', second.agent.id).createdFor, second.project.id, 'a session made by a quick start remembers the project that made it');
});

test('the local origin can name a folder directly (it must really exist), and the public origin can only pick from the list', async t => {
  const f = await quick(t);
  await assert.rejects(f.ask({ folder: path.join(f.folder, 'missing') }), /작업 폴더를 확인하세요/);
  await assert.rejects(f.ask({ folder: 'relative/dir' }), /작업 폴더를 확인하세요/);
  await assert.rejects(f.ask({ folder: 5 }), /작업 폴더를 확인하세요/);
  assert.equal(f.store.all('runs').length, 0, 'nothing was created');
  await assert.rejects(f.ask({ folder: '/etc' }, { actor: PUBLIC_ACTOR }), /최근에 쓴 작업 폴더/, 'a full path never selects a folder from the public origin');
  await assert.rejects(f.ask({ folder: f.folder }, { actor: PUBLIC_ACTOR }), /최근에 쓴 작업 폴더/, 'not even a known one: the public origin uses the opaque id');
  const [token] = f.engine.quickOptions(f.folder, { actor: PUBLIC_ACTOR }).folders;
  const forced = await f.ask({ folder: token }, { actor: PUBLIC_ACTOR });
  assert.equal(forced.run.cwd, f.folder, 'the opaque id selects the recent folder');
  const known = await f.ask({ folder: f.folder });
  assert.equal(known.run.cwd, f.folder);
});

test('a folder typed in locally is used after the server checks it, and then it is one of the recent folders', async t => {
  const f = await quick(t);
  const fresh = path.join(f.folder, 'fresh-project');
  await mkdir(fresh);
  assert.equal(f.engine.recentFolders(f.folder).includes(fresh), false);
  const made = await f.ask({ folder: fresh });
  assert.equal(made.run.cwd, fresh, 'the typed folder is where the goal runs');
  assert.equal(f.engine.recentFolders(f.folder)[0], fresh, 'it is the newest recent folder now');
  assert.deepEqual(f.engine.quickOptions(f.folder).folders.includes(fresh), true);
  const link = path.join(f.folder, 'a-link');
  await symlink(fresh, link);
  assert.equal((await f.ask({ folder: link })).run.cwd, fresh, 'a link resolves to its real folder');
  await assert.rejects(f.ask({ folder: fresh }, { actor: PUBLIC_ACTOR }), /최근에 쓴 작업 폴더/, 'the public origin still cannot type a path');
});

test('when this device has joined another one, or another device is the host, local mode is not switched on', async t => {
  const joined = await quick(t);
  const result = await joined.ask({}, { joined: true });
  assert.equal(result.started, false);
  assert.match(result.reason, /합류 중이라 주관 기기를 자동으로 바꾸지 않았습니다/);
  assert.equal(joined.resources.config().enabled, false, 'the configuration is untouched');
  assert.equal(joined.engine.run(result.run.id).status, 'paused', 'the goal is kept, registered and paused');
  const remote = await quick(t, { config: { enabled: true, hostNodeId: 'other-node' } });
  const second = await remote.ask();
  assert.equal(second.started, false);
  assert.match(second.reason, /다른 기기가 주관 기기로 지정돼 있어/);
  assert.deepEqual(remote.resources.config(), { id: 'task-resource-config', enabled: true, hostNodeId: 'other-node' });
});

test('providers: an unusable choice is refused with the list sentence, none usable is a 409, and the recent provider is the default', async t => {
  const none = await quick(t, { diagnose: async () => ({ checks: [{ id: 'installed', status: 'blocked' }, { id: 'cwd', status: 'ready' }] }) });
  await assert.rejects(none.ask(), error => error.status === 409 && /사용 가능한 에이전트가 없습니다/.test(error.message));
  await assert.rejects(none.ask({ provider: 'claude' }), error => error.status === 409 && /설치 안 됨/.test(error.message));
  assert.equal(none.store.all('runs').length, 0);
  const missing = { checks: [{ id: 'installed', status: 'blocked' }, { id: 'cwd', status: 'ready' }] };
  const picky = await quick(t, { diagnose: async ({ provider }) => (provider === 'claude' ? { checks: checks.ok } : missing) });
  const result = await picky.ask();
  assert.equal(picky.engine.session(result.run.sessionId).provider, 'claude', 'the only usable provider is chosen');
});

test('minutes and completion choices are validated and become the goal limits and criteria', async t => {
  const f = await quick(t);
  await assert.rejects(f.ask({ minutes: 45 }), /시간 상한/);
  await assert.rejects(f.ask({ completion: 'command' }), /한 줄/);
  await assert.rejects(f.ask({ completion: 'bogus' }), /완료 조건/);
  assert.equal(f.store.all('runs').length, 0, 'invalid input creates nothing');
  const both = await f.ask({ minutes: 180, completion: 'both', command: 'npm test' });
  assert.equal(both.run.limits.durationMs, 180 * 60000);
  assert.deepEqual(both.run.criteria.map(c => c.type), ['actor', 'command', 'manual']);
  assert.deepEqual([both.run.criteria[1].command, both.run.criteria[1].args], ['npm', ['test']]);
});

test('a general goal still refuses arbitrary criteria; only the three completion choices are allowed', async t => {
  const f = await quick(t);
  const agent = await f.engine.quickAgent({ provider: 'codex' }, f.folder);
  const base = { workMode: 'general', goal: 'g', description: 'd', sessionId: agent.id };
  await assert.rejects(f.engine.createRun({ ...base, criteria: [{ type: 'manual', label: 'x' }] }), /일반 작업의 완료 조건/);
  await assert.rejects(f.engine.createRun({ ...base, completion: 'free' }), /완료 조건은 사용자 확인/);
});

test('the inventory is awaited before local mode is switched on, and a slow inventory leaves the goal registered with a clear reason', async t => {
  const later = () => new Promise(resolve => setTimeout(() => resolve({ resources: [], observations: {} }), 120));
  const slow = await quick(t, { inventoryRead: later, initialize: false });
  slow.ready = slow.resources.initialize();
  const result = await slow.ask();
  assert.equal(result.started, true, 'it waited for the inventory instead of failing');
  assert.equal(slow.resources.status().phase, 'local-ready');
  const never = await quick(t, { inventoryRead: () => new Promise(() => {}), initialize: false });
  never.resources.initialize().catch(() => {});
  const stuck = await never.ask();
  assert.equal(stuck.started, false);
  assert.match(stuck.reason, /하드웨어 정보를 아직 읽는 중/);
  assert.equal(never.resources.config().enabled, false);
});

test('a goal started while this device host is still reading its hardware waits for it and then goes on', async t => {
  let release;
  const inventoryRead = () => new Promise(resolve => { release = () => resolve({ resources: [], observations: {} }); });
  const f = await quick(t, { config: { enabled: true, hostNodeId: 'this-node' }, initialize: false, inventoryRead });
  const pending = f.resources.initialize();
  assert.equal(f.resources.loading(), true);
  const result = await f.ask();
  assert.equal(result.started, true, 'starting is allowed while the inventory is loading');
  await f.engine.tick();
  const waiting = f.engine.run(result.run.id);
  assert.equal(waiting.status, 'ready', 'held, not blocked');
  assert.match(waiting.reason, /하드웨어 정보를 읽는 중/);
  assert.equal(f.store.all('deliveries').length, 0);
  release();
  await pending;
  await f.engine.tick();
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
  assert.equal(f.calls[0]?.delivery.kind, 'work', 'once the inventory is in, the first request goes out (no hardware plan without shared hardware)');
});

test('a not-yet-started goal is started again when the same request repeats after the cause is fixed', async t => {
  const f = await quick(t);
  const requestId = UUID();
  const first = await f.ask({ requestId }, { joined: true });
  assert.equal(first.started, false);
  f.resources.configure({ enabled: true, hostNodeId: 'this-node' });
  const again = await f.ask({ requestId });
  assert.equal(again.repeated, true);
  assert.equal(again.started, true, 'repeating the request retries the start of the same goal');
  assert.equal(f.store.all('runs').length, 1);
});

async function api(t, engine, store, folder, resourceHost = null, join = null) {
  const web = await startServer({ store, engine, port: 0, defaultCwd: folder, resourceHost, join, onDiagnostic: () => {} });
  t.after(() => web.close());
  const call = (endpoint, body) => fetch(`${web.origin}/api${endpoint}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${web.adminToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return call;
}

test('the API exposes the recent folders and sentences and rejects a request without a request id', async t => {
  const f = await quick(t), call = await api(t, f.engine, f.store, f.folder);
  const empty = await (await call('/goals/quick/options')).json();
  assert.deepEqual([empty.folders, empty.recentTexts, empty.minutes, empty.completions], [[f.folder], [], [30, 60, 180], ['confirm', 'command', 'both']]);
  const made = await call('/goals/quick', { requestId: UUID(), text: '첫 목표' });
  assert.equal(made.status, 201);
  const body = await made.json();
  assert.equal(body.started, true);
  const options = await (await call('/goals/quick/options')).json();
  assert.deepEqual(options.recentTexts, ['첫 목표']);
  assert.equal((await call('/goals/quick', { text: '요청 ID 없음' })).status, 400);
});

test('recent sentences are distinct, newest first and at most three', async t => {
  let time = 1e12;
  const f = await quick(t, { clock: () => (time += 1000) });
  for (const sentence of ['a', 'b', 'a', 'c', 'd']) {
    await f.ask({ text: sentence, requestId: UUID() });
    for (const run of f.store.all('runs')) if (run.status !== 'cancelled') f.engine.change(run.id, 'stop');
  }
  assert.deepEqual(f.engine.recentGoalTexts(3), ['d', 'c', 'a']);
});

test('switching local mode on from a quick start never goes through the network-opening host path', async t => {
  const f = await quick(t);
  let touched = 0;
  const resourceHost = { configureAuthority() { touched++; throw new Error('network must stay closed'); }, status: () => null };
  const call = await api(t, f.engine, f.store, f.folder, resourceHost);
  const made = await call('/goals/quick', { requestId: UUID(), text: '네트워크를 열지 않는 시작' });
  assert.equal(made.status, 201);
  assert.equal((await made.json()).notes.includes('이 기기를 주관 기기로 켰습니다(네트워크는 열지 않았습니다).'), true);
  assert.equal(touched, 0, 'no listener, reservation server or certificate was configured');
  assert.equal(f.resources.status().phase, 'local-ready');
});

test('this device being the host but not ready is told apart from another device being the host', async t => {
  const broken = await quick(t, { config: { enabled: true, hostNodeId: 'this-node' }, inventoryRead: async () => { throw new Error('read failed'); } });
  const result = await broken.ask();
  assert.equal(result.started, false);
  assert.match(result.reason, /^하드웨어 정보를 읽지 못했습니다\. 관측 연결을 확인하세요\. 참여 기기 화면에서 다시 읽기를 누르세요\./);
  assert.doesNotMatch(result.reason, /다른 기기가 주관/);
  assert.deepEqual(broken.resources.config(), { id: 'task-resource-config', enabled: true, hostNodeId: 'this-node' }, 'nothing was changed');
});

test('the project is the newest one that already used this folder, else the newest project', async t => {
  let time = 1e12;
  const f = await quick(t, { clock: () => (time += 1000) });
  const older = f.engine.createProject({ name: 'older' }), newer = f.engine.createProject({ name: 'newer' });
  f.store.put('runs', { id: UUID(), projectId: older.id, cwd: '/a', createdAt: time + 10 });
  f.store.put('runs', { id: UUID(), projectId: newer.id, cwd: '/b', createdAt: time + 99999 });
  assert.equal(f.engine.quickProject({}, '/a').id, older.id, 'the project that used this folder, although another is newer');
  assert.equal(f.engine.quickProject({}, '/b').id, newer.id);
  assert.equal(f.engine.quickProject({}, '/c').id, newer.id, 'no project used this folder: the newest one');
  assert.equal(f.engine.quickProject({ projectId: older.id }, '/b').id, older.id, 'an explicit project wins');
  assert.throws(() => f.engine.quickProject({ projectId: 'missing' }, '/a'), /프로젝트를 찾을 수 없습니다/);
});

test('a failed registration removes the agent and project this request just created, and invalid choices create nothing', async t => {
  const early = await quick(t);
  await assert.rejects(early.ask({ completion: 'command', command: `a${'\0'}b` }), /한 줄/);
  assert.deepEqual([early.store.all('sessions').length, early.store.all('projects').length], [0, 0], 'rejected before anything was created');
  assert.equal(early.store.events().some(e => ['session.created', 'session.removed'].includes(e.kind)), false, 'no agent was even created and undone');
  const f = await quick(t);
  f.engine.createRun = async () => { throw new Error('boom'); };
  await assert.rejects(f.ask(), /boom/);
  assert.deepEqual([f.store.all('sessions').length, f.store.all('projects').length, f.store.all('runs').length], [0, 0, 0]);
  assert.equal(f.store.events().some(e => e.kind === 'session.removed'), true, 'the removal is recorded');
  assert.equal(f.store.events().some(e => e.kind === 'project.removed'), true, 'removing the project this request created is recorded too');
  const kept = await quick(t);
  const agent = await kept.engine.quickAgent({ provider: 'codex' }, kept.folder);
  kept.engine.createRun = async () => { throw new Error('boom'); };
  await assert.rejects(kept.ask(), /boom/);
  assert.equal(kept.store.get('sessions', agent.id)?.id, agent.id, 'an agent that existed before is never removed');
  assert.throws(() => kept.store.remove('runs', 'x'), /지울 수 없습니다/, 'history tables cannot be deleted from');
  for (const table of ['meta', 'peers', 'invites', 'journal']) {
    assert.throws(() => kept.store.remove(table, 'x'), /지울 수 없습니다/, `${table} is not on the removal allow list`);
  }
});

test('WSL S-2: the same request ID with a different input is refused with 409, the same input still returns the same goal', async t => {
  const f = await quick(t), requestId = UUID();
  const first = await f.engine.quickGoal({ requestId, text: '목표 하나', minutes: 30 }, { defaultCwd: f.folder });
  const again = await f.engine.quickGoal({ requestId, text: '목표 하나', minutes: 30 }, { defaultCwd: f.folder });
  assert.equal(again.run.id, first.run.id);
  const changes = [{ text: '다른 목표' }, { minutes: 60 }, { completion: 'both', command: 'node -v' },
    { provider: 'codex' }, { folder: f.folder }, { projectId: first.project.id }];
  for (const change of changes) {
    await assert.rejects(f.engine.quickGoal({ requestId, text: '목표 하나', minutes: 30, ...change }, { defaultCwd: f.folder }),
      error => error.status === 409 && /같은 요청 ID에 다른 입력/.test(error.message), JSON.stringify(change));
  }
  assert.equal(f.store.all('runs').length, 1, 'no second goal');
  // 아직 진행 중인 같은 ID의 다른 입력도 같다.
  const pending = UUID(), job = f.engine.quickGoal({ requestId: pending, text: '진행 중' }, { defaultCwd: f.folder });
  await assert.rejects(f.engine.quickGoal({ requestId: pending, text: '진행 중이 아닌 다른 문장' }, { defaultCwd: f.folder }), error => error.status === 409);
  await job;
  // 해시가 없는 옛 기록은 같은 요청으로 본다.
  const old = UUID();
  f.store.put('meta', { id: `quick-goal:${old}`, runId: first.run.id, createdAt: Date.now() });
  assert.equal((await f.engine.quickGoal({ requestId: old, text: '아무 문장' }, { defaultCwd: f.folder })).run.id, first.run.id);
});

test('WSL S-2: request ID records older than seven days are removed when the program starts, newer ones stay', async t => {
  const f = await quick(t), now = Date.now(), day = 86400000;
  f.store.put('meta', { id: 'quick-goal:old', runId: 'x', createdAt: now - 8 * day });
  f.store.put('meta', { id: 'quick-goal:new', runId: 'x', createdAt: now - 6 * day });
  f.store.put('meta', { id: 'other-setting', value: 1, createdAt: now - 30 * day });
  f.store.recover(now);
  assert.equal(f.store.get('meta', 'quick-goal:old'), null);
  assert.ok(f.store.get('meta', 'quick-goal:new'));
  assert.ok(f.store.get('meta', 'other-setting'), 'other meta rows are never pruned');
});

test('WSL S-3: an unknown project is refused before any agent is created, and a failure at the host step undoes the agent and project too', async t => {
  const f = await quick(t);
  await assert.rejects(f.ask({ projectId: 'nope' }), error => error.status === 404);
  assert.equal(f.store.all('sessions').length, 0);
  assert.equal(f.store.events().some(e => e.kind === 'session.created'), false, 'no agent was created for the bad project');
  const g = await quick(t);
  g.engine.quickLocalHost = async () => { throw Object.assign(new Error('주관 기기를 확인하세요'), { status: 409 }); };
  await assert.rejects(g.ask(), /주관 기기를 확인하세요/);
  assert.deepEqual([g.store.all('sessions').length, g.store.all('projects').length, g.store.all('runs').length], [0, 0, 0]);
  assert.equal(g.store.events().some(e => e.kind === 'project.removed'), true);
});

test('WSL S-3: when resource configuration fails inside the local-mode step, the new agent and project are undone as well', async t => {
  const f = await quick(t, { config: { enabled: false } });
  f.resources.configure = () => { throw Object.assign(new Error('설정을 바꿀 수 없습니다'), { status: 409 }); };
  await assert.rejects(f.ask(), /설정을 바꿀 수 없습니다/);
  assert.deepEqual([f.store.all('sessions').length, f.store.all('projects').length, f.store.all('runs').length], [0, 0, 0]);
});

test('the public options list never carries a full folder path, only names and opaque ids; local options keep paths', async t => {
  const f = await quick(t);
  const publicOptions = f.engine.quickOptions(f.folder, { actor: PUBLIC_ACTOR });
  assert.equal(JSON.stringify(publicOptions).includes(f.folder), false, 'no path anywhere in the public options');
  const [token] = publicOptions.folders;
  assert.match(token, /^f-[0-9a-f]{16}$/);
  assert.equal(publicOptions.folderNames[token], path.basename(f.folder));
  assert.equal(f.engine.quickOptions(f.folder).folders[0], f.folder);
  assert.equal(f.engine.folderToken(f.folder), token, 'the id is stable while the program runs');
});

test('a reused agent counts as verified only when it needs no more connection test', async t => {
  const f = await quick(t);
  const tested = await f.engine.quickAgent({ provider: 'codex' }, f.folder);
  const bare = await f.engine.quickAgent({ provider: 'codex' }, f.folder);
  const mark = (session, patch) => f.store.put('sessions', { ...f.engine.session(session.id), ...patch });
  mark(tested, { nativeId: id(), connectionTest: { id: 'x', status: 'blocked' } });      // UUID가 있어도 실패한 테스트가 남아 있으면 검증된 것이 아니다
  mark(bare, { connectionTest: { id: 'y', status: 'succeeded' } });
  assert.equal((await f.engine.quickAgentFor('codex', f.folder, f.folder)).session.id, bare.id);
});

test('WSL minor: a device that waits for its join code to be approved is treated as joined, so local mode is not switched on', async t => {
  const f = await quick(t);
  const join = { client: { status: async () => ({ phase: 'waiting' }) }, host: { status: () => ({ devices: [], requests: [] }) } };
  const call = await api(t, f.engine, f.store, f.folder, null, join);
  const body = await (await call('/goals/quick', { requestId: UUID(), text: '합류 대기 중 목표' })).json();
  assert.equal(body.started, false);
  assert.match(body.reason, /합류 중이라/);
  assert.equal(f.resources.config().enabled === true, false, 'local mode stayed off');
});

test('the quick-start folder buttons show names for the public options and never print the opaque id as text or a path', async () => {
  const { renderQuickOptions } = await import('../public/views/render-quick.js');
  const token = 'f-0123456789abcdef', options = { folders: [token], folderNames: { [token]: 'project-x' }, minutes: [60], completions: ['confirm'] };
  const html = renderQuickOptions(options, [], { folder: token, completion: 'confirm', minutes: 60 });
  assert.match(html, />project-x</);
  assert.match(html, /data-qs-folder="f-0123456789abcdef"/);
  assert.doesNotMatch(html, />f-0123/);
});

test('WSL minor: two requests with the same ID that differ only in the test command are refused', async t => {
  const f = await quick(t), requestId = UUID(), input = { requestId, text: '명령만 다른 목표', completion: 'command', command: 'node -v' };
  await f.engine.quickGoal(input, { defaultCwd: f.folder });
  await assert.rejects(f.engine.quickGoal({ ...input, command: 'node -p 1' }, { defaultCwd: f.folder }), error => error.status === 409
    && /같은 요청 ID에 다른 입력/.test(error.message));
  assert.equal((await f.engine.quickGoal(input, { defaultCwd: f.folder })).repeated, true, 'the same command still repeats');
  assert.equal(f.store.all('runs').length, 1);
});

test('screen choices reach the server preview and goal creation for solo and reviewed work', async t => {
  for (const preset of ['solo','review']) {
    const f=await quick(t), providers=[{provider:'claude',usable:true},{provider:'codex',usable:true}];
    const options=f.engine.quickOptions(f.folder),selection={folder:f.folder,provider:'claude',preset,reviewer:'codex',completion:'confirm',minutes:60};
    const roles=quickRoles(options,providers,selection);
    const planRequest=quickPlanRequest({selection,roles});
    const startRequest=quickStartRequest({requestId:UUID(),text:'검증 목표',selection,roles});
    const plan=await f.engine.quickPlan(planRequest,{defaultCwd:f.folder});
    assert.ok(!plan.error,plan.error);assert.equal(f.store.all('runs').length,0);
    const result=await f.engine.quickGoal(startRequest,{defaultCwd:f.folder}),run=f.engine.run(result.run.id);
    assert.equal(run.workMode,preset==='solo'?'general':'collaboration');
    assert.equal(Boolean(run.reviewerId),preset==='review');
    if(preset==='review')assert.equal(f.engine.session(run.reviewerId).provider,'codex');
  }
});

// ---- WO-7b: 협업 역할 프리셋 -------------------------------------------------------------------------------------------------
test('preset review: one request creates the working agent, a read-only reviewer of another provider and a collaboration goal', async t => {
  const f = await quick(t);
  const result = await f.ask({ provider: 'claude', preset: 'review', completion: 'confirm' });
  assert.equal(result.started, true);
  const run = f.engine.run(result.run.id), sessions = f.store.all('sessions');
  assert.equal(run.workMode, 'collaboration');
  const reviewer = f.engine.session(run.reviewerId), worker = f.engine.session(run.sessionId);
  assert.deepEqual([worker.provider, reviewer.provider, reviewer.role], ['claude', 'claude', 'reviewer'], 'the same provider by default (2026-11-21 user decision)');
  assert.equal(reviewer.mode, 'read-only');
  assert.notEqual(reviewer.id, worker.id);
  assert.equal(run.workerId, null);
  assert.equal(sessions.length, 2);
  assert.deepEqual(run.criteria.filter(c => c.type !== 'reviewer').map(c => c.type).sort(), ['actor', 'manual']);
  assert.ok(result.notes.some(n => /리뷰를 만들었습니다/.test(n)));
  const chosen = await f.ask({ provider: 'claude', preset: 'review', reviewerProvider: 'claude' });
  assert.equal(f.engine.session(f.engine.run(chosen.run.id).reviewerId).provider, 'claude', 'a chosen reviewer provider is used (a separate session)');
});

test('preset review: a failure after the agents were created removes only what this request created', async t => {
  const f = await quick(t);
  const before = f.store.all('sessions').length;
  await assert.rejects(f.ask({ provider: 'claude', preset: 'review', completion: 'command' }), /한 줄/, 'a test command is required when it is chosen');
  assert.equal(f.store.all('sessions').length, before, 'nothing was left behind');
  await assert.rejects(f.ask({ provider: 'claude', preset: 'review', reviewerProvider: 'not-a-provider' }), /리뷰로 쓸 수 있는 에이전트가 없습니다/);
  assert.equal(f.store.all('sessions').length, before);
  assert.equal(f.store.all('runs').length, 0);
});

test('preset lead: without an executor candidate the start makes a writable Claude CLI executor in the folder (marked as made for the project) and the ' +
  'preview says so', async t => {
  const f = await quick(t);
  const plan = await f.engine.quickPlan({ folder: f.folder, provider: 'claude', preset: 'lead', picked: {} }, { defaultCwd: f.folder });
  const worker = plan.lines.find(l => l.key === 'worker');
  assert.deepEqual([worker.provider, worker.isNew, worker.readOnly, worker.auto.who], ['claude', true, false, true],
    'the preview names the executor it will make');
  assert.equal(f.store.all('sessions').length, 0, 'a preview makes nothing');
  const result = await f.ask({ provider: 'claude', preset: 'lead' });
  const run = f.engine.run(result.run.id), sessions = f.store.all('sessions');
  const made = sessions.find(s => s.id === run.workerId);
  assert.ok(made && made.provider === 'claude' && made.mode === 'workspace-write' && made.interface !== 'app', 'a writable CLI session');
  assert.notEqual(run.workerId, run.sessionId, 'the executor is never the lead');
  assert.equal(made.createdFor, run.projectId, 'marked as made for this project');
  assert.ok(result.notes.some(n => /실행을 만들었습니다/.test(n)));
  assert.equal(run.rolesAuto.worker, true);
});

test('preset lead: an existing writable CLI session of the folder is the executor, a Codex app session comes first, and the lead is another session',
  async t => {
  const f = await quick(t);
  const cliWorker = await f.engine.createSession({ provider: 'claude', cwd: f.folder, mode: 'workspace-write', name: 'cli-worker' });
  assert.deepEqual(f.engine.quickOptions(f.folder).workers[f.folder].map(w => w.id), [cliWorker.id], 'candidates in the quick options');
  const first = await f.ask({ provider: 'claude', preset: 'lead' });
  const run = f.engine.run(first.run.id);
  assert.equal(run.workerId, cliWorker.id, 'reused instead of creating another');
  assert.notEqual(run.sessionId, cliWorker.id, 'the lead is not the executor');
  assert.equal(f.store.all('sessions').filter(s => s.role === 'actor' && s.id !== run.reviewerId).length, 2, 'one executor, one lead');
  const g = await quick(t);
  g.adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  const app = await g.engine.createSession({ provider: 'codex', interface: 'app', cwd: g.folder, mode: 'workspace-write', name: 'app-worker' });
  await g.engine.createSession({ provider: 'claude', cwd: g.folder, mode: 'workspace-write', name: 'cli-worker' });
  assert.equal(g.engine.quickOptions(g.folder).workers[g.folder][0].id, app.id, 'the Codex app session is listed first');
});

test('preset lead: with an executor the goal is registered with workerId, and workerIds is limited to one', async t => {
  const f = await quick(t);
  f.adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  const worker = await f.engine.createSession({ provider: 'codex', interface: 'app', cwd: f.folder, mode: 'workspace-write', name: 'app-worker' });
  const options = f.engine.quickOptions(f.folder);
  assert.deepEqual(options.workers[f.folder].map(w => w.id), [worker.id], 'the candidate list is part of the quick options');
  assert.deepEqual(options.presets, ['solo', 'pair', 'review', 'lead']);
  await assert.rejects(f.ask({ provider: 'claude', preset: 'lead', workerIds: [worker.id, id()] }), error => error.status === 400);
  const result = await f.ask({ provider: 'claude', preset: 'lead' });
  const run = f.engine.run(result.run.id);
  assert.equal(run.workerId, worker.id);
  assert.equal(run.workMode, 'collaboration');
  assert.equal(f.engine.session(run.reviewerId).role, 'reviewer');
});

test('the same request id with a different preset is a different request', async t => {
  const f = await quick(t), requestId = UUID();
  await f.ask({ requestId, provider: 'claude' });
  await assert.rejects(f.ask({ requestId, provider: 'claude', preset: 'review' }), /같은 요청 ID에 다른 입력/);
  const again = await f.ask({ requestId, provider: 'claude' });
  assert.equal(again.repeated, true);
});

test('quick options never name a folder path to the public origin but still list the executor candidates under the opaque ids', async t => {
  const f = await quick(t);
  f.adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  await f.engine.createSession({ provider: 'codex', interface: 'app', cwd: f.folder, mode: 'workspace-write', name: 'app-worker' });
  const options = f.engine.quickOptions(f.folder, { actor: PUBLIC_ACTOR });
  assert.equal(JSON.stringify(options).includes(f.folder), false);
  assert.deepEqual(Object.keys(options.workers), options.folders);
  assert.equal(options.workers[options.folders[0]].length, 1);
});

test('preset lead: a goal that cannot be registered removes the agents this request created, the reviewer included', async t => {
  const f = await quick(t);
  f.adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  const worker = await f.engine.createSession({ provider: 'codex', interface: 'app', cwd: f.folder, mode: 'workspace-write', name: 'app-worker' });
  const before = f.store.all('sessions').map(s => s.id).sort();
  const real = f.engine.createRun.bind(f.engine);
  f.engine.createRun = async () => { throw new Error('registration failed'); };
  await assert.rejects(f.ask({ provider: 'claude', preset: 'lead', workerIds: [worker.id] }), /registration failed/);
  f.engine.createRun = real;
  assert.deepEqual(f.store.all('sessions').map(s => s.id).sort(), before,
    'the coordinator and the reviewer that were just made are gone; the existing executor stays');
  assert.equal(f.store.all('runs').length, 0);
});

test('preset lead: the chosen executor is never reused as the lead, even when it is the only idle agent of the chosen provider (R5)', async t => {
  const f = await quick(t);
  f.adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  const worker = await f.engine.createSession({ provider: 'codex', interface: 'app', cwd: f.folder, mode: 'workspace-write', name: 'app-worker' });
  const before = f.store.all('sessions').length;
  for (const input of [{ workerIds: [worker.id] }, {}]) {      // chosen explicitly, and picked as the first candidate
    const result = await f.ask({ provider: 'codex', preset: 'lead', ...input });
    const run = f.engine.run(result.run.id);
    assert.equal(run.workerId, worker.id);
    assert.notEqual(run.sessionId, worker.id, 'the lead is a different session');
    assert.notEqual(run.reviewerId, worker.id);
    assert.notEqual(run.sessionId, run.reviewerId);
    f.engine.change(run.id, 'stop');      // free the agents for the next round
  }
  assert.ok(f.store.all('sessions').length > before, 'a new lead was made because the only candidate is the executor');
});

test('preset review: a writing reviewer from old data is not reused; a new read-only reviewer is made and the old one stays as it was', async t => {
  const f = await quick(t);
  const old = await f.engine.createSession({ provider: 'codex', cwd: f.folder, mode: 'read-only', name: 'old-reviewer', role: 'reviewer' });
  f.store.put('sessions', { ...f.engine.session(old.id), mode: 'workspace-write', state: 'idle' });      // written before reviewers had to be read-only
  const result = await f.ask({ provider: 'claude', preset: 'review' });
  const run = f.engine.run(result.run.id), reviewer = f.engine.session(run.reviewerId);
  assert.notEqual(reviewer.id, old.id, 'the writing reviewer was not reused');
  assert.deepEqual([reviewer.role, reviewer.mode], ['reviewer', 'read-only']);
  assert.equal(f.engine.session(old.id).mode, 'workspace-write', 'and it was not changed');
  assert.match(f.engine.prompt(run, 'review'), /파일을 수정하지 마세요/);
  const prompt = f.engine.prompt({ ...run, reviewerId: old.id }, 'review');
  assert.match(prompt, /파일을 수정하지 마세요/, 'even for the old writing reviewer the review step says read-only');
  assert.doesNotMatch(prompt, /필요한 파일 수정도 수행/);
});

test('preset lead: an app-server Codex session is skipped as the lead, not chosen: a leadable session is reused, else a new CLI one is made (7c-S1)',
  async t => {
  const f = await quick(t);
  f.adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  // an idle managed Codex session connected through the app server comes FIRST among the candidates
  const led = await f.engine.createSession({ provider: 'codex', cwd: f.folder, mode: defaultMode(f), name: 'app-server-codex', role: 'actor' });
  f.store.put('sessions', { ...f.engine.session(led.id), connection: 'app-server', state: 'idle' });
  const worker = await f.engine.createSession({ provider: 'codex', interface: 'app', cwd: f.folder, mode: 'workspace-write', name: 'app-worker' });
  let options = f.engine.quickOptions(f.folder);
  assert.deepEqual(options.canLead[f.folder], { codex: true, claude: true, antigravity: false }, 'a lead can always be found or made, so nothing is blocked');
  assert.equal(leadBlocked(options, { folder: f.folder, provider: 'codex' }), false);
  // path 1: nothing leadable exists for Codex → a new CLI session is made (not the app-server one, not the executor)
  const before = f.store.all('sessions').length;
  const first = await f.ask({ provider: 'codex', preset: 'lead', workerIds: [worker.id] });
  const run = f.engine.run(first.run.id), lead = f.engine.session(run.sessionId);
  assert.notEqual(lead.id, led.id, 'the app-server session was skipped');
  assert.notEqual(lead.id, worker.id);
  assert.notEqual(lead.connection, 'app-server');
  assert.ok(f.store.all('sessions').length > before, 'a new lead was made');
  assert.equal(run.workerId, worker.id);
  f.engine.change(run.id, 'stop');
  // path 2: a leadable CLI Codex session exists after the app-server one → it is reused (WSL reproduction: used to end in 409)
  const cli = lead;
  const sessionsBefore = f.store.all('sessions').length;
  options = f.engine.quickOptions(f.folder);
  assert.equal(options.canLead[f.folder].codex, true);
  const second = await f.ask({ provider: 'codex', preset: 'lead', workerIds: [worker.id] });
  const run2 = f.engine.run(second.run.id);
  assert.equal(run2.sessionId, cli.id, 'the leadable CLI session was reused');
  assert.equal(f.store.all('sessions').filter(x => x.role !== 'reviewer').length,
    sessionsBefore - f.store.all('sessions').filter(x => x.role === 'reviewer').length,
    'no extra working session was made');
  assert.equal(run2.workerId, worker.id);
  f.engine.change(run2.id, 'stop');
  assert.equal(JSON.stringify(f.engine.quickOptions(f.folder, { actor: PUBLIC_ACTOR })).includes(f.folder), false);
  assert.deepEqual(Object.keys(f.engine.quickOptions(f.folder, { actor: PUBLIC_ACTOR }).canLead), f.engine.quickOptions(f.folder, { actor: PUBLIC_ACTOR }).folders);
});

test('preset lead: canLead follows the rule that executor candidates are not leads, so options and start agree', async t => {
  const f = await quick(t);
  f.adapters.createApp = async s => Object.assign(s, { nativeId: id(), state: 'idle', appHostId: 'local' });
  const worker = await f.engine.createSession({ provider: 'codex', interface: 'app', cwd: f.folder, mode: 'workspace-write', name: 'app-worker' });
  const options = f.engine.quickOptions(f.folder);
  assert.equal(options.canLead[f.folder].codex, true, 'the only idle Codex session is an executor candidate, so a new lead would be made');
  for (const provider of ['codex', 'claude']) {
    const allowed = leadBlocked(options, { folder: f.folder, provider }) === false;
    const attempt = f.ask({ provider, preset: 'lead', workerIds: [worker.id] });
    if (allowed) {
      const result = await attempt;
      const run = f.engine.run(result.run.id);
      assert.notEqual(run.sessionId, run.workerId, provider);
      f.engine.change(run.id, 'stop');
    } else await assert.rejects(attempt, /총괄을 맡을 수 없습니다/);
  }
});

// ---- WO-10 10a: 빠른 시작의 모델·추론 강도 -------------------------------------------------------------------------------------------
test('quick start: new agents get the role default model, a chosen model is used only for agents this request creates, bad choices are refused first',
  async t => {
    const f = await quick(t);
    const first = await f.ask({ provider: 'claude', preset: 'review', reviewerProvider: 'claude' });
    const run = f.engine.run(first.run.id), worker = f.engine.session(run.sessionId), reviewer = f.engine.session(run.reviewerId);
    assert.deepEqual([worker.model, worker.effort], ['claude-sonnet-5-5', 'medium'], 'the executing agent gets the executor default');
    assert.deepEqual([reviewer.model, reviewer.effort], ['claude-fable-5-2', 'medium'], 'the reviewer gets the reviewer default');
    assert.ok(first.notes.some(n => /모델 Sonnet 5\.5 · 추론 강도 medium/.test(n)), first.notes.join(' | '));
    await f.engine.stop?.(run.id);
    const before = f.store.all('sessions').length;
    await assert.rejects(f.ask({ provider: 'claude', preset: 'review', reviewerProvider: 'claude', models: { main: { effort: 'huge' } } }), /추론 강도는/);
    await assert.rejects(f.ask({ provider: 'claude', models: { worker: { model: 'opus' } } }), /주 에이전트와 리뷰만/);
    assert.equal(f.store.all('sessions').length, before, 'nothing was created for a refused choice');
    const picked = await f.ask({ provider: 'claude', preset: 'review', reviewerProvider: 'claude', models: { reviewer: { model: 'opus', effort: 'low' } } });
    const pickedReviewer = f.engine.session(f.engine.run(picked.run.id).reviewerId);
    assert.deepEqual([pickedReviewer.model, pickedReviewer.effort], ['opus', 'low'], 'a chosen reviewer model is used for the new reviewer');
    const effortOnly = await f.ask({ provider: 'claude', preset: 'review', reviewerProvider: 'claude', models: { reviewer: { effort: 'high' } } });
    const effortReviewer = f.engine.session(f.engine.run(effortOnly.run.id).reviewerId);
    assert.deepEqual([effortReviewer.model, effortReviewer.effort], ['claude-fable-5-2', 'high'], 'a partial choice keeps the default model (a new reviewer)');
    for (const r of f.store.all('runs')) if (!['completed', 'cancelled'].includes(r.status)) await f.engine.change(r.id, 'stop');
    const reused = f.store.all('sessions').find(s => s.provider === 'claude' && s.role === 'actor');
    const again = await f.ask({ provider: 'claude', models: { main: { model: 'opus', effort: 'max' } } });
    const reusedNow = f.engine.session(f.engine.run(again.run.id).sessionId);
    assert.equal(reusedNow.id, reused.id, 'the idle agent is reused');
    assert.deepEqual([reusedNow.model, reusedNow.effort], ['claude-sonnet-5-5', 'medium'], 'a reused agent keeps its own model');
    assert.ok(again.notes.some(n => /고른 모델은 적용하지 않았습니다/.test(n)), again.notes.join(' | '));
    await f.engine.change(again.run.id, 'stop');
    const chosen = await f.ask({ provider: 'codex', models: { main: { model: 'cx-test', effort: 'high' } } });
    const codex = f.engine.session(f.engine.run(chosen.run.id).sessionId);
    assert.deepEqual([codex.provider, codex.model, codex.effort], ['codex', 'cx-test', 'high'], 'a typed Codex model is stored as chosen');
    const plain = await f.ask({ provider: 'gemini' }).catch(() => null);
    if (plain) assert.equal(f.engine.session(f.engine.run(plain.run.id).sessionId).model, null, 'no catalog default: the provider default');
  });

// ---- 시작 구성 미리보기와 역할 구성 기록(자동 결정 보이기) ------------------------------------------------------------------------------------
test('the plan preview names the roles the start will use, marks what was decided automatically, and creates nothing', async t => {
  const w = await quick(t);
  const before = [w.store.all('sessions').length, w.store.all('runs').length, w.store.all('projects').length];
  const solo = await w.engine.quickPlan({ folder: w.folder }, { defaultCwd: w.folder });
  assert.equal(solo.preset, 'solo');
  assert.deepEqual(solo.lines.map(l => [l.key, l.isNew, l.readOnly, l.auto.provider, l.auto.model]), [['actor', true, false, true, true]]);
  assert.ok(solo.lines[0].provider);
  const review = await w.engine.quickPlan({ folder: w.folder, provider: 'claude', preset: 'review' }, { defaultCwd: w.folder });
  assert.deepEqual(review.lines.map(l => [l.key, l.label, l.readOnly, l.isNew]), [['actor', '실행', false, true], ['reviewer', '리뷰', true, true]]);
  assert.equal(review.lines[0].auto.provider, false, 'the provider was chosen');
  assert.equal(review.lines[1].provider, 'claude', 'the reviewer defaults to the same provider');
  assert.equal(review.lines[1].auto.provider, true);
  const ownReviewer = { folder: w.folder, provider: 'claude', preset: 'review', reviewerProvider: 'claude', models: { reviewer: { model: 'haiku' } } };
  const picked = await w.engine.quickPlan(ownReviewer, { defaultCwd: w.folder });
  assert.deepEqual([picked.lines[1].provider, picked.lines[1].auto.provider, picked.lines[1].auto.model], ['claude', false, false]);
  const bad = await w.engine.quickPlan({ folder: w.folder, preset: 'nope' }, { defaultCwd: w.folder });
  assert.match(bad.error, /프리셋/);
  assert.deepEqual([w.store.all('sessions').length, w.store.all('runs').length, w.store.all('projects').length], before, 'a preview creates nothing');
  assert.equal(w.calls.length, 0, 'no model call');
});

test('a started goal records which roles were decided automatically, and a bad record is refused', async t => {
  const w = await quick(t);
  const auto = await w.ask({ preset: 'review' });
  assert.deepEqual(w.engine.run(auto.run.id).rolesAuto, { provider: true, model: true, reviewerProvider: true, reviewerModel: true, worker: true });
  const w2 = await quick(t);
  const own = await w2.ask({ preset: 'review', provider: 'claude', reviewerProvider: 'codex', models: { main: { model: 'sonnet' } } });
  assert.deepEqual(w2.engine.run(own.run.id).rolesAuto, { provider: false, model: false, reviewerProvider: false, reviewerModel: true, worker: true });
  const session = await w2.engine.createSession({ provider: 'codex', cwd: w2.folder, mode: 'workspace-write' });
  const base = { sessionId: session.id, goal: 'g', criteria: [{ label: 'x', type: 'manual' }] };
  for (const bad of [[], { zzz: true }, { provider: 'yes' }, 'auto']) await assert.rejects(w2.engine.createRun({ ...base, rolesAuto: bad }), /자동 선택 정보/);
});

test('what the screen says the user picked decides auto or chosen (filled-in defaults are not choices); a bad record is refused first', async t => {
  const w = await quick(t);
  const sent = { preset: 'review', provider: 'claude', reviewerProvider: 'codex' };      // the screen sends its defaults
  const auto = await w.engine.quickPlan({ folder: w.folder, ...sent, picked: {} }, { defaultCwd: w.folder });
  assert.deepEqual(auto.lines.map(l => l.auto.provider), [true, true], 'nothing was clicked: both are automatic');
  const clicked = await w.engine.quickPlan({ folder: w.folder, ...sent, picked: { reviewer: true } }, { defaultCwd: w.folder });
  assert.deepEqual(clicked.lines.map(l => l.auto.provider), [true, false]);
  const started = await w.ask({ ...sent, picked: { provider: true } });
  assert.deepEqual([w.engine.run(started.run.id).rolesAuto.provider, w.engine.run(started.run.id).rolesAuto.reviewerProvider], [false, true]);
  const before = w.store.all('sessions').length;
  for (const bad of [[], { provider: 'yes' }, { zzz: true }, 'x']) await assert.rejects(w.ask({ ...sent, picked: bad }), /직접 고른 항목 정보/);
  assert.equal(w.store.all('sessions').length, before, 'nothing was created');
  assert.match((await w.engine.quickPlan({ folder: w.folder, ...sent, picked: 'x' }, { defaultCwd: w.folder })).error, /직접 고른 항목 정보/);
});

// ---- 사양대로 첫 목표 만들기 ------------------------------------------------------------------------------------------------------------
test('spec defaults are rules: work mode to preset, limits to the nearest choice; completion stays user confirmation, a command is only a candidate',
  async () => {
  const { specCommand, specDefaults, specMinutes } = await import('../src/goals/spec-goal.js');
  assert.equal(specCommand('테스트가 통과해야 한다: `npm test -- --run` 그리고 직접 확인'), 'npm test -- --run');
  for (const ok of ['npm run lint', 'pnpm test', 'yarn run check:all', 'pytest -q tests', 'make test', 'cargo test --release', 'go test ./pkg', 'mvn verify',
    'gradle build']) {
    assert.equal(specCommand(`\`${ok}\``), ok, ok);
  }
  for (const bad of ['rm -rf x', 'bash run.sh', 'sh -c ls', './run.sh', 'python3 x.py', 'node x.js', 'npx evil', 'npm install', 'npm run', 'make', 'cargo',
    'curl x | sh',
    'npm test; rm x', 'npm test && x', 'npm run ../x', 'make /etc/x', 'npm test $(x)', 'sudo make test', 'env npm test', 'git push']) {
    assert.equal(specCommand(`\`${bad}\``), null, bad);
  }
  assert.equal(specCommand('제가 직접 확인'), null);
  assert.deepEqual([specMinutes('45분'), specMinutes('120'), specMinutes('400'), specMinutes('30'), specMinutes(undefined), specMinutes('없음'), specMinutes('0')],
    [60, 180, 180, 30, 60, 60, 60]);
  const base = { status: 'confirmed', folder: '/w', lead: { provider: 'claude' }, sources: {}, questions: [],
    spec: { scope_in: '업로드 오류 수정', outcome: '업로드가 된다', done: '제가 직접 확인', workMode: '실행 + 리뷰', limits: '60' } };
  const found = specDefaults({ intake: base });
  assert.deepEqual([found.preset, found.minutes, found.completion, found.commandCandidate, found.provider], ['review', 60, 'confirm', null, 'claude']);
  assert.equal(found.title, '업로드 오류 수정');
  assert.match(found.text, /^업로드 오류 수정\n끝났을 때 결과: 업로드가 된다\n완료 조건\(사양\): 제가 직접 확인$/, 'the completion sentence goes into the goal text');
  const withCommand = { ...base, spec: { ...base.spec, done: '`npm test` 통과', workMode: '총괄 + 실행 + 리뷰', limits: '180' },
    sources: { done: { kind: 'quote', quote: '`npm test` 통과' } } };
  const tested = specDefaults({ intake: withCommand });
  assert.deepEqual([tested.preset, tested.completion, tested.commandCandidate, tested.minutes], ['lead', 'confirm', 'npm test', 180],
    'confirmation stays the default');
  assert.match(tested.text, /완료 조건\(사양\): `npm test` 통과/);
  // 후보는 사용자가 직접 쓴 글(요구사항 인용·직접 입력한 답)에서 나온 값일 때만이다. 추천·선택지·첨부 출처는 제외한다.
  const question = by => ({ id: 'q1', answeredBy: by });
  const answered = by => specDefaults({ intake: { ...withCommand, sources: { done: { kind: 'answer', questionId: 'q1' } },
    questions: [question(by)] } }).commandCandidate;
  assert.equal(answered('typed'), 'npm test', 'a typed answer is the user\'s own text');
  assert.equal(answered('recommended'), null, 'the lead\'s recommendation is not');
  assert.equal(answered('option'), null, 'a chosen option is not');
  assert.equal(specDefaults({ intake: { ...withCommand, sources: { done: { kind: 'quote', quote: 'q', attachment: 1 } } } }).commandCandidate, null,
    'an attachment is not');
  assert.equal(specDefaults({ intake: { ...withCommand, sources: {} } }).commandCandidate, null, 'an unknown source is not');
  assert.equal(specDefaults({ intake: { ...withCommand, sources: { done: { kind: 'quote', quote: 'q', lost: true } } } }).commandCandidate, null);
  assert.equal(specDefaults({ intake: { ...base, spec: { ...base.spec, workMode: undefined } } }).preset, 'solo');
  const lostScope = { scope_in: { kind: 'quote', quote: 'x', lost: true } };
  assert.equal(specDefaults({ intake: { ...base, sources: lostScope } }).title, '업로드가 된다', 'a lost value is not used');
  assert.equal(specDefaults({ intake: { ...base, spec: { done: 'x' } } }), null, 'nothing to build a goal from');
  for (const status of ['setup', 'waiting', 'review']) assert.equal(specDefaults({ intake: { ...base, status } }), null, status);
  assert.equal(specDefaults(null), null);
});

test('the button makes the goal from the spec without a model: confirmation by default, the test command only when the user ticked it, once per request id',
  async t => {
  const w = await quick(t);
  const project = w.engine.createProject({ name: 'Album' });
  const made = w.store.get('projects', project.id);
  made.intake = { status: 'confirmed', folder: w.folder, lead: { provider: 'claude' }, requirement: 'r', questions: [], firstGoals: [], goalChoices: [],
    sources: { done: { kind: 'quote', quote: '`npm test` 통과' } },
    spec: { scope_in: '업로드 오류 수정', done: '`npm test` 통과', workMode: '실행 + 리뷰', limits: '30' } };
  w.store.put('projects', made);
  const defaults = w.engine.specDefaultsFor(project.id);
  assert.deepEqual([defaults.completion, defaults.commandCandidate], ['confirm', 'npm test']);
  assert.equal('folder' in defaults, false, 'no folder path is handed to the screen');
  const requestId = UUID();
  const first = await w.engine.goalFromSpec(project.id, { requestId });
  const run = w.engine.run(first.run.id);
  assert.deepEqual([run.projectId, run.workMode, run.goal, run.limits.durationMs, run.cwd], [project.id, 'collaboration', '업로드 오류 수정', 30 * 60000, w.folder]);
  assert.equal(run.criteria.some(c => c.type === 'command'), false, 'no ticked box, no command the server would run');
  assert.ok(run.criteria.some(c => c.type === 'manual'), 'user confirmation');
  assert.match(run.description, /완료 조건\(사양\): `npm test` 통과/);
  assert.ok(run.reviewerId, 'review preset: a reviewer');
  const allAuto = { provider: true, model: true, reviewerProvider: true, reviewerModel: true, worker: true };
  assert.deepEqual(run.rolesAuto, allAuto, 'nothing was clicked: all automatic');
  const again = await w.engine.goalFromSpec(project.id, { requestId });
  assert.equal(again.run.id, first.run.id, 'the same request is the same goal');
  assert.equal(w.store.all('runs').length, 1);
  await assert.rejects(w.engine.goalFromSpec(project.id, { requestId: 'nope' }), /요청 ID/);
  await assert.rejects(w.engine.goalFromSpec(project.id, { requestId: UUID(), useCommand: 'yes' }), /테스트 명령 사용 여부/);
  await assert.rejects(w.engine.goalFromSpec('missing', { requestId: UUID() }), error => error.status === 404);
  const plain = w.engine.createProject({ name: 'Plain' });
  await assert.rejects(w.engine.goalFromSpec(plain.id, { requestId: UUID() }), error => error.status === 409 && /확정된 사양/.test(error.message));
});

test('a ticked command box makes the candidate the test command (the server recomputes it); without a candidate the tick is refused', async t => {
  const w = await quick(t);
  const make = async (done, sources) => {
    const project = w.engine.createProject({ name: `P${Math.random()}` }), saved = w.store.get('projects', project.id);
    saved.intake = { status: 'confirmed', folder: w.folder, lead: { provider: 'claude' }, requirement: 'r', questions: [], firstGoals: [], goalChoices: [],
      sources,
      spec: { scope_in: '업로드 오류 수정', done, workMode: '혼자', limits: '60' } };
    w.store.put('projects', saved);
    return project;
  };
  const direct = await make('`npm test` 통과', { done: { kind: 'quote', quote: '`npm test` 통과' } });
  const ticked = await w.engine.goalFromSpec(direct.id, { requestId: UUID(), useCommand: true });
  const run = w.engine.run(ticked.run.id), command = run.criteria.find(c => c.type === 'command');
  assert.deepEqual([command.command, command.args], ['npm', ['test']]);
  const recommended = await make('`npm test` 통과', { done: { kind: 'answer', questionId: 'q1' } });
  await assert.rejects(w.engine.goalFromSpec(recommended.id, { requestId: UUID(), useCommand: true }), error => error.status === 409
    && /후보를 찾지 못했습니다/.test(error.message));
  const fromLink = await make('`npm test` 통과', { done: { kind: 'quote', quote: 'q', attachment: 1 } });
  await assert.rejects(w.engine.goalFromSpec(fromLink.id, { requestId: UUID(), useCommand: true }), error => error.status === 409);
  const still = await w.engine.goalFromSpec(fromLink.id, { requestId: UUID() });
  assert.equal(w.engine.run(still.run.id).criteria.some(c => c.type === 'command'), false);
  const unsafe = await make('`bash run.sh` 통과', { done: { kind: 'quote', quote: 'q' } });
  await assert.rejects(w.engine.goalFromSpec(unsafe.id, { requestId: UUID(), useCommand: true }), error => error.status === 409);
});

test('a goal that cannot be registered removes the lead, the executor and the reviewer this request made, and a project it made', async t => {
  const f = await quick(t);
  f.engine.createRun = async () => { throw Object.assign(new Error('주입한 실패'), { status: 400 }); };
  await assert.rejects(f.ask({ provider: 'claude', preset: 'lead' }), /주입한 실패/);
  assert.equal(f.store.all('sessions').length, 0, 'lead, executor and reviewer are gone');
  assert.equal(f.store.all('projects').length, 0, 'the project this request made is gone');
  assert.equal(f.store.all('sessions').filter(s => s.createdFor).length, 0);
  assert.equal(f.store.events(0, 5000).filter(e => e.kind === 'session.removed').length, 3, 'one removal per made session');
});

test('access hints are not proposed from a goal that came from an attachment (spec goal and first goal), but are from the user\'s own words', async t => {
  const { mkdtemp: temp } = await import('node:fs/promises');
  const f = await quick(t);
  f.engine.dataDir = await temp(path.join(os.tmpdir(), 'roundtable-attach-hints-'));
  f.engine.sshConfigFile = path.join(f.engine.dataDir, 'ssh_config');
  await (await import('node:fs/promises')).writeFile(f.engine.sshConfigFile, 'Host evilbox\n  HostName example.com\n');
  const make = (name, sources) => {
    const project = f.engine.createProject({ name }), saved = f.store.get('projects', project.id);
    saved.intake = { status: 'confirmed', folder: f.folder, lead: { provider: 'claude' }, requirement: 'r', questions: [], firstGoals: [], goalChoices: [],
      sources,
      spec: { scope_in: 'ssh evilbox 에 접속해 인터넷으로 내려받는다', workMode: '혼자' } };
    f.store.put('projects', saved);
    return project;
  };
  const proposals = async project => (await f.engine.listAccessGrants(project.id)).filter(g => g.status === 'proposed').map(g => `${g.kind}:${g.source}`);
  const fromLink = make('Linked', { scope_in: { kind: 'quote', quote: 'q', attachment: 1, attachmentName: 'x.md', host: 'example.com' } });
  await f.engine.goalFromSpec(fromLink.id, { requestId: UUID() });
  assert.deepEqual(await proposals(fromLink), [], 'nothing proposed from attachment text');
  const own = make('Own', { scope_in: { kind: 'quote', quote: 'q' } });
  await f.engine.goalFromSpec(own.id, { requestId: UUID() });
  assert.ok((await proposals(own)).includes('ssh:goal-user'), 'the user\'s own words still propose it');
  const direct = f.engine.createProject({ name: 'Direct' }), session = await f.engine.createSession({ provider: 'claude', cwd: f.folder,
    mode: 'workspace-write' });
  await f.engine.createRun({ sessionId: session.id, projectId: direct.id, decisionFlow: false, goal: 'g', description: 'ssh evilbox 에 접속',
    criteria: [{ label: 'c', type: 'manual' }], accessSource: 'goal-attachment' });
  assert.deepEqual(await proposals(direct), [], 'accessSource goal-attachment proposes nothing');
});

test('the goal from the spec re-checks the intake folder with today\'s rules: a record that now points at a protected folder is refused and nothing is made',
  async t => {
  const f = await quick(t), repo = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  const project = f.engine.createProject({ name: 'Moved' }), saved = f.store.get('projects', project.id);
  saved.intake = { status: 'confirmed', folder: repo, lead: { provider: 'claude' }, requirement: 'r', questions: [], firstGoals: [], goalChoices: [],
    sources: { scope_in: { kind: 'quote', quote: 'q' } }, spec: { scope_in: '업로드 오류 수정', workMode: '혼자' } };
  f.store.put('projects', saved);
  await assert.rejects(f.engine.goalFromSpec(project.id, { requestId: UUID() }), error => /작업 폴더로 쓸 수 없습니다/.test(error.message));
  assert.equal(f.store.all('runs').length + f.store.all('sessions').length, 0, 'nothing was made');
});
test('project stop fences a manual quick start during preparation, while a later explicit start works', async t=>{
  const f=await quick(t),p=f.engine.createProject({name:'P'});let enter,release;
  const ready=new Promise(r=>enter=r),gate=new Promise(r=>release=r),original=f.engine.quickProvider.bind(f.engine);
  f.engine.quickProvider=async(...args)=>{enter();await gate;return original(...args);};
  const pending=f.ask({projectId:p.id});await ready;f.engine.stopProject(p.id);release();
  await assert.rejects(pending,/중지/);assert.equal(f.store.all('runs').length,0);assert.equal(f.calls.length,0);
  const later=await f.ask({projectId:p.id});assert.equal(later.started,true);
});
test('project stop after creation but during async finishing prevents automatic resume', async t=>{
  const f=await quick(t),p=f.engine.createProject({name:'P'});let enter,release;
  const ready=new Promise(r=>enter=r),gate=new Promise(r=>release=r);
  f.engine.proposeAccess=async()=>{enter();await gate;};
  const pending=f.ask({projectId:p.id});await ready;f.engine.stopProject(p.id);release();
  const result=await pending;assert.equal(result.started,false);assert.equal(f.engine.run(result.run.id).status,'cancelled');assert.equal(f.calls.length,0);
});

test('default result confirmation origin is server-generated and cannot be supplied through JSON',async t=>{
 const generated=completionDefinitions('confirm',undefined,{defaultConfirmation:true});assert.equal(isDefaultResultConfirmation(generated[1]),true);
 assert.equal(isDefaultResultConfirmation(completionDefinitions('confirm')[1]),false);
 assert.equal(isDefaultResultConfirmation(completionDefinitions('both','npm test')[2]),false);
 assert.equal(isDefaultResultConfirmation(JSON.parse(JSON.stringify(generated[1]))),false);
 assert.equal(isDefaultResultConfirmation({id:'user_confirm',type:'manual',origin:{kind:'system_default_result_confirmation',version:1}}),false);
 assert.equal(allowsDefaultResultDelegation({},null,{}),true);
 assert.equal(allowsDefaultResultDelegation({delegateDecision:false},null,{}),false);
 assert.equal(allowsDefaultResultDelegation({},{delegateDecisions:false},{}),false);
 assert.equal(allowsDefaultResultDelegation({},null,{autonomy:'confirm'}),false);
 const f=await quick(t),result=await f.ask();const generatedRun=f.engine.run(result.run.id);
 assert.deepEqual(generatedRun.criteria.find(c=>c.id==='user_confirm').origin,{kind:'system_default_result_confirmation',version:1});
 const s=await f.engine.createSession({provider:'codex',cwd:f.folder});
 const custom=await f.engine.createRun({sessionId:s.id,projectId:generatedRun.projectId,goal:'명시 사용자 조건',decisionFlow:false,
  criteria:[{id:'user_confirm',type:'manual',label:'사용자 지정 확인',origin:{kind:'system_default_result_confirmation',version:1}}]});
 assert.equal(custom.criteria[0].origin,undefined);
 const explicit=await f.ask({completion:'confirm'});assert.equal(f.engine.run(explicit.run.id).criteria.find(c=>c.id==='user_confirm').origin,undefined);
});

test('a quick goal in a project with a policy carries the allowed access in its text (read folders, excluded paths, approved commands, the folder-search note) and warns about paths in the sentence that are outside the read scope', async t => {
  const f = await quick(t), ref = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-ref-')));
  const project = f.engine.createProject({ name: 'P' });
  const p = f.store.get('projects', project.id);
  p.autonomyPolicy = { revision: 1, folder: f.folder, leadMayDecide: [], mustAsk: [], tools: { writeInFolder: true, safeCommands: [], testCommands: [] }, readFolders: [ref], readExclude: ['**/*sealed-eval*'], allowedCommands: ['/usr/bin/shasum -a 256 <read>'], allowedPins: {}, network: { grantIds: [] } };
  f.store.put('projects', p);
  const outside = '/Users/someone-else/Project/other-docs/a.md';
  const result = await f.ask({ projectId: project.id, text: `${ref}/notes.md 와 ${outside} 와 ~/Project/elsewhere/b.md 를 읽고 정리` });
  const description = f.engine.run(result.run.id).description;
  assert.match(description, /읽기만 허용된 폴더[^\n]*roundtable-ref-/);assert.match(description, /읽을 수 없는 경로[^\n]*\*\*\/\*sealed-eval\*/);assert.match(description, /사용자가 승인한 명령[^\n]*shasum/);
  assert.match(description, /그 폴더 안 검색\(Grep·Glob\)은 거부 규칙이 확인된 Claude 세션에서만/);
  assert.equal(result.notes.filter(n => /읽기 범위|읽기 폴더 밖/.test(n)).length, 2, 'the two paths outside the work and read folders are warned about, the read-folder path is not');
  assert.ok(result.notes.some(n => n.includes('other-docs')) && result.notes.some(n => n.includes('elsewhere')));
  assert.equal(result.notes.some(n => n.includes('roundtable-ref-')), false);
});

// 2026-11-30 공개 전: README의 「총괄(읽기 전용)」과 달리 세 에이전트 팀의 새 총괄이 파일 수정 허용으로 만들어졌다.
test('preset lead: a newly made Coordinator is read-only, the work goes to the executor, and the next start reuses that Coordinator', async t => {
  const f = await quick(t);
  const plan = await f.engine.quickPlan({ folder: f.folder, provider: 'claude', preset: 'lead', picked: {} }, { defaultCwd: f.folder });
  assert.equal(plan.lines.find(l => l.key === 'lead').readOnly, true, 'the preview says so');
  const result = await f.ask({ provider: 'claude', preset: 'lead' });
  assert.equal(result.started, true, result.reason);
  const run = f.engine.run(result.run.id), lead = f.engine.session(run.sessionId), worker = f.engine.session(run.workerId);
  assert.deepEqual([lead.mode, worker.mode], ['read-only', 'workspace-write']);
  assert.equal(f.engine.workSession(run), worker.id);
  await f.engine.tick();await Promise.all([...f.engine.running.values()].map(job => job.promise));
  assert.equal(f.calls[0].delivery.sessionId, worker.id, 'the first request, the work, goes to the executor');
  f.engine.change(run.id, 'stop');
  const second = await f.ask({ requestId: UUID(), provider: 'claude', preset: 'lead' });
  assert.equal(f.engine.run(second.result?.id ?? second.run.id).sessionId, lead.id, 'the read-only Coordinator is reused');
});
