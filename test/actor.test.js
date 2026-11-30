import test from 'node:test';
import assert from 'node:assert/strict';
import { actorOf, requireLocal } from '../src/web/actor.js';
import { LOCAL_ACTOR, PUBLIC_ACTOR, actorFrom } from '../src/core/actor.js';
import * as permissions from '../src/core/permissions.js';

test('actor: channel, local and admin come from the request facts; only a local request passes requireLocal; an admin bearer never counts from the public origin', () => {
  assert.deepEqual({ ...actorOf({ publicReq: false, local: true, admin: true }) }, { channel: 'local', local: true, admin: true, redact: false, verified: false });
  assert.deepEqual({ ...actorOf({ publicReq: true, local: true, admin: true }) }, { channel: 'public', local: false, admin: false, redact: true, verified: false });
  assert.deepEqual({ ...actorOf({}) }, { channel: 'local', local: false, admin: false, redact: false, verified: false }, 'a local-origin request that is not on the loopback address is not local');
  assert.equal(Object.isFrozen(actorOf({})), true);
  assert.doesNotThrow(() => requireLocal(actorOf({ local: true }), 'x'));
  assert.throws(() => requireLocal(actorOf({ publicReq: true, local: true }), '이 기기에서만'), error => error.status === 403 && error.message === '이 기기에서만');
  assert.throws(() => requireLocal(actorOf({}), 'x', 404), error => error.status === 404);
});

test('core actor: constants, the legacy adapter and the permission table (not used by the domain yet)', () => {
  assert.equal(actorFrom({}), LOCAL_ACTOR);assert.equal(actorFrom({ actor: PUBLIC_ACTOR }), PUBLIC_ACTOR);
  assert.equal(PUBLIC_ACTOR.redact, true);assert.equal(LOCAL_ACTOR.channel, 'local');
  for (const action of permissions.RULE_NAMES) {
    const publicOnly = action === 'pushSubscribe', device = ['memoryOwner', 'manualReport'].includes(action);
    if (action === 'capacityView') { for (const actor of [PUBLIC_ACTOR, LOCAL_ACTOR, actorOf({}), actorOf({ publicReq: true, verified: true })]) assert.equal(permissions.allow(actor, action), true, 'capacity is shown to everyone');continue; }
    assert.equal(permissions.allow(PUBLIC_ACTOR, action), publicOnly);
    assert.equal(permissions.allow(LOCAL_ACTOR, action), !publicOnly, `${action}: the internal local actor`);
    assert.equal(permissions.allow(actorOf({}), action), !publicOnly && !device, `${action}: a local-channel request that is not on the loopback address`);
    assert.equal(permissions.allow(actorOf({ local: true }), action), !publicOnly && action !== 'manualReport', `${action}: loopback without admin`);
    assert.throws(() => permissions.require(publicOnly ? actorOf({}) : PUBLIC_ACTOR, action), error => error.status === 403 && error.message === permissions.messageOf(action));
  }
  assert.equal(permissions.allow(PUBLIC_ACTOR, 'anything-not-in-the-table'), true, 'unlisted actions stay allowed');
});
