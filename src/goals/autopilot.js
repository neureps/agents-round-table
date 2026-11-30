// 자동 진행(WO-14): 구현은 goals/autopilot/ 아래로 나뉘어 있다(settings 설정, loop 반복, steps 한 걸음, common 상수). 이 파일은 Engine에 붙이는 묶음과 옛 import 경로의 재내보내기다.
import { autopilotSettings } from './autopilot/settings.js';
import { autopilotLoop } from './autopilot/loop.js';
import { autopilotSteps } from './autopilot/steps.js';
export { AUTOPILOT, MODES, DEFAULT_BUDGET, newAutopilot, isNight, autopilotStage, nextPrompt } from './autopilot/common.js';
export { goalNeedsPerson } from './goal-origin.js';

export const autopilot = Object.assign({}, autopilotSettings, autopilotLoop, autopilotSteps);
