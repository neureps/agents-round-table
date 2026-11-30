import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { desktopRuntime, desktopLaunch, desktopTool, desktopTools, desktopContextStatus, refreshDesktopContext } from '../src/agents/providers/codex-desktop.js';

// Resolution tests never connect to a pipe or create an app session.
const appEnv = { CODEX_APP_TOOLS_PIPE_PATH: 'test-only-pipe', CODEX_THREAD_ID: 'test-only-thread', CODEX_MCP_NODE_PATH: process.execPath };
async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'roundtable-codex-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const install = async (codexHome, version = '0.1.6') => {
    const script = path.join(codexHome, 'plugins/cache/openai-bundled/codex-app-tools', version, 'server.mjs');
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, '// Resolution fixture; never executed.\n');
    return script;
  };
  return { home, install };
}

test('an app environment without CODEX_HOME uses the current user default installation', async t => {
  const { home, install } = await fixture(t);
  const script = await install(path.join(home, '.codex'));
  assert.deepEqual(await desktopRuntime(appEnv, { home }), { command: process.execPath, script });
  assert.equal(Object.hasOwn(appEnv, 'CODEX_HOME'), false);
});

test('an explicit CODEX_HOME selects that installation even when the default exists', async t => {
  const { home, install } = await fixture(t);
  await install(path.join(home, '.codex'));
  const custom = path.join(home, 'custom');
  const script = await install(custom);
  assert.equal((await desktopRuntime({ ...appEnv, CODEX_HOME: custom }, { home })).script, script);
});

test('a missing explicit installation never falls back to the default installation', async t => {
  const { home, install } = await fixture(t);
  await install(path.join(home, '.codex'));
  await assert.rejects(desktopRuntime({ ...appEnv, CODEX_HOME: path.join(home, 'missing') }, { home }), /도구 패키지.*CODEX_HOME/);
});

test('having a local installation cannot substitute for the actual app connection context', async t => {
  const { home, install } = await fixture(t);
  await install(path.join(home, '.codex'));
  for (const absent of ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID']) {
    const env = { ...appEnv };
    delete env[absent];
    await assert.rejects(desktopRuntime(env, { home }), /앱 연결 정보가 없습니다/);
  }
});

test('a missing bundled tool reports recovery steps instead of a raw filesystem error', async t => {
  const { home } = await fixture(t);
  await assert.rejects(desktopRuntime(appEnv, { home }), /앱을 업데이트·재실행/);
});

test('the newest installed tool version is selected numerically', async t => {
  const { home, install } = await fixture(t);
  const codexHome = path.join(home, '.codex');
  await install(codexHome, '0.1.9');
  const script = await install(codexHome, '0.1.10');
  assert.equal((await desktopRuntime(appEnv, { home })).script, script);
});

test('Mac uses the app-provided MCP Node rather than the supervisor executable', async t => {
  const { home, install } = await fixture(t);
  await install(path.join(home, '.codex'));
  const supplied = path.join(home, 'app-provided-node');
  await writeFile(supplied, 'resolution only');
  assert.equal((await desktopRuntime({ ...appEnv, CODEX_MCP_NODE_PATH: supplied }, { home, platform: 'darwin' })).command, supplied);
  await assert.rejects(desktopLaunch({ ...appEnv, CODEX_MCP_NODE_PATH: supplied }, { home, platform: 'darwin' }), /감독기 자체도 앱 제공 Node/);
  await assert.rejects(desktopRuntime({ ...appEnv, CODEX_MCP_NODE_PATH: '' }, { home, platform: 'darwin' }), /공식 Node/);
  await assert.rejects(desktopRuntime({ ...appEnv, CODEX_MCP_NODE_PATH: path.join(home, 'missing-node') }, { home, platform: 'darwin' }), /다른 실행체.*대체하지/);
});

test('WSL keeps Windows Node for a Windows named pipe even when another Node is supplied', async t => {
  const { home, install } = await fixture(t);
  await install(path.join(home, '.codex'));
  const node = path.join(home, '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe');
  await mkdir(path.dirname(node), { recursive: true }); await writeFile(node, 'resolution only');
  const resolved = await desktopRuntime({ ...appEnv, CODEX_APP_TOOLS_PIPE_PATH: '\\\\.\\pipe\\test-only-pipe' }, { home, platform: 'linux' });
  assert.equal(resolved.command, node);
  assert.equal(resolved.script.includes('/'), false);
});

async function rpcFixture(t, mode = 'success') {
  const f = await fixture(t), codexHome = path.join(f.home, '.codex');
  const script = await f.install(codexHome), root = path.dirname(script), trace = path.join(f.home, 'trace.jsonl');
  await writeFile(script, `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const x = JSON.parse(line);
  appendFileSync(process.env.RT_FIXTURE_TRACE, JSON.stringify({ method: x.method, params: x.params, launched: process.env.RT_FIXTURE_LAUNCHED || null, deferred: process.env.CODEX_APP_TOOLS_DEFERRED || null })+'\\n');
  if (x.method === 'notifications/initialized') { initialized = true; continue; }
  const send = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: x.id, result })+'\\n');
  if (x.method === 'initialize') { send({ protocolVersion: '2024-11-05', serverInfo: { name: 'fixture', version: '1' } }); continue; }
  if (!initialized) throw new Error('client omitted initialized');
  if (process.env.RT_FIXTURE_MODE === 'rpc-error') { process.stdout.write(JSON.stringify({ id: x.id, error: { code: -32603, message: 'Codex app tools pipe closed' } })+'\\n'); continue; }
  if (process.env.RT_FIXTURE_MODE === 'stdout-close') { process.stdout.end(); continue; }
  if (process.env.RT_FIXTURE_MODE === 'timeout') continue;
  process.stderr.write('Authorization: Bearer FIXTURE_SECRET_DO_NOT_LOG\\n');
  if (x.method === 'tools/list') { send({ tools: [{ name: 'read_thread' }] }); continue; }
  send({ content: [{ type: 'text', text: JSON.stringify({ nativeId: x.params.arguments.threadId, received: true }) }] });
}
`);
  const env = { ...process.env, ...appEnv, CODEX_HOME: codexHome, RT_FIXTURE_TRACE: trace, RT_FIXTURE_MODE: mode };
  return { ...f, env, root, script, trace };
}

test('Mac follows the official manifest launcher/cwd and cannot replace the caller context', async t => {
  const f = await rpcFixture(t);
  const launcher = path.join(f.root, 'scripts/launch_codex_app_tools_mcp');
  await mkdir(path.dirname(launcher));
  await writeFile(launcher, '#!/bin/sh\nexport RT_FIXTURE_LAUNCHED=yes\nexec "$CODEX_MCP_NODE_PATH" "$@"\n', { mode: 0o755 });
  await writeFile(path.join(f.root, '.mcp.json'), JSON.stringify({ mcpServers: { codex_app: { command: './scripts/launch_codex_app_tools_mcp', args: ['./server.mjs'], cwd: '.', env: { CODEX_APP_TOOLS_DEFERRED: '0', CODEX_THREAD_ID: 'wrong-caller', CODEX_APP_TOOLS_PIPE_PATH: 'wrong-pipe' } } } }));
  const launch = await desktopLaunch(f.env, { platform: 'darwin' });
  assert.equal(launch.command, launcher); assert.equal(launch.cwd, f.root);
  assert.equal(launch.env.CODEX_THREAD_ID, appEnv.CODEX_THREAD_ID);
  assert.equal(launch.env.CODEX_APP_TOOLS_PIPE_PATH, appEnv.CODEX_APP_TOOLS_PIPE_PATH);
  if (process.platform === 'win32') return; // The actual POSIX launcher is exercised on Mac/Linux.
  const result = await desktopTool('read_thread', { threadId: 'fixture-target' }, { env: f.env, platform: 'darwin' });
  assert.equal(result.nativeId, 'fixture-target');
  const trace = (await import('node:fs/promises')).readFile;
  const calls = (await trace(f.trace, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(x => x.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.equal(calls[2].launched, 'yes'); assert.equal(calls[2].deferred, '0');
  assert.equal(calls[2].params._meta.threadId, appEnv.CODEX_THREAD_ID);
  assert.equal(calls[2].params.arguments.threadId, 'fixture-target');
});

test('desktop dispatch guard runs after MCP initialization before tools/call',async t=>{
  const f=await rpcFixture(t);let checks=0;
  await assert.rejects(desktopTool('send_message_to_thread',{threadId:'fixture-target',prompt:'synthetic'},
    {env:f.env,platform:'linux',beforeDispatch:()=>{checks++;throw Error('changed');}}),/changed/);
  const {readFile}=await import('node:fs/promises'),calls=(await readFile(f.trace,'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(checks,1);assert.equal(calls.filter(c=>c.method==='tools/call').length,0);
});

test('Mac rejects an outside launcher and extra caller impersonation arguments', async t => {
  const f = await rpcFixture(t);
  for (const config of [
    { command: '../launch_codex_app_tools_mcp', args: ['./server.mjs'], cwd: '.' },
    { command: './scripts/launch_codex_app_tools_mcp', args: ['./server.mjs', '--interaction-client-id', 'wrong-caller'], cwd: '.' }
  ]) {
    await writeFile(path.join(f.root, '.mcp.json'), JSON.stringify({ mcpServers: { codex_app: config } }));
    await assert.rejects(desktopLaunch(f.env, { platform: 'darwin' }), /패키지 밖|임의 caller/);
  }
});

test('a host RPC rejection is stage-specific, never retransmitted, and not reported as child exit', async t => {
  const f = await rpcFixture(t, 'rpc-error'), events = [];
  await assert.rejects(desktopTool('read_thread', { threadId: 'fixture-target' }, { env: f.env, platform: 'linux', onDiagnostic: e => events.push(e) }), e => {
    assert.equal(e.stage, 'desktop/tools/call'); assert.equal(e.transportFailure, 'rpc'); assert.equal(e.rpcCode, -32603); return true;
  });
  const { readFile } = await import('node:fs/promises');
  const calls = (await readFile(f.trace, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(x => x.method === 'tools/call').length, 1);
  assert.equal(events.find(e => e.phase === 'rpc.response' && e.code === -32603).method, 'tools/call');
  assert.ok(events.findIndex(e => e.phase === 'client.shutdown') < events.findIndex(e => e.phase === 'child.exit'));
});

test('a failure to start the app tool is classified at the exec stage: shell-connection errors need a restart, no executable is app-missing', async t => {
  const f = await rpcFixture(t, 'rpc-error');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const failing = error => () => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, pid: 1 });
    setImmediate(() => child.emit('error', error));
    return child;
  };
  const options = spawnProcess => ({ env: f.env, platform: 'linux', spawnProcess, timeoutMs: 2000 });
  const run = spawnProcess => desktopTool('read_thread', { threadId: 'fixture-target' }, options(spawnProcess)).catch(e => e);
  const attempt = error => run(failing(error));
  const restart = await attempt(Object.assign(new Error('spawn node.exe Exec format error'), { code: 'ENOEXEC' }));
  assert.equal(restart.serviceRestart, true);
  assert.equal(restart.staleAppContext, undefined);
  const missing = await attempt(Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT', syscall: 'spawn' }));
  assert.equal(missing.appMissing, true);
  const exits = text => () => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, pid: 1 });
    setImmediate(() => {
      child.stderr.write(text);
      setTimeout(() => child.emit('exit', 1, null), 20);
    });
    return child;
  };
  const exited = text => run(exits(text));
  const early = await exited('UtilConnectToInteropServer: connect failed 2\n');
  assert.equal(early.serviceRestart, true, 'a tool that exits at once with the shell-connection error on stderr needs a service restart');
  assert.equal(early.message.includes('Interop'), false, 'the stderr text never reaches the message');
  const other = await exited('Java interop bug in the tool\n');
  assert.equal(other.serviceRestart, undefined, 'a loose "interop" word on stderr is not enough');
  const plain = await attempt(new Error('spawn denied'));
  assert.equal(plain.appMissing || plain.serviceRestart || plain.staleAppContext, undefined, 'other start failures are left alone');
  assert.equal(JSON.stringify([restart.message, missing.message, plain.message]).includes('Exec format'), false, 'the original text never reaches the message');
});

test('stderr and caller/target/credential values never enter phase diagnostics', async t => {
  const f = await rpcFixture(t), events = [];
  assert.equal((await desktopTools({ env: f.env, platform: 'linux', onDiagnostic: e => events.push(e) })).length, 1);
  assert.ok(events.some(e => e.phase === 'stderr' && e.bytes > 0));
  const serialized = JSON.stringify(events);
  for (const value of ['FIXTURE_SECRET_DO_NOT_LOG', appEnv.CODEX_THREAD_ID, appEnv.CODEX_APP_TOOLS_PIPE_PATH, f.root, 'arguments', '_meta']) assert.ok(!serialized.includes(value));
});

test('stdout closure and response timeout reject without resending a mutation', async t => {
  for (const mode of ['stdout-close', 'timeout']) {
    const f = await rpcFixture(t, mode);
    await assert.rejects(desktopTool('send_message_to_thread', { threadId: 'fixture-target', prompt: 'fixture-only' }, { env: f.env, platform: 'linux', timeoutMs: 1000 }), e => {
      assert.equal(e.stage, 'desktop/tools/call'); assert.equal(e.transportFailure, mode === 'timeout' ? 'timeout' : 'stdout'); return true;
    });
    const { readFile } = await import('node:fs/promises');
    const calls = (await readFile(f.trace, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(calls.filter(x => x.method === 'tools/call').length, 1);
  }
});


test('fresh app context is committed only after official-launch validation and a read-only probe; fields never reflect back',async()=>{
  const context={CODEX_APP_TOOLS_PIPE_PATH:'/private/test-current-app.pipe',CODEX_THREAD_ID:'11111111-1111-4111-8111-111111111111',CODEX_MCP_NODE_PATH:'/provided/test-node'};
  let validations=0,probes=0;const before=desktopContextStatus();
  const options={validate:async env=>{validations++;assert.equal(env.CODEX_APP_TOOLS_PIPE_PATH,context.CODEX_APP_TOOLS_PIPE_PATH);},probe:async env=>{probes++;assert.equal(env.CODEX_THREAD_ID,context.CODEX_THREAD_ID);return{projects:[]};}};
  const result=await refreshDesktopContext(context,options);assert.equal(result.generation,before.generation+1);assert.equal(validations,1);assert.equal(probes,1);
  assert.ok(!JSON.stringify(result).includes(context.CODEX_APP_TOOLS_PIPE_PATH));assert.ok(!JSON.stringify(result).includes(context.CODEX_THREAD_ID));
  await assert.rejects(refreshDesktopContext({...context,CODEX_APP_TOOLS_PIPE_PATH:'/private/test-rejected-app.pipe'},{...options,probe:async()=>{throw new Error('secret connection details must not be reflected');}}),/기존 연결을 유지/);
  assert.equal(desktopContextStatus().generation,result.generation);
  await assert.rejects(refreshDesktopContext({...context,HOME:'/other-user'},options),/항목만/);
  await assert.rejects(refreshDesktopContext({...context,CODEX_HOME:'/other-codex-profile'},options),/프로필/);
});
