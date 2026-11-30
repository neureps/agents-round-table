import test from 'node:test';
import assert from 'node:assert/strict';
import { autopilot, AUTOPILOT, MODES, DEFAULT_BUDGET, newAutopilot, isNight, autopilotStage, nextPrompt } from '../src/goals/autopilot.js';
import { autopilotSettings } from '../src/goals/autopilot/settings.js';
import { autopilotLoop } from '../src/goals/autopilot/loop.js';
import { autopilotSteps } from '../src/goals/autopilot/steps.js';

test('autopilot modules: the assembled mixin has every method once and the old import path keeps its exports', () => {
  const all = [autopilotSettings, autopilotLoop, autopilotSteps].flatMap(part => Object.keys(part));
  assert.equal(new Set(all).size, all.length);assert.deepEqual(Object.keys(autopilot).sort(), [...all].sort());assert.equal(all.length, 26);
  assert.equal(typeof newAutopilot, 'function');assert.equal(typeof isNight, 'function');assert.equal(typeof autopilotStage, 'function');assert.equal(typeof nextPrompt, 'function');
  assert.ok(AUTOPILOT.maxFailures && MODES.includes('auto') && DEFAULT_BUDGET.rounds);
});

test('quick, role-change and goals modules: each assembled mixin has every method of its parts exactly once', async () => {
  const { quickGoals } = await import('../src/goals/quick.js'), { roleChange } = await import('../src/goals/role-change.js'), { goals } = await import('../src/goals/goals.js');
  const parts = {
    quick: [(await import('../src/goals/quick/folders.js')).quickFolders, (await import('../src/goals/quick/roles.js')).quickRoles, (await import('../src/goals/quick/goal.js')).quickGoalFlow],
    roleChange: [(await import('../src/goals/role-change/request.js')).roleChangeRequest, (await import('../src/goals/role-change/rebind.js')).roleChangeRebind, (await import('../src/goals/role-change/advance.js')).roleChangeAdvance],
    goals: [(await import('../src/goals/goal/create.js')).goalCreate, (await import('../src/goals/goal/change.js')).goalChange, (await import('../src/goals/goal/settings.js')).goalSettings]
  };
  for (const [name, mixin, count] of [['quick', quickGoals, 32], ['roleChange', roleChange, 17], ['goals', goals, 18]]) {
    const all = parts[name].flatMap(part => Object.keys(part));
    assert.equal(new Set(all).size, all.length, name);assert.deepEqual(Object.keys(mixin).sort(), [...all].sort(), name);assert.equal(all.length, count, name);
  }
});
