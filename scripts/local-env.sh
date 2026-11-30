# 로컬 전용 설정 파일(KEY=VALUE)을 읽는다. roundtable-up.sh·roundtable-down.sh가 source 한다(src/core/local-env.js와 같은 규칙).
# 형식에 맞지 않는 줄은 말없이 건너뛴다(Node 쪽은 줄 번호를 경고한다).
# 파일이 없으면 조용히 지나간다. 권한이 0600이 아니거나 소유자가 다르면 경고만 하고 읽는다.
# 이미 정해진 환경변수가 우선이고 ROUNDTABLE_ 로 시작하지 않는 키는 무시한다. 비밀은 이 파일에 넣지 않는다.

# 터미널 글의 언어(src/core/system-language.js와 같은 규칙): ROUNDTABLE_LANG(ko|en) → LC_ALL → LC_MESSAGES → LANG. 비었거나 C·POSIX면 시스템 로케일. ko로 시작하면 한국어, 아니면 영어.
terminal_lang() {
  case "${ROUNDTABLE_LANG:-}" in ko|en) printf '%s' "$ROUNDTABLE_LANG"; return ;; esac
  local named=${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}
  if [[ -z "$named" || "$named" =~ ^(C|POSIX)(\.|$) ]]; then
    named=$(node -p 'Intl.DateTimeFormat().resolvedOptions().locale' 2>/dev/null || defaults read -g AppleLocale 2>/dev/null || true)
  fi
  case "$named" in [Kk][Oo]*) printf 'ko' ;; *) printf 'en' ;; esac
}
# msg '한국어' 'English': 터미널 언어의 문장. RT_LANG은 처음 부를 때 정한다(local.env를 읽은 뒤에 부른다).
msg() {
  [[ -n "${RT_LANG:-}" ]] || RT_LANG=$(terminal_lang)
  if [[ "$RT_LANG" == ko ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi
}

trim_space() {
  local value=$1
  value="${value#"${value%%[![:space:]]*}"}"
  printf '%s' "${value%"${value##*[![:space:]]}"}"
}

warn_loose_env() {
  printf '%s: %s\n' "$(msg '로컬 설정 파일의 권한을 확인하세요(소유자만 읽고 쓰는 0600이어야 합니다)' 'Check the permissions of the local settings file (it must be 0600, readable and writable by the owner only)')" "$1" >&2
}

load_local_env() {
  local file=${ROUNDTABLE_ENV_FILE:-"$HOME/.config/agent-roundtable/local.env"}
  local info mode owner line key value ignored="" loose=""
  [[ -f "$file" ]] || return 0
  info=$(stat -f '%Lp %u' "$file" 2>/dev/null || stat -c '%a %u' "$file" 2>/dev/null || true)
  mode=${info%% *}
  owner=${info##* }
  if [[ -z "$info" ]] || (( 8#${mode:-777} & 8#077 )) || [[ "$owner" != "$(id -u)" ]]; then
    loose=1
    [[ -r "$file" ]] || warn_loose_env "$file"
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=$(trim_space "${line%$'\r'}")
    [[ -n "$line" && "$line" != '#'* && "$line" == *=* ]] || continue
    key=$(trim_space "${line%%=*}")
    value=$(trim_space "${line#*=}")
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [[ "$key" != ROUNDTABLE_* ]]; then ignored="$ignored $key"; continue; fi
    if [[ -z "${!key+x}" ]]; then export "$key=$value"; fi
  done <"$file"
  # 권한 경고는 파일을 읽은 뒤에 쓴다(ROUNDTABLE_LANG이 이 파일에서 온 경우도 그 언어로). 읽지 못하는 파일은 위에서 바로 알린다.
  if [[ -n "$loose" && -r "$file" ]]; then warn_loose_env "$file"; fi
  if [[ -n "$ignored" ]]; then
    printf '%s:%s\n' "$(msg '로컬 설정 파일에서 ROUNDTABLE_로 시작하지 않는 항목은 무시했습니다' 'Ignored entries in the local settings file that do not start with ROUNDTABLE_')" "$ignored" >&2
  fi
}
