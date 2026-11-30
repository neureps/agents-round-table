// 목표 상태(run.status) 전이의 유일한 경로. 전이 표(RUN_TRANSITIONS)는 지금 코드가 실제로 하는 전이를 그대로 옮긴 것이다.
//   · 표에 없는 전이가 일어나도 막지 않는다(동작 보존): 운영에서는 그대로 쓰고 unlistedTransitions에만 모은다.
//   · 시험은 RT_STRICT_TRANSITIONS=1로 돌려 표에 없는 전이가 나오면 실패하게 한다(표를 갱신하거나 이상한 전이를 §9에 적는다).
//   · RT_RECORD_TRANSITIONS=<파일>이면 전이마다 「from→to」를 그 파일에 덧붙인다(표를 만들 때 쓴다).
// 전이에 딸린 일(일시정지 열고 닫기, 대기 전달 취소, 승인 거절, 이벤트)은 호출하는 쪽이 지금처럼 하고, 이 모듈은 상태 쓰기와 표 확인만 한다.
import { appendFileSync } from 'node:fs';

// from → 갈 수 있는 to. 「*」는 시작 전(상태 없음)에서 처음 만드는 목표.
// 시험 전체(2391개)가 실제로 밟은 전이에, 코드에서 읽은 전이(어느 살아 있는 상태에서나 멈춤·막힘·종료로 가는 것, 일시정지·막힘·결정 대기에서 이어 가는 것)를 더했다.
// 완료(completed)·취소(cancelled)에서 나가는 전이는 없다. 같은 상태로의 쓰기는 전이로 세지 않는다.
const TABLE = {
  parked: ['paused'],      // 방해금지 v1이 남긴 옛 상태(재시작 복구가 일시정지로 옮긴다)
  ready: ['waiting_result', 'evaluating', 'waiting_review', 'awaiting_user', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'completed', 'cancelled'],
  waiting_result: ['evaluating', 'awaiting_user', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'cancelled'],
  evaluating: ['ready', 'waiting_review', 'monitoring', 'awaiting_user', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'completed', 'cancelled'],
  waiting_review: ['evaluating', 'awaiting_user', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'cancelled'],
  monitoring: ['ready', 'waiting_result', 'awaiting_user', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'cancelled'],
  awaiting_user: ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'paused', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'completed', 'cancelled'],
  paused: ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'pausing', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'completed', 'cancelled'],
  pausing: ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'paused', 'blocked', 'limit_reached', 'skipped', 'stopped_hard', 'cancelled'],
  blocked: ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'paused', 'pausing', 'limit_reached', 'skipped', 'stopped_hard', 'cancelled'],
  limit_reached: ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'paused'],
  skipped: ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'paused', 'cancelled'],
  stopped_hard: ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user', 'paused', 'skipped', 'cancelled'],      // paused: 사람이 방해금지 기록에서 「이어서 진행」, skipped: 허용하지 않고 뺌, cancelled: 같은 제목의 새 목표로 대체
};
export const RUN_TRANSITIONS = Object.freeze(Object.fromEntries(Object.entries(TABLE).map(([from, to]) => [from, Object.freeze(to)])));

// 다시 일하는 상태로 들어가면 임시 완료 표시는 낡은 것이 된다(일시정지·막힘·결정 대기로 가는 전이는 표시를 유지한다: 프로젝트 재개가 확인 대기로 되돌린다).
const REOPENS = new Set(['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring']);
export const unlistedTransitions = new Set();
// 표에 있어도 운영에서 정말 타는지 확인할 전이(D41: 시험이 만든 상태에서 나온 것으로 보이는 전이). 타면 기록만 남긴다.
const WATCH = new Set(['ready→completed', 'paused→completed', 'ready→awaiting_user', 'blocked→waiting_result', 'blocked→waiting_review', 'awaiting_user→monitoring', 'paused→limit_reached', 'awaiting_user→limit_reached']);
let observer = null;
// 표에 없거나 확인 대상인 전이가 일어날 때 부르는 관측 함수({ runId, from, to, listed })를 정한다(엔진이 저장소에 기록한다). 다른 엔진이 정한 것은 지우지 않는다.
export function setTransitionObserver(fn, owner = null) { if (fn || !owner || observer?.owner === owner) observer = fn ? Object.assign(fn, { owner }) : null; }
// 사용자를 기다리는 상태(결과 확인·결정·접근 카드 대기, 막힘)에 머문 시간은 목표의 시간 한도에 세지 않는다(사용자 결정 2026-11-26: 진행도 토큰 소모도 없다).
// 들어갈 때 `waitSince`를 열고 나올 때 `userWaitMs`에 더한다. 시각은 엔진의 시계(없으면 Date.now)로 읽는다.
export const USER_WAIT_STATES = new Set(['awaiting_user', 'blocked']);
let clock = null;
export function setTransitionClock(fn, owner = null) { if (fn || !owner || clock?.owner === owner) clock = fn ? Object.assign(() => fn(), { owner }) : null; }
function trackUserWait(run, from, to) {
  if (run.startedAt == null) return;
  const was = USER_WAIT_STATES.has(from), will = USER_WAIT_STATES.has(to), now = clock ? clock() : Date.now();
  if (!was && will && !run.pausedAt && run.waitSince == null) run.waitSince = now;
  else if (was && !will && run.waitSince != null) { run.userWaitMs = (run.userWaitMs || 0) + Math.max(0, (run.pausedAt ?? now) - run.waitSince);run.waitSince = null; }      // 멈춘 구간은 pausedMs가 이미 뺀다
}
const key = (from, to) => `${from ?? '*'}→${to}`;
// 같은 폴더의 다른 목표를 기다린 구간(folderWaitSince~)을 닫고 대기 표시를 지운다. 목표 상태가 바뀌면(사용자 대기·멈춤·종료) 폴더 대기는 끝난 것이다.
export function closeFolderWait(run, now) {
  if (run.folderWaitSince != null) run.folderWaitMs = (run.folderWaitMs || 0) + Math.max(0, (run.pausedAt ?? now) - run.folderWaitSince);
  delete run.folderWaitSince;delete run.folderWait;
}

// run.status를 to로 바꾼다. 돌려주는 값: run. 이유(reason)는 호출하는 쪽이 따로 쓴다.
export function transition(run, to) {
  const from = run.status;
  const known = RUN_TRANSITIONS[from ?? '*']?.includes(to) === true || from === to;
  if (process.env.RT_RECORD_TRANSITIONS) { try { appendFileSync(process.env.RT_RECORD_TRANSITIONS, `${key(from, to)}\n`); } catch { /* 기록은 선택이다 */ } }
  if (!known) {
    unlistedTransitions.add(key(from, to));
    if (process.env.RT_STRICT_TRANSITIONS === '1') throw new Error(`목표 상태 전이 표에 없는 전이: ${key(from, to)}`);
  }
  if (observer && (!known || WATCH.has(key(from, to)))) { try { observer({ runId: run.id ?? null, from: from ?? null, to, listed: known }); } catch { /* 관측이 전이를 막지 않는다 */ } }
  if (run.provisionalDone && REOPENS.has(to)) delete run.provisionalDone;      // 결함 55(B): 임시 완료는 사용자 확인 대기 중에만 뜻이 있다. 목표를 다시 일하게 여는 모든 경로(재개·재시도·수정·후속)가 이 한 곳을 지난다
  if (from !== to && run.folderWait !== undefined) closeFolderWait(run, clock ? clock() : Date.now());
  trackUserWait(run, from, to);
  run.status = to;
  return run;
}
