#!/bin/bash
# 운영 Mac 앱을 검토 통과 커밋으로 옮긴다. 사용법: scripts/roundtable-update.sh COMMIT_HASH | release
# Mac 전용이고 roundtable-up.sh로 띄운 앱만 옮긴다. WSL·Linux(systemd 등)는 거절하고 안내만 한다.
# 순서: 시작 전 점검 → 내리고(roundtable-down.sh --keep-tunnel) → 내려갔는지 확인 → git fetch → git checkout --detach <커밋>
#       → 올리고(roundtable-up.sh) → 새 프로세스가 올라왔는지 확인.
# 서버가 public/을 요청마다 디스크에서 읽으므로 checkout은 반드시 앱을 내린 뒤에 한다.
# 조건: 커밋 해시(7~40자리 16진수) 또는 이름 release 하나만 받는다(생략·다른 브랜치·태그 이름은 거절). 작업 트리가 깨끗하지 않으면 거절한다.
# release는 기획이 두 리뷰(플래너·WSL)를 통과한 커밋에 붙여 origin에 올린 태그(refs/tags/release)다. 스크립트는 이 태그만 받아 해시로
# 풀고(앱을 건드리기 전) 그 뒤는 해시를 준 것과 같다. 태그를 만들지는 않는다.
# 점검: 대상 포트(ROUNDTABLE_PORT, 기본 4317)에서 listen 중인 프로세스가 이 데이터 폴더의 connection.json pid와 같아야 한다.
#       다른 방식(다른 데이터 폴더·systemd 등)으로 뜬 앱이면 아무것도 건드리지 않고 거절한다.
# 데이터 폴더·포트·로컬 설정은 건드리지 않는다(down·up 스크립트와 같은 환경에서 읽는다). pull·reset·clean은 쓰지 않는다.
# 내린 뒤 실패하면 이전 커밋 그대로 다시 올리고, 올린 뒤 새 프로세스가 확인되지 않으면 앱을 다시 내려 포트가 비었을 때만
# 이전 커밋으로 되돌려 다시 올린다(포트가 남아 있으면 되돌리지 않고 수동 확인을 안내한다). 올린 뒤 기다리는 시간: ROUNDTABLE_UPDATE_WAIT초(기본 15).
# 같은 커밋으로 다시 실행해도 같은 결과다(이미 그 커밋이면 아무것도 하지 않는다).
# ROUNDTABLE_UPDATE_WAIT는 1~120 정수(초)여야 하고 아니면 시작 전에 거절한다(exit 2). main에 없는 커밋은 40자리 해시여야 따로 받는다.
# 종료 코드: 0 성공(또는 이미 그 커밋), 2 사용법, 3 작업 트리가 깨끗하지 않음, 4 내리지 못함, 5 fetch 실패, 6 그 커밋 없음(release 태그 없음 포함),
#           7 checkout 실패, 8 올리지 못함(또는 새 프로세스 확인 실패, 이전 커밋으로 되돌림), 9 Mac이 아님,
#           10 이 스크립트로 띄운 앱이 아님, 11 DB 백업 실패(커밋을 옮기지 않았고 앱은 이전 커밋 그대로 다시 올렸다).
# 앱을 내린 뒤 커밋을 확인하고 checkout하기 전에 데이터 폴더의 DB를 백업한다(scripts/backup-db.mjs: <데이터 폴더>/backups/pre-<새 커밋 7자리>-<시각>.sqlite, WAL 포함 일관 스냅샷,
# integrity_check 통과 확인, journal-history 복사, 폴더 0700·파일 0600). 실패하면 중단한다. 되돌리기(undo)는 백업을 자동으로 복원하지 않고 위치만 알린다.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=scripts/local-env.sh
source "$ROOT/scripts/local-env.sh"
load_local_env
RT_LANG=$(terminal_lang)      # 안내 언어(로컬 설정 파일의 ROUNDTABLE_LANG을 읽은 뒤에 정한다)
DATA_DIR=${ROUNDTABLE_DATA_DIR:-"$HOME/Library/Application Support/AgentRoundtable"}
PORT=${ROUNDTABLE_PORT:-4317}
NODE_BIN=${ROUNDTABLE_NODE:-$(command -v node || true)}
CONNECTION="$DATA_DIR/connection.json"
READ_PID='try { const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pid; if (Number.isInteger(p)) console.log(p); } catch {}'

say() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
fail() { code=$1; shift; say "$(msg '중단' 'Stopped'): $*" >&2; exit "$code"; }
conn_pid() { if [[ -f "$CONNECTION" && -n "$NODE_BIN" ]]; then "$NODE_BIN" -e "$READ_PID" "$CONNECTION"; fi; }
listen_pid() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true; }

[[ $# -eq 1 && ( "$1" == release || "$1" =~ ^[0-9a-fA-F]{7,40}$ ) ]] || fail 2 \
  "$(msg '사용법: scripts/roundtable-update.sh COMMIT_HASH | release  (검토를 통과한 커밋의 해시를 7~40자리로 명시하거나 release 태그를 쓰세요. 다른 이름이나 생략은 받지 않습니다)' 'Usage: scripts/roundtable-update.sh COMMIT_HASH | release  (give the 7 to 40 character hash of a commit that passed review, or use the release tag. No other name, and no omission, is accepted)')"
TARGET=$1
if [[ "$(uname)" != Darwin ]]; then
  fail 9 "$(msg '이 스크립트는 Mac에서 roundtable-up.sh로 띄운 앱만 옮깁니다. WSL·Linux: 운영 체크아웃을 검토 통과 커밋으로 옮긴 뒤 ' 'This script only moves an app started with roundtable-up.sh on a Mac. WSL/Linux: move the production checkout to a commit that passed review, then')" \
    "$(msg 'systemctl --user restart <서비스>는 직접 실행하세요(아무것도 바꾸지 않았습니다).' 'run systemctl --user restart <service> yourself (nothing was changed).')"
fi
[[ "$PORT" =~ ^[0-9]+$ ]] || fail 2 "$(msg "포트를 확인하세요: $PORT" "Check the port: $PORT")"
WAIT=${ROUNDTABLE_UPDATE_WAIT:-15}
[[ "$WAIT" =~ ^[1-9][0-9]{0,2}$ ]] && (( WAIT <= 120 )) || fail 2 "$(msg "ROUNDTABLE_UPDATE_WAIT는 1~120 사이 정수(초)여야 합니다: $WAIT" "ROUNDTABLE_UPDATE_WAIT must be an integer from 1 to 120 (seconds): $WAIT")"
[[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || fail 2 "$(msg 'node를 찾을 수 없습니다. ROUNDTABLE_NODE에 실행 파일 경로를 지정하세요.' 'node was not found. Set ROUNDTABLE_NODE to the path of the executable.')"
git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail 2 "$(msg "$ROOT 는 git 저장소가 아닙니다." "$ROOT is not a git repository.")"
if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  fail 3 "$(msg '작업 트리에 커밋되지 않은 변경이 있어 옮기지 않았습니다. 변경을 커밋하거나 되돌린 뒤 다시 실행하세요(앱은 그대로 실행 중입니다).' 'The working tree has uncommitted changes, so nothing was moved. Commit or revert the changes and run this again (the app was left as it is).')"
fi
PREV=$(git -C "$ROOT" rev-parse HEAD)

# release 태그를 해시로 푼다(앱은 아직 그대로다). 원격에 없으면 6, 가져오지 못하면 5.
if [[ "$TARGET" == release ]]; then
  REMOTE_TAG=$(git -C "$ROOT" ls-remote --tags origin refs/tags/release 2>/dev/null) \
    || fail 5 "$(msg 'release 태그를 확인하지 못했습니다(네트워크·인증을 확인하세요). 아무것도 바꾸지 않았습니다.' 'Could not check the release tag (check the network and authentication). Nothing was changed.')"
  [[ -n "$REMOTE_TAG" ]] || fail 6 "$(msg 'release 태그가 아직 없습니다(기획이 검토 통과 커밋에 붙인 뒤에 쓸 수 있습니다). 아무것도 바꾸지 않았습니다.' 'There is no release tag yet (it can be used after it is put on a commit that passed review). Nothing was changed.')"
  git -C "$ROOT" fetch --quiet --no-tags --force origin +refs/tags/release:refs/tags/release \
    || fail 5 "$(msg 'release 태그를 가져오지 못했습니다(네트워크·인증을 확인하세요). 아무것도 바꾸지 않았습니다.' 'Could not fetch the release tag (check the network and authentication). Nothing was changed.')"
  TARGET=$(git -C "$ROOT" rev-parse --verify --quiet "refs/tags/release^{commit}") \
    || fail 6 "$(msg 'release 태그가 커밋을 가리키지 않습니다. 아무것도 바꾸지 않았습니다.' 'The release tag does not point at a commit. Nothing was changed.')"
  say "$(msg "release 태그: ${TARGET:0:7}" "Release tag: ${TARGET:0:7}")"
fi

# 이미 그 커밋이면 앱도 건드리지 않는다.
if FULL=$(git -C "$ROOT" rev-parse --verify --quiet "${TARGET}^{commit}") && [[ "$FULL" == "$PREV" ]]; then
  say "$(msg "이미 ${PREV:0:7} 입니다. 아무것도 바꾸지 않았습니다." "Already at ${PREV:0:7}. Nothing was changed.")"
  exit 0
fi

# 앱을 건드리기 전 점검: 포트를 잡은 프로세스가 이 데이터 폴더의 connection.json 앱이어야 한다(없으면 올리기만 한다).
OLD_PID=$(listen_pid)
if [[ -n "$OLD_PID" && "$(conn_pid)" != "$OLD_PID" ]]; then
  fail 10 "$(msg "포트 $PORT 를 잡은 프로세스(pid $OLD_PID)가 이 데이터 폴더($DATA_DIR)의 앱이 아닙니다. roundtable-up.sh로 띄운 앱만 옮깁니다. " "The process holding port $PORT (pid $OLD_PID) is not the app of this data folder ($DATA_DIR). Only an app started with roundtable-up.sh is moved.")" \
    "$(msg '다른 데이터 폴더나 서비스로 뜬 앱이면 직접 옮기세요(아무것도 바꾸지 않았습니다).' 'If the app runs from another data folder or as a service, move it yourself (nothing was changed).')"
fi

line=$(git -C "$ROOT" log -1 --oneline "$PREV" || true)
say "$(msg "이전 커밋: $line" "Previous commit: $line")"
"$ROOT/scripts/roundtable-down.sh" --keep-tunnel || fail 4 "$(msg '앱을 내리지 못해 아무것도 옮기지 않았습니다.' 'Could not stop the app, so nothing was moved.')"
STILL=$(listen_pid)
[[ -z "$STILL" ]] || fail 4 "$(msg "앱을 내린 뒤에도 포트 $PORT 를 pid $STILL 가 잡고 있어 아무것도 옮기지 않았습니다(앱이 이미 내려갔을 수 있으니 상태를 확인하세요)." "Port $PORT is still held by pid $STILL after stopping the app, so nothing was moved (the app may already be down, so check its state).")"

# 올린 뒤 새 프로세스가 포트를 잡고 connection.json과 일치하는지 기다린다(restore·undo·마지막 확인이 함께 쓴다).
wait_app() {
  local p seconds=$WAIT
  for _ in $(seq 1 "$seconds"); do
    p=$(listen_pid)
    if [[ -n "$p" && "$(conn_pid)" == "$p" ]]; then printf '%s' "$p"; return 0; fi
    sleep 1
  done
  return 1
}
BACKUP_NOTE=""
# 내린 뒤의 실패는 이전 커밋 그대로 다시 올려 서비스가 끊긴 채로 남지 않게 한다.
restore() {
  [[ -z "$BACKUP_NOTE" ]] || say "$BACKUP_NOTE"
  say "$(msg "이전 커밋(${PREV:0:7}) 그대로 다시 올립니다." "Starting the previous commit (${PREV:0:7}) again, unchanged.")"
  "$ROOT/scripts/roundtable-up.sh" || say "$(msg '다시 올리지 못했습니다. 직접 실행하세요: scripts/roundtable-up.sh' 'Could not start it again. Run it yourself: scripts/roundtable-up.sh')" >&2
  local holder
  if holder=$(wait_app); then
    say "$(msg "이전 커밋(${PREV:0:7}) 그대로 다시 올렸습니다(pid $holder)." "The previous commit (${PREV:0:7}) is running again, unchanged (pid $holder).")" >&2
  else
    say "$(msg '수동 확인 필요: 앱이 올라왔는지 확인하지 못했습니다. scripts/roundtable-up.sh 로 직접 올리세요.' 'Manual check needed: could not confirm that the app started. Start it yourself with scripts/roundtable-up.sh.')" >&2
  fi
}
git -C "$ROOT" fetch --quiet --no-tags origin main || { restore; fail 5 "$(msg 'git fetch에 실패했습니다(네트워크·인증을 확인하세요). 커밋은 옮기지 않았습니다.' 'git fetch failed (check the network and authentication). The commit was not moved.')"; }
if ! FULL=$(git -C "$ROOT" rev-parse --verify --quiet "${TARGET}^{commit}"); then
  # main에 없는 커밋(검토 브랜치 등)일 수 있으니 그 커밋만 한 번 더 받아 본다.
  if [[ ${#TARGET} -ne 40 ]]; then
    restore
    fail 6 "$(msg "커밋 $TARGET 이(가) origin/main에 없습니다. main에 없는 커밋은 40자리 해시를 쓰세요(축약 해시로는 따로 받을 수 없습니다). 커밋은 옮기지 않았습니다." "Commit $TARGET is not on origin/main. For a commit that is not on main, use the 40 character hash (it cannot be fetched by a short hash). The commit was not moved.")"
  fi
  git -C "$ROOT" fetch --quiet --no-tags origin "$TARGET" 2>/dev/null || true
  FULL=$(git -C "$ROOT" rev-parse --verify --quiet "${TARGET}^{commit}") \
    || { restore; fail 6 "$(msg "커밋 $TARGET 을(를) 찾지 못했습니다(해시를 확인하세요). 커밋은 옮기지 않았습니다." "Commit $TARGET was not found (check the hash). The commit was not moved.")"; }
fi
if ! git -C "$ROOT" merge-base --is-ancestor "$FULL" refs/remotes/origin/main 2>/dev/null; then
  say "$(msg "경고: ${FULL:0:7} 은 origin/main에 포함된 커밋이 아닙니다. 검토를 통과한 커밋이 맞는지 다시 확인하세요(계속 진행합니다)." "Warning: ${FULL:0:7} is not a commit contained in origin/main. Check again that it is a commit that passed review (continuing).")" >&2
fi
# 커밋을 확인한 뒤(없는 해시에는 백업만 남지 않게) checkout 전에, 앱이 내려가 DB가 조용한 상태에서 백업한다. 실패하면 옮기지 않고 이전 커밋 그대로 다시 올린다.
BACKUP_NOTE=""
BACKUP_OUT=$("$NODE_BIN" "$ROOT/scripts/backup-db.mjs" "$DATA_DIR" "${FULL:0:7}" 2>&1) \
  || { restore; fail 11 "$(msg 'DB 백업에 실패해 커밋을 옮기지 않았습니다(앱은 이전 커밋 그대로 다시 올렸습니다).' 'The database backup failed, so the commit was not moved (the app was started again on the previous commit).') ${BACKUP_OUT##*$'\n'}"; }
BACKUP_LINE=$(printf '%s\n' "$BACKUP_OUT" | tail -n 1)
say "$(msg "DB 백업: ${BACKUP_LINE#BACKUP }" "Database backup: ${BACKUP_LINE#BACKUP }")"
[[ "$BACKUP_LINE" == BACKUP\ * ]] && BACKUP_NOTE="$(msg "데이터 백업은 ${BACKUP_LINE#BACKUP } 에 있습니다(자동으로 복원하지 않습니다)." "The data backup is at ${BACKUP_LINE#BACKUP } (it is not restored automatically).")"
git -C "$ROOT" checkout --quiet --detach "$FULL" || { restore; fail 7 "$(msg 'checkout에 실패했습니다. 커밋은 옮기지 않았습니다.' 'checkout failed. The commit was not moved.')"; }
line=$(git -C "$ROOT" log -1 --oneline || true)
say "$(msg "옮김: $line" "Moved to: $line")"

# 올린 뒤에는 새 프로세스가 포트를 잡고 connection.json과 일치하는지 확인한다(roundtable-up.sh는 준비되면 0을 돌려주지만 짧게 더 기다려 본다).
# 아니면 옛 코드가 남은 것이므로 먼저 앱을 다시 내려 포트가 비는지 확인하고, 비었을 때만 이전 커밋으로 되돌려 올린다.
# 포트가 남아 있으면 checkout하지 않는다(새 코드의 서버가 뜬 채 public/만 옛 코드가 되는 섞인 상태를 만들지 않는다).
undo() {
  say "$(msg "$1 이전 커밋(${PREV:0:7})으로 되돌립니다." "$1 Rolling back to the previous commit (${PREV:0:7}).")" >&2
  [[ -z "$BACKUP_NOTE" ]] || say "$BACKUP_NOTE" >&2
  "$ROOT/scripts/roundtable-down.sh" --keep-tunnel || say "$(msg '앱을 내리지 못했을 수 있습니다.' 'The app may not have been stopped.')" >&2
  local holder
  holder=$(listen_pid)
  if [[ -n "$holder" ]]; then
    local current
    current=$(git -C "$ROOT" rev-parse --short HEAD || true)
    say "$(msg "수동 확인 필요: 포트 $PORT 를 pid $holder 가 잡고 있어 되돌리지 않았습니다(현재 커밋 $current). " "Manual check needed: port $PORT is held by pid $holder, so it was not rolled back (current commit $current).")" \
      "$(msg "프로세스를 확인해 직접 내린 뒤 git -C \"$ROOT\" checkout --detach $PREV 와 scripts/roundtable-up.sh 를 실행하세요." "Check the process and stop it yourself, then run git -C \"$ROOT\" checkout --detach $PREV and scripts/roundtable-up.sh.")" >&2
    exit 8
  fi
  git -C "$ROOT" checkout --quiet --detach "$PREV" || {
    say "$(msg "수동 확인 필요: 이전 커밋으로 되돌리지 못했습니다. git -C \"$ROOT\" checkout --detach $PREV 와 scripts/roundtable-up.sh 를 실행하세요." "Manual check needed: could not roll back to the previous commit. Run git -C \"$ROOT\" checkout --detach $PREV and scripts/roundtable-up.sh.")" >&2
    exit 8
  }
  "$ROOT/scripts/roundtable-up.sh" || true
  if holder=$(wait_app); then
    say "$(msg "이전 커밋(${PREV:0:7})으로 되돌려 다시 올렸습니다(pid $holder). 새 커밋 적용은 실패했습니다." "Rolled back to the previous commit (${PREV:0:7}) and started it again (pid $holder). Applying the new commit failed.")" >&2
  else
    say "$(msg "수동 확인 필요: 이전 커밋(${PREV:0:7})으로 되돌렸지만 앱이 올라왔는지 확인하지 못했습니다. scripts/roundtable-up.sh 로 직접 올리세요." "Manual check needed: rolled back to the previous commit (${PREV:0:7}), but could not confirm that the app started. Start it yourself with scripts/roundtable-up.sh.")" >&2
  fi
  exit 8
}
"$ROOT/scripts/roundtable-up.sh" || undo "$(msg '올리지 못했습니다.' 'Could not start the app.')"
NEW_PID=$(wait_app || true)
if [[ -z "$NEW_PID" || "$NEW_PID" == "$OLD_PID" ]]; then
  seen=$(listen_pid || true)
  none=$(msg '없음' 'none')
  undo "$(msg "새 프로세스가 올라왔는지 확인하지 못했습니다(포트 $PORT 의 pid: ${seen:-$none}, 이전 pid: ${OLD_PID:-$none})." "Could not confirm that a new process started (pid on port $PORT: ${seen:-$none}, previous pid: ${OLD_PID:-$none}).")"
fi
say "$(msg "완료: ${PREV:0:7} → ${FULL:0:7}. 새 pid $NEW_PID. 데이터 폴더·포트는 바꾸지 않았습니다. 되돌리려면 같은 명령에 이전 커밋($PREV)을 쓰세요. ${BACKUP_NOTE}" "Done: ${PREV:0:7} → ${FULL:0:7}. New pid $NEW_PID. The data folder and port were not changed. To go back, run the same command with the previous commit ($PREV). ${BACKUP_NOTE}")"
