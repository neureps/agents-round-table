import test from 'node:test';
import assert from 'node:assert/strict';
import { renderLeadSelection } from '../public/views/render-intake-lead.js';
import { defaultSelection, reviewerProviderDefault } from '../public/views/render-quick.js';
import { reviewerProviderDefault as serverDefault } from '../src/goals/presets.js';
import { Engine } from '../src/engine.js';

// 2026-11-30 사용자 결정(「클로드」): Claude와 Codex를 둘 다 쓸 수 있으면 기본 총괄 공급자는 Claude다. 감지 목록의 순서(Codex가 첫째)에 기대지 않는다.
const detected = [{ provider: 'codex', usable: true }, { provider: 'claude', usable: true }];
test('with both usable, Claude is the preselected Coordinator provider', () => {
  const html = renderLeadSelection('new', [], {}, {}, detected);
  assert.match(html, /<option value="claude" selected>/);assert.doesNotMatch(html, /<option value="codex" selected>/);
  assert.match(renderLeadSelection('new', [], {}, {}, [detected[0]]), /<option value="codex" selected>/, 'only Codex: Codex');
  assert.match(renderLeadSelection('new', [], {}, { provider: 'codex' }, detected), /<option value="codex" selected>/, 'a choice the user made stays');
});
test('quick start and the reviewer fallback prefer Claude too, after what was used recently', () => {
  assert.equal(defaultSelection({ folders: [] }, detected, []).provider, 'claude');
  assert.equal(defaultSelection({ folders: [] }, detected, [{ provider: 'codex', createdAt: 1 }]).provider, 'codex', 'the recently used one stays first');
  for (const pick of [reviewerProviderDefault, serverDefault]) {
    assert.equal(pick('antigravity', ['codex', 'claude'], []), 'claude');
    assert.equal(pick('antigravity', ['codex', 'claude'], ['codex']), 'codex');
    assert.equal(pick('claude', ['codex'], []), 'codex');
  }
});

test('a quick goal sent to the API without a provider picks Claude too, after what was used recently', async () => {
  const pick = (sessions, usable = ['codex', 'claude']) => Engine.prototype.quickProvider.call({ detectAgents: async () => usable.map(provider => ({ provider, usable: true })), store: { all: () => sessions } }, undefined, '/work');
  assert.equal(await pick([]), 'claude');
  assert.equal(await pick([{ provider: 'codex', createdAt: 1 }]), 'codex');
  assert.equal(await pick([], ['codex']), 'codex');
});
