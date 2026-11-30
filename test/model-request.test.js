import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptsModelReply, acceptsRolesModelReply, modelRequestContext } from '../public/views/model-request.js';

test('late model results are ignored after leaving or changing project, login, folder or session', () => {
  const setup = { folder: 'folder-a', kind: 'existing', sessionId: 'session-a' };
  const request = { generation: 2, projectId: 'one', identity: 'login-a', context: modelRequestContext(setup) };
  const current = { generation: 2, view: 'intake', projectId: 'one', identity: 'login-a', setup };
  assert.equal(acceptsModelReply(request, current), true);
  for (const changed of [{ generation: 3 }, { view: 'goals' }, { projectId: 'two' }, { identity: 'login-b' },
    { setup: { ...setup, folder: 'folder-b' } }, { setup: { ...setup, sessionId: 'session-b' } }, { setup: { ...setup, kind: 'new' } }, { setup: { ...setup, provider: 'claude' } }])
    assert.equal(acceptsModelReply(request, { ...current, ...changed }), false);
});

test('role editor ignores a response after closing or changing project, login or session', () => {
  const request = { generation: 1, projectId: 'p', identity: 'a', context: '["folder","session"]' };
  const current = { ...request, open: true };
  assert.equal(acceptsRolesModelReply(request, current), true);
  for (const changed of [{ open: false }, { generation: 2 }, { projectId: 'q' }, { identity: 'b' }, { context: '["folder","other"]' }])
    assert.equal(acceptsRolesModelReply(request, { ...current, ...changed }), false);
});
