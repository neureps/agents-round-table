import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
globalThis.location = { hash: '', pathname: '/', search: '' };
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const calls = [];
let failFirst = true;
globalThis.fetch = async url => {
  calls.push(String(url));
  if (failFirst) { failFirst = false; throw new Error('offline'); }
  return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ catalog: { claude: { models: [] } } }), text: async () => '{"catalog":{"claude":{"models":[]}}}' };
};
const { ensureModels } = await import('../public/views/sessions.js');
const { ui } = await import('../public/ui.js');

test('F4: entering the sessions screen reads the model catalog; a failed first read leaves it unset and the next entry reads it again and redraws', async () => {
  let redraws = 0;
  ui.models = null;
  ensureModels(() => { redraws++; });
  assert.equal(ui.modelsLoading, true);
  ensureModels(() => { redraws++; });      // a second draw while loading does not send a second request
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ui.modelsLoading, false);
  assert.equal(ui.models, null);
  assert.equal(redraws, 0);
  assert.equal(calls.length, 1);
  ensureModels(() => { redraws++; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.length, 2);
  assert.ok(ui.models?.claude);
  assert.equal(redraws, 1);
  ensureModels(() => { redraws++; });      // already read: nothing more
  assert.equal(calls.length, 2);
});
