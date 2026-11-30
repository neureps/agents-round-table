import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readdir, access, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { check, uuid, Fault } from '../../core/util.js';
import { diagnosticMessage } from '../../core/diagnostics.js';
import { readPrivateFile, writePrivateFile } from '../../core/private-files.js';
import { VERSION } from '../../core/version.js';
import { boundReply, deliveryMarker, englishRequest, markerInstruction } from './binding.js';
import { m, setMsg, isMsg } from '../../../public/i18n/index.js';

const failure = msg => Object.assign(new Error(String(msg)), { msg });

// 앱 도구 연결 파이프가 사라진 오류(ENOENT)는 앱을 다시 시작해 실행 컨텍스트가 바뀐 경우다. 자동 갱신하지 않고 사용자가 갱신하도록 안내한다.
export const STALE_APP_CONTEXT_MSG = m('srvagents.codexApp.staleContext');
export const STALE_APP_CONTEXT = String(STALE_APP_CONTEXT_MSG);
// 셸 세션에 묶인 값(WSL의 interop 소켓 WSL_INTEROP 등)이 낡으면 앱이 준 연결 정보를 새로 줘도(refresh) 고쳐지지 않는다: 서비스를 다시 시작해야 한다.
// 앱 도구 파이프가 사라진 오류(ENOENT)와 구분한다.
export const SERVICE_RESTART_MSG = m('srvagents.codexApp.serviceRestart');
export const SERVICE_RESTART = String(SERVICE_RESTART_MSG);
// 단독 "interop"·"vsock"·"binfmt"은 넓어서 뺐다(파일 이름이나 앱 도구 결과 문구에도 나온다). 이 이름들이 곧 서비스 재시작이 필요한 셸 연결 오류다.
const INTEROP_FAULT = /\bWSL_INTEROP\b|UtilConnectToInteropServer|UtilBindVsockAnyPort|UtilAcceptVsock|Exec format error/;
export const isServiceRestartFault = error => error?.serviceRestart === true || error?.code === 'ENOEXEC' || INTEROP_FAULT.test(String(error?.message || ''));
export const APP_MISSING_MSG = m('srvagents.codexApp.missing');
export const APP_MISSING = String(APP_MISSING_MSG);
// 같은 오류를 어느 단계에서 만났는지에 따라 본다. exec=true는 실행 파일을 띄우거나 앱 도구에 연결하는 단계의 오류이고, 앱 도구가 돌려준 결과 문구(본문)에는 exec를 주지 않는다.
// - 서비스 재시작 필요(셸 연결이 낡음): exec 단계의 오류만 메시지로 판정한다.
// - 실행 파일 없음("spawn codex ENOENT"): 새 연결 정보로 고쳐지지 않으므로 refresh와 구분해 안내만 한다(app-missing).
// - 그 밖의 ENOENT(파이프가 사라짐 등)는 앱을 다시 시작해 연결 정보가 낡은 경우라 refresh로 고친다.
// 다시 쓴 보관본이 낡았음이 드러나면(refresh가 필요하거나 서비스 재시작이 필요) 보관 파일을 지워 재시작할 때마다 같은 낡은 값을 쓰지 않게 한다.
// 시작 때 앱을 부르지 않는 규칙은 그대로다(확인은 실제로 쓸 때 실패하는 것으로 한다).
let forgetting = Promise.resolve(), removeFile = rm;
export const settleContextStore = () => forgetting;      // 시험용: 보관 파일 삭제가 끝나기를 기다린다
function forgetRestoredContext() {
  if (!contextRestored || !contextFile) return;
  contextRestored = false;
  forgetting = Promise.resolve(removeFile(contextFile, { force: true })).catch(() => {});
}
const staleContext = (error, { exec = false } = {}) => {
  const classified = classifyNow(error, { exec });
  if (classified !== error && (classified.staleAppContext || classified.serviceRestart)) forgetRestoredContext();
  return classified;
};
const classifyNow = (error, { exec = false } = {}) => {
  if (error?.staleAppContext || error?.serviceRestart || error?.appMissing) return error;
  const message = String(error?.message || '');
  const rpc = error?.rpcCode !== undefined;      // 앱 도구가 보낸 RPC 오류 응답은 실행 단계 오류가 아니다(ENOENT → refresh 판정만 그대로)
  if (exec && !rpc && (error?.spawnKind === 'interop' || isServiceRestartFault(error))) {
    return Object.assign(new Fault(SERVICE_RESTART_MSG, 409), { stage: error.stage, serviceRestart: true });
  }
  if (exec && !rpc && (error?.spawnKind === 'missing' || (error?.syscall === 'spawn' && error?.code === 'ENOENT') || /^spawn \S+ ENOENT/.test(message))) {
    return Object.assign(new Fault(APP_MISSING_MSG, 409), { stage: error.stage, appMissing: true });
  }
  if (!/ENOENT/.test(message)) return error;
  return Object.assign(new Fault(STALE_APP_CONTEXT_MSG, 409), { stage: error.stage, staleAppContext: true });
};
export const classifyAppFault = staleContext;      // 시험이 분류 결과를 직접 본다
// 연결 문제 코드(세션의 connectionIssue.code): 분류된 오류나 전달 결과의 표시를 한 곳에서 읽는다.
export const appFaultCode = fault => (fault?.appMissing ? 'app-missing'
  : fault?.serviceRestart ? 'service-restart' : fault?.staleAppContext ? 'stale-app-context' : null);
const FAULT_FLAG = { 'app-missing': 'appMissing', 'service-restart': 'serviceRestart', 'stale-app-context': 'staleAppContext' };
const faultFlags = code => (code ? { [FAULT_FLAG[code]]: true } : {});
const guarded = tool => async (...args) => {
  try {
    return await tool(...args);
  } catch (error) {
    throw staleContext(error);
  }
};
export const desktopContextKeys = Object.freeze(['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_MCP_NODE_PATH', 'CODEX_HOME']);
let refreshedContext = null, contextGeneration = 0, contextVerifiedAt = null, contextRefreshing = false;
let contextFile = null, contextRestored = false, contextSaveError = null;
function desktopEnvironment() { return refreshedContext ? { ...process.env, ...refreshedContext } : process.env; }
export function desktopContextStatus() {
  return {
    canRefresh: true,
    available: Boolean(desktopEnvironment().CODEX_APP_TOOLS_PIPE_PATH && desktopEnvironment().CODEX_THREAD_ID),
    generation: contextGeneration,
    verifiedAt: contextVerifiedAt,
    restored: contextRestored,      // 서버를 다시 시작하며 디스크에 보관한 앱 연결 정보를 다시 썼다
    saveError: contextSaveError      // 'permission'|'save-failed'|null: 보관하지 못한 이유(경로·값은 담지 않는다)
  };
}
// 앱이 준 연결 항목의 모양 검사(갱신 요청과 디스크에서 읽은 값이 같은 규칙을 쓴다). 값은 로그·진단에 쓰지 않는다.
function checkContextInput(input) {
  check(input && Object.keys(input).every(key => desktopContextKeys.includes(key)), m('srvagents.codexApp.contextKeys'));
  check(
    typeof input.CODEX_APP_TOOLS_PIPE_PATH === 'string'
      && input.CODEX_APP_TOOLS_PIPE_PATH.length <= 4096
      && (path.isAbsolute(input.CODEX_APP_TOOLS_PIPE_PATH) || input.CODEX_APP_TOOLS_PIPE_PATH.startsWith('\\\\.\\pipe\\')),
    m('srvagents.codexApp.contextPath')
  );
  check(uuid(input.CODEX_THREAD_ID), m('srvagents.codexApp.contextThread'));
  for (const key of desktopContextKeys)
    if (input[key] !== undefined) check(typeof input[key] === 'string' && input[key].length <= 4096 && !/[\r\n\0]/.test(input[key]), m('srvagents.codexApp.contextValue'));
  const initialHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  check(path.resolve(input.CODEX_HOME || initialHome) === path.resolve(initialHome), m('srvagents.codexApp.otherProfile'), 409);
}
const saveFault = error => (error?.status === 403 || ['EACCES', 'EPERM'].includes(error?.code) ? 'permission' : 'save-failed');
// 검증에 성공한 연결 정보를 데이터 폴더에 0600으로 보관한다(실패해도 메모리의 연결은 그대로 쓴다).
export function configureContextStore(file, { remove = rm } = {}) {      // remove: 시험이 삭제를 늦춰 경합을 만들 수 있게 한다
  contextFile = file;
  removeFile = remove;
}
async function saveContext() {
  await forgetting;      // 낡은 보관본을 지우는 작업이 끝난 뒤에 새로 쓴다(지우기와 쓰기가 겹쳐 새 파일이 지워지지 않게)
  if (!contextFile || !refreshedContext) return;
  try {
    await writePrivateFile(contextFile, { version: 1, verifiedAt: contextVerifiedAt, context: refreshedContext });
    contextSaveError = null;
  } catch (error) {
    contextSaveError = saveFault(error);
  }
}
// 서버를 시작할 때 한 번: 이 서버가 앱 실행 컨텍스트 밖에서 시작됐고(환경에 앱 연결 정보가 없음) 보관한 정보의 모양과 권한이 맞으면 다시 쓴다.
// 앱 안에서 시작했다면 환경의 값이 새것이므로 보관한 값은 쓰지 않는다. 읽기 전용 확인(앱 호출)은 하지 않는다: 낡았다면 실제로 쓸 때 실패하고 결정함이 알린다.
export async function restoreDesktopContext({ env = process.env } = {}) {
  contextRestored = false;
  if (!contextFile || env.CODEX_APP_TOOLS_PIPE_PATH || env.CODEX_THREAD_ID) return desktopContextStatus();
  try {
    const saved = JSON.parse((await readPrivateFile(contextFile)).text);
    check(saved?.version === 1 && saved.context && typeof saved.context === 'object', m('srvagents.codexApp.savedShape'));
    checkContextInput(saved.context);
    refreshedContext = Object.fromEntries(desktopContextKeys.filter(key => saved.context[key] !== undefined).map(key => [key, saved.context[key]]));
    contextVerifiedAt = Number.isFinite(saved.verifiedAt) ? saved.verifiedAt : null;
    contextRestored = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') contextSaveError = saveFault(error);
  }
  return desktopContextStatus();
}
export async function refreshDesktopContext(input, { validate = desktopLaunch, probe = env => desktopTool('list_projects', {}, { env }) } = {}) {
  check(!contextRefreshing, m('srvagents.codexApp.refreshing'), 409);
  checkContextInput(input);
  const next = { ...process.env, ...input };
  contextRefreshing = true;
  try {
    await validate(next);
    const observed = await probe(next);
    check(Array.isArray(observed?.projects), m('srvagents.codexApp.probeFailed'), 502);
    refreshedContext = Object.fromEntries(desktopContextKeys.filter(key => next[key] !== undefined).map(key => [key, next[key]]));
    contextGeneration++;
    contextVerifiedAt = Date.now();
    contextRestored = false;
    await saveContext();
    return desktopContextStatus();
  } catch {
    throw failure(m('srvagents.codexApp.refreshFailed'));
  }
  finally {
    contextRefreshing = false;
  }
}

function windowsPath(value) { return value.replace(/^\/mnt\/([a-z])\//, (_, drive) => `${drive.toUpperCase()}:\\`).replaceAll('/', '\\'); }
export async function desktopRuntime(env = process.env, { home = os.homedir(), platform = process.platform } = {}) {
  check(
    env.CODEX_APP_TOOLS_PIPE_PATH && env.CODEX_THREAD_ID,
    m('srvagents.codexApp.noContext')
  );
  // CODEX_HOME is optional in Codex; do not mistake its absence for a missing app connection.
  // Only use this user's default home. An explicit override must never fall back elsewhere.
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const root = path.join(codexHome, 'plugins', 'cache', 'openai-bundled', 'codex-app-tools');
  let script;
  try {
    const versions = (await readdir(root)).sort((a,b) => b.localeCompare(a, undefined, { numeric: true }));
    script = path.join(root, versions[0] || '', 'server.mjs');
    await access(script);
  } catch {
    throw failure(m('srvagents.codexApp.noPackage'));
  }
  const windows = platform === 'linux' && env.CODEX_APP_TOOLS_PIPE_PATH.startsWith('\\\\.\\pipe\\');
  check(platform !== 'darwin' || env.CODEX_MCP_NODE_PATH?.trim(), m('srvagents.codexApp.noNodeInfo'));
  // The macOS app checks the connecting process identity. The supervisor's Node
  // can be ad-hoc signed even when the app-provided MCP Node is signed by OpenAI.
  // Preserve the already verified Windows Node route for WSL named pipes.
  const command = windows
    ? path.join(path.dirname(codexHome), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe')
    : env.CODEX_MCP_NODE_PATH
    || process.execPath;
  try {
    await access(command);
  }
  catch {
    throw failure(m('srvagents.codexApp.nodeUnreadable'));
  }
  return { command, script: windows ? windowsPath(script) : script };
}
export async function desktopLaunch(env = process.env, options = {}) {
  const runtime = await desktopRuntime(env, options);
  if ((options.platform || process.platform) !== 'darwin') return { ...runtime, args: [runtime.script], env, kind: 'direct-native-node' };
  check(
    await realpath(process.execPath) === await realpath(runtime.command),
    m('srvagents.codexApp.appNodeRequired')
  );
  const root = path.dirname(runtime.script);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(root, '.mcp.json'), 'utf8')).mcpServers?.codex_app;
  }
  catch {
    throw failure(m('srvagents.codexApp.noManifest'));
  }
  check(manifest && typeof manifest.command === 'string' && Array.isArray(manifest.args), m('srvagents.codexApp.badManifest'));
  const cwd = path.resolve(root, manifest.cwd || '.');
  const command = path.resolve(cwd, manifest.command);
  const relative = path.relative(root, command);
  check(
    cwd === root && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && path.basename(command) === 'launch_codex_app_tools_mcp',
    m('srvagents.codexApp.outsideLauncher')
  );
  check(
    manifest.args.length === 1 && typeof manifest.args[0] === 'string' && path.resolve(cwd, manifest.args[0]) === runtime.script,
    m('srvagents.codexApp.argsChanged')
  );
  await access(command);
  return { command, args: manifest.args, cwd, kind: 'mac-official-launcher', env: { ...env, ...manifest.env,
    // A package manifest must not replace the calling conversation or its pipe.
    CODEX_APP_TOOLS_PIPE_PATH: env.CODEX_APP_TOOLS_PIPE_PATH, CODEX_THREAD_ID: env.CODEX_THREAD_ID,
    CODEX_SESSION_ID: env.CODEX_SESSION_ID, CODEX_MCP_NODE_PATH: runtime.command } };
}

async function mcpRequest(method, params, { env = process.env, spawnProcess = spawn, onDiagnostic = () => {}, timeoutMs = 30000, beforeDispatch = null, ...runtimeOptions } = {}) {
  const began = performance.now();
  const diagnostic = (phase, details = {}) => {
    try {
      onDiagnostic({ phase, elapsedMs: Math.round(performance.now() - began), ...details });
    } catch {}
  };
  const launch = await desktopLaunch(env, runtimeOptions);
  diagnostic('spawn', { launchKind: launch.kind });
  const child = spawnProcess(
    launch.command,
    launch.args,
    { ...(launch.cwd ? { cwd: launch.cwd } : {}), env: launch.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  );
  let sequence = 0, stderrBytes = 0;
  const pending = new Map();
  const fault = (message, stage, kind, code, extra = {}) => Object.assign(
    new Error(diagnosticMessage(String(message))),
    isMsg(message) ? { msg: message } : {},
    { stage: `desktop/${stage}`, transportFailure: kind, ...(code !== undefined ? { rpcCode: code } : {}), ...extra }
  );
  const fail = (message, kind, extra) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(fault(message, p.method, kind, undefined, extra));
    }
    pending.clear();
  };
  // 실행 실패의 종류만 표시로 남긴다(원문·stderr 내용은 오류나 진단에 싣지 않는다): interop = 셸 연결이 낡아 서비스 재시작이 필요한 오류, missing = 실행 파일 없음.
  // 종료 판정의 실제 조건: 도구가 응답을 받기 전에 종료했고(그 시점은 묻지 않는다) stderr 마지막 2000자에 위 이름이 있으면 interop으로 본다. 시간 조건은 없다.
  let stderrTail = '';
  child.on('error', error => {
    diagnostic('child.error');
    const spawnKind = error?.code === 'ENOEXEC' || INTEROP_FAULT.test(String(error?.message || '')) ? 'interop'
      : error?.syscall === 'spawn' && error?.code === 'ENOENT' ? 'missing' : undefined;
    fail(m('srvagents.codexApp.spawnFailed'), 'spawn', spawnKind ? { spawnKind } : undefined);
  });
  child.on('exit', (code, signal) => {
    diagnostic('child.exit', { code, signal, stderrBytes });
    fail(m('srvagents.codexApp.childExit'), 'child-exit', INTEROP_FAULT.test(stderrTail) ? { spawnKind: 'interop' } : undefined);
  });
  child.stdin.on('error', error => {
    diagnostic('stdin.error', { code: error.code });
    fail(m('srvagents.codexApp.stdinClosed'), 'stdin');
  });
  child.stdout.on('end', () => {
    diagnostic('stdout.end');
    fail(m('srvagents.codexApp.stdoutClosed'), 'stdout');
  });
  child.stderr.on('data', chunk => {
    stderrBytes += chunk.length;
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);      // 종류 판정에만 쓰고 어디에도 기록하지 않는다
    diagnostic('stderr', { bytes: chunk.length });
  });
  createInterface({ input: child.stdout }).on('line', line => {
    let x;
    try {
      x=JSON.parse(line);
    } catch {
      diagnostic('stdout.non-json', { bytes: Buffer.byteLength(line) });
      return;
    }
    const p = pending.get(x.id);
    if (!p) return;
    pending.delete(x.id);
    clearTimeout(p.timer);
    diagnostic('rpc.response', { method: p.method, ...(x.error ? { code: x.error.code } : { ok: true }) });
    x.error ? p.reject(fault(x.error.message || m('srvagents.codexApp.requestFailed'), p.method, 'rpc', x.error.code)) : p.resolve(x.result);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    diagnostic('rpc.send', { method });
    const timer = setTimeout(
      () => {
        pending.delete(id);
        diagnostic('rpc.timeout', { method });
        reject(fault(m('srvagents.codexApp.timeout'), method, 'timeout'));
      },
      timeoutMs
    );
    pending.set(id, { resolve, reject, timer, method });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    const initialized = await rpc(
      'initialize',
      { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agent-roundtable', version: VERSION } }
    );
    diagnostic('initialize.accepted', { protocolVersion: initialized.protocolVersion });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    diagnostic('initialized.sent');
    beforeDispatch?.();
    return await rpc(method, params);
  } finally {
    diagnostic('client.shutdown');
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export async function desktopTools(options = {}) {
  const result = await mcpRequest('tools/list', {}, { ...options, env: options.env || desktopEnvironment() });
  check(Array.isArray(result.tools), m('srvagents.codexApp.toolList'));
  return result.tools;
}
export async function desktopTool(name, args = {}, options = {}) {
  check(['list_projects', 'create_thread', 'read_thread', 'send_message_to_thread'].includes(name), m('srvagents.codexApp.unsupportedAction'));
  const env = options.env || desktopEnvironment();
  let result;
  const params = { name, arguments: args, _meta: { 'codex/thread_id': env.CODEX_THREAD_ID, threadId: env.CODEX_THREAD_ID } };
  try {
    result = await mcpRequest('tools/call', params, { ...options, env });
  }
  catch (error) {
    throw staleContext(error, { exec: true });
  }
  try {
    const body=result.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n')||'';
    check(!result.isError,diagnosticMessage(body)||m('srvagents.codexApp.actionFailed'));
    return JSON.parse(body);
  } catch (error) {
    const stale = staleContext(error);
  stale.stage ||= 'desktop/tools/call';
  throw stale;
  }
}
export async function desktopProject(cwd) {
  const {projects}=await desktopTool('list_projects');
  const same=projects.filter(p=>p.hostId==='local'&&p.path===cwd);
  const project=same.find(p=>p.label===path.basename(cwd))||same[0];
  check(project, m('srvagents.codexApp.addProject'));
  return project;
}

// ---- Codex 앱(기존 데스크톱 연결) 세션: 상태 확인·생성·회신 복구·발송. 예전 codex-app.js에서 합쳤다. ----
export async function probeCodexApp({ tool = desktopTool } = {}) {
  tool = guarded(tool);
  try {
    await tool('list_projects');
  }
  catch (error) {
    if (error.message.includes('Codex app tools pipe closed')) {
      const msg = m('srvagents.codexApp.pipeClosed');
      throw Object.assign(new Error(String(msg), { cause: error }), { msg, stage: error.stage, transportFailure: error.transportFailure });
    }
    throw error;
  }
  return setMsg({ connected: true, reason: null }, 'reason', m('srvagents.codexApp.connected'));
}
export async function inspectCodexApp(session, { tool = desktopTool, verifyBinding = false, requireCwd = false } = {}) {
  tool = guarded(tool);
  const snapshot = await tool('read_thread', { threadId: session.nativeId, hostId: session.appHostId || 'local', turnLimit: 1, maxOutputCharsPerItem: 1000 });
  check(snapshot.thread?.id === session.nativeId, m('srvagents.codexApp.wrongRecoveryTarget'));
  check(!snapshot.thread.cwd || snapshot.thread.cwd === session.cwd, m('srvagents.codexApp.folderDiffers'));
  check(!requireCwd || snapshot.thread.cwd === session.cwd, m('srvagents.codexApp.folderUnknown'));
  check(!verifyBinding || (snapshot.thread.cwd === session.cwd && snapshot.thread.hostId === 'local'), m('srvagents.codexApp.bindingUnknown'));
  const state = snapshot.thread.status?.type;
  check(['idle', 'notLoaded', 'active'].includes(state), m('srvagents.codexApp.stateUnknown'));
  return {
    nativeId: session.nativeId,
    state: state === 'active' ? 'working' : 'idle',
    ...(requireCwd ? { cwd: snapshot.thread.cwd, appHostId: snapshot.thread.hostId || session.appHostId || 'local' } : {})
  };
}
export async function createCodexApp(session) {
  const project = await desktopProject(session.cwd);
  const created = await desktopTool('create_thread', {
    title: session.name,
    target: { type: 'project', projectId: project.projectId, environment: { type: 'local' } },
    prompt: englishRequest(session) ? `This is a new session the user created in the Roundtable web app.\nName: ${session.name}\nRole: ${session.role}\nRole description: ${session.instructions || 'none'}\nWork folder: ${session.cwd}\nRequest scope: `
      + `${session.mode}. ${session.mode === 'read-only' ? 'Do not edit files.' : 'Work only within the selected project.'}\nFor now, only get ready.\n`
      + `Without running tools, reading or editing files, doing git operations, creating subagents or sending messages to other chats, answer in one sentence that you are ready and stop. Do no work until a follow-up request arrives.`
      : `사용자가 Roundtable 웹에서 만든 새 세션입니다.\n이름: ${session.name}\n역할: ${session.role}\n역할 설명: ${session.instructions || '없음'}\n작업 폴더: ${session.cwd}\n요청 범위: `
      + `${session.mode}. ${session.mode === 'read-only' ? '파일을 수정하지 마세요.' : '선택한 프로젝트 범위에서만 작업하세요.'}\n지금은 준비만 합니다. `
      + `도구 실행, 파일 읽기·수정, git 작업, 하위 에이전트 생성, 다른 채팅으로 메시지 전송 없이 준비됐다고 한 문장으로 답하고 종료하세요. 후속 요청이 오기 전에는 작업하지 마세요.`
  });
  check(created.threadId && created.hostId === 'local', m('srvagents.codexApp.creationUnknown'));
  return {
    nativeId: created.threadId,
    appProjectId: project.projectId,
    appHostId: created.hostId,
    appUrl: `codex://threads/${created.threadId}`,
    state: 'prepared'
  };
}
function matchingReply(snapshot, session, delivery, previousTurn) {
  check(!snapshot.thread?.id || snapshot.thread.id === session.nativeId, m('srvagents.codexApp.wrongReplyTarget'));
  for (const turn of snapshot.turns || []) {
    if (turn.id === previousTurn || turn.status !== 'completed') continue;
    // A turn may also contain intermediate questions marked as final_answer.
    // Bind an individual final message to the delivery, never the concatenated turn.
    const message = [...turn.items].reverse().find(i => i.type === 'agentMessage' && i.phase !== 'commentary' && boundReply(i.text, delivery) !== null);
    if (!message) continue;
    check(message.text.length < 20000, m('srvagents.codexApp.replyTooLong'));
    const result = boundReply(message.text, delivery);
    check(result, m('srvagents.codexApp.replyEmpty'));
    const question = turn.items.find(
      i => ['mcpToolCall', 'functionCall', 'toolCall'].includes(i.type)
        && /(?:^|__)(?:request_user_input_async|AskUserQuestion)$/.test(i.tool || i.name || '')
        && i.status === 'completed'
    );
    return {
      status: 'succeeded',
      nativeId: session.nativeId,
      remoteTurnId: turn.id,
      result,
      authSource: 'chatgpt-app',
      ...(
        delivery.kind === 'decision'
          ? {
            userNotification: { channel: 'coordinator_question', status: question ? 'requested' : 'unverified', ...(question ? { callId: question.id } : {}) }
          }
          : {}
      )
    };
  }
  return null;
}

export async function recoverCodexAppReply(session, delivery, { tool = desktopTool } = {}) {
  tool = guarded(tool);
  let cursor;
  for (let page = 0; page < 5; page++) {
    const snapshot = await tool(
      'read_thread',
      { threadId: session.nativeId, hostId: session.appHostId || 'local', turnLimit: 10, maxOutputCharsPerItem: 20000, ...(cursor ? { cursor } : {}) }
    );
    const reply = matchingReply(snapshot, session, delivery);
    if (reply) return reply;
    cursor = snapshot.page?.nextCursor;
    if (!cursor) break;
  }
  throw failure(m('srvagents.codexApp.noReply'));
}

export async function deliverCodexApp(session, delivery,
{ signal, timeoutMs = 120000, goalRemaining, tool = desktopTool, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), beforeDispatch = null } = {}) {
  tool = guarded(tool);
  let sent = false, fault = null;      // fault: 마지막 조회 실패의 연결 문제 코드(조회가 다시 성공하면 지운다)
  const deadline = goalRemaining ? Infinity : now() + timeoutMs;
  const liveDeadline=()=>Math.min(deadline,goalRemaining ? now()+goalRemaining() : Infinity);
  const marker = deliveryMarker(delivery);
  const read = () => tool('read_thread', { threadId: session.nativeId, hostId: session.appHostId || 'local', turnLimit: 1, maxOutputCharsPerItem: 20000 });
  try {
    let snapshot = await read();
    while (snapshot.thread.status?.type === 'active' && now() < liveDeadline()) {
      check(!signal?.aborted, m('srvagents.deliver.cancelled'));
      await sleep(1500);
      snapshot = await read();
    }
    check(snapshot.thread.status?.type === 'idle' || snapshot.thread.status?.type === 'notLoaded', m('srvagents.codexApp.busy'));
    const previous = snapshot.turns?.[0]?.id;
    check(!signal?.aborted, m('srvagents.deliver.cancelled'));
    check(now() < liveDeadline(), m('srvagents.codexApp.goalTimeLimit'));
    // After dispatch begins an RPC timeout does not prove that delivery failed.
    if(!beforeDispatch) sent=true; // Standalone callers without a goal guard retain legacy uncertainty semantics.
    await tool('send_message_to_thread', { threadId: session.nativeId, hostId: session.appHostId || 'local', prompt: englishRequest(session, delivery) ? `This is a Roundtable task the user assigned to this session.\nRole: `
      + `${session.role}\n${session.instructions || ''}\nRequest scope: ${session.mode}. `
      + `${session.mode === 'read-only' ? 'Do not edit files.' : ''}\n${delivery.body}\n${markerInstruction(delivery, session)}` : `사용자가 이 세션에 지정한 Roundtable 작업입니다.\n역할: `
      + `${session.role}\n${session.instructions || ''}\n요청 범위: ${session.mode}. `
      + `${session.mode === 'read-only' ? '파일을 수정하지 마세요.' : ''}\n${delivery.body}\n회신 식별을 위해 최종 응답의 첫 줄에 ${marker}를 그대로 쓰고, 다음 줄부터 요청된 응답을 작성하세요.` },
      {beforeDispatch:()=>{beforeDispatch?.();sent=true;}});
    let lastReadError, lastReadMsg;
    while (now() < liveDeadline()) {
      check(!signal?.aborted, m('srvagents.codexApp.waitStopped'));
      let current;
      try {
        current = await read();
        lastReadError = null;
        fault = null;
      }
      catch (error) {
        // A read failure does not justify resending work already accepted by the app.
        lastReadError = error.message;
        lastReadMsg = error.msg && String(error.msg) === error.message ? error.msg : null;
        fault = appFaultCode(error) || fault;
        await sleep(Math.min(5000, Math.max(1, liveDeadline() - now())));
        continue;
      }
      const reply = matchingReply(current, session, delivery, previous);
      if (reply) return reply;
      const turn = current.turns?.[0];
      if (turn && turn.id !== previous && turn.status !== 'inProgress') {
        check(turn.status === 'completed', turn.error?.message || m('srvagents.codexApp.turnIncomplete'));
        throw failure(m('srvagents.codexApp.replyUnidentified'));
      }
      await sleep(1500);
    }
    throw failure(m('srvagents.codexApp.noResult', lastReadError ? m('srvagents.codexApp.lastReadError', lastReadMsg || lastReadError) : ''));
  } catch (error) {
    return { status: sent ? 'uncertain' : 'not_sent', nativeId: session.nativeId, reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}),
  ...faultFlags(appFaultCode(error) || fault) };
  }
}

// 공급자 레지스트리 항목: 기존 Codex 앱(데스크톱) 연결. 연결 종류가 app-server가 아닌 Codex 앱 세션은 모두 여기로 온다.
export const codexDesktopProvider = {
  id: 'codex-desktop',
  route: { provider: 'codex', connection: 'desktop', label: String(m('srvagents.codexApp.routeLabel')), labelMsg: m('srvagents.codexApp.routeLabel') },
  matches: s => s.provider === 'codex' && s.interface === 'app' && s.transport === 'managed',
  probe: () => probeCodexApp(),
  create: (ctx, session) => createCodexApp(session),
  inspect: (ctx, session, { requireCwd = false } = {}) => inspectCodexApp(session, { requireCwd }),
  deliver: (ctx, session, delivery, { signal, timeoutMs, goalRemaining, beforeDispatch } = {}) => deliverCodexApp(session, delivery, { signal, timeoutMs, goalRemaining, beforeDispatch }),
  recoverReply: (ctx, session, delivery) => recoverCodexAppReply(session, delivery),
  async update(ctx, session, changes) {
    check(changes.connection === undefined || changes.connection === session.connection, m('srvagents.codex.noAutoManaged'), 409);
    const observed = await ctx.inspectExisting(session);
    check(observed.state === 'idle', m('srvagents.codexApp.editBusy'), 409);
    check(changes.name === session.name, m('srvagents.codexApp.renameInApp'), 409);
    return { state: 'idle' };
  }
};
