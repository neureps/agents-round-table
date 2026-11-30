// 화면 검증용 격리 fixture: 임시 폴더·메모리 저장소·무작위 포트의 서버와 헤드리스 Chrome(DevTools 프로토콜)을 띄운다.
// 운영 데이터와 포트는 건드리지 않는다. 합류 서비스는 가짜이며 상태(joinStates)를 바꿔 가며 주관·참여 기기 패널을 그린다.
// 외부 의존성은 없다. Chrome 위치는 환경 변수 CHROME_PATH로 바꿀 수 있다(기본은 macOS의 Google Chrome).
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MIN = 60000, GIB = 1073741824;
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const GPU = { localId: 'GPU-3080', name: 'RTX 3080 Laptop', kind: 'gpu', details: { memoryBytes: 16 * GIB } };
const JOIN_URL = 'https://100.64.0.10:4321';

// 가짜 합류 서비스의 상태. 주관 기기는 예약 서버가 준비된 채 참가를 받고 요청 하나가 대기 중이다.
function joinFixture() {
  const host = {
    prepared: true, open: true, until: Date.now() + 8 * MIN, joinUrl: JOIN_URL, hostNodeId: 'host-node-0000', hostName: 'Smoke Mac', observation: null,
    fingerprint: 'AB'.repeat(32), identity: 'abcd1234', resourceUrl: 'https://100.64.0.10:4320', devices: [],
    requests: [{
      id: 'req-1', status: 'pending', name: 'WSL PC', nodeId: 'wsl-node-1111', publicKeyHash: 'cd'.repeat(32),
      expiresAt: Date.now() + 9 * MIN, hardware: [GPU], code: '123456'
    }]
  };
  const client = {};
  const states = {
    idle: { phase: 'idle', detected: [GPU] },
    waiting: { phase: 'waiting', code: '123456', url: JOIN_URL, fingerprint: 'ab'.repeat(32), expiresAt: Date.now() + 9 * MIN, detected: [GPU] },
    hostdev: { phase: 'idle', detected: [GPU] },
    joined: { phase: 'joined', hostName: 'Smoke Mac', hostNodeId: 'host-node-0000', shared: ['GPU-3080'], detected: [GPU], url: JOIN_URL, observation: 'none' }
  };
  let discovered = [];      // 참여 기기 화면의 "주변 주관 기기" 목록(시험이 정한다)
  const participant = { nodeId: 'wsl-node-1111', name: 'WSL PC', shared: ['GPU-3080'], joinedAt: Date.now() - 3600000, agents: [] };
  const self = { nodeId: 'host-node-0000', name: 'Smoke Mac', role: 'host', joined: true, shared: [], hardware: [], agents: [], observation: null };
  return {
    states,
    setPrepared(value) { host.prepared = value; },
    setDiscovered(list) { discovered = list; },
    addRequest() {      // 대기 중인 합류 요청 하나를 더한다(승인 화면 캡처용)
      host.requests.push({ id: `req-${host.requests.length + 1}`, status: 'pending', name: 'WSL PC', nodeId: 'wsl-node-2222', publicKeyHash: 'ef'.repeat(32),
        expiresAt: Date.now() + 9 * MIN, hardware: [GPU], code: '654321' });
    },
    settleRequests() { for (const request of host.requests) request.status = 'rejected'; },      // 대기 중인 합류 요청을 없앤다(결정이 0건인 화면용)
    use(name) {
      for (const key of Object.keys(client)) delete client[key];
      Object.assign(client, states[name]);
      host.devices = ['joined', 'hostdev'].includes(name) ? [participant] : [];
    },
    join: {
      host: {
        status: () => host,
        // 결정함에서 합류 요청에 답하는 흐름을 시험할 수 있게 승인·거절은 요청의 상태만 바꾼다.
        approve: async key => { host.requests.find(q => q.id === key).status = 'approved'; },
        reject: key => { host.requests.find(q => q.id === key).status = 'rejected'; },
        // 원클릭 주관 기기 설정(WO-5): 후보 두 개를 보이고, 누르면 준비된 상태가 된다.
        candidates: () => ({
          candidates: [{ address: '100.101.102.103', kind: 'tailscale', interface: 'utun4' }, { address: '192.168.0.7', kind: 'lan', interface: 'en0' }],
          current: host.prepared ? '100.101.102.103' : null
        }),
        setupHost: async (input = {}) => {
          host.prepared = true;
          return { ...host, address: input.address || '100.101.102.103', regenerated: true, fingerprintChanged: false };
        }
      },
      client: { status: async () => client, discover: async () => ({ found: discovered }) }
    },
    devices: { list: async () => [self] }
  };
}

export async function openFixture({ repo, width = 1280, height = 900, mobile = false, updateRoot = null, accessFetch = undefined, publicHost = 'table.example.com' } = {}) {
  const load = file => import(path.join(repo, file));
  const [{ Store }, { Engine }, { CliAdapters }, { TaskResourceController }, { startServer }, { ExternalAccess }] = await Promise.all([
    load('src/core/store.js'), load('src/engine.js'), load('src/agents/adapters.js'), load('src/hardware/task-resources.js'),
    load('src/web/server.js'), load('src/web/external-access.js')
  ]);
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-smoke-'))), auth = path.join(cwd, 'auth');
  await mkdir(auth, { mode: 0o700 });
  await chmod(auth, 0o700);
  await writeFile(path.join(auth, 'public.json'), JSON.stringify({ publicOrigin: `https://${publicHost}` }), { mode: 0o600 });
  const login = { version: 1, users: [{ username: 'owner', password: 'smoke-check-passphrase-1' }] };
  await writeFile(path.join(auth, 'login.json'), JSON.stringify(login), { mode: 0o600 });
  const store = new Store();
  const inventory = async () => ({ resources: [{ localId: 'cpu', kind: 'cpu', name: 'CPU', details: { cores: 8 } }], observations: {} });
  const controller = new TaskResourceController({ store, nodeId: 'host-node', inventory });
  await controller.initialize();
  controller.configure({ enabled: true, hostNodeId: 'host-node' });
  const adapters = new CliAdapters();
  adapters.probes = [{ provider: 'codex', installed: true, managed: true }];
  // 에이전트 감지(모델 호출 없는 준비 검사)는 CLI를 실제로 부르지 않고 세 가지 상태를 돌려준다: 준비됨, 설치 안 됨, 폴더 신뢰 필요.
  const check = (id, status, detail = '') => ({ id, label: id, status, detail });
  const diagnosis = {
    codex: [check('installed', 'ready', '0.155.1'), check('cwd', 'ready'), check('login', 'ready'), check('auth', 'ready'), check('trust', 'ready')],
    claude: [check('installed', 'blocked'), check('cwd', 'ready')],
    antigravity: [check('installed', 'ready', '1.5.15'), check('cwd', 'ready'), check('login', 'ready'), check('auth', 'ready'), check('trust', 'ready')],
    gemini: [check('installed', 'ready', '0.63.0'), check('cwd', 'ready'), check('auth', 'ready'), check('login', 'unknown'), check('trust', 'blocked')]
  };
  adapters.diagnose = async ({ provider }) => ({ provider, checks: diagnosis[provider], canTest: false });
  const engine = new Engine(store, { adapters, resources: controller });
  // 에이전트 셋: 총괄·실행은 목표를 하나씩 갖고, idle-codex는 비어 있어 목표 등록을 끝까지 해 볼 수 있다.
  const sessions = [];
  for (const [i, name] of ['ar-lab-box', 'exec-wsl-1', 'idle-codex'].entries()) {
    const provider = i === 1 ? 'claude' : 'codex', role = i === 0 ? 'coordinator' : 'actor';
    const session = await engine.createSession({ provider, cwd, mode: 'read-only', name, role });
    session.nativeId = `native-agent-${i}`;
    session.state = 'idle';
    store.put('sessions', session);
    sessions.push(session);
  }
  const agent = { kind: 'agent', nodeId: 'wsl-node', sessionId: 'native-wsl' };
  const gpu = controller.scheduler.register(agent, { ...GPU, details: { ...GPU.details, vendor: 'NVIDIA' } });
  controller.sharedHardware.share(gpu.id, true, 'Mac');
  const startAt = Math.ceil((Date.now() + 2 * 3600000) / MIN) * MIN;
  controller.timetable.create({ resourceId: gpu.id, startAt, endAt: startAt + 2 * 3600000, purpose: 'Manual window' }, 'Mac');
  const project = engine.createProject({ name: 'Smoke project' });
  await engine.createRun({ workMode: 'general', sessionId: sessions[0].id, projectId: project.id, goal: 'Smoke goal', description: 'demo' });
  await engine.createRun({ workMode: 'general', sessionId: sessions[1].id, goal: 'Unassigned goal', description: 'demo' });
  const now = Date.now();
  const handoff = {
    id: `project:${project.id}`, projectId: project.id, title: 'Handoff', notes: 'next step: A', status: 'in_progress',
    createdAt: now, updatedAt: now, revision: 1
  };
  if (engine.journal?.save) engine.journal.save(handoff, 'created');
  else store.journalSave(handoff, 'created');
  const external = await new ExternalAccess({ store, dataDir: cwd, run: async () => ({ stdout: '' }), accessFetch }).init();
  const fake = joinFixture();
  fake.use('idle');
  const { PushService } = await load('src/push/service.js');
  const push = await new PushService({ dataDir: cwd, store, engine }).init();      // 푸시 키·알림 링크 토큰만 쓴다(전송은 하지 않는다)
  const web = await startServer({ store, engine, port: 0, defaultCwd: cwd, external, push, join: fake.join, devices: fake.devices,
    dataDir: cwd, updateRoot, onDiagnostic: () => {} });
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rt-smoke-profile-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', '--lang=ko-KR', '--accept-lang=ko-KR',
    `--window-size=${width},${height}`, 'about:blank'], { stdio: 'ignore' });
  let launchError = null;
  chrome.on('error', error => { launchError = error; });
  const problems = [], httpResponses = [], listeners = new Set();      // listeners: DevTools 이벤트를 따로 듣고 싶은 쪽(예: Fetch 가로채기)이 등록한다
  let socket;
  const close = async () => {
    socket?.close();
    chrome.kill('SIGTERM');
    await sleep(400);
    await rm(profile, { recursive: true, force: true });
    push.close();
    external.close();
    await web.close();
    await engine.shutdown();
    store.close();
    await rm(cwd, { recursive: true, force: true });
  };
  try {
    let port;
    for (let i = 0; i < 50 && !port; i++) {
      await sleep(200);
      try {
        port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      } catch {}
    }
    if (!port) {
      throw new Error(`Chrome을 시작하지 못했습니다${launchError ? `(${launchError.code})` : ''}. CHROME_PATH를 확인하세요. `
        + '임시 폴더 경로가 길면 소켓 오류가 날 수 있으니 짧은 TMPDIR(예: TMPDIR=/tmp)도 지정해 보세요.');
    }
    let target;
    for (let i = 0; i < 25 && !target; i++) {
      try {
        target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
      } catch {}
      if (!target) await sleep(200);
    }
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise(resolve => socket.addEventListener('open', resolve));
    let seq = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const m = JSON.parse(event.data);
      for (const listener of listeners) listener(m);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
      if (m.method === 'Runtime.exceptionThrown') {
        const detail = m.params.exceptionDetails;
        problems.push('exception: ' + (detail.exception?.description || detail.text).split('\n')[0]);
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        problems.push('console.error: ' + m.params.args.map(a => a.value ?? a.description).join(' ').slice(0, 160));
      }
      if (m.method === 'Network.responseReceived' && m.params.response.status >= 400)
        httpResponses.push({ status: m.params.response.status, path: new URL(m.params.response.url).pathname });
      if (m.method === 'Network.responseReceived' && m.params.response.status >= 500) {
        problems.push(`http ${m.params.response.status} ${new URL(m.params.response.url).pathname}`);      // 서버 오류가 어느 경로인지 남긴다
      }
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') problems.push('log: ' + m.params.entry.text.slice(0, 160));
    });
    const send = (method, params = {}) => new Promise(resolve => {
      const id = ++seq;
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
    const on = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const click = selector => evaluate(`(()=>{const el=${on(selector)};if(!el)return 'missing';el.click();return 'clicked';})()`);
    const setValue = (selector, value) => evaluate(`(()=>{const e=${on(selector)};if(!e)return 'missing';e.value=${JSON.stringify(value)};`
      + `e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return 'set';})()`);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
    if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    // 결정함 화면을 채운다: 목표 하나를 막힘, 다른 하나를 한도 도달로 바꾼다(합류 요청은 가짜 주관 기기가 이미 가지고 있다).
    const seedDecisions = () => {
      const [first, second] = store.all('runs');
      Object.assign(first, { status: 'blocked', reason: '연속 검증 진척 없음 상한에 도달했습니다.', startedAt: Date.now() - 60000 });
      Object.assign(second, { status: 'limit_reached', reason: '반복 상한에 도달했습니다.', startedAt: Date.now() - 60000, iteration: second.limits.iterations });
      store.put('runs', first);
      store.put('runs', second);
    };
    return { dir: cwd,
      origin: web.origin, link: web.makeLink(), send, evaluate, click, setValue, on, problems, httpResponses, listeners, fake, seedDecisions, push, store, engine, controller,
      external, close };
  } catch (error) {
    await close();
    throw error;
  }
}
