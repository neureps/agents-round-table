// 역할 바꾸기: 구현은 goals/role-change/ 아래로 나뉘어 있다(request 요청, rebind 다시 묶기, advance 단계 진행). 이 파일은 Engine에 붙이는 묶음과 옛 import 경로의 재내보내기다.
import { roleChangeRequest } from './role-change/request.js';
import { roleChangeRebind } from './role-change/rebind.js';
import { roleChangeAdvance } from './role-change/advance.js';
export { ROLE_CHANGE_STEPS, HANDOFF_START, HANDOFF_END, HANDOFF_START_EN, HANDOFF_END_EN, handoffMarks, handoffBrief } from './role-change/common.js';

export const roleChange = Object.assign({}, roleChangeRequest, roleChangeRebind, roleChangeAdvance);
