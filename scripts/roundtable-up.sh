#!/bin/bash
# 운영 Mac 앱을 터미널 없이 백그라운드로 올린다. 사용법: scripts/roundtable-up.sh
# 환경변수: ROUNDTABLE_DATA_DIR(데이터 폴더), ROUNDTABLE_PORT(기본 4317), ROUNDTABLE_NODE(node 경로),
#          ROUNDTABLE_NO_TUNNEL=1(터널 생략), ROUNDTABLE_TUNNEL_LABEL(터널 LaunchAgent 라벨, 기본 com.roundtable.cloudflared)
# 같은 변수는 로컬 설정 파일(ROUNDTABLE_ENV_FILE, 기본 ~/.config/agent-roundtable/local.env)에도 둘 수 있다. 이미 정해진 환경변수가 우선이다.
# 터널은 LaunchAgent com.roundtable.cloudflared 하나만 다룬다. 다른 cloudflared 프로세스와 plist는 건드리지 않는다.
set -euo pipefail
umask 077

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=scripts/local-env.sh
source "$ROOT/scripts/local-env.sh"
load_local_env
RT_LANG=$(terminal_lang)      # 안내 언어(로컬 설정 파일의 ROUNDTABLE_LANG을 읽은 뒤에 정한다)
DATA_DIR=${ROUNDTABLE_DATA_DIR:-"$HOME/Library/Application Support/AgentRoundtable"}
PORT=${ROUNDTABLE_PORT:-4317}
NODE_BIN=${ROUNDTABLE_NODE:-$(command -v node || true)}
LABEL=${ROUNDTABLE_TUNNEL_LABEL:-com.roundtable.cloudflared}
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
CONNECTION="$DATA_DIR/connection.json"
LOG="$DATA_DIR/server.log"
URL="http://127.0.0.1:$PORT"
READ_PID='try { const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pid; if (Number.isInteger(p)) console.log(p); } catch {}'

say() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { say "$(msg '중단' 'Stopped'): $*" >&2; exit 1; }

[[ "$PORT" =~ ^[0-9]+$ ]] || die "$(msg "포트를 확인하세요: $PORT" "Check the port: $PORT")"
[[ "$LABEL" =~ ^[A-Za-z0-9._-]+$ ]] || die "$(msg "터널 라벨을 확인하세요(ROUNDTABLE_TUNNEL_LABEL): $LABEL" "Check the tunnel label (ROUNDTABLE_TUNNEL_LABEL): $LABEL")"
[[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || die "$(msg 'node를 찾을 수 없습니다. ROUNDTABLE_NODE에 실행 파일 경로를 지정하세요.' 'node was not found. Set ROUNDTABLE_NODE to the path of the executable.')"
# 작업 트리에 커밋되지 않은 변경이 있으면 검증되지 않은 코드가 운영으로 나갈 수 있다. 경고만 하고 막지는 않는다.
if command -v git >/dev/null 2>&1 && [[ -n "$(git -C "$ROOT" status --porcelain 2>/dev/null)" ]]; then
  say "$(msg "경고: $ROOT 의 작업 트리에 커밋되지 않은 변경이 있습니다. 운영은 검증된 커밋의 별도 worktree에서 실행하세요(docs/RUNNING.md)." "Warning: the working tree in $ROOT has uncommitted changes. Run production from a separate worktree on a verified commit (docs/RUNNING.en.md).")"
fi

# 비밀을 출력하지 않고 connection.json에서 pid만 꺼낸다.
conn_pid() { if [[ -f "$CONNECTION" ]]; then "$NODE_BIN" -e "$READ_PID" "$CONNECTION"; fi; }
listen_pid() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true; }
tunnel_loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }
tunnel_state() {
  launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -m1 -E '^[[:space:]]*state = ' | sed 's/^[[:space:]]*//' || true
}

start_tunnel() {
  if [[ "${ROUNDTABLE_NO_TUNNEL:-}" == 1 || ! -f "$PLIST" ]]; then
    say "$(msg "터널: 생략(ROUNDTABLE_NO_TUNNEL=1이거나 $LABEL.plist가 없습니다)" "Tunnel: skipped (ROUNDTABLE_NO_TUNNEL=1, or there is no $LABEL.plist)")"
    return 0
  fi
  if tunnel_loaded; then
    say "$(msg '터널: 이미 로드되어 있어 그대로 둡니다.' 'Tunnel: already loaded, leaving it as it is.')"
  else
    launchctl bootstrap "$DOMAIN" "$PLIST" || die "$(msg '터널을 올리지 못했습니다(launchctl bootstrap 실패). 앱은 계속 실행 중입니다.' 'Could not start the tunnel (launchctl bootstrap failed). The app is still running.')"
    say "$(msg "터널: $LABEL 을 올렸습니다." "Tunnel: started $LABEL.")"
  fi
  local state
  state=$(tunnel_state)
  say "$(msg "터널 상태: $state" "Tunnel state: $state")"
}

running=$(listen_pid)
if [[ -n "$running" ]]; then
  say "$(msg "이미 실행 중: pid $running · $URL" "Already running: pid $running · $URL")"
  start_tunnel
  exit 0
fi

mkdir -p -m 700 "$DATA_DIR"
touch "$LOG"
chmod 600 "$LOG"
cd "$ROOT"
# 터미널 방식으로 띄운다(호출한 셸에서 떼고 에이전트 세션 변수는 넘기지 않는다. 이유는 scripts/start-server.sh 머리말).
"$ROOT/scripts/start-server.sh" "$ROOT" "$LOG" "$NODE_BIN" || die "$(msg '서버를 띄우지 못했습니다.' 'Could not start the server.')"

ready=
for _ in $(seq 1 30); do
  pid=$(conn_pid)
  if [[ -n "$pid" && "$(listen_pid)" == "$pid" ]]; then
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$URL/api/login/status" || true)
    if [[ "$code" == 200 ]]; then ready=$pid; break; fi
  fi
  sleep 1
done

if [[ -z "$ready" ]]; then
  say "$(msg '앱이 30초 안에 준비되지 않았습니다. 로그 마지막 10줄:' 'The app was not ready within 30 seconds. Last 10 lines of the log:')" >&2
  tail -n 10 "$LOG" >&2 || true
  exit 1
fi

say "$(msg "앱 실행: pid $ready · $URL" "App started: pid $ready · $URL")"
start_tunnel
say "$(msg "로그: $LOG" "Log: $LOG")"
