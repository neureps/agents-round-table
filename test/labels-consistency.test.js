import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { AGENT_STATE_NAMES, SESSION_ROLE_NAMES, INTAKE_ROLE_NAMES } from '../public/shared/labels.js';
import { labels } from '../public/shared/format.js';
import { agentStateText } from '../public/shared/agent-names.js';

// 결함 D24: 이름 표가 서로 달랐다(리뷰/검토, 직접 지정/사용자 지정, 에이전트 상태 문구 세 가지). 한 표로 모았다.
test('D24: one agent-state table feeds the status label, the agent list and the intake lead picker; one role-name table feeds both role pickers', async () => {
  for (const state of Object.keys(AGENT_STATE_NAMES)) {
    assert.equal(labels[state], AGENT_STATE_NAMES[state], `format labels: ${state}`);
    assert.equal(agentStateText(state), AGENT_STATE_NAMES[state], `agent list: ${state}`);
  }
  assert.deepEqual({ ...INTAKE_ROLE_NAMES }, { ...SESSION_ROLE_NAMES }, 'the intake picker uses the same role names as the agent list');
  assert.equal(INTAKE_ROLE_NAMES.reviewer, '리뷰');assert.equal(INTAKE_ROLE_NAMES.custom, '직접 지정');
  const lead = await readFile(new URL('../public/views/render-intake-lead.js', import.meta.url), 'utf8');
  assert.doesNotMatch(lead, /idle: '유휴'/, 'no private state table in the intake lead picker');
});
