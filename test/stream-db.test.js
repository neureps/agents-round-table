import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

function files(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'roundtable-stream-fault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, main: path.join(dir, 'roundtable.sqlite'), stream: path.join(dir, 'roundtable-stream.sqlite') };
}
const preserved = f => readdirSync(f.dir).filter(name => name.includes('.broken-')).map(name => path.join(f.dir, name));
function usable(store) {
  store.put('meta', { id: 'alive', value: 1 });
  assert.equal(store.get('meta', 'alive').value, 1);
  store.put('deliveries', { id: 'd' });
  store.purge('deliveries', 'd');
  assert.equal(store.get('deliveries', 'd'), null);
  const cursor = store.sequence();
  store.event('alive', {});
  assert.equal(store.events(cursor).at(-1).kind, 'alive');
}
function disabled(store) {
  assert.equal(store.streamDb, null);
  assert.equal(store.addStream('d', 1, { type: 'text', text: 'x' }), null);
  assert.deepEqual(store.streamSince('d'), []);
  assert.equal(store.pruneStream(2), 0);
  assert.equal(store.streamSize(), 0);
  assert.equal(store.streamBytes('d'), 0);
  const engine = new Engine(store);
  let signals = 0;
  store.on('stream', () => signals++);
  assert.equal(engine.recordStream('d', { type: 'text', text: 'x' }), false);
  engine.finishStream('d', { result: 'done' });
  assert.equal(signals, 0, 'disabled storage never announces an unstored entry');
  assert.ok(store.diagnostics.length);
  usable(store);
  store.close();
}

test('garbage and its WAL/SHM are preserved together before a fresh private stream DB is created', t => {
  const f = files(t), contents = ['garbage', 'old-wal', 'old-shm'];
  for (const [i, suffix] of ['', '-wal', '-shm'].entries()) writeFileSync(f.stream + suffix, contents[i]);
  const store = new Store(f.main);
  t.after(() => store.close());
  assert.ok(store.streamDb);
  const [backup] = preserved(f);
  assert.ok(backup);
  for (const [i, suffix] of ['', '-wal', '-shm'].entries())
    assert.equal(readFileSync(path.join(backup, path.basename(f.stream) + suffix), 'utf8'), contents[i]);
  assert.equal(statSync(backup).mode & 0o777, 0o700);
  usable(store);
  const seq = store.addStream('d', 3, { type: 'text', text: 'fresh' });
  assert.ok(seq > 0);
  assert.equal(store.streamSince('d')[0].entry.text, 'fresh');
  for (const suffix of ['', '-wal', '-shm']) assert.equal(statSync(f.stream + suffix).mode & 0o777, 0o600);
  assert.match(store.diagnostics.join('\n'), /보존 경로/);
});

test('a same-name directory and its contents are preserved and the main database stays usable', t => {
  const f = files(t);
  mkdirSync(f.stream);
  writeFileSync(path.join(f.stream, 'original'), 'keep me');
  const store = new Store(f.main);
  t.after(() => store.close());
  usable(store);
  assert.equal(readFileSync(path.join(preserved(f)[0], path.basename(f.stream), 'original'), 'utf8'), 'keep me');
  assert.ok(store.addStream('d', 1, { type: 'text', text: 'new' }));
});

test('preservation failure leaves every original byte available and disables only stream features', t => {
  const f = files(t);
  writeFileSync(f.stream, 'garbage');
  writeFileSync(f.stream + '-wal', 'wal');
  writeFileSync(f.stream + '-shm', 'shm');
  let moves = 0;
  const store = new Store(f.main, { streamRename: (from, to) => {
    if (++moves === 2) throw new Error('injected preservation failure');
    renameSync(from, to);
  } });
  assert.equal(moves, 2, 'no retry or new database after a partial move');
  assert.equal(existsSync(f.stream), false);
  assert.equal(readFileSync(path.join(preserved(f)[0], path.basename(f.stream)), 'utf8'), 'garbage');
  assert.equal(readFileSync(f.stream + '-wal', 'utf8'), 'wal');
  assert.equal(readFileSync(f.stream + '-shm', 'utf8'), 'shm');
  disabled(store);
  const again = new Store(f.main);
  t.after(() => again.close());
  assert.ok(again.streamDb, 'restart preserves orphan sidecars before making a fresh database');
  const backups = preserved(f);
  assert.equal(backups.length, 2);
  const sidecars = backups.find(folder => existsSync(path.join(folder, path.basename(f.stream) + '-wal')));
  assert.equal(readFileSync(path.join(sidecars, path.basename(f.stream) + '-wal'), 'utf8'), 'wal');
  assert.equal(readFileSync(path.join(sidecars, path.basename(f.stream) + '-shm'), 'utf8'), 'shm');
  assert.deepEqual(again.streamSince('d'), []);
  assert.ok(again.addStream('d', 3, { type: 'text', text: 'fresh after restart' }));
  usable(again);
});

test('recreation is attempted once and a permission failure retains the quarantined original', t => {
  const f = files(t);
  writeFileSync(f.stream, 'garbage');
  let attempts = 0;
  const store = new Store(f.main, { chmod: (file, mode) => {
    if (file === f.stream) { attempts++; throw Object.assign(new Error('no permission'), { code: 'EACCES' }); }
    chmodSync(file, mode);
  } });
  assert.equal(attempts, 1);
  assert.equal(readFileSync(path.join(preserved(f)[0], path.basename(f.stream)), 'utf8'), 'garbage');
  assert.equal(store.diagnostics.length, 3, 'original failure, preservation location and recreation failure accumulate');
  disabled(store);
});

for (const suffix of ['', '-wal', '-shm']) test(`stream ${suffix || 'DB'} symlink is refused without chmod or moving its target`, t => {
  const f = files(t), target = path.join(f.dir, 'target');
  writeFileSync(target, 'keep target', { mode: 0o644 });
  symlinkSync(target, f.stream + suffix);
  const touched = [];
  const store = new Store(f.main, { chmod: (file, mode) => { touched.push(file); chmodSync(file, mode); } });
  assert.equal(lstatSync(f.stream + suffix).isSymbolicLink(), true);
  assert.equal(readFileSync(target, 'utf8'), 'keep target');
  assert.equal(statSync(target).mode & 0o777, 0o644);
  assert.equal(touched.some(file => file.startsWith(f.stream)), false);
  assert.deepEqual(preserved(f), []);
  disabled(store);
});

test('a dangling stream symlink is also refused', t => {
  const f = files(t), target = path.join(f.dir, 'absent');
  symlinkSync(target, f.stream);
  const store = new Store(f.main);
  assert.equal(existsSync(target), false);
  assert.equal(lstatSync(f.stream).isSymbolicLink(), true);
  disabled(store);
});

test('a healthy stream permission failure is not classified as corruption', t => {
  const f = files(t), initial = new Store(f.main);
  initial.addStream('d', 1, { type: 'text', text: 'old' });
  initial.close();
  const bytes = readFileSync(f.stream);
  const store = new Store(f.main, { chmod: (file, mode) => {
    if (file === f.stream) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    chmodSync(file, mode);
  } });
  assert.deepEqual(preserved(f), []);
  assert.deepEqual(readFileSync(f.stream), bytes);
  disabled(store);
  const again = new Store(f.main);
  assert.equal(again.streamSince('d')[0].entry.text, 'old');
  again.close();
});

test('a locked healthy stream is disabled without quarantine or losing its old records', t => {
  const f = files(t), initial = new Store(f.main);
  initial.addStream('d', 1, { type: 'text', text: 'old' });
  initial.close();
  const lock = new DatabaseSync(f.stream);
  t.after(() => lock.close());
  lock.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
  const store = new Store(f.main);
  assert.deepEqual(preserved(f), []);
  disabled(store);
  lock.exec('ROLLBACK');
  const again = new Store(f.main);
  assert.equal(again.streamSince('d')[0].entry.text, 'old');
  again.close();
});

test('schema failure and main-index failure accumulate diagnostics without stopping the main store', t => {
  const f = files(t), initial = new Store(f.main);
  initial.db.exec('DROP INDEX events_project; DROP INDEX events_run');
  initial.db.prepare('INSERT INTO events(at,kind,data) VALUES (1,?,?)').run('bad', '{');
  initial.streamDb.exec('DROP TABLE stream_events; CREATE VIEW stream_events AS SELECT 1 AS id');
  initial.close();
  const store = new Store(f.main);
  assert.match(store.diagnostics[0], /events 인덱스/);
  assert.match(store.diagnostics[1], /대화 DB/);
  assert.deepEqual(preserved(f), [], 'incompatible schema is not corrupt data');
  disabled(store);
});

test('healthy stream persistence, retention and purge still work across reopen', t => {
  const f = files(t), initial = new Store(f.main);
  initial.addStream('d', 1, { type: 'text', text: 'old' });
  initial.addStream('d', 3, { type: 'text', text: 'new' });
  initial.close();
  const store = new Store(f.main);
  t.after(() => store.close());
  assert.deepEqual(store.diagnostics, []);
  assert.equal(store.pruneStream(2), 1);
  assert.equal(store.streamSince('d')[0].entry.text, 'new');
  assert.ok(store.streamBytes('d') > 0 && store.streamSize() > 0);
  store.purge('deliveries', 'd');
  assert.deepEqual(store.streamSince('d'), []);
  usable(store);
});

for (const fault of ['garbage', 'directory', 'recovery failure', 'symlink'])
  test(`isolated HTTP server starts with ${fault} in the stream path and main state remains readable`, async t => {
    const f = files(t);
    if (fault === 'directory') mkdirSync(f.stream);
    else if (fault === 'symlink') symlinkSync(path.join(f.dir, 'missing'), f.stream);
    else writeFileSync(f.stream, 'garbage');
    const store = new Store(f.main, fault === 'recovery failure' ? { streamRename: () => { throw new Error('cannot preserve'); } } : {});
    const engine = new Engine(store);
    engine.dataDir = path.join(f.dir, 'data');
    let web;
    t.after(async () => { await web?.close(); await engine.shutdown(); store.close(); });
    const { startServer } = await import('../src/web/server.js');
    web = await startServer({ store, engine, port: 0, defaultCwd: f.dir, onDiagnostic: () => {} });
    const response = await fetch(`${web.origin}/api/state`, { headers: { Authorization: `Bearer ${web.adminToken}` } });
    assert.equal(response.status, 200);
    await response.json();
    usable(store);
  });
