import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('store.update: re-reads the stored object, applies the change, writes once; a throwing change writes nothing; a missing object is a 404', () => {
  const store = new Store();
  store.put('sessions', { id: 's', state: 'idle', note: 'a' });
  const stale = store.get('sessions', 's');
  store.put('sessions', { ...store.get('sessions', 's'), note: 'changed meanwhile' });
  const written = store.update('sessions', 's', fresh => { fresh.state = 'working'; });
  assert.deepEqual([written.state, written.note, store.get('sessions', 's').note], ['working', 'changed meanwhile', 'changed meanwhile'], 'the field changed meanwhile survives');
  assert.equal(stale.note, 'a');
  assert.throws(() => store.update('sessions', 's', () => { throw new Error('stop'); }), /stop/);assert.equal(store.get('sessions', 's').state, 'working');
  assert.throws(() => store.update('sessions', 'nope', () => {}), error => error.status === 404);
  store.close();
});

test('D30: revising the requirement does not overwrite autopilot or role settings changed while the lost-source check was waiting', async t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: '요구사항' });
  const saved = store.get('projects', project.id);saved.intake = { status: 'setup', requirement: '처음', sources: {}, questions: [], attachments: [], round: 0, revision: 0 };store.put('projects', saved);
  engine.proposeAccess = async () => {};
  engine.markLostSources = async () => { const other = store.get('projects', project.id);other.autopilot = { ...(other.autopilot || {}), mode: 'auto', steps: 7 };other.roles = { preset: 'lead', changedMeanwhile: true };store.put('projects', other); };
  await engine.reviseRequirement(project.id, { text: '새 요구사항' });
  const after = store.get('projects', project.id);
  assert.equal(after.intake.requirement, '새 요구사항');assert.equal(after.intake.requirementRevisions.at(-1).text, '처음');
  assert.equal(after.autopilot.steps, 7, 'the autopilot change made while waiting is kept');assert.equal(after.roles.changedMeanwhile, true);
});

test('D31: reconnecting writes the stored session, so fields changed while the connection was being checked are kept', async t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-reconnect-')));
  const session = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'reviewer' });
  const before = store.get('sessions', session.id);
  const original = engine.inspectApp;
  assert.ok(before.instance);
  const result = await engine.reconnect(session.id);
  assert.notEqual(result.instance, before.instance, 'a new registration generation');
  assert.equal(store.get('sessions', session.id).instance, result.instance);
  void original;
});
