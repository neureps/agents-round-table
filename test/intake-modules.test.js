import test from 'node:test';
import assert from 'node:assert/strict';
import { intake } from '../src/goals/intake.js';
import { intakeRounds } from '../src/goals/intake/rounds.js';
import { intakeState } from '../src/goals/intake/state.js';
import { intakeDecisions } from '../src/goals/intake/decisions.js';
import * as legacy from '../src/goals/intake.js';

test('intake modules: the assembled mixin has every method once, and the old import path still exports the pure helpers', () => {
  const all = [intakeRounds, intakeState, intakeDecisions].flatMap(part => Object.keys(part));
  assert.equal(new Set(all).size, all.length);assert.deepEqual(Object.keys(intake).sort(), [...all].sort());assert.equal(all.length, 33);
  for (const name of ['SPEC_FIELDS', 'REQUIRED_FIELDS', 'INTAKE_LIMITS', 'cleanPlanFiles', 'cleanGoalUnit', 'cleanCodebaseProfile', 'intakePrompt', 'sanitizeIntakeGoals', 'goalFromAttachment', 'goalsPrompt', 'suggestPrompt', 'cleanTitle',
    'requiredProposalsOpen', 'parseIntakeReply', 'specMarkdown', 'intakeProblem', 'WORK_MODES', 'presetOf']) assert.ok(name in legacy, name);
});
