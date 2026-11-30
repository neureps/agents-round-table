// 저장된 사유 문장으로 동작을 정하는 판정을 한곳에 둔다(docs/I18N.md 0단계). 문장은 한국어 그대로 저장하며(화면 언어와 무관),
// 판정하는 쪽은 문장을 다시 적지 않고 여기의 이름을 쓴다. 문장을 바꾸면 옛 저장 행이 판정에서 빠지므로 바꾸지 말고 새 항목을 더한다.
// 판정값은 test/i18n-reason-judgments.test.js의 표가 지킨다.
export const REASON = Object.freeze({
  noProgress: '연속 검증 진척 없음 상한에 도달했습니다.',
  timeLimit: '시간 상한에 도달했습니다.',
  manualApproved: '사용자가 결과를 확인하고 승인했습니다.',
  hardwareWait: '하드웨어 충돌 또는 시작 시각으로 대기',
  terminalHeld: '터미널에서 쓰는 중입니다',
  reviewToolDenied: '리뷰가 도구 거절로 답하지 못했습니다',
  chatTargetChanged: '대화 대상이 바뀌어',
});
// 방해금지가 쉬는 이유(quietMode.idleReason)
export const IDLE = Object.freeze({
  nothingLeft: '남은 일 없음',
  noProgress: '연속 무진척',
  sameFailure: '같은 실패 반복',
  recoveryLimit: '복구 한도',
  remainingCheckFailed: '남은 일 확인 실패',
  remainingCheckDisputed: '남은 일 확인 의견 불일치',
  nextGoalEmpty: '다음 목표가 비어 있어',
});
// 사용자의 중지·일시정지가 아니라 연결·설정이 새로워져 어긋난 대화 묶음 조건(chat/binding.js의 문장 첫머리)
const RESENDABLE_BINDING = ['같은 세션·등록 세대', '앱 스레드', '세션 설정', '역할 구성'];
const starts = (value, prefix) => String(value || '').startsWith(prefix);

export const isNoProgressStop = reason => reason === REASON.noProgress;
// 시간 상한으로 멈춘 일시정지(한도를 늘리거나 목표를 고친 뒤 자동 재개가 실패한 것 포함)
export const isTimeLimitPause = reason => ['', '목표를 고쳤습니다. 자동 재개하지 못했습니다: ', '한도를 늘렸습니다. 자동 재개하지 못했습니다: '].some(head => reason === head + REASON.timeLimit);
export const stoppedByRestart = reason => starts(reason, '프로그램 종료') || starts(reason, '서버 재시작');
export const isLegacyMinuteBudgetStop = reason => /^예산\(\d+분\)/.test(String(reason || ''));
export const isHardwareWait = reason => typeof reason === 'string' && reason.includes(REASON.hardwareWait);
export const isTerminalHeld = reason => starts(reason, REASON.terminalHeld);
export const isReviewToolDenied = reason => String(reason || '').includes(REASON.reviewToolDenied);
export const isChatTargetChanged = reason => starts(reason, REASON.chatTargetChanged);
export const isChatResendable = failure => RESENDABLE_BINDING.some(head => starts(failure, head));
export const isDefaultManualNote = detail => detail === REASON.manualApproved;
