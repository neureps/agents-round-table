import { codexPermissions } from '../src/agents/providers/codex-permissions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { APPROVAL_METHODS, ApprovalQueue } from '../src/agents/approvals.js';
import { CodexAppServer, CodexManagedSessions } from '../src/agents/providers/codex-managed.js';
import { KIND_PHRASE, decisionItems } from '../src/goals/decisions.js';
import { approvalsPanel, supportsApprovals } from '../public/views/render-approvals.js';
import { KIND_TITLE } from '../public/views/render-decisions.js';

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition, what, ms = 8000) => { for (const end = Date.now() + ms; !condition(); await tick(10)) assert.ok(Date.now() < end, `timed out waiting for ${what}`); };      // 시간이 아니라 상태를 기다린다
const COMMAND = 'item/commandExecution/requestApproval', FILE = 'item/fileChange/requestApproval';

test('a request waits for the person; the answer is accept (this one time) or decline, decided once, with events that carry no content', async () => {
  const events = [], queue = new ApprovalQueue({ event: (kind, data) => events.push([kind, data]) });
  const first = queue.request({ runId: 'r1', deliveryId: 'd1', sessionId: 's1', method: COMMAND, params: { command: 'rm -rf build', cwd: '/work', reason: 'needs network' } });
  const second = queue.request({ runId: 'r1', deliveryId: 'd1', sessionId: 's1', method: FILE, params: { grantRoot: '/work/out', reason: 'extra write access' } });
  const listed = queue.list();
  assert.deepEqual(listed.map(x => [x.kind, x.command, x.cwd, x.reason, x.grantRoot]), [['command', 'rm -rf build', '/work', 'needs network', null], ['file', null, null, 'extra write access', '/work/out']]);
  assert.equal(listed.every(x => !('settle' in x) && !('timer' in x)), true, 'internals are not listed');
  queue.answer(first.id, 'accept');
  queue.answer(second.id, 'anything-else');
  assert.deepEqual([await first.answer, await second.answer], ['accept', 'decline'], 'only the exact word accept allows; nothing like accept-for-session exists');
  assert.throws(() => queue.answer(first.id, 'accept'), error => error.status === 409 && error.message === '이미 처리됐습니다.');
  assert.equal(queue.list().length, 0);
  assert.deepEqual(events.map(([kind]) => kind), ['approval.requested', 'approval.requested', 'approval.settled', 'approval.settled']);
  assert.equal(JSON.stringify(events.filter(([kind]) => kind === 'approval.requested')).includes('rm -rf'), false, 'the request event carries no content');
  assert.equal(JSON.stringify(events).includes('needs network') || JSON.stringify(events).includes('"cwd"'), false, 'never the reason or the working folder');
  assert.equal(events.find(([kind]) => kind === 'approval.settled')[1].summary, 'rm -rf build',
    'the settled event keeps a short masked command summary for the audit');
  assert.deepEqual(events.map(([, data]) => Object.keys(data).sort()).flat().filter((v, i, a) => a.indexOf(v) === i).sort(), ['kind', 'outcome', 'runId',
    'summary']);
});

test('no answer in time declines automatically; pausing, stopping, project pause, finishing and shutdown decline at once', async () => {
  const queue = new ApprovalQueue({ timeoutMs: 40 });
  const waiting = queue.request({ runId: 'r', deliveryId: 'd', sessionId: 's', method: COMMAND });
  assert.equal(await waiting.answer, 'decline', 'after the time limit');
  assert.equal(queue.list().length, 0);
  const other = new ApprovalQueue();
  const make = (runId, deliveryId) => other.request({ runId, deliveryId, sessionId: 's', method: COMMAND });
  const a = make('r1', 'd1'), b = make('r2', 'd2'), c = make('r2', 'd3');
  other.declineRun('r2', 'stopped');
  assert.deepEqual([await b.answer, await c.answer, other.list().length], ['decline', 'decline', 1]);
  other.declineDelivery('d1', 'finished');
  assert.equal(await a.answer, 'decline');
  const d = make('r9', 'd9');
  other.declineAll('shutdown');
  assert.equal(await d.answer, 'decline');
  assert.equal(other.list().length, 0);
  assert.equal(APPROVAL_METHODS.size, 2, 'only command and file-change approvals are ever held');
});

test('long text is clipped and the default timeout is ten minutes', () => {
  const queue = new ApprovalQueue();
  const { id } = queue.request({ runId: 'r', deliveryId: 'd', sessionId: 's', method: COMMAND, params: { command: 'x'.repeat(5000), reason: 'y'.repeat(5000), cwd: 5 } });
  const [entry] = queue.list();
  assert.deepEqual([entry.command.length, entry.reason.length, entry.cwd], [2000, 1000, null]);
  assert.equal(entry.expiresAt - entry.createdAt, 10 * 60000);
  queue.declineAll('test');
  assert.ok(id);
});

// 가짜 app-server 프로세스: 시작하면 두 요청(보류할 스레드, 다른 스레드)과 권한 요청을 보내고 받은 답을 account/read 응답으로 돌려준다.
const helper = `
  const readline = require('node:readline');
  const answers = {};
  const send = x => process.stdout.write(JSON.stringify(x) + '\\n');
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const x = JSON.parse(line);
    if (x.method === 'initialize') send({ id: x.id, result: {} });
    else if (x.method === 'account/read') {
      send({ id: 'held', method: '${COMMAND}', params: { threadId: 'thread-held', command: 'npm test' } });
      send({ id: 'other', method: '${COMMAND}', params: { threadId: 'thread-other', command: 'ls' } });
      send({ id: 'file', method: '${FILE}', params: { threadId: 'thread-held', grantRoot: '/w' } });
      send({ id: 'perm', method: 'item/permissions/requestApproval', params: { threadId: 'thread-held' } });
      globalThis.reply = x.id;
    } else if (x.id) {
      answers[x.id] = x.result ?? x.error;
      if (Object.keys(answers).length === 4) send({ id: globalThis.reply, result: { account: { type: 'chatgpt' }, answers } });
    }
  });`;
const client = t => {
  const c = new CodexAppServer({ spawnProcess: (command, args, options) => spawn(process.execPath, ['-e', helper], options) });
  t.after(() => c.close());
  return c;
};

test('only a thread whose goal asked for approvals holds the request; everything else is declined at once as before', async t => {
  const c = client(t), held = [];
  c.holders.set('thread-held', message => new Promise(resolve => held.push({ message, resolve })));
  const pending = c.request('account/read', { refreshToken: false });
  await until(() => held.length >= 2, 'both requests to be held');
  assert.deepEqual(held.map(h => [h.message.method, h.message.params.command ?? h.message.params.grantRoot]), [[COMMAND, 'npm test'], [FILE, '/w']]);
  held.find(h => h.message.method === COMMAND).resolve('accept');
  held.find(h => h.message.method === FILE).resolve('acceptForSession');      // 이런 넓은 허가는 만들 수 없다: 정확히 accept가 아니면 거절이다
  const result = await pending;
  assert.deepEqual(result.answers.held, { decision: 'accept' });
  assert.deepEqual(result.answers.file, { decision: 'decline' }, 'anything but the exact word accept is a decline, never accept-for-session');
  assert.deepEqual(result.answers.other, { decision: 'decline' }, 'a thread nobody asked for is declined immediately');
  assert.deepEqual(result.answers.perm, { permissions: {}, scope: 'turn' }, 'other kinds of requests keep their refusal');
});

test('a holder that fails or a closed connection falls back to a refusal in the method\'s own shape', async t => {
  const c = client(t);
  c.holders.set('thread-held', () => Promise.reject(new Error('boom')));
  const result = await c.request('account/read', { refreshToken: false });
  assert.deepEqual([result.answers.held, result.answers.file], [{ decision: 'decline' }, { decision: 'decline' }]);
});

async function managed(t, { ask = true, resumeExtra = null } = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-approvals-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const session = { id: 's1', nativeId: randomUUID(), name: 'Managed', role: 'actor', instructions: 'Work.', cwd, provider: 'codex', interface: 'app', connection: 'app-server',
    transport: 'managed', mode: 'workspace-write', authMode: 'subscription' };
  const calls = [], holders = new Map(), queue = new ApprovalQueue();
  let marker, turnId, holderDuringTurn = null, answerPromise = null;
  const fake = { calls, holders, close() {}, async request(method, params) {
    calls.push({ method, params });
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    if (['thread/read', 'thread/resume'].includes(method)) {
      return { ...(method === 'thread/resume' && resumeExtra ? resumeExtra(params, calls) : {}), thread: { id: session.nativeId, name: session.name, cwd, projectId: 'p', modelProvider: 'openai', status: { type: 'idle' }, source: 'appServer' } };
    }
    if (method === 'turn/start') {
      marker = params.input[0].text.match(/\[Roundtable delivery: [^\]]+\]/)[0];
      turnId = randomUUID();
      holderDuringTurn = holders.get(session.nativeId) ?? null;
      if (holderDuringTurn) answerPromise = holderDuringTurn({ method: COMMAND, params: { threadId: session.nativeId, command: 'npm test', cwd } });
      return { turn: { id: turnId } };
    }
    if (method === 'thread/turns/list') {
      if (answerPromise) await answerPromise;      // 사용자가 답할 때까지 회신이 오지 않는다
      return { data: [{ id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: `${marker}\nDone` }] }] };
    }
    throw new Error(`Unexpected ${method}`);
  } };
  return { session, calls, holders, queue, apps: new CodexManagedSessions({ client: fake }), holderSeen: () => holderDuringTurn, answerPromise: () => answerPromise };
}

test('a goal that asked for approvals starts its turn with on-request and holds the thread\'s requests only while the turn runs', async t => {
  const f = await managed(t);
  const run = f.apps.deliver(f.session, { id: 'dlv-1', runId: 'run-1', body: 'do it', askApprovals: true }, { approvals: f.queue });
  await until(() => f.queue.list().length >= 1, 'the request to reach the queue');
  assert.equal(f.queue.list().length, 1, 'the request reached the queue');
  assert.deepEqual([f.queue.list()[0].runId, f.queue.list()[0].deliveryId, f.queue.list()[0].command], ['run-1', 'dlv-1', 'npm test']);
  f.queue.answer(f.queue.list()[0].id, 'accept');
  const result = await run;
  assert.equal(result.status, 'succeeded');
  const start = f.calls.find(c => c.method === 'turn/start').params;
  assert.equal(start.approvalPolicy, 'on-request');
  assert.equal(f.holders.has(f.session.nativeId), false, 'the holder is removed when the request ends');
  const resume = f.calls.find(c => c.method === 'thread/resume').params;
  assert.equal(resume.approvalPolicy, 'never', 'the thread default stays never; only this turn asks');
});

// Codex 권한 프로필(읽기 제외·쓰기 폴더·네트워크): 관리 세션은 sandbox 인자 없이 프로필만 보내고, 적용을 응답으로 확인하며, 열린 스레드는 구독을 끊고 다시 resume한다. 적용되지 않으면 보내지 않는다.
const dummyPerms = () => codexPermissions({ readExclude: ['sealed-eval*'], writeFolders: ['/tmp/rt-dummy-out'], network: true, roots: ['/tmp/rt-dummy-work'] });
test('managed Codex: with a permission profile the thread config carries it without a sandbox argument and the turn is sent once the response names the profile', async t => {
  const perms = dummyPerms();
  const f = await managed(t, { resumeExtra: () => ({ activePermissionProfile: { id: perms.id, extends: perms.extends } }) });
  const result = await f.apps.deliver(f.session, { id: 'dlv-p1', runId: 'run-p', body: 'do it' }, { codexPermissions: perms });
  assert.equal(result.status, 'succeeded');
  const resume = f.calls.find(c => c.method === 'thread/resume').params;
  assert.equal(resume.sandbox, undefined, 'no sandbox argument: it would make the profile ignored');
  assert.equal(resume.config.default_permissions, perms.id);
  assert.deepEqual(resume.config.permissions[perms.id].filesystem, perms.filesystem);
  assert.deepEqual(resume.config.permissions[perms.id].network, { enabled: true });
  assert.equal(f.calls.filter(c => c.method === 'thread/unsubscribe').length, 0);
});
test('managed Codex: an already open thread keeps its old profile, so the adapter unsubscribes and resumes again; if the profile still is not active nothing is sent', async t => {
  const perms = dummyPerms();
  let n = 0;
  const reloaded = await managed(t, { resumeExtra: () => (++n === 1 ? { activePermissionProfile: null } : { activePermissionProfile: { id: perms.id } }) });
  reloaded.apps.profileReloadMs = 0;
  assert.equal((await reloaded.apps.deliver(reloaded.session, { id: 'dlv-p2', runId: 'run-p', body: 'x' }, { codexPermissions: perms })).status, 'succeeded');
  assert.equal(reloaded.calls.filter(c => c.method === 'thread/unsubscribe').length, 1);
  assert.equal(reloaded.calls.filter(c => c.method === 'thread/resume').length, 2);
  const stuck = await managed(t, { resumeExtra: () => ({ activePermissionProfile: null }) });
  stuck.apps.profileReloadMs = 0;
  const blocked = await stuck.apps.deliver(stuck.session, { id: 'dlv-p3', runId: 'run-p', body: 'x' }, { codexPermissions: perms });
  assert.notEqual(blocked.status, 'succeeded');assert.match(blocked.reason, /권한 프로필.*적용되지 않아 보내지 않았습니다/);
  assert.equal(stuck.calls.some(c => c.method === 'turn/start'), false, 'no turn is started without the profile');
  // 프로필이 필요 없는데 열린 스레드에 옛 프로필이 남아 있으면 마찬가지로 되돌린다
  const stale = await managed(t, { resumeExtra: (params, calls) => ({ activePermissionProfile: calls.filter(c => c.method === 'thread/unsubscribe').length ? null : { id: 'rt-old' } }) });
  stale.apps.profileReloadMs = 0;
  assert.equal((await stale.apps.deliver(stale.session, { id: 'dlv-p4', runId: 'run-p', body: 'x' }, {})).status, 'succeeded');
  assert.equal(stale.calls.find(c => c.method === 'thread/resume').params.sandbox, 'workspace-write', 'without a profile the legacy sandbox argument is sent as before');
});

test('without the per-goal switch nothing is held and the turn says approvalPolicy never explicitly', async t => {
  const f = await managed(t);
  const result = await f.apps.deliver(f.session, { id: 'dlv-2', runId: 'run-2', body: 'do it' }, { approvals: f.queue });
  assert.equal(result.status, 'succeeded');
  assert.equal(f.calls.find(c => c.method === 'turn/start').params.approvalPolicy, 'never', 'never is sent, not left out');
  assert.equal(f.holderSeen(), null);
  const other = await f.apps.deliver(f.session, { id: 'dlv-3', runId: 'run-3', body: 'x', askApprovals: true }, {});
  assert.equal(other.status, 'succeeded');
  assert.equal(f.holderSeen(), null, 'switch on but no queue given: still nothing held');
});

test('aborting the request and finishing it both decline what is still waiting', async t => {
  const f = await managed(t);
  const controller = new AbortController();
  const run = f.apps.deliver(f.session, { id: 'dlv-4', runId: 'run-4', body: 'do it', askApprovals: true }, { approvals: f.queue, signal: controller.signal });
  await until(() => f.queue.list().length >= 1, 'the request to reach the approval queue');
  assert.equal(f.queue.list().length, 1);
  controller.abort();
  assert.equal(await f.answerPromise(), 'decline', 'the waiting request was declined at once');
  await run;
  assert.equal(f.queue.list().length, 0);
});

test('the decision card for a held request names what is asked, says it is one time only and times out, and the notification text stays generic', () => {
  const approvals = [{ id: 'a1', runId: 'r1', sessionId: 's', kind: 'command', command: 'npm test', cwd: '/work', reason: 'needs network',
    createdAt: 0, expiresAt: 600000 },
    { id: 'a2', runId: 'r1', kind: 'file', grantRoot: '/work/out', createdAt: 0, expiresAt: 600000 }];
  const run = { id: 'r1', goal: '비밀 목표', version: 1, iteration: 0, messages: 0, limits: { durationMs: 1, iterations: 1, messages: 1 }, status: 'waiting_result', sessionId: 's',
    criteria: [], createdAt: 1, startedAt: 1, reason: 'x' };
  const list = decisionItems({ runs: [run], deliveries: [], sessions: [{ id: 's', name: 'Agent' }], elapsed: () => 0, approvals, now: 0 });
  const items = list.items.filter(x => x.kind === 'approval');
  assert.deepEqual(items.map(x => [x.id, x.here, x.notify, x.options.map(o => o.id)]), [['approval:a1', true, true, ['accept', 'decline']], ['approval:a2', true, true, ['accept', 'decline']]]);
  const lines = items[0].detail.split('\n');
  assert.deepEqual(lines.slice(0, 4), ['에이전트: Agent', '명령 실행 허가: npm test', '폴더: /work', '이유: needs network']);
  assert.match(lines[4], /^이번 한 건만 허용됩니다\. 남은 시간 10분\(전체 10분\): 답하지 않으면 자동으로 거절됩니다\.$/);
  assert.match(items[1].detail, /파일 변경 허가: \/work\/out 아래 쓰기/);
  assert.equal(items[0].options.some(o => /세션|session/i.test(o.label)), false, 'no allow-for-session option');
  assert.equal(KIND_PHRASE.approval, '실행 허가를 기다리는 요청이 있습니다');
  assert.equal(/npm|work|비밀/.test(KIND_PHRASE.approval), false);
  assert.equal(KIND_TITLE.approval, '실행 허가 요청');
  assert.equal(list.counts.notify, 2);
});

test('the goal screen offers the switch for a managed Codex app agent and a writing Claude CLI agent, and says the default and the limits', () => {
  const codexApp = { provider: 'codex', interface: 'app', transport: 'managed', connection: 'app-server' };
  assert.equal(supportsApprovals(codexApp), true);
  for (const other of [{ ...codexApp, connection: 'desktop' }, { ...codexApp, provider: 'claude' }, { ...codexApp, interface: 'cli' }, { ...codexApp, transport: 'mailbox' }, null]) {
    assert.equal(supportsApprovals(other), false);
    assert.equal(approvalsPanel({ id: 'r' }, other), '');
  }
  const off = approvalsPanel({ id: 'r1', askApprovals: false }, codexApp), on = approvalsPanel({ id: 'r1', askApprovals: true }, codexApp);
  assert.match(off, /자동 거절\(기본\)[\s\S]*data-approvals="true"[\s\S]*data-run-id="r1"/);
  assert.match(on, /10분 안에 답이 없으면 자동 거절[\s\S]*data-approvals="false"/);
  assert.match(on, /세션 동안 허용"은 없습니다/);
  assert.equal(approvalsPanel({ id: 'r1' }, codexApp, true).includes('<button'), false, 'no switch on an ended goal');
  const claude = { provider: 'claude', interface: 'cli', transport: 'managed', mode: 'workspace-write' };
  assert.equal(supportsApprovals(claude), true);
  for (const other of [{ ...claude, mode: 'read-only' }, { ...claude, interface: 'app' }, { ...claude, transport: 'mailbox' },
    { ...claude, provider: 'gemini' }]) {
    assert.equal(supportsApprovals(other), false);
  }
  const claudeOn = approvalsPanel({ id: 'r2', askApprovals: true }, claude);
  const claudeOff = approvalsPanel({ id: 'r2', askApprovals: false }, claude);
  assert.match(claudeOn, /결정함에서 묻기[\s\S]*data-approvals="false"[\s\S]*묻지 않기\(자동 거절\)로 되돌리기/);
  assert.match(claudeOff, /묻지 않음\(범위 밖 편집·허용되지 않은 명령은 자동 거절\)[\s\S]*data-approvals="true"/);
  assert.match(claudeOn, /항상 허용\(이 프로젝트의 이 명령만\)[\s\S]*다른 도구는 매번 확인하고 입력 전체를 보여 줍니다/);
  assert.match(claudeOn, /`ssh -- <별칭> …` 형태의 허용된 별칭 명령만 묻지 않고 통과합니다/);
  assert.equal(/세션 동안 허용/.test(claudeOn), false);
});

async function engineFixture(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-approvals-engine-')));
  const store = new Store(), adapters = new CliAdapters();
  adapters.deliver = async session => ({ status: 'succeeded', nativeId: session.nativeId, result: 'done' });
  const engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown(); store.close(); await rm(cwd, { recursive: true, force: true }); });
  const session = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', name: 'cli agent' });
  const create = extra => engine.createRun({ sessionId: session.id, decisionFlow: false, goal: 'Goal', criteria: [{ label: 'h', type: 'manual' }], ...extra });
  const managedApp = () => { const s = engine.session(session.id); Object.assign(s, { interface: 'app', connection: 'app-server', nativeId: randomUUID() }); store.put('sessions', s); };
  return { engine, store, session, create, managedApp };
}

test('the per-goal switch: refused for other agents, kept on the goal, turning it off declines what waits, an ended goal cannot change', async t => {
  const f = await engineFixture(t);
  await assert.rejects(f.create({ askApprovals: true }), /Codex 관리 앱 에이전트 또는 파일을 고치는 Claude CLI 에이전트에서만/);
  const run = await f.create();
  assert.equal(run.askApprovals, false, 'default: automatic decline');
  assert.throws(() => f.engine.askApprovals(run.id, true), error => error.status === 409);
  assert.throws(() => f.engine.askApprovals(run.id, 'yes'), /켜기\/끄기/);
  f.managedApp();
  assert.equal(f.engine.askApprovals(run.id, true).askApprovals, true);
  assert.equal(f.store.events().some(e => e.kind === 'run.approvals' && e.data.enabled === true), true);
  const pending = f.engine.approvals.request({ runId: run.id, deliveryId: 'd', sessionId: f.session.id, method: COMMAND, params: { command: 'x' } });
  f.engine.askApprovals(run.id, false);
  assert.equal(await pending.answer, 'decline');
  f.engine.change(run.id, 'stop');
  assert.throws(() => f.engine.askApprovals(run.id, true), /종료된 목표/);
});

test('pausing and stopping a goal decline its waiting requests immediately, and so does program shutdown', async t => {
  const f = await engineFixture(t);
  f.managedApp();
  const run = await f.create({ askApprovals: true });
  const ask = deliveryId => f.engine.approvals.request({ runId: run.id, deliveryId, sessionId: f.session.id, method: COMMAND });
  f.store.put('runs', { ...f.engine.run(run.id), status: 'ready', startedAt: 1 });
  const paused = ask('d1');
  f.engine.change(run.id, 'pause');
  assert.equal(await paused.answer, 'decline');
  f.store.put('runs', { ...f.engine.run(run.id), status: 'ready' });
  const stopped = ask('d2');
  f.engine.change(run.id, 'stop');
  assert.equal(await stopped.answer, 'decline');
  const last = ask('d3');
  f.engine.beginShutdown('abort');
  assert.equal(await last.answer, 'decline');
});

test('answering from the decision list: accept and decline reach the waiting request, and a stale answer gets 409 with the list', async t => {
  const f = await engineFixture(t);
  f.managedApp();
  const run = await f.create({ askApprovals: true });
  f.store.put('runs', { ...f.engine.run(run.id), status: 'waiting_result', startedAt: 1 });
  const one = f.engine.approvals.request({ runId: run.id, deliveryId: 'd', sessionId: f.session.id, method: COMMAND, params: { command: 'npm test' } });
  const two = f.engine.approvals.request({ runId: run.id, deliveryId: 'd', sessionId: f.session.id, method: COMMAND, params: { command: 'rm x' } });
  const items = f.engine.decisions().items.filter(x => x.kind === 'approval');
  assert.equal(items.length, 2);
  assert.equal(f.engine.decisions().counts.byKind.approval, 2);
  const done = await f.engine.answerDecision({ id: `approval:${one.id}`, option: 'accept' });
  assert.equal(await one.answer, 'accept');
  assert.equal(done.decisions.items.filter(x => x.kind === 'approval').length, 1);
  await f.engine.answerDecision({ id: `approval:${two.id}`, option: 'decline' });
  assert.equal(await two.answer, 'decline');
  await assert.rejects(f.engine.answerDecision({ id: `approval:${two.id}`, option: 'accept' }), error => error.status === 409 && error.data.decisions.items.every(x => x.kind !== 'approval'));
});

test('dispatch sends the switch and the queue only for work and review requests of a goal that turned it on', async t => {
  const f = await engineFixture(t);
  const seen = [];
  f.engine.adapters.deliver = async (session, delivery, options) => { seen.push([delivery.kind, delivery.askApprovals === true, options.approvals === f.engine.approvals]); return { status: 'succeeded', nativeId: session.nativeId, result: 'done' }; };
  f.managedApp();
  const on = await f.create({ askApprovals: true });
  f.engine.change(on.id, 'resume');
  await f.engine.tick();
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
  assert.deepEqual(seen[0], ['work', true, true]);
  f.engine.change(on.id, 'stop');
  const off = await f.create({ askApprovals: false });
  f.engine.change(off.id, 'resume');
  await f.engine.tick();
  await Promise.all([...f.engine.running.values()].map(job => job.promise));
  assert.deepEqual(seen.at(-1), ['work', false, false], 'a goal without the switch asks nobody');
});

test('work and reminder requests carry the approval switch; review, plan and decision requests never do, even when the goal turned it on', async t => {
  const f = await engineFixture(t);
  const seen = [];
  f.engine.adapters.deliver = async (session, delivery, options) => {
    seen.push([delivery.kind, delivery.askApprovals === true, options.approvals === f.engine.approvals]);
    return { status: 'succeeded', nativeId: session.nativeId, result: 'done' };
  };
  f.managedApp();
  const run = await f.create({ askApprovals: true });
  f.store.put('runs', { ...f.engine.run(run.id), status: 'waiting_result', startedAt: Date.now() });
  const session = f.engine.session(f.session.id);
  for (const kind of ['review', 'nudge', 'decision', 'work']) {
    f.store.put('deliveries', { id: `d-${kind}`, runId: run.id, sessionId: session.id, version: 1, status: 'queued', kind, body: kind, attempts: [],
      instance: session.instance });
    await f.engine.tick();
    await Promise.all([...f.engine.running.values()].map(job => job.promise));
    f.store.put('runs', { ...f.engine.run(run.id), status: 'waiting_result', startedAt: Date.now() });
  }
  const byKind = Object.fromEntries(seen.map(([kind, ask, queue]) => [kind, [ask, queue]]));
  assert.deepEqual(byKind.work, [true, true], 'work asks');
  if (byKind.nudge) assert.deepEqual(byKind.nudge, [true, true], 'a reminder is a write request too: it asks');
  for (const kind of ['review', 'decision']) if (byKind[kind]) assert.deepEqual(byKind[kind], [false, false], `${kind} never asks`);
  assert.ok(Object.keys(byKind).includes('work'));
});

test('after an asking turn the next turn says never again (the schema keeps the policy for later turns), also for plan and decision requests', async t => {
  const f = await managed(t);
  const policies = () => f.calls.filter(c => c.method === 'turn/start').map(c => c.params.approvalPolicy);
  const run = f.apps.deliver(f.session, { id: 'a1', runId: 'r', body: 'x', askApprovals: true }, { approvals: f.queue });
  await until(() => f.queue.list().length >= 1, 'the request to reach the queue');
  f.queue.answer(f.queue.list()[0].id, 'accept');
  await run;
  await f.apps.deliver(f.session, { id: 'a2', runId: 'r', body: 'switch turned off' }, { approvals: f.queue });
  await f.apps.deliver(f.session, { id: 'a3', runId: 'r', kind: 'resource_plan', body: 'plan' }, { approvals: f.queue });
  await f.apps.deliver(f.session, { id: 'a4', runId: 'r', kind: 'decision', body: 'decision' }, { approvals: f.queue });
  assert.deepEqual(policies(), ['on-request', 'never', 'never', 'never']);
});

test('secrets in a command or reason are masked before they are stored, listed, shown on the card or kept in the audit summary', async () => {
  const queue = new ApprovalQueue();
  queue.request({ runId: 'r1', deliveryId: 'd', sessionId: 's1', method: COMMAND, params: {
    command: 'curl -H "Authorization: Bearer sk-live-SECRETVALUE123" https://user:hunter2@example.com/x?token=TOPSECRET',
      reason: 'uses API_KEY=abcdef0123 and mail a.b@corp.example',
    cwd: '/work' } });
  const stored = JSON.stringify(queue.list());
  for (const secret of ['SECRETVALUE123', 'hunter2', 'TOPSECRET', 'abcdef0123', 'a.b@corp.example']) assert.equal(stored.includes(secret), false,
    `${secret} is not stored`);
  const run = { id: 'r1', goal: 'g', version: 1, iteration: 0, messages: 0, limits: { durationMs: 1, iterations: 1, messages: 1 }, status: 'waiting_result',
    sessionId: 's',
    criteria: [], createdAt: 1, startedAt: 1, reason: 'x' };
  const list = decisionItems({ runs: [run], deliveries: [], sessions: [{ id: 's', name: 'A' }], elapsed: () => 0, approvals: queue.list() });
  const shown = JSON.stringify(list.items);
  for (const secret of ['SECRETVALUE123', 'hunter2', 'TOPSECRET', 'abcdef0123']) assert.equal(shown.includes(secret), false,
    `${secret} is not in the decision list`);
  assert.match(list.items[0].detail, /\[redacted\]/);
  const events = [];
  const audited = new ApprovalQueue({ event: (kind, data) => events.push(data) });
  const pending = audited.request({ runId: 'r', deliveryId: 'd', sessionId: 's', method: COMMAND, params: { command: 'echo Bearer abc.def.ghi-SECRETTOKEN' } });
  audited.declineAll('shutdown');
  await pending.answer;
  assert.equal(JSON.stringify(events).includes('SECRETTOKEN'), false, 'the audit summary is masked too');
  assert.ok(events.at(-1).summary.length <= 120);
});

test('a secret cut by the length limit is masked first, so no unmasked prefix of it is stored', () => {
  const queue = new ApprovalQueue();
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const command = `${'x'.repeat(1984)} ${token}`;      // 2000자 한계가 토큰 한가운데에 걸린다
  queue.request({ runId: 'r', deliveryId: 'd', sessionId: 's', method: COMMAND, params: { command } });
  const stored = queue.list()[0].command;
  assert.equal(stored.includes('ghp_a1B2'), false, 'not even the start of the token is kept');
  assert.match(stored, /\[redacted\]$/);
  queue.declineAll('test');
});

test('managed provider receives immediate decline for an actual approval request in quiet mode',async t=>{
 const {quietApprovalQueue}=await import('../src/goals/quiet-approval-queue.js');const f=await managed(t);
 const engine={store:{get:table=>table==='runs'?{projectId:'p'}:{quietMode:{enabled:true,policyRevision:1,startedAt:1,endedAt:null,state:'running',idleReason:null,generation:1}}},approvals:f.queue,quietToolDecision:async()=>({allow:false,step:'denied',message:'x'}),quietEnforceDecision(){},now:()=>1};      // 방해금지 running: 정책 판정(npm test는 목록에 없어 거절)으로 바로 답한다
 const result=await f.apps.deliver(f.session,{id:'q-dlv',runId:'q-run',body:'work',askApprovals:true},{approvals:quietApprovalQueue(engine,'q-run')});
 assert.equal(result.status,'succeeded');assert.equal(await f.answerPromise(),'decline');assert.equal(f.queue.list().length,0);
 assert.equal(f.calls.find(c=>c.method==='turn/start').params.approvalPolicy,'on-request');
});
