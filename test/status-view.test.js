import test from 'node:test';
import assert from 'node:assert/strict';
import { goalStatus, intakeStatus, projectStatus, renderStatusBadge, roleChangeStatus } from '../public/views/render-status.js';
import { renderRunCards } from '../public/views/render-home-view.js';

// 상태 배지 판정: 시작했는지·도는지·멈췄는지. 순수 함수.
const run = (over = {}) => ({ id: 'r1', projectId: 'p1', sessionId: 's1', status: 'waiting_result', startedAt: 1, reason: '', ...over });
const delivery = (over = {}) => ({ id: 'd1', runId: 'r1', sessionId: 's1', status: 'running', createdAt: 1, ...over });

test('goal: a claimed or running delivery is green 실행 중', () => {
  for (const status of ['claimed', 'running']) assert.equal(goalStatus(run(), { deliveries: [delivery({ status })] }).tone, 'run');
  assert.equal(goalStatus(run(), { deliveries: [delivery()] }).label, '실행 중');
});

test('goal: queued is yellow 시작 대기 with a reason; a busy session gets its own reason', () => {
  const queued = goalStatus(run({ status: 'ready', reason: '곧 보냅니다' }), { deliveries: [delivery({ status: 'queued' })] });
  assert.deepEqual([queued.tone, queued.label, queued.reason], ['wait', '시작 대기', '곧 보냅니다']);
  const busy = goalStatus(run({ status: 'ready' }),
    { deliveries: [delivery({ id: 'x', runId: 'other', status: 'running' }), delivery({ status: 'queued', createdAt: 2 })] });
  assert.match(busy.reason, /총괄이 다른 일을 하는 중/);
  const table = goalStatus(run({ status: 'ready', requiresReservation: true, resourcePlan: { scope: 'honor' } }));
  assert.match(table.reason, /시간표 예약/);
  assert.equal(goalStatus(run({ status: 'ready', requiresReservation: true, reservationSkipped: true, resourcePlan: {} })).reason, '곧 시작합니다.');
});

test('goal: before the first start is 시작 전 (yellow); after a start a pause is red 정지', () => {
  const fresh = goalStatus(run({ status: 'paused', startedAt: null, reason: '검토 후 시작하세요.' }));
  assert.deepEqual([fresh.tone, fresh.label], ['wait', '시작 전']);
  const paused = goalStatus(run({ status: 'paused', startedAt: 5, reason: '프로젝트 일시정지' }));
  assert.deepEqual([paused.tone, paused.label, paused.reason], ['stop', '정지', '프로젝트 일시정지']);
});

test('goal: blocked, limit, undelivered and uncertain are red with a next step; completed is grey', () => {
  for (const status of ['blocked', 'limit_reached']) {
    const s = goalStatus(run({ status, reason: '이유' }));
    assert.deepEqual([s.tone, s.label, s.reason], ['stop', '멈춤', '이유']);
    assert.ok(s.next);
  }
  assert.equal(goalStatus(run(), { deliveries: [delivery({ status: 'not_sent' })] }).tone, 'stop');
  assert.equal(goalStatus(run(), { deliveries: [delivery({ status: 'uncertain' })] }).action, 'decisions');
  assert.equal(goalStatus(run({ status: 'completed' })).tone, 'done');
  assert.equal(goalStatus(run({ status: 'awaiting_user' })).action, 'decisions');
  assert.equal(goalStatus(null), null);
});

test('intake and role change: asking is green, waiting for answers is yellow, failed is red', () => {
  const at = status => intakeStatus({ intake: { status } });
  assert.equal(at('asking').label, '총괄이 질문 준비 중');
  assert.equal(at('asking').tone, 'run');
  assert.equal(at('waiting').label, '답 기다리는 중');
  assert.equal(at('failed').tone, 'stop');
  assert.equal(at('confirmed').label, '첫 목표 후보 없음', 'confirmed with no candidates and no goals is not a blank screen');
  assert.equal(intakeStatus({}), null);
  assert.equal(roleChangeStatus({ roleChange: { status: 'finishing' } }).tone, 'run');
  assert.equal(roleChangeStatus({ roleChange: { status: 'failed', reason: '실패' } }).tone, 'stop');
  assert.equal(roleChangeStatus({ roleChange: { status: 'done' } }), null);
});

test('project: intake first, then the most important goal (stop > run > wait > done) with a count', () => {
  const project = { id: 'p1' };
  assert.equal(projectStatus({ id: 'p1', intake: { status: 'asking' } }, []).label, '총괄이 질문 준비 중');
  const runs = [run({ id: 'a', status: 'completed' }), run({ id: 'b', status: 'ready' }), run({ id: 'c', status: 'blocked', reason: 'x' }),
    run({ id: 'd', projectId: 'p2', status: 'blocked' })];
  const top = projectStatus(project, runs);
  assert.deepEqual([top.tone, top.count], ['stop', 2], 'the other project is ignored, completed is not counted among open goals');
  assert.equal(projectStatus(project, [run({ status: 'completed' })]).tone, 'done');
  assert.equal(projectStatus(project, []), null);
  assert.equal(projectStatus(project, [run({ status: 'cancelled' })]), null);
});

test('render: label, reason, next step and the extra count are escaped; nothing for no state', () => {
  const html = renderStatusBadge({ tone: 'stop', label: '멈춤', reason: '<b>x</b>', next: '"><i>', count: 3 }, { large: true });
  assert.match(html, /class="status-badge tone-stop large"/);
  assert.match(html, /외 2건/);
  assert.equal(html.includes('<b>x'), false);
  assert.equal(html.includes('<i>'), false);
  assert.equal(renderStatusBadge(null), '');
});

test('home run card shows the badge with the reason from the deliveries', () => {
  const html = renderRunCards({ runs: [run({ status: 'ready' })], projects: [{ id: 'p1', name: 'P' }], sessions: [{ id: 's1', name: 'a' }],
    deliveries: [delivery({ status: 'queued' })] });
  assert.match(html, /tone-wait/);
  assert.match(html, /시작 대기/);
});

test('delete controls follow the server rule: stop while a model request runs, nothing while questions are made or roles change, delete otherwise',
  async () => {
  const { deleteMode, deleteConfirmText, runBusy } = await import('../public/views/render-status.js');
  const project = { id: 'p1' };
  assert.equal(deleteMode(project, [run({ status: 'paused', startedAt: null })], []), 'delete');
  assert.equal(deleteMode(project, [run()], [delivery({ status: 'queued' })]), 'delete', 'queued is not running');
  assert.equal(deleteMode(project, [run()], [delivery()]), 'stop');
  assert.equal(deleteMode(project, [run({ status: 'evaluating' })], []), 'stop');
  assert.equal(deleteMode(project, [run({ projectId: 'p2' })], [delivery()]), 'delete', 'another project does not count');
  assert.equal(deleteMode({ id: 'p1', intake: { status: 'asking' } }, [], []), 'none');
  assert.equal(deleteMode({ id: 'p1', roleChange: { status: 'saving' } }, [], []), 'none');
  assert.equal(deleteMode(null), 'none');
  assert.equal(runBusy(run(), [delivery({ status: 'claimed' })]), true);
  assert.match(deleteConfirmText({ runs: 2, sessions: 3 }), /에이전트 3개도 함께 지웁니다/);
  assert.match(deleteConfirmText({ runs: 2, sessions: 0 }), /목표 2개와 접수 기록을 지웁니다/);
});

test('terminal button: open only on a Mac local screen for an idle managed CLI session, release wherever it is held', async () => {
  const { terminalAction, terminalButton } = await import('../public/views/render-terminal.js');
  const s = { id: 's1', provider: 'claude', transport: 'managed', state: 'idle', nativeId: '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de' };
  const mac = { os: 'darwin' };
  assert.equal(terminalAction(s, mac), 'open');
  assert.equal(terminalAction(s, { os: 'linux' }), null, 'not on a non-Mac server');
  assert.equal(terminalAction(s, { os: 'darwin', publicOrigin: true }), null, 'hidden on the public address');
  assert.equal(terminalAction({ ...s, interface: 'app' }, mac), null);
  assert.equal(terminalAction({ ...s, provider: 'gemini' }, mac), null);
  assert.equal(terminalAction({ ...s, nativeId: null }, mac), null);
  assert.equal(terminalAction({ ...s, nativeId: 'native-agent-1' }, mac), null, 'only a real conversation id');
  assert.equal(terminalAction({ ...s, state: 'working' }, mac), null);
  assert.equal(terminalAction(s, { ...mac, deliveries: [{ sessionId: 's1', status: 'running' }] }), null);
  assert.equal(terminalAction({ ...s, state: 'terminal' }, { os: 'linux', publicOrigin: true }), 'release', 'giving it back works from the phone too');
  assert.match(terminalButton(s, mac), /data-terminal-open="s1">터미널에서 열기/);
  assert.match(terminalButton({ ...s, state: 'terminal' }, mac), /data-terminal-release="s1">원탁의 AI로 돌려주기/);
  assert.equal(terminalButton(null), '');
});

test('badge details: undelivered shows the delivery reason, spec confirming and a resuming role change are states, a hostile label is escaped', () => {
  const notSent = goalStatus(run(), { deliveries: [delivery({ status: 'not_sent', reason: '실행 파일 없음' })] });
  assert.equal(notSent.reason, '실행 파일 없음');
  assert.equal(intakeStatus({ intake: { status: 'confirming' } }).label, '사양을 확정하는 중');
  assert.equal(roleChangeStatus({ roleChange: { status: 'resuming' } }).tone, 'run');
  const html = renderStatusBadge({ tone: 'run', label: '<script>x</script>', reason: '', next: '', count: 1 });
  assert.equal(html.includes('<script>'), false);
  assert.match(html, /&lt;script&gt;/);
});

test('after the spec is confirmed the badge says what is awaited: candidates being made, approval, starting, '
  + 'none (with the reason), then the goals take over', () => {
  const at = (intake, runs = []) => intakeStatus({ id: 'p1', intake: { status: 'confirmed', goalChoices: [], ...intake } }, { runs });
  const preparing = at({ goalsRequest: { at: 1 } });
  assert.deepEqual([preparing.tone, preparing.label], ['run', '총괄이 첫 목표 후보 준비 중']);
  const approval = at({ goalChoices: [{ index: 0, status: 'proposed' }, { index: 1, status: 'proposed' }, { index: 2, status: 'skipped' }] });
  assert.deepEqual([approval.tone, approval.label, approval.reason], ['wait', '첫 목표 승인 대기', '후보 2개가 승인을 기다립니다.']);
  assert.equal(approval.action, 'intake');
  assert.deepEqual([at({ goalChoices: [{ index: 0, status: 'starting' }] }).tone, at({ goalChoices: [{ index: 0, status: 'starting' }] }).label], ['run',
    '첫 목표 시작 중']);
  const none = at({ goalsError: '총괄이 첫 목표 형식(JSON)으로 답하지 않았습니다.' });
  assert.deepEqual([none.tone, none.label], ['wait', '첫 목표 후보 없음']);
  assert.match(none.reason, /형식\(JSON\)/);
  assert.match(none.next, /총괄에게 후보를 요청하거나/);
  assert.equal(at({}, [{ projectId: 'p1' }]), null, 'a goal exists: the goal status takes over');
  assert.equal(at({ goalChoices: [{ index: 0, status: 'created' }] }), null);
  assert.equal(projectStatus({ id: 'p1', intake: { status: 'confirmed', goalChoices: [{ index: 0, status: 'proposed' }] } }, []).label, '첫 목표 승인 대기');
});

