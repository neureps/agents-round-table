// 프로젝트 접수(WO-10b): 구현은 goals/intake/ 아래로 나뉘어 있다(spec 작업 방식 표, parse 사양·해석, rounds 모델 호출, state 초안·답·확정, decisions 결정함). 이 파일은 Engine에 붙이는 묶음과 옛 import 경로의 재내보내기다.
import { intakeRounds } from './intake/rounds.js';
import { intakeState } from './intake/state.js';
import { intakeDecisions } from './intake/decisions.js';
export { SPEC_FIELDS, REQUIRED_FIELDS, INTAKE_LIMITS, cleanPlanFiles, cleanGoalUnit, cleanCodebaseProfile, intakePrompt, sanitizeIntakeGoals, goalFromAttachment, goalsPrompt, suggestPrompt, cleanTitle, requiredProposalsOpen, parseIntakeReply, specMarkdown, intakeProblem } from './intake/parse.js';
export { WORK_MODES, presetOf } from './intake/spec.js';

export const intake = Object.assign({}, intakeRounds, intakeState, intakeDecisions);
