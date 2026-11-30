# 외부 접속과 아이디·비밀번호 로그인

주관 기기(Mac)의 대시보드를 `https://table.example.com` 같은 주소로 밖에서도 연다. 관리 서버는 계속 `127.0.0.1`만 listen하고, 외부 연결은 사용자가 따로 설정한 Cloudflare Tunnel(cloudflared)이 맡는다. 외부로 열리는 포트는 없다.

```
폰/외부 브라우저 ──HTTPS──▶ Cloudflare ──터널──▶ cloudflared(주관 기기) ──HTTP──▶ 127.0.0.1:4317
```

Roundtable은 터널·DNS·launchd를 만들거나 설치하거나 시작하거나 고치지 않는다. 기존 cloudflared 설정과 plist는 읽지도 않는다. 프로그램이 하는 일은 (1) 설정 파일 두 개를 읽는 것, (2) 로그인 검증과 시도 제한, (3) 예시 파일 생성, (4) 상태 표시뿐이다.

## 켜는 방법

1. **공개 주소 설정** — `<데이터 폴더>/auth/public.json`을 만든다(폴더 0700, 파일 0600). 이 파일이 없으면 외부 접속과 로그인 API 전체가 꺼진다.

   ```json
   { "publicOrigin": "https://table.example.com", "sessionDays": 30 }
   ```

   파일을 직접 편집하지 않고 이 기기의 설정 탭 "외부 접속" 카드(4단계 마법사)에서 같은 설정을 할 수 있다.

   `publicOrigin`은 `https://도메인`만 허용한다(IP·localhost·포트·경로·사용자 정보 불가). `sessionDays`는 선택(기본 30, 1~365). 주소가 여럿이면 `"publicOrigins": ["https://…", …]`(최대 5개, 첫 주소가 `publicOrigin`과 같아야 하고 `publicOrigin`은 생략 가능)로 적는다. `"enabled": false`를 넣으면 파일을 지우지 않고 외부 접속만 끈다(공개 Host 요청은 403). 이 파일은 공개 주소로는 바꿀 수 없다. 같은 파일을 이 기기 화면용 쓰기 API(`PUT /api/external/public`, 사용자·비밀번호·준비 파일 API)로도 바꿀 수 있고, 이 API는 이 기기 앞(로컬)에서만 열린다.

2. **자격 파일 작성** — `<데이터 폴더>/auth/login.json`(0600)에 처음 한 번 평문으로 적는다. 비밀번호는 12자 이상이어야 한다.

   ```json
   { "version": 1, "users": [ { "username": "아이디", "password": "비밀번호 12자 이상" } ] }
   ```

   서버는 시작할 때와 파일이 바뀔 때 즉시 `password`를 scrypt 해시(`scrypt$32768$8$1$salt$hash`, salt 16바이트 이상)로 바꿔 `passwordHash`만 남기고 같은 파일을 0600으로 원자적으로 다시 쓴다(임시 파일 0600·O_EXCL → fsync → rename → 폴더 fsync). 이후 파일에는 평문이 남지 않고 설정 화면에 "사용자 N명, 해시 저장됨"이 나온다. 비밀번호를 바꾸려면 `password` 필드를 다시 적으면 다음 읽기 때 해시로 바뀐다.

   읽기 전 검사: 소유자 본인, 0600, 심볼릭 링크 거부, 64KiB 이하, 폴더 0700. 하나라도 어긋나거나 형식·중복·길이 오류가 있으면 **로그인만 꺼지고**(서버와 로컬 화면은 정상) 사유가 설정 화면에 나온다. 권한은 자동으로 바꾸지 않는다. 평문이 파일에 남은 채 변환되지 못하면 그렇게 표시한다.

   **평문이 남을 수 있는 곳** — 편집기의 swap·backup 파일, Time Machine, iCloud·Dropbox 같은 동기화 폴더. 동기화·백업에서 제외한 경로에서 작성하고, 편집기 백업을 끄고, 변환 뒤 파일에 `passwordHash`만 있는지 확인하라. 이 위험이 싫으면 터미널 숨김 입력 CLI를 쓴다.

   ```sh
   node src/cli.js auth set-user <아이디>      # 비밀번호는 TTY 숨김 입력(인자로 받지 않음), 12자 이상
   node src/cli.js auth remove-user <아이디>
   ```

   화면·CLI·파일 직접 편집·서버가 꺼진 동안의 변경은 모두 같은 경로(`loadLogin`)로 비밀번호 해시의 변화·삭제를 알아채 그 사용자의 세대를 올리고(영속) 열린 공개 세션과 이벤트 스트림을 끊는다. 서버를 다시 시작하거나 같은 이름으로 사용자를 다시 만들어도 옛 쿠키는 401이다. 다른 사용자의 세션은 그대로다.

3. **터널(사용자가 한 번)** — Cloudflare 계정 로그인이 이미 된 Mac에서:

   ```sh
   node src/cli.js external prepare     # <데이터 폴더>/external-access/ 에 예시 파일 두 개만 만든다(덮어쓰지 않음)
   cloudflared tunnel create roundtable
   cloudflared tunnel route dns roundtable table.example.com
   ```

   위 이름 `roundtable`은 운영 앱의 기본 데이터 폴더에서 만든 준비 파일의 이름이다. `ROUNDTABLE_DATA_DIR` 등 다른 데이터 폴더(격리 점검·개발)에서 준비 파일을 만들면 터널 이름이 `roundtable-<8자리>`(plist 라벨 `com.roundtable.cloudflared.<8자리>`와 같은 접미사)로 나오고 예시 파일의 주석·복사용 명령·화면의 명령이 모두 그 이름을 쓴다. 격리 점검에서 운영 이름 `roundtable`로 `route dns`를 하면 점검 호스트가 운영 터널에 붙으니 그러지 않는다. 같은 이유로 `node src/cli.js external prepare`는 준비 파일의 포트를 `ROUNDTABLE_PORT`(1~65535)로 받거나 그 데이터 폴더에서 실행 중인 서버의 포트에서 읽고, 운영 기본 폴더가 아닌데 둘 다 없으면 운영 포트 4317을 추측하지 않고 오류로 끝난다(`ROUNDTABLE_PORT=0`은 포트가 아니다). 이미 있는 준비 파일(이전 버전이 만든 것 포함)은 덮어쓰지 않으며 결과에 "다시 만들려면 그 파일을 지운 뒤 다시 실행하세요" 안내가 나온다(화면·CLI 공통).

   `roundtable.yml`의 `<tunnel-id>`를 채우고 경로를 확인한 뒤, `<라벨>.plist`(`cloudflared --config …/roundtable.yml tunnel run`)를 **직접** `~/Library/LaunchAgents`에 복사해 `launchctl`로 올린다. 라벨은 운영 앱의 기본 데이터 폴더에서는 운영 라벨 `com.roundtable.cloudflared`(`scripts/roundtable-up.sh`의 기본값)이고, `ROUNDTABLE_DATA_DIR` 등 다른 데이터 폴더(격리 점검·개발)에서는 폴더마다 다른 접미사가 붙은 `com.roundtable.cloudflared.<8자리>`다. 격리 점검의 plist를 운영 라벨로 바꿔 올리면 운영 터널의 LaunchAgent를 덮어쓰니 그러지 않는다(점검은 포그라운드 `cloudflared tunnel run`으로 하고 LaunchAgent는 등록하지 않는다). `httpHostHeader`를 공개 host로 보내므로 서버의 Host 허용 목록과 맞는다. 기존 다른 터널은 건드리지 않는다.

## 동작 규칙

- **Host가 판단한다.** 요청이 공개 주소로 왔는지는 `Host` 헤더로만 정한다. `X-Forwarded-*`는 신뢰하지 않고, `CF-Connecting-IP`는 공개 Host일 때 **시도 제한**에만 쓴다. 허용 Host는 로컬 origin과 공개 host뿐이고 그 외는 403, Origin이 Host와 다르면 거부한다.
- **쿠키** — 공개 주소에서 발급된 세션은 `Secure; HttpOnly; SameSite=Strict`이고 기본 30일(설정), 로컬은 365일이다. 공개 세션은 공개 Host에서만 쓸 수 있고, 로컬 세션과 관리자 bearer는 공개 Host에서 받아주지 않는다. 변경 요청은 CSRF 토큰과 Origin을 모두 확인한다.
- **HSTS** — 공개 응답에 `Strict-Transport-Security: max-age=31536000`만 붙인다(`includeSubDomains`·`preload` 없음). `Referrer-Policy: no-referrer`와 CSP는 기존대로다.
- **공개 주소에서 거부하는 API**(로그인 상태여도 403, "주관 기기에서 직접 실행하세요"): 아래 표를 따른다. 일시정지·시간표·에이전트 연결 복구는 밖에서도 쓸 수 있다.
- 인증된 공개 화면의 산출물 다운로드는 프로젝트·목표·조건 ID로만 요청한다. 현재 완료 버전의 검증된 파일 근거와 열린 파일의 해시가 일치해야 하며, 숨김 경로·심볼릭 링크·하드링크·2MiB 초과 파일은 거절한다. 경로를 요청 값으로 받지 않는다.

  | 구분 | API | 이유 |
  | --- | --- | --- |
  | 차단 | `/api/shutdown`, `/api/runtime-context` | 서버 수명과 실행 컨텍스트는 기기 앞에서만 바꾼다. |
  | 차단 | `/api/resources/listener`, `/api/resources/config`, `/api/peers/listen`, `/api/network/paths` | 리스너·주관 기기 구성은 기기 앞에서만 바꾸고, 인증서·개인 키 파일의 경로(내용 아님)도 기기 앞에서만 보여 준다. |
  | 차단 | `/api/join/server`, `/api/join/probe`, `/api/join/start`, `/api/join/host-setup`, `/api/join/candidates`, `/api/join/discover` | 참가 서버 설정과, 서버가 임의 주소로 나가는 연결(지문 조회·참가 요청)은 밖에서 시키지 않는다. |
  | 차단 | `/api/peers/connect`, `/api/peers/grant`, `/api/peers/rename` | 관측 연결의 자격 발급·변경은 기기 앞에서만 한다. 신뢰를 새로 만드는 일은 모두 막는다(예외: 참가 받기 켜기와 참가 승인은 공개 주소에서도 허용하며 확인 코드가 완화책이다). |
  | 허용 | `POST /api/access/login`(공개 주소, Access가 켜졌을 때만) | Access 토큰을 검증해 세션을 만든다(본문·비밀 없음). 꺼져 있으면 404. |
  | 차단 | `/api/external/*`(쓰기) | 공개 주소·사용자·비밀번호·준비 파일은 기기 앞에서만 바꾼다(`GET /api/external` 진단은 허용, 사용자 이름 목록과 파일 경로는 로컬에서만 보인다). 비밀번호를 바꾸거나 사용자를 지우면 그 사용자의 공개 세션이 끊긴다. |
  | 허용 | `POST /api/projects/intake/start` | 문장 하나로 접수를 연다. 폴더·모델을 받지 않고 모델도 부르지 않는다. 총괄·폴더는 결정함 답(`/api/decisions/answer`의 `setup`)으로 받고 공개 주소에서는 폴더 id(이름만 보이는 토큰)만 받는다. |
  | 허용 | `GET /api/projects/:id/access`, `POST …/access/revoke`, `POST …/access/add` | 허용된 접근 목록·철회·추가. **grant 계열은 공개 주소에서도 허용·거부·철회·추가가 된다**(로그인한 본인 전용 화면, 기록에 decidedBy public). |
  | 허용 | `/api/decisions/answer`의 실행 허가 카드(Claude CLI·Codex 앱) | 이번만 허용·거절과 일반 명령의 「항상 허용(그 프로젝트의 정확히 같은 명령 원문만)」을 공개 주소에서도 한다. 일반 명령이 아닌 도구(Write·Edit 등)는 입력 전체를 보이고 이번만 허용할 수 있다. |
  | 차단 | `POST /api/agent-approvals` | Claude CLI 승인 MCP 서버가 묻는 경로: 127.0.0.1에서만, 전달마다 만든 토큰(0600 연결 파일)과 MCP 서버 pid로만 받는다. 공개 주소 요청은 403. |
  | 차단 | `POST /api/projects/intake` | 접수는 작업 폴더 경로를 받는다. 질문 답·사양 확정·첫 목표 승인은 결정함으로 공개 주소에서도 된다. |
  | 허용 | `GET /api/projects/:id/delete-check`, `POST …/delete`, `POST …/stop`, `POST /api/runs/:id/delete` | 프로젝트·목표 지우기와 프로젝트 중지. 시작 전이거나 실행 중이 아닐 때만 지워지고 실행 중이면 먼저 중지해야 한다(409). 공개 주소에서도 된다(이벤트에 by public). 지우는 것은 우리 기록뿐이다. |
  | 허용(목록 없음) | `GET /api/ssh-aliases` | 접근 허용 수동 추가의 별칭 칩. 로컬에서만 `~/.ssh/config`의 Host 별칭(와일드카드 제외)을 주고, 공개 주소에는 빈 목록과 `local:false`만 준다. |
  | 차단 / 허용 | `POST /api/sessions/:id/terminal` / `POST …/terminal/release` | 이 Mac에서 터미널 창을 여는 일은 기기 앞에서만(공개 주소 403). 돌려받기는 세션 상태만 `idle`로 바꾸므로 공개 주소에서도 된다. |
  | 허용 | `POST /api/projects/:id/roles`, `POST /api/projects/:id/roles/cancel` | 진행 중 프로젝트의 총괄·리뷰·실행 바꾸기와 취소. 모델 선택·권한 변경과 같은 위험 수준이고 폴더는 받지 않는다(실행은 기존 세션 id로만 고른다). |
  | 차단 | `/api/folders`, `/api/diagnose` | 로컬 폴더 탐색과 설치·인증 진단은 기기 앞에서만 한다. |
  | 차단 | `/api/maintenance/*` | 새 버전 확인과 서버 로그 보기는 기기 앞에서만 한다. |
  | 차단 | `/api/register`, `/api/helper/*` | 에이전트 자격 경로다. |
  | 허용 | `/api/join/open`, `/api/join/close`, `/api/join/requests/:id/approve·reject`, `/api/join/devices/:id/remove`, `/api/decisions/answer`의 "Codex 앱 연결 다시 확인"(앱 연결 읽기 전용 재확인), `/api/join/reconnect`(주관 기기 다시 연결: 이미 합류해 받은 저장된 연결 정보를 다시 쓸 뿐 새 신뢰를 만들지 않는다, 결정함 "다시 연결"도 같다), `/api/join/removed/:id/invite·forget`(내보낸 기기 다시 초대·기억 지우기: 참가 받기를 여는 것과 같은 위험 수준이고 승인은 양쪽 코드 확인으로만 한다), `/api/join/devices/:id/agents/:prefix/revoke`, `/api/devices/:id/remove`(`force`는 오프라인 기기 정리이며 자기 하드웨어 예약만 닫는다. 참여 기기의 `/api/join/reset`도 `force`를 같은 쪽으로 허용한다), `/api/peers/:id/revoke` | 제거·폐기는 모두 허용한다(권한을 줄이는 쪽이다). 참가는 밖에서도 승인할 수 있다. 두 기기 화면의 6자리 확인 코드가 완화책이다. |
  | 허용 | `/api/sessions/attach`, `/api/sessions`, `/api/sessions/:id/mode`(파일 수정 허용 켜기·끄기: 에이전트 생성이 이미 허용돼 있으므로 같은 위험 수준, 리뷰는 올릴 수 없고 폴더는 못 바꾼다), `/api/sessions/:id/model`·`GET /api/agents/models`(모델·추론 강도: 권한을 넓히지 않고 사용량만 바뀌는 선택이라 mode보다 낮은 위험, 값은 형식 검사 후 `--옵션=값`으로만 전달), `/api/session-creations/recover` | 밖에서도 에이전트를 만들고 연결해야 한다. `cwd` 입력이 폴더 존재 여부를 알려 주는 점은 로그인한 사용자에게만 보이므로 허용한다. |
  | 허용 | `/api/runs/:id/manual·revise`, `/api/deliveries/:id/reconcile`, `/api/timetable/reservations/:id/release`, `/api/timetable/blocks/:id/release` | 결정 답변과 반납 확인은 휴대폰 같은 공개 주소에서도 한다. 로그인과 CSRF 검사는 그대로 거친다. |

공개 출처(예: 폰, 로그인 후)에서 에이전트의 "파일 수정 허용(workspace-write) 켜기"와 Codex "명령 실행 이번만 허용"을 모두 할 수 있다. 네트워크 설정·인증서·listener는 계속 공개 출처에서 막는다.

- **시도 제한** — 같은 IP 5회 실패, 같은 아이디 10회 실패 시 15분 잠금. 잠금은 meta 레코드에 저장돼 재시작 후에도 유지되고 키는 해시로만 저장한다. 로컬(127.0.0.1) 로그인은 잠금과 무관하고, 잠금 해제는 주관 기기 화면(로컬)에서만 된다.
  **절충**: 아이디 단위 잠금 때문에 공격자가 소유자의 아이디를 알면 외부에서 일부러 실패를 쌓아 소유자의 외부 로그인을 15분 동안 막을 수 있다(서비스 거부). 로컬 로그인은 잠금과 무관하고 잠금 해제는 주관 기기에서 하므로 소유자는 막히지 않는다. IP 단위 잠금은 공격자 한 곳만 막는다.
- **동시 검증 한도** — scrypt는 메모리를 많이 쓰므로 비밀번호 검증은 동시에 2개까지만 하고 8개까지 대기시키며 넘치면 바로 429를 돌려준다. 실패 횟수는 검증을 시작하기 전에 먼저 세므로 동시에 몰려도 같은 주소는 한도에서 바로 잠기고, 성공하면 지운다. 서버 앞단에서도 막으려면 Cloudflare Rate Limiting 규칙으로 `/api/login`에 요청 수 제한(예: 같은 IP 1분 10회)을 거는 것을 권장한다(Cloudflare 계정 설정이며 Roundtable은 건드리지 않는다).
- **응답과 기록** — 없는 아이디와 틀린 비밀번호의 응답은 같고(해시 계산 시간도 맞춘다), 인증 전 응답은 실패 사유를 설명하지 않는다. 로그·이벤트·진단에는 아이디와 비밀번호를 남기지 않고 IP는 앞 두 옥텟(IPv6는 /32)만 남긴다.
- **진단** — 설정(연결 진단) 화면의 "외부 접속" 카드: 공개 주소·세션 일수, 로그인 상태(사용자 수·해시 저장·변환 결과·꺼진 사유), 자격 파일 경로(로컬에서만), 잠금, `roundtable.yml`을 인자로 가진 cloudflared 실행 여부(프로세스 목록 조회만), 최근 로그인 시도.

## 로컬 직접 접속

이 기기에서 `http://127.0.0.1:4317/`을 직접 열면 로컬 세션이 자동 발급된다. 서버는 정확한 로컬 Host·Origin과 loopback 소켓을 확인하고 프록시 또는 Cloudflare 헤더가 있는 발급 요청은 거절한다. 공개 Host는 소켓이 loopback이더라도 로컬 세션을 발급하거나 사용할 수 없다. 공개 주소의 Access·비밀번호 인증, Secure 쿠키·HSTS·CSRF 정책은 그대로다. 로컬 세션은 이 기기의 로컬 브라우저 및 프로세스를 신뢰하는 경계이며, 자동 접속 쿠키는 이름과 서버 세션 양쪽에서 포트에 바인딩하며, 예전 `roundtable` 쿠키는 브라우저의 모든 포트가 공유하므로 시험에는 별도 프로필을 쓴다. 공개 쿠키와 로컬 쿠키는 서로의 인증이나 로그아웃에 쓰지 않는다.

## Cloudflare Access(Zero Trust) 로그인

공개 주소를 Cloudflare Access(예: Google 로그인) 뒤에 두고 앱이 Access가 서명한 토큰을 직접 검증하게 하면 공개 주소의 아이디·비밀번호 로그인이 필요 없다. **기본 꺼짐**이다: `auth/access.json`이 없으면 위의 비밀번호 로그인이 그대로다.

```json
{ "version": 1, "enabled": true, "teamDomain": "<팀>.cloudflareaccess.com", "aud": "<애플리케이션 AUD 태그>",
  "emails": ["name@example.com"], "sessionSeconds": 2592000 }
```

- **설정** — 이 기기의 설정 탭 "Cloudflare Access" 카드 또는 CLI(`node src/cli.js auth access set --team-domain … --aud … --email … [--session-seconds N] | add-email | remove-email | enable | disable | check | show`). 공개 주소에서는 바꿀 수 없다(`/api/external/*` 차단). 켜기 전에, 그리고 켜진 채로 팀 도메인·AUD를 바꿀 때도 키 목록을 가져와 보고 실패하면 저장하지 않는다(공개 접속이 잠기는 것을 막는다). AUD 태그는 응답·화면·`show`에 다시 나오지 않는다(저장 여부만).
- **검증** — 공개 요청의 `Cf-Access-Jwt-Assertion` 헤더(없으면 `CF_Authorization` 쿠키)를 RS256 서명, `iss`(`https://<teamDomain>`), `aud`, `exp`·`nbf`·`iat`(±60초), 허용 이메일로 확인한다. 공개 키(JWKS)는 `https://<teamDomain>/cdn-cgi/access/certs`에서 가져와 1시간 캐시하고(모르는 키 id는 분당 한 번까지 다시), 실패하면 마지막 캐시를 계속 쓰되 **7일을 넘은 캐시는 쓰지 않고**(진단에 오래됨으로 표시) 캐시가 없으면 전부 거절한다. 캐시가 없을 때의 재시도는 10초 간격이다(인증되지 않은 요청마다 바깥 조회를 하지 않는다). 토큰의 만료가 지금부터 1년을 넘으면 거절하고, 공개 키는 `application/json` 응답의 2048~8192비트·공개 지수 65537 이상인 RSA만 쓴다. 이 요청에는 5초 타임아웃·64KiB 상한·리다이렉트 안 따라감·호스트 고정이 적용된다. 서버가 밖으로 보내는 요청은 이것 말고도 있다(웹 푸시, 새 버전 확인, 다른 기기 연결). 전체 목록과 각각 나가는 때는 [RUNNING](RUNNING.md#6-2-cloudflare-access-로그인-기본-꺼짐)의 「바깥으로 나가는 요청」에 있다.
- **토큰 읽기** — 헤더가 있으면 헤더, 없으면 `CF_Authorization` 쿠키 하나를 쓴다. 같은 이름의 쿠키가 여러 개면 첫 번째만 쓰고 따옴표로 감싼 값은 형식 오류로 거절된다(토큰 출처는 header·cookie만 `external.access_login` 이벤트에 남기고 토큰·이메일은 남기지 않는다). 같은 토큰으로 다시 들어오면 새 세션을 만들고 그 토큰의 옛 세션은 바꿔 끼운다(토큰당 살아 있는 세션은 하나이고, 쿠키를 지워도 잠기지 않는다). 검증하는 동안 허용 목록에서 빠졌거나 모드가 바뀌었다면 세션을 만들지 않는다.
- **세션** — `POST /api/access/login`(공개 주소·본문 없음)이 토큰을 검증해 기존 브라우저 세션(`via: access`, 사용자 `access:<이메일>`)을 만든다. 만료는 `sessionSeconds`(최대 30일)와 토큰 만료 중 이른 쪽이며 사용해도 늘어나지 않는다. 이후 요청은 쿠키로 처리한다.
- **모드 전환** — Access가 켜지면 공개 `POST /api/login`과 비밀번호 로그인 상태는 꺼진 기능과 같은 404를 돌려주고, 이전 모드(비밀번호)의 공개 세션은 모두 끊긴다(모드 세대가 영속으로 올라 서버가 꺼진 동안의 전환도, 그 세션을 아무도 쓰지 않은 채 다시 꺼져도 되살아나지 않는다. 거절된 공개 세션은 지운다). 끄면 Access 세션이 끊기고 비밀번호 로그인이 돌아온다. 로컬 주소·로컬 로그인 링크·참여 기기(TLS)는 그대로다. `access.json`이 깨져 있으면 공개 접속은 비밀번호도 Access도 모두 닫힌다(fail-closed).
- **회수** — 허용 목록에서 이메일을 빼면 그 이메일의 세대가 올라 열린 세션·이벤트 스트림이 바로 끊긴다(서버가 꺼진 동안의 변경도 같다). Cloudflare 쪽 회수(사용자 삭제·정책 변경)는 대시보드에서 하며, 앱 세션은 `sessionSeconds`까지 남을 수 있다 — 즉시 회수가 필요하면 이메일을 빼거나 세션을 짧게 둔다.
- **한계** — 이 서버는 Cloudflare가 서명한 토큰의 `email`을 믿는다. Google 계정 탈취·Access 정책 오설정은 막지 못한다(앱의 허용 이메일 목록이 마지막 방어선). 같은 터널에 Access가 걸리지 않은 다른 호스트 이름이 있으면 그것으로 우회할 수 있으므로 `public.json`에 넣지 않고 터널 설정에서도 뺀다(앱은 `public.json`에 없는 Host를 403으로 거절한다). Access 장애 때는 공개 접근이 불가능하다(비상 모드 없음).
- **공개 화면의 경로·id 가리기(공개 state)** — 공개 주소로 나가는 **모든 JSON 응답**(상태, 세션 만들기·다시 연결·테스트·수정, 목표·빠른 시작, 결정 답의 결과, 업무 인계 묶음 등)은 한 곳(`publicJson`)을 지나며 이 기기의 경로를 폴더 id(이 프로그램 실행 동안만 유효한 식별 값)와 폴더 이름(`cwdName`·`folderName`)으로, 위치를 뜻하는 칸(`historyDirectory` 등)은 마지막 이름만, 앱 스레드 id는 앞 8자리로 줄이고 `home`·`helperPath`·`defaultCwd`·`appUrl`은 내지 않는다(로컬 응답은 그대로). `/api/state`는 거기에 더해 파일 저널 위치(`journalStorage`는 `{exists,error}`만)·이 기기의 수신 설정과 인증서 지문(`observation.listener`는 켜짐 여부만)·상대 기기 주소(`observation.peers[].url`)를 뺀다. 다만 **전달 기록·이벤트·저널의 본문(작업 요청·결과·인계 메모)은 그대로여서 공개 화면의 요청·결과 본문에는 작업 폴더 경로가 보일 수 있다.** 서버를 다시 시작하면 폴더 id가 바뀌므로 열어 둔 화면에서 옛 id를 고르면 "화면을 새로고침한 뒤 다시 고르세요"가 나온다.
- **공개 화면의 작업 내용** — 공개 주소는 로그인한 본인 전용 화면이라 요청·결과·목표 문장·이벤트·저널 같은 자유 텍스트(작업 내용)는 그대로 보인다. 경로·id·주소 같은 구조화 값만 줄인다(앞의 항목). 승인 카드(Claude 실행 허가)도 공개 주소에서 "이번만 허용"과 "항상 허용"(그 프로젝트의 정확히 같은 명령 원문만)이 되고, 명령 원문 전체와 작업 폴더 이름이 보인다. 이는 상시 권한(grant)과 달리 한 건씩 사람이 보고 정하는 허가이고 허용 목록은 허용된 접근 카드에서 철회한다.
- **상대 기기 스냅샷의 정제** — 상대 기기가 보낸 스냅샷은 키 이름과 무관하게 값 모양으로도 줄인다: 값 전체가 절대 경로(`/…`·`~/…`·`C:\\…`)면 마지막 이름만, URL이면 `[주소 제외]`, uuid 36자는 앞 8자리로. 값 전체가 URL인 목표 제목 같은 칸도 그래서 `[주소 제외]`가 되는 것은 의도다(문장 속 경로·주소는 본문 취급).
- **같은 토큰으로 다시 로그인** — 같은 Access 토큰으로 `/api/access/login`을 다시 하면 그 토큰의 이전 세션은 교체되어 끊긴다(토큰을 가로챈 쪽이 로그인해도 같다). 세션 수 제한이나 잠금은 없다.

## 구현 위치

- **설정 읽기** — 설정은 `<데이터 폴더>/auth/public.json`(공개 origin·세션 일수)과 `login.json`(사용자, scrypt 해시) 두 파일이다. `ExternalAccess`(`src/web/external-access.js`)가 시작할 때와 파일이 바뀔 때(폴더 감시와 파일 signature 비교) 읽는다. `public.json`이 없으면 이 모듈은 꺼진 상태이고 서버는 공개 Host와 로그인 API를 열지 않는다.
- **Host와 공개 요청** — 서버(`src/web/server.js`)는 Host가 로컬 origin 또는 공개 host일 때만 받는다. 공개 Host 요청에만 `Secure` 쿠키·HSTS·공개 세션(`session.public`)을 적용하고 관리자 bearer와 로컬 세션은 거부한다. 공개 주소에서 거부하는 경로의 목록은 `PUBLIC_BLOCKED`이며 위 표가 그 내용이다.
- **시도 제한 기록** — 시도 제한과 최근 기록은 meta 레코드(`login-guard`, `login-history`)에 저장하고 키는 해시로 둔다.
- **평문 → 해시 변환** — `writePrivateFile`(`src/core/private-files.js`: 0600 임시 파일·fsync·rename)로 같은 파일을 다시 쓴다. 변환에 실패하면 로그인만 끈다.
- **cloudflared** — 읽기 전용 프로세스 목록 확인과 예시 파일 생성(`external prepare`)만 한다.
- **화면** — 로그인 폼과 진단 카드는 `public/views/login.js`와 `render-login.js`가 그린다([화면 §5-3](UX.md#5-3-외부-접속-로그인과-설정-카드)).

## 범위 밖

Cloudflare 계정·터널·DNS·Access 애플리케이션 자동화(Access 토큰 검증은 위 절), 다중 사용자 권한 구분, 2단계 인증, 참여 기기(WSL)의 외부 노출. 인증 뒤에는 로컬과 같은 관리 화면·API를 쓰므로(위 거부 목록 제외) 비밀번호가 곧 대시보드 열쇠다. 길고 고유한 비밀번호를 쓰고 동일한 비밀번호를 다른 곳에 쓰지 않는다.

## 검증

`test/external-access.test.js`가 해시·파일 검사·변환·로그인·잠금·Host·헤더·차단 API·진단·예시 파일·화면을 검사한다. 실제 Cloudflare 터널을 거친 접속은 검사 범위가 아니므로 터널을 만든 뒤 직접 확인한다.

## 공개 접수의 프로젝트별 관리 작업 폴더

기본적으로 꺼져 있다. 주관 기기의 소유자가 전용 빈 디렉터리를 만들고 소유자만 접근할 수 있도록 `0700`으로 설정한 다음, 로컬 전용 설정 파일 `~/.config/agent-roundtable/local.env`에 `ROUNDTABLE_MANAGED_ROOT=/절대/전용/경로`를 추가하고 서버를 재시작할 때만 사용할 수 있다. 기존 경로나 파일을 이 용도로 선택하지 말고, 데이터 폴더·프로그램 저장소·보호 경로를 지정하지 않는다. 공개 요청은 경로를 지정할 수 없다.

각 접수에서 만들기 버튼을 누르면 서버가 해당 프로젝트에만 연결된 하위 폴더를 예약한다. 다른 프로젝트의 관리 폴더는 최근 폴더 선택지에서 제외한다. 재시도하거나 재시작해도 소유 증거가 확인되면 같은 폴더를 사용한다. 생성 도중 중단되어 소유 증거가 없거나 루트·폴더가 교체된 경우 자동으로 채택하거나 삭제하지 않는다. 주관 기기에서 상태를 직접 확인해야 한다. 접수 취소 시에도 디렉터리를 자동 삭제하지 않는다.
