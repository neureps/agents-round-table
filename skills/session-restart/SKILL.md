---
name: session-restart
description: Mac Terminal을 완전히 종료하거나 Linux 기기를 재부팅하기 전에 실행 중인 Claude Code 세션 목록을 저장하고, 다시 연 뒤 모든 세션을 원래 대화 그대로 한 번에 다시 연다(Linux는 Remote Control까지 자동으로 켬). 「세션 재시작」, 「세션 다시 열기」, 「Terminal 재시작」, 「재부팅 전 세션 저장」, 「세션 모아뒀다 한 번에 실행」 요청에 사용한다.
---

# 세션 재시작

Terminal.app을 끄거나 Linux 기기를 재부팅하면 그 안의 Claude Code 세션이 모두 끝난다. 이 스킬은 끄기 전에 세션 목록을 저장하고, 다시 연 뒤 세션마다 `claude --resume <세션 ID>`로 원래 대화를 잇는다.

스크립트: `~/.claude/skills/session-restart/restart.sh` (bash, macOS·Linux 겸용)
목록 파일: `~/.claude/session-restart/sessions.tsv` (폴더, 세션 ID, 이름, 추가 옵션; 탭 구분)
설치 위치: Mac(`~/.claude/skills/session-restart/`)과 Linux 기기(같은 경로). 한쪽을 고치면 다른 쪽에도 복사한다.

## 절차

1. **저장(끄기·재부팅 전).** 대상 기기에서 아래를 실행하고 목록을 사용자에게 보여 준다. 원격 기기면 ssh로 실행해도 된다.
   ```
   bash ~/.claude/skills/session-restart/restart.sh save
   ```
   - 대화형 `claude` 본체만 모은다. 백그라운드 데몬(bg-spare·bg-pty-host)과 헤드리스(`-p`)는 뺀다.
   - `--resume` 없이(또는 ID 없이) 시작한 세션은 그 폴더의 가장 최근 대화 기록으로 ID를 추정한다. 같은 폴더에 그런 세션이 여럿이면 틀릴 수 있으니 이름 열을 확인하게 한다.
   - 다른 기기의 세션은 그 기기에서 따로 저장한다.
2. **사용자에게 알릴 것.**
   - 각 세션이 하던 일을 마치고 대기 상태일 때 끈다. 작업 도중에 끄면 그 턴은 끊긴다. 재부팅 전에는 각 세션에 진행 중인 작업 정리를 먼저 알린다.
   - 권한만 바꾸려는 경우(Mac 이동식 볼륨 등) 먼저 끄지 않고 설정을 바꿔 보게 한다.
   - 이 세션도 함께 끝날 수 있다. 사용자가 다시 열어야 한다.
3. **다시 열기(Terminal 재실행·재부팅 뒤, 사용자가 그 기기의 새 터미널 창에서).**
   ```
   bash ~/.claude/skills/session-restart/restart.sh open
   ```
   - 세션마다 새 터미널 창을 하나씩 연다. macOS는 Terminal.app(osascript `do script`, 접근성 권한 불필요), Linux는 ptyxis 또는 gnome-terminal. Linux는 그래픽 로그인 뒤 그 데스크톱의 터미널에서 실행해야 창이 뜬다.
   - Linux는 기본으로 `--remote-control <이름>`을 붙여 Remote Control을 켠다(`open --no-rc`로 끔). macOS는 기본으로 붙이지 않는다(`open --rc`로 켬).
   - 이미 같은 ID로 열려 있는 세션은 건너뛴다(중복 방지). 폴더가 없으면 건너뛴다.
4. **확인.** 다시 열린 세션에서 `restart.sh list`로 목록을 보고, 피어 목록(ListAgents)과 대조한다.

## 주의

- 목록은 저장 시점의 스냅샷이다. 끄기 직전에 다시 `save`한다.
- `open`은 사용자가 직접 실행한다. 세션 안에서 대신 실행하지 않는다(창이 열리는 외부 동작이고, 이미 열린 세션과 중복될 수 있다).
- 목록 파일은 덮어쓴다. 이전 목록이 필요하면 미리 복사한다.
- 하위 명령: `save`, `list`, `open [--rc|--no-rc]`.
