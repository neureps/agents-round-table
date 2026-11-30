import test from 'node:test';
import assert from 'node:assert/strict';
import { renderIdeExplorer, renderIdeStatusbar } from '../public/views/render-ide-shell.js';
import { RUN_TRANSITIONS } from '../src/goals/run-state.js';

// IDE 화면의 「진행 중」 표시(사이드바 ●, 아래 막대의 진행 중 목표 수)는 프로그램이 실제로 쓰는 목표 상태로 판정한다.
const working = ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'pausing'];
const view = status => {
  const state = { projects: [{ id: 'p', name: 'app' }], runs: [{ id: 'r', projectId: 'p', status, goal: 'fix', startedAt: 1 }], deliveries: [], sessions: [] };
  return { tree: renderIdeExplorer(state, { selectedProject: 'p' }), bar: renderIdeStatusbar(state, { selectedProject: 'p' }) };
};

test('a goal in a working state has the running mark and is counted; other states are not', () => {
  for (const status of Object.keys(RUN_TRANSITIONS).filter(s => s !== '*')) {
    const { tree, bar } = view(status), on = working.includes(status);
    assert.equal(tree.includes('tone-working') && tree.includes('●'), on, `${status}: sidebar mark`);
    assert.ok(bar.includes(`목표 실행 ${on ? 1 : 0}개`), `${status}: count`);
  }
});
test('a goal waiting for the coordinator to decide is still running', () => {
  const state = { projects: [{ id: 'p', name: 'app' }], runs: [{ id: 'r', projectId: 'p', version: 1, status: 'awaiting_user', goal: 'fix', startedAt: 1, decisionNotice: { status: 'pending', deliveryId: 'd' } }],
    deliveries: [{ id: 'd', runId: 'r', version: 1, kind: 'decision', status: 'running' }], sessions: [] };
  assert.match(renderIdeExplorer(state, { selectedProject: 'p' }), /tone-working[^>]*>●/);
});
