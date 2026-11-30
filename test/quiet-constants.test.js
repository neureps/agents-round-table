import test from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../src/goals/quiet/constants.js';

test('quiet constants keep the values they had where they were scattered', () => {
  assert.deepEqual([...c.BACKOFF_MS], [30_000, 120_000, 300_000]);assert.deepEqual([...c.RESUME_BACKOFF_MS], [30_000, 120_000, 300_000, 900_000]);
  assert.deepEqual([...c.HEAL_STEPS], ['retest', 'retest', 'retest', 'reconnect', 'replace']);assert.equal(c.HEAL_STEPS.filter(s => s === 'retest').length, c.HEAL_RETESTS);
  assert.deepEqual([c.AFTER_RECONNECT_MS, c.HOUR, c.EPISODES_PER_HOUR, c.MAX_UNCERTAIN_PER_RUN, c.BLOCKED_GRACE_MS, c.ACCESS_WAIT_MS, c.HARDWARE_WAIT_MS, c.HW_GAP_MS, c.HEAL_EXEMPT_MS, c.APPROVAL_STALE_MS],
    [60_000, 3_600_000, 3, 3, 60_000, 1_800_000, 21_600_000, 600_000, 1_800_000, 120_000]);
  assert.deepEqual([c.NO_PROGRESS_STREAK, c.DONE_DISPUTE_LIMIT, c.GIT_TIMEOUT_MS, c.GIT_MAX_BYTES, c.SNAPSHOT_MAX_ROWS, c.SNAPSHOT_MAX_DEPTH, c.RESULT_FORMAT_REPAIRS, c.ASK_FORMAT_RETRIES], [3, 2, 20000, 4194304, 5000, 6, 2, 2]);
  assert.deepEqual([c.LOOP_FORMAT_RETRIES, c.LOOP_ASK_TIMEOUT_MS, c.LOOP_BUSY_RECORD_MS, c.RECORD_PAGE, c.RECORD_PAGE_MAX, c.RECORD_MAX_EVIDENCE, c.RECORD_MAX_ALTERNATIVES], [2, 1_200_000, 600_000, 30, 100, 8, 5]);
  assert.deepEqual([...c.LOOP_ERROR_BACKOFF_MS], [60_000, 300_000, 900_000]);
});
