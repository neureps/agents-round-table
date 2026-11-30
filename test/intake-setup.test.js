import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { tempName } from '../src/goals/intake-setup.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// WO-10f: 홈 입구는 접수. 문장 하나로 'setup' 프로젝트를 만들고(모델 호출 0), 결정함이 총괄·폴더를 물은 뒤에야 접수(asking)로 넘어간다.
const REQ = '분류 모델을 개선하자';
const NATIVE = '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de';
const question = { field: 'scope_in', question: '어떤 점을 개선하나요?', blocking: true };
const reply = '```json\n' + JSON.stringify({ fields: {}, questions: [question], keyword: 'improve-model', complete: false }) + '\n```';
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-setup-')));
  const folder = path.join(root, 'weave'), data = path.join(root, 'data');
  await mkdir(folder);
  const adapters = new CliAdapters(), calls = [];
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
    .map(id => ({ id, status: 'ready', ...(id === 'installed' ? { detail: '1.0' } : {}) })) });
  adapters.deliver = async (session, delivery) => {
    calls.push({ session, delivery });
    return { status: 'succeeded', nativeId: session.nativeId || NATIVE, result: reply };
  };
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = data;
  t.after(async () => { await engine.shutdown(); store.close(); });
  const settle = async projectId => {
    while (engine.intakeJobs?.get(projectId)) await engine.intakeJobs.get(projectId);
    return store.get('projects', projectId);
  };
  const setupItem = (services = {}) => engine.decisions({ defaultCwd: folder, ...services }).items.find(i => i.kind === 'intakesetup');
  const answer = (item, option, setup, services = {}) => engine.answerDecision({ id: item.id, option, ...(setup ? { setup } : {}) },
    { defaultCwd: folder, ...services });
  return { root, folder, engine, store, calls, settle, setupItem, answer };
}
const lead = { provider: 'claude', model: 'opus', effort: 'high' };

test('a sentence makes a setup project with no model call, no folder, no lead, and one decision item that asks for both', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ });
  assert.equal(project.intake.status, 'setup');
  assert.deepEqual([project.intake.folder, project.intake.lead, project.name], [null, null, `새 프로젝트 · ${tempName(REQ)}`],
    'a temporary title until the lead gives one');
  assert.equal(w.calls.length, 0, 'no model call');
  assert.equal(w.store.all('sessions').length, 0, 'no session yet');
  const item = w.setupItem();
  assert.equal(item.kind, 'intakesetup');
  assert.equal(item.projectId, project.id);
  assert.deepEqual(item.options.map(o => o.id), ['setup', 'cancel']);
  assert.equal(item.setup.local, true);
  assert.equal(item.setup.folders.includes(w.folder), true);
  assert.throws(() => w.engine.startIntakeSetup({ requirement: '   ' }), /요구사항/);
  assert.throws(() => w.engine.startIntakeSetup({ requirement: REQ, requestId: 'x y' }), /요청 ID/);
});

test('the same request id returns the same project; a new id makes another', async t => {
  const w = await world(t);
  const first = w.engine.startIntakeSetup({ requirement: REQ, requestId: 'req-12345678' });
  assert.equal(w.engine.startIntakeSetup({ requirement: REQ, requestId: 'req-12345678' }).id, first.id);
  assert.notEqual(w.engine.startIntakeSetup({ requirement: REQ, requestId: 'req-87654321' }).id, first.id);
  assert.equal(w.store.all('projects').length, 2);
});

test('the answer needs a provider, a model and a folder: anything missing is refused and nothing is created', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ }), item = w.setupItem();
  for (const [setup, pattern] of [[undefined, /총괄과 작업 폴더/], [{ folder: w.folder }, /공급자/], [{ folder: w.folder, lead: { provider: 'claude' } }, /모델/],
    [{ folder: w.folder, lead: { provider: 'claude', model: '  ' } }, /모델/], [{ folder: w.folder, lead: { provider: 'claude', model: 'bad model!' } }, /모델 이름/],
    [{ folder: w.folder, lead: { provider: 'claude', model: 'opus', effort: 'ultra' } }, /추론 강도/],
    [{ lead }, /절대 작업 폴더/], [{ folder: path.join(w.folder, 'missing'), lead }, /작업 폴더를 찾을 수 없습니다/], [{ folder: 5, lead }, /절대 작업 폴더/],
    [{ folder: 'relative/dir', lead }, /절대 작업 폴더/], [{ folder: path.join(w.root, 'data'), lead }, /작업 폴더를 찾을 수 없습니다|쓸 수 없습니다/]]) {
    await assert.rejects(w.answer(item, 'setup', setup), pattern, JSON.stringify(setup));
  }
  assert.equal(w.store.get('projects', project.id).intake.status, 'setup');
  assert.equal(w.store.all('sessions').length, 0);
  assert.equal(w.calls.length, 0);
});

test('a local answer makes the lead session, starts the first round with the chosen values, and the item is gone', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ }), item = w.setupItem();
  const done = await w.answer(item, 'setup', { folder: w.folder, lead });
  assert.equal(done.result.intake.status, 'asking');
  const settled = await w.settle(project.id);
  assert.equal(settled.intake.status, 'waiting');
  const chosen = settled.intake.lead;
  assert.deepEqual([settled.intake.folder, chosen.provider, chosen.model, chosen.effort], [w.folder, 'claude', 'opus', 'high']);
  const session = w.store.get('sessions', settled.intake.lead.sessionId);
  assert.deepEqual([session.role, session.mode, session.cwd, session.model], ['coordinator', 'read-only', w.folder, 'opus']);
  assert.equal(w.calls.length, 1);
  assert.match(w.calls[0].delivery.body, /분류 모델을 개선하자/);
  const recorded = w.store.all('deliveries')[0];
  assert.deepEqual(recorded.requestedModel, { provider: 'claude', controlled: true, model: 'opus', effort: 'high' });
  assert.equal(recorded.actualModel, null, 'the response did not report an actual model');
  session.model = 'sonnet'; w.store.put('sessions', session);
  assert.equal(w.store.get('deliveries', recorded.id).requestedModel.model, 'opus', 'historical snapshot does not change with the session');
  assert.equal(w.setupItem(), undefined);
  assert.equal(done.decisions.items.some(i => i.kind === 'intakesetup'), false);
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'intakeround'), true, 'the lead\'s questions follow as one round item');
});

test('two answers at once start one intake; a later answer finds nothing to answer', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ }), item = w.setupItem();
  const results = await Promise.allSettled([w.answer(item, 'setup', { folder: w.folder, lead }), w.answer(item, 'setup', { folder: w.folder, lead })]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  await w.settle(project.id);
  assert.equal(w.calls.length, 1, 'one round');
  assert.equal(w.store.all('sessions').filter(s => s.role === 'coordinator').length, 1);
  await assert.rejects(w.answer(item, 'setup', { folder: w.folder, lead }), error => error.status === 409);
});

test('cancel removes the project while it is only a sentence; after the start it cannot be cancelled', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ }), item = w.setupItem();
  const gone = await w.answer(item, 'cancel');
  assert.deepEqual(gone.result, { cancelled: true });
  assert.equal(w.store.get('projects', project.id), null);
  assert.equal(w.setupItem(), undefined);
  const second = w.engine.startIntakeSetup({ requirement: REQ }), next = w.setupItem();
  await w.answer(next, 'setup', { folder: w.folder, lead });
  await w.settle(second.id);
  assert.throws(() => w.engine.cancelIntakeSetup(second.id), /이미 시작한 접수/);
  assert.equal(w.store.get('projects', second.id).intake.status, 'waiting');
});

test('a restart keeps the setup project and its item (the state is persisted, nothing runs meanwhile)', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ });
  w.engine.intakeRecoverStale();      // 시작할 때 도는 접수 복구는 setup을 건드리지 않는다
  assert.equal(w.engine.decisions({ defaultCwd: w.folder }).items.filter(i => i.kind === 'intakesetup').length, 1);
  assert.equal(w.store.get('projects', project.id).intake.status, 'setup');
  assert.equal(w.calls.length, 0);
});

test('on the public address the folders are tokens with names only, the answer takes a token and never a path', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ });
  const item = w.setupItem({ actor: PUBLIC_ACTOR });
  assert.equal(item.setup.local, false);
  assert.equal(JSON.stringify(item).includes(w.root), false, 'no path in the item');
  assert.deepEqual(Object.values(item.setup.names), ['weave']);
  const [token] = item.setup.folders;
  assert.match(token, /^f-[0-9a-f]{16}$/);
  await assert.rejects(w.answer(item, 'setup', { folder: w.folder, lead }, { actor: PUBLIC_ACTOR }), /목록에 있는 작업 폴더/);
  assert.equal(w.store.get('projects', project.id).intake.status, 'setup');
  const done = await w.answer(item, 'setup', { folder: token, lead }, { actor: PUBLIC_ACTOR });
  assert.equal(done.result.intake.status, 'asking');
  assert.equal((await w.settle(project.id)).intake.folder, w.folder, 'the server resolved the token');
});

test('no role change while it is only a sentence; there is no lead to change and no folder to use', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: REQ });
  await assert.rejects(w.engine.requestRoleChange(project.id, { lead: { provider: 'claude', model: 'opus' } }),
    error => error.status === 409 && /정한 뒤/.test(error.message));
});

test('the original local intake (folder and lead in one request) still works and keeps its own lead and folder', async t => {
  const w = await world(t);
  const project = await w.engine.startIntake({ requirement: REQ, folder: w.folder, lead });
  assert.equal((await w.settle(project.id)).intake.lead.model, 'opus');
});

test('over the public address: sentence, item (folder ids only) and answer work, a typed path is refused, the old route stays blocked', async t => {
  const w = await world(t);
  const { startServer } = await import('../src/web/server.js');
  const { ExternalAccess, setUser } = await import('../src/web/external-access.js');
  const http = await import('node:http');
  const { writeFile: write, mkdir: mk } = await import('node:fs/promises');
  const dataDir = path.join(w.root, 'data');
  await mk(path.join(dataDir, 'auth'), { recursive: true, mode: 0o700 });
  await write(path.join(dataDir, 'auth', 'public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  await setUser(dataDir, 'fixture-user', 'review-password-1');
  const external = await new ExternalAccess({ store: w.store, dataDir }).init();
  const web = await startServer({ store: w.store, engine: w.engine, port: 0, defaultCwd: w.folder, external, dataDir, onDiagnostic: () => {} });
  t.after(async () => { external.close(); await web.close(); });
  let cookie = '', csrf = '';
  const call = (method, target, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(new URL(web.origin).port), path: target, method,
      headers: { Host: 'table.example.com', Origin: 'https://table.example.com', Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' } },
    res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(parts).toString()); } catch { /* no body */ }
        resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0]?.split(';')[0], json });
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const login = await call('POST', '/api/login', { username: 'fixture-user', password: 'review-password-1' });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  cookie = login.cookie;
  csrf = login.json.csrf;
  const started = await call('POST', '/api/projects/intake/start', { requirement: REQ, requestId: 'public-12345678' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  assert.equal(started.json.intake.status, 'setup');
  assert.equal(w.calls.length, 0, 'no model call from the public sentence');
  const again = await call('POST', '/api/projects/intake/start', { requirement: REQ, requestId: 'public-12345678' });
  assert.equal(again.json.id, started.json.id, 'same id, same project');
  const list = await call('GET', '/api/decisions');
  const item = list.json.items.find(i => i.kind === 'intakesetup');
  assert.ok(item);
  assert.equal(JSON.stringify(item).includes(w.root), false, 'no path in the public item');
  const [token] = item.setup.folders;
  const bad = await call('POST', '/api/decisions/answer', { id: item.id, option: 'setup', setup: { folder: w.folder, lead,roles:{workMode:'solo'} } });
  assert.equal(bad.status >= 400 && bad.status < 500, true, 'a typed path is refused on the public address');
  const good = await call('POST', '/api/decisions/answer', { id: item.id, option: 'setup', setup: { folder: token, lead,roles:{workMode:'solo'} } });
  assert.equal(good.status, 200, JSON.stringify(good.json));
  assert.equal((await w.settle(started.json.id)).intake.folder, w.folder);
  const blocked = await call('POST', '/api/projects/intake', { requirement: 'x', folder: w.folder, lead });
  assert.equal(blocked.status, 403, 'the route that takes a folder path is still local only');
  const root = path.join(w.root, 'managed'); await mk(root, { mode: 0o700 });
  const oldRoot = process.env.ROUNDTABLE_MANAGED_ROOT; process.env.ROUNDTABLE_MANAGED_ROOT = root;
  t.after(() => { if (oldRoot === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = oldRoot; });
  const draft = await call('POST', '/api/projects/intake/start', { requirement: '관리 폴더 시험' });
  const endpoint = `/api/projects/${draft.json.id}/intake/managed-folder`, savedCookie = cookie, savedCsrf = csrf;
  cookie = ''; csrf = ''; assert.equal((await call('POST', endpoint, {})).status, 401);
  cookie = savedCookie; csrf = ''; assert.equal((await call('POST', endpoint, {})).status, 403);
  csrf = savedCsrf; const made = await call('POST', endpoint, {}); assert.equal(made.status, 200);
  const owner = w.store.get('projects', draft.json.id).intake.managedFolder.owner;
  const state = await call('GET', '/api/state'), choices = await call('GET', '/api/decisions');
  const publicData = JSON.stringify([made.json, state.json, choices.json, draft.json]);
  assert.equal(publicData.includes(root), false); assert.equal(publicData.includes(owner), false);
  assert.equal(publicData.includes('managedFolder'), false);
  assert.equal(JSON.stringify(w.store.eventsFor({ projectId: draft.json.id })).includes(owner), false);

});

test('the same request id with another sentence is refused (409) and a goal cannot be made in a project that is only a sentence', async t => {
  const w = await world(t);
  const first = w.engine.startIntakeSetup({ requirement: REQ, requestId: 'req-abcdefgh' });
  assert.throws(() => w.engine.startIntakeSetup({ requirement: '다른 문장', requestId: 'req-abcdefgh' }), error => error.status === 409);
  assert.equal(w.store.all('projects').length, 1);
  const session = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'a' });
  const manual = [{ label: 'm', type: 'manual' }];
  await assert.rejects(w.engine.createRun({ sessionId: session.id, projectId: first.id, goal: '목표', decisionFlow: false, criteria: manual }),
    error => error.status === 409 && /정한 뒤/.test(error.message));
  assert.equal(w.store.all('runs').length, 0);
  await assert.rejects(w.engine.quickGoal({ requestId: '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de', text: '고친다', projectId: first.id }, { defaultCwd: w.folder }),
    error => error.status === 409);
  assert.equal(w.store.all('runs').length, 0);
});

test('from the public address at most five unstarted intakes can be open; the sixth is a 429 with a reason, local is not limited, starting one frees a place',
  async t => {
  const w = await world(t);
  for (let n = 0; n < 5; n++) w.engine.startIntakeSetup({ requirement: `요구 ${n}` }, { actor: PUBLIC_ACTOR });
  assert.throws(() => w.engine.startIntakeSetup({ requirement: '여섯째' }, { actor: PUBLIC_ACTOR }), error => error.status === 429
    && /시작 전 접수가 5개입니다\(이 기기에서 만든 것 포함, 한도 5개\)\. 정리하거나 이 기기\(로컬 화면\)에서 시작하세요/.test(error.message));
  assert.equal(w.store.all('projects').length, 5, 'nothing was created');
  assert.equal(w.engine.startIntakeSetup({ requirement: '여섯째 로컬' }).intake.status, 'setup', 'the local screen is not limited');
  const first = w.store.all('projects')[0];
  w.engine.cancelIntakeSetup(first.id);
  w.engine.cancelIntakeSetup(w.store.all('projects')[0].id);
  w.engine.cancelIntakeSetup(w.store.all('projects')[0].id);
  assert.equal(w.engine.startIntakeSetup({ requirement: '자리가 났다' }, { actor: PUBLIC_ACTOR }).intake.status, 'setup');
  const same = w.engine.startIntakeSetup({ requirement: '같은 요청', requestId: 'req-aaaaaaaa' }, { actor: PUBLIC_ACTOR });
  assert.equal(w.engine.startIntakeSetup({ requirement: '같은 요청', requestId: 'req-aaaaaaaa' }, { actor: PUBLIC_ACTOR }).id, same.id,
    'a retry of the same request is not counted twice');
});

test('temporary project name: short text stays; long text is cut at a word boundary with an ellipsis, never mid-word', () => {
  assert.equal(tempName('분류 모델을 개선하자'), '분류 모델을 개선하자');
  assert.equal(tempName('텍스트 파일의 단어 빈도를 세는 작은 프로그램을 만들어 줘'), '텍스트 파일의 단어 빈도를 세는…');
  assert.equal(tempName('가나다라마바사아자차카타파하가나다라마바사아자차'), '가나다라마바사아자차카타파하가나다라마바…');
});
