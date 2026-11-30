import test from 'node:test';
import assert from 'node:assert/strict';
import { withAttachmentRead } from '../public/views/attachment-pending.js';
test('pending starts synchronously, spans file reads, and clears even when reading fails', async () => {
  const state = {}, changes = []; let release;
  const promise = withAttachmentRead(state, () => changes.push(state.attachPending), async () => { await new Promise(r => release=r); throw Error('bad file'); });
  assert.equal(state.attachPending,1); release(); await assert.rejects(promise,/bad file/);
  assert.equal(state.attachPending,0); assert.deepEqual(changes,[1,0]);
});
