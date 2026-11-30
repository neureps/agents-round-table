import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyIdle, WAIT_REASON } from '../src/goals/quiet/deferred.js';
import * as codes from '../src/core/reason-codes.js';
import { workFolderFailure } from '../public/shared/work-folder-failure.js';

// 영어 화면 작업 0단계(docs/I18N.md): 저장된 한국어 문장으로 동작을 정하는 곳의 지금 판정값을 「옛 문장 행 → 판정값」 표로 굳힌다.
// 판정은 src/core/reason-codes.js의 이름 붙은 함수다. 표의 값은 옮기기 전의 식으로 굳힌 것(325e0a6)과 같다.
const judge = {
  noProgressStop: codes.isNoProgressStop, timeLimitPause: codes.isTimeLimitPause, stoppedByRestart: codes.stoppedByRestart,
  legacyMinuteBudget: codes.isLegacyMinuteBudgetStop, hardwareWait: codes.isHardwareWait, terminalHeld: codes.isTerminalHeld,
  reviewToolDenied: codes.isReviewToolDenied, chatTargetChanged: codes.isChatTargetChanged, chatResendable: codes.isChatResendable,
  workFolderFailure, manualDefaultNote: codes.isDefaultManualNote,
};
// [판정, 참이 되는 옛 문장들, 거짓이 되는 문장들]
const NOTHING = [undefined, null, ''];
const TABLE = [
  ['noProgressStop', ['연속 검증 진척 없음 상한에 도달했습니다.'], [...NOTHING, '연속 검증 진척 없음 상한에 도달했습니다', '연속 검증 진척 없음 상한에 도달했습니다. 다시 확인', '시간 상한에 도달했습니다.']],
  ['timeLimitPause', ['시간 상한에 도달했습니다.', '목표를 고쳤습니다. 자동 재개하지 못했습니다: 시간 상한에 도달했습니다.', '한도를 늘렸습니다. 자동 재개하지 못했습니다: 시간 상한에 도달했습니다.'],
    [...NOTHING, '자동 복구 중 목표 시간 상한에 도달했습니다.', '설정한 목표 시간 상한에 도달했습니다.', '시간 상한에 도달했습니다', '재개했습니다. 시간 상한에 도달했습니다.', '목표를 고쳤습니다. 자동 재개하지 못했습니다: 반복 상한에 도달했습니다.']],
  ['stoppedByRestart', ['프로그램 종료: 새 작업을 중지하고 상태를 저장했습니다.', '프로그램 종료: 결과와 현재 상태를 저장했습니다.', '서버 재시작: 기존 앱 연결과 회신을 자동 확인합니다. 요청은 재전송하지 않습니다.', '서버 재시작: 연결과 전달 이력을 확인한 뒤 재개하세요.', '서버 재시작으로 작업이 끊겼습니다. 결정함의 복구 카드에서 이어 가세요(요청은 자동으로 다시 보내지 않았습니다).'],
    [...NOTHING, '프로젝트 재개: 서버 재시작 복구를 확인한 뒤 이어서 진행합니다.', '실행 결과 검증 완료. 프로그램 종료로 리뷰는 재개 후 진행합니다.', '이전 서버 재시작']],
  ['legacyMinuteBudget', ['예산(360분)에 도달했습니다.', '예산(5분)에 도달했습니다.'], [...NOTHING, '예산(자동 목표 3개)에 도달했습니다.', '예산(자동 질문 회차 5회)에 도달했습니다.', '시간 예산(5분)']],
  ['hardwareWait', ['하드웨어 충돌 또는 시작 시각으로 대기 중입니다. 코드가 예약 상태를 확인하며 모델을 깨우지 않습니다.'], [...NOTHING, 7, '하드웨어 예약을 확인하는 중입니다.']],
  ['terminalHeld', ['터미널에서 쓰는 중입니다(Codex · app). 원탁의 AI로 돌려주면 이어서 보냅니다.', '터미널에서 쓰는 중입니다(Claude). 원탁의 AI로 돌려주면 이어서 시작합니다.', '터미널에서 쓰는 중입니다. 원탁의 AI로 돌려준 뒤 확인하세요.'], [...NOTHING, '이미 터미널에서 쓰는 중입니다.', '이 에이전트는 터미널에서 쓰는 중입니다. 원탁의 AI로 돌려준 뒤 시작하세요.']],
  ['reviewToolDenied', ['리뷰가 도구 거절로 답하지 못했습니다(한 번 다시 보냈습니다): 승인이 필요한 도구가 거절됐습니다.', '앞말 리뷰가 도구 거절로 답하지 못했습니다'], [...NOTHING, '도구가 거절됐습니다', '리뷰가 답하지 못했습니다']],
  ['chatTargetChanged', ['대화 대상이 바뀌어 보내지 않았습니다(어긋난 조건: 앱 스레드).', '대화 대상이 바뀌어 다시 확인이 필요합니다(어긋난 조건: 역할 구성).'], [...NOTHING, '보내지 않았습니다: 대화 대상이 바뀌어', '대화 대상을 찾을 수 없습니다']],
  ['chatResendable', ['같은 세션·등록 세대인가', '앱 스레드가 같은가', '세션 설정이 같은가', '역할 구성이 같은가'], [...NOTHING, '전달에 적힌 묶음이 전달 자신과 맞는가', '대상 에이전트를 찾을 수 없다', '목표가 바뀌지 않았는가']],
  ['workFolderFailure', ['관리 작업 폴더와 전달 경로가 일치하지 않습니다.', '작업 폴더 확인 실패: ENOENT', '선택한 작업 폴더와 총괄 에이전트의 폴더가 일치하지 않습니다.'], [...NOTHING, '작업 폴더를 찾을 수 없습니다.', '이 폴더는 작업 폴더로 쓸 수 없습니다']],
  ['manualDefaultNote', ['사용자가 결과를 확인하고 승인했습니다.'], [...NOTHING, '사용자가 결과를 확인하고 승인했습니다', '직접 확인함']],
];
const IDLE = [
  ['남은 일 없음', 'rest', '맡긴 일을 모두 끝냈습니다'],
  [WAIT_REASON, 'waiting', '보류한 계획이 사용자 결정을 기다립니다'],
  ['보류한 계획이 사용자 결정을 기다리는 중', 'waiting', '보류한 계획이 사용자 결정을 기다립니다'],
  ['다음 목표가 비어 있어 확인이 필요합니다: 이유', 'idle', '총괄이 지금 할 수 있는 다음 일이 없다고 답했습니다'],
  ['연속 무진척', 'stall', '진척 없는 목표가 이어져 쉬고 있습니다'],
  ['같은 실패 반복', 'stall', '같은 실패가 되풀이돼 쉬고 있습니다'],
  ['복구 한도', 'stall', '자동 복구 횟수 한도에 닿아 쉬고 있습니다'],
  ['남은 일 확인 실패', 'stall', '남은 일 확인에 실패해 쉬고 있습니다'],
  ['남은 일 확인 의견 불일치', 'stall', '총괄과 리뷰의 의견이 갈려 쉬고 있습니다'],
  ['앱 연결 세션이라 진행 불가', 'stall', '앱에 연결된 세션이라 방해금지를 이어 갈 수 없어 쉬고 있습니다'],
  ['알 수 없는 이유', 'stall', '쉬는 원인을 방해금지 기록에서 확인해 주세요'],
  ['남은 일 없음.', 'stall', '쉬는 원인을 방해금지 기록에서 확인해 주세요'],
  [undefined, 'stall', '쉬는 원인을 방해금지 기록에서 확인해 주세요'],
];

test('saved reason sentences are judged as before', () => {
  assert.deepEqual(Object.keys(judge).sort(), TABLE.map(([name]) => name).sort(), 'every judgment has rows');
  for (const [name, yes, no] of TABLE) {
    for (const value of yes) assert.equal(Boolean(judge[name](value)), true, `${name} ${value}`);
    for (const value of no) assert.equal(Boolean(judge[name](value)), false, `${name} ${value}`);
  }
});

test('the reason a quiet project rests is classified as before', () => {
  for (const [reason, kind, text] of IDLE) assert.deepEqual(classifyIdle(reason), { kind, text }, String(reason));
});
