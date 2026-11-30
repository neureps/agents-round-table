#!/bin/bash
# 원탁의 AI(Agent Roundtable) 설치 도우미. 받은 저장소 안에서 실행한다:
#   git clone REPO_URL && cd agents-round-table && ./scripts/install.sh
# 하는 일: Node(24.19 이상) 확인, ~/.config/agent-roundtable/local.env 예시 파일 만들기(없을 때만), 다음에 할 일 안내.
# 하지 않는 일: 저장소 갱신(git pull), Node 설치, 데이터 폴더·live 워크트리·LaunchAgent·터널·자동 시작 만들기, 로그인 자격 다루기.
# 쓰는 곳은 이 저장소와 ~/.config/agent-roundtable 뿐이다(저장소에는 아무것도 쓰지 않는다). 다시 실행해도 같은 결과다.
# 종료 코드: 0 성공, 2 Node 없음, 3 Node 버전 낮음.
set -euo pipefail
umask 077

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
CONFIG_DIR="${HOME:?HOME is required (HOME이 필요합니다)}/.config/agent-roundtable"
ENV_FILE="$CONFIG_DIR/local.env"
EXAMPLE="$ROOT/config/local.env.example"
NEED_MAJOR=24
NEED_MINOR=19
need="${NEED_MAJOR}.${NEED_MINOR}"
# 안내 언어: ROUNDTABLE_LANG(환경변수, 없으면 로컬 설정 파일) → 로케일. 규칙은 local-env.sh의 terminal_lang.
source "$ROOT/scripts/local-env.sh"
if [[ -z "${ROUNDTABLE_LANG+x}" && -f "${ROUNDTABLE_ENV_FILE:-$ENV_FILE}" ]]; then
  chosen=$(sed -nE 's/^[[:space:]]*ROUNDTABLE_LANG[[:space:]]*=[[:space:]]*(ko|en)[[:space:]]*$/\1/p' "${ROUNDTABLE_ENV_FILE:-$ENV_FILE}" | head -1)
  [[ -z "$chosen" ]] || ROUNDTABLE_LANG=$chosen
fi
RT_LANG=$(terminal_lang)

say() { printf '%s\n' "$*"; }
fail() { code=$1; shift; printf '%s: %s\n' "$(msg '중단' 'Stopped')" "$*" >&2; exit "$code"; }

say "$(msg '원탁의 AI 설치 확인(이 스크립트는 저장소를 갱신하지 않고 Node도 설치하지 않습니다)' 'Agents of the Round Table setup check (this script neither updates the repository nor installs Node)')"

# 1. Node 확인
if ! command -v node >/dev/null 2>&1; then
  fail 2 "$(msg "node를 찾을 수 없습니다. Node ${need} 이상이 필요합니다. 설치 방법: Homebrew는 'brew install node', 또는 공식 설치 파일(nodejs.org), 또는 nvm. 설치한 뒤 ./scripts/install.sh를 다시 실행하세요." "node was not found. Node ${need} or later is required. To install it: 'brew install node' with Homebrew, the official installer (nodejs.org), or nvm. Then run ./scripts/install.sh again.")"
fi
version=$(node --version 2>/dev/null || true)
if [[ ! "$version" =~ ^v([0-9]+)\.([0-9]+)\. ]]; then
  fail 3 "$(msg "node 버전을 읽지 못했습니다($version). Node ${need} 이상이 필요합니다." "Could not read the node version ($version). Node ${need} or later is required.")"
fi
major=${BASH_REMATCH[1]}
minor=${BASH_REMATCH[2]}
if (( major < NEED_MAJOR || (major == NEED_MAJOR && minor < NEED_MINOR) )); then
  fail 3 "$(msg "node ${version#v}는 너무 낮습니다. Node ${need} 이상이 필요합니다. 새 버전을 설치한 뒤(예: brew upgrade node, nvm install ${NEED_MAJOR}) 다시 실행하세요." "node ${version#v} is too old. Node ${need} or later is required. Install a newer version (for example brew upgrade node, nvm install ${NEED_MAJOR}) and run this again.")"
fi
say "Node: ${version#v} $(msg "(필요: ${need} 이상) 확인" "(required: ${need} or later) OK")"

# 2. 로컬 설정 예시(없을 때만). 값은 모두 주석이다. 이미 있는 파일은 건드리지 않는다.
if [[ -e "$ENV_FILE" ]]; then
  say "$(msg '로컬 설정: 이미 있어 그대로 둡니다' 'Local settings: the file already exists and is left as it is') ($ENV_FILE)"
elif [[ ! -f "$EXAMPLE" ]]; then
  say "$(msg "로컬 설정: 예시 파일($EXAMPLE)이 없어 만들지 않았습니다." "Local settings: nothing was created because the example file ($EXAMPLE) is missing.")"
elif grep -qvE '^[[:space:]]*(#.*)?$' "$EXAMPLE"; then
  fail 4 "$(msg '예시 파일에 주석이 아닌 줄이 있어 복사하지 않았습니다' 'The example file has lines that are not comments, so it was not copied'): $EXAMPLE"
else
  mkdir -p -m 700 "$CONFIG_DIR"
  cp "$EXAMPLE" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  say "$(msg '로컬 설정: 예시를 만들었습니다' 'Local settings: created from the example') ($ENV_FILE, $(msg '값은 모두 주석이라 아무것도 바뀌지 않습니다' 'every value is a comment, so nothing changes'))"
fi

# 3. 안내
case "$(uname -s)" in
  Darwin) platform="macOS" ;;
  Linux) platform="Linux/WSL" ;;
  *) platform="$(msg '이 운영체제' 'this system')" ;;
esac
say ""
say "$(msg "다음에 할 일(${platform}):" "Next steps (${platform}):")"
say "$(msg '  1) 쓸 공급자(Claude Code·Codex)의 CLI를 설치하고 CLI에서 구독 계정으로 로그인하세요. 이 스크립트는 로그인을 다루지 않습니다.' '  1) Install the CLI of the provider you will use (Claude Code or Codex) and sign in to it with your subscription account. This script does not handle sign-in.')"
say "$(msg "  2) 첫 화면 열기: cd \"$ROOT\" && npm start   (서버를 시작하고 브라우저에 5분·1회 로그인 링크를 엽니다. 설치 점검: npm run doctor)" "  2) Open the first screen: cd \"$ROOT\" && npm start   (starts the server and opens a one-time sign-in link, valid for 5 minutes, in your browser. Check the installation: npm run doctor)")"
if [[ "$(uname -s)" == Darwin ]]; then
  say "$(msg "  3) 터미널 없이 백그라운드로 쓰려면: \"$ROOT/scripts/roundtable-up.sh\" (자동 시작 등록은 하지 않습니다. docs/RUNNING.md)" "  3) To run in the background without a terminal: \"$ROOT/scripts/roundtable-up.sh\" (it does not register automatic start. docs/RUNNING.en.md)")"
else
  say "$(msg "  3) ${platform}에서는 서비스를 만들지 않았습니다. 상시 실행이 필요하면 docs/RUNNING.md의 서비스 안내를 보세요." "  3) No service was created on ${platform}. If it must run all the time, see the service section of docs/RUNNING.en.md.")"
fi
say "$(msg '운영 중인 앱을 갱신하는 방법은 docs/RUNNING.md의 "운영 업데이트"와 scripts/roundtable-update.sh를 보세요.' 'To update a running installation, see the update section of docs/RUNNING.en.md and scripts/roundtable-update.sh.')"
