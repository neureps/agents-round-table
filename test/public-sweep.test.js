// 공개 주소 요청 전수 훑기(publicReq → actor 이행 ①): 공개 주소로 부를 수 있는 모든 경로를 소스에서 기계적으로 뽑아 public 세션으로 부르고,
// 상태 코드와 응답 키 모양(값은 비교하지 않는다)과 결정·접근 기록의 by를 test/fixtures/public-sweep.json에 고정한다.
// 이행 중 표가 놓친 차단이 조용히 풀리지 않게 하는 시험이다. 새 경로가 생기면 이 시험이 실패한다: UPDATE_PUBLIC_SWEEP=1로 다시 쓰고 diff를 검토한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';

const SNAPSHOT = new URL('./fixtures/public-sweep.json', import.meta.url);
// 실제로 실행하면 이 저장소·기기에 영향을 주는 경로는 부르지 않는다(이유를 스냅샷에 남긴다). 공개 주소에서 막혀 있는지는 PUBLIC_BLOCKED 줄이 따로 잠근다.
const SKIP = [[/\/events$/, '이벤트 스트림(끝나지 않는 응답)'], [/maintenance\/(update|restart)|\/restart|\/shutdown/, '기기·저장소를 바꾸는 유지보수'], [/\/terminal/, '터미널 창 열기'], [/\/helper/, '기기 도우미'], [/\/network\//, '네트워크 설정'], [/\/join\//, '합류 절차'],
  [/\/peers\//, '다른 기기 연결'], [/\/external\//, '외부 주소 설정'], [/\/login\//, '로그인 절차'], [/\/access\/login/, '로그인 절차']];

async function routeList() {
  const dir = new URL('../src/web/routes/', import.meta.url), files = (await readdir(dir)).filter(f => f.endsWith('.js'));
  const sources = [...await Promise.all(files.map(f => readFile(new URL(f, dir), 'utf8'))), await readFile(new URL('../src/web/server.js', import.meta.url), 'utf8')];
  const found = new Set();
  for (const source of sources) {
    for (const m of source.matchAll(/pathname\s*===\s*'(\/api[^']*)'/g)) found.add(m[1]);
    for (const m of source.matchAll(/\/\^(\\\/api.*?)\$\//g)) found.add(sample(m[1]));
  }
  return [...found].filter(p => p.startsWith('/api/')).sort();
}
function sample(pattern) {
  let s = pattern;
  s = s.replace(/\(\?:[^()]*\)\?/g, '');                       // 선택 묶음은 뺀다
  s = s.replace(/\(\[\^\/\]\+\)/g, 'x').replace(/\(\\d\+\)/g, '1').replace(/\(\[\^\/\]\*\)/g, 'x');
  s = s.replace(/\(([^()|]+)(?:\|[^()]*)?\)/g, '$1');         // (a|b) → a
  return s.replace(/\\\//g, '/').replace(/\\\./g, '.').replace(/\?$/, '');
}
const shape = value => Array.isArray(value) ? ['[]', value.length ? shape(value[0]) : null]
  : value && typeof value === 'object' ? Object.fromEntries([...new Set(Object.keys(value).map(k => k.replace(/^[a-z]-[0-9a-f]{16}$|^[0-9a-f-]{36}$/, '<token>')))].sort().map(k => [k, shape(value[Object.keys(value).find(x => x.replace(/^[a-z]-[0-9a-f]{16}$|^[0-9a-f-]{36}$/, '<token>') === k)])])) : typeof value;

test('public sweep: every API route called through a public session keeps its status code and response key shape', async t => {
  const external = { isPublicHost: host => host === 'table.example', originOf: () => 'https://table.example', loginReady: () => true, accessEnabled: () => true, publicClosed: () => false,
    refresh: async () => {}, generationsSnapshot: () => ({}), verifyAccess: async () => ({ email: 'u@example.com', tokenHash: 'h', exp: Math.floor(Date.now() / 1000) + 3600 }),
    generationOf: () => 0, recordAccessLogin: () => {}, cred: { state: 'ok' }, access: { stillAllowed: () => true, modeGeneration: () => 0, sessionSeconds: () => 3600 } };
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'roundtable-sweep-'));
  const store = new Store(), adapters = new CliAdapters();adapters.probes = [{ provider: 'codex', installed: true, managed: true }];
  adapters.deliver = async () => ({ status: 'succeeded', nativeId: id(), result: 'answer' });
  const engine = new Engine(store, { adapters });engine.dataDir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-sweep-data-'));
  const web = await startServer({ store, engine, port: 0, defaultCwd: cwd, external, onShutdown: () => {}, onDiagnostic: () => {} });
  t.after(async () => { await engine.shutdown();await web.close();store.close(); });
  const project = engine.createProject({ name: 'Sweep' });
  project.intake = { status: 'confirmed', spec: {}, sources: {}, folder: cwd, questions: [], firstGoals: [], goalChoices: [], revision: 1 };store.put('projects', project);
  const call = (method, pathname, headers = {}, bodyObj) => new Promise((resolve, reject) => {
    const data = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
    const r = http.request(`${web.origin}${pathname}`, { method, headers: { Host: 'table.example', Origin: 'https://table.example', ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      const parts = [];res.on('data', c => parts.push(c));
      res.on('end', () => { const text = Buffer.concat(parts).toString();let body = null;try { body = JSON.parse(text); } catch { /* 본문이 JSON이 아니다 */ }
        resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] || null, body, type: res.headers['content-type'] || '' }); });
    });
    r.setTimeout(20000, () => { resolve({ status: 'open', cookie: null, body: null, type: 'stream' });r.destroy(); });
    r.on('error', e => resolve({ status: 'error', cookie: null, body: null, type: e.code ?? 'error' }));r.end(data);
  });
  const headers = {};
  const signIn = async () => { const login = await call('POST', '/api/access/login', { Cookie: 'CF_Authorization=t' }, undefined);assert.equal(login.status, 200);Object.assign(headers, { Cookie: login.cookie, 'X-CSRF-Token': login.body.csrf }); };
  await signIn();
  // 경로의 자리표시(x)를 앞 낱말에 맞는 실제 대상으로 바꾼다: 없는 대상이면 404가 권한 확인보다 먼저 나와 차단 여부가 가려진다.
  const session = await engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', name: 'sweep' });
  const run = { id: id(), projectId: project.id, goal: 'sweep', status: 'ready', version: 1, createdAt: Date.now(), sessionId: session.id };store.put('runs', run);
  const delivery = { id: id(), kind: 'work', projectId: project.id, runId: run.id, version: 1, sessionId: session.id, status: 'succeeded', createdAt: Date.now(), attempts: [], body: 'x', result: 'r' };store.put('deliveries', delivery);
  const targets = { projects: project.id, sessions: session.id, runs: run.id, deliveries: delivery.id };
  const replacePlaceholder = p => p.replace(/\/([a-z-]+)\/x(?=\/|$)/g, (m, word) => `/${word}/${targets[word] ?? project.id}`);
  const result = {};
  for (const route of await routeList()) {
    const skipped = SKIP.find(([rx]) => rx.test(route));
    if (skipped) { result[route] = { skipped: skipped[1] };continue; }
    const target = replacePlaceholder(route), entry = {};
    for (const method of ['GET', 'POST']) {
      const r = await call(method, target, headers, method === 'POST' ? {} : undefined);
      entry[method] = { status: r.status, shape: r.body === null ? r.type.split(';')[0] || 'empty' : shape(r.body) };
    }
    result[route] = entry;
    await signIn();      // 로그아웃·세션 폐기 경로가 뒤 경로를 가리지 않게 매 경로 뒤에 다시 로그인한다
  }
  // 기록의 by: 공개 주소로 실제로 일어나는 변경이 남기는 값(이행 중 'public'이 'local'로 바뀌지 않게 잠근다)
  const effects = {};
  const added = await call('POST', `/api/projects/${project.id}/access/add`, headers, { kind: 'network' });
  effects.accessAdd = { status: added.status, error: added.body?.error ?? null, by: added.status === 200 ? (await engine.readAccessGrants(project.id)).grants.map(g => `${g.kind}:${g.decidedBy}`) : null };
  const by = { effects, decisions: store.where('meta', 'kind', 'decision-record').map(r => `${r.decisionKind}:${r.actor?.channel ?? r.by ?? ''}`).sort() };
  const actual = JSON.stringify({ routes: result, records: by }, null, 1) + '\n';
  if (process.env.UPDATE_PUBLIC_SWEEP === '1') { await writeFile(SNAPSHOT, actual);return; }
  assert.equal(actual, await readFile(SNAPSHOT, 'utf8'), '공개 주소 요청 결과가 바뀌었습니다. 의도한 변경이면 UPDATE_PUBLIC_SWEEP=1로 다시 쓰고 diff를 검토하세요.');
});
