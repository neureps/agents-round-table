// project.quietMode를 쓰는 유일한 곳. 저장되는 필드 모양은 그대로다:
//   { enabled, policyRevision, startedAt, endedAt, state: running|idle|stopped_by_user, idleReason, generation, priorAutopilotMode?, guardIdle?, stopIdle? }
// 여기 함수들은 프로젝트 객체를 고치기만 하고 저장(store.put)·이벤트·기록은 호출하는 쪽이 한다.
import { m, isMsg } from '../../../public/i18n/index.js';
import { kept, msgFields } from './labels.js';

export const QUIET_STATES = Object.freeze(['running', 'idle', 'stopped_by_user']);

export const validShape = q => Boolean(q) && typeof q === 'object' && QUIET_STATES.includes(q.state) && Number.isSafeInteger(q.policyRevision)
  && q.policyRevision >= 1 && Number.isSafeInteger(q.generation);
// 켜져 있는가(running이든 idle이든). v1 모양이거나 필드가 모자라면 꺼진 것이다.
export const quietEnabled = project => project?.quietMode?.enabled === true && validShape(project.quietMode);
// 지금 일을 보내는 중인가.
export const quietRunning = project => quietEnabled(project) && project.quietMode.state === 'running';

// 켜기: 정책 개정 번호를 고정하고 새 세대로 running을 시작한다. priorAutopilotMode는 끌 때 자동 진행을 되돌리는 데 쓴다.
export function setQuietOn(project, { policyRevision, startedAt, generation, priorAutopilotMode }) {
  project.quietMode = { enabled: true, policyRevision, startedAt, endedAt: null, state: 'running', idleReason: null, generation, priorAutopilotMode };
  return project.quietMode;
}
// 끄기: 끝 시각을 남기고 새 세대로 올리며 stopped_by_user로 정리한다(enabled:false인데 running으로 남지 않게).
export function setQuietOff(project, { endedAt, generation }) {
  project.quietMode = { ...project.quietMode, enabled: false, endedAt, generation, state: 'stopped_by_user', idleReason: null };
  delete project.quietMode.priorAutopilotMode;delete project.quietMode.guardIdle;delete project.quietMode.idleReasonMsg;
  return project.quietMode;
}
// 옛(v1) 모양을 꺼진 것으로 읽는다(서버가 올라올 때 store.recover가 한 번 부른다).
export function setQuietLegacyOff(project, generation) {
  project.quietMode = { enabled: false, policyRevision: null, startedAt: null, endedAt: null, state: 'stopped_by_user', idleReason: null, generation };
  return project.quietMode;
}
// 보호 조건으로 쉰다(깨울 수 있는 쉼: guardIdle).
export function setQuietIdle(project, reason) {
  project.quietMode.state = 'idle';
  delete project.quietMode.idleReasonMsg;
  Object.assign(project.quietMode, msgFields('idleReason', reason));
  project.quietMode.guardIdle = true;
}
// 쉬던 것을 깨운다.
export function setQuietRunning(project) {
  project.quietMode.state = 'running';
  project.quietMode.idleReason = null;
  delete project.quietMode.idleReasonMsg;
  delete project.quietMode.guardIdle;
  delete project.quietMode.stopIdle;
}
// 멈춤과 방해금지 state를 맞춘다. 사용자가 멈춘 것(autopilot.stoppedByUser, stopAutopilot이 사용자 요청일 때만 켠다)은 stopped_by_user이고 발송 직전 검사의 latch다.
// 시스템 원인의 멈춤(연속 실패·반복·예산 등, autopilot.stopped만 있음)은 state='idle' + idleReason으로 두고 발송을 막지 않는다. 이어 가면 running으로 돌아온다.
export function syncQuietStopState(project) {
  if (!quietEnabled(project)) return false;
  const q = project.quietMode, ap = project.autopilot;
  let state = q.state, idleReason = q.idleReason ?? null, stopIdle = q.stopIdle === true, idleMsg = q.idleReasonMsg ?? null;
  if (ap?.stoppedByUser === true) { state = 'stopped_by_user';idleReason = null;stopIdle = false; }
  else if (ap?.stopped) {
    const stop = ap.stopped.reason ? kept(ap.stopped, 'reason') : m('srvquiet.idle.autoStopped');
    state = 'idle';idleReason = String(ap.stopped.reason || stop).slice(0, 200);idleMsg = isMsg(stop) ? stop : null;stopIdle = true;
  } else if (state === 'stopped_by_user' || stopIdle) { state = 'running';idleReason = null;stopIdle = false; }
  const clearRest = state !== 'idle' && q.guardIdle === true;      // idle을 벗어나면 보호 조건이 둔 쉬는 표지도 지운다(G5)
  if (state === q.state && idleReason === (q.idleReason ?? null) && stopIdle === (q.stopIdle === true) && !clearRest) return false;
  q.state = state;q.idleReason = idleReason;
  if (idleReason !== null && idleMsg) q.idleReasonMsg = idleMsg; else delete q.idleReasonMsg;
  if (state !== 'idle') delete q.guardIdle;
  if (stopIdle) q.stopIdle = true; else delete q.stopIdle;
  return true;
}

// 방해금지를 끄지 않고 사용자가 접근을 넓혔다: 켜진 기간이 따르는 정책 revision만 새 것으로 맞춘다.
export function setQuietPolicyRevision(project, revision) { if (project.quietMode?.enabled === true) project.quietMode.policyRevision = revision; }
