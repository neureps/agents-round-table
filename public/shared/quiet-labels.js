import { t } from '../i18n/index.js';
// 방해금지 대신 결정이 다루는 항목 종류의 사람용 이름(상태 줄·진행 표시·기록·끄면서 중단한 기록이 같은 말을 쓴다). 서버도 이 파일을 쓴다.
// 이름 표: 값은 읽을 때 화면 언어로 만든다(서버는 언어를 바꾸지 않으므로 한국어다).
export const QUIET_ITEM_LABEL = Object.freeze({
  get intakeround() { return t('quiet.item.intakeround'); }, get intakespec() { return t('quiet.item.intakespec'); }, get intakeplan() { return t('quiet.item.intakeplan'); },
  get intakegoal() { return t('quiet.item.intakegoal'); }, get confirm() { return t('quiet.item.confirm'); }, get blocked() { return t('quiet.item.blocked'); },
  get autocontinue() { return t('quiet.item.autocontinue'); }, get latestart() { return t('quiet.item.latestart'); }, get busyhold() { return t('quiet.item.busyhold'); }, get release() { return t('quiet.item.release'); } });
export const QUIET_STAGE_LABEL = Object.freeze({ get lead() { return t('quiet.stage.lead'); }, review: round => t('quiet.stage.review', Number(round) || 1),
  get final() { return t('quiet.stage.final'); }, get apply() { return t('quiet.stage.apply'); } });
export const quietStageText = (stage, round) => (typeof QUIET_STAGE_LABEL[stage] === 'function' ? QUIET_STAGE_LABEL[stage](round) : QUIET_STAGE_LABEL[stage] || t('quiet.stage.other'));
