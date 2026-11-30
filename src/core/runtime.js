// Engine이 실행 중에 쓰는 메모리 상태 전부(진행 중 작업 등록부, 잠금, 임시 표시). 생성자에서 한 번 만들고, 모듈 안에서 `??=`로 늦게 만들지 않는다.
// 영속 데이터(store)와 달리 프로세스가 끝나면 사라지고, 시작할 때 복구 절차가 다시 채운다.
import { secret } from './util.js';

export function createRuntime() {
  return {
    // 진행 중 작업 등록부(프로젝트 ID 또는 `프로젝트:항목` 키로 찾는다)
    intakeJobs: new Map(),            // 접수 회차 요청
    intakeSuggestJobs: new Map(),     // 질문 제안 요청
    intakeCandidateJobs: new Map(),   // 첫 목표 후보 요청(옛 이름 intakeGoalsJobs)
    intakeStartingGoals: new Set(),   // 첫 목표를 만드는 중인 후보 `프로젝트:순번`(옛 이름 intakeGoalJobs)
    intakeConfirming: new Set(),
    intakeRebinding: new Set(),
    roleJobs: new Map(),
    autoRunning: new Set(),
    quickFlights: new Map(),
    detectFlights: new Map(),
    quietLoopJobs: new Map(),
    quietGuardJobs: new Map(),
    quietJobControllers: new Map(),
    quietLoopApplying: new Set(),
    chatActionsApplying: new Set(),      // 지금 적용하는 중인 대화 지시(행 id): 그동안의 취소는 받지 않는다
    reopenJobs: new Set(),      // 거절로 다시 여는 임시 완료 목표(진행 중인 실행 id)
    quietBusySince: new Map(),
    quietDesiredAt: new Map(),      // 5번 dry-run: 프로젝트별 마지막 비교 시각·마지막 차이(같은 차이는 한 번만 기록)
    quietDesiredSeen: new Map(),
    decisionsMemo: null,      // 한 tick 안에서 결정 목록을 한 번만 만든다(collectDecisionsShared)
    quietDesiredCount: new Map(),      // 5번 dry-run 비교 횟수(차이 없음 포함)와 마지막 요약 시각
    quietApprovalSeen: new Map(),
    // 잠금·순서 보장
    grantLocks: new Map(),
    attachLocks: new Map(),
    decisionChains: new Map(),
    startSlots: { projects: new Map(), folders: new Map() },
    // 임시 표시·캐시
    attachHits: { link: [], public: [] },
    approvalTokens: new Map(),
    decisionPending: new Set(),
    decisionDeleting: new Set(),
    readmePending: new Set(),
    planCache: new Map(),
    streamState: new Map(),
    progressStates: new Map(),      // 전달마다 「지금 하는 일」(스트림 항목에서 만든 표시용)
    folderSalt: secret()
  };
}
