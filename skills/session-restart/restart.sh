#!/usr/bin/env bash
# 실행 중인 Claude Code 대화형 세션을 모아 두었다가, 터미널(또는 기기)을 다시 시작한 뒤 한 번에 다시 연다.
# macOS(Terminal.app)와 Linux(ptyxis·gnome-terminal) 겸용. bash 3.2 이상.
#   save        : 지금 돌고 있는 세션(폴더·세션 ID·이름·추가 옵션)을 목록 파일에 저장
#   list        : 저장된 목록 보기
#   open [--rc] : 목록의 세션을 창마다 `claude --resume <ID>`로 다시 열기
#                 --rc 를 주면 `--remote-control <이름>`을 붙여 Remote Control도 켠다(Linux 기본값, --no-rc로 끔)
# 목록 파일: ~/.claude/session-restart/sessions.tsv (탭 구분: 폴더, 세션 ID, 이름, 추가 옵션)
set -u
STATE_DIR="$HOME/.claude/session-restart"
LIST="$STATE_DIR/sessions.tsv"
PROJ="$HOME/.claude/projects"
OS="$(uname -s)"
mkdir -p "$STATE_DIR"

enc() { printf '%s' "$1" | sed 's/[^A-Za-z0-9]/-/g'; }

title_of() { # $1 = jsonl 경로
  local t
  t=$(grep -o '"customTitle":"[^"]*"' "$1" 2>/dev/null | tail -1 | sed 's/.*:"//; s/"$//')
  [ -z "$t" ] && t=$(grep -o '"agentName":"[^"]*"' "$1" 2>/dev/null | tail -1 | sed 's/.*:"//; s/"$//')
  printf '%s' "${t:--}"
}

cwd_of() { # $1 = pid
  if [ "$OS" = Linux ]; then readlink "/proc/$1/cwd" 2>/dev/null
  else lsof -a -p "$1" -d cwd -Fn 2>/dev/null | grep '^n' | cut -c2-; fi
}

mtime_of() {
  if [ "$OS" = Linux ]; then date -r "$1" '+%Y-%m-%d %H:%M'
  else stat -f '%Sm' -t '%Y-%m-%d %H:%M' "$1"; fi
}

cmd_save() {
  local tmp="$LIST.tmp" claimed="" pid args cwd id extra jsonl cand dir want p n
  : > "$tmp"
  # 대화형 claude 본체만: 인자 첫 단어가 claude 이고 bg-spare·bg-pty-host·-p(헤드리스)가 아닌 것
  while read -r pid args; do
    [ "$pid" = "$$" ] && continue
    case "$args" in claude|"claude "*) ;; *) continue ;; esac
    case "$args" in *bg-spare*|*bg-pty-host*|*" -p "*|*" --print"*) continue ;; esac
    cwd=$(cwd_of "$pid"); [ -z "$cwd" ] && continue
    id=$(printf '%s' "$args" | grep -oE -- '--resume[ =][0-9a-f-]{36}' | grep -oE '[0-9a-f-]{36}')
    # --resume <ID>, 빈 --resume, --continue/-c, --remote-control [이름] 은 다시 열 때 새로 붙이므로 뺀다
    extra=$(printf '%s' "$args" | sed -E 's/^claude ?//; s/--resume([ =][0-9a-f-]{36})? ?//; s/(--continue|-c)( |$)//; s/--remote-control( [^-][^ ]*)? ?//; s/ +$//')
    if [ -z "$id" ]; then
      # ID 없이 시작한 세션: 그 폴더의 가장 최근 대화 기록 중 아직 안 쓴 것
      for jsonl in $(ls -t "$PROJ/$(enc "$cwd")"/*.jsonl 2>/dev/null); do
        cand=$(basename "$jsonl" .jsonl)
        case "$claimed" in *"$cand"*) continue ;; esac
        id=$cand; break
      done
    fi
    [ -z "$id" ] && { echo "건너뜀: pid $pid ($cwd) 세션 ID를 찾지 못함" >&2; continue; }
    claimed="$claimed $id"
    jsonl=$(ls "$PROJ"/*/"$id.jsonl" 2>/dev/null | head -1)
    # resume은 대화 기록이 있는 프로젝트 폴더에서 해야 찾힌다
    dir="$cwd"
    if [ -n "$jsonl" ] && [ "$(basename "$(dirname "$jsonl")")" != "$(enc "$cwd")" ]; then
      want=$(basename "$(dirname "$jsonl")"); p="$cwd"
      while [ "$p" != "/" ]; do [ "$(enc "$p")" = "$want" ] && { dir="$p"; break; }; p=$(dirname "$p"); done
    fi
    printf '%s\t%s\t%s\t%s\n' "$dir" "$id" "$( [ -n "$jsonl" ] && title_of "$jsonl" || printf -- -)" "$extra" >> "$tmp"
  done < <(ps -axo pid=,args=)
  sort -u -t$'\t' -k2,2 "$tmp" | sort -t$'\t' -k3 > "$LIST"; rm -f "$tmp"
  n=$(wc -l < "$LIST" | tr -d ' ')
  echo "저장: ${n}개 → $LIST"; cmd_list
}

cmd_list() {
  [ -s "$LIST" ] || { echo "저장된 목록이 없습니다. 먼저 save 를 실행하세요."; return 1; }
  echo "저장 시각: $(mtime_of "$LIST")"
  awk -F'\t' '{printf "  %-24s %s  %s %s\n", $3, $2, $1, $4}' "$LIST"
}

open_window() { # $1 = 실행할 셸 명령
  if [ "$OS" = Darwin ]; then
    local esc=${1//\"/\\\"}
    osascript -e "tell application \"Terminal\" to do script \"$esc\"" >/dev/null
  elif command -v ptyxis >/dev/null 2>&1; then
    ptyxis --new-window -- bash -lc "$1; exec bash" >/dev/null 2>&1 &
  elif command -v gnome-terminal >/dev/null 2>&1; then
    gnome-terminal --window -- bash -lc "$1; exec bash" >/dev/null 2>&1 &
  else
    echo "터미널 앱을 찾지 못했습니다. 직접 실행: $1"; return 1
  fi
}

state_of() { # $1 = 세션 ID, $2 = 폴더 → open | maybe | closed
  # ps 출력에서 첫 단어가 claude인 줄만 본다(grep·awk 자신이 잡히지 않게).
  local pid args
  while read -r pid args; do
    case "$args" in claude|"claude "*) ;; *) continue ;; esac
    case "$args" in *bg-spare*|*bg-pty-host*) continue ;; esac
    case "$args" in *"$1"*) echo open; return ;; esac
  done < <(ps -axo pid=,args=)
  # ID 없이 연 세션(claude, claude --resume 선택 화면)이 같은 폴더에 있으면 이 세션일 수 있다
  while read -r pid args; do
    case "$args" in claude|"claude "*) ;; *) continue ;; esac
    case "$args" in *bg-spare*|*bg-pty-host*) continue ;; esac
    printf '%s' "$args" | grep -qE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' && continue
    [ "$(cwd_of "$pid")" = "$2" ] && { echo maybe; return; }
  done < <(ps -axo pid=,args=)
  echo closed
}

cmd_open() {
  local rc=0 n=0 dir id name extra cl line
  [ "$OS" = Linux ] && rc=1
  [ "${1:-}" = "--rc" ] && rc=1
  [ "${1:-}" = "--no-rc" ] && rc=0
  [ -s "$LIST" ] || { echo "저장된 목록이 없습니다."; return 1; }
  cl=$(command -v claude || echo "$HOME/.local/bin/claude")
  while IFS=$'\t' read -r dir id name extra; do
    [ -d "$dir" ] || { echo "건너뜀: $name 폴더 없음 $dir"; continue; }
    case "$(state_of "$id" "$dir")" in
      open) echo "이미 열려 있음: $name"; continue ;;
      maybe) echo "건너뜀: $name — 같은 폴더($dir)에 ID 없이 연 claude가 있어 이 세션일 수 있음. 아니면 직접 실행: cd '$dir' && claude --resume $id"; continue ;;
    esac
    line="cd '$dir' && '$cl' --resume $id${extra:+ $extra}"
    if [ "$rc" = 1 ]; then
      if [ "$name" != "-" ]; then line="$line --remote-control '$name'"; else line="$line --remote-control"; fi
    fi
    open_window "$line" && { echo "열림: $name ($dir)"; n=$((n+1)); }
    sleep 1
  done < "$LIST"
  [ "$OS" = Darwin ] && osascript -e 'tell application "Terminal" to activate' >/dev/null
  echo "열기 완료: ${n}개"
}

case "${1:-}" in
  save) cmd_save ;;
  list) cmd_list ;;
  open) shift; cmd_open "${1:-}" ;;
  *) echo "사용: restart.sh save|list|open [--rc|--no-rc]"; exit 2 ;;
esac
