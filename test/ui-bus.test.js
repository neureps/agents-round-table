import test from 'node:test';
import assert from 'node:assert/strict';
import { refresh, view, provide } from '../public/lib/bus.js';

test('bus: refresh and view call the implementation core.js provides; before that refresh rejects and view does nothing', async () => {
  await assert.rejects(refresh(), /아직 준비되지 않았습니다/);assert.equal(view('x'), undefined);
  const calls = [];provide({ refresh: async () => { calls.push('refresh');return 'ok'; }, view: name => { calls.push(`view:${name}`); } });
  assert.equal(await refresh(), 'ok');view('home');assert.deepEqual(calls, ['refresh', 'view:home']);
});
