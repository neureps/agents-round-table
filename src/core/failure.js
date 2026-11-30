// 실패 분류 한 곳(구조 개선 4번): 실패 문장·오류·결과를 class로 나눈다. 흩어져 있던 정규식(autopilot의 APP_TRANSIENT, 적용 재시도의 TRANSIENT_APPLY)과
// 도구 거절 판정을 여기에 두고, 옛 이름은 그대로 이 모듈의 값을 가리킨다(동치 시험이 표본 문장으로 지킨다).
//   class: transient(일시: 앱·바쁨·로그인 확인 시간 초과) · needs_user(도구 거절·결정 필요) · budget(상한) · agent(에이전트·작업 실패) — 「어디서 실패했나」(FAILURE_STAGE)와는 직교한다.
//   retry: 자동 재시도 허용 여부(transient만 true).
// 앱 쪽 일시 상태(재시작 표식·CLI 업데이트·연결 확인 중)로 생긴 실패: 에이전트나 작업 자체의 실패가 아니므로 연속 실패 수에 넣지 않는다(결함 43). 상태 코드와 무관하다.
export const APP_TRANSIENT = /수신 가능 상태가 아닙니다|먼저 재연결하세요|CLI를 실행할 수 없습니다|CLI 업데이트|실행 파일 시작 실패|연결 테스트가 진행 중|미처리 요청을 먼저 확인|restartRecovered/;
// 적용(대화 행동·대신 결정)이 에이전트 바쁨·진행 중이거나 불확실한 전달·점유 상태 변경으로 막힌 경우: 409일 때만 문구로 본다.
export const BUSY_APPLY = /다른 일을 하고 있습니다|실행 중이거나|전달이 진행 중|전달 결과가 불확실|불확실한 전달|전달을 먼저 확인|연결 확인이 필요|점유 상태가 바뀌어|역할을 바꾸는 중/;
export const DENIED_REASON = /도구가 거절됐습니다/;
const BUDGET = /상한에 도달|요청 수 상한|한도에 도달|예산/;
const text = value => String(value?.message ?? value?.reason ?? value ?? '');

export const appTransient = value => APP_TRANSIENT.test(String(value?.message ?? value ?? ''));
// 바쁨·진행 중·결과를 모르는 요청 때문에 거절한 오류의 문장 키: 문구가 바뀌어도(2026-11-30 「전달」→「요청」) 판정이 흔들리지 않게 키로 본다. 다른 문장 안에 담긴 키도 본다.
export const TRANSIENT_APPLY_KEYS = new Set(['srvcards.chat.busyProject', 'srvcards.answer.roleChange', 'srvcards.answer.agentBusy', 'srvcards.round.changed',
  'srvcards.round.disconnected', 'srvcards.round.busy', 'srvcards.recovery.pending', 'srverrors.delete.uncertain', 'srverrors.delete.roleChange', 'srverrors.delete.uncertainGoal',
  'srverrors.quick.leadBusy', 'srverrors.recovery.uncertain', 'srverrors.roleChange.unsure', 'srverrors.change.activeDelivery', 'srverrors.change.already', 'srvquiet.auto.cleanFirst',
  'srvgoals.change.inFlight', 'srvgoals.change.roleChangingEdit', 'srvgoals.change.checkDelivery', 'srvgoals.create.roleChanging', 'srvgoals.create.projectBusy', 'srvgoals.create.folderBusy',
  'srvgoals.create.testUncertain', 'srvagents.agent.editBusy', 'srvagents.agent.editDelivery', 'srvagents.agent.switchAfterDelivery', 'srvagents.delivery.checkUncertain',
  'srvagents.claudeApp.hostEnded', 'srvagents.terminal.busyOrCheck', 'srvagents.usage.openDelivery', 'srvagents.mailbox.checkDelivery', 'srvagents.test.busy', 'srvagents.test.openDelivery',
  'srvgoals.create.reviewerTestUncertain', 'srvgoals.change.testing', 'srvgoals.change.guideRunning', 'srvgoals.dispatch.agentOutstanding']);      // 연결 시험·총괄 판단이 끝나면 풀리는 거절(전에는 방해금지가 영구 실패로 봤다)
// 키가 없는 옛 오류는 문구로 본다(「요청을 먼저 확인」은 문구를 바꾼 뒤의 같은 뜻).
const BUSY_REQUEST = /요청을 먼저 확인/;
export const msgKeys = msg => (msg && typeof msg === 'object' && typeof msg.k === 'string' ? [msg.k, ...(Array.isArray(msg.a) ? msg.a.flatMap(msgKeys) : [])] : []);
export const isTransientApplyError = error => error?.transient === true || (error?.status === 409 && (msgKeys(error.msg).some(key => TRANSIENT_APPLY_KEYS.has(key))
  || BUSY_APPLY.test(String(error.message)) || BUSY_REQUEST.test(String(error.message))));
// 도구 거절로 끝났는가(구조화된 denials가 먼저, 없는 공급자는 이유 문구). 공급자 자체 실패는 거절이 아니다.
export const toolDenied = outcome => Boolean(outcome) && !outcome.providerFailed && (Array.isArray(outcome.denials) && outcome.denials.length > 0 || DENIED_REASON.test(String(outcome.reason || '')));

export function classify(input) {
  const message = text(input);
  if (input?.transient === true || appTransient(input) || isTransientApplyError(input)) return { class: 'transient', retry: true };
  if (toolDenied(typeof input === 'object' ? input : { reason: message })) return { class: 'needs_user', retry: false };
  if (BUDGET.test(message)) return { class: 'budget', retry: false };
  return { class: 'agent', retry: false };
}
