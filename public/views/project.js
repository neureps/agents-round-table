// 프로젝트 화면: 구현은 views/project/ 아래로 나뉘어 있다(decisions 결정함, intake-dialog 접수 대화상자, actions 버튼 동작, journal 기록, goals 목록, live 대화·현황). 이 파일은 옛 import 경로의 재내보내기다.
export { notifiedDecisions, renderAttention, answerDecision } from './project/decisions.js';
export { openIntake, intakeCheck, submitIntake } from './project/intake-dialog.js';
export { quietModeAction, autopilotAction } from './project/actions.js';
export { currentJournal, journalText, renderJournal, openJournal } from './project/journal.js';
export { goalCard, renderGoals } from './project/goals.js';
export { renderLive, loadProjectLive, renderProjectExtras } from './project/live.js';
