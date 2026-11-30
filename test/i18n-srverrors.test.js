// src/goals의 오류·저장 사유·이름표: 한국어는 전과 같고, 키와 값(…Msg)은 영어로 풀린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOGS, render, setLocale } from '../public/i18n/index.js';
import { localizeResponse } from '../public/shared/localize.js';
import { Fault } from '../src/core/util.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { criteria } from '../src/goals/verifiers.js';
import { splitCommand, completionDefinitions } from '../src/goals/tasks.js';
import { extraPrefix, parseSafe, safeView } from '../src/goals/safe-commands.js';
import { resolvePreset, MAX_WORKERS } from '../src/goals/presets.js';
import { resolveProjectRoles } from '../src/goals/project-roles.js';
import { recoveredDelivery, recoveredRunChanges, MANUAL_RESTART_MSG, MANUAL_RESTART_REASON } from '../src/goals/restart-policy.js';
import { roleChangeRequest } from '../src/goals/role-change/request.js';
import { ROLE_CHANGE_STEPS } from '../src/goals/role-change/common.js';
import { quickGoalFlow } from '../src/goals/quick/goal.js';
import { quickRoles } from '../src/goals/quick/roles.js';
import { scheduler } from '../src/goals/scheduler.js';
import { projectPause } from '../src/goals/project-pause.js';
import { projectDelete, RUNNING_MESSAGE } from '../src/goals/project-delete.js';
import { streamLog } from '../src/goals/stream-log.js';
import { verifyBundle } from '../src/goals/session-archive.js';
import { REASON } from '../src/core/reason-codes.js';

const HANGUL = /[가-힣]/;
// 화면이 받는 모양(JSON)으로 바꾼 뒤: 한국어는 옆 문자열과 같고 영어에는 한글이 없다.
function pair(text, msg, korean) {
  const sent = JSON.parse(JSON.stringify(msg));
  assert.equal(render(sent, 'ko'), text);
  if (korean !== undefined) assert.equal(text, korean);
  assert.doesNotMatch(render(sent, 'en'), HANGUL, render(sent, 'en'));
}
function fault(work, korean, status = 400) {
  assert.throws(work, error => {
    assert.ok(error instanceof Fault);
    assert.equal(error.status, status);
    pair(error.message, error.msg, korean);
    return true;
  });
}

test('errors keep their Korean sentence and carry a key', () => {
  fault(() => criteria([]), '완료 조건 1–30개를 지정하세요.');
  fault(() => splitCommand(''), '테스트 명령은 한 줄(실행 파일과 인수)로 적으세요.');
  fault(() => completionDefinitions('x'), '완료 조건은 사용자 확인, 테스트 명령, 둘 다 중에서 고르세요.');
  fault(() => extraPrefix('rm x'), `rm은(는) 자동 허용으로 추가할 수 없습니다. 추가할 수 있는 도구: ${'ls, cat, head, tail, wc, grep, stat, pwd, which, echo, du, df, diff, cmp, basename, dirname, realpath, readlink, cut, tr, md5sum, shasum, sha256sum, make, cargo, go, mvn, gradle'}. 나머지는 필요할 때마다 결정함에서 허용하세요.`);
  fault(() => extraPrefix('make'), 'make은(는) 하위 명령까지 적으세요(예: make test).');
  const lead = { provider: 'claude' };
  fault(() => resolveProjectRoles({ workMode: 'pair', worker: 5 }, { lead, usableProviders: ['claude'] }), '실행 설정 형식을 확인하세요.');
  fault(() => resolveProjectRoles({ workMode: 'review' }, { lead, usableProviders: [] }), '리뷰로 쓸 수 있는 에이전트가 없습니다. 에이전트 화면에서 설치와 로그인을 확인하세요.', 409);
  fault(() => projectDelete.renameProject.call({ store: { get: () => null } }, 'p'), '프로젝트를 찾을 수 없습니다.', 404);
  assert.throws(() => verifyBundle('/nonexistent-bundle'));
  const preset = resolvePreset({ preset: 'lead', workerIds: ['a', 'b'] }, { workProvider: 'codex', usableProviders: ['codex'] });
  pair(preset.error, preset.errorMsg, '실행은 1명까지 고를 수 있습니다.');
});

test('the Worker limit is filled in from MAX_WORKERS in both languages', () => {
  const refused = resolvePreset({ preset: 'lead', workerIds: Array(MAX_WORKERS + 1).fill('a') }, { workProvider: 'codex', usableProviders: ['codex'] });
  assert.deepEqual(refused.errorMsg.a, [MAX_WORKERS]);
  // quick/roles.js와 같은 방식으로 오류를 만들고, 응답(JSON)을 화면이 푸는 곳에 넣는다.
  const fault = new Fault(refused.errorMsg ?? refused.error, refused.status);
  const body = () => JSON.parse(JSON.stringify({ error: fault.message, errorMsg: fault.msg }));
  assert.equal(localizeResponse(body()).error, `실행은 ${MAX_WORKERS}명까지 고를 수 있습니다.`);
  setLocale('en');
  try { assert.equal(localizeResponse(body()).error, 'You can choose up to 1 Worker.'); } finally { setLocale('ko'); }
});

test('saved reasons of the restart policy, pause, nudge and stream rows', () => {
  const delivery = recoveredDelivery({ status: 'running', kind: 'work' });
  pair(delivery.reason, delivery.reasonMsg, '서버가 실행 도중 종료됐습니다. 자동 재전송하지 않습니다.');
  const [changed] = recoveredRunChanges({ id: 'r', status: 'waiting_result', startedAt: 1 }, { deliveries: [], now: 5, id: () => 'i' });
  pair(changed.reason, changed.reasonMsg, '서버 재시작: 기존 앱 연결과 회신을 자동 확인합니다. 요청은 재전송하지 않습니다.');
  pair(MANUAL_RESTART_REASON, MANUAL_RESTART_MSG);
  pair(REASON.timeLimit, { k: 'srverrors.run.timeLimit', a: [] });
  const run = { nudge: { enabled: true, nextDue: 0, intervalMs: 1, expiresAt: 0 } };
  scheduler.scheduleNudge.call({ now: () => 1 }, run);
  pair(run.nudge.lastDecision, run.nudge.lastDecisionMsg, '유효 기간 만료');
  const pausing = { projectPause: {}, status: 'evaluating' };
  projectPause.keepPausing.call({}, pausing);
  pair(pausing.reason, pausing.reasonMsg, '프로젝트 일시정지: 검증 결과를 저장했습니다. 남은 마무리를 기다립니다.');
  const entry = streamLog.shapeStream({ type: 'supervisor', summary: { k: 'srverrors.title.request', a: [], toString: () => '총괄에게 목표 짧은 제목 요청' } });
  pair(entry.summary, entry.summaryMsg, '총괄에게 목표 짧은 제목 요청');
});

test('role change cards, deletion reasons, host notes, path warnings and the safe command view', () => {
  const projects = [{ id: 'p', name: 'app', roleChange: { id: 'c', status: 'cancelled' } },
    { id: 'q', name: 'app', roleChange: { id: 'd', status: 'failed' } }];
  const rows = [];
  const engine = { store: { peekAll: () => projects, get: () => projects[1], put: (_, row) => rows.push(row), event: () => {} }, now: () => 1,
    roleChangeUpdate: roleChangeRequest.roleChangeUpdate };
  roleChangeRequest.roleChangeFail.call({ ...engine, store: { ...engine.store, get: () => ({ roleChange: { status: 'saving' } }) } }, 'q');
  const failed = rows.at(-1).roleChange;
  pair(failed.reason, failed.reasonMsg, '알 수 없는 오류');
  projects[1].roleChange = { id: 'd', ...failed };
  const [card] = roleChangeRequest.roleChangeItems.call(engine);
  pair(card.who, card.whoMsg, '역할 바꾸기');
  pair(card.detail, card.detailMsg, '멈춤 · 알 수 없는 오류');
  assert.doesNotMatch(render(JSON.parse(JSON.stringify(card.detailMsg)), 'en'), HANGUL);
  for (const option of card.options) pair(option.label, option.labelMsg);
  assert.deepEqual(card.options.map(o => o.label), ['취소', '다시 시도']);
  assert.equal(ROLE_CHANGE_STEPS.finishing, '진행 중 작업 마무리');

  const store = new Store(), real = new Engine(store);
  const project = real.createProject({ name: 'app' });
  store.put('projects', { ...project, autopilot: { mode: 'auto' } });
  store.put('runs', { id: 'moving', projectId: project.id, status: 'ready', startedAt: 1, criteria: [] });      // 자동 진행 중에 움직이는 목표가 있으면 지우기가 막힌다
  const check = real.deletionCheck(project.id);
  store.close();
  pair(check.reason, check.reasonMsg, '자동 진행을 먼저 중지하세요.');
  assert.equal(RUNNING_MESSAGE, '실행 중입니다. 먼저 중지하세요.');

  const warnings = quickGoalFlow.quickPathWarnings('read /opt/data/a.txt', {}, '/work');
  assert.deepEqual(warnings, ['본문의 경로 /opt/data/a.txt는 작업 폴더·읽기 폴더 밖입니다. 방해금지 중에는 읽을 수 없으니 읽기 폴더를 정책에 더하거나 자료를 작업 폴더로 옮기세요.']);

  const view = safeView(parseSafe({ extra: [{ id: 'x', value: 'make lint' }] }));
  for (const group of view.groups) {
    pair(group.label, group.labelMsg);
    for (const item of group.items) {
      if (item.labelMsg) pair(item.label, item.labelMsg); else assert.doesNotMatch(item.label, HANGUL);
      if (item.note) pair(item.note, item.noteMsg);
    }
  }
  pair(view.extra[0].warn, view.extra[0].warnMsg, '스크립트 실행: 폴더의 빌드 파일이 실행 내용을 정합니다');
  assert.equal(view.groups[0].items.find(i => i.id === 'find').note, '실측 뒤 켜짐');
});

test('local host notes are sent with their keys', async () => {
  const host = (resources, joined) => quickRoles.quickLocalHost.call({ resources, quickInventoryWaitMs: 0 }, joined);
  const base = { ready: () => false, loading: () => false, nodeId: 'n', configure: () => {} };
  const unread = await host({ ...base, config: () => ({ enabled: true, hostNodeId: 'n' }) });
  pair(unread.blocked, unread.blockedMsg, '하드웨어 정보를 읽지 못했습니다. 참여 기기 화면에서 다시 읽기를 누르세요.');
  const other = await host({ ...base, config: () => ({ enabled: true, hostNodeId: 'o' }) });
  pair(other.blocked, other.blockedMsg);
  const on = await host({ ...base, config: () => ({}), inventoryResult: {} });
  pair(on.note, on.noteMsg, '이 기기를 주관 기기로 켰습니다(네트워크는 열지 않았습니다).');
});

test('every srverrors sentence renders in English without Korean', () => {
  const keys = Object.keys(CATALOGS.ko).filter(key => key.startsWith('srverrors.'));
  assert.ok(keys.length > 250);
  for (const key of keys) assert.doesNotMatch(render({ k: key, a: [2, 'b', 'c'] }, 'en'), HANGUL, key);
});
