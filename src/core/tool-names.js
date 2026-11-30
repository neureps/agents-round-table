// 공급자별 도구 이름 묶음 한 곳(소문자 비교는 호출하는 쪽이 한다). 호출처마다 보는 범위가 달라 이름으로 구분해 둔다.
//   · HARD_STOP_*    : 반드시 멈출 일 판정이 도구 종류를 가르는 묶음(Claude·Codex·Gemini의 이름을 모두 포함).
//   · FOLDER_*_TOOLS : 방해금지의 「작업 폴더 안」 판정(goals/quiet-policy.js)이 읽기·쓰기로 보는 묶음(더 좁다).
//   · STREAM_FILE_TOOLS : 실행 뒤 감지가 폴더 안 편집으로 보는 Claude 도구(대소문자 그대로).
export const HARD_STOP_COMMAND_TOOLS = new Set(['bash', 'shell', 'sh', 'commandexecution', 'command', 'exec', 'exec_command', 'run_shell_command']);
export const HARD_STOP_WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'filechange', 'write_file', 'replace', 'apply_patch']);
export const HARD_STOP_READ_TOOLS = new Set(['read', 'glob', 'grep', 'read_file', 'list_directory', 'ls', 'notebookread']);
export const FOLDER_READ_TOOLS = new Set(['read', 'glob', 'grep', 'notebookread']);
export const FOLDER_WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'filechange']);
export const FOLDER_COMMAND_TOOLS = Object.freeze(['bash', 'shell', 'commandexecution', 'command']);
// Claude 실행(편집 가능) 세션에 열어 주는 내장 도구. Claude Code 2.1.x는 기본 도구에 Glob·Grep이 없어(읽기 전용 --tools 목록에만 있었다) 실행 세션이 파일 검색을 못 했다.
// 기본 목록을 그대로 두면서 Glob·Grep을 더하되, 사용자 환경(플러그인·원격 실행·메시지 보내기 등)에서 딸려 오는 도구는 관리 세션에 열지 않는다.
export const CLAUDE_ACTOR_TOOLS = Object.freeze(['Task', 'Bash', 'Edit', 'NotebookEdit', 'Read', 'Write', 'Glob', 'Grep', 'Skill', 'TaskStop', 'ToolSearch', 'WebSearch']);
export const STREAM_FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
