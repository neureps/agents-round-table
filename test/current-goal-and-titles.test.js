import test from 'node:test';
import assert from 'node:assert/strict';
import { plainTitle } from '../src/goals/plain-report.js';
import { seatRun } from '../public/views/render-ide-shell.js';
import { workStatusStrip } from '../public/views/work-status-strip.js';

// 시작 전으로 등록만 해 둔 목표가 있어도, 목표를 고르지 않은 프로젝트 화면의 맨 위 줄과 좌석·남은 시간은 도는 목표를 보인다.
const run = (id, status, over = {}) => ({ id, projectId: 'p', version: 1, goal: `${id} work`, status, startedAt: 1, createdAt: 1, ...over });
const planned = run('planned', 'paused', { startedAt: null, createdAt: 9 });
const strip = runs => workStatusStrip({ state: { projects: [{ id: 'p', name: 'app' }], runs, deliveries: [], sessions: [] }, view: 'goals', selectedProject: 'p' });

test('a planned goal does not take the place of the running goal', () => {
  for (const runs of [[run('going', 'waiting_result'), planned], [planned, run('going', 'waiting_result')]]) {
    assert.match(strip(runs).text, /going work/);
    assert.equal(seatRun({ runs }, 'p').id, 'going');
  }
});
test('a started goal that needs the user still comes first, and a planned goal shows when it is all there is', () => {
  assert.match(strip([run('going', 'waiting_result'), run('ask', 'awaiting_user'), planned]).text, /ask work/);
  assert.match(strip([run('done', 'completed'), planned]).text, /planned work/);
  assert.equal(seatRun({ runs: [run('done', 'completed'), planned] }, 'p').id, 'planned');
});
// 영어 제목에서 보통 낱말을 지우지 않는다(코드·약어를 걷어 내는 규칙은 한국어 문장에만 맞는다).
test('an English title keeps hyphenated words, acronyms and file names', () => {
  for (const title of ['Add rate-limit integration tests', 'Keep the read-only mode', 'Publish the API reference', 'Cover sign-in and end-to-end flows', 'Fix the v2 parser in src/parse.js']) assert.equal(plainTitle(title), title);
  assert.equal(plainTitle('3. Add rate-limit tests'), 'Add rate-limit tests');
  assert.equal(plainTitle('x'.repeat(60)).length, 48);
});
test('a Korean title is cleaned as before', () => {
  assert.equal(plainTitle('API-CONTRACT 문서의 v4 규칙을 정리한다'), plainTitle('API-CONTRACT 문서의 v4 규칙을 정리한다'));
  assert.doesNotMatch(plainTitle('API-CONTRACT 문서의 v4 규칙을 정리한다'), /CONTRACT|v4/);
});
