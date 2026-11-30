import test from 'node:test';
import assert from 'node:assert/strict';
import { META_KINDS, DECISION_META_KINDS, OUTSIDE_PATH_KINDS, projectDeletePlan } from '../src/core/meta-keys.js';

test('meta-keys: the kinds the project deletion removes are exactly the ones it removed before (D10 lists the rest)', () => {
  assert.deepEqual([...DECISION_META_KINDS].sort(), ['card-cleanup', 'decision-access', 'decision-record', 'decision-sequence', 'title-backfill']);
  assert.deepEqual([...OUTSIDE_PATH_KINDS].sort(), ['attach-path', 'outside-read-path']);
  const plan = projectDeletePlan();
  assert.deepEqual(Object.keys(plan).sort(), ['purgeDecisionMeta', 'purgeOutsidePath']);
  assert.deepEqual([...plan.purgeDecisionMeta].sort(), [...DECISION_META_KINDS].sort());assert.deepEqual([...plan.purgeOutsidePath].sort(), [...OUTSIDE_PATH_KINDS].sort());
  const kept = META_KINDS.filter(entry => entry.deleteWithProject === false && entry.project === true).map(entry => entry.kind || entry.prefix);
  for (const kind of ['quiet-decision', 'quiet-summary', 'goal-handoff', 'decision-publication']) assert.ok(kept.includes(kind), `${kind} is recorded as surviving a project delete (D10)`);
});
test('meta-keys: every entry has an owner and an id rule, and no kind is listed twice', () => {
  const kinds = META_KINDS.filter(entry => entry.kind).map(entry => entry.kind);
  assert.equal(new Set(kinds).size, kinds.length);
  for (const entry of META_KINDS) { assert.ok(entry.owner, JSON.stringify(entry));assert.ok(entry.kind || entry.prefix, JSON.stringify(entry)); }
});
