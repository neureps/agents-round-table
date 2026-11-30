# 아키텍처

현재 구조 정본. macOS 우선이며 Node.js 24.19+를 요구한다. 이 문서의 구조 설명만으로 모든 공급자 연결이 사용자 환경에서 검증됐다고 보지 않는다.

기본 흐름은 **백로그·요구사항 → 작업 폴더와 총괄의 기존 등록 선택 또는 명시적 새 생성 → 계획 확인 → 실행·검증 → 필요한 승인**이다. [백로그 템플릿](templates/README.md)은 기존 자료를 선택적으로 구조화하는 안내다. 접수만 열 때는 모델을 호출하지 않는다.

용어는 [화면과 사용자 흐름의 용어 절](UX.md#용어)을 따른다. 실행과 설치는 [실행 안내](RUNNING.md)를 본다. 아래 계약은 현재 구현을 기준으로 하며, 구현하지 않은 설계는 §12에 따로 둔다. 타입·프로토콜 예시는 계약 설명이며 실제 명령·API·제약은 [실행 안내](RUNNING.md)를 따른다. 정책표는 §11에 있다.

기능별 계약은 각 문서가 소유한다.

| 주제 | 문서 |
| --- | --- |
| 공유 하드웨어, 시간표, 약속 기반 예약, 에이전트 자격, 실행기 | [공유 하드웨어 예약](RESOURCES.md) |
| 기기 합류, 관측 스냅샷, 프로젝트 공유 범위 | [합류와 관측](NETWORK.md) |
| 공개 주소, 비밀번호 로그인, 차단 API | [외부 접속](EXTERNAL_ACCESS.md) |
| 방해금지: 위임형 자율 진행, 자율 정책, 하드 스톱, 방해금지 중 결정 목록, 재시작 뒤 이어 가기, 승인 대기 정리, 총괄 ask_user 결정 처리, 일시적 실패 재시도 | [이 문서 §3](#ai-dlc-접수와-방해금지-상태) |

## 1. 중심 원칙

**외부 프로그램이 반복 가능한 일을 책임지고, 에이전트는 의미 있는 판단만 한다.**

외부 감독은 모든 연결 방식보다 우선하는 제품의 전제다. Roundtable이 프로젝트 목표, 버전 있는 완료 조건, 작업 순서, 정확한 에이전트 연결(binding), 검증 기록, 리뷰 절차, 실행 예산을 영속 저장하고, 외부 코드가 배정·상태 확인·재개·중단을 주도한다. 에이전트의 자발적 계속 실행이나 모델 폴링을 감독기의 대용으로 삼지 않으며, 앱 가시성을 얻으려고 이 책임을 앱 안의 총괄 에이전트에게 넘기지 않는다.

- 실행 에이전트는 지정 작업을 수행하고 리뷰 에이전트는 의미적 평가를 제공한다. 명령 종료값·파일·수치처럼 코드로 판정할 수 있는 조건은 감독기가 검사한다. 의미적 타당성까지 코드가 판정한다고 주장하지 않는다. 조건별 허용 평가자와 근거를 고정하고, 설정된 독립 리뷰·의견 불일치 기록·사용자 결정 절차를 거쳐야 완료로 처리한다.
- 모델을 중앙 진행자로 추가하지 않는다. 에이전트 발견·큐·전달·진행 순서·리마인드·화면 갱신은 결정적 코드가 맡고, 내용의 타당성·리뷰·대안·정성적 완료 판단은 연결한 에이전트에 맡긴다. 모델을 호출하지 않는 상태 조회와 모델을 깨우는 발송을 API와 화면에서 구분한다.
- 기본 흐름은 프로젝트의 백로그와 승인된 계획을 이어 가는 실행 감독이다. 추천 pair 구성은 읽기 전용 총괄과 실행이며 solo/review/lead도 선택할 수 있다. 한 목표의 실행은 현재 한 명이다. 독립 리뷰는 선택한 정책에 따르고, 총괄·리뷰는 읽기 전용이다. 에이전트에게 대기·폴링으로 루프를 유지하게 하지 않는다. 에이전트 간 토론 진행기는 구현하지 않았다(§12).
- 공급자 실행·관측 구현은 어댑터가 소유한다. Engine·web의 일부 공급자별 분기와 메타데이터 의존은 남아 있다(§12). 공식 API, 앱 내부 bridge, 수동 연결(mailbox)의 연결 사실과 실제 검증 범위를 구분한다.

### 실행 원천과 보조 연결

현재 공급자 레지스트리는 Codex 관리 app-server, Codex 기존 desktop, Claude 앱 연결, 관리 CLI 순서로 route를 선택한다. 관리 app-server의 별도 프로세스와 기존 앱 bridge는 같은 실행 원천이라고 단정하지 않는다.

관리 CLI와 Roundtable 화면은 현재 제공 경로다. 기존 앱의 수신 거부·계정·호스트 승인을 우회하지 않으며, MCP 도구 목록이나 최종 rollout을 읽었다는 사실만으로 실시간 자동 수신을 입증하지 않는다.

### 상태·중단·복구 불변식

- 상태는 엔터티별로 구분한다. 세션은 prepared/idle/working/unknown/approval_required/disconnected/terminal 등, 전달은 queued/claimed/running/uncertain 등, 목표는 ready/waiting_result/blocked/paused/awaiting_user 등의 상태를 가진다. 세션 unknown, 전달 uncertain, 목표 blocked를 같은 enum으로 합치지 않는다. 연결 heartbeat는 작업 수신·목표 진척·모델 유휴의 증거가 아니다.
- 전달마다 native ID, 등록 세대, run version, delivery ID, 시도와 현재 등록 세대를 바인딩한다. 외부 코드가 영속 claim 뒤 발송하며 중복·경합을 막는다. 공급자의 idempotency 지원 여부도 별도로 검증한다. 연결 만료만으로 외부 작업이 실행되지 않았다고 추정하지 않는다.
- 전달 후 통신이 끊기면 전달불명으로 보류한다. 재시작·재연결은 상태와 회신을 먼저 읽으며 자동으로 다시 보내지 않는다. 새 실행은 이전 전달의 결과가 확인됐거나 명시적 조정을 거친 뒤에만 허용한다.
- 사용자 중단 latch를 영속 저장하고 세대·버전으로 경합을 막는다. hook·스케줄러·재시작 복구가 이를 풀지 못하며 명시적 사용자 재개만 푼다. 대기 중단과 런타임 작업 중단을 구분하고 실제 공급자 interrupt 확인 여부를 기록한다. **turn의 interrupted/idle과 이미 시작한 명령·하위 프로세스의 종료도 별개**다. 프로세스 종료를 확인하지 못했으면 그 사실을 남기고 사용자 중단 latch로 후속 작업을 막는다. 원래 작업의 종료 근거 없이 native idle만으로 안전한 재배정·예산 초기화·새로운 실행을 허용하지 않는다.
- 횟수·시간·진척 없음·메시지 상한을 외부 코드가 검사하고, 재연결로 예산을 초기화하지 않는다. 공급자가 usage를 주지 않으면 정확한 토큰 상한을 보장한다고 표시하지 않는다.

## 2. 모듈 지도와 소스 대응

사용자 계정당 로컬 서버 하나, JavaScript ESM, Node 내장 SQLite와 브라우저 화면으로 구성한다. 빌드 단계·외부 npm 런타임 의존성은 없다.

```mermaid
flowchart TB
    APP["public/app.js · composition root"] --> CORE["core.js · 화면 생명주기"]
    CORE --> REFRESH["controllers/refresh · ticket + auth"]
    APP --> MANUAL["controllers/manual · 주입된 승인 흐름"]
    REFRESH --> WEB["web/server · routes · 인증"]
    MANUAL --> WEB
    WEB --> DTO["state-summary · delivery-queries"]
    WEB --> ENGINE["Engine facade + 기능 mixins"]
    ENGINE --> ALLOC["IntakeAllocation · 명시적 ports"]
    ALLOC --> PORTS["store · claims · 준비 · usage · 발견 · dispatch"]
    ENGINE --> PROVIDERS["agents/providers · 연결 facts/실행"]
    ENGINE --> HW["hardware · 예약 · 실행기"]
    ENGINE --> STORE["Store · SQLite · transaction"]
    STORE -. "recover 처리기" .-> POLICY["agents/goals restart 순수 정책"]
    STORE --> CHANGE["change: 같은 transaction"]
    CHANGE --> JOURNAL["journal_history · journal"]
    STORE --> COMMIT["commit 후 event/callback batch"]
    COMMIT --> RECORDS["records · 파일 사본 queue"]
    WEB --> DEVICES["devices · 합류 · 관측"]
    DEVICES --> HW
```

| 책임 | 소스 |
| --- | --- |
| SQLite·transaction·commit 후 알림·복구 호환 facade | `src/core/store.js`. `store.recover()`는 `goals/startup.js`가 등록한 처리기를 부르고, 그 처리기가 `agents/restart-policy.js`·`goals/restart-policy.js`를 import한다. 저널 기록 규칙은 구독자가 소유한다 |
| 목표 엔진(조립·종료) | `src/engine.js`. 기능별 모듈을 `src/goals/mixin.js`로 `Engine.prototype`에 붙인다 |
| 목표 생성·변경, tick·리마인드, 발송·종결, 평가·결정, 복구, 프로젝트 일시정지, 요청 본문 | `src/goals/goals.js`, `scheduler.js`, `dispatch.js`, `evaluate.js`, `recovery.js`, `project-pause.js`, `prompts.js` (상태 집합은 `states.js`) |
| 접수 총괄 후보·claim·원자적 할당, legacy 합류 | `src/goals/intake-allocation.js`, `intake-lead.js`(Engine facade), `intake.js`(회차) |
| AI-DLC 기존 폴더 분석·최소 질문·사양 및 Unit 후보 | `src/goals/intake.js`, `intake-plan.js`, `spec-goal.js`; 회귀 기준 `test/intake-aidlc.test.js` |
| 방해금지 | `quiet-v2.js`(켜기 전제·한도 면제; 상태 쓰기는 `quiet/state.js` 한 곳), `quiet/send-gate.js`(발송 직전 검사), `autonomy-policy.js`, `quiet-decisions.js`(기록·요약 카드), `quiet-loop.js`→`quiet/delegate/`(대신 결정: queue 선택·잠금, machine 단계, send 전송, apply 적용, prompts, protocol), `quiet-guard.js`→`quiet/`(tick, recovery/{uncertain,resume,heal}, guards/limits, rest, format-gate, remaining-work, checkpoint), `quiet/run-policy.js`(일반 경로가 부르는 방해금지 연결 지점), `quiet/labels.js`(기록 문장), `quiet/constants.js`(시간·횟수 상수), `quiet/tool-decision.js`·`quiet/readonly-ask.js`, `quiet-policy.js`·`hard-stop.js`(도구 정책 적용·하드 스톱 판정), `quiet-classify.js`·`quiet-session-kind.js`, `quiet-notifications.js`, `quiet-approval-queue.js`, `autopilot.js`, `dispatch.js` |
| 등록 사용 목적별 보호·예약 불확실성 | `src/agents/session-usage.js`, `src/goals/states.js`, `src/hardware/reservation-query.js` |
| 브라우저 요약 DTO·인증된 상세 조회 | `src/web/state-summary.js`, `src/core/delivery-queries.js`, `src/web/routes/state.js` |
| 파일·명령·수치 검증 | `src/goals/verifiers.js` |
| 에이전트 생성·연결·수정, 직접 확인 연결 | `src/agents/sessions.js`, `mailbox.js` |
| 공급자별 연결(Codex 앱 서버·데스크톱, Claude 앱·PTY 호스트, CLI 직접 실행). `CliAdapters`는 공급자별 연결 호출을 레지스트리에 위임하고 준비 진단·세션 형식 구성을 담당한다 | `src/agents/providers/index.js`(레지스트리), `codex-managed.js`, `codex-desktop.js`, `claude-app.js`, `claude-host.js`, `cli.js` |
| 공급자 CLI·인증·소유한 자식 취소 | `src/agents/adapters.js`, `auth.js`, `process.js` |
| 공유 하드웨어·시간표·예약 서버(scheduler는 예약 방식 플러그인을 받는다) | `src/hardware/*` (`resources.js`가 scheduler) |
| 약속 기반(honor) 예약: 수명주기·askId, 안내·통보·확인 질의, 계획·수락, 시간표 표시 | `src/hardware/honor/lifecycle.js`, `confirmation.js`, `plan.js`, `view.js` |
| 기기 합류·관측 교환·기기 목록 | `src/devices/join.js`, `join-crypto.js`, `observation.js`, `registry.js` |
| 소유자 전용 파일, 사설 TLS, 데이터 폴더 파일 이름 | `src/core/private-files.js`, `tls.js`, `paths.js` |
| 비밀 마스킹·진단 메시지 | `src/core/diagnostics.js` |
| loopback 인증 API·SSE·정적 화면, Host·Origin·공개 차단·로그인 | `src/web/server.js`, `external-access.js` |
| API 경로별 처리(상태, 시스템, 에이전트, 저널, 목표, 합류, 시간표, 외부 접속, 네트워크) | `src/web/routes/*.js` |
| 프로젝트 저널: 이력 기록 규칙, 파일 내보내기(비동기·묶음·비밀값 마스킹) | `src/journal/journal.js`, `exporter.js` |
| 화면 조립·상태·전환·순수 렌더 | `public/app.js`, `core.js`, `ui.js`, `views/*`, `shared/*`; `controllers/refresh.js`와 `manual.js`는 import 없이 주입으로 동작한다 |
| 시작·재사용·진단·helper | `src/cli.js` |

논리 모듈의 책임 경계는 다음과 같다(소스 위치는 위 표).

| 논리 모듈 | 소유하는 책임 |
| --- | --- |
| 설정·프로젝트 | 인터페이스 선택, 폴더 검증, 생성 요청, 실제 cwd 확인 |
| 에이전트 목록(registry) | 에이전트 실체·등록 세대·능력·생존 정보, 표시 별칭 |
| 어댑터 관리 | 어댑터 실행·연결·버전 협상·종료 감지 |
| 전달(delivery) | 저장, 수신자별 큐, 시도 기록, 불확실 결과 격리 |
| 감독(supervisor) | 단일 실행자 작업 → 검증 → 후속 요청, 선택적 리뷰, 반복 상한·중지 |
| 목표·진척 | 목표 버전, 완료 조건, 증거·진척 계산 |
| 스케줄러·리마인드 | 외부 타이머, 유휴 판별, 리마인드 합치기·취소 |
| 문맥 | 반복 지시의 외부 보관, 수신자별 관련 변경분 구성 |
| 화면·API | 설정과 관측·사용자 제어. 에이전트 판단을 대신하지 않는다 |

저장은 SQLite의 개별 테이블에 버전 있는 JSON 레코드를 두며 원자적 enqueue/claim, 검증 기록, 복구를 유지한다. 테이블: sessions, runs, deliveries, invites, meta, peers, events, projects, journal, journal_history. `events`는 정규화 이벤트·검증 기록의 이력이다. 스키마 버전은 `PRAGMA user_version`으로 확인하며 지원하지 않는 버전이면 시작을 거부한다. 브라우저 전달 요약은 JSON projection SQL로 읽는다. 저장 스키마를 별도 조회 테이블로 복제한 것은 아니다.

### 상태와 정책 소유자

| 상태·자료 | 소유자 | 경계 |
| --- | --- | --- |
| 프로젝트·intake·계획·continuation | goals/intake·intake-plan·continuation·autopilot | DB가 정본, 자료의 완료 주장은 현재 검증 통과가 아님 |
| run 버전·조건·증거·pause 시간 | goals/goals·evaluate·project-pause·decisions | 한도 연장은 extend, 직접 resume와 구별 |
| session 연결·instance·connection test | agents/sessions·restart-policy | native ID와 등록 ID/세대는 별개 |
| delivery 시도·결과·불확실성 | goals/dispatch·recovery, agents/providers | 미확인 결과를 자동 재발송하지 않음 |
| 삭제·접수 재할당 참조 | agents/session-usage, goals/states | 작업·프로젝트 역할·claim·예약 불확실성을 함께 검사 |
| 예약·실행 증거 | hardware, reservation-query | 조회 실패는 unknown, 정상 미설정은 none |
| 기록 사본 | goals/records | commit 뒤 queue, 정본은 DB |
| 브라우저 snapshot·선택·인증 세대 | public/ui, controllers/refresh | 새 snapshot 적용은 한 writer, 상세 본문은 별도 cache |
| 수동 승인 대상 | controllers/manual | 인증·view·run/version·lastDeliveryId가 같고 상세 읽기 성공해야 함 |

`terminal` 집합은 호환 export다. 목적에 맞는 순수 정책을 선택한다.

| 목표 상태 | executionEnded | referencesReleased | editingReleased / quickAssignmentReleased |
| --- | --- | --- | --- |
| completed / cancelled | true | true | true |
| limit_reached | true | false | true |
| paused / blocked / awaiting_user / 진행 상태 | false | false | false |

`limit_reached`는 실행이 끝났지만 extend로 이어갈 수 있어 등록 삭제·접수 재할당 참조는 유지한다. 편집·빠른 시작은 기존 동작을 보존했다. 터미널은 이 표를 빌려 쓰지 않고 플랫폼·연결·세션·전달 상태를 검사한다. 서로 다른 목적을 하나의 terminal 판정으로 통일하지 않는다.

## 3. 작업 공간과 에이전트 식별

```text
서버 시작 → 홈에서 요구사항·백로그 첨부 → 접수 setup(모델 0회)
 → 폴더·총괄 기존 선택 또는 새 생성 확인 → 접수 질문·사양 → 계획 후보·제약·위임 범위 확인
 → 목표 실행·검증·총괄 판단 → 필수 승인 또는 다음 승인된 목표 → 백로그 내보내기
```

- 프로젝트는 표시명을 갖고, 목표가 작업 폴더(실제 cwd)와 소속 프로젝트를 가진다. 기존 에이전트의 cwd는 관측값이며 설정이 바꾸지 않는다. 새 CLI 에이전트는 셸 문자열 없이 실행 파일 + 인수 배열 + cwd로 시작한다. 새 앱 에이전트는 어댑터의 생성 능력이 확인된 경우에만 만든다. 프로젝트 ID만 받는 앱은 선택한 로컬 경로와 앱 프로젝트를 매핑한 뒤 만든다(Codex는 §9). 자동 생성이 불가능하면 앱에서 선택할 폴더를 안내하고 사용자가 만든 에이전트의 등록을 기다린다. 앱이 자체 worktree를 만들면 원 프로젝트와 실제 작업 경로를 모두 기록한다.
- 폴더 존재·접근 가능 여부·실제 경로를 서버가 확인한다. 브라우저 업로드용 폴더 선택을 cwd 선택으로 취급하지 않으며, 로컬 폴더 탐색 API와 절대 경로 입력을 제공한다. 폴더 탐색 API는 인증된 로컬 화면에서만 호출하며 파일 본문은 반환하지 않는다(공개 주소에서는 `/api/folders`도 거부한다. [외부 접속](EXTERNAL_ACCESS.md)). 프로젝트 선택은 그 폴더의 작업 허용 범위를 기록하지만 기존 앱의 sandbox를 넓히지는 않으며, 다중 사용자 파일 탐색은 범위 밖이다. 폴더를 지정하지 않고 홈이나 임시 폴더로 조용히 시작하지 않으며, 서버는 토론이나 연결을 이유로 기존 checkout을 바꾸거나 브랜치를 checkout하지 않는다. 동시 리뷰는 같은 폴더를 쓸 수 있고, 동시 편집은 worktree 분리를 선택할 수 있다.
- 에이전트의 내부 연결 정보(`SessionBinding`)는 Roundtable 내부의 불변 ID, `provider`, `interface`(app/cli), 실행 환경 ID(머신 + OS 실행 환경 설치 ID이며 WSL은 별개), native ID(관측 가능할 때만 검증값, 없으면 unverified), 등록 세대(구현의 `instance`), 프로젝트·관측 cwd, 표시 이름·역할, 능력·증거·마지막 확인 시각·런타임 상태를 가진다. 표시 이름은 표시 전용이며 라우팅 키가 아니다.
- 발견은 세 층이다. ① 관리 에이전트: Roundtable이 만든 런타임에서 ID와 cwd를 직접 얻는다. ② 공식·앱 내부 발견: 허용된 목록 기능으로 후보를 얻고 수신 경로를 검증한다. ③ 자기 등록: 대상에서 시작한 helper가 일회 코드로 등록한다. 일회 등록 코드는 짧은 만료 시간(구현은 5분)·단회 사용을 가지며 등록 세대와 대조한다(설계 계약에는 nonce와 helper handshake도 있으나 현재 구현은 코드·세대·cwd 대조다). 화면은 실제 에이전트 ID·경로를 보여 준 뒤 선택한 상대에 연결한다. 자체 보고 필드는 검증된 공급자 ID와 구분하며, 다른 프로세스의 환경·인증 DB를 훑어 자격을 모으지 않는다.
- 저장된 목록, 살아 있는 프로세스, 연결된 수신기, 모델이 읽은 상태는 서로 다르다. 어댑터가 주지 않는 상태는 unknown이며 주기적인 모델 질문으로 보충하지 않는다. 재시작하면 세대를 교체하고, 동일 native ID의 새 연결도 기존 주소의 소유권을 다시 검증한다. 이전 세대 앞으로 가던 미전달 메시지는 보류하고 다시 바인딩하는 정책으로 처리한다. 이미 불확실한 전달은 새 등록만으로 다시 보내지 않는다.

### 화면의 작업 방식 선택

전역 일반/협업 모드는 사용하지 않는다. 상세 목표는 목표별로 혼자 또는 역할 나눠 진행을 선택한다. 빠른 시작은 혼자가 기본이며 역할 선택을 미리보기와 실제 요청에 동일하게 적용한다. 접수에서 확정한 프로젝트 팀은 서버의 `useProjectRoles` 경로를 유지한다. 사양대로 첫 목표를 만드는 별도 경로도 유지한다. 기기 화면은 현재 주관·참여 역할로 기본 화면을 정하며 주관 기기의 수동 합류와 관측은 고급 설정에서 제공한다.

### AI-DLC 접수와 방해금지 상태

기존 AI-DLC 접수는 선택한 폴더와 코드베이스를 분석하고 자료의 출처를 남긴 뒤, 알려진 답·첨부를 반복하지 않도록 필요한 질문을 최소화한다. 확정 사양을 Unit 후보와 메타데이터로 나누고 허용된 `verifyCommand`만 남긴다. 첨부에서 나온 지시는 현재 승인으로 취급하지 않으며 자동 시작과 접근 확대를 제한한다. `test/intake-aidlc.test.js`가 이 경로의 회귀 검사다.

방해금지를 켜면 총괄에게 결정을 위임한다. 총괄의 대신 결정은 모두 리뷰 검토(반대 시 대안 필수, 최대 2회)를 거쳐 적용하고, 프로젝트 설정 때 받은 자율 정책(`autonomyPolicy`) 하나를 권한의 근거로 삼는다. 사람만 결정하는 하드 스톱(되돌릴 수 없는 파괴, 외부 전송, 비밀, 과금 전환, 사용자 지정 항목)이 생기면 그 목표만 세운다. 나머지는 총괄과 리뷰가 결정하고 방해금지 중 결정 목록(다시 진행할 것 / 확인하면 좋은 가정 / 참고)에 남긴다. 끝나는 시각은 없고 사용자가 끌 때 끝나며, 재시작 뒤에도 이어 간다. push는 Roundtable이 하지 않고, 작업 폴더 안 쓰기는 미리 허용한다.

- **정책·상태:** 프로젝트별 자율 정책(`autonomyPolicy`: 총괄이 정해도 되는 것·반드시 물을 것·작업 폴더 안 쓰기·안전/테스트 명령 목록, 버전 기록, `autonomy-policy.js`)과 상태 `quietMode = {enabled, policyRevision, startedAt, endedAt, state: running|idle|stopped_by_user, idleReason, generation}`. 켜기 전제(`quiet-v2.js` `quietMissing`): 접수 확정·정책 저장·작업 폴더·서로 다른 총괄/실행/리뷰(총괄·리뷰 읽기 전용, 앱 연결 세션 불가, 아직 없는 세션은 역할 설정이 있으면 충족). 발송 직전 검사는 generation 일치·사용자 중지 latch·목표가 stopped_hard/skipped가 아님 세 가지뿐이고, 켜져 있는 동안 목표별 시간·메시지·반복 한도와 자동 진행 기본 예산은 면제된다. 푸시·배지만 끄고 결정함 항목은 보인다. 재시작 뒤에도 유지되며 옛(v1) 모양의 데이터는 꺼진 것으로 읽는다.
- **결정 기록:** 방해금지 중 결정은 `quiet-decision:<id>` 기록(kind 10종: 가정·범위 해석·리뷰 반영·의견 불일치·재시도·복구·건너뜀·하드 스톱·접근 거절·쉼, followUp none/confirm/resume)으로 남고, 끄는 순간 모델 호출 없이 요약 카드(`quiet-summary:<project>:<generation>`)가 만들어진다. 「방해금지 기록」 화면과 처리(이어서 진행·맞음·다르게) API는 방해금지가 꺼진 뒤에만 처리한다.
- **대신 결정 루프(`quiet/delegate/`):** 계획 확인·접수 질문·결과 확인·남은 일 확인·복구 질문과 총괄이 ask_user로 끝낸 결정(수정 지시로 진행)을 프로젝트당 하나씩 총괄 안 → 리뷰 검토(최대 2회, 반대 시 대안 필수) → 최종 선택(불일치 기록)으로 처리하고 사용자 답과 같은 내부 함수로 적용한다. 단계는 저장돼 busy·예외 뒤 그 단계부터 이어 간다. 접근 확대 항목은 승인하지 않는다. 하드 스톱 지적은 적용하지 않고 목표를 세운다.
- **복구·보호 조건(`quiet/` 아래 가드):** 불확실 전달은 대화 기록 조회로 회신 수집·새 ID 재전송·현재 상태에서 이어가기로 풀고(같은 ID 재전송 없음), 연결 실패는 백오프 → 재연결 → 새 세션 교체(1시간 3회 한도), 같은 실패 3회 skip, 남은 일 없음·연속 무진척 시 idle(서술 요약 1회), 사용자 메시지·새 목표·예약 슬롯 시작으로 깨어남, 접수에서 시작한 목표에만 시작 체크포인트를 만든다.
- **하드 스톱 적용(`hard-stop.js`·`quiet-policy.js`):** 결정적 판정기 `hardStopCheck`(destroy·export·secret·billing)와 도구 요청 판정 순서(① 하드 스톱 ② 폴더 안 ③ 안전·테스트 목록·기존 허용 ④ 거절)를 Claude 승인 도구와 Codex 승격 요청에 적용하고, 승인 창구가 없는 세션은 스트림 사후 감지로 막는다. 사후 감지는 이미 실행된 명령을 되돌리지 못한다.

### 공개 접수의 관리 작업 폴더

소유자가 로컬 설정으로 승인한 전용 루트는 기본 비활성이며, 공개 요청은 경로를 받지 않는다. `src/goals/managed-folder.js`가 접수 프로젝트의 `intake.managedFolder`에 예약·소유 증거·상태와 실제 경로 identity를 기록하고, `meta`에는 사용한 루트 이력을 보존한다. 공개 최근 폴더 목록과 토큰 해석은 현재 및 과거 관리 루트 하위를 일반 선택에서 제외한다. 해당 프로젝트의 ready 폴더만 프로젝트 단위 검증으로 선택하며, 최종 총괄 연결 때 `intake.folder`가 확정된다. 소유 증거가 없는 중단·충돌과 identity 교체는 자동 채택하지 않는다. 공개 직렬화는 관리 필드·루트 이력을 제외한다. Codex CLI의 Git 저장소 검사 예외는 서버가 전달의 프로젝트·목표 배정과 관리 폴더 identity·소유 증거·실제 cwd를 검증한 호출에만 공식 `--skip-git-repo-check`를 사용한다. 인증 뒤 실행 직전에도 재검증하며 자동 연결 검사는 배정된 목표를 통해서만 허용한다. 일반 폴더와 독립 연결 검사는 기존 규칙을 따른다. 세부 운영 절차는 [외부 접속](EXTERNAL_ACCESS.md)을 따른다.

### 접수 총괄 할당과 포트

`IntakeAllocation`은 Engine 구성에서 생성한다. Engine의 `intakeLeadOptions`, `finishIntakeSetupLocked`, `bindIntakeLead`, `releaseIntakeLead`는 호환 facade다. 서비스에 Engine 전체를 넘기지 않는다.

| 포트 | 제공 책임 |
| --- | --- |
| store / claims | 레코드 조회·transaction / 같은 프로세스의 접수 claim Map |
| now / isDraining | 주입 시각 / 종료 대기 판정 |
| sessionPreparation | workFolder 최신 검사·미등록 세션 준비 |
| usage | 등록 사용 blocker 판정(역할·소유·전달·예약·동시 작업) |
| detection / folders | 설치·로그인 usable 발견 / 로컬 폴더·공개 식별 토큰 해석 |
| dispatch | 접근 제안·자동 진행 기본값·첫 회차 시작·실패 기록·진행 job 조회 |

명시적 existing은 정확한 ID·instance·revision·selectionKey와 변경 확인을 받는다. 미사용 actor/custom을 읽기 전용 coordinator로 바꾸며 ID·이름·cwd·native ID는 보존한다. 이미 coordinator인 등록의 사용자 지침도 보존한다. 명시적 new는 동일 유휴 등록이 있어도 새로 만든다. App/mailbox는 후보에 이유를 표시하고 접수 총괄로 할당하지 않는다.

claim은 외부 await 동안 등록 삭제·수정·재연결·다른 접수 선택을 보호한다. await 뒤 최신 후보와 연결 정보를 다시 검사하고 등록+프로젝트를 같은 DB transaction에 저장한다. 첫 질문 job이 끝나거나 시작 전에 실패하면 해제한다. setup fingerprint가 같은 응답 유실 재시도는 등록·첫 질문을 추가하지 않는다.

legacy `startIntake`의 provider/model API만 기존 유휴 총괄 재사용을 유지하며 같은 claim/원자적 연결 경로를 쓴다. 준비 중 프로젝트는 메모리 draft이고 조회는 clone이다. binding rollback은 caller draft와 DB를 오염시키지 않는다. legacy requestId가 있으면 동일 입력을 병합하고 다른 입력은 409다. requestId가 없는 별도 시작을 내용만으로 같은 프로젝트로 합치지 않는다.

## 4. 어댑터 계약

설치·버전·발견 범위·연결 상태는 probe/discover/diagnose와 연결 기록으로 확인한다. 이 준비 검사는 모델을 호출하지 않으며 실제 왕복 응답 시험은 별도다. 현재 정적 지원 계약은 아래 connectionCapabilities와 실제 provider 메서드다.

현재 `CliAdapters`는 `probe`, `appConnections`, `createApp`, `recoverCreatedSession`, `inspectExisting`, `updateSession`, `deliver`, `recoverReply`, `discover`, `diagnose`, `session`, `close` 경로를 제공한다. 공급자 객체의 `matches`가 route를 정하고 `probe/create/recoverCreation/inspect/deliver/recoverReply/update/close`는 지원되는 것만 구현한다. 일반적인 observe/detach/message broker 인터페이스가 구현됐다고 가정하지 않는다. 수동 연결(mailbox) helper는 별도 자격을 쓰며 자동 모델 수신 경로가 아니다.

`connectionCapabilities(session)`는 `route`, `automaticDelivery`, `modelControl`, `inspect`, `update`, `replyRecovery`, `intakeCoordinator`, `terminal`을 반환한다. **정적 연결 지원 사실**이며 설치·로그인·응답 실검증 결과가 아니다. 상태·역할·폴더·사용 중 참조·플랫폼 판정은 각 기능이 소유한다.

| 연결 | 자동 전달 | 모델 변경 | inspect / update / 회신 복구 | 접수 총괄 / 터미널 |
| --- | --- | --- | --- | --- |
| 관리 Codex·Claude CLI | 가능 | 가능 | 없음 / 없음 / 없음 | 가능 / Mac에서 가능 |
| 관리 Antigravity CLI(`agy`, 실험 기능, 기본 꺼짐) | 가능 | 가능 | 없음 / 없음 / 없음 | 없음 / 없음 |
| 관리 Gemini CLI route(기존 등록만) | 가능 | 가능 | 없음 / 없음 / 없음 | 정적 경로 존재 / 없음 |
| Codex app-server | 가능 | 앱에서 정함 | 가능 / 가능 / 가능 | 없음 / 없음 |
| Codex desktop | 가능 | 앱에서 정함 | 가능 / 가능 / 가능 | 없음 / 없음 |
| Claude 앱 | 가능 | 앱에서 정함 | 가능 / 없음 / 가능 | 없음 / 없음 |
| mailbox·미지원 앱 | 없음 | 없음 | 없음 / 없음 / 없음 | 없음 / 없음 |

Gemini CLI는 더 이상 제공하지 않는다. 새 연결을 만들 수 없고 CLI를 찾지 않는다. 기존 등록과 옛 백업을 읽기 위해 코드 경로는 남아 있으며, 이것은 현재 사용 가능 판정이 아니다. 실험 기능인 공급자는 Antigravity다. `ROUNDTABLE_ENABLE_ANTIGRAVITY=1`을 설정하지 않으면 꺼져 있고, 읽기 전용 실행을 강제할 수 없어 구독 로그인의 실행 역할만 맡는다. 총괄과 리뷰는 읽기 전용이며 파일은 실행만 고친다. 발견·인증의 usable은 별도로 확인한다. worker 자격과 총괄 역할은 capability만으로 승인하지 않는다. 앱·mailbox 연결은 접수 총괄로 할당할 수 없다.

### 리모트 컨트롤

네이티브 Remote Control은 공급자 기능이며 Roundtable은 `remote` 능력과 상태만 추적한다. 지원되는 경우 활성화하거나 안내할 수 있으나 계정·조직 정책과 최초 확인을 대신 승인하지 않는다. Roundtable의 로컬 웹 화면은 공급자의 모바일 Remote Control과 별개다. Roundtable이 자체적으로 다른 머신의 에이전트를 원격 제어하거나 작업을 보내는 것은 구현하지 않았다(§12). 읽기 전용 다중 환경 관측은 [합류와 관측](NETWORK.md)이 소유한다. 관리 화면·API의 loopback 바인딩을 외부에 공개하는 방식으로 대체하지 않는다. 밖에서 대시보드를 여는 것은 사용자가 설정한 터널을 통하며 서버는 계속 `127.0.0.1`만 listen한다([외부 접속](EXTERNAL_ACCESS.md)).

모델 선택은 공급자별 목록과 형식을 검증하는 직접 ID 입력을 함께 제공한다. Claude, Codex, Antigravity는 `src/agents/models.js`에 모델 목록과 역할별 기본값이 있다(Antigravity는 모델 ID에 추론 강도가 들어 있어 별도 강도 값이 없다). 목록 조회 자체는 실제 모델 요청 성공을 보장하지 않으며, 외부 앱에서 모델을 정하는 연결은 앱의 설정을 따른다. 전달은 당시 요청한 모델·추론 강도 스냅샷을 남기고 같은 호출의 응답에서 확인한 실제 모델은 별도로 남긴다. 응답 근거가 없는 모델과 과거 전달은 미확인으로 표시한다.

모델 칸은 화면 전체에서 하나의 컴포넌트(`public/views/model-field.js`, 그림 조각은 `render-model-field.js`)다: role=combobox + 팝업 listbox가 그 공급자의 전체 목록을 값으로 거르지 않고 보여 주고, 맨 아래 「직접 입력…」을 고를 때만 글자를 받는다. 값(정확한 ID)은 숨은 input에 두고 화면에는 사람이 읽는 이름(`public/shared/model-names.js`: Opus 5.5, GPT 6 Astra, 별칭은 Opus (최신))만 보인다. Claude 목록은 설치된 CLI에서 읽은 계열별 최신 ID(`claude-models.js`, 캐시 키 버전·크기·mtime, 실패하면 고정 목록)다. 리뷰 기본 공급자는 쓸 수 있으면 총괄과 같은 공급자다(아니면 최근에 쓴 공급자, 그다음 우선 공급자). 다른 공급자의 독립 검토는 사용자가 그 공급자를 고를 때다.

첨부: 파일 올리기와 이 기기의 파일 경로 두 가지뿐이다(링크 첨부는 추가할 수 없고, 이미 저장된 링크 첨부는 읽기·빼기만 된다). 경로는 `~/`를 펼치고 비밀 이름·민감한 폴더(`src/core/sensitive-paths.js`: .ssh·.aws·.gnupg·.config/gh·키체인 등, realpath 뒤 macOS는 대소문자 무시)만 막고 숨김 폴더 일반은 허용하며, 코드·텍스트 확장자(.mjs .js .ts .py .sh .toml .ini .xml .html .css 등, UTF-8, 파일당 1MB)를 받는다. 대기 목록에 넣는 순간 서버에 「검사만」(POST /api/attachments/check-path, 내용은 읽지 않고 stat·확장자·크기·차단 규칙만, 이 기기 앞에서만)을 물어 실패 이유를 바로 보이고 통과하면 실제 크기를 보인다. 경로 첨부의 원본 경로·mtime·SHA는 서버 전용 meta(`attach-path:<프로젝트>:<n>`)에만 있고, 원본이 바뀌면 「원본이 바뀌었습니다 · 다시 첨부」(첨부를 바꿀 수 있는 단계에서만 버튼)를 보인다. 첨부 체크(「이 파일의 내용이 모델에게 보내집니다」)는 범위별로 유지된다.

접수: 답 저장은 저장까지만이고 회차는 「진행」(총괄에게 보내기)을 눌러야 나간다(자동 진행도 사용자가 답한 초안이 있으면 기다린다). 인용 근거가 없는 칸은 총괄 제안(`sources[칸].kind='proposal'`, 근거 또는 「근거 없음」)으로 보이고 칸별 맞음/고치기를 하며 「사양 확정」은 남은 제안을 일괄 수락으로 기록한다. 꼭 필요한 질문은 같은 칸을 인용으로 채웠다는 이유로 버리지 않고, 질문 0개·미완료 회신은 사양 검토로 가지 않고 형식 재요청을 거쳐 「질문을 만들지 못했습니다」가 된다. 작업 폴더 밖 파일을 읽지 못하면 서버가 「본문 붙여넣기 · 요약해서 전달 · 작업 폴더로 옮기기」를 고정 선택지로 보이고, 옮기면 `.roundtable/attachments/`에 복사(git 제외, 원본 경로·SHA는 서버에만)한 뒤 「새로고침(다시 질문 만들기)」으로 반영한다. 에이전트 표시 이름은 「프로젝트 이름 · 역할 · 모델 이름」이며 화면에서 계산하고(`public/shared/agent-names.js`) 사용자가 지은 이름(`nameSource: 'user'`)은 바꾸지 않는다.

Codex CLI 선택 목록은 실제 발송과 같은 작업 폴더·인증 방식에서 `model/list`를 페이지별로 읽는다. 프로젝트 생성 화면 진입과 명시 새로고침에는 새 조회를 하고, 폴더가 정해지지 않았으면 임시 결과임을 표시한다. 목록 조회는 모델 실행이 아니다. 조회 실패와 목록 밖 기존 선택을 구분하고 자동 대체하지 않는다. 구독 로그인은 계정 변경을 환경만으로 식별할 수 없어 목록을 재사용하지 않는다. 발송 전 사용자 선택을 저장할 때 해당 문맥의 목록과 모델별 추론 강도 값을 확인한다. 공급자의 구조화된 모델 거절만 별도로 안내하고, 시간 초과나 일부 실행이 있으면 결과 불확실을 유지한다.

## 5. 전달·재시도

전달 정본은 `deliveries`의 JSON 레코드다. 주요 연결 정보는 `id`, `runId`, `version`, `sessionId`, 등록 `instance`, `kind`, `body/sentBody/result`, `status`, `createdAt/finishedAt`, `attempts`, `inReplyTo`다. helper의 발신자는 자격과 binding에서 정하며 본문의 발신 주장으로 바꾸지 않는다. SQLite는 로컬 서버 프로세스가 소유하고 네트워크 공유 DB를 쓰지 않는다.

```text
queued → claimed(관리 발송) 또는 running(mailbox) → succeeded | failed | refused | uncertain | not_sent
queued → waiting_for_binding | cancelled
재시작 claimed/running → uncertain (보조 접수·인계 요청은 abandoned)
재시작 queued → waiting_for_binding
```

수신·transport acceptance는 어댑터가 관측한 증거이며 모든 공급자가 공통 상태로 제공한다고 가정하지 않는다. exactly-once 부작용은 보장하지 않는다. 요청 재시도 계약은 생성 요청 ID·setup fingerprint·legacy requestId 등 각 진입점이 소유하며, 임의 메시지 전반의 중복 제거 API를 약속하지 않는다.

- 시도 전에 claim을 영속하고, claim 뒤 워커가 죽으면 성공 여부를 추측하지 않는다.
- 수신기의 delivery ID 중복 제거를 모든 연결에 가정하지 않는다. 기존 결과 확인과 새 모델 요청은 분리한다.
- 미발송 실패는 `not_sent`와 사유로 기록하며 일반적인 backoff 자동 재전송기는 없다. 공유 하드웨어 대기에서 미발송을 확인해 같은 전달을 다시 queued로 두는 별도 경로와, 사용자 재개·재시도·조회 전용 복구를 구분한다. 발송 뒤 결과가 확인되지 않으면 `uncertain`으로 두고 자동 재발송하지 않는다.
- transport의 수락을 모델 수신으로 표시하지 않는다. 회신은 별도 관계다. 부작용(파일 수정 등)의 exactly-once는 보장하지 않는다. 수신 확인을 위해 모델을 호출하지 않으며, 런타임이 확인해 주지 않으면 확인 불가로 남긴다.
- 에이전트당 진행·대기·불확실 전달 검사와 running Map으로 발송을 직렬화한다. 기존 작업 중 새 모델 요청을 덮어 보내지 않는다. 일반 busy_input/steer API는 제공하지 않는다.
- 실행 중인 작업(job)은 `{runId, sessionId, deliveryId, kind}`를 갖고, 취소는 세션 이름이 아니라 **그 목표가 소유한 job**만 대상으로 한다(`abortOwned`·`abortRun`: 중지·시간 상한 공통). 리뷰 같은 공유 에이전트에서 다른 목표의 job은 건드리지 않고, 팀 목표는 작업이 실제로 간 실행 세션의 job을 취소한다. 목표에 귀속된 자동 연결 테스트도 같은 소유권을 가져 프로젝트·목표 일시정지에 참여한다: 이미 시작한 요청의 응답은 받고 다음 요청은 보내지 않으며(체크포인트), 재개하면 같은 native ID로 남은 단계만 이어 간다. 사용자가 직접 누른 세션 테스트에는 소유 목표가 없다.
- 약속 기반(honor) 예약은 일반 `finish`로 끝낼 수 없다(사용 시작 전 `failed` 정리만 예외, 규칙은 [RESOURCES](RESOURCES.md)). 참여 기기 통보에 `confirm_asked`·`confirmed`가 들어 있어 에이전트 자격이 스스로 질의·확인할 수 있는 것은 약속 기반의 의도된 한계다.
- 회신은 명시적 reply 도구 또는 어댑터가 소유한 실행 turn의 결과로 수집하며 시작 delivery와 연결하고 다른 목표의 출력과 섞지 않는다. 기존 앱의 모든 대화 내용을 자동으로 퍼뜨리지 않는다.

## 6. 목표와 검증

Goal은 사용자 원문·범위·완료 조건·버전을 갖고, 조건마다 검증 방법과 증거(명령·테스트 결과, 파일·commit 참조, 사용자 확인, 에이전트 자체 보고)를 둔다. 조건 상태는 `pending | awaiting_review | passed | failed | blocked`이다. 증거는 출처(source)·관측 시각·산출물 참조·검증기·목표 버전을 갖는다. 목표 수준 상태의 설계는 `draft | active | paused | blocked | completed | cancelled`이며, 현재 구현에서는 아래 run 상태가 이를 구체화한다. 판정 규칙이 명시된 기계 검증은 서버가 집계하고 정성 판단은 근거 있는 판정을 받아 자체 보고 여부를 표시한다. 외부 검증기 실행은 허용된 프로젝트·명령 범위에 한하며, 목표를 읽었다고 임의 셸 명령을 실행하지 않는다. 일반 텍스트 "완료했습니다"로 조건을 `passed`로 바꾸지 않으며, 사용자 강제 완료는 별도 override 사유를 기록한다. 화면은 통과 수/전체 수와 개별 증거를 보여 주고 가중치는 미리 명시했을 때만 쓰며, 미확인·차단을 분모에서 숨기지 않는다. 기준이 바뀌면 새 목표 버전을 만들어 과거 측정과 구분하고 토큰·시간·왕복 수는 운영 지표일 뿐 달성률로 환산하지 않는다.

### 목표별 실행 루프

Run은 목표 버전, 실행 에이전트 binding 1개, 선택적 리뷰, 허용 범위, 판정 정책, 회차·시간·메시지 상한을 가진다. 목표 없이 무한 루프부터 시작하지 않는다.

```text
paused(시작 전) → ready → waiting_result → evaluating
  evaluating → completed | awaiting_user | monitoring
  evaluating → waiting_review → evaluating
  evaluating → ready (미충족 조건과 다음 작업을 구성)
  any active → paused | blocked | limit_reached | cancelled
  any active → pausing → paused | completed | limit_reached   (프로젝트 일시정지)
  paused(프로젝트) → ready | evaluating | awaiting_user | monitoring   (프로젝트 재개)
  limit_reached → paused → ready | evaluating   (사용자의 "한도 늘리고 계속", 아래 "한도 도달과 늘리기")
```

#### 한도 도달과 늘리기

`limit_reached`는 종료 상태(`terminal`)지만 이 경로 하나가 예외다. 결정함의 "한도 늘리고 계속"(`POST /api/runs/:id/extend`)만 이 상태를 되돌린다.

- **시간.** 한도에 도달한 순간부터 그 목표의 시간은 흐르지 않는다. 상태를 `limit_reached`로 바꾸는 9곳이 `limitPause(run, 지금)`으로 도달 시각에 제외 구간(`pausedAt`)을 직접 연다(마지막 전달 시각 같은 추정을 쓰지 않는다. 긴 작업 도중·감시 중에 도달해도 정확하다). 사용자가 결정함을 늦게 봐도 그 시간은 늘린 상한에서 빠지지 않는다. 구간이 없는 `limit_reached`(옛 데이터, 또는 tick이 안전망으로 여는 경우)만 마지막 `run.limit` 이벤트, 없으면 마지막 전달이 끝난 시각, 그것도 없으면 지금으로 추정한다. 이미 열린 구간 안에서 도달하면 그 구간이 얼려 둔 경과 시간으로 도달 한도를 판정한다.
- **늘리는 양.** 실제로 도달한 한도 종류만, 목표 등록 때와 같은 상한 안에서: 시간 +60분(최대 1440분), 반복 +10(최대 100), 요청 +30(최대 300). 같은 `version`이고 이벤트 `run.extended`가 늘리기 전·후 값을 남긴다. 늘려도 여전히 한도이면 변경 없이 409다.
- **되살릴 수 있는 조건.** 종료된 목표라서 새 목표가 같은 에이전트를 쓸 수 있으므로 `createRun`과 같은 규칙(`continueBlock`)을 먼저 검사한다. 총괄·실행·리뷰가 모두 있고 정보를 수정 중이 아니어야 하며, 총괄과 실행은 다른 열린 목표가 쓰고 있지 않아야 한다(리뷰는 여러 목표가 함께 쓸 수 있다). 아니면 아무것도 바꾸지 않고 409이며 결정함의 한도 카드도 같은 판정으로 숨긴다. 늘려도 여전히 한도이면(`extendPlan`) 카드는 버튼 없이 이유만 보이고 extend는 409다. 프로젝트가 실제로 일시정지 중일 때만 일시정지로 두고(낡은 표식은 지우고), 프로젝트를 재개할 때 종료된 목표의 낡은 표식도 지운다.
- **재개.** 늘린 뒤 `paused`가 되고 일반 재개 규칙(세션·주관 기기 준비)으로 이어 간다. 거절되면 일시정지로 남고 이유가 표시된다. 프로젝트가 일시정지 중이면 프로젝트를 재개할 때 함께 이어 간다.

한 회차는 실행 요청 한 번과 그 결과의 검증이다. 리뷰 호출은 별도 시도로 세고 전체 메시지·시간 상한을 공유한다. 리뷰 없이도 evaluating이 완료나 후속 요청을 결정할 수 있다. 순수한 의견 교환은 토론 진행기의 몫이며 구현하지 않았다(§12). 검증 정책은 조건별로 고정되며 기계 검증을 우선한다. 정성 조건은 시작할 때 허용한 판정자와 근거를 요구하고 에이전트의 완료 주장만으로 규칙을 풀지 않는다. 리뷰는 조건 추가를 제안할 수 있지만 기준 변경은 사용자 결정이다.

`evaluating → ready`는 서버가 실패한 검사·남은 조건·변경분으로 다음 요청을 구성한다. 내용상 새 전략이 필요할 때만 에이전트에 판단을 요청한다. 같은 지시와 같은 실패 증거를 아무 변화 없이 반복하지 않으며, 진척 없는 회차가 상한에 닿으면 `blocked`다. 진척 근거는 조건 변화·검증 결과·관련 산출물 변화이며 heartbeat나 말투 변화는 아니다. 파일 변경 자체도 목표 충족의 증거로 자동 승격하지 않는다. run.version·delivery ID·session.instance 및 현재 상태를 확인해 오래된 결과를 적용하지 않는다. 진행/대기 전달 검사·transaction claim과 running/replyChecks 등의 Map으로 해당 실행 경로의 중복을 막는다. 별도 만료 시각을 가진 범용 실행 lease 객체는 없다. 사용자 정지는 큐에서 제거하고 다음 발송 전에 다시 검사한다. 이미 실행 중인 도구는 어댑터의 중단 능력에 따르며 중단 성공을 확인하기 전에는 외부 명령까지 종료됐다고 단정하지 않는다.

사용자가 Roundtable 밖에서 같은 에이전트에 새 지시를 내리는 경우, 관측 가능한 native turn과 목표 소유권을 확인해 충돌이면 일시정지한다. 이를 관측할 수 없는 앱 어댑터는 그 한계를 화면에 표시하며, 자동 루프를 쓰기 전에 그 에이전트를 해당 목표에 전용으로 쓸 수 있도록 안내한다.

### 예약 단계 생략과 동시 실행

공유 설정이 된 하드웨어가 하나도 등록돼 있지 않으면(제거된 것은 세지 않는다) 스케줄러가 목표 시작 때 한 번 계획 단계(`resource_plan` 모델 호출)를 건너뛰고 `run.reservationSkipped`를 켠다. `requiresReservation`은 그대로 두는데, 그 값은 실행 경로(`workSession`, 총괄 운영 문구, 일시정지 안내)의 의미로도 쓰이기 때문이다. 예약·계획 단계는 `reserving(run)`(`goals/states.js`)만 본다. 이 경우 managed-turn(이 기기 CPU 슬롯) 예약도 없어 서로 다른 에이전트의 목표가 이 기기에서 동시에 돌 수 있다. 같은 폴더를 쓰는 목표는 파일을 덮어쓸 수 있으니 폴더를 나누거나 git worktree를 권장한다. 같은 에이전트(세션)의 요청 직렬화는 예약과 상관없이 유지된다.

### 리뷰의 읽기 전용

리뷰는 언제나 읽기 전용이다(Antigravity는 리뷰를 맡을 수 없다). 세션을 만들 때와 새 목표에 쓸 때 쓰기 가능한 리뷰는 거절하고, 리뷰 전달은 저장된 값과 관계없이 공급자를 부르기 직전에 읽기 전용으로 강제한다(저장된 세션은 바꾸지 않는다). 공급자별로 강제 수준이 다르다: Codex CLI·Codex 관리 연결(app-server)·Claude CLI·기존 Gemini 등록은 세션 모드가 실행 인자(sandbox, approval mode, permission mode와 읽기 도구 제한)로 전달돼 도구가 막지만, **Codex 데스크톱과 Claude 앱 리뷰의 읽기 전용은 요청 문구로만 전달된다(앱이 권한을 정한다)**. 그래서 리뷰 뒤 파일 조건은 에이전트의 말이 아니라 기계 검증으로 다시 확인한다. 리뷰 결과를 평가할 때마다 file·command·numeric 검증기를 다시 돌려 최신 증거(해시 포함)를 저장하고(모델은 다시 부르지 않는다, 이미 끝난 리뷰의 재평가는 새 증거를 더하지 않는다), 리뷰 동안 파일이 바뀌었다면 이전 사용자 확인은 다시 대기로 돌린다. 직접 확인(manual)은 이 목표의 현재 버전에서 정상 수집된 실행 결과(`lastDeliveryId`가 가리키는, 같은 run·같은 version·succeeded)가 있을 때만 받고, 새 버전을 만들면(revise) 그 참조와 리뷰 회차를 비운다.

### 프로젝트 일시정지·재개

프로젝트 단위 `POST /api/projects/:id/pause`·`resume`(관리자 또는 CSRF를 가진 브라우저 세션)이 이 서버 프로젝트의 종료되지 않은 목표에 `projectPause = {id, at, priorStatus, resumeAs}`를 기록한다. 개별로 멈춘 목표, 막힌 목표, 종료된 목표는 대상이 아니다. 같은 프로젝트에는 한 번에 하나의 일시정지 ID만 있다.

- **마무리(`pausing`).** 이미 claimed/running인 모델 turn, 실행 중인 전용 실행, 진행 중인 회신 확인과 재시작 복구 확인은 끝까지 진행한다. `pausing`은 `active`가 아니므로 새 발송 경로가 모두 닫힌다. 시작 경로(`tick`의 ready, `scheduleNudge`(리마인드), 리뷰·결정 안내 `enqueue`, 하드웨어 예약 계획 요청)는 `active`만 시작하고, `enqueue`에는 `pausing`·일시정지 표식 검사를 추가로 둔다. `dispatch`의 claim은 `active`만 허용하되 이미 claim한 요청의 후속 단계는 `live`(= active + pausing)로 허용한다. `evaluate`/`finishDecision`은 `pausing`에서도 결과를 저장·검증하며 `holdingNew` 동안 `enqueue`와 `requestDecision`이 발송하지 않는다. 모두 통과하면 `completed`로 확정하고, 리뷰 같은 새 발송이 필요하면 `reviewPending`만 남기고 기다린다. 하드웨어 예약 계획 회신은 예약하지 않고 저장만 하며 재개 뒤 evaluating부터 수락한다. 마지막 in-flight가 끝나면 `settlePause`가 대기 요청을 정리하고 `paused`, `pausedAt`, `pauseCheckpoint`를 확정하며 `project.paused`를 남긴다. in-flight가 없으면 요청 즉시 `paused`가 된다.
- **예약.** 시작 전 예약(queued/reserved)은 `resources.cancel(run)`으로 해제한다(원격 주관 기기의 예약은 outbox의 `cancel` 의도로 전달되므로 최종 일관성이다). 쓰지 않은 계획은 보존하고 이전 예약 ID를 `plan.history`에 남기며 `plan.generation`을 올린다. 재개하면 같은 계획으로 `…:g<generation>` 요청 ID의 새 세대 예약을 요청하므로 모델 호출이 없다. 실행 중 예약은 끝까지 두고 정상 종료한다.
- **진행 지점.** `run.pauseCheckpoint`에 에이전트별 마지막 완료 요청(ID·종류·시각·요약 240자, 비밀값 마스킹), 마지막 turn ID, 마무리된 항목, 목표별 조건 통과 수·남은 조건·예약 해제 상태를 기록한다. 요청 본문은 기록하지 않는다.
- **재개.** 같은 `projectPause.id`만 대상이며 `pausing`이 하나라도 있으면 409다. 목표마다 `change(run,'resume')`를 쓰므로 저장된 결과는 모델 재호출 없이 evaluating부터 시작하고, 사용자 결정 대기와 유휴 감시는 원래 상태로 돌아간다. 전제조건 실패는 그 목표만 `paused`로 두고 사유를 응답한다. 표식은 해제하고 진행 지점은 `pauseHistory`에 보존한다.
- **시간.** 제외 구간(프로젝트·개별 일시정지, 프로그램 정지, 재시작 복구 대기)은 `run.pausedAt` 하나로 연다. 열린 구간은 한 번에 하나이고 이미 열려 있으면 다시 열지 않는다. 구간을 닫으면 길이를 `pausedMs`에 더하고 리마인드의 `expiresAt`·`nextDue`도 같은 길이만큼 늦춘다(`closePause`). 시간 한도는 `(pausedAt ?? now) - startedAt - pausedMs`로 판정한다(`engine.elapsed`). 구간은 재개(`change('resume')`)·프로젝트 재개·자동 복구 성공에서 한도 검사 전에 닫고, 직접 재개는 복구 대기 표식(`restartRecovery`)도 지운다. 프로그램 종료는 `pausing` 목표에도 종료를 시작할 때 구간을 열어 두며(상태는 그대로), 이미 열린 구간은 다시 열지 않으므로 마무리 시점에 이중 계산이 없다. 시간표 대기, 사용자 결정 대기(`awaiting_user`), 막힘(`blocked`) 대기는 구간이 아니므로 상한에 포함한다. 강제 종료는 정지 시각을 알 수 없어 재시작 시각부터만 제외하고, 그 사이 시간은 상한에 포함한다. 이전 버전이 저장한 목표는 시작할 때(`store.recover`) 복구 대기 표식 시각이나 시작 시각으로 구간을 채운다. 이 보정은 단방향 업그레이드를 전제로 하므로 이전 버전으로 되돌린 뒤 다시 올리면 남은 `pausedAt`이 그대로 이어진다. 횟수 한도는 그대로다.
- **재시작.** `pausing`·`projectPause`·`pauseCheckpoint`·`pausedMs`는 목표와 함께 저장된다. 자동 재개와 복구 확인(`restartRecovery`)은 표식이 있는 목표를 건드리지 않고, 프로그램 종료는 마무리가 끝난 `pausing`을 `paused`로 확정한다.
- **범위.** 이 서버의 프로젝트에만 적용한다. 원격 카드는 보기 전용이며 관측 스냅샷의 허용 상태에 `pausing`이 있다.

## 7. 목표 리마인드(넛지)

외부 서버가 NudgePolicy(목표 버전, 대상 binding, 모드, 주기, 만료, 최대 발송 수, enabled, nextDue)를 영속하고, 스케줄 계산은 모델을 호출하지 않는다.

```text
due → 목표·정책이 active이고 같은 버전인가?
    → 사용자 중지·상한에 걸리지 않는가?
    → 정확한 대상 binding과 자동 수신 능력이 유효한가?
    → 승인 대기·정상 도구 실행·알 수 없는 상태가 아닌가?
    → 같은 목표의 미처리 리마인드나 더 최신 사용자 지시가 없는가?
    → 같은 큐에 하나만 생성 → 실제 발송 직전에 위 조건을 다시 검사
```

주기 모드는 작업 중이면 보류하고, 정체 모드는 신뢰할 수 있는 idle과 진척 이벤트 부재를 함께 요구한다. 도구 실행이 길다는 것만으로 정체로 판단하지 않으며 unknown은 확인 필요로 표시한다. 미처리 리마인드의 키는 목표 버전 + 대상 binding이고 놓친 여러 주기는 하나로 합친다. 재시작 때 outbox와 발송 수를 복구하며 상한을 초기화하지 않는다. 같은 목표를 새 토론이나 새 실행으로 옮겼다고 이미 소진한 자동 반복 상한을 되살리지 않으며, 연장은 사용자 설정 변경으로 기록한다. 완료·중지 시 큐의 리마인드는 취소하고, 이미 진행 중인 전달은 회수를 보장하지 않은 채 정확한 상태를 보여 준다. 수신자가 일반 작업을 계속하더라도 새 리마인드를 무한히 더하지 않는다. 외부 실행 루프가 이미 다음 회차를 준비했거나 결과가 불확실한 작업이 대기 중이면 리마인드를 생략한다. 리마인드와 supervisor는 같은 세션 발송 lane·목표 버전·상한을 공유하며, 종료된 실행을 되살리지 않는다. 모델을 깨울 수 없는 pull 연결은 저장·화면 알림만 하고 `자동 리마인드 불가`를 표시한다.

리마인드의 모델 입력은 다음 정도의 의미만 포함하며 고정 포맷은 서버가 구성한다(실제 문구는 `src/goals/prompts.js`). 아래는 의미를 보이는 예시다.

```text
[Roundtable 목표 리마인드 · 사용자 설정에 따른 자동 전달]
목표: Windows에서 선택한 두 에이전트의 양방향 통신 검증.
남은 조건: 앱 재시작 후 대상 식별, 중복 전달 방지.
현재 허용 범위에서 다음 단계를 진행하거나, 진행 불가 사유를 알려주세요.
```

목표의 전체 원문이 필요한 첫 전달이나 문맥 소실 상황에는 원문을 추가한다. 매 리마인드마다 전체 대화와 모든 로그를 다시 보내지 않는다. 리마인드는 사용자 승인을 대신하거나 완료를 강요하지 않는다.

## 8. 문맥 구성과 토큰 사용

현재 구현은 전체 대화를 직접 복사하지 않지만 재개 요청에도 확정 사양·조건·기억 등을 다시 붙인다. 로컬 기억은 전달 목적에 따라 우선순위를 적용하고 확인 가능한 동일 기계 근거 반복만 생략한다. 역할별 cross-turn 변경분만 보내는 최적화는 미구현이다. 서버는 공급자의 문맥·캐시를 통제하지 못하므로 이전 지시가 영구 보존됐다고 가정하지 않는다.

완료와 불변 체크포인트는 같은 트랜잭션에 저장하고, 이후 목표의 자동 팀은 별도 CLI 등록을 사용한다. 필수 인계는 선택적 기억과 구분해 사양·원본 digest를 전송 직전 재검증한다. 정리와 완료는 별개이며 공유·미확인 등록은 보존한다.

| 처리 | 구현 원칙 |
| --- | --- |
| 고정 문장 | 프로그램 템플릿으로 관리한다. 에이전트에게 매번 저작시키지 않는다. |
| envelope | 전체 UUID·heartbeat·전달 이력은 서버가 보관하고 모델에는 필요한 발신자·회신 참조만 보낸다. |
| 반복·중복 | idempotency 키와 내용 해시로 전송 전에 제거한다. 같은 내용의 의도적인 새 요청은 구분한다. |
| 긴 산출물 | 경로·버전·해시·관련 부분으로 참조하고, 필요한 본문은 권한 안에서 읽게 한다. |
| 로그 | 도구 출력 전체를 자동 릴레이하지 않고 명시적으로 선택한 결과를 전달한다. |
| 상태 확인 | 어댑터 이벤트나 코드 probe로 한다. 에이전트에게 "아직 일하니?"를 주기적으로 묻지 않는다. |
| 화면 집계 | SQL·상태 전이·검증기 결과로 계산한다. LLM이 대시보드를 해설하는 루프는 없다. |
| 리마인드 | 달라진 목표·미해결 항목과 필요한 최소 요약만 보낸다. 같은 미처리 리마인드는 합친다. |

자동 템플릿도 모델에 전달하면 입력 토큰이 들고, 파일 참조를 모델이 읽는 데에도 비용이 든다. 압축 때문에 목표·발신자·권한 경계가 빠져서는 안 된다. 프롬프트 캐시의 절감률은 보장하지 않으며, 측정은 실제 호출 수, 억제한 불필요 발송 수, 전달 byte, 공급자가 주는 usage로만 한다. usage를 관측할 수 없으면 미상으로 표시하고 원화·달러 비용을 임의로 계산하지 않는다.

## 9. 로컬 API와 화면

단일 loopback HTTP 서버가 정적 화면과 인증된 API를 제공한다. 화면은 SSE 이벤트와 재연결 cursor로 갱신하고 끊기면 DB 스냅샷을 다시 읽는다. polling으로 대신하더라도 모델 호출은 없다. 읽기 요청은 모델 실행을 시작하지 않는다. 관리 API와 helper의 send/read/reply 권한을 분리한다. 서버는 127.0.0.1(명시적 loopback)에만 바인딩하고 임의 Origin·Host를 거절한다. 직접 연 로컬 화면은 초기 인증이 없을 때에만 `POST /api/local-session`으로 로컬 브라우저 세션을 받는다. 이 발급은 실제 loopback 소켓, 정확한 127.0.0.1 Host·포트와 필수 동일 Origin을 검사하고 공개 Host, 프록시·Cloudflare 헤더 및 cross-site/same-site Fetch Metadata를 거부한다. 자동 로컬 세션은 포트별 `roundtable-local-<port>` 쿠키와 발급 포트에 연결하며, 로컬에서는 유효한 해당 포트 쿠키를 우선하고 기존 로컬 `roundtable` 세션만 대체로 허용한다. 공개 주소는 기존 공개 `roundtable` 세션만 사용한다. 로그아웃은 해당 로컬 세션과 유효한 구 로컬 세션을 정리하되 다른 포트·공개 세션은 유지한다. 일반 API의 세션 인증·CSRF는 그대로다. CLI 일회 bootstrap 값의 교환도 유지한다. 쿠키 SameSite, 상태 변경 CSRF 방어, 별도 helper 자격, 파일 접근 범위를 둔다. 본문·자격은 진단 로그에 기본으로 노출하지 않는다. 외부 접속과 비밀번호 로그인(`src/web/external-access.js`, `public/views/render-login.js`)은 `<데이터 폴더>/auth/public.json`이 있을 때만 켜지고, 공개 Host 요청에만 `Secure` 쿠키·HSTS·공개 세션을 적용하며 관리자 bearer·로컬 세션과 `PUBLIC_BLOCKED` 경로를 거부한다. 설정·절차·한계는 [외부 접속](EXTERNAL_ACCESS.md)이 소유한다.

화면 메뉴는 `홈`, `프로젝트`, `참여 기기`, `에이전트`, `고급 설정`이다(시간표는 홈에 통합되어 홈에서 넓은 시간표 화면을 연다). 흐름과 문구는 [화면과 사용자 흐름](UX.md)이 소유한다. 설계 때 정한 화면의 구성은 다음 여섯 가지이며 현재 화면은 이를 위 메뉴로 나눠 담는다.

1. 새 목표: 작업 폴더, 목표, 완료 조건, 실행 공급자·앱/CLI, 기존·신규 에이전트([UX §2](UX.md#2-새-목표)).
2. 선택 기능: 외부 리뷰 추가, 리뷰 시점, 리마인드와 실행 상한([UX §4](UX.md#4-외부-리뷰-추가), [UX §6](UX.md#6-넛지-설정)).
3. 실행 화면: 목표·검증 기준 충족 수·현재 회차·다음 행동·중지·재개([UX §5](UX.md#5-실행-화면)).
4. 에이전트·대화: 실제 cwd, 상태, 발신자·회신 관계·리뷰·수정안.
5. 조건·증거: 통과·실패·미확인·막힘과 증거·평가자. 반복 횟수와 달성률은 분리한다.
6. 리마인드·진단: 주기·보류 이유·발송 결과·앱/어댑터 버전·모델 호출 없는 검사.

### 요약·상세 읽기 계약

브라우저는 `/api/state/summary`와 `/api/decisions`를 읽는다. `state-summary.js`의 엔터티별 허용 필드가 DTO 경계이고 중첩 legacy metadata에는 raw/private key 제거와 비밀 마스킹을 추가 적용한다. SQL projection은 최근 전달·진행 요청·명시적 lastDeliveryId를 읽고 과거 본문 전체를 JS 상태에 역직렬화하지 않는다. 프로젝트의 continuation 동기화와 runInfo 계산은 남아 있어 모든 엔진 조회 비용이 상수라고 주장하지 않는다.

- 전달 요약: ID·연결 정보·상태·시각·시도 수·hasResult·제한된 summary·networkEvidence·detailVersion. body/sentBody/result/diagnostic/commandLog와 run.lastResult는 넣지 않는다. 마스킹 후 자른다. 도구 SSH 실패와 에이전트의 네트워크 주장은 구분한다.
- 전체 기록: run별 rowid cursor 페이지(API 기본 40, 최대 100; 브라우저 첫 페이지/더보기 10)로 전건 접근한다. 상세 ID GET은 펼칠 때만 읽고 ID+내용 revision으로 cache한다. pending DOM 교체는 현재 열린 요소에 결과를 연결하며 인증·선택·revision이 바뀌면 버린다.
- 조건: 최근 근거 8개·전체 개수·내용 revision을 요약에 둔다. 펼치면 설정과 전 근거를 읽는다. 같은 run.version에서도 근거가 바뀌면 무효화하고 동일 pending 요청은 합친다.
- 공개 상세: 결과·요청은 수동 판단에 제공한다. diagnostic/commandLog/authSource/로컬 hardwareVerification은 제외하고 구조화 비밀 키·본문의 알려진 비밀을 마스킹한다. 공통 publicJson은 경로 토큰·짧은 native ID를 적용한다. 마스킹은 임의의 비밀 문자열을 모두 알아내는 기능이 아니다.
- `/api/state`는 기존 raw 호환 계약으로 남기고 새 브라우저는 호출하지 않는다. 새 summary의 최소 필드 계약을 legacy raw 응답에도 동일하게 적용했다고 간주하지 않는다.

### API 접근과 변경 권한

아래 일반 API의 인증은 로컬 브라우저 쿠키 또는 로컬 관리자 bearer, 공개 Host에서는 유효한 공개 브라우저 세션이다. 관리 bearer·로컬 세션은 공개 Host에서 받지 않는다. GET에는 CSRF를 요구하지 않고, 쿠키 세션의 변경 요청은 같은 Origin과 X-CSRF-Token을 검사한다. 로컬 관리자 bearer는 별도 관리 자격으로 CSRF 예외다. 로그인/bootstrap/helper는 표의 별도 진입 규칙을 따른다. 공개 차단의 정본은 server.js의 PUBLIC_BLOCKED다.

| 경로·메서드 | 로컬 / 공개 | 인증·CSRF | 내용·영향 |
| --- | --- | --- | --- |
| GET state/summary, decisions, events | 허용 / 허용 | 일반 인증, GET | 요약·결정·SSE 신호, 모델 0회 |
| GET state (legacy) | 허용 / 허용 | 일반 인증, GET | 기존 raw 호환 응답 |
| GET deliveries/:id | 허용 / 허용 | 일반 인증, GET | 펼친 한 전달, 공개 tool/diagnostic 축소 |
| GET runs/:id/deliveries, runs/:id/criteria/:criterionId | 허용 / 허용 | 일반 인증, GET | 페이지 요약 / 조건 설정·전체 근거 |
| GET projects/:id/intake/leads | 허용 / 허용 | 일반 인증, GET | 동일 판정의 후보, 공개 폴더 토큰 |
| POST projects/intake/start | 허용 / 허용 | 일반 인증, 쿠키 CSRF | setup만 생성, 모델 0회 |
| POST projects/intake (legacy) | 허용 / 차단 | 일반 인증, 쿠키 CSRF | 경로를 받는 구 시작 API, 첫 접수 요청 가능 |
| POST runs/:id/manual 및 결정·계획 답변 | 허용 / 허용 | 일반 인증, 쿠키 CSRF | seen ID·버전·현재 조건 서버 검증 |
| POST sessions/:id/terminal | 허용 / 차단 | 일반 인증, 쿠키 CSRF | Mac 터미널 열기, release는 공개 허용 |
| POST shutdown, runtime-context, listener·합류 준비·외부 설정 변경 | 허용 / 차단 | 일반 인증, 쿠키 CSRF | 로컬 신뢰·실행 환경을 바꾸는 경로 |
| POST bootstrap | 로컬 전용 | 일회 token·Origin 검사 | 로컬 쿠키 교환, 초기 자격 단계 |
| POST local-session | 로컬 직접 접속 전용 | 정확한 Host·Origin·loopback·프록시/Fetch Metadata 검사 | 로컬 세션만 발급, 공개 Host에서는 거부 |
| POST login / access/login | 설정된 정책에 따름 | Origin·비밀번호 또는 검증 JWT | 공개 세션 생성, 이후 변경은 CSRF 검사 |
| register / helper/* | 로컬 전용 | 초대·helper별 자격 | 일반 관리 쿠키와 분리된 send/read/reply |

### 화면 갱신과 수동 승인

refresh controller는 HTTP 읽기를 하나만 실행한다. 대기 중 요청을 다음 읽기에 합치되 각 호출자 ticket은 자기 요청 뒤 시작된 읽기를 완료해야 settle한다. 지속적인 SSE에서도 유효한 중간 성공을 표시하고 이전 호출자를 끝낸다. 구 인증 identity/generation은 버리며, 실패는 후속 한 번으로 회복할 수 있고 반복 실패로 이전 호출자를 무한 대기시키지 않는다. 같은 cursor도 DB 이벤트 없는 상태 변화가 있을 수 있어 적용한다. 같은 인증 세대에서 역전 cursor만 거절하고 새 세대에서는 reset을 허용한다.

app.js가 수동 승인 controller에 API·render·ui·identity·refresh를 주입한다. core는 facade의 validate만 호출하고 manual은 core를 import하지 않는다. 정확한 lastDeliveryId 상세가 성공하기 전에는 확인/승인 제어를 표시하지 않는다. pending/ready의 인증·view·목표·버전·결과가 바뀌면 무효화한다. 입력 메모·caret·focus·기록 펼침은 변하지 않은 갱신에서 유지한다. dispose는 pending과 listener를 폐기하며 재구성은 이전 controller를 먼저 dispose한다.

### Codex 앱 가시성과 생성 복구

Codex 관리 에이전트는 공식 app-server stdio를 쓰며 앱에서도 **같은 native ID**를 열람할 수 있어야 한다. 실험 API의 `project/list`, `thread/start.projectId`, `thread/metadata/update.projectId`를 쓰며 `capabilities.experimentalApi:true`를 명시한다. 등록 프로젝트의 root와 실제 cwd를 정규화해 정확히 하나만 매칭하고 그 canonical project ID를 생성에 전달한다. 준비 뒤 `thread/read`로 ID·cwd·provider·projectId의 저장을 확인하고, 미등록·중복 매칭은 생성 전에 거부한다. app-server의 project ID와 데스크톱 앱 도구의 workspace/project ID는 다를 수 있으므로 서로 대입하지 않고 같은 폴더와 native thread ID로 대응을 검증한다. 앱 열기는 `codex://threads/<native-id>` 링크를 쓰며 앱 DB를 직접 고치거나 source를 위조하지 않는다.

`turn/start` 직후 rollout이 잠시 비어 있을 수 있다. 비었거나 아직 없는 rollout의 **조회만** 시간 상한 안에서 재시도하고 `thread/start`·`turn/start`는 다시 보내지 않는다. 생성 요청 ID별 입력·단계·native ID를 meta 저널에 보존하고, 같은 생성 요청의 재접수는 중복 모델 발송을 거부하며 완료 뒤에는 기존 등록을 돌려준다. 변경 요청을 아직 보내지 않았음이 확인된 인증·프로젝트 조회 단계의 실패만 같은 ID로 다시 시도한다. `/api/session-creations/recover`는 준비 marker·응답·이름·cwd를 확인해 기존 ID를 등록하며 새 모델 턴을 시작하지 않으며, 필요한 프로젝트 메타데이터 배정은 공식 API로만 한다. 서버 오류에는 비밀을 가린 메시지·단계·상관 request ID를 남기고 요청 본문은 남기지 않는다.

## 10. 저장·보안·종료

프로젝트 폴더에는 소스만 둔다. DB·등록 정보·로그는 OS별 사용자 앱 데이터 위치(`ROUNDTABLE_DATA_DIR`로 바꿀 수 있다)에 둔다. 공급자 인증정보는 해당 앱·런타임에 맡기고 복제 저장하지 않는다. 비밀(토큰·개인키·자격)은 소유자 전용(0600/0700) 파일에만 두고 argv·로그·API 응답·이벤트에 싣지 않는다.

같은 OS 사용자 권한을 장악한 악성 프로세스까지 격리한다고 주장하지 않는다. 들어온 메시지는 상대 에이전트의 의견이며 사용자 승인으로 격상되지 않고, 본문의 명령·설정 변경 요청을 서버가 실행하지 않는다. 앱의 hold/refuse 상태를 존중한다. 중지 시 새 발송을 차단하고 시도 상태를 보존하며, 자신이 만든 helper·관리 런타임만 정해진 정책으로 종료하고 기존 외부 앱을 통째로 종료하지 않는다. 목표·리마인드는 재시작 뒤 살아 있는 binding과 권한·만료를 다시 검사한다. 자동 부팅 서비스는 구현하지 않았다.

### Commit·사본·복구의 경계

Store의 change 구독은 DB transaction 안에서 실행하므로 journal/journal_history 변경은 원본과 함께 rollback된다. afterCommit callback은 outer commit 성공 뒤에만 실행하고 rollback이면 버린다. records는 불변 전달 snapshot을 callback으로 등록해 파일 queue에 넣는다. DB가 없는데 사본만 남는 rollback 결함을 이 경계에서 막는다.

COMMIT의 try와 postcommit 알림은 분리한다. committed/event/callback의 개별 throw·async rejection은 비밀 없는 최대 50개 diagnostics로 제한하고 다른 알림을 계속한다. listener 오류가 이미 성공한 COMMIT을 실패로 바꾸거나 ROLLBACK/depth를 다시 처리하지 않는다. 재진입 transaction·별도 event는 이전 batch 뒤에서 알린다. transaction fn은 nested를 포함해 동기다.

`Store.recover`는 **호환 facade**다. `goals/startup.js`가 등록한 처리기를 부르므로 저장소는 도메인 정책을 import하지 않는다. agents/restart-policy가 세션, goals/restart-policy가 전달·목표·quick 만료 변환을 소유한다. 순수 함수는 ID/now를 주입받고 입력을 바꾸지 않는다. 처리기는 하나의 transaction에 기존 순서의 변화 snapshot을 반영해 저널 의미를 보존한다. 자동 재전송 없이 uncertain/abandoned/waiting_for_binding을 남기며 terminal 세션, 수동 승인 대기 migration, pausedAt/pausedMs와 기존 restartRecovery 시각을 지킨다.

### 기기 간 결과 확인

결과 확인 상세 계약은 관측과 별도로 소유 기기가 프로젝트·주관 기기·합류 회차에 동의한 결과 검토/확인만 다룬다. TLS 지문에 바인딩된 별도 relay 자격을 사용하며, 주관은 요약·한정된 대기열과 짧은 메모리 검토 화면을 소유하고 소유 기기는 현재 공유·동의와 실제 판단 적용을 책임진다. 소유자의 명시적 공유 해제는 그 프로젝트 동의도 종료한다. 원문 보존 표식은 `agents/result-integrity.js`, RT가 파싱한 조건 이유의 보존 표식은 `goals/detail-integrity.js`가 소유하며 각각 의미적 완전성이나 독립 검증을 보장하지 않는다. 현재 공개 주소 응답, CLI 결과, file/command/numeric 근거는 지원하지 않는다.

예약 조회는 held/none/unknown이다. 정상 서비스 미설정은 none, 구성된 서비스의 조회 예외·잘못된 snapshot/소유권은 unknown이다. 삭제·할당은 unknown을 비어 있음으로 보지 않으며 실제 변경 직전 최신 판정을 한다. 운영 삭제 검사는 모델·파일·예약 실행을 대신 시작하지 않는다.

### 검증 근거

| 계약 | 행동 검사 |
| --- | --- |
| 예약 unknown 삭제·할당 차단, 정상 미설정 | [reservation-query](../test/reservation-query.test.js), [실제 삭제](../test/deletion-reservations.test.js) |
| 요약/raw 호환·마스킹·인증·전건 페이지·조건 상세·seen | [state-summary](../test/state-summary.test.js) |
| commit 후 사본·rollback·listener·재진입 | [commit-boundary](../test/commit-boundary.test.js) |
| 순수 복구·pause·수동 대기·원자성·반복 재시작 | [restart-policy](../test/restart-policy.test.js) |
| 행동×상태×연결 capability·사용 목적 | [usage-capabilities](../test/usage-capabilities.test.js) |
| 포트 서비스 단독·원자적 연결·legacy retry | [intake-allocation](../test/intake-allocation.test.js), [explicit/legacy 경쟁](../test/intake-lead.test.js) |
| 지속 갱신 ticket·인증·동일 cursor·실패 회복 | [refresh-controller](../test/refresh-controller.test.js) |
| 주입 승인·dispose/재구성·입력·정확한 seen | [manual-controller](../test/manual-controller.test.js), [manual-view](../test/manual-view.test.js) |
| 실제 DOM·지연 HTTP·1280/390/360 화면 | [재현 스크립트](../scripts/dev/state-summary-shots.mjs) |
| 프로젝트 연결 20,000건 HTTP bytes/time | [benchmark 스크립트](../scripts/dev/state-summary-benchmark.mjs) |

fixture는 임시 저장소·가짜 공급자를 사용하며 실제 모델·SSH·GPU 실행을 검증한 것으로 올리지 않는다. 스크린샷·JSON은 ignored artifacts에 쓰고 재현 스크립트·행동 검사는 저장소에 둔다.

## 11. 정책표

| 정책 | 규칙 | 구현·문서 |
| --- | --- | --- |
| 전달불명 | 쓰기 뒤 끊기면 `uncertain`, 자동 재발송 없음 | §5, `goals/dispatch.js` |
| 사용자 중단 | latch는 명시적 재개로만 해제, 재시작·hook이 풀지 못함 | §1, `goals/*` |
| 예산 | 횟수·시간·진척 없음·메시지 상한, 재연결로 초기화 안 함 | §6 |
| 프로젝트 일시정지 | 시작한 작업은 마무리, 새 발송 0, 재개는 모델 재호출 없음 | §6 |
| 예약 허가 | 순서 조정일 뿐 실행 권한이 아님. 연구 학습 시작 등은 별도 승인 정책을 따르고, 강제 실행·종료 확인은 전용 실행기 도입 뒤에 열린다 | [예약](RESOURCES.md) |
| 시간표 | 약속 기반, 프로세스를 강제하지 않음, 시간표 밖 사용은 경고만 | [예약](RESOURCES.md) |
| 기기 단위 자격 | `identity`·`snapshot`·`register`·`observe`·`agent-credential`만 | [예약 §7](RESOURCES.md#7-예약-서버전송) |
| 합류 | 켜 둔 동안만 소켓, 6자리 코드 대조, 자격은 봉투로 한 번 | [합류 §2](NETWORK.md#2-합류-절차) |
| 내보내기 | 열린 예약이 있으면 거부, 오프라인만 강제 | [예약 §9](RESOURCES.md#9-기기를-내보낼-때의-정리) |
| 관측 | 읽기 전용, 절대 경로·명령·출력·자격 미전송, 상한 초과 시 최근 것부터 | [합류 §5](NETWORK.md#5-무엇을-공유하는가) |
| 공개 주소 | 신뢰를 새로 만드는 API는 거부, 제거·폐기는 허용 | [외부 접속](EXTERNAL_ACCESS.md) |
| 저널 | DB는 원문, 파일은 비밀값 마스킹, 저널은 재개 권한이 아님 | `journal/journal.js`, `journal/exporter.js` |
| 토큰 | 상태 조회·화면 갱신·시각 계산은 모델 0회 | §8 |

## 12. 구현하지 않은 설계와 남은 불확실성

### 토론 진행기

아래는 구현하지 않은 설계다. 현재 제품의 기본은 실행 감독이다.

사용자가 참여자·목표·범위·최대 라운드/메시지/시간을 지정한다. 초기 자동 흐름은 제안 → 상대 검토 → 제안자의 수정·답변이다. 이후 계속 여부는 허용된 라운드 안에서 처리한다. 제안자·검토자는 대화 역할이며 특정 공급자에 고정하지 않는다.

서버가 발언 차례와 대기 조건을 관리한다. 모델이 매번 상대에게 인사하고 역할·목표·회신 방법을 설명할 필요가 없다. 단순 ACK·상태 이벤트·같은 내용의 재전송은 발언을 만들지 않는다. 모델 응답에서 다음 상대를 지정하더라도 연결 allowlist와 토론 상한 안에서만 전달한다.

결과에는 합의점·이견·미확인·후속 제안을 보존한다. 의미상 합의를 서버가 문자열 비교로 추론하지 않는다. 기존 답변에 구조화된 결과가 있으면 사용하고, 추가 종합 판단이 필요하면 명시적인 한 번의 작업으로 처리한다. 무조건 매 라운드 요약 모델을 호출하지 않는다.

토론 종료 상태는 `completed`, `limit_reached`, `paused`, `blocked`, `cancelled`이다. `completed`는 대화 절차 완료일 수 있으며 목표 조건 충족과 같지 않다.

한 에이전트가 여러 토론에 참여해도 발송 lane과 발송 제한을 공유한다. 토론에서 쓰는 통신 상대와 방향, 목표·토론 범위는 사용자가 선택한 연결(route)로 정한다. 설계 때 상정한 API 리소스 이름은 projects, workspaces, adapters, sessions, pairings, discussions, messages, deliveries, runs, goals, criteria, evidence, nudge-policies, events이며 현재 구현의 경로는 `src/web/routes/*.js`가 정본이다.

### 그 밖의 미구현

- 에이전트 간 직접 메시지 라우팅, IPv6 자동 발견, 인터넷 건너편 기기와의 직접 연결, Roundtable 자체의 원격 제어, 트레이 실행기, 자동 부팅 서비스는 구현하지 않았다. 외부 접속은 사용자가 설정한 터널로 주관 기기의 대시보드를 여는 것뿐이다([외부 접속](EXTERNAL_ACCESS.md)). 기본 제품은 실행 감독이다.

### 점진적으로 남은 구조 개선

- Engine은 여전히 기능 mixin을 prototype에 합성하며 많은 메서드가 암묵적 this 계약을 공유한다. 기능별 좁은 port를 늘리고 한 번에 Engine 전체를 다시 쓰지 않는다.
- 서버 import는 `src/` 전체에서 순환이 없고(`test/server-layers.test.js`), UI도 정적·동적 import를 모두 세어 순환이 없다(`test/ui-dependencies.test.js`; 화면은 core.js 대신 `public/lib/bus.js`로 refresh·view를 부른다). 목표 상세의 결정·예약 표시는 순수 함수이고, 목표 목록 복귀와 기록 재렌더는 `app.js`가 `configureRun`에 주입한다. 세션 상세 컨트롤러와 터미널 컨트롤러도 `app.js`에서 `init()` 전에 API·갱신·화면 포트를 받아 설치한다. 재설정은 이전 리스너·타이머를 해제하고 지연된 응답의 화면 접근을 막는다. 터미널 요청 잠금은 세션 ID로 설정 교체와 화면 갱신을 거쳐 유지하며 현재 표시 규칙과 함께 버튼 상태를 계산한다.
- summary 생성 전 continuation/runInfo 계산, legacy raw state, 오래된 activity 조회 비용이 남는다. 모든 조회 경로가 상수 시간이라고 주장하지 않는다.
- 일부 UI의 옛 기록·fixture capability fallback, 역할 기본값 규칙의 브라우저/서버 대응은 동등성 검사를 유지한다. 새 기능에서 동일 규칙 복사를 늘리지 않고 DTO/순수 경계를 먼저 정한다.
- OS·앱 버전별 기존 대화의 발송·회신·중단과 private transport 변화는 계속 별도 실검증이 필요하다. 가짜 공급자 검사는 그 실검증을 대신하지 않는다. usage 미제공은 unknown이며 모델 요청 수는 비용과 같지 않다.

## 13. 기능 추가와 문서 갱신

| 바꾸려는 것 | 먼저 수정할 소유 위치 |
| --- | --- |
| 공급자 연결 지원 사실·실행 API | agents/providers registry/해당 provider; role·usage 정책과 섞지 않음 |
| 접수 선택·claim·binding | IntakeAllocation + 명시 포트, Engine facade는 호환 유지 |
| 상태 종료/참조 해제 의미 | goals/states의 목적별 정책 + 행동 표 |
| 브라우저 목록 필드·개인 정보·상세 | state-summary / delivery-queries / routes/state + public serializer |
| 승인·갱신·화면 I/O | 주입 controller + app composition; 순수 render는 DOM/API를 소유하지 않음 |
| 복구·파일 사본 | 소유 도메인의 restart 순수 정책 / Store facade / afterCommit records |
| 하드웨어/네트워크 특화 계약 | 해당 기능 문서·모듈과 이 문서의 지도·불변식 |

새 기능은 입력/출력·상태 소유자·권한·side effect·재시도·실패 의미를 먼저 정한다. 동작이 바뀌면 관련 행동 검사를 추가하고 DTO 소비 필드 누락·인증·공개 마스킹·동시 요청을 확인한다. 기존 검사가 소스 파일 위치만 고정하면 실제 계약 검사로 바꾸되 결함을 탐지하는 검사는 유지한다.

구조·포트·API·불변식이 바뀌면 **이 문서**를 같은 변경에서 갱신한다. 사용자 시작 흐름은 README/UX, 실행 명령은 RUNNING에 반영한다. 병렬 current architecture 문서를 만들지 않는다. 세부 개발 절차는 [개발 규칙](DEVELOPMENT.md)을 따른다.

## 프로젝트 기억

`src/memory/`는 기존 source 기록에서 파생한 프로젝트 기억을 main SQLite의 별도 테이블에 둔다.
repository는 indexed SQL·revision/change feed·완료 snapshot, projector는 순수 변환, service는
dirty generation·증분 journal checkpoint·backfill/재구성, protocol은 allowlist/canonical JSON/cursor를 소유한다.
connections는 scoped 자격과 외부 context/처리 신고, context는 제한된 목적별 공급을 담당한다.
select-local은 검증 가능한 반복 기계 근거의 공급 생략과 목적별 우선순위를 담당하며 저장 원본을 변경하지 않는다.
Engine 전체를 주입하거나 새 거대 mixin·실행 루프를 만들지 않는다.

source commit 뒤에 갱신하며 finishedAt와 evaluated/검증 통과를 구분한다. 처음 관측한 사양 범위를
보존하고 과거 사양을 모르면 unknown으로 남긴다. optional agent 메모·journal 메모는 미검증 참고다.
신규 프로젝트는 자동 기록, 이전 프로젝트는 지연/명시 backfill이다. 실패는 진단·재구성으로 복구하고
기존 실행을 뒤집지 않는다. 정상 재시작에는 cursor를 유지한다.

work/review/intake/다음 목표/handoff는 공통 builder 결과의 text와 manifest를 같은 실제 전달에 바인딩한다.
재시도는 기억을 제외한 base body에서 최신 권한으로 조립한다. 회수/공유 OFF/철회된 메모는 재공급하지 않는다.
전체 state/summary에는 새 기억 본문·credential을 추가하지 않으며 상세/내보내기는 별도 인증 경로다.

owner API는 상태·최근 20개·최신본 export·revision/snapshot 전체 archive, scoped connector API는
snapshot/changes·context·자신의 처리 신고만 제공한다. 발급 시 setup은 주소 path·instance/project ID를
함께 전달하고 secret은 1회 표시한다. 인증된 프로젝트 상태 경로는 최근 외부 신고 5건의 상태/수량/시각만
읽기 전용으로 요약한다. body·proposal ID·token은 포함하지 않고 독립 검증이 아님을 명시한다. 프로젝트 공유/외부 참고는 독립이며 기본 OFF다.
참고 OFF/ON은 reference generation을 바꾸고 GET/context의 opaque referenceEpoch로 외부 cache 재제출을 유도한다.
RT는 특정 외부 수집기·분야 repo 경로/승격 로직을 알지 못하고 외부 fetch도 하지 않는다.
Access 공개 모드 machine 인증은 v1 미지원으로 거절한다. 의미 승격과 외부 도구의 실제 수집은 검증하지 않았다.

사용은 [RUNNING](RUNNING.md#프로젝트-기억과-외부-참고).

## 홈·프로젝트 대화와 수동 결과 확인

홈은 기존 상태와 결정 자료에서 해야 할 일과 현재 프로젝트를 도출한다. 본문 없는 실시간 신호와 기존 상태 수신을 재사용하고, 표시 시각은 실제 수신 기록과 프로젝트 이벤트를 구분한다. 확인 결정은 현재 목표 버전과 결과에 연결해 열며, 보고서나 승인된 파일은 전문 요청 때만 읽는다. 승인 전 파일의 현재 해시를 비동기로 다시 검증하고, 마지막 저장 경계에서 결과와 조건 연결을 재확인한다. 불러오지 못한 자료가 있으면 승인을 막되 기존 회신과 수정 요청은 남긴다.

프로젝트 대화는 명시된 사용자 메시지만 별도 읽기 전용 전달로 예약한다. 요청 ID와 프로젝트·총괄·목표 버전을 저장하고 같은 세션의 기존 전달과 직렬화하며, 실제 발송 직전 연결을 다시 검사한다. 본문 없는 SSE와 인증된 저장 기록으로 총괄의 실제 텍스트를 표시한다. 자동 확인은 기존에 예약된 전달만 시스템 기록으로 표시한다. 불확실한 전달은 자동 재전송하지 않으며 사용자가 확인 후 닫을 수 있다. 프로젝트 삭제는 그 프로젝트 소유 대화만 지운다. 원격 관측 대상은 기존 읽기 전용 경계를 유지한다.

프로젝트 전체 중지는 자동 진행을 먼저 저장해 멈추고 준비 중인 자동 시작과 늦은 응답을 차단한다. 실행 중인 요청과 불확실한 결과·하드웨어 예약은 삭제 점검에 반영한다.

## 프로젝트 대화

프로젝트는 통합 대화 패널 하나를 사용하며 홈의 대화 버튼도 그 패널로 이동한다. 성공한 총괄 결정의 구조화 JSON은 대화에서 결론 요약과 접힌 원문으로 보여 주되 저장된 원본은 바꾸지 않는다. 기록의 역할은 저장된 유효한 역할이나 전달 당시 종류에서 확정하며, 불명확한 과거 기록은 현재 참가자의 세션으로 추측하지 않는다. 필터·미읽음·발화 표기는 같은 역할을 사용한다. 이전의 `conversation-message` 기록의 원문과 상태는 통합 이력에서 읽고, 재시작 전에 대기 중이던 항목은 자동으로 다시 보내지 않는다. 불확실한 전달은 확인 후 닫는다. 삭제할 때는 프로젝트에 속한 기록만 정리한다.

사용자 메시지는 현재 총괄 또는 실행 세션에 읽기 전용으로 보낸다. 관리형 CLI의 Codex·Claude 연결(과 기존 Gemini 등록)만 지원하며 앱 연결과 Antigravity는 지원하지 않는다. 총괄과의 대화는 프로젝트에 묶이므로 열린 목표가 몇 개든(시작 전 목표 포함) 보낸다. 목표가 필요한 곳(문맥의 현재 목표, 목표를 적지 않은 수정 지시, 실행 역할의 연결)은 시작한 열린 목표에서 도는 목표 → 결정 대기 → 가장 최근 순으로 고르고 시작 전 목표는 고르지 않는다. 열린 목표가 더 있으면 문맥에 id와 상태를 함께 알린다. 보낼 대상 에이전트가 없으면 보내지 않는다. 요청 및 세션을 발송 전에 연결하고, 동일 세션의 전달은 직렬화한다. 중지·재시작·역할 변경으로 기존 연결이 유효하지 않으면 보류하고 불확실한 결과는 자동 재전송하지 않는다. 접수 및 자동 준비와 공유 세션도 서로 점유를 확인한다.

통합 대화 피드는 사용자·시스템·에이전트 기록을 시간순으로 표시하며 도구 명령과 출력은 기본적으로 접는다. Codex item.id와 Claude tool_use.id/tool_use_id가 같은 전달 안에서 각각 한 번씩 일치할 때만 연결하고, 없는 식별자나 과거 기록은 추측하지 않는다. 공개 응답에는 도구 이름·식별자·입력·출력이 포함되지 않는다. 피드 갱신은 읽던 행과 펼친 상태를 보존하며 아래에 있지 않을 때 최신 메시지 이동과 신규 항목 수를 제공한다. 신규 수는 렌더링된 행이 아니라 현재 탭의 원본 전달 ID와 스트림 순번으로 계산하므로 기존 도구 행에 추가된 결과도 한 번 센다. 이동 후 키보드 포커스는 피드에 둔다. 참가자 표시는 연결 끊김·결과 확인 필요·실제 작업·유휴를 구분한다. 좌석 카드는 활성 목표의 실제 총괄·실행·리뷰 연결을 역할명과 공급자·모델로 표시하고 프로젝트명은 반복하지 않는다. 관리형 세션이 연결 끊김이고 불확실한 전달이 없을 때 해당 좌석의 다시 연결은 기존 세션 재연결 컨트롤러를 사용한다. 겸임 좌석과 다른 재연결 버튼은 같은 세션의 진행 상태를 공유하며 원격 읽기 전용 프로젝트에는 표시하지 않는다. 연결 확인은 목표 재개를 요청하지 않는다.

프로젝트·목표·접수 화면의 상단 상태줄은 문서 스크롤에도 고정된다. 서버 종료·연결 이상을 우선하고, 선택된 목표의 현재 버전 전달과 해당 결정만 사용해 막힘의 이유·필요한 행동 또는 작업 진행을 표시한다. 총괄 결정 전달이 진행 중이면 사용자 차례로 표시하지 않으며, 결정 목록 조회 실패 시 확인된 목표 상태는 유지하고 확인되지 않은 결정 버튼은 숨긴다. 관련 결정 버튼은 기존 결정함·수동 결과·접수 흐름으로만 이동한다. 상태 문구는 바뀔 때만 polite live 영역을 갱신한다. 대화 입력 안내 글자 크기는 현재 배치의 메시지 본문 크기와 같으며 실제 입력 글자 크기는 별개다.

관련 결정이 없는 로컬 일시정지 목표에는 같은 상태줄의 ‘재개 화면으로’를 제공한다. 클릭하면 최신 상태·프로젝트·목표 버전·결정을 다시 확인한 뒤 같은 목표의 기존 재개 제어로 이동하고 포커스를 둔다. 제어가 없거나 비활성이면 이유를 안내한다. 이동 자체는 재개 요청을 보내지 않는다. 목표의 읽기 전용 ‘목표 실행 기록’과 프로젝트의 양방향 ‘실시간 대화’는 별도의 화면이다. 두 기록 목록의 네 변에 테마색 1px 테두리를 표시한다. 경계는 메시지 스크롤 영역에만 적용하며 필터와 입력창은 포함하지 않고 기존 바깥 크기와 스크롤 동작을 유지한다.

총괄의 현재 결정 전달이 대기·실행 중이거나 응답을 받았지만 아직 판정하지 않은 동안은 해당 목표의 일반 결정·승인 카드를 만들지 않는다. 권한과 불확실 전달 등 별도 개입 항목은 유지한다. 성공한 요청은 활동 기록에 총괄 판단 요청으로 남기고, 사람의 판단이 실제 필요한 결과나 요청 실패에서만 결정 필요를 기록한다. 화면은 상태와 결정 목록을 한 서버 스냅샷에서 받아 알림과 상태가 서로 다른 시점에 섞이지 않게 한다.

프로젝트 하단의 기억·외부 기억 연결·자동 진행과 한도·자세히 보기·목표별 진행은 같은 오른쪽 정렬 접기 행으로 표시한다. 접힌 행은 최소 44px이며 펼친 내용과 하위 접기는 기존 구조와 동작을 유지한다.

프로젝트 대화 필터는 대화 카드 안에서만 상단 상태줄 아래에 고정되며 상태줄 높이 변화와 숨김을 관찰해 위치를 조정한다. 모든 화면에서 역할과 공급자·연결 상태를 표시하고 세션 이름은 표시하지 않는다. 현재 프로젝트에 보이는 작업 요약이 있으면 헤더의 이동 버튼이 문서의 기존 요약으로 스크롤하고 포커스를 옮긴다. 요약 갱신을 감지하며 별도의 스크롤 영역이나 URL 변경을 만들지 않는다. 헤더 갱신은 선택한 필터와 버튼 포커스를 유지하고 기존 피드·초안 보존 방식을 따른다.

막힌 목표의 독립 리뷰가 성공하고 현재 목표·버전과 마지막 실행 결과에 연결된 총괄 판단이 정상 완료됐으며 다음 행동을 `bounded_fix`로 분류한 경우, 아직 사용하지 않은 고정 보완 문구를 서버가 목표 고치기 선택지에 제공한다. 같은 문구를 직접 입력한 경우도 포함해 실제 수정 저장이 성공한 뒤에만 사용한 것으로 기록한다. 현재 판단의 질문과 선택지를 먼저 표시하고 같은 목표·버전의 이전 실행 결과는 접힌 근거로 표시한다. 현재 판단이 없으면 기존 실패 이유를 보여 주며 이전 판단을 새 질문으로 재사용하지 않는다. 불확실한 전달로 수정할 수 없는 경우에는 제공하지 않는다. 입력칸은 빈 상태로 열리며 추천안 추가는 같은 카드의 빈 칸만 채운다. 실제 수정은 기존 제출 버튼에서만 일어난다. 결정 목록 갱신 시 같은 결정 ID의 입력·열림·포커스를 보존하고 다른 목표 버전에는 초안을 옮기지 않는다.

프로젝트 좌석과 시간 표시는 같은 선택 목표를 사용한다. 선택이 없으면 같은 프로젝트의 미완료 목표를 우선하고 시간 한도에 도달한 목표도 포함한다. 서버 경과 시간 스냅샷을 기준으로 열린 구간만 표시상 더하며, 시작 전·정지·한도 상태와 목표 이름을 함께 표시한다. 상태가 오래되거나 24시간 상한에 30분을 더할 수 없으면 추가 버튼을 막는다.

시간 추가는 목표 버전과 현재 시간 상한을 비교한 뒤 트랜잭션에서 처리한다. 기존 상한과 경과 시간 중 큰 값에 30분을 더하며 기존 초과분과 추가분은 이벤트에 구분해 남긴다. 다른 한도와 정지 상태는 유지하고 자동으로 재개하거나 전달하지 않는다. 유효한 복구 연결은 시간 변경만 반영해 재연결하며 기존에 깨진 연결은 복원하지 않는다. 진행 중 전달과 순차 검증은 같은 목표·버전의 시간 증가분만 반영하는 별도의 wall-clock 마감을 사용한다. 일시정지 중에도 이미 시작한 회신의 수집 마감과 검증 명령 자체의 제한은 유지한다.

피드의 시스템 지시와 에이전트 발언은 저장된 스트림 유형에 따라 구분한다. 시스템 표시만으로 실제 에이전트 발언이나 목표 완료를 추정하지 않는다.

결과 확인 창의 수정 지시 추천은 현재 결과·조건과 총괄 판단 요청에 연결된다. 최신 검토 판단이 있으면 그 근거와 제안을 초안에 담고, 없으면 미충족 조건이나 중립적인 검토 문구를 넣는다. 빈 입력만 채우며 확인 체크나 제출을 변경하지 않고 모델을 호출하지 않는다.

막힌 목표의 범위 판단에서 현재 연결된 총괄 선택지가 둘 이상이고 독립 리뷰가 성공하면, 목표 고치기 입력에 선택한 항목과 영향의 출처를 담는 초안을 넣을 수 있다. 선택·입력·제출은 사용자가 직접 하며 범위나 권한 변경은 기존 결정 절차를 따른다.

## 협업 목표 진척 정체 복구

협업 목표에서 현재 버전의 실행 결과가 정상 수집됐지만 연속 진척 없음 상한에 도달하면, 동일 작업 폴더의 관리형 CLI 총괄·실행·독립 리뷰가 모두 연결된 경우에만 진단 리뷰를 한 번 요청한다. 진행 중인 예약이 필요한 경로는 기존 막힘으로 남긴다. 공유 하드웨어가 없어 예약을 생략한 목표는 이 제한에 해당하지 않는다. 이미 같은 버전에서 막힌 목표는 결정함의 ‘복구 검토 시작’으로 명시 진입한다. 정상 수집된 마지막 작업·조건 정의·근거·역할별 세션 설정과 범위·한도를 연결하고 발송 직전에 다시 검사한다.

진단 리뷰를 마치면 실행의 미통과와 독립 리뷰 의견을 구분해 읽기 전용 총괄에게 원인과 다음 행동을 요청한다. 확인된 리뷰 발송·실행 실패도 사유를 총괄에게 알리지만 자동 후속 작업은 허용하지 않는다. 전달이 불확실하면 판단이나 재전송을 하지 않는다. 복구 판단은 일반 결과 승인과 별도 계약을 사용한다. 총괄에게 실제 위임이 켜져 있고 발송 시에도 위임됐으며 진단 리뷰가 정상 완료된 경우에만 구조화된 `revise`로 기존 권한·범위의 작업을 최대 한 번 더 요청할 수 있다. 같은 범위의 구체 조치가 가능하면 사용자에게 반복 확인하지 않고, 명시 승인·새 권한이나 자료·범위 변경·필수 근거 부족은 구조화된 `ask_user`로 남긴다. 복구 판단 단계의 결정함에는 일반 수동 통과 대신 총괄 진행 또는 필요한 판단을 표시한다. 과거 판단을 자동으로 재발송하지 않는다. 조건·한도·승인 권한은 바꾸지 않으며 리뷰 결과를 실행의 통과 판정으로 복사하지 않는다.

일반 복구의 후속 작업에서 비리뷰 조건이 미충족이면 결과와 리뷰 상태·총괄 권장안을 보여 주고 막힌다. 후속 산출물은 독립 리뷰를 거치며 실패하면 자동 승인하지 않는다. 복구 기록은 버전·전달 ID별로 남으며 목표를 명시적으로 새 버전으로 고칠 때 이전 버전의 이력으로 옮긴다. 일시정지·재시작으로 중단된 복구 전달은 자동으로 새 ID를 만들어 재발송하지 않고, 이미 실행된 전달은 불확실 상태를 보존한다.

접수 화면과 결정 카드는 같은 역할 선택 상태를 쓰며, 프로젝트·접수·인증 세션을 구분하는 탭별 초안으로 새로고침을 견딘다. 초안에는 CSRF나 등록 선택 증명을 저장하지 않는다. 총괄 변경과 모델 목록 응답은 실행·리뷰의 명시 선택을 덮어쓰지 않으며, 유효하지 않은 선택은 제출을 막는다. 접수 UI의 결정 요청은 명시한 팀 구성을 서버에서 다시 검사한다.

주요 적용 결정은 상태 변경과 같은 SQLite 트랜잭션에서 안정적인 결정 ID와 출처 참조로 기록한다. 데이터 폴더의 프로젝트별 `decisions.md`는 기존 내용을 보존하며 구조화 이력 영역을 갱신하고, `decisions.current.json`은 같은 세대의 현재 상태·승인 지문·팀·위임·한도 및 권한 ID를 담는 읽기 전용 사본이다. 범위 자유 텍스트와 접근 값은 복제하지 않는다. 파일은 승인이나 실행 권한의 근거가 아니며 손실·부분 쓰기·재시작 후 정본에서 다시 수렴한다. 프로젝트 삭제는 삭제 표식을 남겨 파일 정리 실패 시 재시도한다.

