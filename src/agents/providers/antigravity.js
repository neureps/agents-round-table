// Google Antigravity CLI(agy) 공급자 조각: 실행 인자와 이벤트 읽기. 실측과 결정은 docs/design/ANTIGRAVITY-PROVIDER.md.
//  · 프롬프트는 stdin의 NDJSON 한 줄 `{"event":"user","message":{"content":"…"}}`로 보낸다(-p는 값이 필요해 빈 값 `-p=`을 준다, --input-format=stream-json).
//  · 새 대화는 대화 ID 없이 시작하고(ID는 agy가 정해 init 이벤트에 온다) 이어받기는 `--conversation=<ID>`다. --continue는 「가장 최근 대화」라 쓰지 않는다.
//  · 읽기 전용은 이 공급자가 보장하지 못한다(헤드리스 기본 모드는 작업 폴더 안 쓰기·명령을 묻지 않고 실행, 웹 도구는 규칙으로 막지 못함). 그래서 읽기 전용 역할과 읽기 전용 전달은 보내지 않는다.
//  · 사전 승인(방해금지 반드시 멈출 일의 실행 전 판정)은 없다: hook은 --settings로 줄 수 없고 --sandbox는 막는 것이 없었다. 사후 감지만 된다(quiet-session-kind의 post-only).
import { check } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';

export const ANTIGRAVITY_COMMAND = 'agy';
export const READ_ONLY_UNSUPPORTED_MSG = m('srvagents.antigravity.readOnly');
export const READ_ONLY_UNSUPPORTED = String(READ_ONLY_UNSUPPORTED_MSG);

// 방해금지 중 실행 역할에 거는 거부 규칙(--settings permissions.deny): 「반드시 멈출 일」 명령의 **직접 실행**만 막는다. 문법은 `command(<앞쪽 낱말>)`이고(`command(rm)`은 rm으로 시작하는 명령, `command(git clean)`은 git clean으로 시작하는 명령),
// 2026-11-23 실측: rm·git clean·curl 거부 확인. `sh -c '…'`·`bash -c '…'`로 감싸면 막히지 않는다(rm이 실행됨) → 사전 차단이 아니라 최선의 방어이고 사후 감지(post-only)가 함께 간다.
// git push·reset 등 나머지는 같은 문법이라 넣었지만 실측하지 않았다(표는 docs/design/ANTIGRAVITY-PROVIDER.md §11).
export const ANTIGRAVITY_QUIET_DENY_RULES = Object.freeze([
  'command(rm)', 'command(unlink)', 'command(rmdir)', 'command(shred)', 'command(git clean)', 'command(git push)', 'command(git reset --hard)',
  'command(curl)', 'command(wget)', 'command(ssh)', 'command(scp)', 'command(rsync)', 'command(nc)', 'command(ncat)', 'command(telnet)', 'command(sendmail)', 'command(mail)'
]);
// 거부 규칙(--settings permissions.deny): 실측으로 동작을 확인한 것만 넣는다. write_file(*)는 파일 쓰기와 편집 도구를, command(<패턴>)는 그 명령을 막는다.
export function antigravityInvocation(session, { readDirs = [], denyRules = [] } = {}) {
  check(session.mode !== 'read-only', READ_ONLY_UNSUPPORTED_MSG, 409);
  const args = ['-p=', '--input-format=stream-json', '--output-format=stream-json'];
  if (session.model) args.push(`--model=${session.model}`);
  if (session.nativeId) args.push(`--conversation=${session.nativeId}`);
  for (const dir of readDirs) args.push(`--add-dir=${dir}`);
  if (denyRules.length) args.push(`--settings=${JSON.stringify({ permissions: { deny: denyRules } })}`);
  return { command: ANTIGRAVITY_COMMAND, args, wrapInput: body => `${JSON.stringify({ event: 'user', message: { content: String(body ?? '') } })}\n` };
}

// 도구 이름을 화면·판정기가 아는 이름으로 옮긴다(방해금지 사후 감지는 Bash·Write·Edit·Read 같은 이름과 명령·경로 대상을 본다).
const TOOL_NAMES = { run_command: 'Bash', write_file: 'Write', edit_file: 'Edit', replace_file_content: 'Edit', multi_replace_file_content: 'Edit', sed_file: 'Edit', notebook_edit: 'NotebookEdit',
  read_file: 'Read', view_file: 'Read', list_dir: 'Glob', find_by_name: 'Glob', grep_search: 'Grep' };
export function antigravityTool(name, parameters = {}) {
  const tool = TOOL_NAMES[name] ?? String(name ?? '');
  const p = parameters && typeof parameters === 'object' ? parameters : {};
  const target = name === 'run_command' ? p.CommandLine : (p.Path ?? p.TargetFile ?? p.FilePath ?? p.AbsolutePath ?? p.DirectoryPath ?? p.SearchPath ?? p.Query ?? p.Pattern);
  return { tool, target: typeof target === 'string' ? target : JSON.stringify(p) };
}

// 이번 호출의 사용량: agent_response 단계 usage의 합(result.usage는 대화 누적이라 이어받기 때 이전 턴이 섞인다).
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'];
export const emptyUsage = () => Object.fromEntries(USAGE_KEYS.map(key => [key, 0]));
export function addUsage(sum, usage) {
  if (usage && typeof usage === 'object') for (const key of USAGE_KEYS) if (Number.isFinite(usage[key])) sum[key] += usage[key];
  return sum;
}
