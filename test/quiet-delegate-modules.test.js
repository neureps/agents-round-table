import test from 'node:test';
import assert from 'node:assert/strict';
import { quietLoop, quietLoopKey, LEAD_KIND, REVIEW_KIND, isTransientApplyError, validateLead, validateReview, describeItem, leadPrompt, reviewerPrompt, parseJson, accessBlockedReason } from '../src/goals/quiet-loop.js';
import { quietDelegateQueue } from '../src/goals/quiet/delegate/queue.js';
import { quietDelegateMachine } from '../src/goals/quiet/delegate/machine.js';
import { quietDelegateSend } from '../src/goals/quiet/delegate/send.js';
import { quietDelegateApply } from '../src/goals/quiet/delegate/apply.js';

test('quiet delegate modules: the assembled mixin has every method of every part exactly once and the old import path keeps its exports', () => {
  const parts = [quietDelegateQueue, quietDelegateMachine, quietDelegateSend, quietDelegateApply];
  const all = parts.flatMap(part => Object.keys(part));
  assert.equal(new Set(all).size, all.length);assert.deepEqual(Object.keys(quietLoop).sort(), [...all].sort());assert.equal(all.length, 35);
  for (const name of ['quietLoopTick', 'quietLoopCandidates', 'runQuietItem', 'quietSend', 'quietAsk', 'quietLoopApply', 'quietLoopDenyAccess', 'setQuietLoopMarker', 'quietLoopStop']) assert.equal(typeof quietLoop[name], 'function', name);
  for (const fn of [quietLoopKey, isTransientApplyError, validateLead, validateReview, describeItem, leadPrompt, reviewerPrompt, parseJson, accessBlockedReason]) assert.equal(typeof fn, 'function');
  assert.deepEqual([LEAD_KIND, REVIEW_KIND], ['quiet_lead', 'quiet_review']);
});

test('the delegate loop reads collected decision items only: nothing under goals/quiet calls decisions(), so decisions() → loop candidates → decisions() is no longer a cycle', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
  const callers = [];
  for (const file of [...await walk('src/goals/quiet'), 'src/goals/quiet-loop.js', 'src/goals/quiet-guard.js']) if (/this\.decisions\(/.test(await readFile(file, 'utf8'))) callers.push(file);
  assert.deepEqual(callers, []);
});
