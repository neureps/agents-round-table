import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { id } from '../src/core/util.js';
import { IntakeGrants } from '../src/relay/intake-grants.js';
import { DecisionGrants } from '../src/relay/grants.js';
import { RelayCoordinator } from '../src/relay/coordinator.js';

test('intake and plan consent are independent, source scoped, and cannot authorize result actions', t => {
  const store = new Store(); t.after(() => store.close());
  let shared = true, joined = true, now = 100;
  const hubNodeId = id(), projectId = id(), joinRequestId = id(); store.put('projects', { id:projectId });
  const options = { now:() => now, shared:() => shared, joined:() => joined };
  const grants = new IntakeGrants(store, options), results = new DecisionGrants(store, options);
  const input = { hubNodeId, projectId, joinRequestId, scopes:['intake:answer'] };
  const grant = grants.create(input), request = { hubNodeId, projectId, revision:1, scope:'intake:answer' };
  assert.equal(grants.authorize(grant.id, request).id, grant.id);
  assert.throws(() => grants.authorize(grant.id, { ...request, scope:'plan:confirm' }), e => e.status === 403);
  assert.throws(() => grants.authorize(grant.id, { ...request, scope:'result:confirm' }), e => e.status === 403);
  assert.throws(() => results.authorize(grant.id, request), e => e.status === 403);
  assert.throws(() => grants.create({ ...input, publicAudience:true }));
  assert.throws(() => grants.create({ ...input, scopes:['intake:answer', 'intake:answer'] }));
  assert.throws(() => grants.create({ ...input, scopes:['result:review', 'result:confirm'] }));
  const plan = grants.create({ ...input, scopes:['plan:confirm'] });
  assert.equal(grants.authorize(plan.id, { ...request, scope:'plan:confirm' }).id, plan.id);
  shared = false; assert.throws(() => grants.authorize(grant.id, request), e => e.status === 403);
  shared = true; joined = Promise.resolve(true); assert.throws(() => grants.authorize(grant.id, request), e => e.status === 403);
  joined = true; now = grant.expiresAt; assert.throws(() => grants.authorize(grant.id, request), e => e.status === 403);
});

test('turning project sharing off revokes R2 consent permanently and keeps its card manageable', async t => {
  const store = new Store(); t.after(() => store.close());
  const hubNodeId = id(), projectId = id(), joinRequestId = id(); store.put('projects', { id:projectId });
  const options = { now:() => 100, shared:() => true, joined:() => true };
  const grants = new IntakeGrants(store, options), resultGrants = new DecisionGrants(store, options);
  const grant = grants.create({ hubNodeId, projectId, joinRequestId, scopes:['intake:answer'] });
  const coordinator = new RelayCoordinator({ grants:resultGrants, now:() => 100,
    join:{ stateEpoch:0, stateWrites:0, read:async () => ({ phase:'idle' }) } });
  assert.equal(await coordinator.cardApplicability(projectId), 'applicable');
  coordinator.sharePolicyChanged(hubNodeId, { enabled:true, shareAll:true }, { enabled:false });
  assert.equal(grants.get(grant.id).revokedAt, 100);
  coordinator.sharePolicyChanged(hubNodeId, { enabled:false }, { enabled:true, shareAll:true });
  assert.throws(() => grants.authorize(grant.id, { hubNodeId, projectId, revision:1, scope:'intake:answer' }), e => e.status === 403);
  assert.equal(await coordinator.cardApplicability(projectId), 'not_applicable');
});
