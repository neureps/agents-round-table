import test from 'node:test';
import assert from 'node:assert/strict';
import { modelFieldFooter } from '../public/views/render-model-field.js';
import { codexCaution } from '../public/views/render-model-hint.js';

// 공개 사용자 안전 안내: Codex를 고르는 모든 모델 칸 아래에 같은 한 줄이 있고, 다른 공급자에는 없다.
test('every model field footer warns once for Codex and only for Codex', () => {
  const codex = modelFieldFooter('codex', { models: [] }, '', '');
  assert.equal(codex.split(codexCaution()).length - 1, 1);
  assert.match(codex, /미리 막지 못하고 실행 뒤에 감지/);
  for (const p of ['claude', 'gemini', 'antigravity']) assert.ok(!modelFieldFooter(p, { models: [] }).includes('감지합니다'), p);
});
