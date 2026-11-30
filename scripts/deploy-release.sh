#!/bin/zsh
# 운영 배포 절차(새 release 폴더 → 배포 전후 DB 백업 → stop 후 기동 → 확인 → 보관). 사용: scripts/deploy-release.sh <커밋> <이름> <이전 release 폴더 이름>
# 환경 변수: RT_NODE(서버를 띄울 node, 기본 PATH의 node), RT_DATA(데이터 폴더), RT_RELEASES(release 폴더들의 부모), RT_PUBLIC_URL(공개 주소 확인용, 없으면 건너뜀),
#   보관 단계는 외장 대조 뒤 내장 사본도 지운다(사용자 지시 2026-11-25, 기본 켬). ARCHIVE_DELETE=0이면 복사·대조만 한다.
# 보관 단계는 배포가 끝나고 새 서버가 정상(로그인 상태 200)인 것을 확인한 뒤에만 돈다. 외장 위치는 코드에 적지 않고 dataref가 준다(디스크가 없으면 옮기지 않고 경고만).
set -e
H=$1; N=$2; PREV=$3
[ -n "$H" ] && [ -n "$N" ] && [ -n "$PREV" ] || { echo "usage: deploy-release.sh <commit> <name> <prev-release-dir-name>" >&2; exit 2; }
SRC=${0:A:h:h}
DATA=${RT_DATA:-"$HOME/Library/Application Support/AgentRoundtable"}
R=${RT_RELEASES:-"$HOME/Library/Application Support/AgentRoundtable-releases"}
NODE=${RT_NODE:-$(command -v node)}
# 백업 이름과 release 폴더 이름은 7자리다. 전체 해시를 받아도 같게 맞춘다(2026-11-28: 전체 해시를 넘겨 배포 전후 백업이 모두 실패했다).
FULL=$(git -C "$SRC" rev-parse --verify -q "$H^{commit}") || { echo "배포 중단: 커밋을 찾지 못했습니다: $H" >&2; exit 2; }
H=${FULL[1,7]}
OLD="$R/$PREV"; NEW="$R/release-$H-$N"

# 단계별 시간 제한: 넘으면 어느 단계에서 몇 분 넘어 중단했는지 적고 비정상 코드(3)로 끝낸다. 서버는 건드리지 않은 상태(구 버전 유지)이거나, 정지 뒤라면 그렇게 적는다.
SERVER_NOTE="서버는 구 버전 유지"
abort_step() { echo "배포 중단: [$1] 단계가 제한 시간($2초, $(( $2 / 60 ))분 안팎)을 넘었습니다. $SERVER_NOTE" >&2; kill -TERM $$; exit 3; }
trap 'exit 3' TERM  # 하위 셸($(…))에서 중단해도 본 스크립트가 비정상 코드 3으로 끝나게 한다
# limited <단계 이름> <제한 초> <명령...>: 명령의 표준 출력을 그대로 내보내고, 제한을 넘으면 그 명령만 pid로 끝내고 중단한다.
limited() {
  local name=$1 limit=$2; shift 2
  local out rc; out=$(mktemp); "$@" > "$out" 2>&1 &
  local pid=$! waited=0
  while kill -0 $pid 2>/dev/null; do
    [ $waited -ge $limit ] && { kill $pid 2>/dev/null; rm -f "$out"; abort_step "$name" $limit; }
    sleep 1; waited=$((waited + 1))
  done
  wait $pid && rc=0 || rc=$?      # 실패해도 set -e로 바로 끝나지 않게 한다: 실패한 단계가 낸 줄을 보여 줘야 한다
  cat "$out"; rm -f "$out"; return $rc
}
cd "$SRC"
# 운영 서버 pid: 운영 포트를 듣는 프로세스만 본다(같은 컴퓨터의 시험·설치 확인 서버가 `src/cli.js serve`로 떠 있어도 정지 대기가 걸리지 않게, 2026-11-26 사고).
prodpid() { lsof -nP -iTCP:"${ROUNDTABLE_PORT:-4317}" -sTCP:LISTEN -t 2>/dev/null | head -1 | grep .; }
mkdir -p "$NEW"; git archive "$H" | tar -x -C "$NEW"; git rev-parse "$H" > "$NEW/DEPLOYED_FROM"
(cd "$NEW" && find . -type f ! -name MANIFEST.sha256 -print0 | sort -z | xargs -0 shasum -a 256 > MANIFEST.sha256)
# 배포 잠금: 서버를 내리고 올리는 동안 서버 감시가 「죽었다」고 거짓 알림을 보내지 않게 한다(감시가 이 파일을 보고 5분 안이면 건너뛴다). 끝나거나 중단되면 지운다.
DEPLOY_LOCK="$DATA/deploy.lock"; echo "$$ $(date +%s)" > "$DEPLOY_LOCK"; trap 'rm -f "$DEPLOY_LOCK"' EXIT      # 변수 이름을 보관 잠금(LOCK)과 겹치지 않게 한다(겹쳐서 종료 때 엉뚱한 것을 지우려다 배포 잠금이 남던 버그)
# 백업 단계의 마지막 줄이 `BACKUP <경로>`나 `SKIP <이유>`가 아니면 실패다(파이프의 종료 코드는 tail의 것이라 줄로 확인한다).
backed_up() { [[ "$1" == "BACKUP "* || "$1" == "SKIP "* ]]; }
BEFORE=$(limited "배포 전 DB 백업" 300 node scripts/backup-db.mjs "$DATA" "$H" | tail -1); echo "$BEFORE"
backed_up "$BEFORE" || { echo "배포 중단: 배포 전 DB 백업에 실패했습니다($SERVER_NOTE)" >&2; exit 5; }
SERVER_NOTE="서버는 정지 요청을 받았을 수 있음(상태를 확인할 것)"
cd "$OLD" && limited "서버 정지 요청" 120 "$NODE" src/cli.js stop | tail -1
# 정지 요청을 받은 서버는 도는 작업이 끝나면 내려간다(작업이 몇십 분일 수 있다). 중간에 포기하면 서버가 나중에 내려간 채 남으므로(2026-11-26 확인) 최대 40분 기다린 뒤 새 서버를 띄운다.
STOP_WAIT=${RT_STOP_WAIT:-2400}
for i in $(seq 1 $((STOP_WAIT / 2))); do prodpid >/dev/null || break; [ $((i % 150)) = 0 ] && echo "아직 진행 중인 작업을 기다립니다($((i * 2))초)"; sleep 2; done
prodpid >/dev/null && { abort_step "서버 정지 대기" $STOP_WAIT; } || echo stopped
# 2026-11-25 한때 launchctl submit으로 띄운 「죽으면 다시 뜨는」 작업이 macOS에 남아 있으면 내려간 직후 옛 release로 다시 뜰 수 있으니 지운다(launchctl이 없거나 작업이 없으면 아무 일도 없다). 설치된 LaunchAgent plist가 있으면 건드리지 않는다.
command -v launchctl >/dev/null 2>&1 && { [ -f "$HOME/Library/LaunchAgents/${ROUNDTABLE_SERVER_LABEL:-com.roundtable.server}.plist" ] || launchctl remove "${ROUNDTABLE_SERVER_LABEL:-com.roundtable.server}" >/dev/null 2>&1; } || true
cd "$SRC" && AFTER=$(limited "정지 뒤 DB 백업" 300 node scripts/backup-db.mjs "$DATA" "$H" | tail -1); echo "$AFTER"
# 이미 서버를 내린 뒤라 멈추지 않고 새 서버를 띄운다. 배포 전 백업은 있고, 이 실패는 마지막에 코드 6으로 알린다.
backed_up "$AFTER" && AFTER_FAILED= || { AFTER_FAILED=1; echo "경고: 정지 뒤 DB 백업에 실패했습니다. 새 서버는 계속 띄웁니다" >&2; }
# 서버는 터미널 방식으로 띄운다(scripts/start-server.sh): 호출한 셸의 프로세스 그룹에서 떼고(2026-11-24 배포 명령 종료 사고) 에이전트 세션 변수는 넘기지 않는다. launchd 소유는 사용자 결정으로 쓰지 않는다(2026-11-25).
"$SRC/scripts/start-server.sh" "$NEW" "$DATA/server.log" "$NODE" || echo "경고: 서버 시작 스크립트가 실패했습니다" >&2
# 부하가 높으면 포트를 듣기까지 6초가 넘는다(2026-11-27: 정상 기동했는데 스크립트가 실패로 끝남). 최대 RT_START_WAIT초 기다린다.
sleep 2; for i in $(seq 1 ${RT_START_WAIT:-90}); do prodpid >/dev/null && break; sleep 1; done
prodpid || { echo "새 서버가 포트를 열지 않았습니다" >&2; exit 1; }
SERVER_NOTE="서버는 내려간 상태일 수 있음(새 서버 기동 확인 실패)"
STATUS=$(curl -m 60 -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4317/api/login/status); echo "login/status $STATUS"
[ -n "$RT_PUBLIC_URL" ] && echo "public $(curl -s -o /dev/null -w '%{http_code}' "$RT_PUBLIC_URL")"
# 배포 뒤 30초 동안 서버가 계속 살아 있는지 본다(떠서 바로 죽는 사고를 배포 단계에서 잡는다).
for i in 1 2 3 4 5 6; do sleep 5; prodpid >/dev/null || { echo "서버가 배포 뒤 30초 안에 종료됐습니다" >&2; exit 1; }; done
echo "alive30 $(curl -m 30 -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4317/api/login/status)"
echo "errors: $(grep -ci error "$DATA/server.log")"
# 보관: 새 서버가 정상일 때만. 방금 만든 백업 두 개와 지금 쓰는 release 폴더는 옮기지 않는다.
if [ "$STATUS" = "200" ]; then
  KEEP=()
  for line in "$BEFORE" "$AFTER"; do f=${line#BACKUP }; [ -e "$f" ] && KEEP+=(--protect "$(basename "$f")"); done
  # 사용자 지시(2026-11-25): 최근 5회분만 내장에 두고 나머지는 외장 대조 뒤 자동으로 지운다(대조가 어긋난 항목은 지우지 않는다). ARCHIVE_DELETE=0이면 복사·대조만 한다.
  # 배포를 막지 않도록 떼어 실행하고, 이미 도는 보관이 있으면 겹치지 않게 건너뛴다(배포마다 같은 복사가 쌓여 디스크를 붙들던 문제).
  LOCK="$DATA/.archive-retention.lock"
  if [ -f "$LOCK/pid" ] && ! kill -0 "$(cat "$LOCK/pid")" 2>/dev/null; then rm -rf "$LOCK"; fi
  if mkdir "$LOCK" 2>/dev/null; then
    ( cd "$SRC" && node scripts/archive-retention.mjs --data-dir "$DATA" --releases-dir "$R" --keep 5 "${KEEP[@]}" $([ "${ARCHIVE_DELETE:-1}" = "0" ] || echo --delete) >> "$DATA/archive-retention.log" 2>&1 || echo "경고: 보관 단계가 끝나지 않았습니다(불일치 항목은 내장에 남아 있습니다)" >> "$DATA/archive-retention.log"
      rm -rf "$LOCK" ) < /dev/null &
    echo $! > "$LOCK/pid"
    echo "보관 단계를 백그라운드로 시작했습니다(기록: $DATA/archive-retention.log)"
  else
    echo "보관 단계가 이미 실행 중이라 이번에는 건너뜁니다(다음 배포 때 이어서 처리)"
  fi
else
  echo "경고: 새 서버가 정상이 아니라 보관 단계를 건너뜁니다" >&2
fi
[ -z "$AFTER_FAILED" ] || { echo "배포는 끝났지만 정지 뒤 DB 백업이 없습니다(배포 전 백업: ${BEFORE#BACKUP })" >&2; exit 6; }
