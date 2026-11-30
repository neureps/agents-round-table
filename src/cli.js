#!/usr/bin/env node
import { doctorText } from './doctor-report.js';
import { beginRun, endRun, START_FAILED } from './core/run-record.js';
import { m, render, setLocale } from '../public/i18n/index.js';
import { localizeResponse } from '../public/shared/localize.js';
import { installClosedDbGuard } from './core/closed-db-guard.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, open, readFile, unlink, chmod, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { openJournaledStore } from './journal/journal.js';
import { Engine } from './engine.js';
import { CliAdapters } from './agents/adapters.js';
import { startServer } from './web/server.js';
import { PeerObserver } from './devices/observation.js';
import { ResourceAuthority } from './hardware/resource-authority.js';
import { ResourceHost } from './hardware/resource-host.js';
import { JoinHost, JoinClient } from './devices/join.js';
import { reconcileHostFiles } from './devices/host-certificate.js';
import { LanAdvertiser } from './devices/discovery.js';
import { DeviceRegistry } from './devices/registry.js';
import { RelayHub, RelayCoordinator } from './relay/coordinator.js';
import { DecisionGrants } from './relay/grants.js';
import { ReviewCache } from './relay/review-cache.js';
import { SourceOperations } from './relay/source-operations.js';
import { diagnosticMessage } from './core/diagnostics.js';
import {
  ExternalAccess, setUser, removeUser, preparePort, MIN_PASSWORD, setAccess, addAccessEmail, removeAccessEmail, enableAccess, enableAccessChecked,
  checkAccessKeys, readAccessStatus
} from './web/external-access.js';
import { PushService } from './push/service.js';
import { vapidSubject } from './push/webpush.js';
import { configureContextStore, desktopContextKeys, restoreDesktopContext } from './agents/providers/codex-desktop.js';
import { dataDirectory, dataDirCommand, check, secret, msgError } from './core/util.js';
import { dataPaths } from './core/paths.js';
import { readPrivateFile, writePrivateFile } from './core/private-files.js';
import { loadLocalEnv } from './core/local-env.js';
import { Store } from './core/store.js';
import { MemoryRepository } from './memory/repository.js';
import { PUBLIC_ACTOR } from './core/actor.js';
import { isInternalMsg } from '../public/i18n/index.js';
import { terminalLanguage } from './core/system-language.js';

loadLocalEnv();      // 로컬 전용 설정 파일의 ROUNDTABLE_* 값(이미 정해진 환경변수가 우선)을 모든 하위 명령보다 먼저 읽는다
const command = process.argv[2] || 'help';
// 터미널 글의 언어: ROUNDTABLE_LANG(ko|en), 없으면 시스템 로케일(ko가 아니면 영어). serve는 이 프로세스에서 서버가 돌아 저장하는 문장이 한국어로 남아야 하므로
// 화면 언어를 바꾸지 않고 터미널에 찍는 줄만 그 언어로 만든다.
const lang = terminalLanguage();
if (lang === 'en' && command !== 'serve') setLocale('en');
const say = msg => render(msg, lang);
const json = value => JSON.stringify(localizeResponse(value), null, 2);      // 영어일 때만 응답의 「…Msg」 문장을 바꾼다
const [runtimeMajor, runtimeMinor] = process.versions.node.split('.').map(Number);
check(runtimeMajor > 24 || (runtimeMajor === 24 && runtimeMinor >= 19), say(m('srvother.cli.nodeVersion')));
const dataDir = dataDirectory(), files = dataPaths(dataDir), connectionFile = files.connection, lastRunFile = path.join(dataDir, 'last-run.json');
async function stdin() {
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk;
    check(value.length <= 256000, m('srvother.cli.inputTooLarge'));
  }
  return value;
}
function providedContext() { return Object.fromEntries(desktopContextKeys.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])); }
async function connection() { return JSON.parse((await readPrivateFile(connectionFile)).text); }
async function request(url, endpoint, token, input) {
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(url), m('srvother.cli.loopbackOnly'));
  const response = await fetch(
    `${url}${endpoint}`,
    {
      method: input === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(input !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(15000)
    }
  );
  const result = await response.json();
  // 서버가 보낸 키는 한국어로 풀어 오류 문장과 같을 때만 쓴다(마스킹·길이 때문에 다르면 문장 그대로).
  const key = result.errorMsg && render(result.errorMsg, 'ko') === result.error ? m(result.errorMsg.k, ...result.errorMsg.a) : null;
  check(response.ok, key || result.error || m('srvother.cli.requestFailed'));
  return result;
}
// 브라우저를 여는 곳은 여기 한 곳이다. 시험·캡처·자동화가 임시 서버로 사용자의 브라우저를 띄우지 않게 ROUNDTABLE_NO_OPEN=1이거나
// `node --test` 안에서(NODE_TEST_CONTEXT) 돌 때는 절대 부르지 않는다.
const browserOpenSuppressed = (env = process.env) => env.ROUNDTABLE_NO_OPEN === '1' || Boolean(env.NODE_TEST_CONTEXT);
function openBrowser(url) {
  if (browserOpenSuppressed()) return;
  const platform = process.platform;
  const child = platform === 'darwin'
    ? spawn('open', [url], { stdio: 'ignore' })
    : platform === 'win32'
    ? spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore' })
    : spawn('xdg-open', [url], { stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}
function hiddenPrompt(question) {
  check(process.stdin.isTTY, m('srvother.cli.needTerminal'));
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    let value = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const done = result => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.off('data', onData);
      process.stdout.write('\n');
      result();
    };
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(() => resolve(value));
        if (ch === '\u0003') return done(() => reject(msgError(m('srvother.cli.interrupted'))));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    process.stdin.on('data', onData);
  });
}
async function serve() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  const lockfile = files.lock;
  let lock;
  try {
    lock = await open(lockfile, 'wx', 0o600);
  }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(await readFile(lockfile, 'utf8'));
    check(Number.isSafeInteger(pid) && pid > 0, m('srvother.cli.lockFile'));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (probe) {
      if (probe.code === 'ESRCH') alive = false;
    }
    if (alive) {
      const c = await connection();
      check(c.pid === pid, m('srvother.cli.lockMismatch'));
      const current = await request(c.url, '/api/state', c.token);
      check(current.lifecycle === 'running', m('srvother.cli.draining'));
      if (current.runtimeContext?.canRefresh && process.env.CODEX_APP_TOOLS_PIPE_PATH) await request(c.url, '/api/runtime-context', c.token, providedContext());
      const result = await request(c.url, '/api/link', c.token, {});
      console.log(say(m('srvother.cli.running', c.url, result.url)));
      if (!process.argv.includes('--no-open')) openBrowser(result.url);
      return;
    }
    await unlink(lockfile);
    lock = await open(lockfile, 'wx', 0o600);
  }
  await lock.writeFile(String(process.pid));
  await lock.close();
  let store, engine, observer, resourceHost, join, relay, external, push, web, interval, peerInterval, resourcesReady, shuttingDown = false;
  async function shutdown(mode = 'abort', reason = 'stop-command') {
    join?.client?.stopAutoReconnect();
    if (shuttingDown) return;
    shuttingDown = true;
    await endRun(lastRunFile, reason).catch(() => {});      // 왜 멈췄는지 남긴다(다음 기동 때 홈 화면 한 줄)
    clearInterval(interval);
    clearInterval(peerInterval);
    await relay?.source.stop();
    await engine?.shutdown(mode);
    push?.close();
    external?.close();
    await join?.host.close();
    await resourceHost?.close();
    await engine?.resources?.close?.();
    await observer?.close();
    await web?.close();
    await resourcesReady?.catch(() => {});
    store?.close();
    await unlink(connectionFile).catch(() => {});
    await unlink(lockfile).catch(() => {});
  }
  try {
    store = openJournaledStore(files.database);
    // 저장된 관측 연결 설정을 복원한다
    configureContextStore(files.appContext);
    await restoreDesktopContext();      // 앱 안에서 시작하지 않았다면 보관한 앱 연결 정보를 다시 쓴다
    observer = new PeerObserver(store, { dataDir });
    await reconcileHostFiles({ dataDir, store, onDiagnostic: value => console.error(JSON.stringify(value)) });      // 원클릭이 확정 전에 멈춘 흔적(.next)을 두 서버 복원 전에 정리한다
    await observer.restoreListener();
    const resources = new ResourceAuthority({ store, nodeId: observer.node.nodeId, manifestPath: files.resourceManifest });
    resourcesReady = resources.initialize();
    engine = new Engine(store, { resources, connectionGate: true, quietTickMinMs: 1000 });
    engine.lastStop = await beginRun(lastRunFile, { pid: process.pid, release: path.basename(process.cwd()), logFile: path.join(dataDir, 'server.log') }).catch(() => null);      // 이전 서버가 어떻게 멈췄는지(홈 화면 한 줄)
    // 프로젝트 접수(WO-10b): ROUNDTABLE_SPEC_DIR를 정했을 때만 확정 사양 문서를 그 폴더에도 내보낸다(goals/startup.js).
    engine.start({ dataDir, specExportDir: process.env.ROUNDTABLE_SPEC_DIR ? path.resolve(process.env.ROUNDTABLE_SPEC_DIR) : null });
    await Promise.all([resourcesReady, engine.adapters.probe()]);
    resourceHost = new ResourceHost({ authority: resources, dataDir });
    join = {
      host: new JoinHost({ store, authority: resources, resourceHost, observer,
        advertiser: new LanAdvertiser({ onDiagnostic: value => console.error(JSON.stringify(value)) }) }),
      client: new JoinClient({ store, authority: resources, observer, dataDir })
    };
    const reviewCache=new ReviewCache(),grants=new DecisionGrants(store,{joined:()=>false,shared:()=>false});
    const source=new RelayCoordinator({join:join.client,observer,authority:resources,grants,engine,dataDir,reviewCache});
    observer.onSharePolicyChange=(...args)=>source.sharePolicyChanged(...args);
    const hub=new RelayHub({store,host:join.host,observer,resourceHost});
    const operations=new SourceOperations(store);operations.recover();hub.queue.recover();
    relay={source,hub,operations,reviewCache};
    resourceHost.decisionRelay = hub;
    await resourceHost.restore();
    // 합류를 마무리하다 멈춘 것을 끝내고, 이전 버전의 연결을 옮긴다(실패해도 서버는 뜬다).
    await join.client.startupRecover();
    join.client.startAutoReconnect();      // 1분마다 끊긴 주관 기기 연결을 다시 시도한다(5번 이어서 실패하면 결정함에 알린다)
    const devices = new DeviceRegistry({ authority: resources, observer, join, resourceHost });
    external = await new ExternalAccess({ store, dataDir }).init();
    const subject = () => vapidSubject(process.env.ROUNDTABLE_PUSH_SUBJECT) || vapidSubject(external.publicOrigin);      // 기본은 공개 주소, local.env로 바꿀 수 있다
    const services = () => ({ join, observer, actor: PUBLIC_ACTOR });      // 푸시는 외부 주소로 보내는 알림이다
    push = await new PushService({ dataDir, store, engine, subject, services, onDiagnostic: value => console.error(JSON.stringify(value)) }).init();
    const requestedPort = Number(process.env.ROUNDTABLE_PORT || 4317);
    check(Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535, m('srvother.cli.portInvalid'));
    web = await startServer({
      store,
      engine,
      observer,
      resourceHost,
      relay,
      join,
      devices,
      external,
      push,
      port: requestedPort,
      adminToken: secret(),
      dataDir,
      onShutdown: shutdown
    });
    push.start();
    source.start(operations);
    await writePrivateFile(connectionFile, { url: web.origin, token: web.adminToken, pid: process.pid });
    interval = setInterval(() => engine.tick().catch(() => {}), 250);
    peerInterval = setInterval(() => {
      observer.tick().catch(() => {});
      join?.client.detectRemoval().catch(() => {});
      try { hub.expire(); } catch { /* next interval retries cleanup */ }
    }, 10000);
    const url = web.makeLink();
    // 출력이 터미널이 아니면(roundtable-up.sh가 server.log로 돌린다) 로그인 링크의 토큰은 파일에 남기지 않고 가린다. 새 링크는 `node src/cli.js open`이 준다.
    const shown = process.stdout.isTTY ? url : m('srvother.cli.maskedLink', web.origin, dataDirCommand(dataDir, 'node src/cli.js open'));
    console.log(say(m('srvother.cli.started', web.origin, shown, dataDir, dataDirCommand(dataDir, 'node src/cli.js stop'))));
    if (!process.argv.includes('--no-open')) openBrowser(url);
    installClosedDbGuard();      // 종료 중 늦게 도는 작업이 닫힌 DB에 쓰려다 서버를 죽이지 않게 한다(그 오류만)
    process.on('SIGINT', () => shutdown('abort', 'signal SIGINT'));
    process.on('SIGTERM', () => shutdown('abort', 'signal SIGTERM'));
    // 터미널에서 직접 띄운 서버는 터미널을 닫으면(SIGHUP) 상태를 저장하고 끝낸다. 백그라운드(nohup, 출력이 파일)는 그대로 둔다: 신호를 받아 끄면 안 된다.
    if (process.stdout.isTTY) process.on('SIGHUP', () => shutdown('abort', 'signal SIGHUP'));
  } catch (error) {
    await shutdown('abort', `${START_FAILED}${String(error?.message).slice(0, 30)}`);
    throw error;
  }
}
try {
  if (command === 'memory' && process.argv[3] === 'reset-feed') {
    check(process.argv[4] === '--reason' && ['restore','reset'].includes(process.argv[5]), 'memory reset-feed --reason restore|reset');
    // Offline only. Acquire the same exclusive lock as serve; do not remove a live or stale owner's lock.
    const lock=await open(files.lock,'wx',0o600);
    try {
      const dbfile=files.database;check((await stat(dbfile)).isFile(),m('srvother.cli.needDatabase'));
      const store=new Store(dbfile);
      try { console.log(JSON.stringify(new MemoryRepository(store).reset(process.argv[5],Date.now()))); } finally { store.close(); }
    } finally { await lock.close();await unlink(files.lock); }
  }
  else if (command === 'serve') await serve();
  else if (command === 'doctor') {
    const report = { node: process.version, os: process.platform, dataDir, adapters: await new CliAdapters().probe() };
    console.log(process.argv.includes('--json') ? json(report) : doctorText(report));
  }
  else if (['open', 'status', 'stop'].includes(command)) {
    const c = await connection();
    if (command === 'open') {
      const result = await request(c.url, '/api/link', c.token, {});
      console.log(result.url);
      openBrowser(result.url);
    }
    else console.log(json(
      await request(
        c.url,
        command === 'status' ? '/api/state' : '/api/shutdown',
        c.token,
        command === 'stop' ? { mode: process.argv.includes('--abort') ? 'abort' : 'wait' } : undefined
      )
    ));
  } else if (command === 'context' && process.argv[3] === 'refresh') {
    check(process.env.CODEX_APP_TOOLS_PIPE_PATH && process.env.CODEX_THREAD_ID, m('srvother.cli.contextOnly'));
    const c = await connection();
    console.log(JSON.stringify(await request(c.url, '/api/runtime-context', c.token, providedContext())));
  } else if (command === 'resources') {
    const c = await connection(), action = process.argv[3] || 'status';
    check(['status', 'setup', 'listener-setup'].includes(action), m('srvother.cli.resourcesAction'));
    const result = await request(
      c.url,
      action === 'status' ? '/api/state' : action === 'listener-setup' ? '/api/resources/listener' : '/api/resources/config',
      c.token,
      action === 'status' ? undefined : JSON.parse(await stdin())
    );
    console.log(json(action === 'status' ? { authority: result.resources, listener: result.resourceHost } : result));
  } else if (command === 'external' && process.argv[3] === 'prepare') {
    // Writes example cloudflared files only. It never installs, starts or edits any tunnel, and never reads other tunnels' files.
    const access = new ExternalAccess({
      store: { get: () => null, put() {}, event() {} },
      dataDir
    });
    // 이 데이터 폴더에서 실행 중인 서버의 포트(connection.json의 주소, 서버 프로세스가 살아 있을 때만). 없으면 운영 기본 폴더가 아닌 한 포트를 명시해야 한다.
    let connectionPort = null;
    try {
      const running = await connection();
      process.kill(running.pid, 0);
      connectionPort = Number(new URL(running.url).port) || null;
    } catch { /* 서버가 없다 */ }
    const result = await (await access.init()).prepareFiles({ port: preparePort({ dataDir, connectionPort, warn: message => console.error(message) }) });
    access.close();
    console.log(json(result));
    if (result.hint) console.log(result.hint);
    console.log(say(m('srvother.cli.preparedOnly')));
  } else if (command === 'auth' && process.argv[3] === 'access') {
    // Cloudflare Access 설정은 데이터 폴더의 auth/access.json만 바꾼다(서버는 reload로 알아챈다). AUD 값은 출력하지 않는다.
    const action = process.argv[4], rest = process.argv.slice(5);
    const flag = name => rest.flatMap((item, index) => (item === name ? [rest[index + 1]] : [])).filter(value => value !== undefined);
    if (action === 'set') {
      const input = {};
      const [teamDomain] = flag('--team-domain'), [aud] = flag('--aud'), [seconds] = flag('--session-seconds'), emails = flag('--email');
      if (teamDomain !== undefined) input.teamDomain = teamDomain;
      if (aud !== undefined) input.aud = aud;
      if (seconds !== undefined) input.sessionSeconds = Number(seconds);
      if (emails.length) input.emails = emails;
      console.log(json(await setAccess(dataDir, input)));
    } else if (action === 'add-email') console.log(json(await addAccessEmail(dataDir, rest[0])));
    else if (action === 'remove-email') console.log(json(await removeAccessEmail(dataDir, rest[0])));
    else if (action === 'disable') console.log(json(await enableAccess(dataDir, false)));
    else if (action === 'enable') {
      // 켜기 전에 키 목록을 가져와 본다: 실패하면 공개 접속이 잠기므로 켜지 않는다(--skip-check로만 건너뛴다).
      const turnedOn = rest.includes('--skip-check') ? await enableAccess(dataDir, true) : await enableAccessChecked(dataDir);
      console.log(json(turnedOn));
    } else if (action === 'check') console.log(json(await checkAccessKeys(dataDir)));
    else if (action === 'show') console.log(json(await readAccessStatus(dataDir)));      // 읽기 전용: 다른 인증 파일은 읽지도 바꾸지도 않는다
    else {
      throw msgError(m('srvother.cli.accessUsage'));
    }
  } else if (command === 'auth' && ['set-user', 'remove-user'].includes(process.argv[3])) {
    // The password is typed into the terminal with echo off; it is never an argument or part of the environment.
    const username = process.argv[4];
    check(username, m('srvother.cli.needUsername'));
    if (process.argv[3] === 'remove-user') console.log(JSON.stringify(await removeUser(dataDir, username)));
    else {
      const first = await hiddenPrompt(say(m('srvother.cli.passwordPrompt'))), second = await hiddenPrompt(say(m('srvother.cli.passwordAgain')));
      check(first === second, m('srvother.cli.passwordMismatch'));
      check(first.length >= MIN_PASSWORD, m('srvother.cli.passwordMin', MIN_PASSWORD));
      console.log(JSON.stringify(await setUser(dataDir, username, first)));
    }
  } else if (command === 'register') {
    // Code, native UUID and cwd arrive via stdin, never argv or process listings.
    const input = JSON.parse(await stdin());
    const result = await request(input.url, '/api/register', null, input);
    const credentialFile = files.helper(result.sessionId);
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writePrivateFile(credentialFile, { url: input.url, ...result });
    console.log(JSON.stringify({ sessionId: result.sessionId, credentialFile, receive: 'pull', identitySource: 'self_report' }));
  } else if (['read', 'reply'].includes(command)) {
    const input = JSON.parse(await stdin());
    const c = JSON.parse((await readPrivateFile(path.resolve(input.credentialFile))).text);
    console.log(JSON.stringify(await request(c.url, `/api/helper/${command}`, c.token, command === 'reply' ? input : undefined), null, 2));
  } else console.log(say(m('srvother.cli.help')));
} catch (error) {
  if (isInternalMsg(error.msg) && lang !== 'ko') console.error(diagnosticMessage(error.message));      // 영어 한 문장 뒤에 남을 자세한 문장
  console.error(diagnosticMessage(error.msg ? say(error.msg) : error.message));      // 오류 문구가 입력·경로를 인용해도 비밀값은 server.log에 남기지 않는다
  process.exitCode = 1;
}
