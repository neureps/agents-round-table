import test from 'node:test';
import assert from 'node:assert/strict';
import { pausedSince, openedPauseAt, elapsedMs, pauseDelta, limitPausedAt } from '../src/goals/run-clock.js';

test('run-clock pure functions: pause intervals never count against the elapsed time', () => {
  const run = { startedAt: 1_000, pausedMs: 200, pausedAt: null };
  assert.equal(elapsedMs(run, 5_000), 3_800, 'now - start - closed pauses');
  assert.equal(elapsedMs({ ...run, pausedAt: 2_000 }, 9_000), 800, 'time stops at the open interval');
  assert.equal(pausedSince(run), null);assert.equal(openedPauseAt(run, 4_000), 4_000);assert.equal(openedPauseAt({ ...run, pausedAt: 2_500 }, 4_000), 2_500, 'keeps the earlier start');
  assert.equal(openedPauseAt({ startedAt: null }, 4_000), undefined, 'a goal that has not started has no clock');
  assert.equal(pauseDelta({ pausedAt: 2_000 }, 5_000), 3_000);assert.equal(pauseDelta({ pausedAt: null }, 5_000), 0);assert.equal(pauseDelta({ pausedAt: 9_000 }, 5_000), 0, 'never negative');
  const reached = { status: 'limit_reached', startedAt: 1_000, pausedAt: null };
  assert.equal(limitPausedAt(reached, 3_000, 10_000), 3_000);assert.equal(limitPausedAt(reached, 500, 10_000), 1_000, 'not before the start');assert.equal(limitPausedAt(reached, 99_000, 10_000), 10_000, 'not after now');
  assert.equal(limitPausedAt({ ...reached, pausedAt: 2_000 }, 3_000, 10_000), undefined, 'an open interval stays');assert.equal(limitPausedAt({ ...reached, status: 'paused' }, 3_000, 10_000), undefined);
});
