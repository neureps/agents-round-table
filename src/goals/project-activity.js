// 「프로젝트가 지금 무엇을 하는 중인가」 판정 한 곳. 호출처마다 보는 작업의 범위가 달라(REFACTOR-PLAN D35) 범위를 이름으로 구분해 둔다.
// 진행 중 작업 등록부는 core/runtime.js가 만든다.
const startsWith = (set, projectId) => [...set].some(key => key.startsWith(`${projectId}:`));

export const hasIntakeRound = (engine, projectId) => engine.intakeJobs.has(projectId);            // 접수 회차 요청
export const hasCandidateRequest = (engine, projectId) => engine.intakeCandidateJobs.has(projectId);   // 첫 목표 후보 요청
export const hasSuggestRequest = (engine, projectId) => engine.intakeSuggestJobs.has(projectId);       // 질문 제안 요청
export const hasAutoAsk = (engine, projectId) => engine.autoRunning.has(projectId);                    // 자동 진행의 다음 일 확인
export const hasStartingGoal = (engine, projectId) => startsWith(engine.intakeStartingGoals, projectId); // 첫 목표를 만드는 중인 후보
export const hasStartSlot = (engine, projectId) => engine.startSlots.projects.has(projectId);           // 목표 시작 자리를 잡은 중
export const hasModelCall = (engine, projectId) => [...engine.running.values()].some(job => job.projectId === projectId);

// 프로젝트의 총괄에게 접수·제안·다음 목표 확인을 하는 중인가(대화·세션 사용량 확인이 쓴다).
export const isPreparing = (engine, projectId) => hasIntakeRound(engine, projectId) || hasCandidateRequest(engine, projectId) || hasSuggestRequest(engine, projectId) || hasAutoAsk(engine, projectId);
// 위에 더해 목표를 만드는 중인 후보까지(역할 바꾸기가 설정이 안정적인지 볼 때).
export const isPreparingOrStarting = (engine, projectId) => isPreparing(engine, projectId) || hasStartingGoal(engine, projectId);
