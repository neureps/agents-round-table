// 프로젝트 1-Depth 실시간 통합 대화 및 스트림 모듈(Phase 3).
// 사용자 메시지를 총괄 또는 실행에게 전달하고, 턴이 겹칠 때는 비차단 대기열(queued)로 유지했다가 턴 종료 후 자동 배수한다.
// 목표 완료 판정(run.status)을 오염시키지 않으며, 실시간 스트림(user / supervisor / text / final)을 통합 관리한다.
// 구현은 goals/chat/ 아래로 나뉘어 있다(binding 대상 확인, send 보내기·대기열, view 화면용 항목). 이 파일은 Engine에 붙이는 묶음이다.
import { chatBinding } from './chat/binding.js';
import { chatSend } from './chat/send.js';
import { chatView } from './chat/view.js';
import { chatSession } from './chat/session.js';
import { chatActions } from './chat/actions.js';
import { chatProactive } from './chat/proactive.js';
import { chatBundleEnrich } from './chat/bundle-enrich.js';
import { chatInstructionCheck } from './chat/instruction-check.js';

export const projectChat = Object.assign({}, chatBinding, chatSend, chatView, chatSession, chatActions, chatProactive, chatBundleEnrich, chatInstructionCheck);
