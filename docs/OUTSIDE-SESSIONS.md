# 바깥 세션이 Roundtable에 요청을 넣고 결과를 받는 방법

대상: Roundtable 앱 밖의 사람이나 같은 컴퓨터의 다른 AI 세션(예: Claude). 이 문서는 **앱 하나만 통로**로 쓰는 방식을 적는다.

## 원칙

- 요청도 결과도 **Roundtable 앱을 거친다.** 세션끼리 메시지로 요청·결과를 중계하지 않는다(에이전트가 Claude가 아니어도 통하게 하려는 것이다: 앱은 공급자와 무관하게 프로젝트 안의 총괄·실행·리뷰 에이전트를 부린다).
- 바깥 세션은 프로젝트 안의 에이전트와 직접 말하지 않는다. 총괄에게 지시하는 것도 앱의 「총괄에게 말하기」(사람) 또는 그 API(같은 컴퓨터의 세션)로만 한다.

## 1. 사람이 쓰는 웹 화면 경로

1. **로그인**: 서버가 떠 있는 컴퓨터에서 `node src/cli.js open`을 실행하면 로그인 링크가 출력되고(5분 안에 한 번만 쓸 수 있음) 브라우저가 열린다. 링크를 잃으면 같은 명령으로 다시 받는다. 외부 주소를 설정했다면 별도의 로그인(아이디·비밀번호 또는 Cloudflare Access)을 거친다. 외부 주소에서는 화면이 줄어든 정보(redact)만 보여 주고 폴더 선택·정책 확장 같은 일부는 막힌다([외부 접속](EXTERNAL_ACCESS.md) 참고).
2. **새 요청(새 프로젝트)**: 홈에서 요구사항을 입력해 시작한다 → 시작 화면에서 총괄 에이전트·작업 폴더·읽기 폴더(「읽기 폴더」)·읽지 못하게 할 경로·역할(총괄/실행/리뷰)을 고르고 「시작」 → 총괄이 질문을 만들면 답하거나 「추천대로」 → 계획 승인(남은 목표 목록) → 목표가 시작된다.
3. **이미 있는 프로젝트에 요청**: 프로젝트 화면의 대화 창에서 받는 대상을 「총괄에게 말하기」로 두고 요청 원문을 그대로 「보내기」 한다(묻기·상의와 흐름 바꾸기 모두).
4. **방해금지**: 프로젝트 화면에서 켜면 총괄이 사용자 대신 결정하고 기록한다(결정함·「방해금지 기록」에서 무엇을 누가 어떻게 결정했는지 본다). 켜기 전에 「자율 정책」 카드(총괄이 정해도 되는 것, 반드시 물을 것, 읽기 폴더, 읽지 못하게 할 경로)를 정한다. 방해금지 중에는 정책을 고칠 수 없다.
5. **결과 보기**: 프로젝트 화면의 목표 카드(상태·결과 요약)·활동·실시간 대화(실행 에이전트의 회신), 방해금지 기록의 요약 카드, 그리고 에이전트가 쓴 파일(작업 폴더).

## 2. 같은 컴퓨터의 다른 세션이 쓰는 API·CLI 경로

### 연결과 권한

- 서버 주소·관리 토큰은 데이터 폴더의 `connection.json`에 있다(기본 위치: macOS `~/Library/Application Support/AgentRoundtable`, Linux `~/.local/share/agent-roundtable` 또는 `XDG_DATA_HOME` 아래, Windows `%LOCALAPPDATA%\AgentRoundtable`. `ROUNDTABLE_DATA_DIR`로 바꿀 수 있다. 형식 `{ "url": "http://127.0.0.1:4317", "token": "…", "pid": … }`, 파일 권한 0600). **토큰을 출력·로그·메시지에 옮겨 적지 않는다.** 코드에서 파일을 읽어 헤더에만 쓴다.
- 모든 호출에 `Authorization: Bearer <token>`을 붙인다. 이 토큰은 이 기기의 관리 권한(로컬+관리)이라 프로젝트 요청뿐 아니라 정책·종료 같은 모든 로컬 기능을 쓸 수 있다(아래 「현재 한계」의 최소 권한 항목). Bearer 호출에는 CSRF 값이 필요 없다.
- CLI: `node src/cli.js status`(전체 상태 JSON), `open`(로그인 링크), `stop`(종료; `--abort`), `doctor`. 요청을 넣는 전용 CLI 명령은 없다 → API를 쓴다.

### 요청 넣기

| 하는 일 | 호출 |
| --- | --- |
| 이미 있는 프로젝트의 총괄에게 말하기 | `POST /api/projects/<프로젝트 id>/chat` `{ "requestId": "<UUID>", "text": "<요청 원문>", "targetRole": "coordinator" }` → `{ deliveryId, status, queued, targetRole, sessionId }`. 같은 requestId를 다시 보내면 같은 응답을 돌려준다. 쉬는 방해금지는 이 메시지로 깨어난다 |
| 새 프로젝트(접수) 시작 | `POST /api/projects/intake/start` `{ "requestId": "<UUID>", "requirement": "<요청 원문>" }` → 프로젝트(접수 상태 setup). 이어서 총괄·작업 폴더·역할을 정하는 「시작 설정」 결정에 `POST /api/decisions/answer`로 답한다(화면이 보내는 요청 모양을 따름) |
| 방해금지 켜기·끄기 | `POST /api/projects/<id>/quiet-mode` `{ "enabled": true }` |
| 자율 정책 읽기·고치기 | `GET`/`PUT /api/projects/<id>/autonomy-policy` (`expectedRevision` 필요, 방해금지 중에는 고칠 수 없음. 읽기 폴더 `readFolders`, 읽지 못하게 할 경로 `readExclude`) |
| 결정함 항목에 답하기 | `GET /api/decisions`, `POST /api/decisions/answer` |
| 방해금지 기록의 사용자 처리 | `GET /api/projects/<id>/quiet-decisions`, `POST …/quiet-decisions/<기록 id>/resolve` (임시 완료 확인·거절 등) |

`intake/start` 뒤에 `POST /api/decisions/answer`로 보내는 설정 답과, 그 밖의 결정함 항목을 바깥 세션에서 답하는 것은 처음부터 끝까지 검증하지 않았다.

### 상태와 결과 받기

| 알고 싶은 것 | 호출 |
| --- | --- |
| 프로젝트의 최근 일(시간순 요약 120건) | `GET /api/projects/<id>/activity` → `{ items:[{id,at,kind,text}], since }` |
| 대화와 전달 목록 | `GET /api/projects/<id>/chat?role=all&limit=25` → `{ project, participants, activeRun, queuedCount, deliveries, bundles }` |
| 전체 상태(프로젝트·목표·전달·세션) | `GET /api/state`(전체, 자료가 쌓일수록 커진다) 또는 `GET /api/state/summary`(요약) |
| 목표 하나의 전달 목록·회신 | `GET /api/runs/<목표 id>/deliveries` → `{ deliveries, next }`, `GET /api/deliveries/<전달 id>` → `{ delivery }`(`result`가 에이전트 회신 글) |
| 실행 에이전트의 실시간 말·도구 사용 | `GET /api/deliveries/<전달 id>/stream?after=<번호>` (도구 실행 세부는 이 기기·Access 인증 세션에서만) |
| 변화 알림 | `GET /api/events`(서버 전송 이벤트: 변화 신호만 오고 내용은 위 API로 읽는다) |
| 방해금지의 결정·막힘·건너뜀 | `GET /api/projects/<id>/quiet-decisions` (요약 카드 `summary`, 건수 `counts`) |
| 결과 파일 | 에이전트가 쓴 파일은 프로젝트의 작업 폴더(`run.cwd`/접수 폴더)에 있다. 같은 컴퓨터면 파일로 읽는다. 앱이 보관하는 기록은 `<데이터 폴더>/projects/<프로젝트 id>/`(`deliveries/<전달 id>.md`, 목표 인계 `handoff-…md`, `decisions.md`) |

## 3. 현재 한계

1. **요청 하나의 진행 상태를 한 번에 묻는 API가 없다.** 대화로 보낸 요청(`requestId`/`deliveryId`)이 총괄 회신 → 목표 후보 → 계획 승인 → 목표 실행 → 완료까지 어디에 있는지 알려면 `/api/state`나 `activity`(문장 요약)를 훑어야 한다.
2. **결과물을 바깥에서 찾기 어렵다.** 목표가 어떤 파일을 만들었는지(경로·크기·해시) 알려 주는 API가 없다(`…/artifacts/<이름>`은 수동 조건 증빙 전용). 다른 컴퓨터에서는 에이전트가 쓴 파일을 받는 일반적인 방법이 없다.
3. **관리 토큰 하나뿐이라 최소 권한 통로가 없다.** 이 토큰을 읽는 바깥 세션은 이 기기의 관리 권한 전체를 갖는다. 「요청 제출·상태 읽기·결과 읽기」만 되는 좁은 토큰(만료·취소 가능)은 없다.
4. **완료·막힘 알림을 받기 불편하다.** `/api/events`는 변화 신호만 주고 프로젝트·요청별로 걸러 주지 않는다. `activity`의 `since`는 있으나 막힘·완료 종류로 거를 수 없다.
5. **새 프로젝트 시작 설정(총괄·작업 폴더·역할·읽기 폴더·읽지 못하게 할 경로)은 API로 문서화돼 있지 않다.** 화면의 요청 모양을 따라야 하고, 「요구사항 + 설정」을 한 번에 보내 시작하는 호출도 없다(quick 목표 시작은 한 번에 되지만 프로젝트 접수와 다른 경로다).
6. **자율 정책·방해금지를 다루는 CLI가 없다.** `status`·`open`·`stop`·`doctor` 같은 명령 밖의 일은 API를 직접 부른다.
7. **요청 하나의 결과를 모은 요약 한 장이 없다.** 방해금지 요약 카드는 기간 단위다.
8. **전체 상태가 크다.** 프로젝트 하나의 목표·전달만 주는 조회가 없어 폴링 비용이 크다.
9. **외부 주소는 사람 로그인용이다.** 비대화형 세션이 외부 주소로 요청을 넣는 방법은 제공하지 않는다.
