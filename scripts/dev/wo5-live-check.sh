#!/bin/bash
# WO-5 실기기 확인용 격리 주관 기기. 운영 앱(4317)·운영 데이터 폴더·live 워크트리를 건드리지 않는다:
# 임시 데이터 폴더와 임시로 고른 다른 포트로 이 저장소의 서버를 하나 더 띄운다. 모델은 부르지 않는다(A단계).
#
# 사용자가 `!`로 실행할 명령은 이 세 가지뿐이다.
#   scripts/dev/wo5-live-check.sh host     격리 서버를 켜고 주관 기기로 만든 뒤 참가 받기를 연다(10분), mDNS 광고를 확인한다.
#   scripts/dev/wo5-live-check.sh next     지금 상태를 보여 주고, 조건이 되면 다음 확인 단계를 한 번 진행한다(여러 번 불러도 된다).
#   scripts/dev/wo5-live-check.sh finish   서버를 끄고 임시 폴더를 지운다.
# next가 진행하는 순서: 합류 확인 → 인증서 교체 실패 시 되돌리기(후보 주소가 둘일 때) → 주관 서버 6분 끄기(자동 재연결·결정함 항목)
#   → 내보낸 뒤 다시 초대 → 끝. WSL 세션(참여 기기)이 해야 할 일은 매 단계 출력에 한 줄씩 나온다.
# 별도 하위 명령(`model-check`)은 모델을 부르는 B단계라 승인 확인 없이는 아무것도 하지 않는다.
# 비밀값(토큰·키)은 출력하지 않고 상태 파일에도 쓰지 않는다(토큰은 0600 헤더 파일에만 있다). 주소와 호스트 이름은 이 터미널 화면에만 나오고 파일에는 남기지 않는다.
# 상태 파일에는 포트·임시 폴더 경로·이 기기 화면 주소·서버 pid만 있다.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SELF="$REPO/scripts/dev/wo5-live-check.sh"
STATE_DIR="${TMPDIR:-/tmp}/roundtable-live-check"
STATE="$STATE_DIR/state.env"
AUTH_HEADER="$STATE_DIR/auth.hdr"
EMPTY_ENV="$STATE_DIR/empty.env"
PRODUCTION_DATA="$HOME/Library/Application Support/AgentRoundtable"
PRODUCTION_DATA_LINUX="$HOME/.local/share/agent-roundtable"
RESTART_PID="$STATE_DIR/restart.pid"
OUTAGE_SECONDS=360      # 자동 재연결이 5번 실패해 결정함에 알리는 데 약 5분 걸린다

say() { printf '%s\n' "$*"; }
die() { printf '실패: %s\n' "$*" >&2; exit 1; }
jqe() { # JSON을 표준 입력으로 받아 식(j가 그 값)의 결과를 한 줄로 출력한다(깨진 JSON이면 j는 null)
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{let j=null;try{j=JSON.parse(s)}catch{}console.log($1)})"
}
node_pick() { # node_pick a.b.0.c: 점으로 이은 경로의 값
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
    let v;try{v=JSON.parse(s)}catch{process.exit(2)}
    for(const k of process.argv[1].split('.'))v=v?.[k];console.log(v??'')})" "$1"
}
port_free() { node -e "const s=require('net').createServer();s.on('error',()=>process.exit(1));s.listen($1,'0.0.0.0',()=>{s.close();process.exit(0)})"; }
free_port() { node -e "const s=require('net').createServer();s.listen(0,'0.0.0.0',()=>{console.log(s.address().port);s.close()})"; }
load() { [ -f "$STATE" ] || die "격리 서버가 켜져 있지 않습니다. 먼저 host를 실행하세요."; . "$STATE"; }
save() { # save KEY VALUE: 상태 파일의 한 값을 바꾼다(없으면 더한다)
  local key="$1" value="$2" tmp="$STATE.tmp"
  { grep -v "^$key=" "$STATE" || true; printf '%s=%q\n' "$key" "$value"; } >"$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$STATE"
}
api() { # api METHOD PATH [JSON]: 응답 본문을 그대로 돌려준다
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS --max-time 25 -X "$method" -H "@$AUTH_HEADER" -H 'Content-Type: application/json' -d "$body" "$URL$path"
  else
    curl -sS --max-time 25 -X "$method" -H "@$AUTH_HEADER" "$URL$path"
  fi
}
# 토큰은 명령줄 인자에 두지 않는다(같은 사용자의 ps에 보인다): 0600 헤더 파일로 curl에 넘긴다.
write_auth() { ( umask 077; printf 'Authorization: Bearer %s\n' "$1" >"$AUTH_HEADER" ); }
alive() { kill -0 "$PID" 2>/dev/null; }
is_server() { # 이 pid가 정말 이 저장소의 서버 프로세스인지(pid 재사용으로 남의 프로세스를 끄지 않게)
  [ "${1:-0}" != 0 ] && ps -p "$1" -o command= 2>/dev/null | grep -q 'src/cli.js serve'
}
stop_restart() { # outage가 예약한 자동 재시작(sleep)이 남아 있으면 끈다
  local rpid; rpid="$(cat "$RESTART_PID" 2>/dev/null || true)"
  if [ -n "$rpid" ] && ps -p "$rpid" -o command= 2>/dev/null | grep -q '_restart'; then
    pkill -P "$rpid" 2>/dev/null || true; kill "$rpid" 2>/dev/null || true
  fi
  rm -f "$RESTART_PID"
}

start_server() { # start_server DATA_DIR → URL·PID를 상태 파일에 쓴다(토큰은 헤더 파일에만)
  local data="$1"
  rm -f "$data/connection.json"
  # 운영 설정이 섞이지 않게 한다: 비어 있는 설정 파일(ROUNDTABLE_ENV_FILE)을 쓰고, 이 터미널에 있던 ROUNDTABLE_* 변수는 모두 지운다.
  ( umask 077; : >"$EMPTY_ENV" )
  local unset_args=() name
  for name in $(env | grep -o '^ROUNDTABLE_[A-Z_]*' || true); do unset_args+=(-u "$name"); done
  ( cd "$REPO"; env "${unset_args[@]}" -u CODEX_APP_TOOLS_PIPE_PATH -u CODEX_THREAD_ID -u CODEX_SESSION_ID -u CODEX_MCP_NODE_PATH \
      ROUNDTABLE_ENV_FILE="$EMPTY_ENV" ROUNDTABLE_DATA_DIR="$data" ROUNDTABLE_PORT=0 \
      nohup node src/cli.js serve --no-open >>"$data/server.log" 2>&1 & echo $! >"$STATE_DIR/pid" )
  local i=0
  while [ ! -s "$data/connection.json" ] && [ $i -lt 150 ]; do sleep 0.2; i=$((i+1)); done
  [ -s "$data/connection.json" ] || return 1
  # 서버가 실제로 응답할 때까지 기다린다(연결 파일은 쓰였지만 아직 준비 전일 수 있다).
  local url token; url="$(node_pick url <"$data/connection.json")"; token="$(node_pick token <"$data/connection.json")"
  i=0
  write_auth "$token"
  until curl -sS --max-time 3 -o /dev/null -H "@$AUTH_HEADER" "$url/api/state" 2>/dev/null; do
    sleep 0.3; i=$((i+1)); [ $i -lt 60 ] || return 1
  done
  if [ -f "$STATE" ]; then save URL "$url"; save PID "$(cat "$STATE_DIR/pid")"; fi
  URL="$url"; PID="$(cat "$STATE_DIR/pid")"
}

mdns_check() { # 광고가 macOS의 mDNSResponder와 함께 보이는지(인스턴스 개수만 출력한다: 이름·주소는 남기지 않는다)
  command -v dns-sd >/dev/null || { say "  mDNS 확인: dns-sd가 없어 건너뜁니다(이 기기가 macOS가 아닐 수 있습니다)."; return 0; }
  local out; out="$(mktemp "$STATE_DIR/dns.XXXXXX")"
  dns-sd -B _roundtable._tcp local. >"$out" 2>&1 & local dpid=$!
  sleep 4; kill "$dpid" 2>/dev/null || true; wait "$dpid" 2>/dev/null || true
  local count; count="$(grep -c ' Add ' "$out" || true)"; rm -f "$out"
  if [ "$count" -ge 1 ]; then say "  mDNS 확인: 이 Mac의 mDNSResponder가 _roundtable._tcp 광고 ${count}건을 봅니다(광고 정상)."
  else say "  mDNS 확인: 광고가 보이지 않습니다(5353 점유·방화벽 가능성). Tailscale 탐색이나 직접 입력으로 계속하고 결과를 알려 주세요."; fi
}

host() {
  [ ! -f "$STATE" ] || die "이미 켜져 있습니다. 끝내려면 finish를 실행하세요."
  mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
  stop_restart
  local data; data="$(mktemp -d "$STATE_DIR/data.XXXXXX")"; chmod 700 "$data"
  [ "$data" != "$PRODUCTION_DATA" ] && [ "$data" != "$PRODUCTION_DATA_LINUX" ] || die "운영 데이터 폴더는 쓰지 않습니다."
  # Tailscale 탐색은 피어의 4321 포트만 확인하므로 참가 받기를 4321로 열어야 WSL이 목록에서 찾을 수 있다(운영 앱은 참가 받기를 열지 않아 보통 비어 있다).
  local p_res p_obs p_join join_mode; p_res="$(free_port)"; p_obs="$(free_port)"
  if port_free 4321; then p_join=4321; join_mode=fixed; else p_join="$(free_port)"; join_mode=random; fi
  [ "$p_res" != 4317 ] && [ "$p_obs" != 4317 ] && [ "$p_join" != 4317 ] || die "운영 포트와 겹쳐 중단합니다. 다시 실행하세요."
  umask 077
  printf 'DATA=%q\nP_RES=%q\nP_OBS=%q\nP_JOIN=%q\nJOIN_MODE=%q\nSTEP=0\nURL=\nPID=0\n' "$data" "$p_res" "$p_obs" "$p_join" "$join_mode" >"$STATE"
  say "1/3 격리 서버를 켭니다(임시 데이터 폴더, 임시 포트)…"
  start_server "$data" || { tail -5 "$data/server.log" >&2 || true; finish_quiet; die "서버가 시작되지 않았습니다."; }
  load
  say "2/3 이 기기를 주관 기기로 만듭니다(인증서 자동 생성, 예약 서버·관측 연결·참가 받기)…"
  local setup; setup="$(api POST /api/join/host-setup "{\"port\":$P_RES,\"observationPort\":$P_OBS}")" || { finish_quiet; die "주관 기기로 만들지 못했습니다."; }
  if [ "$(printf '%s' "$setup" | node_pick prepared)" != "true" ]; then
    printf '%s\n' "$setup" | node_pick error >&2 || true
    finish_quiet
    die "주관 기기 준비에 실패했습니다(사설 주소가 있는지 확인하세요: Tailscale 또는 같은 LAN)."
  fi
  local opened; opened="$(api POST /api/join/open "{\"port\":$P_JOIN}")"
  say "3/3 mDNS 광고를 확인합니다…"
  mdns_check
  say ""
  say "격리 주관 기기가 켜졌습니다(참가 받기 10분). 이 서버는 운영 앱과 별개입니다."
  say "  화면: $URL  (이 기기에서만 열립니다)"
  if [ "$JOIN_MODE" = fixed ]; then
    say "  Tailscale 탐색: 가능 — 참가 받기를 4321 포트로 열었습니다(WSL이 Tailscale로 이 기기를 목록에서 찾을 수 있습니다)."
  else
    say "  Tailscale 탐색: 확인할 수 없음 — 4321 포트가 사용 중이라 임의 포트로 열었습니다. 이번에는 직접 입력으로 진행하세요."
  fi
  say "  참가 주소(직접 입력용): $(printf '%s' "$opened" | node_pick joinUrl)   식별 표시: $(printf '%s' "$opened" | node_pick identity)"
  say ""
  say "WSL 세션에게: 격리 참여 인스턴스를 띄우고 '참여 기기' 화면에서 '다른 주관 기기에 참가'를 눌러 위 식별 표시가 목록에 보이는지(mDNS 또는 Tailscale) 확인한 뒤 연결하세요."
  say "목록에 없으면 '직접 입력'에 위 참가 주소를 넣고 결과를 알려 주세요. 양쪽 6자리 코드가 같을 때만 이 Mac 화면에서 승인합니다."
  say "승인한 뒤 이 터미널에서 scripts/dev/wo5-live-check.sh next 를 실행하세요."
}

joined_json() { api GET /api/join; }
joined_count() { joined_json | jqe "(j?.host?.devices||[]).length"; }
first_device() { joined_json | node_pick host.devices.0.nodeId; }

show_status() {
  joined_json | node -e "
    let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
      const j=JSON.parse(s).host||{};const t=ms=>ms?new Date(ms).toLocaleTimeString('ko-KR'):'기록 없음';
      console.log('  참가 받기:',j.open?'켜짐':'꺼짐','· 식별 표시:',j.identity||'-');
      console.log('  합류한 기기:',(j.devices||[]).length||'없음');
      for(const d of j.devices||[])console.log('    -',d.name,'· 마지막 연결',t(d.lastContact),'· 공유 하드웨어',(d.shared||[]).length);
      const pending=(j.requests||[]).filter(r=>r.status==='pending');
      console.log('  대기 중인 요청:',pending.length||'없음');
      for(const r of pending)console.log('    -',r.name,'· 확인 코드',r.code,r.invited?'· (내보냈던 기기와 같은 ID)':'');
      console.log('  내보낸 기기:',(j.removed||[]).length||'없음');
      for(const r of j.removed||[])console.log('    -',r.name);
    })"
}

# 인증서 교체 실패 시 되돌리기: 후보 주소가 둘 이상일 때, 다른 주소로 바꾸되 이미 쓰는 포트를 지정해 일부러 실패시키고 옛 상태가 그대로인지 본다.
cert_rollback() {
  local before after other cand busy_pid busy_port
  before="$(joined_json | node_pick host.identity)"
  cand="$(api GET /api/join/candidates)"
  other="$(printf '%s' "$cand" | jqe "(j?.candidates||[]).map(c=>c.address).find(a=>a!==j.current)||''")"
  if [ -z "$other" ]; then say "  인증서 교체 되돌리기: 이 기기의 사설 주소가 하나뿐이라 실기 확인을 건너뜁니다(단위 테스트로 확인됨)."; return 0; fi
  busy_port="$(free_port)"
  node -e "const s=require('net').createServer();s.listen($busy_port,'0.0.0.0');setTimeout(()=>process.exit(0),40000)" & busy_pid=$!
  sleep 1
  # 합류한 기기가 있어 새 인증서는 한 번 확인이 필요하다(첫 요청 409 → 확인 값으로 다시 요청). 포트가 막혀 있어 서버를 켜지 못하고 되돌려야 한다.
  local first confirm result
  first="$(api POST /api/join/host-setup "{\"address\":\"$other\",\"port\":$busy_port}")" || true
  confirm="$(printf '%s' "$first" | node_pick confirm)"
  result="$(api POST /api/join/host-setup "{\"address\":\"$other\",\"port\":$busy_port,\"confirm\":\"$confirm\"}")" || true
  kill "$busy_pid" 2>/dev/null || true
  after="$(joined_json | node_pick host.identity)"
  local ready; ready="$(joined_json | node_pick host.prepared)"
  if [ -n "$confirm" ] && [ "$before" = "$after" ] && [ "$ready" = "true" ]; then
    say "  인증서 교체 되돌리기: 일부러 실패시킨 뒤에도 식별 표시($after)와 서버가 그대로입니다(되돌리기 정상)."
  else
    say "  인증서 교체 되돌리기: 확인하지 못했습니다(전 $before / 후 $after / 준비 $ready). server.log와 화면을 확인하고 알려 주세요."
    printf '%s\n' "$result" | node_pick error || true
  fi
}

outage() {
  say "  주관 서버를 ${OUTAGE_SECONDS}초 동안 끕니다. 그 사이 WSL 참여 기기는 자동으로 다시 연결을 시도하고, 약 5분 뒤 결정함에 '주관 기기에 다시 연결하지 못했습니다'가 떠야 합니다."
  save STEP 2
  api POST /api/shutdown '{"mode":"abort"}' >/dev/null 2>&1 || true
  local i=0; while alive && [ $i -lt 50 ]; do sleep 0.2; i=$((i+1)); done
  if alive && is_server "$PID"; then kill "$PID" 2>/dev/null || true; fi
  # 6분 뒤 같은 데이터 폴더·같은 포트로 자동으로 다시 켠다(참가 받기도 다시 연다). 예약한 프로세스의 pid를 남겨 finish가 끌 수 있게 한다.
  stop_restart
  ( nohup bash -c 'sleep "$1"; exec "$2" _restart' _ "$OUTAGE_SECONDS" "$SELF" >>"$DATA/server.log" 2>&1 & echo $! >"$RESTART_PID" ) >/dev/null 2>&1
  say "  ${OUTAGE_SECONDS}초 뒤 자동으로 다시 켜집니다. 켜진 뒤 WSL 결정함 항목이 저절로 사라지는지 확인한 다음 scripts/dev/wo5-live-check.sh next 를 실행하세요."
}

restart_server() {
  rm -f "$RESTART_PID"
  load
  start_server "$DATA" || return 1
  load
  api POST /api/join/open "{\"port\":$P_JOIN}" >/dev/null || true
}

reinvite() {
  local node; node="$(first_device)"
  [ -n "$node" ] || { say "  합류한 기기가 없어 다시 초대를 확인할 수 없습니다."; return 0; }
  local removed; removed="$(api POST "/api/join/devices/$node/remove" '{}')" || true
  if [ "$(printf '%s' "$removed" | jqe "(j?.removed||[]).some(d=>d.nodeId==='$node')")" != "true" ]; then
    say "  내보내지 못했습니다(진행 중인 예약이 있는지 확인하세요)."; printf '%s\n' "$removed" | node_pick error || true; return 0
  fi
  api POST "/api/join/removed/$node/invite" '{}' >/dev/null
  save STEP 3
  say "  기기를 내보내고 다시 초대했습니다(참가 받기 켜짐). WSL 세션: 참여 기기 화면의 '기억된 주관 기기'가 끊김/내보내짐으로 바뀌었는지 본 뒤, '자격 삭제'로 합류 정보를 지우고 다시 참가하세요."
  say "  이 Mac 화면의 참가 요청 카드에 '내보냈던 기기와 같은 기기 ID로 요청했습니다' 표시가 붙는지 보고, 양쪽 코드가 같을 때만 승인하세요. 끝나면 next 를 한 번 더 실행하세요."
}

next() {
  load
  alive || die "격리 서버가 꺼져 있습니다. 주관 서버를 끈 단계라면 잠시 뒤(자동으로 다시 켜집니다) next를 다시 실행하세요. 아니면 finish로 정리하세요."
  say "현재 상태:"; show_status
  case "${STEP:-0}" in
    0)
      if [ "$(joined_count)" -ge 1 ]; then
        say ""; say "단계 1: 합류 확인됨. 인증서 교체 실패 시 되돌리기를 확인합니다."
        cert_rollback; save STEP 1
        say "다음 next: 주관 서버를 ${OUTAGE_SECONDS}초 끄고 WSL의 자동 재연결과 결정함 항목을 확인합니다."
      else
        say ""; say "아직 합류한 기기가 없습니다. WSL 세션이 연결하고 양쪽 코드가 같으면 화면($URL)에서 승인한 뒤 next를 다시 실행하세요."
      fi ;;
    1) say ""; say "단계 2: 주관 서버 끄기."; outage ;;
    2)
      say ""
      if curl -sS --max-time 3 -o /dev/null -H "@$AUTH_HEADER" "$URL/api/state" 2>/dev/null; then
        say "단계 3: 서버가 다시 켜졌습니다. 내보낸 뒤 다시 초대를 확인합니다."; reinvite
      else
        say "아직 꺼져 있습니다(자동으로 다시 켜집니다). 잠시 뒤 next를 다시 실행하세요."
      fi ;;
    3) say ""; say "모든 확인 단계를 진행했습니다. 결과를 알려 주신 뒤 scripts/dev/wo5-live-check.sh finish 로 정리하세요." ;;
  esac
}

finish_quiet() {
  [ -f "$STATE" ] || return 0
  stop_restart
  . "$STATE"
  if [ -n "${URL:-}" ] && [ -f "$AUTH_HEADER" ]; then
    api POST /api/shutdown '{"mode":"abort"}' >/dev/null 2>&1 || true
  fi
  local i=0; while [ "${PID:-0}" != 0 ] && kill -0 "$PID" 2>/dev/null && [ $i -lt 50 ]; do sleep 0.2; i=$((i+1)); done
  if is_server "${PID:-0}"; then kill "$PID" 2>/dev/null || true; fi
  case "$DATA" in "$STATE_DIR"/data.*) rm -rf "$DATA";; *) say "임시 폴더가 아니라 지우지 않았습니다.";; esac
  rm -f "$STATE" "$STATE_DIR/pid" "$AUTH_HEADER" "$EMPTY_ENV" "$RESTART_PID"
}
finish() {
  [ -f "$STATE" ] || { say "정리할 격리 서버가 없습니다."; return 0; }
  finish_quiet
  say "격리 서버를 끄고 임시 폴더를 지웠습니다."
}

# B단계(모델 호출): 승인 확인 없이는 아무것도 하지 않는다. 사용자가 이 대화에서 명시적으로 승인한 뒤에만 아래 두 조건을 모두 주고 실행한다.
model_check() {
  if [ "${ROUNDTABLE_LIVE_MODEL:-}" != "approved" ] || [ "${2:-}" != "--approved" ]; then
    say "B단계는 모델을 호출합니다(사용량 발생). 사용자의 명시적 승인 없이는 실행하지 않습니다."
    say "승인 뒤 실행 형식: ROUNDTABLE_LIVE_MODEL=approved scripts/dev/wo5-live-check.sh model-check --approved"
    exit 2
  fi
  load
  alive || die "격리 서버가 꺼져 있습니다."
  say "B단계 확인 항목(격리 서버에서 에이전트를 만들고 아래를 각각 한 번씩 시킵니다. 폴더 안은 수정되고 폴더 밖은 거부되어야 합니다):"
  say "  1) Claude 실행 담당: 작업 폴더 안 파일 수정 → 성공, 폴더 밖 쓰기 → 거부"
  say "  2) Gemini 실행 담당: 같은 두 가지(이 Mac에서만)"
  say "  3) Codex 관리 에이전트(on-request): 명령·파일 변경 허가가 결정함으로 오고 '이번만 허용'·'거절'·10분 자동 거절이 반영됨(마지막에)"
  say "각 항목은 화면($URL)에서 '에이전트 → 사용 가능한 에이전트'로 만든 뒤 '무엇을 할까요?'로 시작합니다. 결과를 이 터미널이 아니라 대화로 알려 주세요."
}

case "${1:-}" in
  host) host ;;
  next) next ;;
  finish) finish ;;
  status) load; show_status ;;      # 읽기 전용(next도 같은 내용을 보여 준다)
  _restart) restart_server ;;        # 내부용: 서버를 끈 단계가 자동으로 다시 켤 때 쓴다
  model-check) model_check "$@" ;;
  *) die "사용: $0 host | next | finish" ;;
esac
