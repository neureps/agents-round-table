import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { createRuntime } from '../src/core/runtime.js';

test('runtime: every in-memory registry exists from construction and no module creates one lazily', async t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  for (const key of Object.keys(createRuntime())) assert.ok(key in engine, `engine.${key} exists after construction`);
  assert.ok(engine.intakeCandidateJobs instanceof Map && engine.intakeStartingGoals instanceof Set, 'the two look-alike names are now distinct');
  const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
  const lazy = [];
  for (const file of await walk('src/goals')) {
    const text = await readFile(file, 'utf8');
    for (const match of text.matchAll(/this\.(\w+) (?:\?\?|\|\|)= (?:new (?:Map|Set)\b|\{)/g)) lazy.push(`${file}: this.${match[1]}`);
  }
  assert.deepEqual(lazy, [], 'create it in core/runtime.js instead');
});

test('startup: engine.start() sets the data folder, turns the decision records on and sets the spec export folder (what cli.js did by hand)', async t => {
  const { mkdtemp, realpath } = await import('node:fs/promises');
  const os = await import('node:os'), path = await import('node:path');
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-start-')));
  assert.equal(engine.start({ dataDir: dir, specExportDir: null }), engine);
  assert.deepEqual([engine.dataDir, engine.specExportDir], [dir, null]);
  engine.start({ dataDir: dir, specExportDir: path.join(dir, 'spec') });assert.equal(engine.specExportDir, path.join(dir, 'spec'));
});
