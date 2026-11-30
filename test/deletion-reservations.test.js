import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';
async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-reservation-delete-'))), cwd = path.join(root, 'work'); await mkdir(cwd);
  const store = new Store(), adapters = new CliAdapters(), engine = new Engine(store, { adapters }); engine.dataDir = path.join(root, 'data');
  adapters.deliver = async () => { throw Error('model must never run'); };
  const project = engine.createProject({ name: 'fixture 삭제 대상' }), other = engine.createProject({ name: '보존할 프로젝트' });
  const session = await engine.createSession({ provider: 'codex', cwd, mode: 'read-only', role: 'coordinator', model: 'gpt-6-sol' });
  session.nativeId = id(); store.put('sessions', session); engine.markCreatedFor(session.id, project.id);
  const run = await engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: 'fixture only',
    criteria: [{ type: 'file', path: 'proof.txt', label: '결과' }] });
  const delivery = { id: id(), runId: run.id, sessionId: session.id, status: 'succeeded', kind: 'work', body: 'original request', result: 'original result' };
  store.put('deliveries', delivery);
  const web = await startServer({ store, engine, port: 0, defaultCwd: cwd });
  await engine.recordsFlush();
  const folder = path.join(engine.dataDir, 'projects', project.id), marker = path.join(folder, 'preserved.txt'); await mkdir(folder, { recursive: true });
  await writeFile(marker, 'private project data');
  const original = path.join(cwd, 'provider-original.txt'); await writeFile(original, 'provider original stays');
  const approval = engine.approvalFile(delivery.id); await mkdir(path.dirname(approval), { recursive: true }); await writeFile(approval, 'private approval fixture');
  const call = (target, body) => fetch(web.origin + '/api' + target, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${web.adminToken}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const snapshot = () => Object.fromEntries(['projects', 'sessions', 'runs', 'deliveries', 'invites', 'meta'].map(table => [table, store.all(table)]));
  const preserved = async before => {
    assert.deepEqual(snapshot(), before); assert.equal(await readFile(marker, 'utf8'), 'private project data');
    assert.equal(await readFile(approval, 'utf8'), 'private approval fixture'); assert.equal(await readFile(original, 'utf8'), 'provider original stays');
  };
  t.after(async () => { await web.close(); await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, store, engine, project, other, session, run, delivery, marker, approval, original, call, snapshot, preserved };
}
const cases = {
  running: w => ({ reservations: [{ status: 'running', taskId: w.run.id, sessionId: w.session.nativeId }] }),
  uncertain: w => ({ reservations: [{ status: 'uncertain', taskId: w.run.id, sessionId: w.session.id }] }),
  exception: () => { throw Error('fixture reservation query failed'); },
  null: () => null,
  missing_list: () => ({}),
  invalid_list: () => ({ reservations: {} }),
  invalid_entry: () => ({ reservations: [null] }),
  unknown_status: () => ({ reservations: [{ status: 'unknown-new-state' }] }),
  missing_owner: () => ({ reservations: [{ status: 'running' }] })
};
for (const [label, snapshot] of Object.entries(cases)) test(`${label}: preview and fresh engine/HTTP run/project deletes refuse and preserve DB/files`, async t => {
  const w = await fixture(t); let current = { reservations: [] };
  w.engine.resources = { scheduler: { snapshot: () => current }, cancel() {} };
  assert.equal((await (await w.call(`/projects/${w.project.id}/delete-check`)).json()).canDelete, true, 'old preview was allowed');
  // The POST must re-read now, even though the caller already saw an allowed preview.
  w.engine.resources.scheduler.snapshot = () => snapshot(w);
  const before = w.snapshot();
  const preview = await (await w.call(`/projects/${w.project.id}/delete-check`)).json(); assert.equal(preview.canDelete, false);
  assert.match(preview.reason, /하드웨어 예약/);
  for (const remove of [() => w.engine.deleteRun(w.run.id), () => w.engine.deleteProject(w.project.id)]) {
    await assert.rejects(remove(), e => e.status === 409); await w.preserved(before);
  }
  for (const endpoint of [`/runs/${w.run.id}/delete`, `/projects/${w.project.id}/delete`]) {
    const response = await w.call(endpoint, {}); assert.equal(response.status, 409); assert.match((await response.json()).error, /하드웨어 예약/);
    await w.preserved(before);
  }
  assert.equal(w.store.events().some(e => ['run.deleted', 'project.deleted'].includes(e.kind)), false);
});
for (const target of ['run', 'project']) for (const service of ['unconfigured', 'empty', 'unrelated', 'reserved'])
  test(`${target} normal deletion succeeds with ${service} reservations and preserves provider/other project`, async t => {
    const w = await fixture(t);
    w.engine.resources = service === 'unconfigured' ? null : { scheduler: { snapshot: () => ({ reservations: service === 'empty' ? []
      : [{ status: service === 'unrelated' ? 'running' : 'reserved', taskId: service === 'unrelated' ? 'other-run' : w.run.id, sessionId: w.session.id }] }) }, cancel() {} };
    const endpoint = target === 'run' ? `/runs/${w.run.id}/delete` : `/projects/${w.project.id}/delete`;
    assert.equal((await w.call(endpoint, {})).status, 200); assert.equal(w.store.get('runs', w.run.id), null);
    assert.equal(w.store.get('deliveries', w.delivery.id), null); assert.ok(w.store.get('projects', w.other.id));
    assert.equal(await readFile(w.original, 'utf8'), 'provider original stays');
    assert.equal(await stat(w.approval).then(() => true, () => false), false);
    if (target === 'project') { assert.equal(w.store.get('projects', w.project.id), null); assert.equal(await stat(w.marker).then(() => true, () => false), false); }
    else { assert.ok(w.store.get('sessions', w.session.id)); assert.equal(await readFile(w.marker, 'utf8'), 'private project data'); }
  });
test('configured service without a usable scheduler blocks even a project with no goals', async t => {
  const w = await fixture(t);
  for (const resources of [{}, { scheduler: {} }, { scheduler: { snapshot: 1 } },
    { scheduler: { snapshot: () => ({ reservations: [{ status: 'running' }] }) } }]) {
    w.engine.resources = resources; assert.equal(w.engine.deletionCheck(w.other.id).canDelete, false);
    assert.equal((await w.call(`/projects/${w.other.id}/delete`, {})).status, 409); assert.ok(w.store.get('projects', w.other.id));
  }
});
test('registration removal and coordinator candidates share the conservative reservation query', async t => {
  const w = await fixture(t), free = await w.engine.createSession({ provider: 'codex', cwd: w.session.cwd, role: 'coordinator', model: 'gpt-6-sol' });
  const project = w.engine.startIntakeSetup({ requirement: 'fixture 후보 조회만' });
  for (const bad of [() => null, () => ({}), () => ({ reservations: [null] }), () => { throw Error('fixture offline'); }]) {
    w.engine.resources = { scheduler: { snapshot: bad } };
    assert.equal(w.engine.sessionDeletionCheck(free.id).canDelete, false);
    const c = w.engine.intakeLeadOptions(project.id, free.cwd).candidates.find(c => c.id === free.id); assert.equal(c.canUse, false);
    assert.ok(c.blockers.some(b => /예약 상태/.test(b.reason)));
  }
  w.engine.resources = null; assert.equal(w.engine.sessionDeletionCheck(free.id).canDelete, true);
  assert.equal(w.engine.intakeLeadOptions(project.id, free.cwd).candidates.find(c => c.id === free.id).canUse, true);
});
