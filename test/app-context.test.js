import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { decisionItems } from '../src/goals/decisions.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// 이 시험은 앱 연결 정보 환경변수를 직접 정한다: 시험을 띄운 창(Codex 앱 등)에서 물려받은 값이 섞이지 않게 먼저 지운다.
for (const key of ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_MCP_NODE_PATH', 'CODEX_HOME']) delete process.env[key];

// 모듈 상태(보관한 연결 정보)를 시험마다 따로 쓰려고 매번 새 모듈 인스턴스를 불러온다.
let counter = 0;
const fresh = () => import(`../src/agents/providers/codex-desktop.js?case=${++counter}`);
const folder = async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-appctx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const context = (extra = {}) => ({ CODEX_APP_TOOLS_PIPE_PATH: '/tmp/codex-app-tools.sock', CODEX_THREAD_ID: randomUUID(), ...extra });
const noEnv = {};      // 앱 실행 컨텍스트 밖에서 시작한 서버의 환경

test('a verified app context is kept in the data folder (0600, only the allowed keys) and the status says nothing about paths or values', async t => {
  const d = await fresh(), file = path.join(await folder(t), 'app-context.json');
  d.configureContextStore(file);
  const input = context({ CODEX_MCP_NODE_PATH: '/opt/node' });
  const status = await d.refreshDesktopContext(input, { validate: async () => {}, probe: async () => ({ projects: [] }) });
  assert.equal(status.restored, false);
  assert.equal(status.saveError, null);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['context', 'verifiedAt', 'version']);
  assert.deepEqual(saved.context, input);
  assert.equal(JSON.stringify(status).includes(input.CODEX_APP_TOOLS_PIPE_PATH), false, 'the status never carries the pipe path');
  assert.equal(JSON.stringify(status).includes(input.CODEX_THREAD_ID), false);
});

test('a failed verification keeps the old context and writes nothing', async t => {
  const d = await fresh(), file = path.join(await folder(t), 'app-context.json');
  d.configureContextStore(file);
  await assert.rejects(d.refreshDesktopContext(context(), { validate: async () => {}, probe: async () => ({ nothing: true }) }));
  await assert.rejects(stat(file));
});

test('at start without an app context the kept one is used again (no app call), with an app context in the environment it is ignored', async t => {
  const dir = await folder(t), file = path.join(dir, 'app-context.json');
  const first = await fresh();
  first.configureContextStore(file);
  const input = context();
  await first.refreshDesktopContext(input, { validate: async () => {}, probe: async () => ({ projects: [] }) });
  const second = await fresh();
  assert.equal(second.desktopContextStatus().available, second.desktopContextStatus().available);
  second.configureContextStore(file);
  const before = Boolean(process.env.CODEX_APP_TOOLS_PIPE_PATH && process.env.CODEX_THREAD_ID);
  const restored = await second.restoreDesktopContext({ env: noEnv });
  assert.equal(restored.restored, true, 'restored from disk');
  assert.equal(restored.verifiedAt > 0, true);
  if (!before) assert.equal(restored.available, true, 'the restored pipe and thread make the app connection available');
  const third = await fresh();
  third.configureContextStore(file);
  const ignored = await third.restoreDesktopContext({ env: { CODEX_APP_TOOLS_PIPE_PATH: '/new/app.sock', CODEX_THREAD_ID: randomUUID() } });
  assert.equal(ignored.restored, false, 'started inside the app: the environment is newer than the file');
  const missing = await fresh();
  missing.configureContextStore(path.join(dir, 'nothing.json'));
  const silent = await missing.restoreDesktopContext({ env: noEnv });
  assert.deepEqual([silent.restored, silent.saveError], [false, null], 'no file: silent');
});

test('a kept context with the wrong permissions, shape or profile is ignored with a coded reason', async t => {
  const dir = await folder(t);
  const attempt = async (name, content, mode = 0o600) => {
    const file = path.join(dir, name);
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content), { mode });
    await chmod(file, mode);
    const d = await fresh();
    d.configureContextStore(file);
    return d.restoreDesktopContext({ env: noEnv });
  };
  const good = { version: 1, verifiedAt: 1, context: context() };
  const changed = extra => ({ ...good, context: { ...good.context, ...extra } });
  assert.equal((await attempt('ok.json', good)).restored, true);
  const loose = await attempt('loose.json', good, 0o644);
  assert.deepEqual([loose.restored, loose.saveError], [false, 'permission']);
  for (const [name, bad] of [['version.json', { ...good, version: 2 }], ['key.json', { ...good, context: { ...good.context, EXTRA: 'x' } }],
    ['thread.json', changed({ CODEX_THREAD_ID: 'not-a-uuid' })], ['path.json', changed({ CODEX_APP_TOOLS_PIPE_PATH: 'relative.sock' })],
    ['newline.json', changed({ CODEX_HOME: '/x\n/y' })], ['profile.json', changed({ CODEX_HOME: '/some/other/profile' })],
    ['text.json', 'not json']]) {
    const status = await attempt(name, bad);
    assert.equal(status.restored, false, `${name} is not used`);
    assert.equal(status.saveError, 'save-failed', name);
  }
});

test('when the context cannot be kept the app connection still works and the status says why', async t => {
  const d = await fresh(), dir = await folder(t);
  await writeFile(path.join(dir, 'blocker'), 'x');
  d.configureContextStore(path.join(dir, 'blocker', 'app-context.json'));      // 폴더가 아니라 파일 아래라 쓸 수 없다
  const status = await d.refreshDesktopContext(context(), { validate: async () => {}, probe: async () => ({ projects: [] }) });
  assert.equal(status.available, true);
  assert.equal(status.saveError, 'save-failed');
});

const kind = fault => (fault.appMissing ? 'app-missing' : fault.serviceRestart ? 'service-restart' : fault.staleAppContext ? 'stale-app-context' : 'unchanged');

test('fault classification table: restart for shell-connection errors at exec, refresh for a missing pipe, app-missing for no executable', async () => {
  const d = await fresh();
  const rows = [
    // [오류, exec 단계인가, 기대 분류]
    ['UtilConnectToInteropServer: connect failed 2', true, 'service-restart'],
    ['Exec format error', true, 'service-restart'],
    ['spawn failed: WSL_INTEROP is not set', true, 'service-restart'],
    ['UtilBindVsockAnyPort: socket failed', true, 'service-restart'],
    ['UtilAcceptVsock: failed', true, 'service-restart'],
    ['connect ENOENT \\\\.\\pipe\\codex-interop-tools', true, 'stale-app-context'],
    ['ENOENT /home/u/interop-notes/x', true, 'stale-app-context'],
    ['connect ENOENT /tmp/app.sock', true, 'stale-app-context'],
    ['spawn codex ENOENT', true, 'app-missing'],
    ['Java interop bug', true, 'unchanged'],
    ['vsock connect failed', true, 'unchanged'],
    ['binfmt thing', true, 'unchanged'],
    ['timeout', true, 'unchanged'],
    // 앱 도구가 돌려준 결과 본문(exec 아님)에는 재시작·실행 파일 없음 판정을 하지 않는다. ENOENT는 예전처럼 refresh로 본다.
    ['UtilConnectToInteropServer: connect failed 2', false, 'unchanged'],
    ['Exec format error', false, 'unchanged'],
    ['spawn codex ENOENT', false, 'stale-app-context'],
    ['Java interop bug', false, 'unchanged']
  ];
  for (const [text, exec, expected] of rows) assert.equal(kind(d.classifyAppFault(new Error(text), { exec })), expected, `${text} (exec=${exec})`);
  // 앱 도구가 보낸 RPC 오류 응답(rpcCode가 있음)은 실행 단계 오류가 아니다: 문구가 같아도 재시작·실행 파일 없음으로 보지 않고, ENOENT는 예전처럼 refresh로 본다.
  const rpc = text => Object.assign(new Error(text), { rpcCode: -32603 });
  assert.equal(kind(d.classifyAppFault(rpc('UtilConnectToInteropServer: connect failed 2'), { exec: true })), 'unchanged', 'RPC reply with restart words');
  assert.equal(kind(d.classifyAppFault(rpc('Exec format error'), { exec: true })), 'unchanged');
  const missing = kind(d.classifyAppFault(rpc('spawn codex ENOENT'), { exec: true }));
  assert.equal(missing, 'stale-app-context', 'an RPC reply is never "executable missing"; ENOENT still means refresh');
  assert.equal(kind(d.classifyAppFault(Object.assign(new Error('x'), { code: 'ENOEXEC' }), { exec: true })), 'service-restart');
  assert.equal(kind(d.classifyAppFault(Object.assign(new Error('x'), { code: 'ENOENT', syscall: 'spawn' }), { exec: true })), 'app-missing');
  const restart = d.classifyAppFault(new Error('Exec format error'), { exec: true });
  assert.equal(restart.message, d.SERVICE_RESTART);
  assert.equal(d.classifyAppFault(restart), restart, 'an already classified fault stays as it is');
  const flags = { 'app-missing': 'appMissing', 'service-restart': 'serviceRestart', 'stale-app-context': 'staleAppContext' };
  for (const [code, flag] of Object.entries(flags)) assert.equal(d.appFaultCode({ [flag]: true }), code);
  assert.equal(d.appFaultCode({}), null);
  assert.match(d.APP_MISSING, /Codex 실행 파일을 찾지 못했습니다/);
});

test('a kept context that turns out stale or needs a service restart is removed so restarts do not reuse it; nothing is probed at start', async t => {
  const dir = await folder(t), file = path.join(dir, 'app-context.json');
  await writeFile(file, JSON.stringify({ version: 1, verifiedAt: 1, context: context() }), { mode: 0o600 });
  await chmod(file, 0o600);
  const d = await fresh();
  d.configureContextStore(file);
  assert.equal((await d.restoreDesktopContext({ env: noEnv })).restored, true);
  d.classifyAppFault(new Error('Java interop bug'), { exec: true });      // 분류되지 않는 오류는 보관본을 건드리지 않는다
  d.classifyAppFault(new Error('spawn codex ENOENT'), { exec: true });      // 실행 파일 없음도 연결 정보와 무관하다
  await d.settleContextStore();
  assert.equal((await stat(file)).isFile(), true, 'untouched by unrelated faults');
  assert.equal(d.desktopContextStatus().restored, true);
  d.classifyAppFault(new Error('connect ENOENT /tmp/old.sock'), { exec: true });      // 낡았다
  await d.settleContextStore();
  await assert.rejects(stat(file), 'the kept file is gone');
  assert.equal(d.desktopContextStatus().restored, false);
  const again = await fresh();
  again.configureContextStore(file);
  assert.equal((await again.restoreDesktopContext({ env: noEnv })).restored, false, 'the next start does not reuse it');
  await writeFile(file, JSON.stringify({ version: 1, verifiedAt: 1, context: context() }), { mode: 0o600 });
  await chmod(file, 0o600);
  const third = await fresh();
  third.configureContextStore(file);
  await third.restoreDesktopContext({ env: noEnv });
  third.classifyAppFault(new Error('Exec format error'), { exec: true });
  await third.settleContextStore();
  await assert.rejects(stat(file), 'a service-restart fault removes it too');
  const verified = await fresh();      // 새로 검증해 보관한 값은 restored가 아니라서 낡음 오류가 나도 지우지 않는다(다음 검증이 덮어쓴다)
  verified.configureContextStore(file);
  await verified.refreshDesktopContext(context(), { validate: async () => {}, probe: async () => ({ projects: [] }) });
  verified.classifyAppFault(new Error('connect ENOENT /tmp/old.sock'), { exec: true });
  await verified.settleContextStore();
  assert.equal((await stat(file)).isFile(), true);
});

const fixture = async t => {
  const cwd = await folder(t), store = new Store(), engine = new Engine(store, { adapters: new CliAdapters() });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const app = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write' });
  Object.assign(app, { interface: 'app', transport: 'managed', connection: 'desktop', nativeId: randomUUID(), state: 'idle' });
  store.put('sessions', app);
  return { engine, store, app };
};

test('a stale app context raises a "Codex 앱에서 context refresh" decision with a recheck button that clears once the app answers', async t => {
  const { engine, app } = await fixture(t);
  const stale = 'Codex 앱 연결 정보가 오래됐습니다. 앱 실행 컨텍스트에서 `roundtable context refresh`를 실행하세요.';
  engine.adapters.inspectExisting = async () => { throw Object.assign(new Error(stale), { staleAppContext: true }); };
  assert.equal(engine.decisions().items.some(i => i.kind === 'appcontext'), false, 'nothing is shown while the connection works');
  await assert.rejects(engine.reconnect(app.id), /context refresh/);
  const item = engine.decisions().items.find(i => i.kind === 'appcontext');
  assert.equal(item.title, 'Codex 앱에서 context refresh');
  assert.match(item.detail, /roundtable context refresh/);
  assert.deepEqual(item.options.map(o => o.id), ['recheck']);
  assert.equal(item.here, true);
  await assert.rejects(engine.answerDecision({ id: item.id, option: 'recheck' }), /context refresh/, 'still stale: the same guidance');
  assert.equal(engine.decisions().items.find(i => i.kind === 'appcontext').id, item.id, 'the card keeps its id while nothing changes');
  engine.adapters.inspectExisting = async s => ({ nativeId: s.nativeId, state: 'idle' });
  await engine.answerDecision({ id: item.id, option: 'recheck' }, { actor: PUBLIC_ACTOR });      // 읽기 전용 재확인이라 외부 주소에서도 답할 수 있다
  assert.equal(engine.decisions().items.some(i => i.kind === 'appcontext'), false, 'the card disappears once the connection works');
});

test('a service-restart fault is shown as "서비스 재시작 필요" with no button, and a refresh never clears it by itself', async t => {
  const { engine, app } = await fixture(t);
  engine.adapters.inspectExisting = async () => { throw Object.assign(new Error('서비스 재시작 필요: ...'), { serviceRestart: true }); };
  await assert.rejects(engine.reconnect(app.id), /서비스 재시작 필요/);
  const session = engine.session(app.id);
  assert.equal(session.connectionIssue.code, 'service-restart');
  const item = engine.decisions().items.find(i => i.kind === 'appcontext');
  assert.equal(item.title, '서비스 재시작 필요');
  assert.deepEqual(item.options, []);
  assert.match(item.detail, /서비스를 다시 시작하세요/);
  assert.equal(engine.store.events(0, 500).filter(e => e.kind === 'session.app_context_stale').length, 1, 'one event on the first mark');
  await assert.rejects(engine.reconnect(app.id), /서비스 재시작 필요/);
  assert.equal(engine.store.events(0, 500).filter(e => e.kind === 'session.app_context_stale').length, 1);
});

test('a delivery that ends on a service-restart fault marks the session the same way, and the item text carries no path or id', async t => {
  const sessions = [{ id: 's1', name: '앱 에이전트', connectionIssue: { code: 'stale-app-context', at: 5, message: 'x' } },
    { id: 's2', name: '다른 앱', connectionIssue: { code: 'service-restart', at: 6, message: 'y' } }, { id: 's3', name: '정상', connectionIssue: undefined }];
  const items = decisionItems({ runs: [], deliveries: [], sessions, elapsed: () => 0, now: 1 }).items;
  assert.deepEqual(items.map(i => [i.id, i.kind, i.options.length]), [['appcontext:s1:5', 'appcontext', 1], ['appcontext:s2:6', 'appcontext', 0]]);
  assert.equal(/\/tmp|\.sock|pipe|[0-9a-f]{8}-[0-9a-f]{4}/.test(JSON.stringify(items)), false);
  void t;
});

test('the server start restores the kept app context before anything uses it (a real start outside an app context)', async t => {
  const dir = await folder(t);
  await writeFile(path.join(dir, 'app-context.json'), JSON.stringify({ version: 1, verifiedAt: 7, context: context() }), { mode: 0o600 });
  await chmod(path.join(dir, 'app-context.json'), 0o600);
  const env = { ...process.env, ROUNDTABLE_DATA_DIR: dir, ROUNDTABLE_PORT: '0' };
  for (const key of ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_MCP_NODE_PATH']) delete env[key];
  const child = spawn(process.execPath, ['src/cli.js', 'serve', '--no-open'], { env, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let connection;
  for (const deadline = Date.now() + 20000; Date.now() < deadline && !connection;) {
    try {
      connection = JSON.parse(await readFile(path.join(dir, 'connection.json'), 'utf8'));
    } catch {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  assert.ok(connection, 'the server wrote its connection file');
  let state;
  for (const deadline = Date.now() + 20000; Date.now() < deadline && !state;) {
    try {
      const response = await fetch(`${connection.url}/api/state`, { headers: { Authorization: `Bearer ${connection.token}` } });
      if (response.status === 200) state = await response.json();
    } catch {}
    if (!state) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.runtimeContext.restored, true, 'the kept context was used again');
  assert.equal(state.runtimeContext.available, true);
  assert.equal(state.runtimeContext.verifiedAt, 7);
  assert.equal(JSON.stringify(state.runtimeContext).includes('codex-app-tools.sock'), false, 'no path in the state');
});

test('an app-missing fault is a button-less notice, and the public origin adds where to run the refresh', async t => {
  const sessions = [{ id: 's1', name: '앱 에이전트', connectionIssue: { code: 'app-missing', at: 3, message: 'x' } },
    { id: 's2', name: '다른 앱', connectionIssue: { code: 'stale-app-context', at: 4, message: 'y' } }];
  const local = decisionItems({ runs: [], deliveries: [], sessions, elapsed: () => 0, now: 1 }).items;
  assert.deepEqual(local.map(i => [i.id, i.title, i.options.length]),
    [['appcontext:s1:3', 'Codex 실행 파일 없음', 0], ['appcontext:s2:4', 'Codex 앱에서 context refresh', 1]]);
  assert.match(local[0].detail, /Codex 실행 파일을 찾지 못했습니다/);
  assert.doesNotMatch(local[1].detail + local[0].detail, /주관 기기에서\)/);
  const phone = decisionItems({ runs: [], deliveries: [], sessions, elapsed: () => 0, now: 1, redact: true }).items;
  assert.match(phone[1].detail, /\(Codex 앱이 있는 주관 기기에서\)$/);
  assert.deepEqual(phone[1].options.map(o => o.id), ['recheck'], 'the read-only recheck stays');
  assert.match(phone[0].detail, /\(Codex 앱이 있는 주관 기기에서\)$/, 'the app-missing notice names where to look as well');
  const stuck = [{ id: 's3', name: '앱', connectionIssue: { code: 'service-restart', at: 9, message: 'z' } }];
  const restart = decisionItems({ runs: [], deliveries: [], sessions: stuck, elapsed: () => 0, now: 1, redact: true }).items[0];
  assert.match(restart.detail, /서비스를 다시 시작하세요\. \(Codex 앱이 있는 주관 기기에서\)$/);
  assert.equal(phone[1].id, local[1].id, 'the item id does not change with the origin');
  void t;
});

test('a kept context is not deleted after a new one was written: the new write waits for the removal already running', async t => {
  const dir = await folder(t), file = path.join(dir, 'app-context.json');
  await writeFile(file, JSON.stringify({ version: 1, verifiedAt: 1, context: context() }), { mode: 0o600 });
  await chmod(file, 0o600);
  const { rm } = await import('node:fs/promises');
  const slowRemove = async (target, options) => {
    await new Promise(resolve => setTimeout(resolve, 150));      // 느린 삭제
    await rm(target, options);
  };
  const d = await fresh();
  d.configureContextStore(file, { remove: slowRemove });
  await d.restoreDesktopContext({ env: noEnv });
  d.classifyAppFault(new Error('connect ENOENT /tmp/old.sock'), { exec: true });      // 느린 삭제가 시작된다(기다리지 않는다)
  const fresher = context();
  await d.refreshDesktopContext(fresher, { validate: async () => {}, probe: async () => ({ projects: [] }) });      // 곧바로 새 값을 검증해 보관한다
  await d.settleContextStore();
  assert.equal((await stat(file)).isFile(), true, 'the freshly verified context is on disk, not removed by the older removal');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).context.CODEX_THREAD_ID, fresher.CODEX_THREAD_ID);
});
