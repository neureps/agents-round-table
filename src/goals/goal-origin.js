import { m } from '../../public/i18n/index.js';
// Source provenance can require an explicit human start confirmation. It is
// never itself an access grant.
export function goalNeedsPersonMsg(intake, goal) {
  const say = name => m(`srvgoals.origin.${name}`);
  if (goal?.fromAttachment) return say(goal.fromAttachment.host ? 'link' : 'attachment');
  const keys = ['scope_in', 'outcome', 'scope_out', 'done'].filter(key => intake.spec?.[key] && intake.sources?.[key]?.attachment !== undefined);
  if (keys.length) return say(keys.some(key => intake.sources[key].host) ? 'specLink' : 'specAttachment');
  return intake.attachments?.length ? say('hasAttachment') : null;
}
// 한국어 문장(없으면 null). 호출하는 쪽은 문자열로 저장·비교한다.
export function goalNeedsPerson(intake, goal) {
  const msg = goalNeedsPersonMsg(intake, goal);
  return msg ? String(msg) : null;
}
