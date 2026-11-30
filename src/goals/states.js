// 목표 실행 상태 묶음. 엔진과 기능별 모듈이 같은 집합을 쓴다.
export const active = new Set(['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user']);
// skipped·stopped_hard(방해금지 v2): 사람이 이어서 진행하기 전까지 끝난 것으로 본다(에이전트·공유 하드웨어를 붙들지 않고 자동 진행이 다음 목표로 넘어간다). 재개는 기록의 「이어서 진행」이 paused로 되돌려 일반 경로를 탄다.
export const terminal = new Set(['completed', 'cancelled', 'limit_reached', 'skipped', 'stopped_hard']);
// 이 목표가 하드웨어 예약·계획 단계를 거치는가. requiresReservation은 "실행 경로"라는 뜻으로도 쓰이므로(총괄 운영 문구·작업을 받는 세션)
// 공유 하드웨어가 없어 계획을 건너뛴 목표는 그 값을 그대로 두고 reservationSkipped만 켠다. 예약·계획 단계는 모두 이 함수를 본다.
export const reserving = run => run.requiresReservation === true && run.reservationSkipped !== true;
// 프로젝트 일시정지는 이미 시작한 작업은 끝내되 새 작업은 시작하지 않는다.
export const live = new Set([...active, 'pausing']);
// 전달이 실패한 단계를 가르는 값(이벤트 worker.error의 stage와 화면의 원인 표시가 같은 말을 쓴다).
// beforeSend: 요청이 모델에 가지 않았다(전달 상태 not_sent). uncertain: 보냈는지 알 수 없다(uncertain, 자동 재전송 안 함). verification: 회신은 왔고 검증 단계가 실패했다.
export const FAILURE_STAGE = Object.freeze({ beforeSend: 'before-send', uncertain: 'uncertain', verification: 'verification' });
export const DELIVERY_STATUS = Object.freeze({ notSent: 'not_sent', uncertain: 'uncertain' });

// Execution can end while resumable ownership remains. Keep terminal as the compatibility set.
export const executionEnded = status => terminal.has(status);
export const referencesReleased = status => status === 'completed' || status === 'cancelled';
// Quick assignment and editing historically release limit_reached; removal/reallocation do not.
export const quickAssignmentReleased = status => executionEnded(status);
export const editingReleased = status => executionEnded(status);
