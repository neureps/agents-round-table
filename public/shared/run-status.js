// 목표 상태 묶음의 화면 쪽 사본: 서버의 terminal(src/goals/states.js)과 같아야 한다(시험이 맞춘다). 끝난 목표(건너뜀·반드시 멈춤 포함)는 「지금 진행 중인 목표」가 아니다.
export const ENDED = new Set(['completed', 'cancelled', 'limit_reached', 'skipped', 'stopped_hard']);
// 에이전트가 정말 끊겼는가: 서버를 다시 띄운 직후 아직 확인하지 않은 상태(restartRecovered)는 끊김이 아니다.
// 화면 판정(sessionDown·sessionPending)이 읽는 세션 칸. 홈이 받는 요약 응답(src/web/state-summary.js의 SESSION)에 모두 있어야 한다(시험이 맞춘다).
export const SESSION_FIELDS_READ = Object.freeze(['state', 'restartRecovered']);
export const sessionDown = s => ['disconnected', 'unknown', 'failed'].includes(s?.state) && !s?.restartRecovered;
export const sessionPending = s => s?.state === 'disconnected' && s?.restartRecovered === true;
// 열려 있는 화면이 처음 받은 서버 표지(serverBuild)와 지금 받은 것이 다르면 서버가 새로 배포된 것이다(화면 코드가 옛것이라 새로고침이 필요하다).
export const newVersionAvailable = (first, current) => Boolean(first && current && first !== current);
export const isEnded = status => ENDED.has(status);
// 등록만 하고 아직 시작하지 않은 목표(화면이 「지금 목표」를 고를 때와 총괄 대화가 지시할 목표를 고를 때 뒤로 둔다).
export const notStarted = run => run.status === 'paused' && run.startedAt === null;
// 방해금지 총괄이 수정을 요청한 뒤 작업을 다시 보내기 전: 막힌 것이 아니라 수정을 준비하는 중이다. 10분 넘게 이어지는 작업이 없으면 실제 상태를 다시 보인다.
export const REVISION_WAIT_MS = 10 * 60_000;
export const preparingRevision = (run, deliveries = [], now = Date.now()) => {
  const at = run?.revisionPending?.at;
  return Boolean(at && run.quietActive && ['blocked', 'ready', 'awaiting_user', 'paused'].includes(run.status) && !run.projectPause && now - at < REVISION_WAIT_MS
    && !(deliveries || []).some(d => d.runId === run.id && d.kind === 'work' && (d.createdAt || 0) >= at));
};
// 방해금지 총괄이 이 목표의 결정을 대신 맡고 있는가: 사용자가 답할 항목(잠기지 않은 결정)이 하나도 없는 결정 대기, 또는 총괄이 처리 중(quietLock)인 막힘. 종 숫자와 같은 기준이다.
export const quietDeciding = (run, decisions = []) => {
  if (!run?.quietActive || !['awaiting_user', 'blocked'].includes(run.status) || run.projectPause) return false;
  const mine = (decisions || []).filter(d => d.runId === run.id && !d.info && d.options?.length);
  if (mine.some(d => !d.quietLock)) return false;
  return run.status === 'awaiting_user' || mine.length > 0;
};
