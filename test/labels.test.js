import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_NAMES, ROLE_NAMES, SESSION_ROLE_NAMES, CHAT_ROLE_NAMES, INTAKE_ROLE_NAMES } from '../public/shared/labels.js';
import { providerLabel, roleLabel } from '../public/views/render-project.js';

test('labels: the shared tables keep the strings each screen showed before; the intake picker now uses the same role names (D24)', () => {
  assert.deepEqual({ ...PROVIDER_NAMES }, { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', antigravity: 'Antigravity' });assert.deepEqual(Object.keys(PROVIDER_NAMES), ['claude', 'codex', 'gemini', 'antigravity'], 'option order');
  assert.deepEqual({ ...ROLE_NAMES }, { coordinator: '총괄', actor: '실행', reviewer: '리뷰' });
  assert.deepEqual({ ...SESSION_ROLE_NAMES }, { actor: '실행', reviewer: '리뷰', coordinator: '총괄', custom: '직접 지정' });
  assert.deepEqual({ ...CHAT_ROLE_NAMES }, { coordinator: '총괄', worker: '실행', reviewer: '리뷰' });
  assert.deepEqual({ ...INTAKE_ROLE_NAMES }, { ...SESSION_ROLE_NAMES });
  assert.deepEqual([providerLabel('codex'), providerLabel('x'), providerLabel(null), roleLabel('custom'), roleLabel('zzz')], ['Codex', 'x', '알 수 없음', '직접 지정', '역할 미지정']);
});
