import test from 'node:test';
import assert from 'node:assert/strict';
import { DELIVERY_TRANSITIONS, ODD_DELIVERY_TRANSITIONS, deliveryTransitionAllowed } from '../src/core/delivery-transitions.js';

test('delivery transition table: the normal flow is allowed, an unlisted jump is not, and every odd transition is in the table (so it is a known list, not a hidden one)', () => {
  for (const [from, to] of [['none', 'queued'], ['queued', 'claimed'], ['claimed', 'running'], ['running', 'succeeded'], ['running', 'uncertain'], ['queued', 'cancelled']]) assert.ok(deliveryTransitionAllowed(from === 'none' ? null : from, to), `${from}->${to}`);
  assert.equal(deliveryTransitionAllowed('cancelled', 'running'), false);assert.equal(deliveryTransitionAllowed('succeeded', 'held'), false);
  assert.ok(deliveryTransitionAllowed('queued', 'queued'));
  for (const pair of ODD_DELIVERY_TRANSITIONS) { const [from, to] = pair.split('->');assert.ok(DELIVERY_TRANSITIONS[from]?.includes(to), `${pair} is odd but not in the table`); }
});
