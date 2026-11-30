import test from 'node:test';
import assert from 'node:assert/strict';
import { autoMark, renderPlanLine, renderRoleLine, roleLineOf } from '../public/views/render-role-line.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';

// 역할 구성 한 줄(순수 함수): 실제 목표와 시작 전 미리보기가 같은 모양으로 에이전트·모델·자동/직접 선택을 보인다.
const sessions = [{ id: 's1', name: 'claude-1', provider: 'claude', model: 'opus', effort: 'high' },
  { id: 's2', name: 'codex-app', provider: 'codex', model: null },
  { id: 's3', name: 'codex-rev', provider: 'codex', model: 'gpt-x' }];
const auto = { provider: true, model: true, reviewerProvider: true, reviewerModel: false, worker: true };
const run = extra => ({ sessionId: 's1', workerId: null, reviewerId: 's3', rolesAuto: auto,
  ...extra });

test('auto marks: all automatic, all chosen, mixed, or unknown (nothing shown)', () => {
  assert.equal(autoMark({ provider: true, model: true }), '자동');
  assert.equal(autoMark({ provider: false, model: false }), '직접 선택');
  assert.equal(autoMark({ provider: true, model: false }), '일부 자동');
  assert.equal(autoMark(null), '');
  assert.equal(autoMark({}), '');
});

test('a goal shows its executor and reviewer with names, models and marks; a lead goal shows lead and executor; old goals show no mark', () => {
  const html = renderRoleLine(run(), sessions);
  assert.match(html, /<strong>실행<\/strong> Claude\/Opus \(최신\) high <span class="hint">\(claude-1 · 자동\)<\/span>/);
  assert.match(html, /<strong>리뷰<\/strong> Codex\/GPT X <span class="hint">\(codex-rev · 읽기 전용 · 일부 자동\)<\/span>/);
  const lead = roleLineOf(run({ workerId: 's2' }), sessions);
  assert.deepEqual(lead.map(p => [p.label, p.name, p.mark]), [['총괄', 'claude-1', '자동'], ['실행', 'codex-app', '자동'], ['리뷰', 'codex-rev', '일부 자동']]);
  const old = roleLineOf(run({ rolesAuto: undefined }), sessions);
  assert.deepEqual(old.map(p => p.mark), ['', '']);
  assert.equal(renderRoleLine({ sessionId: 'gone' }, sessions), '');
  assert.equal(renderRoleLine(run({ sessionId: 's1', reviewerId: null }), [{ ...sessions[0], name: '<b>x</b>' }]).includes('<b>'), false, 'names are escaped');
});

test('the preview line before a start says "this configuration" with new sessions, read-only and the auto marks; an error is a notice', () => {
  const both = { provider: true, model: true };
  const plan = { preset: 'review', lines: [{ key: 'actor', label: '실행', provider: 'claude', model: 'opus', effort: null, isNew: true, name: null, auto: both },
    { key: 'reviewer', label: '리뷰', provider: 'codex', model: null, isNew: true, readOnly: true, name: null, auto: { provider: true, model: true } }] };
  const html = renderPlanLine(plan);
  assert.match(html, /이 구성으로 시작합니다: /);
  assert.match(html, /<strong>실행<\/strong> Claude\/Opus \(최신\) <span class="hint">\(새 에이전트 · 자동\)<\/span>/);
  assert.match(html, /<strong>리뷰<\/strong> Codex <span class="hint">\(새 에이전트 · 읽기 전용 · 자동\)<\/span>/);
  assert.match(renderPlanLine({ error: '리뷰로 쓸 수 있는 에이전트가 없습니다.' }), /warning-box.*리뷰로 쓸 수 있는/);
  assert.equal(renderPlanLine(null), '');
  const worker = renderPlanLine({ lines: [{ key: 'worker', label: '실행', provider: 'codex', name: 'codex-app', isNew: false, auto: { who: true } }] });
  assert.match(worker, /\(codex-app · 자동\)/);
});

test('the first-goal approval card shows the plan when it has arrived and a waiting note before', () => {
  const planInput = { folder: '/w', provider: 'claude', projectId: 'p1' };
  const item = { id: 'intake:p1:goal:0', kind: 'intakegoal', title: 'T', who: '총괄', here: true, planInput, detail: '설명', summary: 's',
    options: [{ id: 'create', label: '이 목표 시작', text: 'none' }, { id: 'skip', label: '건너뛰기', text: 'none' }] };
  assert.match(renderDecisionCard(item, { embedded: true }), /시작 구성을 확인하는 중/);
  const line = { key: 'actor', label: '실행', provider: 'claude', model: 'opus', isNew: true, auto: { provider: true, model: true } };
  const plans = { [JSON.stringify(planInput)]: { lines: [line] } };
  assert.match(renderDecisionCard(item, { embedded: true, plans }), /이 목표를 시작하면: <span class="role-piece"><strong>실행<\/strong> Claude\/Opus \(최신\)/);
});
