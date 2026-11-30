import { CodexModels } from '../../src/agents/codex-models.js';

// A deterministic local provider for integration fixtures; it never starts a CLI.
export function fakeCodexModels() {
  const ids = ['gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-terra', 'gpt-6.1-sol'];
  return new CodexModels({ authenticate: async () => ({ env: {} }), makeServer: () => ({
    request: async () => ({ data: ids.map(id => ({ id, displayName: id,
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(reasoningEffort => ({ reasoningEffort })) })), nextCursor: null }),
    close() {} }) });
}
