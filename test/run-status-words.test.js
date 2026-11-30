import test from 'node:test';
import assert from 'node:assert/strict';
import { RUN_TRANSITIONS } from '../src/goals/run-state.js';
import { labels, badge } from '../public/shared/format.js';
import { goalStatus } from '../public/views/render-status.js';

// 결함 87: 목표 상태 코드(stopped_hard 등)가 화면에 그대로 나오지 않는다. 서버에 상태가 늘면 이 시험이 먼저 알린다.
test('every run status has a plain name on badges and status lines', () => {
  for (const status of Object.keys(RUN_TRANSITIONS)) {
    assert.ok(labels[status] && /[가-힣]/.test(labels[status]), status);
    assert.ok(!badge(status).includes(`>${status}<`), status);
    const shown = goalStatus({ id: 'r', status, startedAt: 1, version: 1 }, {});
    assert.ok(!shown.label.includes(status) && /[가-힣]/.test(shown.label), `${status}: ${shown.label}`);
  }
  assert.equal(goalStatus({ id: 'r', status: 'stopped_hard' }, {}).label, '사용자 확인이 필요해 멈춤');
  assert.equal(goalStatus({ id: 'r', status: 'brand_new_state' }, {}).label, '상태 확인 중');
});

test('a person resuming a goal stopped by a hard stop takes a listed transition', async () => {
  const { transition } = await import('../src/goals/run-state.js');
  for (const status of ['stopped_hard', 'skipped']) assert.equal(transition({ id: 'r', status }, 'paused').status, 'paused');
});
