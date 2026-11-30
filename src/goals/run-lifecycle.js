// 목표 생애 판정 한 곳(구조 개선 2번): `status`·`provisionalDone`·`quietMorningWait`·남은 조건의 조합을 이름 있는 값으로 낸다. 순수 함수이고, 옛 판정 식을 그대로 옮겼다(동치 시험이 모든 조합을 비교한다).
// 호출처 표: docs/RUN-LIFECYCLE-CALLSITES.md.
import { active, executionEnded } from './states.js';
import { Fault } from '../core/util.js';
import { quietRunning } from './quiet-v2.js';
import { manualOnlyRemaining } from './quiet-classify.js';
import { notStarted } from '../../public/shared/run-status.js';

// 방해금지 중 남은 조건이 사용자가 직접 정한 확인뿐이라 「아침 확인 대기」로 둔 목표인가, 또는 임시 완료(provisionalDone)한 목표인가.
// 이런 목표는 목표 자리를 차지하지 않는다: 남은 것이 사용자 확인뿐이고 방해금지 루프가 계속 돌아야 하므로(방해금지가 꺼진 뒤에도 다음 목표를 막지 않는다).
export const waitsForMorning = (project, run) => (run.status === 'awaiting_user' && Boolean(run.provisionalDone)) || quietRunning(project) && run.status === 'awaiting_user' && run.quietMorningWait === project.quietMode.generation && manualOnlyRemaining(run);
// 등록만 하고 시작을 요청한 적이 없는 목표. 바로 시작하려고 만든 목표(startRequested: 빠른 시작·대화·계획 승인·자동 진행)는 시작에 실패해 남아도 여기 들지 않는다(아니면 같은 일을 겹쳐 만든다).
export const plannedOnly = run => notStarted(run) && !run.startRequested;
// 목표 자리를 차지하는 목표인가(결함 51·133): 끝나지 않았고, 임시 완료·아침 확인 대기가 아니고, 시작 전에 등록만 해 둔 목표도 아니다.
export const holdsGoalSlot = (project, run) => !executionEnded(run.status) && !waitsForMorning(project, run) && !plannedOnly(run);
// 사용자 확인·결정을 기다리는 열린 목표(임시 완료·아침 확인 표시 없음): 쉬는 방해금지를 깨우는 대상.
// 결함 55(C·A): 「자리를 차지하는 확인 대기 목표」와 「쉼을 깨우는 확인 대기 목표」는 같은 판정이다. 아침 확인 표시가 현재 방해금지 세대와 다르면 표시는 없는 것으로 본다(지우는 쓰기는 하지 않는다).
export const awaitsUserNow = (project, run) => run.status === 'awaiting_user' && !waitsForMorning(project, run);

// 사용자 확인을 기다리는 동안은 시간이 흐르지 않고 재시작·서버 정지에도 일시정지로 옮기지 않는다(의도된 차이: 기다리는 것은 사람이다).
// 재시작·정지 때 일시정지로 옮길 수 있는 목표.
export const pausableOnRestart = run => active.has(run.status) && run.status !== 'awaiting_user';
// 시간 상한(maxMinutes)을 재는 목표(일시정지 중인 pausing 포함, 사용자 확인 대기는 제외).
export const timeLimited = run => (active.has(run.status) || run.status === 'pausing') && run.status !== 'awaiting_user';

// 사람이 멈춘 것은 사람만 푼다(2026-11-30 배포 전 리뷰: 막힘이던 목표·따로 멈춘 목표를 방해금지 재개가 다시 시작해 일시정지 중에 파일을 썼다). 자동 진행·방해금지·대화 지시·재시작 복구가 목표를 시작하거나 이어 가기 전에는 아래 판정을 묻는다.
// 프로젝트를 일시정지한 동안에는 어떤 목표도 저절로 시작하지 않는다.
export const autoStartHeld = project => Boolean(project?.userPause);
// 프로젝트 일시정지 중이고, 이 목표는 멈추기 전부터 있었으며 사람이 그 뒤에 직접 시작하지 않았다: 요청을 보내지 않는다. 멈춘 뒤 사람이 새로 만든 목표는 보낸다.
export const heldByProjectPause = (project, run) => autoStartHeld(project) && run.pauseOverride !== project.userPause.id && !((run.createdAt || 0) > project.userPause.at);
// 사용자가 이 목표 하나를 「일시정지」했고 아직 재개하지 않았다.
export const pausedByUser = run => run.status === 'paused' && run.pauseLog?.at(-1)?.by === 'user' && !run.pauseLog.at(-1).resumedAt;
// 사람이 아닌 쪽이 이 목표를 다시 시작해도 되는가.
export const canAutoResume = (project, run) => !run.projectPause && !pausedByUser(run) && !heldByProjectPause(project, run);
// 풀릴 때까지 기다려야 하는 지시의 오류. waits: 무엇을 기다리는지('user-pause'·'goal-pause'·'prior-goal') — 만료 여부는 화면 문구가 아니라 이 값으로 정한다.
export const heldFault = (message, waits) => Object.assign(new Fault(message, 409), { transient: true, waits });

export function lifecycleOf(project, run) {
  const ended = executionEnded(run.status), morning = waitsForMorning(project, run), provisional = run.status === 'awaiting_user' && Boolean(run.provisionalDone);
  return {
    status: run.status, ended, provisional, waitsForMorning: morning, holdsSlot: holdsGoalSlot(project, run),
    needsUser: run.status === 'awaiting_user', awaitsUserNow: awaitsUserNow(project, run), pausableOnRestart: pausableOnRestart(run), timeLimited: timeLimited(run),
    phase: ended ? 'ended' : provisional ? 'provisional_done' : morning ? 'morning_wait' : run.status
  };
}
