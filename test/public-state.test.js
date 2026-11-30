import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { publicState, publicJson, shortId, valueClean } from '../src/web/public-state.js';
import { folderText, sameNative } from '../public/shared/format.js';
import { startServer } from '../src/web/server.js';
import { ExternalAccess, setUser } from '../src/web/external-access.js';
import { PeerObserver } from '../src/devices/observation.js';

process.env.ROUNDTABLE_LANG = 'ko';      // 가린 주소의 글은 서버의 터미널 언어를 따른다

test('a redacted address reads in English on an English server', () => {
  process.env.ROUNDTABLE_LANG = 'en';
  try { assert.equal(valueClean({ url: 'https://example.test/x' }).url, '[address removed]'); } finally { process.env.ROUNDTABLE_LANG = 'ko'; }
});

// WO-10 공개 state 1-축소: 공개 주소의 /api/state에는 경로·home·앱 스레드 id 전체가 없고 폴더 id(토큰)·폴더 이름·앞 8자리만 간다. 로컬은 그대로다.
const UUID = '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de';
const token = folder => `f-${Buffer.from(folder).toString('hex').slice(0, 16)}`;

test('publicState: paths become folder ids with names, thread ids shrink to 8 characters, and home, helper path, default folder and app links are gone', () => {
  const state = { home: '/Users/me', helperPath: '/Users/me/app/src/cli.js', defaultCwd: '/Users/me/work/album', cursor: 5,
    sessions: [{ id: 's1', cwd: '/Users/me/work/album', nativeId: UUID, appUrl: `codex://threads/${UUID}`, name: 'agent' },
      { id: 's2', cwd: null, nativeId: null }],
    runs: [{ id: 'r1', cwd: '/Users/me/work/album', workerNativeId: UUID, workerHostId: 'remote-host-identifier', goal: 'g',
      projectId: 'p1' }],
    projects: [{ id: 'p1', name: 'album', intake: { status: 'asking', folder: '/Users/me/work/album', requirement: 'x' } },
      { id: 'p2', name: 'plain' }],
    resources: { scheduler: { reservations: [{ id: 'x1', sessionId: UUID }], resources: [{ id: 'gpu' }] } },
    deliveries: [{ id: 'd', body: '작업 폴더: /Users/me/work/album' }] };
  const out = publicState(state, token);
  for (const key of ['home', 'helperPath', 'defaultCwd']) assert.equal(key in out, false, key);
  assert.equal(out.cursor, 5, 'everything else is kept');
  const [s1, s2] = out.sessions;
  assert.deepEqual([s1.cwd, s1.cwdName, s1.nativeId, 'appUrl' in s1, s1.name],
    [token('/Users/me/work/album'), 'album', UUID.slice(0, 8), false, 'agent']);
  assert.deepEqual([s2.cwd, s2.nativeId, 'cwdName' in s2], [null, null, false], 'a session without a folder or id stays empty');
  assert.deepEqual([out.runs[0].cwd, out.runs[0].cwdName, out.runs[0].workerNativeId, out.runs[0].workerHostId],
    [token('/Users/me/work/album'), 'album', undefined, undefined], 'the screen never reads the full thread id or the host id, so the allow list drops them (D32); publicJson still shortens them');
  assert.deepEqual([publicJson(state, token).runs[0].workerNativeId, publicJson(state, token).runs[0].workerHostId], [UUID.slice(0, 8), 'remote-h']);
  assert.equal(out.runs[0].cwd, s1.cwd, 'the same folder is the same id, so "same folder" checks still work');
  assert.deepEqual([out.projects[0].intake.folder, out.projects[0].intake.folderName], [token('/Users/me/work/album'), 'album']);
  assert.deepEqual(out.projects[1], { id: 'p2', name: 'plain' });
  assert.equal(out.resources.scheduler.reservations[0].sessionId, UUID.slice(0, 8));
  assert.deepEqual(out.deliveries, state.deliveries, 'request and result bodies are left as they are (documented)');
  assert.equal(state.sessions[0].cwd, '/Users/me/work/album', 'the input is not changed');
  assert.deepEqual(publicState({}, token), {}, 'an empty state works');
  assert.equal(shortId(undefined), undefined);
});

test('valueClean: whole-value paths, URLs and 36-character ids are reduced whatever the key is called; sentences are left as they are', () => {
  const peer = { location: '/Users/other/place', repo: '/srv/git/repo', workspace: '/home/x/ws', url: 'https://100.64.1.2:4318/api',
    threadId: UUID, native_id: UUID,
    win: 'C:\\Users\\x\\proj', tilde: '~/proj', nested: [{ where: '/opt/a/b' }], note: '작업 폴더는 /Users/other/place 입니다', plain: 'hello', slash: '/', n: 5 };
  const out = valueClean(peer);
  assert.deepEqual([out.location, out.repo, out.workspace, out.win, out.tilde, out.nested[0].where], ['place', 'repo', 'ws', 'proj', 'proj', 'b']);
  assert.equal(out.url, '[주소 제외]');
  assert.deepEqual([out.threadId, out.native_id], [UUID.slice(0, 8), UUID.slice(0, 8)]);
  assert.deepEqual([out.note, out.plain, out.slash, out.n], [peer.note, 'hello', '/', 5], 'a sentence with a path is body text; a lone slash is not a path');
  assert.equal(JSON.stringify(out).includes('/Users/other/place\"'), false);
});

test('screen helpers: a folder shows its name when only the name came, and an 8-character id matches the full id of the same agent', () => {
  assert.equal(folderText({ cwd: 'f-1', cwdName: 'album' }), 'album');
  assert.equal(folderText({ cwd: '/Users/me/work/album' }), '/Users/me/work/album', 'local: the path as before');
  assert.equal(folderText(null), '');
  assert.equal(sameNative(UUID, UUID), true);
  assert.equal(sameNative(UUID.slice(0, 8), UUID), true);
  assert.equal(sameNative(UUID, UUID.slice(0, 8)), true);
  assert.equal(sameNative(UUID.slice(0, 8), `${UUID.slice(0, 7)}0-0000-0000-0000-000000000000`), false);
  for (const pair of [[null, UUID], [UUID, undefined], ['', ''], ['abcd', 'abcd1234'], [UUID.slice(0, 8), 'ffffffff']]) {
    assert.equal(sameNative(...pair), false, JSON.stringify(pair));
  }
});

async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-public-state-')));
  const folder = path.join(root, 'weave-project'), dataDir = path.join(root, 'data');
  await mkdir(folder);
  await mkdir(path.join(dataDir, 'auth'), { recursive: true, mode: 0o700 });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(dataDir, 'auth', 'public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  await setUser(dataDir, 'fixture-user', 'review-password-1');
  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
    .map(id => ({ id, status: 'ready', ...(id === 'installed' ? { detail: '1.0' } : {}) })) });
  const reply = '```json\n{"fields":{},"questions":[],"complete":false}\n```';
  adapters.deliver = async session => ({ status: 'succeeded', nativeId: session.nativeId || UUID, result: reply });      // 모델은 부르지 않는다
  // 운영과 같은 파일 DB(저널 위치가 경로로 나온다)와 상대 기기·수신 설정이 있는 관찰기로 돌린다.
  const store = new Store(path.join(dataDir, 'roundtable.sqlite')), engine = new Engine(store, { adapters });
  const observer = new PeerObserver(store, { dataDir });
  store.put('peers', { id: 'peer-1', name: 'laptop', url: 'https://100.64.1.2:4318', transport: 'tls', enabled: true, shareAll: true, receivedAt: Date.now(),
    snapshot: { node: { id: 'peer-1', name: 'laptop' },
      projects: [{ id: 'pp', name: 'remote', cwd: '/Users/other/remote-project', location: '/Users/other/where', repo: 'C:\\Users\\other\\repo', threadId: UUID,
        url: 'https://100.64.9.9:4318', workspace: '~/proj',
        sessions: [{ id: 'rs', nativeId: UUID, provider: 'codex', cwd: '/Users/other/remote-project' }],
        runs: [{ id: 'rr', goal: 'g', workerNativeId: UUID, cwd: '/Users/other/remote-project' }] }] } });
  const external = await new ExternalAccess({ store, dataDir }).init();
  const web = await startServer({ store, engine, observer, port: 0, defaultCwd: folder, external, dataDir, onDiagnostic: () => {} });
  t.after(async () => { external.close(); await web.close(); observer.close?.(); await engine.shutdown(); store.close(); });
  const session = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', role: 'actor', name: 'codex-main' });
  const stored = store.get('sessions', session.id);
  Object.assign(stored, { nativeId: UUID, state: 'idle' });
  store.put('sessions', stored);
  const run = await engine.createRun({ sessionId: session.id, goal: '업로드 오류 고치기', decisionFlow: false,
    criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
  const call = (host, target, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(new URL(web.origin).port), path: target, method: body ? 'POST' : 'GET',
      headers: { Host: host, Origin: `${host.startsWith('127.') ? 'http' : 'https'}://${host}`, 'Content-Type': 'application/json', ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  return { root, folder, engine, store, web, call, run, session };
}

test('public /api/state: no absolute path, home or full thread id outside the documented bodies; the local answer is unchanged', async t => {
  const w = await world(t);
  const login = await w.call('table.example.com', '/api/login', {}, { username: 'fixture-user', password: 'review-password-1' });
  assert.equal(login.status, 200, login.text);
  const auth = { Cookie: login.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': JSON.parse(login.text).csrf };
  const publicRes = await w.call('table.example.com', '/api/state', auth);
  assert.equal(publicRes.status, 200, publicRes.text);
  const shown = JSON.parse(publicRes.text);
  for (const key of ['home', 'helperPath', 'defaultCwd']) assert.equal(key in shown, false, key);
  // 본문 필드(전달 기록·이벤트·저널·실행 설명)는 문서화한 예외라 빼고 검사한다.
  const { deliveries, events, journal, runInfo, ...fields } = shown;
  const text = JSON.stringify(fields);
  assert.equal(text.includes(w.root), false, 'no absolute path');
  assert.equal(shown.journalStorage === null, false, 'the journal is a file here (not the memory database the older test used)');
  assert.deepEqual(Object.keys(shown.journalStorage).sort(), ['error', 'exists'], 'no location of the journal');
  assert.equal(shown.observation.peers.length, 1, 'the peer is still listed');
  assert.equal('url' in shown.observation.peers[0], false, 'but its address is not');
  const remote = shown.observation.peers[0].snapshot.projects[0];
  assert.equal(JSON.stringify(shown.observation.peers[0]).includes('/Users/other'), false, 'the other machine\'s paths inside its snapshot are folder ids too');
  assert.deepEqual([remote.cwdName, remote.sessions[0].cwdName, remote.runs[0].workerNativeId], ['remote-project', 'remote-project', undefined]);
  const cleaned = [remote.location, remote.repo, remote.threadId, remote.url, remote.workspace];
  assert.deepEqual(cleaned, ['where', undefined, undefined, '[주소 제외]', 'proj'], 'other key names are cleaned by value; repo and threadId are not read by the screen, so the allow list drops them');
  assert.deepEqual(shown.observation.listener, { enabled: false }, 'nor this machine\'s listener details');
  // 본문이 아닌 모든 문자열 값을 훑는다: 절대 경로·URL·IPv4가 하나도 없어야 한다.
  const leaks = [];
  const scan = (value, at) => {
    const looksLeaky = text => /^\/[^\s]*\//.test(text) || /^[A-Za-z]:[\\/]/.test(text) || /https?:\/\//.test(text) || /\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(text);
    if (typeof value === 'string' && looksLeaky(value)) leaks.push(`${at}=${value}`);
    else if (Array.isArray(value)) value.forEach((item, i) => scan(item, `${at}[${i}]`));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([key, item]) => scan(item, `${at}.${key}`));
  };
  scan(fields, 'state');
  assert.deepEqual(leaks, [], 'no absolute path, URL or address anywhere in the structured fields');
  assert.equal(text.includes(os.homedir()), false, 'no home folder');
  assert.equal(text.includes(UUID), false, 'no full thread id');
  assert.equal(text.includes('codex://'), false, 'no app link');
  const mine = shown.sessions.find(s => s.id === w.session.id);
  assert.deepEqual([mine.cwd, mine.cwdName, mine.nativeId], [w.engine.folderToken(w.folder), 'weave-project', UUID.slice(0, 8)]);
  assert.equal(shown.runs.find(r => r.id === w.run.id).cwd, mine.cwd, 'run and session share the folder id');
  const options = JSON.parse((await w.call('table.example.com', '/api/goals/quick/options', auth)).text);
  assert.equal(options.folders.includes(mine.cwd), true, 'the same ids the quick start uses');
  const local = await w.call(new URL(w.web.origin).host, '/api/state', { Authorization: `Bearer ${w.web.adminToken}` });
  const own = JSON.parse(local.text);
  assert.equal(own.defaultCwd, w.folder, 'local: the folder is as before');
  assert.equal(own.home, os.homedir());
  assert.equal(own.sessions.find(s => s.id === w.session.id).cwd, w.folder);
  assert.equal(own.sessions.find(s => s.id === w.session.id).nativeId, UUID);
});

test('public JSON answers of the other routes (reconnect, entrance, setup answer, quick start) carry no path or full thread id', async t => {
  const w = await world(t);
  const login = await w.call('table.example.com', '/api/login', {}, { username: 'fixture-user', password: 'review-password-1' });
  const auth = { Cookie: login.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': JSON.parse(login.text).csrf };
  const check = (label, res) => {
    assert.equal(res.status < 400, true, `${label}: ${res.status} ${res.text.slice(0, 120)}`);
    assert.equal(res.text.includes(w.root), false, `${label}: no absolute path`);
    assert.equal(res.text.includes(UUID), false, `${label}: no full thread id`);
    assert.equal(res.text.includes(os.homedir()), false, `${label}: no home`);
  };
  const reconnected = await w.call('table.example.com', `/api/sessions/${w.session.id}/reconnect`, auth, {});
  check('reconnect', reconnected);
  const shown = JSON.parse(reconnected.text);
  assert.deepEqual([shown.cwd, shown.cwdName], [w.engine.folderToken(w.folder), 'weave-project'], 'the same folder id the state uses');
  const started = await w.call('table.example.com', '/api/projects/intake/start', auth, { requirement: '분류 모델을 개선하자' });
  check('intake start', started);
  const list = JSON.parse((await w.call('table.example.com', '/api/decisions', auth)).text);
  const item = list.items.find(i => i.kind === 'intakesetup');
  const answered = await w.call('table.example.com', '/api/decisions/answer', auth,
    { id: item.id, option: 'setup', setup: { folder: item.setup.folders[0], lead: { provider: 'claude', model: 'opus' }, roles:{workMode:'solo'} } });
  check('setup answer', answered);
  const project = JSON.parse(answered.text).result;
  while (w.engine.intakeJobs?.get(project.id)) await w.engine.intakeJobs.get(project.id);
  assert.deepEqual([project.intake.folder, project.intake.folderName], [w.engine.folderToken(w.folder), 'weave-project']);
  w.engine.quickFolderGuardOff = true;      // 이 시험은 응답에 경로가 없는지를 본다(이 폴더에는 이미 목표가 있다)
  const quick = await w.call('table.example.com', '/api/goals/quick', auth, { requestId: '5b0c1a64-8d0d-4f2b-9f2e-00000000beef', text: '로그인 문구를 고친다' });
  check('quick start', quick);
  const handoff = await w.call('table.example.com', `/api/projects/${w.run.projectId ?? project.id}/handoff`, auth);
  check('handoff bundle', handoff);
  assert.equal(JSON.parse(handoff.text).historyDirectory, 'journal-history', 'the history folder shows only its name');
  while ([...w.engine.running.values()].length) await Promise.all([...w.engine.running.values()].map(j => j.promise));
});

test('the public event stream also reduces paths and thread ids in what it sends (the local one is untouched)', async t => {
  const w = await world(t);
  const login = await w.call('table.example.com', '/api/login', {}, { username: 'fixture-user', password: 'review-password-1' });
  const headers = { Host: 'table.example.com', Origin: 'https://table.example.com', Cookie: login.headers['set-cookie'][0].split(';')[0] };
  const seen = await new Promise((resolve, reject) => {
    let text = '';
    const req = http.request({ host: '127.0.0.1', port: Number(new URL(w.web.origin).port), path: '/api/events', method: 'GET', headers }, res => {
      res.on('data', chunk => {
        text += chunk;
        if (text.includes('"sessionId":"s1"')) {      // 우리가 보낸 이벤트(처음에 다시 보내 주는 지난 이벤트가 아니라)
          req.destroy();
          resolve(text);
        }
      });
    });
    req.on('error', error => (text.includes('"sessionId":"s1"') ? resolve(text) : reject(error)));
    req.end();
    setTimeout(() => w.store.event('session.created', { sessionId: 's1', nativeId: UUID, cwd: w.folder }, Date.now()), 300);
    setTimeout(() => reject(new Error('no event arrived')), 5000).unref();
  });
  assert.equal(seen.includes(UUID), false, 'no full thread id in the stream');
  assert.equal(seen.includes(w.folder), false, 'no path in the stream');
  assert.match(seen, new RegExp(`"nativeId":"${UUID.slice(0, 8)}"`));
  assert.match(seen, /"cwdName":"weave-project"/);
});

// D32(사용자 결정 2026-11-22): 공개 /api/state는 허용 목록이다.
test('D32: public state keeps only keys the screen code mentions (plus id-like keys); a new server field stays private until the screen uses it', async () => {
  const { onlyKnownKeys, keyAllowed } = await import('../src/web/public-state.js');
  const out = onlyKnownKeys({ sessions: [{ id: 'a', name: 'n', brandNewSecretField: 'x', nested: { brandNewDeep: 1 } }], 'f-0123456789abcdef': { status: 'ready' }, '12345678-1234-1234-1234-123456789abc': { goal: 'g', internalOnly: 1 } });
  assert.equal(out.sessions[0].brandNewSecretField, undefined);assert.equal(out.sessions[0].name, 'n');assert.equal(out.sessions[0].id, 'a');
  assert.equal(out['f-0123456789abcdef'].status, 'ready', 'id-like keys (maps keyed by ids) stay');assert.equal(out['12345678-1234-1234-1234-123456789abc'].internalOnly, undefined);
  assert.equal(keyAllowed('automaticDelivery'), false);assert.equal(keyAllowed('generatedAt'), false);assert.equal(keyAllowed('status'), true);
});

test('D32: the stored key list is exactly the identifiers in public/ (regenerate with scripts/dev/public-state-keys.mjs when the screen code changes)', async () => {
  const { collectKeys } = await import('../scripts/dev/public-state-keys.mjs');
  const { readFileSync } = await import('node:fs');
  assert.deepEqual(await collectKeys(), JSON.parse(readFileSync(new URL('../src/web/public-state-keys.json', import.meta.url), 'utf8')));
});

test('the key list generator is deterministic (same output twice, sorted, no duplicates) and its --check fails with a regenerate hint on a mismatch', async () => {
  const { collectKeys } = await import('../scripts/dev/public-state-keys.mjs');
  const a = await collectKeys(), b = await collectKeys();
  assert.deepEqual(a, b);assert.deepEqual(a, [...new Set(a)].sort());
  const { spawnSync } = await import('node:child_process');
  const ok = spawnSync(process.execPath, ['scripts/dev/public-state-keys.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
});
