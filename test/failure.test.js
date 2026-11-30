import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, appTransient, isTransientApplyError, toolDenied, APP_TRANSIENT, BUSY_APPLY } from '../src/core/failure.js';
import { appTransient as autopilotAppTransient, APP_TRANSIENT as autopilotRegex } from '../src/goals/autopilot/common.js';
import { isTransientApplyError as protocolIsTransient } from '../src/goals/quiet/delegate/protocol.js';
import { isTransientApplyError as loopIsTransient } from '../src/goals/quiet-loop.js';

// 옛 정의(4번 이전 그대로)
const OLD_APP = /수신 가능 상태가 아닙니다|먼저 재연결하세요|CLI를 실행할 수 없습니다|CLI 업데이트|실행 파일 시작 실패|연결 테스트가 진행 중|미처리 요청을 먼저 확인|restartRecovered/;
const oldAppTransient = value => OLD_APP.test(String(value?.message ?? value ?? ''));
const OLD_APPLY = /다른 일을 하고 있습니다|실행 중이거나|전달이 진행 중|전달 결과가 불확실|불확실한 전달|전달을 먼저 확인|연결 확인이 필요|점유 상태가 바뀌어|역할을 바꾸는 중/;
const oldApply = error => error?.transient === true || (error?.status === 409 && OLD_APPLY.test(String(error.message)));

// 지금까지 만난 실제 오류 문장(결함 21·28·41·43·47·50의 로그 문구 포함)
const SAMPLES = ['에이전트가 수신 가능 상태가 아닙니다.', '먼저 재연결하세요', 'claude CLI를 실행할 수 없습니다', 'CLI 업데이트 중입니다', '실행 파일 시작 실패(ENOENT)', '연결 테스트가 진행 중입니다.',
  '에이전트의 미처리 요청을 먼저 확인하세요.', 'session restartRecovered', '에이전트가 다른 일을 하고 있습니다', '이미 실행 중이거나 대기 중입니다', '전달이 진행 중입니다', '전달 결과가 불확실합니다', '불확실한 전달을 먼저 확인하세요',
  '연결 확인이 필요합니다', '점유 상태가 바뀌어 보내지 않았습니다', '역할을 바꾸는 중입니다', '승인이 필요한 도구가 거절됐습니다. CLI의 권한 설정을 확인하세요.', '시간 상한에 도달했습니다.', '전체 요청 수 상한',
  '실행 한도에 도달해 총괄 결정 안내를 생성하지 못했습니다', '공급자가 작업 실패를 보고했습니다.', '작업 폴더가 변경됐습니다.', '', 'unrelated'];

test('4: the moved regexes and predicates answer exactly like the old ones for every sample sentence, status and transient flag', () => {
  for (const message of SAMPLES) {
    assert.equal(appTransient(message), oldAppTransient(message), message);
    assert.equal(autopilotAppTransient(message), oldAppTransient(message), message);
    assert.equal(appTransient({ message }), oldAppTransient({ message }), message);
    for (const status of [undefined, 409, 500]) for (const transient of [undefined, true, 'auth', false]) {
      const error = { message, status, transient };
      // 2026-11-30 의도한 차이: 「요청을 먼저 확인」(문구를 바꾼 뒤의 같은 뜻)도 일시적이다. 그래서 srvgoals.dispatch.agentOutstanding(「에이전트의 미처리 요청을 먼저 확인하세요」, dispatch의 409)도
      // 영구에서 일시적으로 바뀌었다. 다른 바쁨 거절과 뜻이 같고 classify()는 전부터 일시적으로 봤다. 나머지는 옛 판정과 같다.
      const expected = oldApply(error) || (status === 409 && /요청을 먼저 확인/.test(message));
      assert.equal(isTransientApplyError(error), expected, JSON.stringify(error));
      assert.equal(protocolIsTransient(error), expected);assert.equal(loopIsTransient(error), expected);
    }
  }
  assert.equal(isTransientApplyError(null), oldApply(null));assert.equal(appTransient(undefined), oldAppTransient(undefined));
  assert.equal(autopilotRegex, APP_TRANSIENT);assert.equal(APP_TRANSIENT.source, OLD_APP.source);assert.equal(BUSY_APPLY.source, OLD_APPLY.source);
});
test('4: classify names the class; only transient retries', () => {
  assert.deepEqual(classify('에이전트가 수신 가능 상태가 아닙니다.'), { class: 'transient', retry: true });
  assert.deepEqual(classify({ message: '에이전트가 다른 일을 하고 있습니다', status: 409 }), { class: 'transient', retry: true });
  assert.deepEqual(classify({ message: '에이전트가 다른 일을 하고 있습니다', status: 500 }), { class: 'agent', retry: false });      // 409가 아니면 바쁨 문구로 보지 않는다(옛 동작)
  assert.deepEqual(classify({ transient: true, message: 'x' }), { class: 'transient', retry: true });
  assert.deepEqual(classify({ status: 'refused', reason: '승인이 필요한 도구가 거절됐습니다.' }), { class: 'needs_user', retry: false });
  assert.deepEqual(classify({ denials: [{ tool: 'Bash' }], reason: '다른 문구' }), { class: 'needs_user', retry: false });
  assert.deepEqual(classify('시간 상한에 도달했습니다.'), { class: 'budget', retry: false });
  assert.deepEqual(classify('공급자가 작업 실패를 보고했습니다.'), { class: 'agent', retry: false });
  assert.equal(toolDenied({ denials: [{ tool: 'x' }], providerFailed: true }), false);
});

test('intended difference: the dispatch refusal for an agent with an unprocessed request is now transient, as classify() already said', async () => {
  const { Fault } = await import('../src/core/util.js');const { m } = await import('../public/i18n/index.js');
  const error = new Fault(m('srvgoals.dispatch.agentOutstanding'), 409);
  assert.equal(oldApply(error), false, 'before: permanent');
  assert.equal(isTransientApplyError(error), true);assert.equal(classify(error).class, 'transient');
});
