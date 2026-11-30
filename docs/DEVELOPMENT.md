# 개발 규칙

현재 구조·포트·DTO/API·상태 소유권의 정본은 [아키텍처](ARCHITECTURE.md)다. 기능 추가 위치와 문서 갱신은 [§13](ARCHITECTURE.md#13-기능-추가와-문서-갱신), 사용자 흐름은 [README](../README.md), 실행 환경·데이터 위치는 [RUNNING](RUNNING.md)을 따른다. 이 문서에 구조 설명을 복제하지 않는다.

## 변경과 검증

1. 바꾸는 행동의 입력/출력·소유 상태·권한·부수 효과·실패·재시도 경계를 정한다. 역할·usage 정책을 provider의 정적 연결 facts에 섞지 않는다.
2. 관련 소유 모듈부터 수정한다. 공통 Engine/DOM 전체를 서비스에 넘기는 대신 필요한 port를 명시하고 구성 지점에서 연결한다. 기존 facade·API 호환 여부를 기록한다.
3. 상태 변환은 순수 함수로 검증하고, transaction/파일/API/DOM 경계는 실제 행동으로 확인한다. 소스 위치·문자열을 그대로 되풀이하는 검사보다 결함을 재현하는 검사를 쓴다. missing import 등의 결함 탐지 검사도 유지한다.
4. 임시 DB·폴더·가짜 공급자로 테스트한다. 실제 프로젝트·등록·공급자 대화 원본을 검증 fixture로 생성·삭제하지 않는다. 테스트는 실모델·SSH·GPU를 부르지 않으며, 그런 실험은 의도적으로 따로 수행한다.
5. 필요한 로컬 검증을 수행하고 명령·결과·runtime·남은 미검증을 기록한다. 새 변경이나 실패가 없으면 이미 통과한 검사를 불필요하게 반복하지 않는다.

```sh
node --test test/<관련-행동>.test.js
npm test
npm run check
git diff --check
# 지연 HTTP·승인·기록·지속 refresh·390/360 화면: 임시 서버와 가짜 공급자만 사용
node scripts/dev/state-summary-shots.mjs
# 프로젝트 연결 20k 전달 읽기: 임시 in-memory Store
node scripts/dev/state-summary-benchmark.mjs
```

프로그램을 실행할 런타임과 같은 Node 버전에서 최종 회귀를 확인한다. 최소 요구는 24.19다. 스크린샷은 읽을 수 있는 viewport 크기와 필요한 섹션 위치를 남긴다. ignored artifacts는 재현 가능한 스크립트·행동 검사·기록 문서와 함께 사용한다.

## 문서와 운영

- 구조·상태·포트·API·불변식 변경은 ARCHITECTURE를 함께 수정한다. 사용자 입구·명령·보안 설정은 각각 README/UX, RUNNING, EXTERNAL_ACCESS의 해당 계약을 갱신한다. 과거 설계·실험을 이 문서들에 현재 계약처럼 적지 않는다.
- 실행 중인 설치를 갱신할 때는 검토된 commit의 별도 checkout에서 실행한다. DB와 stream DB의 일관된 private 백업·필요 자료 사본을 먼저 만들고 정상 종료→시작→인증된 읽기 smoke와 지속 실행을 확인한다.
- 빌드와 검증은 로컬에서 수행하며 GitHub Actions에 의존하지 않는다.
