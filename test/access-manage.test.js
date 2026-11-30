import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { ExternalAccess, setUser } from '../src/web/external-access.js';
import { accessOf } from '../src/goals/access-grants.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// WO-11c 서버: 허용된 접근 목록·철회·수동 추가. 철회는 공개 주소에서도, 추가는 이 기기 앞에서만. 별칭은 가상 이름, 모델 호출 없음.
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-manage-')));
  const dataDir = path.join(root, 'data');
  await mkdir(path.join(dataDir, 'auth'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(dataDir, 'auth', 'public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  await setUser(dataDir, 'fixture-user', 'review-password-1');
  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: [] });
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = dataDir;
  const external = await new ExternalAccess({ store, dataDir }).init();
  const web = await startServer({ store, engine, port: 0, defaultCwd: root, external, dataDir, onDiagnostic: () => {} });
  t.after(async () => { external.close(); await web.close(); await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'Album' });
  const call = (host, target, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(new URL(web.origin).port), path: target, method: body === undefined ? 'GET' : 'POST',
      headers: { Host: host, Origin: `${host.startsWith('127.') ? 'http' : 'https'}://${host}`, 'Content-Type': 'application/json', ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString();
        resolve({ status: res.statusCode, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() });
      });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const local = new URL(web.origin).host, localAuth = { Authorization: `Bearer ${web.adminToken}` };
  const login = await call('table.example.com', '/api/login', {}, { username: 'fixture-user', password: 'review-password-1' });
  const publicAuth = { Cookie: login.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': login.json.csrf };
  return { root, dataDir, engine, store, project, call, local, localAuth, publicAuth };
}

test('list, revoke and add: a revoke takes effect at once, an entry can be granted again by hand, only ssh and network can be added', async t => {
  const w = await world(t), id = w.project.id;
  assert.deepEqual(await w.engine.listAccessGrants(id), [], 'no file, no grants');
  await assert.rejects(w.engine.listAccessGrants('nope'), error => error.status === 404);
  const added = await w.engine.addAccessGrant(id, { kind: 'ssh', value: 'Lab-Box' });
  assert.equal(added.status, 'granted');
  await w.engine.addAccessGrant(id, { kind: 'network', value: 'ignored' });
  const list = await w.engine.listAccessGrants(id);
  assert.deepEqual(list.map(g => [g.kind, g.value, g.status, g.source, g.decidedBy]),
    [['ssh', 'Lab-Box', 'granted', 'manual', 'local'], ['network', 'all', 'granted', 'manual', 'local']]);
  assert.deepEqual(Object.keys(list[0]).sort(), ['decidedAt', 'decidedBy', 'id', 'kind', 'proposedAt', 'quote', 'revokedAt', 'source', 'status', 'value']);
  const twin = w.engine.addAccessGrant(id, { kind: 'ssh', value: 'lab-box' });
  await assert.rejects(twin, error => error.status === 409, 'the same host in another case is a duplicate');
  assert.equal((await w.engine.listAccessGrants(id)).length, 2);
  const bads = [{ kind: 'folder', value: '/data' }, { kind: 'rsh', value: 'x' }, { kind: 'ssh', value: '-oProxyCommand=x' }, { kind: 'ssh' }, null, 'ssh'];
  for (const bad of bads) {
    await assert.rejects(w.engine.addAccessGrant(id, bad), /.+/, JSON.stringify(bad));
  }
  assert.deepEqual((await w.engine.accessFor({ projectId: id })).ssh, ['Lab-Box'], 'the rule keeps the case as written');
  const revoked = await w.engine.revokeAccessGrant(id, added.grantId);
  assert.deepEqual(revoked, { grantId: added.grantId, status: 'revoked' });
  const after = (await w.engine.listAccessGrants(id)).find(g => g.id === added.grantId);
  assert.deepEqual([after.status, typeof after.revokedAt], ['revoked', 'number']);
  const networkId = (await w.engine.listAccessGrants(id)).find(g => g.kind === 'network').id;
  assert.deepEqual(accessOf(await w.engine.readAccessGrants(id)), { ssh: [], network: true, ids: [networkId] }, 'only the network grant is left');
  await assert.rejects(w.engine.revokeAccessGrant(id, added.grantId), error => error.status === 409, 'a second revoke');
  await assert.rejects(w.engine.revokeAccessGrant(id, 'no-such'), error => error.status === 409);
  const again = await w.engine.addAccessGrant(id, { kind: 'ssh', value: 'lab-box' });
  assert.equal(again.grantId, added.grantId, 'the same entry is granted again (in the case just typed), not a second one');
  assert.equal((await w.engine.listAccessGrants(id)).find(g => g.id === added.grantId).value, 'lab-box');
  assert.equal((await w.engine.listAccessGrants(id)).length, 2);
  assert.equal(JSON.stringify(w.store.events(0, 5000)).includes('lab-box'), false, 'no event carries the value');
});

test('a proposal cannot be revoked, a refused one can be granted by hand, and adding and revoking at the same moment both persist', async t => {
  const w = await world(t), id = w.project.id;
  await w.engine.proposeAccess(id, 'ssh lab-box 와 ssh gpu-box', 'goal-user');
  const [one, two] = (await w.engine.listAccessGrants(id));
  await assert.rejects(w.engine.revokeAccessGrant(id, one.id), error => error.status === 409, 'only a granted entry can be revoked');
  const item = w.engine.accessItems().find(i => i.grantId === one.id);
  await w.engine.answerDecision({ id: item.id, option: 'deny' });
  const regranted = await w.engine.addAccessGrant(id, { kind: 'ssh', value: one.value });
  assert.equal(regranted.grantId, one.id);
  assert.equal((await w.engine.listAccessGrants(id)).find(g => g.id === one.id).source, 'manual');
  const other = w.engine.accessItems().find(i => i.grantId === two.id);
  await w.engine.answerDecision({ id: other.id, option: 'grant' });
  await Promise.all([w.engine.revokeAccessGrant(id, two.id), w.engine.addAccessGrant(id, { kind: 'network' })]);
  const done = await w.engine.listAccessGrants(id);
  assert.deepEqual(done.map(g => [g.kind, g.status]).sort(), [['network', 'granted'], ['ssh', 'granted'], ['ssh', 'revoked']]);
});

test('over HTTP: the local screen and the public address can both list, add and revoke (the public ones are recorded as public)', async t => {
  const w = await world(t), id = w.project.id, url = suffix => `/api/projects/${id}/access${suffix}`;
  const added = await w.call(w.local, url('/add'), w.localAuth, { kind: 'ssh', value: 'lab-box' });
  assert.equal(added.status, 200, added.text);
  const listed = await w.call(w.local, url(''), w.localAuth);
  assert.deepEqual(listed.json.grants.map(g => [g.kind, g.value, g.status]), [['ssh', 'lab-box', 'granted']]);
  const publicList = await w.call('table.example.com', url(''), w.publicAuth);
  assert.equal(publicList.status, 200, 'the public address can read the list');
  assert.equal(publicList.json.grants[0].value, 'lab-box');
  const publicAdd = await w.call('table.example.com', url('/add'), w.publicAuth, { kind: 'network' });
  assert.equal(publicAdd.status, 200, publicAdd.text);
  assert.equal((await w.engine.listAccessGrants(id)).find(g => g.kind === 'network').decidedBy, 'public');
  const publicRevoke = await w.call('table.example.com', url('/revoke'), w.publicAuth, { grantId: added.json.grantId });
  assert.equal(publicRevoke.status, 200, publicRevoke.text);
  const events = w.store.events(0, 5000).filter(e => e.kind === 'project.access_revoked');
  assert.equal(events.at(-1).data?.by ?? events.at(-1).payload?.by, 'public', 'who revoked is recorded');
  assert.equal((await w.call(w.local, url('/revoke'), w.localAuth, { grantId: added.json.grantId })).status, 409, 'already revoked');
  assert.equal((await w.call(w.local, `/api/projects/missing/access`, w.localAuth)).status, 404);
});

test('a broken grants file makes the list refuse (403/409) without exposing the path, and nothing can be revoked or added through it', async t => {
  const w = await world(t), id = w.project.id;
  await w.engine.addAccessGrant(id, { kind: 'ssh', value: 'lab-box' });
  await chmod(path.join(w.dataDir, 'projects', id, 'access-grants.json'), 0o644);
  const listed = await w.call(w.local, `/api/projects/${id}/access`, w.localAuth);
  assert.equal([403, 409].includes(listed.status), true, `a file with open permissions is refused: ${listed.status} ${listed.text.slice(0, 100)}`);
  assert.equal(listed.text.includes(w.root), false);
  await assert.rejects(w.engine.addAccessGrant(id, { kind: 'network' }), /.+/);
  await assert.rejects(w.engine.revokeAccessGrant(id, 'x'), /.+/);
});

test('adding from the phone is allowed at the engine too, and recorded as public', async t => {
  const w = await world(t);
  const added = await w.engine.addAccessGrant(w.project.id, { kind: 'ssh', value: 'gpu-box' }, { actor: PUBLIC_ACTOR });
  const entry = (await w.engine.listAccessGrants(w.project.id)).find(g => g.id === added.grantId);
  assert.deepEqual([entry.status, entry.source, entry.decidedBy], ['granted', 'manual', 'public']);
});

test('without a data folder the list is empty (not an error), and nothing can be written', async t => {
  const w = await world(t);
  w.engine.dataDir = null;
  assert.deepEqual(await w.engine.listAccessGrants(w.project.id), []);
  await assert.rejects(w.engine.addAccessGrant(w.project.id, { kind: 'network' }), /.+/);
});

test('ssh alias chips: the local screen gets the config aliases without wildcards, the public address and its events get none', async t => {
  const w = await world(t);
  const config = path.join(w.root, 'ssh-config');
  await writeFile(config, 'Host *\n  ForwardAgent no\nHost lab-box gpu-?? !skip\n  HostName x\nhost Second-Box\n  User u\nHost *.corp\n');
  w.engine.sshConfigFile = config;
  const local = await w.call(w.local, '/api/ssh-aliases', w.localAuth);
  assert.equal(local.status, 200, local.text);
  assert.deepEqual(local.json, { local: true, aliases: ['Second-Box', 'lab-box'] });
  const pub = await w.call('table.example.com', '/api/ssh-aliases', w.publicAuth);
  assert.equal(pub.status, 200, pub.text);
  assert.deepEqual(pub.json, { local: false, aliases: [] });
  assert.equal(/lab-box|Second-Box/.test(JSON.stringify((await w.call('table.example.com', '/api/state', w.publicAuth)).json)), false,
    'the public state never carries the list');
});

test('delete routes: the check, the stop and the delete work from the public address too and the delete is recorded as public', async t => {
  const w = await world(t);
  const id = w.project.id, other = w.engine.createProject({ name: 'Next' });
  const checked = await w.call('table.example.com', `/api/projects/${id}/delete-check`, w.publicAuth);
  assert.equal(checked.status, 200, checked.text);
  assert.deepEqual([checked.json.canDelete, checked.json.sessions], [true, 0]);
  assert.equal((await w.call('table.example.com', `/api/projects/${id}/stop`, w.publicAuth, {})).json.stopped, 0);
  const gone = await w.call('table.example.com', `/api/projects/${id}/delete`, w.publicAuth, {});
  assert.equal(gone.status, 200, gone.text);
  assert.equal(w.store.get('projects', id), null);
  assert.equal(w.store.events(0, 1000).filter(e => e.kind === 'project.deleted').at(-1).data.by, 'public');
  assert.equal((await w.call('table.example.com', `/api/projects/${id}/delete`, w.publicAuth, {})).status, 404);
  assert.equal((await w.call(w.local, `/api/projects/${other.id}/delete`, w.localAuth, {})).status, 200);
});

test('intake page routes: drafts and sending work from the public address; a missing required answer is a 409 naming the question; suggestions respect ' +
  'the limits', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Intake' });
  const question = (id, over) => ({ id, field: 'scope_in', question: `질문 ${id}`, why: '', options: [], recommended: null, recommendedSource: null,
    blocking: false, status: 'open', round: 1, ...over });
  project.intake = { status: 'waiting', requirement: '요구사항', folder: w.root, lead: { provider: 'claude', model: 'opus', effort: null, sessionId: 'none' },
    round: 3,
    spec: {}, sources: {}, firstGoals: [], questions: [question('a', { blocking: true }), question('b', { field: 'done' })] };
  w.store.put('projects', project);
  const call = (action, body) => w.call('table.example.com', `/api/projects/${project.id}/intake/${action}`, w.publicAuth, body);
  const blocked = await call('submit', {});
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /꼭 필요한 질문에 먼저 답하세요: "질문 a"/);
  assert.equal((await call('draft', { questionId: 'a', answer: '범위' })).status, 200);
  const missing = await call('submit', {});
  assert.match(missing.json.error, /답하지 않은 질문이 있습니다: "질문 b"/);
  assert.equal((await call('draft', { questionId: 'b', later: true })).status, 200);
  assert.equal((await call('draft', { questionId: 'b', clear: true })).status, 200);
  const suggested = await call('suggest', { questionId: 'a' });
  assert.match(suggested.json.error, /총괄 에이전트가 다른 일을 하고 있습니다|에이전트를 찾을 수 없습니다/, 'no per-round limit any more: it goes on to the lead session checks');
  assert.equal((await call('recommended', {})).status, 200);
  const shown = await w.call('table.example.com', '/api/state', w.publicAuth);
  assert.equal(shown.json.projects.find(p => p.id === project.id).intake.questions[0].draft.value, '범위', 'the draft is part of the state the page reads');
  assert.equal((await call('finish', {})).status, 200, 'finishing is allowed from the phone');
  assert.equal((await call('finish', {})).status, 409, 'and only once');
});

test('terminal routes: opening is refused from the public address, giving back is allowed there; the local screen opens with the injected runner', async t => {
  const w = await world(t);
  const work = path.join(w.root, 'work');
  await mkdir(work);
  const session = await w.engine.createSession({ provider: 'claude', cwd: work, mode: 'workspace-write', name: 'T' });
  session.nativeId = '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de';
  session.state = 'idle';
  w.store.put('sessions', session);
  const opened = [];
  w.engine.terminalPlatform = 'darwin';
  w.engine.terminalRunner = async (command, args) => { opened.push([command, args.at(-1)]); return { code: 0, stdout: '', stderr: '' }; };
  const open = await w.call('table.example.com', `/api/sessions/${session.id}/terminal`, w.publicAuth, {});
  assert.equal(open.status, 403, open.text);
  assert.equal(opened.length, 0);
  const local = await w.call(w.local, `/api/sessions/${session.id}/terminal`, w.localAuth, {});
  assert.equal(local.status, 200, local.text);
  assert.equal(local.json.state, 'terminal');
  assert.deepEqual(opened, [['osascript', session.nativeId]]);
  const back = await w.call('table.example.com', `/api/sessions/${session.id}/terminal/release`, w.publicAuth, {});
  assert.equal(back.status, 200, back.text);
  assert.equal(back.json.state, 'idle');
  const events = w.store.events(0, 200);
  assert.deepEqual(events.filter(e => e.kind === 'session.terminal_opened').map(e => e.data.by), ['local']);
  assert.deepEqual(events.filter(e => e.kind === 'session.terminal_closed').map(e => e.data.by), ['public']);
});

test('ssh aliases are not read from a symbolic link or an oversized file', async t => {
  const w = await world(t);
  const { writeFile: write, symlink: link } = await import('node:fs/promises');
  const real = path.join(w.root, 'real-config'), linked = path.join(w.root, 'linked-config'), big = path.join(w.root, 'big-config');
  await write(real, 'Host gpu-box\n');
  await link(real, linked);
  await write(big, `Host gpu-box\n${'#'.repeat(1024 * 1024)}`);
  w.engine.sshConfigFile = real;
  assert.deepEqual([...await w.engine.sshAliases()], ['gpu-box']);
  w.engine.sshConfigFile = linked;
  assert.equal((await w.engine.sshAliases()).size, 0, 'a link is refused');
  w.engine.sshConfigFile = big;
  assert.equal((await w.engine.sshAliases()).size, 0, 'over 1MB is refused');
});

test('a revocation records who revoked it in the grant record and the line shows it', async t => {
  const w = await world(t), id = w.project.id;
  const added = await w.engine.addAccessGrant(id, { kind: 'ssh', value: 'gpu-box' });
  await w.engine.revokeAccessGrant(id, added.grantId, { actor: PUBLIC_ACTOR });
  const [saved] = await w.engine.listAccessGrants(id);
  assert.deepEqual([saved.status, saved.decidedBy, saved.revokedBy], ['revoked', 'local', 'public']);
  const { renderGrantsCard } = await import('../public/views/render-grants.js');
  assert.match(renderGrantsCard([saved]), /철회 \d{4}-\d{2}-\d{2} · 공개 주소에서/);
});

test('title and requirement routes work from the public address and are recorded as public', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Old' });
  project.intake = { status: 'waiting', requirement: '처음 요구사항', folder: w.root, lead: { provider: 'claude', model: 'opus', effort: null, sessionId: 'none' },
    round: 1,
    spec: {}, sources: {}, firstGoals: [], questions: [] };
  w.store.put('projects', project);
  const call = (target, body) => w.call('table.example.com', `/api/projects/${project.id}/${target}`, w.publicAuth, body);
  const renamed = await call('title', { title: '  고친\n제목 ' });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.project.name, '고친 제목');
  assert.equal((await call('title', { title: '' })).status, 400);
  const revised = await call('intake/requirement', { text: '고친 요구사항' });
  assert.equal(revised.status, 200, revised.text);
  assert.equal(revised.json.project.intake.requirement, '고친 요구사항');
  assert.equal((await call('intake/requirement', { text: '' })).status, 400);
  const events = w.store.events(0, 300);
  assert.deepEqual(events.filter(e => e.kind === 'project.renamed').map(e => e.data.by), ['public']);
  assert.deepEqual(events.filter(e => e.kind === 'project.requirement_revised').map(e => e.data.by), ['public']);
});

test('safe-command settings: listed with the grants, changeable locally and from the public address, bad input and unknown projects refused', async t => {
  const w = await world(t), id = w.project.id, url = `/api/projects/${id}/safe-commands`;
  const list = await w.call(w.local, `/api/projects/${id}/access`, w.localAuth);
  assert.equal(list.status, 200);
  assert.equal(list.json.safe.enabled, true);
  const local = await w.call(w.local, url, w.localAuth, { item: { id: 'cat', on: false } });
  assert.equal(local.status, 200);
  assert.equal(local.json.safe.groups.flatMap(g => g.items).find(i => i.id === 'cat').on, false);
  const pub = await w.call('table.example.com', url, w.publicAuth, { add: 'make lint' });
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.json.safe.extra.map(x => [x.value, x.addedBy]), [['make lint', 'public']]);
  assert.equal((await w.call(w.local, url, w.localAuth, { add: 'rm -rf' })).status, 400);
  assert.equal((await w.call(w.local, url, w.localAuth, { add: 'make lint' })).status, 409);
  assert.equal((await w.call(w.local, '/api/projects/nope/safe-commands', w.localAuth, { enabled: false })).status, 404);
  assert.equal((await w.call(w.local, url, {}, { enabled: false })).status, 401, 'no login, no change');
  assert.equal((await w.call(w.local, `/api/projects/${id}/access`, w.localAuth)).json.safe.extra.length, 1);
});

test('new-goal options carry the spec defaults; the spec-goal route answers 404 / 409 / 400 and is open to the public address', async t => {
  const w = await world(t), id = w.project.id, requestId = '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de';
  const plain = await w.call(w.local, `/api/goals/quick/options?projectId=${id}`, w.localAuth);
  assert.equal(plain.status, 200);
  assert.equal(plain.json.specDefaults, null, 'no confirmed spec');
  assert.equal((await w.call(w.local, '/api/goals/quick/options?projectId=../x', w.localAuth)).json.specDefaults, undefined, 'a bad id is ignored');
  const saved = w.store.get('projects', id);
  const spec = { scope_in: '업로드 오류 수정', workMode: '혼자', limits: '60' };
  saved.intake = { status: 'confirmed', folder: w.root, lead: { provider: 'claude' }, sources: {}, spec };
  w.store.put('projects', saved);
  const found = (await w.call(w.local, `/api/goals/quick/options?projectId=${id}`, w.localAuth)).json.specDefaults;
  assert.deepEqual([found.title, found.preset, found.minutes, found.completion], ['업로드 오류 수정', 'solo', 60, 'confirm']);
  assert.equal(JSON.stringify(found).includes(w.root), false, 'no folder path in the answer');
  const url = `/api/projects/${id}/goal-from-spec`;
  assert.equal((await w.call(w.local, url, w.localAuth, { requestId: 'nope' })).status, 400);
  assert.equal((await w.call(w.local, '/api/projects/missing/goal-from-spec', w.localAuth, { requestId })).status, 404);
  assert.equal((await w.call(w.local, url, {}, { requestId })).status, 401, 'no login, no goal');
  const other = w.engine.createProject({ name: 'Plain' });
  const refused = await w.call('table.example.com', `/api/projects/${other.id}/goal-from-spec`, w.publicAuth, { requestId });
  assert.equal(refused.status, 409, 'the public address reaches the rule (no spec), it is not blocked outright');
});
