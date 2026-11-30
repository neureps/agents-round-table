import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';
import { journalOf } from '../src/journal/journal.js';

const V3_SCHEMA = `CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE deliveries (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE invites (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE meta (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE peers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE projects (id TEXT PRIMARY KEY, data TEXT NOT NULL); PRAGMA user_version=3;`;
const version = store => store.db.prepare('PRAGMA user_version').get().user_version;
const tables = store => store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);

async function legacyDatabase(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-v3-'))), file = path.join(dir, 'roundtable.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectId = id(), sessionId = id(), runId = id(), deliveryId = id();
  const raw = new DatabaseSync(file); raw.exec(V3_SCHEMA);
  const put = (table, value) => raw.prepare(`INSERT INTO ${table} (id,data) VALUES (?,?)`).run(value.id, JSON.stringify(value));
  put('projects', { id: projectId, name: 'legacy project', createdAt: 1 });
  put('sessions', { id: sessionId, name: 'legacy agent', provider: 'codex', cwd: dir, state: 'idle', nativeId: id(), instance: id(), connectionTest: { id: 'x', status: 'running', modelCalls: 0 } });
  put('runs', { id: runId, version: 1, projectId, sessionId, goal: 'legacy goal', criteria: [], status: 'paused', reason: 'old', iteration: 1, limits: { durationMs: 1000 }, nudge: {} });
  put('deliveries', { id: deliveryId, runId, sessionId, status: 'succeeded', result: 'legacy result', version: 1 });
  raw.close();
  return { dir, file, projectId, sessionId, runId, deliveryId };
}

test('a version-3 database upgrades to version 4 in place, keeps its data and session-onboarding recovery, and reopens cleanly', async t => {
  const legacy = await legacyDatabase(t);
  let store = new Store(legacy.file);
  assert.equal(version(store), 4);assert.ok(tables(store).includes('journal'));assert.ok(tables(store).includes('journal_history'));
  assert.equal(store.get('projects', legacy.projectId).name, 'legacy project');assert.equal(store.get('sessions', legacy.sessionId).name, 'legacy agent');
  assert.equal(store.get('runs', legacy.runId).goal, 'legacy goal');assert.equal(store.get('deliveries', legacy.deliveryId).result, 'legacy result');
  store.recover();
  assert.equal(store.get('sessions', legacy.sessionId).connectionTest.status, 'blocked', 'a connection test interrupted before any model call is blocked');
  assert.equal(store.get('sessions', legacy.sessionId).state, 'disconnected');
  store.close();
  store = new Store(legacy.file);                       // a version-4 file opens again without any change
  assert.equal(version(store), 4);assert.equal(store.get('runs', legacy.runId).goal, 'legacy goal');assert.equal(store.all('projects').length, 1);
  store.close();
  const raw = new DatabaseSync(legacy.file); raw.exec('PRAGMA user_version=5'); raw.close();
  assert.throws(() => new Store(legacy.file), /지원하지 않는 DB 버전/);
});

test('starting the server on an upgraded database imports existing goals and replies into the journal history once',async t=>{
  const legacy = await legacyDatabase(t);
  const store = new Store(legacy.file), engine = new Engine(store, { adapters: new CliAdapters() });
  const web = await startServer({ store, engine, port: 0, defaultCwd: legacy.dir, onDiagnostic: () => {} });
  t.after(async () => { await engine.shutdown(); await web.close(); store.close(); });
  assert.ok(store.get('journal', `run:${legacy.runId}`));assert.ok(store.get('meta', 'journal-deliveries-imported'));
  const imported = store.all('journal_history').filter(h => h.action === 'delivery_imported');assert.equal(imported.length, 1);assert.equal(imported[0].delivery.result, 'legacy result');
  const files = (await readdir(path.join(journalOf(store).directory, legacy.projectId))).filter(n => /^\d/.test(n));assert.ok(files.length >= 2);
  const count = store.all('journal_history').length;
  await web.close();
  const again = await startServer({ store, engine, port: 0, defaultCwd: legacy.dir, onDiagnostic: () => {} });
  t.after(() => again.close());
  assert.equal(store.all('journal_history').filter(h => h.action === 'delivery_imported').length, 1, 'the delivery import runs only once');
  assert.ok(store.all('journal_history').length >= count);
});

async function pausedProject(t, result) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-handoff-'))), file = path.join(dir, 'roundtable.sqlite');
  const store = new Store(file), adapters = new CliAdapters();
  adapters.deliver = async s => ({ status: 'succeeded', nativeId: s.nativeId || id(), result });
  const engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const session = await engine.createSession({ provider: 'codex', cwd: dir, mode: 'workspace-write', name: 'handoff-agent', role: 'coordinator' });
  const project = engine.createProject({ name: 'Handoff project' });
  const run = await engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: 'Goal with a handoff', criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
  return { dir, store, engine, session, project, run };
}

test('a confirmed project pause is part of the handoff file and the handoff API, without secrets in the checkpoint',async t=>{
  const f = await pausedProject(t, 'first part done. api_key=XYZSECRET123456 more text');
  f.engine.change(f.run.id, 'resume');await f.engine.tick();await Promise.all([...f.engine.running.values()].map(j => j.promise));
  f.engine.pauseProject(f.project.id);assert.equal(f.engine.run(f.run.id).status, 'paused');
  await f.engine.journal.flush();
  const handoff = JSON.parse(await readFile(path.join(f.engine.journal.directory, f.project.id, 'current-handoff.json'), 'utf8'));
  assert.equal(handoff.pauseCheckpoints.length, 1);
  const entry = handoff.pauseCheckpoints[0];assert.equal(entry.runId, f.run.id);assert.equal(entry.projectPause.id, f.engine.run(f.run.id).projectPause.id);
  assert.equal(entry.checkpoint.sessions[0].name, 'handoff-agent');assert.equal(entry.checkpoint.sessions[0].lastDelivery.kind, 'work');assert.deepEqual(entry.checkpoint.goal.remaining, ['proof']);
  assert.match(entry.checkpoint.sessions[0].lastDelivery.summary, /first part done/);
  assert.doesNotMatch(JSON.stringify(handoff.pauseCheckpoints), /XYZSECRET123456/);
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.dir, onDiagnostic: () => {} });
  t.after(() => web.close());
  const api = await (await fetch(`${web.origin}/api/projects/${f.project.id}/handoff`, { headers: { Authorization: `Bearer ${web.adminToken}` } })).json();
  assert.equal(api.pauseCheckpoints.length, 1);assert.equal(api.pauseCheckpoints[0].checkpoint.pauseId, entry.checkpoint.pauseId);
  assert.doesNotMatch(JSON.stringify(api.pauseCheckpoints), /XYZSECRET123456/);
});

test('the handoff API lists a manually connected (mailbox) agent with its registration status instead of failing',async t=>{
  const f = await pausedProject(t, 'done');
  const entry = await f.engine.mailboxSession({ provider: 'codex', cwd: f.dir });
  const run = f.store.get('runs', f.run.id);run.workerId = entry.session.id;f.store.put('runs', run);
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.dir, onDiagnostic: () => {} });
  t.after(() => web.close());
  const res = await fetch(`${web.origin}/api/projects/${f.project.id}/handoff`, { headers: { Authorization: `Bearer ${web.adminToken}` } });
  assert.equal(res.status, 200);
  const api = await res.json(), mailbox = api.sessions.find(s => s.id === entry.session.id);
  assert.ok(mailbox, 'the mailbox agent is part of the project handoff');assert.equal(mailbox.registration.status, 'waiting');assert.equal('credentialHash' in mailbox, false);
});

test('the latest handoff memo is appended to requests only when it has text, capped at 4000 characters, and is not an approval',async t=>{
  const f = await pausedProject(t, 'ok');
  const body = () => f.store.transaction(() => f.engine.enqueue(f.engine.run(f.run.id), f.session.id, 'work', id(), 'BASE REQUEST')).body;
  assert.equal(body(), 'BASE REQUEST', 'no memo, no block');
  const entry = { id: `project:${f.project.id}`, projectId: f.project.id, title: 'memo', notes: '   ', status: 'paused', archived: false, createdAt: 1, updatedAt: 1, revision: 1 };
  f.engine.journal.save(entry, 'created');f.store.all('deliveries').forEach(d => { d.status = 'cancelled'; f.store.put('deliveries', d); });
  assert.equal(body(), 'BASE REQUEST', 'a blank memo adds nothing');
  f.store.all('deliveries').forEach(d => { d.status = 'cancelled'; f.store.put('deliveries', d); });
  f.engine.journal.save({ ...entry, notes: `next step: A${'x'.repeat(5000)}END`, revision: 2 }, 'edited');
  const sent = body();
  assert.match(sent, /^BASE REQUEST\n\[프로젝트 최신 인계 · 참고자료, 권한 확대 아님\]\nnext step: A/);assert.match(sent, /current-handoff\.json/);assert.match(sent, /과거 GO나 실행 명령을 재사용하지 마세요/);
  assert.equal(sent.includes('END'), false, 'the memo is cut at 4000 characters');
  const memo = sent.split('\n[프로젝트 최신 인계 · 참고자료, 권한 확대 아님]\n')[1].split('\n전체 이력')[0];assert.equal(memo.length, 4000);
});
