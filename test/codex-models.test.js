import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexModels } from '../src/agents/codex-models.js';
import { invocation } from '../src/agents/providers/cli.js';

test('lists all visible pages and separates working folders and authentication', async () => {
  const calls = [];
  const list = new CodexModels({ authenticate: async ({ authMode }) => ({ env: { HOME: '/home', TOKEN: authMode } }),
    makeServer: options => ({ request: async (method, params) => {
      calls.push({ options, method, params });
      return params.cursor ? { data: [{ id: 'b', displayName: 'B', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }], nextCursor: null }
        : { data: [{ id: 'a', displayName: 'A', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
          { id: 'hidden', hidden: true, supportedReasoningEfforts: [] }], nextCursor: 'next' };
    }, close() {} }) });
  const a = await list.list({ cwd: '/one' });
  assert.deepEqual(a.models.map(m => m.id), ['a', 'b']);
  assert.deepEqual(a.models[1].efforts, ['ultra']);
  await list.list({ cwd: '/one' });
  assert.equal(calls.length, 4);
  await list.list({ cwd: '/two' });
  await list.list({ cwd: '/one', authMode: 'api' });
  await list.list({ cwd: '/one', refresh: true });
  assert.equal(calls.length, 10);
});

test('failed lookups do not return old data or get cached', async () => {
  let calls = 0;
  const list = new CodexModels({ authenticate: async () => ({ env: {} }), makeServer: () => ({
    request: async () => { calls++; throw new Error('timeout'); }, close() {} }) });
  await assert.rejects(list.list({ cwd: '/one' }));
  await assert.rejects(list.list({ cwd: '/one' }));
  assert.equal(calls, 2);
});

test('a stalled model list times out and closes its own child', async () => {
  let closed = false;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const list = new CodexModels({ timeoutMs: 10, authenticate: async () => ({ env: {} }), makeServer: () => ({
      request: () => new Promise(() => {}), close: () => { closed = true; } }) });
    await assert.rejects(list.list({ cwd: '/one' }), /timeout/);
    assert.equal(closed, true);
  } finally { clearTimeout(keepAlive); }
});

test('validates the selected model and its effort against the requested context', async () => {
  const contexts = [];
  const list = new CodexModels({ authenticate: async session => { contexts.push(session); return { env: {} }; }, makeServer: () => ({
    request: async () => ({ data: [{ id: 'fresh', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }], nextCursor: null }), close() {} }) });
  await list.validate({ provider: 'codex', model: 'fresh', effort: 'ultra' }, { cwd: '/project', authMode: 'api' });
  await assert.rejects(list.validate({ provider: 'codex', model: 'fresh', effort: 'low' }, { cwd: '/project' }), /추론 강도/);
  await assert.rejects(list.validate({ provider: 'codex', model: 'old', effort: 'ultra' }, { cwd: '/project' }), /목록/);
  assert.equal(contexts[0].cwd, '/project');
  assert.equal(contexts[0].authMode, 'api');
});

test('CLI passes the selected Codex model and effort without static-list substitution', () => {
  const call = invocation({ provider: 'codex', cwd: '/tmp', mode: 'read-only', model: 'new-model', effort: 'ultra' });
  assert.ok(call.args.includes('--model=new-model'));
  assert.ok(call.args.includes('model_reasoning_effort="ultra"'));
});
