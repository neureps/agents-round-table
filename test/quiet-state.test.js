import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setQuietOn, setQuietOff, setQuietLegacyOff, setQuietIdle, setQuietRunning, syncQuietStopState, quietEnabled, quietRunning } from '../src/goals/quiet/state.js';

test('quiet state: on, idle, wake and off keep the stored shape; off clears the running state and the rest marks', () => {
  const project = { autopilot: { mode: 'auto' } };
  setQuietOn(project, { policyRevision: 2, startedAt: 10, generation: 4, priorAutopilotMode: 'step' });
  assert.deepEqual(project.quietMode, { enabled: true, policyRevision: 2, startedAt: 10, endedAt: null, state: 'running', idleReason: null, generation: 4, priorAutopilotMode: 'step' });
  assert.equal(quietRunning(project), true);
  setQuietIdle(project, '쉼');assert.deepEqual([project.quietMode.state, project.quietMode.idleReason, project.quietMode.guardIdle], ['idle', '쉼', true]);assert.equal(quietRunning(project), false);assert.equal(quietEnabled(project), true);
  setQuietRunning(project);assert.deepEqual([project.quietMode.state, project.quietMode.idleReason, 'guardIdle' in project.quietMode], ['running', null, false]);
  project.autopilot.stopped = { reason: '실패 반복' };assert.equal(syncQuietStopState(project), true);assert.deepEqual([project.quietMode.state, project.quietMode.idleReason, project.quietMode.stopIdle], ['idle', '실패 반복', true]);
  assert.equal(syncQuietStopState(project), false, 'nothing to change the second time');
  setQuietOff(project, { endedAt: 99, generation: 5 });
  assert.deepEqual(project.quietMode, { enabled: false, policyRevision: 2, startedAt: 10, endedAt: 99, state: 'stopped_by_user', idleReason: null, generation: 5, stopIdle: true });
  assert.equal(quietEnabled(project), false);
  const legacy = { quietMode: { enabled: true } };setQuietLegacyOff(legacy, 3);assert.deepEqual(legacy.quietMode, { enabled: false, policyRevision: null, startedAt: null, endedAt: null, state: 'stopped_by_user', idleReason: null, generation: 3 });
});

test('quiet state: nothing outside quiet/state.js assigns project.quietMode or its fields', async () => {
  const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
  const writers = [];
  for (const file of await walk('src')) {
    if (file === path.join('src', 'goals', 'quiet', 'state.js')) continue;
    if (/\.quietMode(?:\.[A-Za-z]+)? = [^=]|delete [\w.]*quietMode/.test(await readFile(file, 'utf8'))) writers.push(file);
  }
  assert.deepEqual(writers, [], 'use the functions in goals/quiet/state.js');
});
