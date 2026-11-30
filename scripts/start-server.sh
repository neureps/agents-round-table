#!/bin/bash
# 운영 서버를 터미널에서 띄운다(사용자 결정 2026-11-25: launchd로 옮기지 않고 터미널 방식을 유지). 사용: scripts/start-server.sh <release 폴더> <로그 파일> [node 경로]
# 하는 일 둘: ① 서버를 호출한 셸의 프로세스 그룹에서 떼어(setsid가 있으면 setsid, perl이 있으면 perl의 setsid, 없으면 nohup만) 호출한 명령이 끝나도 살아 있게 한다.
#            ② 에이전트 세션이 셸에 붙여 둔 변수(CLAUDE_CODE_* 세션 id·메시지 소켓·토큰, CLAUDECODE, CLAUDE_PID, CLAUDE_EFFORT, AI_AGENT)는 서버로 넘기지 않는다: 서버가 띄우는 에이전트에 그 세션의 식별·토큰이 그대로 넘어가던 것을 막는다(운영체제와 무관).
# 터미널 창·앱을 닫는 경우: 서버는 터미널(tty)이 없는 별도 세션이라 그 터미널의 프로세스를 모두 끝내도 산다(2026-11-29 가짜 터미널로 확인, 실제 Terminal 앱 종료는 아직 시험하지 않았다. 2026-11-25에는 Terminal 종료 5초 뒤 서버가 SIGTERM을 받았다). 맥을 다시 켜면 서버는 끝나고 저절로 다시 뜨지 않는다. 내려가면 서버 감시가 알린다.
# launchd로 소유하게 하는 방법은 macOS 전용이라 쓰지 않는다: config/launchd/com.roundtable.server.plist.example과 docs/RUNNING.md의 「나중에 고려」에 남겨 두었다.
set -uo pipefail
DIR=${1:?release 폴더}; LOG=${2:?로그 파일}; NODE=${3:-$(command -v node)}
say() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
[[ -d "$DIR" && -x "$NODE" ]] || { say "중단: release 폴더나 node를 확인하세요(${DIR}, ${NODE})"; exit 2; }
touch "$LOG"; chmod 600 "$LOG" 2>/dev/null || true

UNSET=()
while IFS='=' read -r name _; do [[ "$name" =~ ^(CLAUDE_CODE_.*|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT)$ ]] && UNSET+=(-u "$name"); done < <(env)
LAUNCH=()
if command -v setsid >/dev/null 2>&1; then LAUNCH=(setsid)
elif command -v perl >/dev/null 2>&1; then LAUNCH=(perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV')
fi
# 빈 배열은 bash 3.2(macOS 기본)에서 set -u와 함께 쓰면 오류라 ${배열[@]+...} 꼴로 푼다(세션 변수가 없는 일반 터미널에서 서버가 안 뜨던 오류를 시험이 잡았다).
# exec: 뒤에서 도는 bash가 서버로 바뀌어야 부르는 셸의 프로세스 그룹에 아무것도 남지 않고 호출자의 출력도 바로 닫힌다(2026-11-29: 남은 bash가 서버가 끝날 때까지 출력을 붙들었다).
( cd "$DIR" && exec nohup env ${UNSET[@]+"${UNSET[@]}"} ${LAUNCH[@]+"${LAUNCH[@]}"} "$NODE" src/cli.js serve --no-open >> "$LOG" 2>&1 < /dev/null ) &
disown $! 2>/dev/null || true
exit 0
