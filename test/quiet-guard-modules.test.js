import test from 'node:test';
import assert from 'node:assert/strict';
import { quietGuard, takeCheckpoint, quietCheckpointRef, failureKey, failureCategory, BACKOFF_MS, HEAL_STEPS } from '../src/goals/quiet-guard.js';
import { quietTick } from '../src/goals/quiet/tick.js';
import { quietRecoveryUncertain } from '../src/goals/quiet/recovery/uncertain.js';
import { quietRecoveryResume } from '../src/goals/quiet/recovery/resume.js';
import { quietRecoveryHeal } from '../src/goals/quiet/recovery/heal.js';
import { quietGuardsLimits } from '../src/goals/quiet/guards/limits.js';
import { quietRest } from '../src/goals/quiet/rest.js';
import { quietFormatGate } from '../src/goals/quiet/format-gate.js';
import { quietRemainingWork } from '../src/goals/quiet/remaining-work.js';
import { quietCheckpoint } from '../src/goals/quiet/checkpoint.js';
import { quietDeferred } from '../src/goals/quiet/deferred.js';

test('quiet guard modules: the assembled mixin has every method of every part exactly once, and the old import path still exports the helpers', () => {
  const parts = [quietTick, quietRecoveryUncertain, quietRecoveryResume, quietRecoveryHeal, quietGuardsLimits, quietRest, quietFormatGate, quietRemainingWork, quietCheckpoint, quietDeferred];
  const all = parts.flatMap(part => Object.keys(part));
  assert.equal(new Set(all).size, all.length, 'no method is defined in two parts (the later one would hide the earlier)');
  assert.deepEqual(Object.keys(quietGuard).sort(), [...all].sort());
  assert.equal(all.length, 59);
  for (const name of ['quietGuardTick', 'quietResolveUncertain', 'quietResumeRun', 'quietHealStep', 'quietBlockedTick', 'quietBackfillProvisional', 'quietStuckItemTick', 'quietPlanWakeTick', 'quietCloseScopeItems', 'quietIdle', 'quietWake', 'quietFormatGate', 'quietConsultDone', 'quietCheckpointStart']) assert.equal(typeof quietGuard[name], 'function', name);
  assert.equal(typeof takeCheckpoint, 'function');assert.equal(typeof quietCheckpointRef, 'function');assert.equal(typeof failureKey, 'function');assert.equal(typeof failureCategory, 'function');
  assert.ok(BACKOFF_MS.length === 3 && HEAL_STEPS.length === 5);
});
