// 외부 주소(public)에 따라 막는 행동의 표(publicReq → actor 이행). 표에 없는 행동은 외부 주소에서도 허용한다(지금 동작 그대로).
// 막는 규칙을 찾는 곳은 여기 한 곳이다. need:
//   trusted: 이 기기 화면(외부 주소가 아님) 또는 외부 주소 중 Access 서명 토큰으로 본인이 확인된 세션  ·  channel-local: 외부 주소가 아닌 요청(옛 `!publicReq` 확인)  ·  device: 이 기기 앞 루프백 요청  ·  device-admin: 이 기기 앞 루프백 + 관리 토큰  ·  public: 외부 주소 요청만
import { check } from './util.js';
import { m } from '../../public/i18n/index.js';

const RULES = {
  moveOutsideFile: ['channel-local', m('srvother.perm.moveOutsideFile')],
  attachByPath: ['channel-local', m('srvother.perm.attachByPath')],
  checkAttachmentPath: ['channel-local', m('srvother.perm.checkAttachmentPath')],
  certificate: ['channel-local', m('srvother.perm.certificate')],
  attachmentChanges: ['channel-local', m('srvother.perm.attachmentChanges')],
  attachmentRefresh: ['channel-local', m('srvother.perm.attachmentRefresh')],
  handoffSource: ['channel-local', m('srvother.perm.handoffSource')],
  handoffSummarySave: ['channel-local', m('srvother.perm.handoffSummarySave')],
  completionSource: ['channel-local', m('srvother.perm.completionSource')],
  handoffRestore: ['channel-local', m('srvother.perm.handoffRestore')],
  memoryOwner: ['device', 'local_owner_required'],
  manualReport: ['device-admin', m('srvother.perm.manualReport')],
  capacityView: ['any', m('srvother.perm.capacityView')],
  widenPolicy: ['trusted', m('srvother.perm.widenPolicy')],
  streamDetail: ['trusted', m('srvother.perm.streamDetail')],
  pushSubscribe: ['public', m('srvother.perm.pushSubscribe')]
};
export const RULE_NAMES = Object.freeze(Object.keys(RULES));
export const messageOf = action => (RULES[action] ? String(RULES[action][1]) : undefined);
const NEED = {
  any: () => true,
  trusted: actor => actor.channel === 'local' || actor.verified === true,
  'channel-local': actor => actor.channel === 'local',
  device: actor => actor.local,
  'device-admin': actor => actor.local && actor.admin,
  public: actor => actor.channel === 'public'
};
export const allow = (actor, action) => !(action in RULES) || NEED[RULES[action][0]](actor);
export const require = (actor, action, status = 403) => check(allow(actor, action), RULES[action][1], status);
