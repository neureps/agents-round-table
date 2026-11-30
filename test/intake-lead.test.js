import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { startServer } from '../src/web/server.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';
const leadModel = { model: 'gpt-6-sol', effort: 'high' };
async function fixture(t, input = {}) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-explicit-lead-'))), root = path.join(base, 'work'); await mkdir(root);
  const store = new Store(), adapters = new CliAdapters(), calls = [];
  adapters.codexModels = fakeCodexModels();
  const engine = new Engine(store, { adapters }); engine.dataDir = path.join(base, 'data');
  engine.detectAgents = async () => ['codex', 'claude'].map(provider => ({ provider, usable: true }));
  adapters.deliver = async (session, delivery) => { calls.push({ session, delivery }); return { status: 'succeeded', nativeId: session.nativeId || id(),
    result: JSON.stringify({ fields: {}, questions: [{ field: 'done', question: '완료 조건은?', blocking: true }], complete: false }) }; };
  const session = await engine.createSession({ provider: 'codex', cwd: root, role: 'actor', mode: 'workspace-write', name: '기존 실행 등록', ...leadModel, ...input });
  const project = engine.startIntakeSetup({ requirement: 'fixture에서 명시 총괄 선택 확인' });
  const candidate = () => engine.intakeLeadOptions(project.id, root).candidates.find(c => c.id === session.id);
  const setup = () => { const c = candidate(); return { folder: root, mode: 'step', roles: { workMode: 'pair', worker: { provider: 'claude', model: 'sonnet' } },
    lead: { kind: 'existing', sessionId: c.id, instance: c.instance, revision: c.revision, selectionKey: c.selectionKey, confirm: true, ...leadModel } }; };
  const finish = async (pid = project.id, value = setup()) => { const done = await engine.finishIntakeSetup(pid, value); await engine.intakeJobs?.get(pid); return done; };
  t.after(async () => { await engine.shutdown(); store.close(); await rm(base, { recursive: true, force: true }); });
  return { root, store, engine, adapters, calls, session, project, candidate, setup, finish };
}
test('explicit existing actor conversion keeps ID/name/native/folder, becomes read-only coordinator and sends exactly there', async t => {
  const w = await fixture(t); w.session.nativeId = id(); w.store.put('sessions', w.session); const choice = w.setup();
  assert.equal(w.candidate().canUse, true); assert.equal(w.calls.length, 0); assert.equal(w.store.all('sessions').length, 1);
  await w.finish(w.project.id, choice); const saved = w.engine.session(w.session.id), p = w.engine.intakeOf(w.project.id);
  for (const field of ['id', 'name', 'cwd', 'nativeId']) assert.equal(saved[field], w.session[field]);
  assert.equal(saved.role, 'coordinator'); assert.equal(saved.mode, 'read-only'); assert.equal(saved.revision, 1);
  assert.equal(p.roles.leadSessionId, saved.id); assert.equal(p.intake.lead.source, 'existing');
  assert.equal(w.calls.length, 1); assert.equal(w.calls[0].session.id, saved.id); assert.equal(w.calls[0].session.mode, 'read-only');
  assert.equal(w.store.all('sessions').length, 1); assert.equal(w.engine.quickPairCoordinator(p.roles, w.root).id, saved.id);
  await w.finish(w.project.id, choice); assert.equal(w.calls.length, 1, 'lost response retry sends nothing');
});
test('UI intake requires an explicit complete team and preserves selected models on retry',async t=>{
 const w=await fixture(t),base={...w.setup(),uiVersion:1};
 await assert.rejects(w.finish(w.project.id,{...base,roles:null}),/작업 방식/);
 await assert.rejects(w.finish(w.project.id,{...base,roles:{workMode:'lead',worker:{provider:'codex',model:'gpt-6-luna',effort:'medium'}}}),/리뷰/);
 assert.equal(w.calls.length,0);
 const setup={...base,roles:{workMode:'lead',worker:{provider:'codex',model:'gpt-6-luna',effort:'medium'},reviewer:{provider:'codex',model:'gpt-6-astra',effort:'high'}}};
 await w.finish(w.project.id,setup);const p=w.engine.intakeOf(w.project.id);
 assert.equal(p.roles.preset,'lead');assert.deepEqual(p.roles.worker,{provider:'codex',model:'gpt-6-luna',effort:'medium'});
 assert.deepEqual(p.roles.reviewer,{provider:'codex',model:'gpt-6-astra',effort:'high'});assert.equal(p.intake.spec.workMode,'총괄 + 실행 + 리뷰');
 await w.finish(w.project.id,setup);assert.equal(w.calls.length,1);
});
test('existing coordinator preserves custom instructions and unchanged revision', async t => {
  const w = await fixture(t, { role: 'coordinator', mode: 'read-only', instructions: '사용자가 정한 총괄 지침' });
  assert.equal(w.candidate().changes.instructions, w.session.instructions); await w.finish();
  assert.equal(w.engine.session(w.session.id).instructions, w.session.instructions); assert.equal(w.engine.session(w.session.id).revision, undefined);
});
test('explicit new always creates one even when an identical idle coordinator exists, and duplicate confirmation/retry cannot create more', async t => {
  const w = await fixture(t, { role: 'coordinator', mode: 'read-only' }); const value = { ...w.setup(), lead: { kind: 'new', provider: 'codex', confirm: true, ...leadModel } };
  const result = await Promise.allSettled([w.finish(w.project.id, value), w.finish(w.project.id, value)]);
  assert.ok(result.some(r => r.status === 'fulfilled')); assert.equal(w.store.all('sessions').length, 2);
  const selected = w.engine.intakeOf(w.project.id).intake.lead.sessionId; assert.notEqual(selected, w.session.id);
  assert.equal(w.calls.length, 1); await w.finish(w.project.id, value); assert.equal(w.store.all('sessions').length, 2); assert.equal(w.calls.length, 1);
});
for (const state of ['working', 'unknown', 'terminal', 'disconnected', 'approval_required']) test(`candidate rejects ${state} and cannot create fallback`, async t => {
  const w = await fixture(t), choice = w.setup(); w.store.put('sessions', { ...w.session, state });
  assert.equal(w.candidate().canUse, false); await assert.rejects(w.finish(w.project.id, choice));
  assert.equal(w.store.all('sessions').length, 1); assert.equal(w.calls.length, 0);
});
for (const status of ['paused', 'limit_reached']) test(`unassigned projectId:null ${status} goals protect deletion and coordinator selection`, async t => {
  const w = await fixture(t); w.store.put('runs', { id: 'unassigned', projectId: null, status, coordinatorId: w.session.id });
  assert.equal(w.candidate().canUse, false); assert.equal(w.engine.sessionDeletionCheck(w.session.id).canDelete, false);
});
test('waiting/review project ownership and createdFor block another project even with no running delivery', async t => {
  const w = await fixture(t), owner = w.engine.createProject({ name: '기존 프로젝트' });
  for (const status of ['waiting', 'review', 'confirmed']) {
    w.store.put('projects', { ...owner, intake: { status, lead: { sessionId: w.session.id } } }); assert.equal(w.candidate().canUse, false);
  }
  w.store.put('projects', owner); w.store.put('sessions', { ...w.session, createdFor: owner.id }); assert.equal(w.candidate().canUse, false);
});
test('app/mailbox remain visible with reasons; folder mismatch is rejected', async t => {
  const w = await fixture(t);
  for (const patch of [{ interface: 'app' }, { transport: 'mailbox' }, { cwd: '/fixture/other' }]) {
    w.store.put('sessions', { ...w.session, ...patch }); const c = w.candidate(); assert.ok(c); assert.equal(c.canUse, false); assert.ok(c.blockers.length);
  }
});
test('stale selection cannot overwrite changed metadata, permissions, provider or deleted registration', async t => {
  const w = await fixture(t), choice = w.setup();
  for (const patch of [{ instance: id() }, { revision: 4 }, { name: '바뀐 이름' }, { mode: 'read-only' }, { transport: 'mailbox' }, { interface: 'app' }]) {
    w.store.put('sessions', { ...w.session, ...patch }); await assert.rejects(w.finish(w.project.id, choice)); assert.equal(w.calls.length, 0);
  }
  w.store.put('sessions', w.session); w.engine.deleteSession(w.session.id, { ...w.engine.sessionDeletionCheck(w.session.id), confirm: true });
  await assert.rejects(w.finish(w.project.id, choice)); assert.equal(w.store.all('sessions').length, 0);
});
test('claim protects deletion/edit/reconnect while role checks await, and two projects can bind a registration only once', async t => {
  const w = await fixture(t), choice = w.setup(), other = w.engine.startIntakeSetup({ requirement: '다른 프로젝트' });
  let release, entered; const ready = new Promise(r => { entered = r; });
  w.engine.detectAgents = () => { entered(); return new Promise(r => { release = () => r([{ provider: 'claude', usable: true }]); }); };
  const first = w.engine.finishIntakeSetup(w.project.id, choice); await ready;
  assert.equal(w.engine.sessionDeletionCheck(w.session.id).canDelete, false);
  assert.throws(() => w.engine.setSessionMode(w.session.id, 'read-only'), e => e.status === 409);
  await assert.rejects(w.engine.reconnect(w.session.id), e => e.status === 409);
  await assert.rejects(w.engine.finishIntakeSetup(other.id, choice), e => e.status === 409);
  release(); await first; await w.engine.intakeJobs.get(w.project.id);
  assert.equal(w.engine.intakeOf(w.project.id).intake.lead.sessionId, w.session.id); assert.equal(w.engine.intakeOf(other.id).intake.lead, null);
});
test('late reconnect begun before selection cannot mutate the claimed/bound registration', async t => {
  const w = await fixture(t); let release, entered;
  const ready = new Promise(r => { entered = r; });
  const read = w.engine.session.bind(w.engine); let firstRead = true;
  w.engine.session = key => { const found = read(key); if (firstRead) { firstRead = false; return { ...found, interface: 'app', nativeId: id() }; } return found; };
  w.engine.inspectApp = async () => { entered(); await new Promise(r => { release = r; }); return { state: 'idle' }; };
  const reconnect = w.engine.reconnect(w.session.id); await ready;
  let resolveDelivery; w.adapters.deliver = () => new Promise(r => { resolveDelivery = () => r({ status: 'not_sent' }); });
  await w.engine.finishIntakeSetup(w.project.id, w.setup()); release(); await assert.rejects(reconnect, e => e.status === 409);
  while (!resolveDelivery) await new Promise(r => setImmediate(r)); resolveDelivery(); await w.engine.intakeJobs.get(w.project.id);
});
test('failed new preparation creates no orphan registration; successful retry creates only one', async t => {
  const w = await fixture(t), value = { ...w.setup(), lead: { kind: 'new', provider: 'codex', confirm: true, ...leadModel } };
  const prepare = w.engine.prepareSession.bind(w.engine); w.engine.prepareSession = async () => { throw Error('fixture preparation failed'); };
  await assert.rejects(w.finish(w.project.id, value), /fixture/); assert.equal(w.store.all('sessions').length, 1);
  assert.equal(w.engine.intakeOf(w.project.id).intake.status, 'setup'); w.engine.prepareSession = prepare;
  await w.finish(w.project.id, value); assert.equal(w.store.all('sessions').length, 2);
});
test('HTTP candidates use authenticated common public serialization and opaque folder tokens', async t => {
  const w = await fixture(t); const web = await startServer({ store: w.store, engine: w.engine, port: 0, defaultCwd: w.root }); t.after(() => web.close());
  const endpoint = `/api/projects/${w.project.id}/intake/leads?folder=${encodeURIComponent(w.root)}`;
  assert.equal((await fetch(web.origin + endpoint)).status, 401);
  const response = await fetch(web.origin + endpoint, { headers: { Authorization: `Bearer ${web.adminToken}` } }); assert.equal(response.status, 200);
  assert.equal((await response.json()).candidates[0].id, w.session.id);
  const token = w.engine.folderToken(w.root), found = w.engine.intakeLeadOptions(w.project.id, token, { actor: PUBLIC_ACTOR, defaultCwd: w.root });
  const { publicJson } = await import('../src/web/public-state.js');
  const serialized = JSON.stringify(publicJson(found, f => w.engine.folderToken(f)));
  assert.equal(serialized.includes(w.root), false); assert.equal(serialized.includes('credentialHash'), false); assert.ok(serialized.includes(token));
  assert.throws(() => w.engine.intakeLeadOptions(w.project.id, w.root, { actor: PUBLIC_ACTOR }), e => e.status === 409);
});
test('HTTP setup decision rejects missing teams and accepts explicitly selected pair without a UI marker',async t=>{
 const w=await fixture(t),web=await startServer({store:w.store,engine:w.engine,port:0,defaultCwd:w.root});t.after(()=>web.close());
 const submit=setup=>fetch(`${web.origin}/api/decisions/answer`,{method:'POST',headers:{Authorization:`Bearer ${web.adminToken}`,'Content-Type':'application/json'},body:JSON.stringify({id:`intake:${w.project.id}:setup`,option:'setup',setup})});
 const base=w.setup();let r=await submit({...base,roles:undefined});assert.equal(r.status,409);
 r=await submit({...base,roles:{workMode:'lead',worker:{provider:'codex'}}});assert.equal(r.status,409);assert.equal(w.calls.length,0);
 r=await submit(base);assert.equal(r.status,200);await w.engine.intakeJobs?.get(w.project.id);
 assert.equal(w.engine.intakeOf(w.project.id).roles.preset,'pair');assert.equal(w.calls.length,1);
});
test('a persisted confirmed choice survives restart without a second registration or first request', async t => {
  const w = await fixture(t), value = { ...w.setup(), lead: { kind: 'new', provider: 'codex', confirm: true, ...leadModel } };
  await w.finish(w.project.id, value);
  const { backup } = await import('node:sqlite'), filename = path.join(path.dirname(w.root), 'restart.sqlite'); await backup(w.store.db, filename);
  const store = new Store(filename); store.recover(); const engine = new Engine(store, { adapters: w.adapters });
  engine.dataDir = w.engine.dataDir; t.after(async () => { await engine.shutdown(); store.close(); });
  const before = w.calls.length, selected = engine.intakeOf(w.project.id).intake.lead.sessionId;
  await engine.finishIntakeSetup(w.project.id, value);
  assert.equal(store.all('sessions').length, 2); assert.equal(engine.intakeOf(w.project.id).intake.lead.sessionId, selected);
  assert.equal(w.calls.length, before);
});
test('public HTTP coordinator candidates serialize folder IDs without credentials and require a valid login', async t => {
  const w = await fixture(t); const { writeFile } = await import('node:fs/promises');
  const { ExternalAccess, setUser } = await import('../src/web/external-access.js'); const http = await import('node:http');
  const dataDir = w.engine.dataDir; await mkdir(path.join(dataDir, 'auth'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(dataDir, 'auth/public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  await setUser(dataDir, 'fixture-user', 'fixture-password-1');
  const external = await new ExternalAccess({ store: w.store, dataDir }).init();
  const web = await startServer({ store: w.store, engine: w.engine, port: 0, defaultCwd: w.root, external, dataDir });
  t.after(async () => { external.close(); await web.close(); });
  let cookie = '';
  const request = (method, target, body) => new Promise((resolve, reject) => {
    const req = http.request(web.origin + target, { method, headers: { Host: 'table.example.com', Origin: 'https://table.example.com',
      Cookie: cookie, 'Content-Type': 'application/json' } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode,
        cookie: res.headers['set-cookie']?.[0]?.split(';')[0], text: Buffer.concat(chunks).toString() }));
    }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const endpoint = `/api/projects/${w.project.id}/intake/leads?folder=${w.engine.folderToken(w.root)}`;
  assert.equal((await request('GET', endpoint)).status, 401);
  const login = await request('POST', '/api/login', { username: 'fixture-user', password: 'fixture-password-1' });
  assert.equal(login.status, 200); cookie = login.cookie;
  const response = await request('GET', endpoint); assert.equal(response.status, 200);
  const c = JSON.parse(response.text).candidates.find(c => c.id === w.session.id);
  assert.equal(c.cwd, w.engine.folderToken(w.root)); assert.equal(c.cwdName, 'work'); assert.equal(c.canUse, true);
  assert.equal(response.text.includes(w.root), false); assert.equal(/credentialHash|nativeId|requestedId/.test(response.text), false);
});
test('legacy automatic intake and role-change reuse cannot steal a coordinator waiting in another project', async t => {
  const w = await fixture(t, { role: 'coordinator', mode: 'read-only' }); await w.finish();
  assert.equal(w.engine.intakeOf(w.project.id).intake.status, 'waiting');
  const another = await w.engine.startIntake({ requirement: '과거 API도 다른 총괄을 써야 합니다', folder: w.root, lead: { provider: 'codex', ...leadModel } });
  await w.engine.intakeJobs.get(another.id); assert.notEqual(another.intake.lead.sessionId, w.session.id);
  const third = w.engine.startIntakeSetup({ requirement: '역할 변경도 점유를 존중합니다' });
  const otherLead = { kind: 'new', confirm: true, provider: 'claude', model: 'opus', effort: 'high' };
  await w.finish(third.id, { folder: w.root, lead: otherLead });
  const changed = await w.engine.requestRoleChange(third.id, { lead: { provider: 'codex', ...leadModel } });
  assert.notEqual(changed.intake.lead.sessionId, w.session.id); assert.notEqual(changed.intake.lead.sessionId, another.intake.lead.sessionId);
});
for (const kind of ['existing', 'new']) test(`${kind} registration and project binding roll back together on storage failure`, async t => {
  const w = await fixture(t), value = kind === 'existing' ? w.setup() : { ...w.setup(), lead: { kind: 'new', confirm: true, provider: 'codex', ...leadModel } };
  const put = w.store.put.bind(w.store); w.store.put = (table, row) => {
    if (table === 'projects' && row.intake?.status === 'asking') throw Error('fixture commit failed'); return put(table, row);
  };
  await assert.rejects(w.finish(w.project.id, value), /fixture commit failed/);
  assert.equal(w.store.all('sessions').length, 1); assert.equal(w.engine.session(w.session.id).role, 'actor');
  assert.equal(w.engine.session(w.session.id).mode, 'workspace-write'); assert.equal(w.engine.intakeOf(w.project.id).intake.lead, null);
  assert.equal(w.calls.length, 0); assert.equal(w.engine.intakeLeadClaims.size, 0);
  w.store.put = put; await w.finish(w.project.id, value); assert.equal(w.store.all('sessions').length, kind === 'new' ? 2 : 1);
});

test('legacy and explicit intake share claims: a legacy coordinator claim blocks explicit binding during await',async t=>{
  const w=await fixture(t,{role:'coordinator',mode:'read-only'}),choice=w.setup();
  const workFolder=w.engine.workFolder.bind(w.engine);let checks=0,release,entered;const ready=new Promise(resolve=>{entered=resolve;});
  w.engine.workFolder=async folder=>{
    const resolved=await workFolder(folder);
    if(++checks===2){entered();await new Promise(resolve=>{release=resolve;});}return resolved;
  };
  const legacy=w.engine.startIntake({requirement:'legacy shared claim fixture',folder:w.root,lead:{provider:'codex',...leadModel}});await ready;
  assert.equal(w.engine.intakeLeadClaims.has(w.session.id),true);
  await assert.rejects(w.engine.finishIntakeSetup(w.project.id,choice),e=>e.status===409);
  release();const result=await legacy;await w.engine.intakeJobs.get(result.id);
  assert.equal(result.intake.lead.sessionId,w.session.id);assert.equal(w.store.all('sessions').length,1);assert.equal(w.calls.length,1);
  assert.equal(w.engine.intakeLeadClaims.size,0);
});
test('an explicit claim makes concurrent legacy auto reuse choose a separate new coordinator',async t=>{
  const w=await fixture(t,{role:'coordinator',mode:'read-only'}),choice=w.setup();let release,entered;
  const ready=new Promise(resolve=>{entered=resolve;});w.engine.detectAgents=async()=>{entered();await new Promise(resolve=>{release=resolve;});return[{provider:'claude',usable:true}];};
  const explicit=w.engine.finishIntakeSetup(w.project.id,choice);await ready;
  const legacy=await w.engine.startIntake({requirement:'parallel legacy fixture',folder:w.root,lead:{provider:'codex',...leadModel}});
  assert.notEqual(legacy.intake.lead.sessionId,w.session.id);release();await explicit;
  await Promise.all([w.engine.intakeJobs.get(w.project.id),w.engine.intakeJobs.get(legacy.id)]);
  assert.equal(w.store.all('sessions').length,2);assert.equal(w.calls.length,2);assert.equal(w.engine.intakeLeadClaims.size,0);
});
test('legacy HTTP-style request retries return the same project and never repeat the first question',async t=>{
  const w=await fixture(t),input={requirement:'legacy retry fixture',folder:w.root,requestId:'legacy-retry-fixture',lead:{provider:'codex',...leadModel}};
  const[first,duplicate]=await Promise.all([w.engine.startIntake(input),w.engine.startIntake(input)]);assert.equal(first.id,duplicate.id);
  await w.engine.intakeJobs.get(first.id);assert.equal(w.calls.length,1);
  assert.equal((await w.engine.startIntake(input)).id,first.id);assert.equal(w.calls.length,1);
  await assert.rejects(w.engine.startIntake({...input,requirement:'different requirement'}),e=>e.status===409);
});

test('read folders given at setup are validated like the policy screen, saved on the intake and become the first value of the autonomy policy; a bad one stops the setup before anything is created', async t => {
  const w = await fixture(t), ref = path.join(path.dirname(w.root), 'reference'); await mkdir(ref);
  const bad = { ...w.setup(), readFolders: [path.join(w.root, 'sub')] };
  await assert.rejects(() => w.engine.finishIntakeSetup(w.project.id, bad), /존재하는 폴더|작업 폴더/);
  assert.equal(w.engine.intakeOf(w.project.id).intake.status, 'setup', 'nothing started');
  assert.equal(w.store.all('sessions').length, 1, 'no coordinator session was created');
  await mkdir(path.join(w.root, 'sub'));
  await assert.rejects(() => w.engine.finishIntakeSetup(w.project.id, { ...w.setup(), readFolders: [path.join(w.root, 'sub')] }), /작업 폴더와 같거나/);
  await assert.rejects(() => w.engine.finishIntakeSetup(w.project.id, { ...w.setup(), readFolders: ['~/'] }), /너무 넓은/, '~/ is expanded to the home and refused as too wide');
  await w.finish(w.project.id, { ...w.setup(), readFolders: [ref] });
  const project = w.engine.intakeOf(w.project.id);
  assert.deepEqual(project.intake.readFolders, [ref]);
  assert.deepEqual((await import('../src/goals/autonomy-policy.js')).defaultAutonomyPolicy(w.engine, project).readFolders, [ref]);
});
// 결함 112: 같은 「~/…」 경로를 모델 목록·총괄 후보·접수 시작이 같은 절대 폴더로 처리한다.
test('a 「~/」 work folder gives the same absolute folder to the model list, the lead candidates and the intake start', { skip: process.platform === 'win32' }, async t => {
  const w = await fixture(t), saved = process.env.HOME;
  process.env.HOME = path.dirname(w.root);
  const web = await startServer({ store: w.store, engine: w.engine, port: 0, defaultCwd: w.root, onDiagnostic: () => {} });
  t.after(() => { process.env.HOME = saved; web.close(); });
  const seen = [], list = w.adapters.codexModels.list.bind(w.adapters.codexModels);
  w.adapters.codexModels.list = options => { seen.push(options.cwd); return list(options); };
  const typed = encodeURIComponent('~/work/'), headers = { Authorization: `Bearer ${web.adminToken}` };
  const models = await fetch(`${web.origin}/api/agents/models?projectId=${w.project.id}&new=1&folder=${typed}`, { headers });
  assert.equal(models.status, 200);
  assert.ok(seen.length && seen.every(cwd => cwd === w.root), seen.join());
  const leads = await (await fetch(`${web.origin}/api/projects/${w.project.id}/intake/leads?folder=${typed}`, { headers })).json();
  const candidate = leads.candidates.find(c => c.id === w.session.id);
  assert.equal(candidate.canUse, true, JSON.stringify(candidate.blockers));
  assert.equal(candidate.selectionKey, w.candidate().selectionKey);
  const setup = { ...w.setup(), folder: '~/work/' };
  setup.lead.selectionKey = candidate.selectionKey;
  await w.finish(w.project.id, setup);
  assert.equal(w.engine.intakeOf(w.project.id).intake.folder, w.root);
  const bad = await fetch(`${web.origin}/api/agents/models?folder=relative`, { headers: headers });
  assert.ok(bad.status === 200 || (await bad.json()).error, 'a refusal always says why');
});
