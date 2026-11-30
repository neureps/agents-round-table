import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { deleteConfirmText } from '../public/views/render-status.js';

// 지우기 규칙: 시작 전이면 바로, 실행 중이면 먼저 중지. 프로젝트가 만든 세션만 함께 지우고 이벤트·다른 프로젝트·앱 대화 기록은 남긴다.
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
async function world(t, { deliver } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-delete-'))), cwd = path.join(root, 'work');
  await mkdir(cwd);
  const store = new Store(), adapters = new CliAdapters();
  adapters.deliver = async (s, d, opts) => (deliver ? deliver(s, d, opts) : { status: 'succeeded', nativeId: s.nativeId || id(), result: 'ok' });
  const engine = new Engine(store, { adapters });
  engine.dataDir = path.join(root, 'data');
  await mkdir(engine.dataDir, { recursive: true });
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const session = (name = 'a') => engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', name });
  const run = (project, sess, over = {}) => engine.createRun({ sessionId: sess.id, projectId: project.id, decisionFlow: false, goal: 'Task',
    criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }], ...over });
  const jobs = () => Promise.all([...engine.running.values()].map(j => j.promise));
  return { cwd, store, engine, session, run, jobs };
}

test('a project that has not started is deleted at once, with its goals, deliveries and access file; the events stay', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Fresh' }), other = w.engine.createProject({ name: 'Other' });
  const sess = await w.session(), sess2 = await w.session('b');
  const r = await w.run(project, sess), keep = await w.run(other, sess2);
  w.store.transaction(() => w.engine.enqueue(w.engine.run(r.id), sess.id, 'work', 'queued', 'body'));
  const folder = path.join(w.engine.dataDir, 'projects', project.id);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'access-grants.json'), '{}');
  const check = w.engine.deletionCheck(project.id);
  assert.deepEqual([check.canDelete, check.runs, check.sessions], [true, 1, 0]);
  const done = await w.engine.deleteProject(project.id);
  assert.deepEqual([done.runs, done.sessions], [1, 0]);
  assert.equal(w.store.get('projects', project.id), null);
  assert.equal(w.store.get('runs', r.id), null);
  assert.equal(w.store.where('deliveries', 'runId', r.id).length, 0);
  assert.equal(await stat(folder).then(() => true, () => false), false, 'the project data folder is gone');
  assert.ok(w.store.get('runs', keep.id), 'another project is untouched');
  assert.ok(w.store.get('sessions', sess.id), 'a session not created by this project stays');
  const events = w.store.events(0, 1000);
  assert.ok(events.some(e => e.kind === 'project.deleted' && e.data.projectId === project.id));
  assert.ok(events.some(e => e.kind === 'run.created' && e.data.runId === r.id), 'history is kept');
  await assert.rejects(w.engine.deleteProject(project.id), /찾을 수 없/);
});

test('a running goal blocks deleting with the stop message; stopping the project makes it deletable', async t => {
  const gate = deferred(), entered = deferred();
  t.after(() => gate.resolve());
  const w = await world(t, { deliver: async s => { entered.resolve(); await gate.promise; return { status: 'succeeded', nativeId: s.nativeId || id(),
    result: 'x' }; } });
  const project = w.engine.createProject({ name: 'Busy' }), sess = await w.session();
  const r = await w.run(project, sess);
  w.engine.change(r.id, 'resume');
  await w.engine.tick();
  await entered.promise;
  const check = w.engine.deletionCheck(project.id);
  assert.deepEqual([check.canDelete, check.running, check.reason], [false, true, '실행 중입니다. 먼저 중지하세요.']);
  await assert.rejects(w.engine.deleteProject(project.id), /실행 중입니다\. 먼저 중지하세요/);
  await assert.rejects(w.engine.deleteRun(r.id), /먼저 중지하세요/);
  assert.equal(w.engine.stopProject(project.id).stopped, 1);
  assert.equal(w.engine.run(r.id).status, 'cancelled');
  gate.resolve();
  await w.jobs();
  assert.equal(w.engine.deletionCheck(project.id).canDelete, true);
  assert.equal((await w.engine.deleteProject(project.id)).runs, 1);
});

// 2026-11-29 실사용: 쉬고 있는 프로젝트도 「자동 진행을 먼저 중지하세요」로 막혀 중지 → 삭제를 두 번 해야 했다.
test('a resting project on automatic progress is stopped and deleted in one confirmed step; with a goal in motion it is refused as before', async t => {
  const w = await world(t);
  const resting = w.engine.createProject({ name: 'Resting' }), busy = w.engine.createProject({ name: 'Busy' });
  for (const project of [resting, busy]) { const row = w.store.get('projects', project.id);row.autopilot = { mode: 'auto', stopped: null };w.store.put('projects', row); }
  const sess = await w.session(), moving = await w.run(busy, sess);
  w.store.transaction(() => { const run = w.engine.run(moving.id);Object.assign(run, { status: 'waiting_result', startedAt: 1 });w.store.put('runs', run); });
  const check = w.engine.deletionCheck(resting.id);
  assert.deepEqual([check.canDelete, check.stopFirst, check.reason], [true, true, null]);
  await assert.rejects(w.engine.deleteProject(resting.id), /자동 진행을 먼저 중지/);
  assert.ok(w.store.get('projects', resting.id), 'without the explicit choice nothing happens');
  await w.engine.deleteProject(resting.id, { stopAuto: true });
  assert.equal(w.store.get('projects', resting.id), null);
  const refused = w.engine.deletionCheck(busy.id);
  assert.deepEqual([refused.canDelete, refused.stopFirst, refused.canStop], [false, false, true]);
  await assert.rejects(w.engine.deleteProject(busy.id, { stopAuto: true }), /자동 진행을 먼저 중지/);
  assert.equal(w.store.get('runs', moving.id).status, 'waiting_result', 'the goal is left alone');
  assert.match(deleteConfirmText(check), /자동 진행을 중지하고 지웁니다/);
});

test('sessions: only the ones this project created go; others created elsewhere, shared with another project, or by hand stay', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Mine' }), other = w.engine.createProject({ name: 'Theirs' });
  const mine = await w.session('mine'), shared = await w.session('shared'), manual = await w.session('manual'), elsewhere = await w.session('elsewhere');
  w.engine.markCreatedFor(mine.id, project.id);
  w.engine.markCreatedFor(shared.id, project.id);
  w.engine.markCreatedFor(elsewhere.id, other.id);
  w.engine.markCreatedFor(mine.id, other.id);
  assert.equal(w.store.get('sessions', mine.id).createdFor, project.id, 'the first origin stays');
  await w.run(other, shared);
  await w.run(project, mine);
  const check = w.engine.deletionCheck(project.id);
  assert.equal(check.sessions, 1, 'only "mine": shared is used by another project');
  const done = await w.engine.deleteProject(project.id);
  assert.equal(done.sessions, 1);
  assert.equal(w.store.get('sessions', mine.id), null);
  for (const s of [shared, manual, elsewhere]) assert.ok(w.store.get('sessions', s.id), `${s.name} stays`);
  const deleted = w.store.events(0, 1000).filter(e => e.kind === 'session.deleted');
  assert.deepEqual(deleted.map(e => e.data), [{ sessionId: mine.id }], 'the event carries the id only');
});

test('a running session of this project is aborted before it is removed; an intake that is asking cannot be deleted', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Asks' }), sess = await w.session();
  w.engine.markCreatedFor(sess.id, project.id);
  let aborted = false;
  w.engine.running.set(sess.id, { controller: { abort: () => { aborted = true; } }, promise: Promise.resolve() });
  await w.engine.deleteProject(project.id);
  w.engine.running.delete(sess.id);
  assert.equal(aborted, true);
  assert.equal(w.store.get('sessions', sess.id), null);
  const asking = w.engine.createProject({ name: 'Intake' });
  asking.intake = { status: 'asking', questions: [], spec: {}, sources: {}, round: 1 };
  w.store.put('projects', asking);
  w.engine.intakeJobs = new Map([[asking.id, Promise.resolve()]]);
  assert.equal(w.engine.deletionCheck(asking.id).canDelete, false);
  await assert.rejects(w.engine.deleteProject(asking.id), /질문을 만드는 중/);
  w.engine.intakeJobs.clear();
  assert.equal((await w.engine.deleteProject(asking.id)).deleted, true, 'after the question round ends it can go');
});

test('a goal alone can be deleted unless it runs; its queued delivery goes and the session stays', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'One' }), sess = await w.session();
  const sess2 = await w.session('b');
  const a = await w.run(project, sess), b = await w.run(project, sess2);
  w.store.transaction(() => w.engine.enqueue(w.engine.run(a.id), sess.id, 'work', 'queued', 'body'));
  await w.engine.deleteRun(a.id);
  assert.equal(w.store.get('runs', a.id), null);
  assert.equal(w.store.where('deliveries', 'runId', a.id).length, 0);
  assert.ok(w.store.get('runs', b.id));
  assert.ok(w.store.get('sessions', sess.id));
  assert.ok(w.store.events(0, 100).some(e => e.kind === 'run.deleted' && e.data.runId === a.id));
});

test('the store only purges the four record tables and the plain remove still refuses runs', async t => {
  const w = await world(t);
  assert.throws(() => w.store.purge('meta', 'x'), /지울 수 없습니다/);
  assert.throws(() => w.store.remove('runs', 'x'), /지울 수 없습니다/);
});

test('a goal whose hardware reservation is running or uncertain cannot be deleted (the reservation would be left without an owner)', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Reserved' }), sess = await w.session();
  const r = await w.run(project, sess);
  let status = 'running';
  w.engine.resources = { scheduler: { snapshot: () => ({ reservations: [{ id: 'x', taskId: r.id, status }] }) }, cancel() {} };
  assert.match(w.engine.deletionCheck(project.id).reason, /하드웨어 예약이 사용 중이거나 확인이 필요합니다/);
  await assert.rejects(w.engine.deleteRun(r.id), /반납을 확인한 뒤 지우세요/);
  await assert.rejects(w.engine.deleteProject(project.id), /하드웨어 예약/);
  status = 'uncertain';
  await assert.rejects(w.engine.deleteRun(r.id), /하드웨어 예약/);
  status = 'reserved';
  assert.equal(w.engine.deletionCheck(project.id).canDelete, true, 'a reservation that has not started is released and the goal can go');
  w.engine.resources = null;
});

test('an uncertain delivery stops deleting a goal and a project; deleting the sessions keeps another project\'s past deliveries', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Doubt' }), other = w.engine.createProject({ name: 'Other' });
  const sess = await w.session(), shared = await w.session('s2');
  const r = await w.run(project, sess);
  w.store.put('deliveries', { id: id(), runId: r.id, sessionId: sess.id, status: 'uncertain', kind: 'work', createdAt: 1, attempts: [] });
  await assert.rejects(w.engine.deleteRun(r.id), /불확실/);
  await assert.rejects(w.engine.deleteProject(project.id), /불확실/);
  w.store.all('deliveries').forEach(d => w.store.put('deliveries', { ...d, status: 'succeeded' }));
  w.engine.markCreatedFor(shared.id, project.id);
  const done = await w.run(other, shared);
  w.engine.change(done.id, 'stop');
  const past = { id: id(), runId: done.id, sessionId: shared.id, status: 'succeeded', kind: 'work', createdAt: 2, attempts: [] };
  w.store.put('deliveries', past);
  w.engine.store.put('runs', { ...w.engine.run(done.id), sessionId: sess.id });      // 다른 프로젝트 목표는 더 이상 이 세션을 쓰지 않는다
  await w.engine.deleteProject(project.id);
  assert.equal(w.store.get('sessions', shared.id), null, 'the session this project created is gone');
  assert.ok(w.store.get('deliveries', past.id), 'the other project\'s goal keeps its past delivery');
});

test('backfill: an old intake lead session (the name intake makes plus the project\'s own lead reference) gets its origin once; reused, shared, manual, ' +
  'doubly referenced and already marked sessions are left', async t => {
  const w = await world(t);
  const lead = async (name, projectName, over = {}) => {
    const project = w.engine.createProject({ name: projectName }), s = await w.session(name);
    Object.assign(s, { role: 'coordinator', ...over });
    w.store.put('sessions', s);
    project.intake = { status: 'confirmed', lead: { provider: s.provider, model: null, effort: null, sessionId: s.id }, questions: [], spec: {}, sources: {} };
    w.store.put('projects', project);
    return { project, s };
  };
  const made = await lead('앨범 총괄', '앨범');                              // 접수가 만든 이름 + 참조: 붙는다
  const reused = await lead('다른 이름', '반복');                          // 이름 규칙이 다르다(재사용한 세션): 제외
  const shared = await lead('공유 총괄', '공유');                          // 다른 프로젝트의 목표가 쓴다: 제외
  const other = w.engine.createProject({ name: '남의 프로젝트' });
  await w.run(other, shared.s);
  const twice = await lead('둘 총괄', '둘');                                // 두 프로젝트가 같은 세션을 가리킨다: 제외
  const second = w.engine.createProject({ name: '둘 사본' });
  second.intake = { status: 'confirmed', lead: { provider: twice.s.provider, sessionId: twice.s.id }, questions: [], spec: {}, sources: {} };
  w.store.put('projects', second);
  const marked = await lead('표시 총괄', '표시', { createdFor: 'someone-else' });   // 이미 출처가 있다: 그대로
  const manual = await w.session('수동');                                   // 어떤 프로젝트도 가리키지 않는다: 그대로
  const wrongRole = await lead('역할 총괄', '역할', { role: 'actor' });      // 총괄 역할이 아니다: 제외
  const result = w.engine.backfillSessionOrigins();
  assert.deepEqual(result, { skipped: false, count: 1 });
  const origin = s => w.store.get('sessions', s.id).createdFor ?? null;
  assert.equal(origin(made.s), made.project.id);
  for (const [label, item] of [['reused', reused.s], ['shared', shared.s], ['twice', twice.s], ['manual', manual], ['wrong role', wrongRole.s]]) {
    assert.equal(origin(item), null, `${label} is left alone`);
  }
  assert.equal(origin(marked.s), 'someone-else', 'an existing origin is not replaced');
  const events = w.store.events(0, 500).filter(e => e.kind === 'session.backfilled');
  assert.deepEqual(events.map(e => e.data), [{ sessionId: made.s.id }], 'the event carries the id only');
  // 멱등: 다시 불러도 아무것도 하지 않고, 그 뒤에 생긴 이름 일치 세션도 건드리지 않는다.
  const late = await lead('늦은 총괄', '늦은');
  assert.deepEqual(w.engine.backfillSessionOrigins(), { skipped: true, count: 0 });
  assert.equal(origin(late.s), null, 'the migration ran once');
  assert.equal(w.store.events(0, 500).filter(e => e.kind === 'session.backfilled').length, 1);
  // 붙은 출처는 지우기에 쓰인다: 접수 총괄 세션이 프로젝트와 함께 지워진다.
  const done = await w.engine.deleteProject(made.project.id);
  assert.equal(done.sessions, 1);
  assert.equal(w.store.get('sessions', made.s.id), null);
});

test('deleting a project also removes its suggestion records even when the session they ran on stays', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Suggest' }), kept = await w.session('kept');
  const record = (projectId, id2) => w.store.put('deliveries', { id: id2, runId: null, projectId, sessionId: kept.id, kind: 'intake_suggest',
    status: 'succeeded',
    createdAt: 1, attempts: [], result: 'x', inReplyTo: null });
  record(project.id, 'sg-mine');
  record('other-project', 'sg-other');
  await w.engine.deleteProject(project.id);
  assert.equal(w.store.get('deliveries', 'sg-mine'), null, 'this project\'s suggestion record is gone');
  assert.ok(w.store.get('deliveries', 'sg-other'), 'another project\'s record is not touched');
  assert.ok(w.store.get('sessions', kept.id), 'the session itself stays');
});

test('project deletion preserves sessions bound only as another project role', async t => {
  const w = await world(t), owner = w.engine.createProject({ name: 'owner' }), other = w.engine.createProject({ name: 'other' });
  const s = await w.session(); w.engine.markCreatedFor(s.id, owner.id);
  w.store.put('projects', { ...other, roles: { leadSessionId: s.id } });
  assert.equal(w.engine.deletionCheck(owner.id).sessions, 0);
  await w.engine.deleteProject(owner.id);
  assert.ok(w.store.get('sessions', s.id));
  assert.equal(w.store.get('projects', other.id).roles.leadSessionId, s.id);
});


