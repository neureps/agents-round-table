// 방해금지 대신 결정 루프(docs/design/QUIET-AUTONOMY-V2.md §2·§3 「대신 결정」·§5).
// 방해금지가 running인 동안 사용자 응답을 기다리는 결정 항목을 프로젝트당 한 번에 하나씩 총괄이 안을 내고 리뷰가 검토한 뒤(최대 reviewRounds회) 적용한다.
//   1차 통과 → 적용 / 1차 fail → 총괄 수정안 → 2차 통과 → 적용 / 2차 fail → 총괄이 자기 안과 리뷰 대안 중 하나를 고르고 disagreement(confirm)로 기록.
// 구현은 goals/quiet/delegate/ 아래로 나뉘어 있다(queue 선택·잠금, machine 단계 기계, send 전송, apply 적용, prompts 요청문, protocol 회신 규칙). 이 파일은 Engine에 붙이는 묶음과 옛 import 경로의 재내보내기다.
import { quietDelegateQueue } from './quiet/delegate/queue.js';
import { quietDelegateMachine } from './quiet/delegate/machine.js';
import { quietDelegateSend } from './quiet/delegate/send.js';
import { quietDelegateApply } from './quiet/delegate/apply.js';
export { quietLoopKey } from './quiet/delegate/queue.js';
export { LEAD_KIND, REVIEW_KIND, isTransientApplyError, validateLead, validateReview } from './quiet/delegate/protocol.js';
export { describeItem, leadPrompt, reviewerPrompt } from './quiet/delegate/prompts.js';
export { parseJson } from '../core/text.js';
export { accessBlockedReason } from './quiet-classify.js';

export const quietLoop = Object.assign({}, quietDelegateQueue, quietDelegateMachine, quietDelegateSend, quietDelegateApply);
