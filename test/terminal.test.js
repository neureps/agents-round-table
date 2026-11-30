import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { SCRIPTS, terminalApp, terminalInvocation } from '../src/agents/terminal.js';
import { id } from '../src/core/util.js';

// WO-12b 터미널에서 열기: osascript 인자 구성·인용, 세션 상태 전이, 전달 보류, 후보 제외. 실제 터미널 창은 열지 않는다(실행기는 가짜).
const NATIVE = '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de';
const session = (over = {}) => ({ provider: 'claude', cwd: '/Users/me/work', nativeId: NATIVE, ...over });

test('the osascript call passes every value as an argument after "--"; the script text has no value in it and quotes with "quoted form of"', () => {
  for (const [app, script] of Object.entries(SCRIPTS)) {
    assert.equal((script.match(/quoted form of/g) || []).length, 4, `${app}: folder, program, verb and session id are all quoted by AppleScript`);
    assert.equal(/\$\{|NATIVE|\/Users/.test(script), false);
  }
  const { command, args } = terminalInvocation(session());
  assert.equal(command, 'osascript');
  const dash = args.indexOf('--');
  assert.deepEqual(args.slice(dash + 1), ['/Users/me/work', 'claude', '--resume', NATIVE]);
  assert.equal(args.slice(0, dash).every((a, i) => (i % 2 === 0 ? a === '-e' : true)), true);
  assert.equal(args.slice(0, dash).join('\n').includes(NATIVE), false, 'no value inside the script lines');
  assert.deepEqual(terminalInvocation(session({ provider: 'codex' })).args.slice(-4), ['/Users/me/work', 'codex', 'resume', NATIVE]);
  assert.match(terminalInvocation(session(), 'iterm').args.join(' '), /application "iTerm"/);
  assert.equal(terminalApp({}), 'terminal');
  assert.equal(terminalApp({ ROUNDTABLE_TERMINAL: 'iTerm' }), 'iterm');
  assert.equal(terminalApp({ ROUNDTABLE_TERMINAL: 'x; rm -rf /' }), 'terminal', 'only the two known apps');
});

test('refused before anything runs: not a UUID, no conversation yet, control characters or a newline in the folder, '
  + 'a relative folder, an unsupported provider', () => {
  assert.throws(() => terminalInvocation(session({ nativeId: "$(touch x)'; ls" })), /이어 열 대화가 없습니다/);
  assert.throws(() => terminalInvocation(session({ nativeId: null })), /이어 열 대화가 없습니다/);
  for (const cwd of ['/tmp/a\nb', '/tmp/a\rb', '/tmp/a\u0000b', '/tmp/a\u001bb', '/tmp/a\\b', 'relative/dir', '']) {
    assert.throws(() => terminalInvocation(session({ cwd })), /쓸 수 없는 문자/, JSON.stringify(cwd));
  }
  assert.throws(() => terminalInvocation(session({ provider: 'gemini' })), /터미널에서 열 수 있는 에이전트가 아닙니다/);
});

test('real AppleScript quoting survives quotes, backslashes, $(…), backticks, semicolons, spaces and Korean in the folder (macOS only)',
  { skip: process.platform !== 'darwin' }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-term-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const handler = SCRIPTS.terminal.split('on run argv')[0];
  const script = `${handler}on run argv\n return buildCommand(item 1 of argv, item 2 of argv, item 3 of argv, item 4 of argv)\nend run\n`;
  const lines = script.trimEnd().split('\n').flatMap(line => ['-e', line]);
  for (const name of ["it's", 'a"b', 'back\\slash', '$(touch PWNED)', '`touch PWNED`', 'semi;colon && echo x', 'sp ace', '한글 폴더']) {
    const dir = path.join(root, name);
    await mkdir(dir);
    const command = execFileSync('osascript', [...lines, '--', dir, 'test', '-d', '.'], { encoding: 'utf8' }).trim();
    execFileSync('/bin/sh', ['-c', command], { cwd: root });      // cd 성공 + test -d . 통과
    const where = execFileSync('/bin/sh', ['-c', `${command.replace(/ && 'test' .*$/, '')} && pwd -P`], { encoding: 'utf8', cwd: root }).trim();
    assert.equal(where, dir, `lands in ${JSON.stringify(name)}`);
  }
  assert.equal((await readdir(root)).includes('PWNED'), false, 'nothing was injected');
});

async function world(t, { deliver } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-terminal-'))), cwd = path.join(root, 'work');
  await mkdir(cwd);
  const store = new Store(), adapters = new CliAdapters(), calls = [];
  adapters.deliver = async (s, d) => { calls.push({ session: s, delivery: d }); return deliver ? deliver(s, d) : { status: 'succeeded', nativeId: s.nativeId
    || id(), result: 'ok' }; };
  const engine = new Engine(store, { adapters }), opened = [];
  engine.terminalPlatform = 'darwin';
  engine.terminalRunner = async (command, args) => { opened.push({ command, args }); return { code: 0, stdout: '', stderr: '' }; };
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const make = async (over = {}) => {
    const s = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: over.name ?? 'a' });
    Object.assign(s, { nativeId: NATIVE.slice(0, -2) + String(store.all('sessions').length).padStart(2, '0'), state: 'idle', ...over });
    store.put('sessions', s);
    return s;
  };
  return { root, cwd, store, engine, calls, opened, make };
}

test('opening moves the session to state terminal and records the event; releasing or a connection check returns it; a failed open puts it back', async t => {
  const w = await world(t);
  const s = await w.make();
  assert.equal(w.engine.terminalBlock(s), null);
  const opened = await w.engine.openTerminal(s.id);
  assert.equal(opened.state, 'terminal');
  assert.equal(w.opened.length, 1);
  assert.equal(w.opened[0].args.at(-1), s.nativeId);
  assert.equal(w.opened[0].args.at(-4), w.cwd);
  assert.ok(w.store.events(0, 100).some(e => e.kind === 'session.terminal_opened' && e.data.sessionId === s.id));
  await assert.rejects(w.engine.openTerminal(s.id), /이미 터미널/);
  assert.equal(w.engine.releaseTerminal(s.id).state, 'idle');
  assert.ok(w.store.events(0, 100).some(e => e.kind === 'session.terminal_closed' && e.data.why === 'released'));
  assert.throws(() => w.engine.releaseTerminal(s.id), /터미널에서 쓰는 에이전트가 아닙니다/);
  await w.engine.openTerminal(s.id);
  assert.equal((await w.engine.reconnect(s.id)).state, 'idle', 'a connection check also takes it back');
  w.engine.terminalRunner = async () => ({ code: 1, stderr: 'not allowed to send keystrokes' });
  await assert.rejects(w.engine.openTerminal(s.id), /터미널을 열지 못했습니다: not allowed/);
  assert.equal(w.engine.session(s.id).state, 'idle', 'a failed open leaves nothing held');
});

test('only an idle managed CLI session on a Mac opens: busy, uncertain, app, unsupported provider and non-macOS are refused with a reason', async t => {
  const w = await world(t);
  const s = await w.make();
  const delivery = status => w.store.put('deliveries', { id: id(), runId: null, sessionId: s.id, status, kind: 'work', createdAt: 1, attempts: [] });
  w.engine.terminalPlatform = 'linux';
  assert.match(w.engine.terminalBlock(s), /맥에서만/);
  w.engine.terminalPlatform = 'darwin';
  assert.match(w.engine.terminalBlock({ ...s, interface: 'app' }), /관리 CLI 에이전트가 아닙니다/);
  assert.match(w.engine.terminalBlock({ ...s, provider: 'gemini' }), /관리 CLI 에이전트가 아닙니다/);
  assert.match(w.engine.terminalBlock({ ...s, transport: 'mailbox' }), /관리 CLI 에이전트가 아닙니다/);
  assert.match(w.engine.terminalBlock({ ...s, state: 'working' }), /작업 중/);
  delivery('running');
  assert.match(w.engine.terminalBlock(s), /진행 중인 요청/);
  w.store.all('deliveries').forEach(d => w.store.put('deliveries', { ...d, status: 'uncertain' }));
  assert.match(w.engine.terminalBlock(s), /불확실한 전달/);
  await assert.rejects(w.engine.openTerminal(s.id), /불확실한 전달/);
  assert.equal(w.opened.length, 0, 'nothing was opened');
  const fresh = await w.make({ name: 'b', nativeId: null });
  await assert.rejects(w.engine.openTerminal(fresh.id), /이어 열 대화가 없습니다/);
});

test('while a session is in the terminal nothing is sent: the goal says why and a queued request waits; releasing starts it again', async t => {
  const w = await world(t);
  const s = await w.make();
  const project = w.engine.createProject({ name: 'Term' });
  const run = await w.engine.createRun({ sessionId: s.id, projectId: project.id, decisionFlow: false, goal: 'Task',
    criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
  w.engine.change(run.id, 'resume');      // 시작은 했지만 아직 첫 요청이 나가기 전
  await w.engine.openTerminal(s.id);
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(w.calls.length, 0, 'no request went to the terminal session');
  assert.equal(w.store.where('deliveries', 'runId', run.id).length, 0, 'nothing is even queued while it is held');
  assert.match(w.engine.run(run.id).reason, /터미널에서 쓰는 중입니다\(a\)\. 원탁의 AI로 돌려주면 이어서 시작합니다/);
  w.engine.releaseTerminal(s.id);
  await w.engine.tick();
  await Promise.all([...w.engine.running.values()].map(j => j.promise));
  assert.ok(w.calls.length >= 1, 'it starts after the session is given back');
  // 이미 큐에 있는 전달도 터미널에 있는 동안은 나가지 않는다.
  const second = await w.make({ name: 'c' });
  const other = await w.engine.createRun({ sessionId: second.id, projectId: project.id, decisionFlow: false, goal: 'Q',
    criteria: [{ label: 'p', type: 'file', path: 'p.txt' }] });
  w.engine.change(other.id, 'resume');
  w.store.transaction(() => w.engine.enqueue(w.engine.run(other.id), second.id, 'work', 'queued', 'body'));
  const before = w.calls.filter(c => c.session.id === second.id).length;
  second.state = 'terminal';
  w.store.put('sessions', second);
  await w.engine.tick();
  await Promise.all([...w.engine.running.values()].map(j => j.promise));      // 비동기 전달 시작까지 기다린 뒤에도
  assert.equal(w.calls.filter(c => c.session.id === second.id).length, before, 'a queued request waits: nothing went to the terminal session');
  assert.equal(w.store.where('deliveries', 'runId', other.id)[0].status, 'queued');
  assert.match(w.engine.run(other.id).reason, /터미널에서 쓰는 중입니다\(c\)/, 'a waiting goal says why too');
  w.engine.releaseTerminal(second.id);
  assert.match(w.engine.run(other.id).reason, /터미널에서 돌려받았습니다/, 'the old hold text is replaced when it is given back');
  const third = await w.make({ name: 'd' });
  const late = await w.engine.createRun({ sessionId: third.id, projectId: project.id, decisionFlow: false, goal: 'L',
    criteria: [{ label: 'p', type: 'file', path: 'p.txt' }] });
  await w.engine.openTerminal(third.id);
  assert.throws(() => w.engine.change(late.id, 'resume'), /터미널에서 쓰는 중입니다\. 원탁의 AI로 돌려준 뒤 시작하세요/, 'starting a goal on it says why');
});

test('a session in the terminal is not a candidate: not for a quick start, an intake lead, a new goal or a role change', async t => {
  const w = await world(t);
  const s = await w.make();
  assert.equal(w.engine.intakeSessionFree(s), true);
  await w.engine.openTerminal(s.id);
  const held = w.engine.session(s.id);
  assert.equal(w.engine.intakeSessionFree(held), false);
  const project = w.engine.createProject({ name: 'X' });
  await assert.rejects(w.engine.createRun({ sessionId: s.id, projectId: project.id, decisionFlow: false, goal: 'T',
    criteria: [{ label: 'p', type: 'file', path: 'p' }] }), /수신 가능한 에이전트/);
  assert.equal(w.engine.quickAgentCandidate('claude', w.cwd, [], {}), null, 'quick start does not pick it');
});

test('a connection test is refused for a session in the terminal (it would talk to the same conversation); the busy flag shows it', async t => {
  const w = await world(t);
  const s = await w.make();
  await w.engine.openTerminal(s.id);
  assert.throws(() => w.engine.testSession(s.id), /터미널에서 쓰는 중입니다\. 원탁의 AI로 돌려준 뒤 확인하세요/);
  assert.equal(w.calls.length, 0, 'no model request went out');
  assert.equal(w.engine.session(s.id).state, 'terminal', 'and the session stays held');
});

test('two opens at once open one terminal; a state change during the folder check is caught by the re-check; nothing is opened then', async t => {
  const w = await world(t);
  const s = await w.make();
  const results = await Promise.allSettled([w.engine.openTerminal(s.id), w.engine.openTerminal(s.id)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(w.opened.length, 1, 'one terminal window');
  assert.match(results.find(r => r.status === 'rejected').reason.message, /이미 터미널/);
  w.engine.releaseTerminal(s.id);
  const original = w.engine.workFolder.bind(w.engine);
  w.engine.workFolder = async (...args) => {      // await 사이에 전달이 시작된 것과 같다
    const racing = w.engine.session(s.id);
    racing.state = 'working';
    w.store.put('sessions', racing);
    return original(...args);
  };
  await assert.rejects(w.engine.openTerminal(s.id), /작업 중/);
  assert.equal(w.opened.length, 1, 'nothing more was opened');
  assert.equal(w.engine.session(s.id).state, 'working', 'and the running session was not taken over');
});

test('giving back records who did it, a connection check records the closing too, and a restart keeps a held session held', async t => {
  const w = await world(t);
  const s = await w.make();
  await w.engine.openTerminal(s.id, { by: 'local' });
  w.engine.releaseTerminal(s.id, { by: 'public' });
  const closed = w.store.events(0, 100).filter(e => e.kind === 'session.terminal_closed');
  assert.deepEqual(closed.map(e => [e.data.why, e.data.by]), [['released', 'public']]);
  await w.engine.openTerminal(s.id);
  w.store.recover();
  assert.equal(w.store.get('sessions', s.id).state, 'terminal', 'the terminal conversation outlives the server');
  await w.engine.reconnect(s.id);
  assert.deepEqual(w.store.events(0, 200).filter(e => e.kind === 'session.terminal_closed').map(e => e.data.why), ['released', 'reconnect']);
});

test('a connection check on a held session is giving it back: the queued request is kept (not cancelled by a new generation) and goes out afterwards',
  async t => {
  const w = await world(t);
  const s = await w.make();
  const project = w.engine.createProject({ name: 'Back' });
  const run = await w.engine.createRun({ sessionId: s.id, projectId: project.id, decisionFlow: false, goal: 'T',
    criteria: [{ label: 'p', type: 'file', path: 'p.txt' }] });
  w.engine.change(run.id, 'resume');
  w.store.transaction(() => w.engine.enqueue(w.engine.run(run.id), s.id, 'work', 'queued', 'body'));
  const queued = w.store.where('deliveries', 'runId', run.id)[0].id;
  const before = w.engine.session(s.id).instance;
  await w.engine.openTerminal(s.id);
  await w.engine.tick();
  assert.equal(w.calls.length, 0, 'held: nothing went out');
  const back = await w.engine.reconnect(s.id, { by: 'public' });
  assert.deepEqual([back.state, back.instance], ['idle', before], 'the generation did not change');
  assert.equal(w.store.get('deliveries', queued).status, 'queued', 'the request is still waiting, not cancelled');
  await w.engine.tick();
  await Promise.all([...w.engine.running.values()].map(j => j.promise));
  assert.ok(w.calls.some(c => c.delivery.id === queued), 'it was sent after the session came back');
  const closed = w.store.events(0, 200).filter(e => e.kind === 'session.terminal_closed').at(-1);
  assert.deepEqual([closed.data.why, closed.data.by], ['reconnect', 'public']);
});

test('the osascript lines are the scripts exactly, the folder is re-checked as a real work folder, and the test button is off while held', async t => {
  for (const app of ['terminal', 'iterm']) {
    const { args } = terminalInvocation(session(), app), dash = args.indexOf('--');
    const lines = args.slice(0, dash).filter((_, i) => i % 2 === 1);
    assert.equal(lines.join('\n') + '\n', SCRIPTS[app], `${app}: the -e lines put together are the script, nothing is added or lost`);
    assert.equal(args.slice(0, dash).filter((_, i) => i % 2 === 0).every(flag => flag === '-e'), true);
  }
  const w = await world(t);
  const s = await w.make();
  const link = path.join(w.root, 'link');
  await symlink(w.cwd, link);
  const moved = w.engine.session(s.id);
  moved.cwd = link;
  w.store.put('sessions', moved);
  await assert.rejects(w.engine.openTerminal(s.id), /작업 폴더가 변경됐습니다/, 'a link is not the real folder any more');
  moved.cwd = w.cwd;
  w.store.put('sessions', moved);
  w.engine.dataDir = path.join(w.cwd, 'data');
  await mkdir(w.engine.dataDir);
  await assert.rejects(w.engine.openTerminal(s.id), /작업 폴더로 쓸 수 없습니다/, 'a folder that now holds the data folder is refused by the current rules');
  assert.equal(w.opened.length, 0, 'nothing was opened');
  assert.equal(w.engine.session(s.id).state, 'idle');
  const { testBusy } = await import('../public/views/render-terminal.js');
  assert.equal(testBusy({ state: 'terminal' }), true);
  assert.equal(testBusy({ state: 'idle' }), false);
  assert.equal(testBusy({ state: 'idle' }, true), true);
  assert.equal(testBusy({ state: 'idle', connectionTest: { status: 'uncertain' } }), true);
});

test('a goal waiting for its result (not ready) with a queued request says why while the session is held, '
  + 'and the hold text goes when it is given back', async t => {
  const w = await world(t);
  const s = await w.make();
  const project = w.engine.createProject({ name: 'Waiting' });
  const run = await w.engine.createRun({ sessionId: s.id, projectId: project.id, decisionFlow: false, goal: 'W',
    criteria: [{ label: 'p', type: 'file', path: 'p.txt' }] });
  w.engine.change(run.id, 'resume');
  w.store.transaction(() => {
    w.engine.enqueue(w.engine.run(run.id), s.id, 'work', 'queued', 'body');
    const current = w.engine.run(run.id);
    current.status = 'waiting_result';      // 요청이 큐에 있고 목표는 결과를 기다리는 상태(ready가 아니다)
    current.reason = '결과를 기다립니다.';
    w.store.put('runs', current);
  });
  await w.engine.openTerminal(s.id);
  await w.engine.tick();
  assert.equal(w.engine.run(run.id).status, 'waiting_result');
  assert.match(w.engine.run(run.id).reason, /터미널에서 쓰는 중입니다\(a\)\. 원탁의 AI로 돌려주면 이어서 보냅니다/);
  assert.equal(w.calls.length, 0);
  w.engine.releaseTerminal(s.id);
  assert.match(w.engine.run(run.id).reason, /터미널에서 돌려받았습니다/);
});
