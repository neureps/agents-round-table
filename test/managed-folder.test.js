import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, realpathSync, rmSync, readFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { publicJson } from '../src/web/public-state.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

test('managed folders bind to a project; retry and restart preserve proof; unproved conflicts fail closed', async t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-managed-'))), before = process.env.ROUNDTABLE_MANAGED_ROOT;
  process.env.ROUNDTABLE_MANAGED_ROOT = root;
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); rmSync(root, { recursive: true, force: true });
    if (before === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = before; });
  const a = engine.startIntakeSetup({ requirement: 'same title' }), b = engine.startIntakeSetup({ requirement: 'same title' });
  const first = engine.createManagedFolder(a.id), again = engine.createManagedFolder(a.id), second = engine.createManagedFolder(b.id);
  assert.deepEqual(first, again); assert.notEqual(first.folder, second.folder);
  const aRecord = store.get('projects', a.id), target = engine.managedFolderPath(a.id);
  assert.equal(readFileSync(path.join(target, '.roundtable-owner'), 'utf8'), aRecord.intake.managedFolder.owner);
  store.put('sessions', { id: 'session-a', cwd: target, createdAt: Date.now() });
  assert.equal(engine.intakeSetupFolders({ actor: PUBLIC_ACTOR }).folders.includes(first.folder), false);
  assert.equal(engine.quickOptions(null, { actor: PUBLIC_ACTOR }).folders.includes(first.folder), false);
  assert.equal(engine.intakeLeadFolder(first.folder, { actor: PUBLIC_ACTOR, projectId: a.id }), target);
  assert.throws(() => engine.intakeLeadFolder(first.folder, { actor: PUBLIC_ACTOR, projectId: b.id }));
  assert.equal(publicJson(aRecord, () => 'token').intake.managedFolder, undefined);
  const replacementRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-new-root-')));
  process.env.ROUNDTABLE_MANAGED_ROOT = replacementRoot;
  assert.equal(engine.publicRecentFolders(null).includes(target), false, 'old recorded root stays private');
  engine.cancelIntakeSetup(a.id);
  assert.equal(engine.publicRecentFolders(null).includes(target), false, 'deleted project root remains private');
  assert.throws(() => engine.intakeLeadFolder(first.folder, { actor: PUBLIC_ACTOR, projectId: b.id }));
  assert.equal(publicJson(store.get('meta', 'managed-folder-roots'), () => 'token').managedRoots, undefined);
  process.env.ROUNDTABLE_MANAGED_ROOT = root; rmSync(replacementRoot, { recursive: true, force: true });
  store.put('projects', aRecord);
  aRecord.intake.managedFolder.status = 'pending'; delete aRecord.intake.managedFolder.folderIdentity; store.put('projects', aRecord);
  assert.throws(() => engine.managedFolderPath(a.id), /복구/);
  assert.deepEqual(engine.createManagedFolder(a.id), first, 'proof permits recovery after interruption');
  unlinkSync(path.join(target, '.roundtable-owner'));
  assert.throws(() => engine.createManagedFolder(a.id), /주관 기기/);
  const c = engine.startIntakeSetup({ requirement: 'conflict' });
  const record = store.get('projects', c.id), name = 'p-' + 'a'.repeat(48);
  const rootStat = (await import('node:fs')).statSync(root);
  record.intake.managedFolder = { root, rootIdentity: `${rootStat.dev}:${rootStat.ino}`, name, owner: 'secret', operation: 'op', status: 'pending' };
  store.put('projects', record); mkdirSync(path.join(root, name));
  assert.throws(() => engine.createManagedFolder(c.id), /주관 기기/);
});

test('disk restart restores the same managed directory with a fresh opaque token', async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-managed-restart-'))), root = path.join(base, 'work');
  mkdirSync(root, { mode: 0o700 });
  const db = path.join(base, 'state.sqlite'), before = process.env.ROUNDTABLE_MANAGED_ROOT; process.env.ROUNDTABLE_MANAGED_ROOT = root;
  let store = new Store(db), engine = new Engine(store);
  try {
    const project = engine.startIntakeSetup({ requirement: 'restart' }), first = engine.createManagedFolder(project.id), actual = engine.managedFolderPath(project.id);
    await engine.shutdown(); store.close();
    store = new Store(db); engine = new Engine(store);
    const next = engine.createManagedFolder(project.id);
    assert.equal(engine.managedFolderPath(project.id), actual);
    assert.notEqual(next.folder, first.folder);
    assert.equal(engine.intakeLeadFolder(next.folder, { actor: PUBLIC_ACTOR, projectId: project.id }), actual);
  } finally {
    await engine.shutdown(); store.close(); rmSync(base, { recursive: true, force: true });
    if (before === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = before;
  }
});

test('root permissions and identity, symlink folder and marker are rejected without deleting collisions', async () => {
  const fs = await import('node:fs');
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-managed-boundary-'))), root = path.join(base, 'work');
  mkdirSync(root, { mode: 0o700 });
  const before = process.env.ROUNDTABLE_MANAGED_ROOT, store = new Store(), engine = new Engine(store);
  try {
    const project = engine.startIntakeSetup({ requirement: 'boundary' });
    delete process.env.ROUNDTABLE_MANAGED_ROOT;
    assert.throws(() => engine.createManagedFolder(project.id), /설정되지/);
    process.env.ROUNDTABLE_MANAGED_ROOT = root; fs.chmodSync(root, 0o755);
    assert.throws(() => engine.createManagedFolder(project.id), /소유자 전용/); fs.chmodSync(root, 0o700);
    engine.createManagedFolder(project.id);
    const target = engine.managedFolderPath(project.id), marker = path.join(target, '.roundtable-owner');
    fs.renameSync(marker, marker + '.saved'); fs.symlinkSync(marker + '.saved', marker);
    assert.throws(() => engine.managedFolderPath(project.id));
    fs.unlinkSync(marker); fs.renameSync(marker + '.saved', marker);
    const saved = target + '.saved'; fs.renameSync(target, saved); fs.symlinkSync(saved, target);
    assert.throws(() => engine.managedFolderPath(project.id));
    fs.unlinkSync(target); fs.renameSync(saved, target);
    fs.renameSync(root, root + '-old'); mkdirSync(root, { mode: 0o700 });
    assert.throws(() => engine.createManagedFolder(project.id), /변경/);
    assert.equal(fs.existsSync(path.join(root + '-old', path.basename(target), '.roundtable-owner')), true);
  } finally {
    await engine.shutdown(); store.close(); rmSync(base, { recursive: true, force: true });
    if (before === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = before;
  }
});

test('only the matching verified project folder enables the Codex option for new and resumed calls', async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-managed-delivery-'))), before = process.env.ROUNDTABLE_MANAGED_ROOT;
  process.env.ROUNDTABLE_MANAGED_ROOT = root;
  const store = new Store(), engine = new Engine(store), calls = [];
  engine.adapters.deliver = async (session, delivery, options) => { calls.push({ session, delivery, options }); return { status: 'succeeded' }; };
  try {
    const a = engine.startIntakeSetup({ requirement: 'A' }), b = engine.startIntakeSetup({ requirement: 'B' });
    engine.createManagedFolder(a.id); engine.createManagedFolder(b.id);
    const cwd = engine.managedFolderPath(a.id), other = engine.managedFolderPath(b.id);
    const session = { id: 'session-a', provider: 'codex', cwd, mode: 'read-only' };
    assert.equal((await engine.deliverAgent(session, { projectId: a.id, body: 'x' })).status, 'succeeded');
    assert.equal(calls.at(-1).options.skipGitRepoCheck, true);
    store.put('runs', { id: 'run-a', projectId: a.id, cwd, sessionId: session.id });
    assert.equal((await engine.deliverAgent({ ...session, nativeId: '00000000-0000-4000-8000-000000000001' }, { runId: 'run-a', body: 'x' })).status, 'succeeded');
    assert.equal(calls.at(-1).options.skipGitRepoCheck, true);
    const beforeCalls = calls.length;
    assert.equal((await engine.deliverAgent(session, { runId: 'run-a', projectId: b.id })).status, 'not_sent');
    assert.equal((await engine.deliverAgent({ ...session, id: 'unassigned' }, { runId: 'run-a' })).status, 'not_sent');
    store.put('runs', { id: 'run-unassigned', projectId: null, cwd, sessionId: session.id });
    assert.equal((await engine.deliverAgent(session, { runId: 'run-unassigned', projectId: a.id })).status, 'not_sent');
    assert.equal((await engine.deliverAgent({ ...session, cwd: other }, { projectId: a.id })).status, 'not_sent');
    assert.equal(calls.length, beforeCalls);
    assert.equal((await engine.deliverAgent(session, { body: 'ordinary' }, { skipGitRepoCheck: true })).status, 'not_sent', 'unassigned managed folder cannot fall back to a normal Git check');
    unlinkSync(path.join(cwd, '.roundtable-owner'));
    assert.equal((await engine.deliverAgent(session, { projectId: a.id })).status, 'not_sent');
    assert.equal(calls.length, beforeCalls);
  } finally { await engine.shutdown(); store.close(); rmSync(root, { recursive: true, force: true });
    if (before === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = before; }
});

test('the managed folder is rechecked after authentication and before spawning Codex', async () => {
  const { CliAdapters } = await import('../src/agents/adapters.js');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-managed-check-'))), before = process.env.ROUNDTABLE_MANAGED_ROOT;
  process.env.ROUNDTABLE_MANAGED_ROOT = root;
  const store = new Store(), engine = new Engine(store); let spawned = false;
  try {
    const project = engine.startIntakeSetup({ requirement: 'recheck' }); engine.createManagedFolder(project.id);
    const cwd = engine.managedFolderPath(project.id);
    engine.adapters = new CliAdapters({ authenticate: async () => { unlinkSync(path.join(cwd, '.roundtable-owner')); return { env: {}, source: 'test' }; },
      runner: async () => { spawned = true; throw Error('must not spawn'); } });
    const result = await engine.deliverAgent({ id: 'session', provider: 'codex', cwd, mode: 'read-only' }, { projectId: project.id, body: 'x' });
    assert.equal(result.status, 'not_sent'); assert.equal(spawned, false);
  } finally { await engine.shutdown(); store.close(); rmSync(root, { recursive: true, force: true });
    if (before === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = before; }
});

test('automatic connection tests use only their assigned run; independent tests do not skip Git checks', async () => {
  const { CliAdapters } = await import('../src/agents/adapters.js');
  const { id } = await import('../src/core/util.js');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-managed-gate-'))), before = process.env.ROUNDTABLE_MANAGED_ROOT;
  process.env.ROUNDTABLE_MANAGED_ROOT = root;
  const store = new Store(), adapters = new CliAdapters(), calls = [];
  adapters.diagnose = async () => ({ canTest: true, checks: [], modelCalls: 0 });
  let token;
  adapters.deliver = async (session, delivery, options) => {
    token = delivery.body.match(/ROUNDTABLE_[a-f0-9-]+/)?.[0] || token;
    calls.push({ runId: delivery.runId, skip: options.skipGitRepoCheck });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: token };
  };
  const engine = new Engine(store, { adapters });
  try {
    const p = engine.startIntakeSetup({ requirement: 'gate' }); engine.createManagedFolder(p.id);
    const cwd = engine.managedFolderPath(p.id), session = await engine.createSession({ provider: 'codex', cwd, mode: 'read-only' });
    store.put('runs', { id: 'gate-run', projectId: p.id, cwd, sessionId: session.id, status: 'ready' });
    engine.testSession(session.id, { forRun: 'gate-run' }); await engine.running.get(session.id).promise;
    assert.deepEqual(calls.map(c => c.skip), [true, true]);
    const other = await engine.createSession({ provider: 'codex', cwd, mode: 'read-only' });
    calls.length = 0; engine.testSession(other.id); await engine.running.get(other.id).promise;
    assert.deepEqual(calls.map(c => c.skip), [], 'unassigned managed folders fail closed');
  } finally { await engine.shutdown(); store.close(); rmSync(root, { recursive: true, force: true });
    if (before === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = before; }
});

test('an unrelated ready managed folder does not block the selected ordinary Git folder', async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-managed-unrelated-'))), before = process.env.ROUNDTABLE_MANAGED_ROOT;
  process.env.ROUNDTABLE_MANAGED_ROOT = root;
  const store = new Store(), engine = new Engine(store), calls = [];
  engine.adapters.deliver = async (session, delivery, options) => { calls.push(options); return { status: 'succeeded' }; };
  try {
    const project = engine.startIntakeSetup({ requirement: 'ordinary' }); engine.createManagedFolder(project.id);
    const ordinary = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rt-ordinary-')));
    try {
      const current = store.get('projects', project.id); current.intake.folder = ordinary; current.intake.lead = { sessionId: 'lead' }; store.put('projects', current);
      const session = { id:'lead', provider:'codex', cwd:ordinary };
      assert.equal((await engine.deliverAgent(session, { projectId:project.id, kind:'intake' })).status, 'succeeded');
      assert.equal(calls.at(-1).skipGitRepoCheck, false);
      assert.equal(calls.at(-1).verifyManagedGit(), false);
      assert.equal((await engine.deliverAgent({ ...session, cwd:root }, { projectId:project.id, kind:'intake' })).status, 'not_sent');
      store.put('runs', { id:'ordinary-run', projectId:project.id, cwd:ordinary, sessionId:session.id });
      assert.equal((await engine.deliverAgent(session, { runId:'ordinary-run', projectId:project.id })).status, 'succeeded');
      assert.equal(calls.at(-1).skipGitRepoCheck, false);
    } finally { rmSync(ordinary,{recursive:true,force:true}); }
  } finally { await engine.shutdown(); store.close(); rmSync(root,{recursive:true,force:true});
    if (before === undefined) delete process.env.ROUNDTABLE_MANAGED_ROOT; else process.env.ROUNDTABLE_MANAGED_ROOT = before; }
});

test('repair only opens setup for a proven unsent first attempt and preserves the project data', async () => {
  const store = new Store(), engine = new Engine(store);
  try {
    const project = engine.startIntakeSetup({ requirement:'keep this requirement' });
    const p = store.get('projects',project.id);
    Object.assign(p.intake,{ status:'failed',round:1,folder:'/tmp/example',lead:{sessionId:'lead',provider:'codex',model:'model'},
      failure:{status:'not_sent',reason:'관리 작업 폴더와 전달 경로가 일치하지 않습니다.'}, attachmentUploads:[{name:'keep',status:'ready'}] });
    p.roles={leadSessionId:'lead',preset:'pair',worker:{provider:'codex'}};p.autopilot={mode:'step'};store.put('projects',p);
    store.put('deliveries',{id:'unsent',projectId:p.id,kind:'intake',status:'abandoned'});
    const result=engine.repairUnsentIntake(p.id);
    assert.equal(result.intake.status,'setup');assert.equal(result.intake.requirement,'keep this requirement');
    assert.equal(result.intake.repairPrevious.folder,'/tmp/example');assert.equal(result.intake.repairPrevious.lead.sessionId,'lead');
    assert.equal(result.intake.repairPrevious.mode,'step');
    assert.equal(result.intake.attachmentUploads[0].name,'keep');assert.equal(result.roles.worker.provider,'codex');
    assert.equal(store.get('deliveries','unsent').status,'abandoned');assert.equal(engine.intakeJobs?.size || 0,0);
    assert.throws(()=>engine.repairUnsentIntake(p.id));
    p.intake.status='failed';p.intake.failure={status:'uncertain'};store.put('projects',p);
    assert.throws(()=>engine.repairUnsentIntake(p.id));
    p.intake.failure={status:'not_sent',reason:'연결 실패'};store.put('projects',p);
    assert.throws(()=>engine.repairUnsentIntake(p.id));
  } finally { await engine.shutdown();store.close(); }
});

test('public repair only restores a recent folder or the same proven managed folder', async () => {
  const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'rt-public-repair-'))), before=process.env.ROUNDTABLE_MANAGED_ROOT;
  process.env.ROUNDTABLE_MANAGED_ROOT=root;
  const store=new Store(),engine=new Engine(store);
  try {
    const a=engine.startIntakeSetup({requirement:'A'}),b=engine.startIntakeSetup({requirement:'B'});
    engine.createManagedFolder(a.id);engine.createManagedFolder(b.id);
    const own=engine.managedFolderPath(a.id),other=engine.managedFolderPath(b.id);
    engine.publicRecentFolders=()=>[];
    const p=store.get('projects',a.id);p.intake.repairPrevious={folder:other,lead:{sessionId:'s',provider:'codex'}};store.put('projects',p);
    let setup=engine.intakeSetupItems({actor: PUBLIC_ACTOR}).find(i=>i.projectId===a.id).setup;
    assert.equal(setup.previousFolder,undefined);assert.equal(setup.folders.includes(engine.folderToken(other)),false);
    p.intake.repairPrevious.folder=own;store.put('projects',p);
    setup=engine.intakeSetupItems({actor: PUBLIC_ACTOR}).find(i=>i.projectId===a.id).setup;
    assert.equal(setup.previousFolder,engine.folderToken(own));
    unlinkSync(path.join(own,'.roundtable-owner'));
    setup=engine.intakeSetupItems({actor: PUBLIC_ACTOR}).find(i=>i.projectId===a.id).setup;
    assert.equal(setup.previousFolder,undefined);assert.equal(setup.folders.includes(engine.folderToken(own)),false);
  } finally {await engine.shutdown();store.close();rmSync(root,{recursive:true,force:true});
    if(before===undefined)delete process.env.ROUNDTABLE_MANAGED_ROOT;else process.env.ROUNDTABLE_MANAGED_ROOT=before;}
});
