// 방해금지의 시간·횟수 상수 전부. 값을 바꾸려면 여기서만 바꾼다(밀리초는 *_MS, 횟수는 *_LIMIT·*_RETRIES 등).

// ---------- 연결 복구(가드) ----------
export const BACKOFF_MS = Object.freeze([30_000, 120_000, 300_000]);      // 연결 테스트 재시도 대기: 30초·2분·5분
export const HEAL_STEPS = Object.freeze(['retest', 'retest', 'retest', 'reconnect', 'replace']);
export const AFTER_RECONNECT_MS = 60_000;      // 재연결 뒤 다음 확인까지
export const HOUR = 3_600_000;
export const RESTART_EPISODES_PER_HOUR = 12;      // 서버 재시작 모양의 재연결은 연결 실패가 아니라 따로 센다(배포·재시작이 몰려도 쉬지 않게). 이 횟수를 넘으면 폭주로 보고 쉰다
export const EPISODES_PER_HOUR = 3;      // 1시간에 복구 회차·교체가 이 횟수를 넘으면 그 역할의 목표를 건너뛰고 쉰다
export const HEAL_RETESTS = 3;      // 재연결 전에 연결 테스트를 다시 해 보는 횟수(기록 문구의 「n/3」)
export const HEAL_EXEMPT_MS = 30 * 60_000;      // 복구 중인 세션의 목표는 재개 백오프에서 최대 이만큼 면제
export const APPROVAL_STALE_MS = 120_000;      // 방해금지 중 승인 대기로 남은 세션을 되돌리기까지

// ---------- 목표 재개·막힘 ----------
export const BLOCKED_GRACE_MS = 60_000;      // 막힌 뒤 한 번 다시 이어 보기까지
export const ACCESS_WAIT_MS = 30 * 60_000;      // 접근 부족으로 막힌 목표를 루프가 집지 못하면 기다리는 한도
export const RESUME_BACKOFF_MS = Object.freeze([30_000, 120_000, 300_000, 900_000]);      // 재개 실패 백오프(5번째 실패에는 건너뜀)
export const MAX_UNCERTAIN_PER_RUN = 3;      // 한 목표의 불확실 전달 해소 한도
export const HARDWARE_WAIT_MS = 6 * 3_600_000;      // 시간표 대기가 이 시간을 넘으면 그 목표만 건너뜀
export const HW_GAP_MS = 10 * 60_000;      // 틱 사이가 이보다 길면 기다린 시간으로 세지 않음

// ---------- 끝없는 실행 보호 ----------
export const NO_PROGRESS_STREAK = 3;      // 연속 건너뜀·변경 없는 완료가 이만큼이면 쉰다
export const DONE_DISPUTE_LIMIT = 2;      // 리뷰가 「남은 일 없음」에 동의하지 않은 횟수가 이만큼이면 쉰다
export const GIT_TIMEOUT_MS = 20_000;      // 체크포인트의 git 한 번
export const GIT_MAX_BYTES = 4 * 1024 * 1024;
export const SNAPSHOT_MAX_ROWS = 5000;      // 파일 상태 해시가 훑는 최대 항목 수
export const SNAPSHOT_MAX_DEPTH = 6;

// ---------- 읽기 전용 질문의 형식 재요청 ----------
export const RESULT_FORMAT_REPAIRS = 2;      // 목표 결과·리뷰·결정 안내 회신의 형식 수정 요청(최대)
export const ASK_FORMAT_RETRIES = 2;      // 남은 일 확인 등 가드의 JSON 질문
export const LOOP_FORMAT_RETRIES = 2;      // 대신 결정 루프의 질문
export const LOOP_ASK_TIMEOUT_MS = 20 * 60_000;
export const LOOP_ERROR_BACKOFF_MS = [60_000, 300_000, 900_000];      // 처리 중 예외 뒤 1분·5분·15분, 그 뒤에는 건너뜀
export const LOOP_TRANSIENT_GIVE_UP_MS = 7_200_000;      // 적용이 일시적인 이유로 이만큼(2시간) 계속 못 되면 기록하고 사용자 몫으로 넘긴다(결함 6)
export const LOOP_BUSY_RECORD_MS = 600_000;      // 바쁨 대기가 이만큼 이어지면 retry 기록을 한 번 남긴다

// ---------- 결정 기록 ----------
export const RECORD_PAGE = 30;      // 기록 목록 한 쪽
export const RECORD_PAGE_MAX = 100;      // 한 쪽에 요청할 수 있는 최대
export const RECORD_MAX_EVIDENCE = 8;
export const RECORD_MAX_ALTERNATIVES = 5;
