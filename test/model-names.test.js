import test from 'node:test';
import assert from 'node:assert/strict';
import { modelDisplayName as name, isClaudeAlias } from '../src/agents/model-names.js';

test('model names: people-readable one line, exact ids stay internal', () => {
  for (const [provider, id, display, expected] of [
    ['claude', 'claude-fable-5-2', '', 'Fable 5.2'], ['claude', 'claude-opus-5-5', 'Claude Opus 5.5 (정확한 ID)', 'Opus 5.5'], ['claude', 'claude-sonnet-5-5', '', 'Sonnet 5.5'], ['claude', 'claude-haiku-5-5', '', 'Haiku 5.5'],
    ['claude', 'claude-opus-5', '', 'Opus 5'], ['claude', 'claude-opus-4-5-20251101', '', 'Opus 4.5'], ['claude', 'claude-opus-5-5-fast', '', 'Opus 5.5'],
    ['claude', 'opus', 'Opus (별칭 · 항상 최신)', 'Opus (최신)'], ['claude', 'fable', '', 'Fable (최신)'], ['claude', 'haiku', '', 'Haiku (최신)'],
    ['codex', 'gpt-6-astra', 'GPT-6-Astra', 'GPT 6 Astra'], ['codex', 'gpt-5.6-terra', 'GPT-5.6-Terra', 'GPT 5.6 Terra'], ['codex', 'gpt-6-sol', 'GPT-6 Sol', 'GPT 6 Sol'],
    ['codex', 'gpt-6-luna', '', 'GPT 6 Luna'], ['codex', 'gpt-6.1-sol', 'GPT-6.1 Sol', 'GPT 6.1 Sol'], ['codex', 'gpt-5.6-terra', '', 'GPT 5.6 Terra'],
    ['gemini', 'gemini-2.5-pro', '', 'Gemini 2.5 Pro'], ['gemini', 'gemini-2.5-flash', 'gemini-2.5-flash', 'Gemini 2.5 Flash']])
    assert.equal(name(provider, id, display), expected, `${provider} ${id}`);
  assert.equal(name('codex', ''), '');assert.equal(name('codex', 'custom-model-x'), 'Custom Model X');
  assert.equal(isClaudeAlias('opus'), true);assert.equal(isClaudeAlias('claude-opus-5-5'), false);
});
