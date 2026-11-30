#!/bin/bash
# 운영 Mac 앱을 정상 종료 절차로 내린다. 사용법: scripts/roundtable-down.sh [--force] [--keep-tunnel]
#   --force        90초 안에 종료되지 않으면 SIGKILL로 강제 종료한다(기본은 경고만).
#   --keep-tunnel  터널(LaunchAgent com.roundtable.cloudflared)을 내리지 않는다.
# 환경변수: ROUNDTABLE_DATA_DIR(데이터 폴더), ROUNDTABLE_PORT(기본 4317), ROUNDTABLE_NODE(node 경로),
#          ROUNDTABLE_NO_TUNNEL=1(터널 생략), ROUNDTABLE_TUNNEL_LABEL(터널 LaunchAgent 라벨, 기본 com.roundtable.cloudflared)
# 같은 변수는 로컬 설정 파일(ROUNDTABLE_ENV_FILE, 기본 ~/.config/agent-roundtable/local.env)에도 둘 수 있다. 이미 정해진 환경변수가 우선이다.
# 앱이 없으면 "실행 중인 앱 없음"만 출력하고 0으로 끝난다(남은 connection.json은 건드리지 않는다).
# 터널은 kill이 아니라 launchctl bootout으로 내린다(KeepAlive가 되살리지 않도록). 다른 cloudflared는 건드리지 않는다.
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
WAIT_SECONDS=90
READ_PID='try { const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pid; if (Number.isInteger(p)) console.log(p); } catch {}'

force=0
keep_tunnel=0
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --keep-tunnel) keep_tunnel=1 ;;
    *) printf '%s: %s [--force] [--keep-tunnel]\n' "$(msg '사용법' 'Usage')" "$0" >&2; exit 2 ;;
  esac
done

say() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { say "$(msg '중단' 'Stopped'): $*" >&2; exit 1; }

[[ "$PORT" =~ ^[0-9]+$ ]] || die "$(msg "포트를 확인하세요: $PORT" "Check the port: $PORT")"
[[ "$LABEL" =~ ^[A-Za-z0-9._-]+$ ]] || die "$(msg "터널 라벨을 확인하세요(ROUNDTABLE_TUNNEL_LABEL): $LABEL" "Check the tunnel label (ROUNDTABLE_TUNNEL_LABEL): $LABEL")"
[[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || die "$(msg 'node를 찾을 수 없습니다. ROUNDTABLE_NODE에 실행 파일 경로를 지정하세요.' 'node was not found. Set ROUNDTABLE_NODE to the path of the executable.')"

# 앱이 떠 있는지 본다: connection.json이 있고, 그 pid가 살아 있고, PORT를 listen 중이어야 한다. 하나라도 아니면 "없음"이다.
pid=
if [[ -f "$CONNECTION" ]]; then pid=$("$NODE_BIN" -e "$READ_PID" "$CONNECTION"); fi
app_up=0
if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && [[ -n "$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)" ]]; then
  app_up=1
fi

if [[ "$app_up" == 0 ]]; then
  say "$(msg '실행 중인 앱 없음' 'No running app')"
else
  command_line=$(ps -p "$pid" -o command= 2>/dev/null || true)
  [[ "$command_line" == *"src/cli.js serve"* ]] || die "$(msg "pid $pid 의 명령줄이 'src/cli.js serve'가 아닙니다. 아무것도 종료하지 않았습니다." "The command line of pid $pid is not 'src/cli.js serve'. Nothing was stopped.")"
  say "$(msg "앱 종료 요청(SIGTERM): pid $pid · 정상 종료 절차를 최대 ${WAIT_SECONDS}초 기다립니다." "Asking the app to stop (SIGTERM): pid $pid · waiting up to ${WAIT_SECONDS} seconds for the normal shutdown.")"
  kill -TERM "$pid"
  for _ in $(seq 1 "$WAIT_SECONDS"); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if ! kill -0 "$pid" 2>/dev/null; then
    say "$(msg '앱: 정상 종료' 'App: stopped normally')"
  elif [[ "$force" == 1 ]]; then
    say "$(msg "경고: ${WAIT_SECONDS}초 안에 종료되지 않아 SIGKILL로 강제 종료합니다." "Warning: the app did not stop within ${WAIT_SECONDS} seconds, so it is being killed with SIGKILL.")"
    kill -KILL "$pid" 2>/dev/null || true
    sleep 1
    say "$(msg '앱: 강제 종료' 'App: killed')"
  else
    say "$(msg "경고: pid $pid 가 ${WAIT_SECONDS}초 뒤에도 실행 중입니다. 작업 마무리를 기다리는 중일 수 있습니다." "Warning: pid $pid is still running after ${WAIT_SECONDS} seconds. It may be waiting for work to finish.")" >&2
    say "$(msg '강제 종료는 --force를 쓰세요. 터널은 앱이 아직 실행 중이어서 그대로 둡니다.' 'Use --force to kill it. The tunnel is left as it is because the app is still running.')" >&2
    exit 1
  fi
fi

if [[ "${ROUNDTABLE_NO_TUNNEL:-}" == 1 || "$keep_tunnel" == 1 || ! -f "$PLIST" ]]; then
  say "$(msg "터널: 생략(ROUNDTABLE_NO_TUNNEL=1, --keep-tunnel, 또는 $LABEL.plist 없음)" "Tunnel: skipped (ROUNDTABLE_NO_TUNNEL=1, --keep-tunnel, or no $LABEL.plist)")"
elif launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  launchctl bootout "$DOMAIN/$LABEL" || die "$(msg '터널을 내리지 못했습니다(launchctl bootout 실패).' 'Could not stop the tunnel (launchctl bootout failed).')"
  say "$(msg "터널: $LABEL 을 내렸습니다." "Tunnel: stopped $LABEL.")"
else
  say "$(msg '터널 없음' 'No tunnel')"
fi
