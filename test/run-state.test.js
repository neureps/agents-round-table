import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { transition, RUN_TRANSITIONS, unlistedTransitions } from '../src/goals/run-state.js';

test('run-state: transition writes the status, returns the run, tolerates same-state writes, and records (never blocks) unlisted transitions unless strict', () => {
  const run = { status: 'ready' };
  assert.equal(transition(run, 'waiting_result'), run);assert.equal(run.status, 'waiting_result');
  transition(run, 'waiting_result');assert.equal(run.status, 'waiting_result');
  const previous = process.env.RT_STRICT_TRANSITIONS;
  try {
    delete process.env.RT_STRICT_TRANSITIONS;
    transition(run, 'completed');transition(run, 'ready');assert.equal(run.status, 'ready', 'not strict: an unlisted transition is still applied');assert.ok(unlistedTransitions.has('completed→ready'));
    process.env.RT_STRICT_TRANSITIONS = '1';
    assert.throws(() => transition({ status: 'completed' }, 'ready'), /전이 표에 없는 전이: completed→ready/);
    assert.doesNotThrow(() => transition({ status: 'paused' }, 'ready'));
  } finally { if (previous === undefined) delete process.env.RT_STRICT_TRANSITIONS; else process.env.RT_STRICT_TRANSITIONS = previous; }
});

test('run-state: the table has no way out of completed or cancelled, and every target is a known state', () => {
  const known = new Set(['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'completed', 'cancelled', 'parked']);
  assert.equal(RUN_TRANSITIONS.completed, undefined);assert.equal(RUN_TRANSITIONS.cancelled, undefined);
  for (const [from, targets] of Object.entries(RUN_TRANSITIONS)) { assert.ok(known.has(from), from);for (const to of targets) assert.ok(known.has(to), `${from}→${to}`); }
});

test('run-state: no module writes run.status directly (the legacy parked state is moved through transition() by goals/startup.js)', async () => {
  const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
  const allowed = new Set([path.join('src', 'goals', 'run-state.js')]);
  const writers = [];
  for (const file of await walk('src')) {
    if (allowed.has(file)) continue;
    if (/(?<![\w.])(?:run|currentRun)\.status ?=(?!=)/.test(await readFile(file, 'utf8'))) writers.push(file);
  }
  assert.deepEqual(writers, [], 'use transition(run, to) from goals/run-state.js');
});

// 결함 D41: 표에 없는 전이와 의도를 확인해야 하는 전이를 운영에서 몇 번 타는지 기록만 남긴다(막지도 던지지도 않는다).
test('D41: unlisted and watched transitions are recorded in the store (count, first/last time, last goal) and still happen', async t => {
  const { Store } = await import('../src/core/store.js');
  const { Engine } = await import('../src/engine.js');
  const { transition } = await import('../src/goals/run-state.js');
  const store = new Store(), engine = new Engine(store, { now: () => 5000 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const previousStrict = process.env.RT_STRICT_TRANSITIONS;delete process.env.RT_STRICT_TRANSITIONS;
  t.after(() => { if (previousStrict !== undefined) process.env.RT_STRICT_TRANSITIONS = previousStrict; });
  const run = { id: 'r1', status: 'ready' };
  transition(run, 'completed');      // listed but on the watch list (ready → completed)
  transition({ id: 'r2', status: 'ready' }, 'completed');
  const odd = { id: 'r3', status: 'completed' };
  transition(odd, 'ready');      // completed → anything is not in the table
  assert.equal(run.status, 'completed');assert.equal(odd.status, 'ready', 'nothing is blocked');
  const rows = store.where('meta', 'kind', 'transition-watch');
  const byPair = Object.fromEntries(rows.map(r => [`${r.from}→${r.to}`, r]));
  assert.equal(byPair['ready→completed'].count, 2);assert.equal(byPair['ready→completed'].listed, true);assert.equal(byPair['ready→completed'].lastRunId, 'r2');
  assert.equal(byPair['completed→ready'].count, 1);assert.equal(byPair['completed→ready'].listed, false);
  assert.equal(engine.transitionWatch().length, 2);
});
