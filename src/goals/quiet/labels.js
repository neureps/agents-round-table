// 방해금지 기록(결정 기록의 summary)의 문장을 만드는 곳. 문장은 용어집(총괄·실행·리뷰, 조사)에 맞춰 쓰고 test/quiet-labels.test.js가 각 문장을 고정한다(D13).
// 인자는 호출하는 쪽이 가진 값 그대로 받고, 사용자에게 보이는 글자 정리(cleanLine)는 여기서 옛 코드와 같게 한다.
// 문장 자체는 public/i18n/{ko,en}/srvquiet.js에 있고 여기서는 키와 값(m())을 만든다. 방해금지·자동 진행 모듈이 함께 쓰는 값 도우미도 여기에 둔다.
import { m, isMsg, render } from '../../../public/i18n/index.js';
import { cleanLine } from '../../core/text.js';
import { IDLE } from '../../core/reason-codes.js';
import { EPISODES_PER_HOUR, HEAL_RETESTS, LOOP_FORMAT_RETRIES, RESULT_FORMAT_REPAIRS } from './constants.js';

// ---------- 값 도우미 ----------
// 저장한 행의 문장: 옆의 키가 지금 문장과 맞으면 키를, 아니면 문자열 그대로를 값으로 쓴다.
export const kept = (row, field) => { const msg = row?.[`${field}Msg`];return isMsg(msg) && render(msg, 'ko') === row[field] ? msg : row?.[field]; };
const korean = value => (isMsg(value) ? render(value, 'ko') : value);
// 문장 속에 끼우는 값: 정리해도 글자가 그대로인 키는 키로, 그 밖에는 정리한 글자로.
export const part = (value, max) => { const text = cleanLine(korean(value), max);return isMsg(value) && text === korean(value) ? value : text; };
// 오류에 키가 있고 문장과 맞으면 키를, 아니면 오류 문장을.
export const errorValue = error => (isMsg(error?.msg) && render(error.msg, 'ko') === error.message ? error.msg : error?.message);
export const errorPart = (error, max) => part(errorValue(error), max);
// 길이를 자르는 저장 문장: 잘리지 않으면 키 그대로.
export const fit = (msg, max) => (String(msg).length > max ? String(msg).slice(0, max) : msg);
// 객체에 펼쳐 넣는 칸: { reason } 또는 { reason, reasonMsg }.
export const msgFields = (field, value) => (isMsg(value) ? { [field]: render(value, 'ko'), [`${field}Msg`]: value } : { [field]: value });
// 구분 기호로 이은 목록(slash ' / ' · dot ' · ' · comma ', ' · lines 줄바꿈).
export const list = (kind, items) => m(`srvquiet.list.${kind}`, ...items);

// 역할 자리 이름(코드 값)을 사용자에게 보이는 이름으로. 모르는 값은 그대로 둔다.
const SEATS = ['lead', 'worker', 'reviewer'];
export const seatPart = seat => (SEATS.includes(seat) ? m(`srvquiet.seat.${seat}`) : seat);
export const SEAT_NAME = Object.freeze(Object.fromEntries(SEATS.map(seat => [seat, String(seatPart(seat))])));
export const seatName = seat => SEAT_NAME[seat] ?? seat;
// 호출하는 쪽이 가진 역할 이름 글자(「총괄」·「리뷰」)를 키로. 모르는 값은 그대로 둔다.
const whoPart = who => { const seat = SEATS.find(s => SEAT_NAME[s] === who);return seat ? seatPart(seat) : who; };
// 회신 종류(전달 kind)를 사용자에게 보이는 이름으로.
const replyKind = kind => (['work', 'review', 'decision'].includes(kind) ? m(`srvquiet.reply.${kind}`) : kind);

// 방해금지가 쉬는 이유(판정에 쓰는 값은 그대로 저장한다)의 화면용 키. 모르는 값은 null.
const IDLE_KEYS = new Map([...Object.entries(IDLE).map(([key, value]) => [value, key])]);
export const idleMsg = reason => (IDLE_KEYS.has(reason) ? m(`srvquiet.idle.${IDLE_KEYS.get(reason)}`) : null);

// 발송 직전 검사(send-gate.js)의 이유. 문자열만 받은 쪽(run.reason)이 키를 되찾을 때도 이 표를 쓴다.
export const SEND_BLOCK = Object.freeze({ state: m('srvquiet.send.state'), userStop: m('srvquiet.send.userStop'), hardGoal: m('srvquiet.send.hardGoal') });
export const sendBlockPart = reason => Object.values(SEND_BLOCK).find(msg => String(msg) === reason) ?? reason;

export const recordMsg = {
  // ---------- 쉼·남은 일 확인 ----------
  idleRest: reason => m('srvquiet.rec.idleRest', part(reason, 100)),
  askFormatFailed: count => m('srvquiet.rec.askFormatFailed', count),
  duplicatesRejected: titles => m('srvquiet.rec.duplicatesRejected', cleanLine(titles.join(' / '), 200)),
  doneReviewMissing: n => m('srvquiet.rec.doneReviewMissing', n),
  doneAgreed: reason => m('srvquiet.rec.doneAgreed', part(reason, 120)),
  doneDisputed: notes => m('srvquiet.rec.doneDisputed', cleanLine(notes, 160)),
  // ---------- 회신 형식 ----------
  formatRepaired: (kind, attempt) => m('srvquiet.rec.formatRepaired', replyKind(kind), attempt + 1),
  formatGaveUp: kind => m('srvquiet.rec.formatGaveUp', replyKind(kind), RESULT_FORMAT_REPAIRS),
  // ---------- 막힘·하드웨어 ----------
  blockedRetry: (reason, count) => m('srvquiet.rec.blockedRetry', part(reason, 120), count),
  hardwareSkipped: m('srvquiet.rec.hardwareSkipped'),
  // ---------- 연결 복구 ----------
  approvalCleared: seat => m('srvquiet.rec.approvalCleared', seatPart(seat)),
  healLimit: (seat, why) => m('srvquiet.rec.healLimit', seatPart(seat), EPISODES_PER_HOUR, why),
  retest: (seat, stage) => m('srvquiet.rec.retest', seatPart(seat), stage + 1, HEAL_RETESTS),
  replaceFailed: (seat, message) => m('srvquiet.rec.replaceFailed', seatPart(seat), part(message, 120)),
  replaced: seat => m('srvquiet.rec.replaced', seatPart(seat)),
  // ---------- 대신 결정 ----------
  loopErrorSkipped: (errors, message) => m('srvquiet.rec.loopErrorSkipped', errors, part(message, 120)),
  applyGivenBack: (minutes, message) => m('srvquiet.rec.applyGivenBack', minutes, part(message, 120)),
  morningConfirmWait: title => m('srvquiet.rec.morningConfirmWait', part(title, 120)),
  provisionalDone: (goalTitle, label) => m('srvquiet.rec.provisionalDone', part(goalTitle, 100), part(label, 80)),
  manualCheckNeeded: criterionLabel => m('srvquiet.rec.manualCheckNeeded', part(criterionLabel, 120)),
  releaseCheckNeeded: title => m('srvquiet.rec.releaseCheckNeeded', part(title, 80)),
  reservationUseCheckNeeded: title => m('srvquiet.rec.reservationUseCheckNeeded', part(title, 80)),
  loopFormatFailed: (what, skipRun) => m('srvquiet.rec.loopFormatFailed', whoPart(what), LOOP_FORMAT_RETRIES + 1, skipRun ? 1 : 0),
  loopDeliveryRetry: (what, n, max) => m('srvquiet.rec.loopDeliveryRetry', whoPart(what), n, max),
  loopDecisionFailed: (what, reason) => m('srvquiet.rec.loopDecisionFailed', whoPart(what), String(reason || '').slice(0, 80)),
  loopDeliveryFailed: (what, uncertain) => m('srvquiet.rec.loopDeliveryFailed', whoPart(what), uncertain ? 1 : 0),
  accessNeeded: reason => m('srvquiet.rec.accessNeeded', part(reason, 200)),
  hardStopPointed: (who, stop) => m('srvquiet.rec.hardStopPointed', whoPart(who), stop.source === 'fixed' ? 1 : 0, String(stop.id ?? '')),
  applyFailed: message => m('srvquiet.rec.applyFailed', part(message, 160)),
  // ---------- 도구 요청 판정(goals/quiet-policy.js; whyTail·what은 호출하는 쪽이 이미 줄인 글) ----------
  hardStop: (hardLabel, whyTail, phase) => m('srvquiet.rec.hardStop', hardLabel, whyTail, phase === 'post' ? 1 : 0),
  toolDeniedByPolicy: (tool, what, need) => m('srvquiet.rec.toolDeniedByPolicy', need?.kind === 'readFolder' ? 0 : need?.kind === 'network' ? 1 : tool === 'Bash' ? 2 : 3, tool, what, need ? 1 : 0),
  toolDenied: (ambiguous, tool, what) => m('srvquiet.rec.toolDenied', ambiguous ? 1 : 0, tool, what),
  // ---------- 끄는 순간(goals/quiet-v2.js) ----------
  offApplying: (itemLabel, stage) => m('srvquiet.rec.offApplying', itemLabel, stage),
  offInterrupted: (itemLabel, stage) => m('srvquiet.rec.offInterrupted', itemLabel, stage),
  disagreementApplied: (finalIsOwn, applied) => m('srvquiet.rec.disagreementApplied', finalIsOwn ? 1 : 0, applied),
  // 결정 항목의 선택지를 골라 적용했다는 말(선택지 이름은 따옴표로 묶는다).
  chosen: label => m('srvquiet.rec.chosen', part(label, 80))
};
// 같은 문장의 한국어 글자(문자열이 필요한 곳과 시험).
export const recordText = Object.freeze(Object.fromEntries(Object.entries(recordMsg).map(([name, make]) => [name, typeof make === 'function' ? (...args) => String(make(...args)) : String(make)])));
