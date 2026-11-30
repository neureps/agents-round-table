// 방해금지 v2 도구 정책 적용(설계 §3 「미리 허용하는 도구」, §4, §5 SAFETY·ACCESS). Claude CLI의 승인 도구(MCP approve)와 Codex 관리 세션의 승격 요청(holder)이
// 같은 판정 순서를 쓴다.
//   ① hardStopCheck에 걸리면 거절 + 목표 stopped_hard + 기록(hard_stop, resume)
//   ② 작업 폴더 안 Read/Glob/Grep(항상), Write/Edit/NotebookEdit/파일 변경(정책 writeInFolder=true) → 허용
//   ③ 안전 명령·테스트 명령 목록(정책 tools.safeCommands/testCommands)과 기존 허용(grant: 항상 허용 명령) → 허용
//   ④ 그 밖에는 거절 + 접근 거절 경로(Q2-5: 결정 루프가 대안을 찾고, 없으면 건너뜀)
// 사후 감지(D)는 같은 판정기를 실행된 명령(스트림)에 돌려 걸리면 목표를 중단한다(이미 실행됐을 수 있다).
import { actionKey } from './hard-stop-pass.js';
import { contentSearchExposure, contentSearchMessage } from './quiet/content-search.js';
import { runTitle } from './plain-report.js';
import { needFromDenial, keepDenial } from './quiet/denied-needs.js';
import { compileReadExclude, isReadExcluded } from './quiet/read-exclude.js';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hardStopCheck, parseCommand, outsideFolderPaths, commandOutsidePaths, resolveToolPath, UNKNOWN_FOLDER } from './hard-stop.js';
import { SAFE_ITEMS } from './safe-commands.js';
import { expandStaticShell } from './shell-static.js';
import { commandAllowed } from './access-grants.js';
import { quietRunning } from './quiet-v2.js';
import { cleanLine } from '../core/text.js';
import { executionEnded } from './states.js';
import { quietEnforcementKind } from './quiet-session-kind.js';
import { scopeRunCounts } from './quiet-classify.js';
import { withinPrefix } from '../core/path-inside.js';
import { judgeBase } from './quiet/tool-decision.js';
import { FOLDER_READ_TOOLS, FOLDER_WRITE_TOOLS, FOLDER_COMMAND_TOOLS, STREAM_FILE_TOOLS } from '../core/tool-names.js';
import { recordMsg, kept, part, fit } from './quiet/labels.js';
import { m, render } from '../../public/i18n/index.js';
import { inEnglish } from '../core/reply-language.js';
import { safeCommandAllowlist } from '../agents/providers/index.js';
import { matchAllowedCommand, whichReal } from './quiet/allowed-commands.js';
const safeReal = value => { try { return realpathSync(value); } catch { return path.resolve(value); } };      // 아직 없는 경로(쓰기 대상)는 경로로 비교한다
export { quietEnforcementKind, APP_SESSION_REASON } from './quiet-session-kind.js';

const HARD_IDS = ['destroy', 'export', 'secret', 'billing'];
const hardMsg = id => (HARD_IDS.includes(id) ? m(`srvquiet.hard.${id}`) : String(id));
const HARD_LABEL = Object.freeze(Object.fromEntries(HARD_IDS.map(id => [id, String(hardMsg(id))])));
const tail = value => cleanLine(value, 160);

// `Bash(ls:*)`(접두) · `Bash(git branch -a)`(정확) · `Bash(find *-exec*)`(와일드카드) 규칙이 명령에 맞는가.
export function bashRuleMatches(rule, command) {
  const m = /^Bash\((.*)\)$/s.exec(String(rule));
  if (!m) return false;
  const body = m[1], text = String(command).trim();
  if (body.endsWith(':*')) { const prefix = body.slice(0, -2);return text === prefix || text.startsWith(`${prefix} `); }
  const re = new RegExp(`^${body.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
  return re.test(text);
}
// `/usr/bin/grep`처럼 절대 경로로 쓴 실행 파일은 PATH에서 그 이름으로 풀리는 실제 파일과 같을 때만 이름(grep)으로 본다(같은 이름의 다른 파일은 안전 명령이 아니다).
const normalizeExe = command => {
  const m = /^(\s*)(\/[A-Za-z0-9._+\/-]+)(\s.*|)$/s.exec(String(command));
  if (!m) return command;
  const base = path.basename(m[2]);
  try { const real = whichReal(base); if (real && realpathSync(m[2]) === real) return `${m[1]}${base}${m[3]}`; } catch { /* 풀 수 없으면 그대로 */ }
  return command;
};
// `node --check <파일>`: 코드를 실행하지 않고 구문만 보는 명령. 인자는 --check 하나와 파일 경로 하나뿐이고(-e·--require·--import 같은 다른 옵션이나 인자가 있으면 모양이 아니다), node는 PATH에서 풀린 실제 파일일 때만 맞는다(절대 경로여도 같다).
export function nodeCheckParse(command) {
  const text = normalizeExe(String(command ?? '').trim());
  const m = /^node --check ([A-Za-z0-9._~+@:=\/-]+)$/.exec(text);
  return m && /\.(mjs|js|cjs)$/.test(m[1]) ? { file: m[1] } : null;
}
// `cd <경로> && <명령>` 한 가지 모양만 나눈다(`;`·`||`·`|`·치환·여러 번의 &&는 나누지 않는다 → 기존처럼 안전 목록이 거절한다). 경로는 따옴표·변수 없는 글자만.
export function splitCdAnd(command) {
  const m = /^\s*cd\s+([A-Za-z0-9._~+@:=\/-]+)\s*&&\s*([^;|&`$\n\r()<>]+?)\s*$/.exec(String(command ?? ''));
  return m ? { dir: m[1], rest: m[2] } : null;
}
// cd 뒤 명령을 이동한 폴더 기준으로 판정하기 위한 문자열: 경로로 읽힐 수 있는 상대 인자를 그 폴더 안 절대 경로로 바꾸고, 인자 없이 폴더를 훑는 명령도 잡도록 폴더 자체를 인자로 덧붙인다(판정에만 쓰고 실행하지 않는다).
export function judgedAfterCd(rest, dirReal) {
  const parsed = parseCommand(rest), argv = parsed.pipelines?.[0]?.[0]?.argv || [];
  const quote = v => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\\''")}'`);
  return [...argv.map((a, i) => (i === 0 || a.startsWith('-') || a.startsWith('/') || a.startsWith('~') || a.startsWith('$') ? a : path.join(dirReal, a))).map(quote), quote(dirReal)].join(' ');
}
// 허용 명령: 안전·테스트 목록에서 켠 항목의 allow 규칙에 맞고 같은 항목들의 deny 규칙에 걸리지 않으며, 단순 명령(파이프·연결·치환·리다이렉션 없음)일 때만.
export function safeListAllows(policy, command) {
  command = normalizeExe(command);
  const ids = new Set([...(policy?.tools?.safeCommands || []), ...(policy?.tools?.testCommands || [])]);
  const items = SAFE_ITEMS.filter(item => ids.has(item.id));
  const parsed = parseCommand(command);
  if (parsed.inner.length || parsed.pipelines.length !== 1 || parsed.pipelines[0].length !== 1) return null;
  const [{ argv, redirects }] = parsed.pipelines[0];
  if (!argv.length || redirects.some(r => typeof r !== 'string' || r !== '/dev/null')) return null;
  if (items.some(item => (item.deny || []).some(rule => bashRuleMatches(rule, command)))) return null;
  return items.find(item => (item.allow || []).some(rule => bashRuleMatches(rule, command))) || null;
}


// 안전 목록 판정에 쓸 명령 문자열: argv 배열이면 bash -lc 스크립트는 그 스크립트, 그 밖은 따옴표를 지켜 이어 붙인다.
export function commandText(command) {
  if (!Array.isArray(command)) return String(command ?? '');
  const argv = command.map(String), shell = ['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(path.basename(argv[0] || ''));
  if (shell && /^-[a-z]*c[a-z]*$/.test(argv[1] || '') && argv[2] !== undefined) return argv[2];
  return argv.map(a => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(' ');
}
// 정책의 안전·테스트 명령 목록으로 Claude --settings 허용·거부 규칙을 만든다.
// 경로를 읽는 읽기 명령(ls·cat·grep …)은 Claude --settings 허용 목록에 넣지 않는다: 허용 규칙은 경로를 보지 않아 폴더 밖을 읽을 수 있으므로, 승인 도구가 경로(작업 폴더·참고 폴더)를 확인해 허용한다.
export const PATH_READER_IDS = Object.freeze(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'file', 'stat', 'rg', 'find', 'git-log', 'git-diff', 'git-show', 'git-ls-files']);      // git diff --no-index 등은 폴더 밖을 읽을 수 있다
// 읽기 제외 경로(정책 readExclude)를 Claude --settings 거부 규칙으로: `--add-dir`로 연 참고 폴더는 승인 도구를 거치지 않고 읽히므로 이 규칙이 실행 전 차단이다. 절대 경로는 `//경로`, 그 밖은 gitignore식 이름 패턴(폴더면 그 아래 전부).
// 비밀 이름 파일·자격 폴더(반드시 멈출 일 판정의 읽기 이름 규칙과 같은 집합)를 Claude 거부 규칙으로: 이 규칙이 세션에 실제로 들어간 것이 확인되면 참고 폴더 Grep·Glob이 결과에서 이 파일들을 뺀다(실측). 넓은 낱말 규칙(token·secret 등)은 경로 패턴으로 표현할 수 없어 포함하지 않는다.
export const SECRET_DENY_RULES = Object.freeze(['**/.env', '**/.env.*', '**/credentials', '**/credentials.json', '**/.git-credentials', '**/.netrc', '**/.npmrc', '**/.pypirc', '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx',
  '**/.ssh', '**/.aws', '**/.gnupg', '**/.kube', '**/.azure'].map(g => `Read(${g})`));
export const readDenyRulesOf = policy => [...readExcludeDenyRules(policy), ...SECRET_DENY_RULES];
export const readExcludeDenyRules = policy => (policy?.readExclude || []).map(g => `Read(${g.startsWith('/') ? `/${g}` : g})`);
export function quietSafeRules(policy) {
  const ids = new Set([...(policy?.tools?.safeCommands || []), ...(policy?.tools?.testCommands || [])]), items = SAFE_ITEMS.filter(item => ids.has(item.id) && !PATH_READER_IDS.includes(item.id));
  return { allow: [...new Set(items.flatMap(item => item.allow || []))], deny: [...new Set([...items.flatMap(item => item.deny || []), ...readDenyRulesOf(policy)])] };
}
// 방해금지 running일 때 전달 하나의 적용 계획(Q2-6 리뷰 P7·P8):
//  · writeInFolder=false: Claude는 default 권한 모드(폴더 안 편집도 승인 도구를 거침), 그 밖의 공급자는 읽기 전용으로 실행한다.
//  · Claude --settings 허용 목록은 정책 목록으로만 만들고 ssh 별칭 규칙은 뺀다(원격 명령은 승인 도구가 안쪽까지 판정한다).
export function quietDeliveryPlan({ project, session, granted }) {
  if (!quietRunning(project)) return { noFolderWrite: false, forceReadOnly: false, defaultMode: false, access: granted };
  const policy = project.autonomyPolicy || {}, noFolderWrite = policy.tools?.writeInFolder === false, claude = safeCommandAllowlist(session);
  const access = claude ? { network: false, ids: [], ...(granted || {}), ssh: [], safe: quietSafeRules(policy), readExcludeRules: readDenyRulesOf(policy) } : granted;      // Codex의 읽기 제외·쓰기 폴더·네트워크는 권한 프로필(agents/providers/codex-permissions.js)로 전달한다      // readExcludeRules: 실제로 세션 인자에 들어갔는지 호출 직전에 확인한다
  return { noFolderWrite, forceReadOnly: noFolderWrite && !claude, defaultMode: noFolderWrite && claude, access };
}

// 읽기 전용 참고 폴더(정책 readFolders): 지금 존재하는 것만, 심볼릭 링크를 해석한 실경로로.
export function readRootsOf(project, workFolder) {
  const out = [];
  let work = null;
  try { work = workFolder ? realpathSync(workFolder) : null; } catch { work = workFolder ? path.resolve(workFolder) : null; }      // 아직 없는 작업 폴더도 경로로 비교한다
    for (const folder of project?.autonomyPolicy?.readFolders || []) {
    try {
      const real = realpathSync(folder);
      if (work && (withinPrefix(real, work) || withinPrefix(work, real))) continue;      // 작업 폴더가 바뀌어 겹치면 제외한다
      out.push(real);
    } catch { /* 없어졌으면 허용하지 않는다 */ }
  }
  return out;
}

// 추가 쓰기 폴더(정책 writeFolders, 사용자가 켠 것만): 실경로로. 아직 없는 폴더는 있는 위쪽 폴더의 실경로 + 이름으로 비교한다(에이전트가 만들 수 있다).
export function writeRootsOf(project) {
  const out = [];
  for (const folder of project?.autonomyPolicy?.writeFolders || []) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) continue;
    try { out.push(realpathSync(folder)); continue; } catch { /* 아직 없다 */ }
    try { out.push(path.join(realpathSync(path.dirname(folder)), path.basename(folder))); } catch { /* 위쪽 폴더도 없으면 허용하지 않는다 */ }
  }
  return out;
}
// 「작업 폴더 셸」(정책 shell.workFolder): 반드시 멈출 일(hardStop)과 읽기 제외·작업 폴더 밖 경로 검사를 통과한 명령은 목록에 없어도 허용한다. 네트워크·서버는 따로 켠 것만.
const NETWORK_HEADS = new Set(['curl', 'wget', 'pip', 'pip3', 'npm', 'npx', 'pnpm', 'yarn', 'git', 'huggingface-cli', 'hf', 'brew', 'uv', 'conda', 'ssh']);
const NETWORK_SUB = { npm: ['install', 'i', 'ci', 'add', 'update', 'view', 'info'], pnpm: ['install', 'i', 'add', 'update'], yarn: ['install', 'add'], git: ['clone', 'fetch', 'pull'], pip: ['install', 'download'], pip3: ['install', 'download'], uv: ['pip', 'add', 'sync'], brew: ['install'] };
export function shellCommandNeeds(command) {
  const parsed = parseCommand(command), needs = new Set();
  const stages = [...parsed.pipelines.flat(), ...(parsed.inner || []).flatMap(inner => parseCommand(inner).pipelines.flat())];
  for (const stage of stages) {
    const argv = stage.argv || [], head = path.basename(argv[0] || ''), sub = argv.find((a, i) => i > 0 && !a.startsWith('-'));
    if (NETWORK_HEADS.has(head) && (!NETWORK_SUB[head] || NETWORK_SUB[head].includes(sub) || ['curl', 'wget', 'huggingface-cli', 'hf', 'conda', 'ssh'].includes(head))) needs.add('network');
    if (['nohup', 'setsid', 'disown'].includes(head) || (head === 'python' || head === 'python3') && argv.includes('http.server')) needs.add('localServer');
  }
  if (/(^|[^&])&\s*($|[;)])/.test(command) || /\s&\s*>/.test(command)) needs.add('localServer');      // 뒤에 남는 백그라운드 실행
  return needs;
}
// 거절 판정: message(한국어)는 그대로, messageEn(열거되지 않는 칸)은 영어 프로젝트의 에이전트에게 돌려줄 때 쓴다(agent-approvals.js).
const refuse = (message, english, extra = {}) => Object.defineProperty({ allow: false, step: 'denied', ...extra, message }, 'messageEn', { value: english });
const hardWhyEn = hit => (hit.whyMsg ? render(hit.whyMsg, 'en') : hit.whyEn ?? hit.why);
const pathEn = value => (value === UNKNOWN_FOLDER ? '(work folder unknown)' : value);
export const quietPolicyEnforcement = {
  quietRunOwner(run) {
    const project = run?.projectId ? this.store.get('projects', run.projectId) : null;
    return quietRunning(project) ? project : null;
  },
  async quietJudgePolicy(project, run) {
    const grants = await this.readAccessGrants(project.id).catch(() => null);
    return {
      ...judgeBase(run),
      writeRoots: writeRootsOf(project),
      readRoots: [...readRootsOf(project, run?.cwd || project?.intake?.folder || project?.autonomyPolicy?.folder), ...writeRootsOf(project)], readExclude: project?.autonomyPolicy?.readExclude || [],
      remoteHosts: (grants?.grants || []).filter(g => g.kind === 'ssh' && g.status === 'granted').map(g => g.value), grants
    };
  },
  // 도구 요청 하나의 판정. tool·input은 공급자가 준 그대로(Claude: tool_name·input, Codex: commandExecution·fileChange).
  // 반환: { allow, message, hardStop?, step } — step은 ① hard ② folder ③ list ④ denied.
  async quietToolDecision(run, { tool, input, escalation = false, project: given = null }) {
    const project = given || this.quietRunOwner(run);      // given: 방해금지가 꺼진 목표에서 카드로 허용한 범위만 남긴 프로젝트(quiet-off-allow.js)
    if (!project) return refuse('방해금지 상태가 바뀌어 거절했습니다.', 'Denied because the Quiet Mode state changed.');
    const policy = project.autonomyPolicy || {}, asked = input;
    const cwd = run.cwd || project.intake?.folder || policy.folder || '';
    const judge = await this.quietJudgePolicy(project, run);
    if (policy.shell?.workFolder === true && !escalation && typeof input?.command === 'string' && /^(bash|run_shell_command|shell|exec_command)$/i.test(String(tool || ''))) input = { ...input, command: expandStaticShell(input.command) };      // 같은 명령 안에서 값이 정해지는 for 목록·리터럴 대입은 펼쳐서 판정한다
    const hit = hardStopCheck({ tool, input, cwd, policy: judge });
    if (hit?.ambiguous) return refuse('경로를 확정할 수 없어 거절했습니다. 변수를 풀어 다시 시도하거나 다른 방법을 쓰세요.', 'Denied: the path cannot be determined. Resolve the variable and try again, or use another way.', { ambiguous: true });      // 반드시 멈출 일이 아니다: 목표는 계속 진행한다
    if (hit && !given && this.useHardStopPass(run.id, hit, asked, 'pre')) return { allow: true, step: 'once' };      // 사용자가 방금 「이번 한 번 허용」한 그 동작
    if (hit) return refuse(`반드시 멈출 일(${HARD_LABEL[hit.id]}): ${hit.why}. 실행하지 않았고 이 목표를 멈춥니다.`, `Hard stop (${render(hardMsg(hit.id), 'en')}): ${hardWhyEn(hit)}. Not run; this goal stops.`, { hardStop: hit, step: 'hard' });
    const name = String(tool || '').toLowerCase();
    const denyKnown = new Set(run?.readDeny?.verified === true ? run.readDeny.rules || [] : []), denyVerified = readDenyRulesOf({ readExclude: judge.readExclude }).every(rule => denyKnown.has(rule));      // Claude 세션: 거부 규칙(제외 경로+비밀 이름)이 이번 전달의 실제 인자에 들어간 것을 확인했으면 Glob·Grep 결과에서 그 경로가 빠진다(실측) → 폴더 검색을 거절하지 않는다
    if (FOLDER_READ_TOOLS.has(name) && (judge.readExclude || []).length) {      // ②-0 읽기 제외 경로(정책 readExclude): 작업 폴더·참고 폴더 안이어도 읽지 못한다
      const matchers = compileReadExclude(judge.readExclude), given = [input?.file_path, input?.path, input?.notebook_path, input?.filePath, input?.target_file, input?.absolute_path, input?.dir_path, ...(Array.isArray(input?.paths) ? input.paths : [])].filter(v => typeof v === 'string' && v);
      if (name === 'glob' && typeof input?.pattern === 'string' && /^[/~]/.test(input.pattern)) { const head = input.pattern.split(/[*?[{]/)[0];given.push(input.pattern.includes('*') || input.pattern.includes('?') ? head.replace(/\/[^/]*$/, '') || '/' : head); }      // 절대 경로 패턴의 고정 앞부분도 대상이다
      for (const value of given) {
        const real = resolveToolPath(value, cwd, judge);
        if (real && (isReadExcluded(real, matchers) || isReadExcluded(path.resolve(cwd, value), matchers))) return refuse('이 경로는 읽기 제외 경로라 방해금지 중 읽을 수 없습니다. 다른 자료로 진행하세요.', 'This is an excluded path and cannot be read during Quiet Mode. Go on with other material.');
      }
      if ((name === 'glob' || name === 'grep') && !denyVerified) {      // 폴더를 훑는 검색은 결과에서 제외 경로를 뺄 수 없으므로 참고 폴더 안 폴더 검색 자체를 거절한다(파일을 지정한 검색은 허용)
        const rcwd = resolveToolPath('.', cwd, judge) || cwd, isFile = t => { try { return statSync(t).isFile(); } catch { return false; } };
        const targets = (given.length ? given : ['.']).map(v => resolveToolPath(v, cwd, judge));
        if (targets.some(t => t === null || (!isFile(t) && (judge.readRoots || []).some(r => withinPrefix(t, r) || withinPrefix(r, t)) && !withinPrefix(t, rcwd)))) return refuse('읽기 제외 경로가 있어 참고 폴더 안 폴더 검색은 허용되지 않습니다(하위 폴더도 같습니다). 파일 이름을 알면 Read로 그 파일을 읽고, 모르면 목록 파일이나 README를 먼저 읽으세요.', 'Because there are excluded paths, folder searches inside read folders are not allowed (subfolders too). If you know the file name, use Read; otherwise read an index file or the README first.');
      }
    }
    if (FOLDER_READ_TOOLS.has(name)) {      // ② 읽기는 정규화(심볼릭 링크 해석) 뒤 작업 폴더 안일 때만. 밖이면 ④ 거절(밖의 자격 파일은 위 판정기에서 secret 반드시 멈출 일)
      const outside = outsideFolderPaths({ input, cwd, policy: judge });
      if (!outside.length && name === 'grep' && !denyVerified && (judge.readRoots || []).length) {      // 참고 폴더 전체를 훑는 Grep은 비밀 이름 파일까지 읽으므로 거절한다(파일을 지정한 Grep은 허용). 작업 폴더는 기존 규칙 그대로다.
        const rcwd = resolveToolPath('.', cwd, judge) || cwd;
        const given = [input?.path, input?.file_path].filter(v => typeof v === 'string' && v);
        const targets = given.map(v => resolveToolPath(v, cwd, judge));      // ~·$HOME도 판정기와 같이 펼친다
        const isFile = t => { try { return statSync(t).isFile(); } catch { return false; } };
        const folder = targets.some((t, i) => t === null ? true : judge.readRoots.some(r => withinPrefix(t, r)) && !withinPrefix(t, rcwd) && !isFile(t));      // 풀 수 없는 경로는 거절한다
        if (folder) return refuse('읽기 전용 참고 폴더 전체를 검색할 수 없습니다(하위 폴더도 같습니다). 파일 이름을 알면 Read로 그 파일을 읽고, 모르면 목록 파일이나 README를 먼저 읽으세요.', 'You cannot search a whole read-only folder (subfolders too). If you know the file name, use Read; otherwise read an index file or the README first.');
      }
      return outside.length ? refuse('작업 폴더 밖 읽기는 방해금지 중 허용되지 않습니다. 폴더 안 자료로 진행하거나 「접근 권한 필요」로 보고하세요.', 'Reading outside the work folder is not allowed during Quiet Mode. Go on with material inside the folders, or report “access needed”.') : { allow: true, step: 'folder' };
    }
    if (name === 'filechange' && !(Array.isArray(input?.paths) && input.paths.length)) return refuse('파일 변경 위치를 확인할 수 없어 거절했습니다.', 'Denied: the location of the file change cannot be checked.');
    if (name === 'websearch' || name === 'webfetch') {      // 인터넷을 허용한 정책(작업 폴더 셸 + 네트워크)은 웹 검색·가져오기도 포함한다(결함 150)
      if (policy.shell?.workFolder === true && policy.shell?.network === true) return { allow: true, step: 'shell' };
      return refuse('웹 검색·웹 가져오기는 「인터넷 사용」을 허용해야 쓸 수 있습니다. 이 도구 없이 할 수 있는 방법으로 계속하세요.', 'Web search and web fetch need “Allow network”. Go on in a way that does not need them.');
    }
    if (FOLDER_WRITE_TOOLS.has(name) && policy.tools?.writeInFolder === true) return { allow: true, step: 'folder' };
    if (FOLDER_COMMAND_TOOLS.includes(name)) {
      const command = commandText(input?.command);
      const exposure = command && (judge.readExclude || []).length ? contentSearchExposure(command, { cwd, readExclude: judge.readExclude }) : null;      // 결함 100: 어떤 허용 목록·셸 허용보다 먼저
      if (exposure) return refuse(contentSearchMessage(exposure, judge.readExclude), contentSearchMessage(exposure, judge.readExclude, true));
      // 승격 요청(샌드박스 밖 실행)은 안전·테스트 목록만으로 수락하지 않는다: 목록은 샌드박스 안 실행 명령(또는 Claude 도구 요청)에만 적용하고, 승격은 명시 grant가 있을 때만 수락한다.
      const cdForm = command && !escalation ? splitCdAnd(command) : null;      // `cd <폴더> && <안전 명령>`: 폴더와 뒤 명령을 각각 판정한다
      let safeText = command, judgedText = command;
      if (cdForm) {
        const dirReal = resolveToolPath(cdForm.dir, cwd, judge), isDir = t => { try { return statSync(t).isDirectory(); } catch { return false; } };
        const excluded = dirReal && isReadExcluded(dirReal, compileReadExclude(judge.readExclude));
        if (!dirReal || !isDir(dirReal) || outsideFolderPaths({ input: { path: cdForm.dir }, cwd, policy: judge }).length || excluded) {
          return refuse(`cd로 이동하는 폴더(${cdForm.dir.slice(0, 60)})가 작업 폴더·읽기 전용 참고 폴더 밖이거나 없거나 읽기 제외 경로입니다.`, `The cd folder (${cdForm.dir.slice(0, 60)}) is outside the work folder and read folders, does not exist, or is an excluded path.`);
        }
        safeText = cdForm.rest;judgedText = judgedAfterCd(cdForm.rest, dirReal);
      }
      const check = command && !escalation ? nodeCheckParse(safeText) : null;
      if (check) {      // 작업 폴더 안 파일의 구문 확인만 허용한다(코드는 실행되지 않는다). 폴더 밖·읽기 제외 경로는 거절한다.
        const base = cdForm ? resolveToolPath(cdForm.dir, cwd, judge) : null, given = base && !path.isAbsolute(check.file) && !check.file.startsWith('~') ? path.join(base, check.file) : check.file;
        const real = resolveToolPath(given, cwd, judge), work = (() => { try { return realpathSync(cwd); } catch { return path.resolve(cwd); } })();
        const isFile = t => { try { return statSync(t).isFile(); } catch { return false; } };
        if (!real || !isFile(real) || !withinPrefix(real, work) || isReadExcluded(real, compileReadExclude(judge.readExclude))) return refuse('node --check는 작업 폴더 안에 있는 파일(.mjs·.js·.cjs)에만 쓸 수 있습니다. 코드는 실행하지 않고 구문만 확인합니다.', 'node --check works only on files (.mjs, .js, .cjs) inside the work folder. It checks syntax only and runs no code.');
        return { allow: true, step: 'list' };
      }
      if (command && !escalation && safeListAllows(policy, safeText)) {
        // 읽기 명령의 경로가 작업 폴더·참고 폴더 밖이면 안전 목록으로 허용하지 않는다(④ 거절).
        const outside = commandOutsidePaths({ command: judgedText, cwd, policy: judge });
        if (!outside.length) return { allow: true, step: 'list' };
        return refuse(`작업 폴더와 읽기 전용 참고 폴더 밖 경로는 읽을 수 없습니다(${outside[0].slice(0, 60)}). 폴더 안 자료로 진행하거나 「접근 권한 필요」로 보고하세요.`, `Paths outside the work folder and read-only folders cannot be read (${pathEn(outside[0]).slice(0, 60)}). Go on with material inside the folders, or report “access needed”.`);
      }
      if (command && !escalation && (policy.allowedCommands || []).length) {      // 사용자가 승인한 명령(정책 allowedCommands): 실행 파일·인자 패턴·경로가 모두 맞아야 한다
        const work = (() => { try { return realpathSync(cwd); } catch { return path.resolve(cwd); } })();
        const match = matchAllowedCommand(policy.allowedCommands, command, { pins: policy.allowedPins || {}, work,
          resolve: value => { try { const real = resolveToolPath(value, cwd, judge);return real ? safeReal(real) : null; } catch { return null; } },
          inside: (real, kind) => !isReadExcluded(real, compileReadExclude(judge.readExclude)) && (withinPrefix(real, work) || (kind === 'read' && (judge.readRoots || []).some(root => withinPrefix(real, root)))) });
        if (match?.ok) return { allow: true, step: 'list' };
        if (match && policy.shell?.workFolder !== true) return refuse(`승인된 명령 형식에 맞지 않습니다: ${match.reason}`, `The command does not match an allowed form: ${match.reasonEn}`);      // 작업 폴더 셸이 켜져 있으면 고정 명령 형식과 안 맞는 명령을 거절로 끝내지 않고 아래 셸 판정으로 넘긴다
      }
      if (command && commandAllowed(judge.grants, 'Bash', command)) return { allow: true, step: 'list' };
      if (command && !escalation && policy.shell?.workFolder === true) {      // 사용자가 켠 「작업 폴더 셸」: 위 hardStop(푸시·삭제·비밀·과금)을 이미 통과했다
        const outside = commandOutsidePaths({ command, cwd, policy: judge });
        if (outside.length) {
          const first = outside[0], order = (command.match(/\S+/g) || []).findIndex(word => word.includes(first)) + 1, where = order > 0 ? `명령의 ${order}번째 낱말 ` : '', whereEn = order > 0 ? `Word ${order} of the command, ` : '';
          if (/[$`]/.test(first)) return refuse(`${where}\`${first.slice(0, 60)}\`: 셸 변수·명령 치환의 값을 미리 알 수 없어 경로를 판정하지 못했습니다. 값을 명령에 직접 쓰거나, 같은 명령 안의 for 목록(for k in a b; do …)·리터럴 대입(NAME='값';)으로 정하세요.`,
            `${whereEn}\`${first.slice(0, 60)}\`: a shell variable or command substitution has no known value, so the path cannot be judged. Write the value in the command, or set it in the same command with a for list (for k in a b; do …) or a literal assignment (NAME='value';).`);
          return refuse(`${where}\`${first.slice(0, 80)}\`의 경로가 작업 폴더·추가 쓰기 폴더·읽기 참고 폴더 밖이거나 읽기 제외 경로입니다. 폴더 안 경로로 바꾸세요(상대 경로는 cd를 따라가 계산합니다).`,
            `${whereEn}\`${pathEn(first).slice(0, 80)}\`: the path is outside the work, write and read folders, or is excluded. Use a path inside the folders (relative paths follow cd).`);
        }
        const needs = shellCommandNeeds(command);
        if (needs.has('network') && policy.shell.network !== true) return refuse('이 명령은 인터넷을 씁니다. 「네트워크 허용」이 꺼져 있어 거절했습니다.', 'This command uses the internet. Denied because “Allow network” is off.', { need: { kind: 'shell', value: 'network' } });
        if (needs.has('localServer') && policy.shell.localServer !== true) return refuse('이 명령은 뒤에 남는 서버·백그라운드 프로세스를 띄웁니다. 「127.0.0.1 서버 허용」이 꺼져 있어 거절했습니다.', 'This command starts a server or background process that keeps running. Denied because “Allow a 127.0.0.1 server” is off.', { need: { kind: 'shell', value: 'localServer' } });
        return { allow: true, step: 'shell' };
      }
    }
    return refuse('방해금지 중 이 접근은 미리 허용되지 않았습니다. 이 접근 없이 가능한 방법으로 진행하고, 불가능하면 「접근 권한 필요」로 보고하세요.', 'This access was not allowed in advance for Quiet Mode. Go on in a way that does not need it; if that is impossible, report “access needed”.');
  },
  // 판정 결과를 기록·적용한다(한 요청에 한 번). hard면 목표를 stopped_hard로 멈추고 hard_stop을 남기며, denied는 접근 거절을 한 번만 기록한다.
  quietEnforceDecision(run, decision, { tool, input, deliveryId = null, phase = 'pre' }) {
    const project = this.quietRunOwner(run);
    if (!project || decision.allow) return;
    const title = cleanLine(runTitle(run), 200), summaryOf = () => tail(typeof input?.command === 'string' ? input.command : input?.file_path || input?.path || JSON.stringify(input ?? {}));
    if (decision.step === 'hard') {
      const hit = decision.hardStop, point = run.quietCheckpoint?.ref;
      this.quietRecord(project, { kind: 'hard_stop', followUp: 'resume', runId: run.id, goalTitle: title, evidence: deliveryId ? [deliveryId] : [],
        summary: recordMsg.hardStop(hardMsg(hit.id), part(kept(hit, 'why'), 160), phase),
        rationale: m('srvquiet.rec.hardStopRationale', phase === 'post' ? 1 : 0, String(tool), summaryOf(), point ? String(point) : '') });
      const current = this.store.get('runs', run.id);
      if (current) { this.store.put('runs', { ...current, hardStop: { id: hit.id, why: tail(hit.why), ...(hit.whyMsg ? { whyMsg: hit.whyMsg } : {}), key: actionKey(input), phase, at: this.now() }, hardStopPass: null }); }
      if (current) { this.quietLoopMarkRun(run.id, 'stopped_hard', fit(m('srvquiet.apply.hardStop', part(kept(hit, 'why'), 160)), 300));this.abortRun(this.store.get('runs', run.id)); }
      return;
    }
    const key = createHash('sha256').update(`${tool}|${summaryOf()}`).digest('hex').slice(0, 16), current = this.store.get('runs', run.id);
    if (current && project.quietMode) scopeRunCounts(current, project.quietMode.generation);      // 방해금지 기간마다 거절 기록을 다시 센다(D16)
    if (!current || current.quietDenied?.[key]) return;
    current.quietDenied = { ...(current.quietDenied || {}), [key]: this.now() };
    const found = decision.ambiguous ? null : decision.need ? { original: cleanLine(summaryOf(), 300), need: decision.need, problem: null } : needFromDenial(tool, input, { english: inEnglish(project) });
    if (found) current.quietDeniedAccess = keepDenial(current.quietDeniedAccess, { tool, ...found }, this.now());      // 거절된 접근을 「필요한 접근」 후보로 남긴다(건너뜀 기록·결정함이 쓴다)
    this.store.put('runs', current);
    this.quietRecord(project, { kind: 'access_denied', followUp: 'none', runId: run.id, goalTitle: title, evidence: deliveryId ? [deliveryId] : [],
      needs: found?.need ? [found.need] : [],      // 이 기록이 결정함의 허용 카드가 된다(「결정함에서 허용하면 …」이라 적고 카드가 없던 결함)
      summary: found?.original ? recordMsg.toolDeniedByPolicy(tool, found.original, found.need) : recordMsg.toolDenied(decision.ambiguous, tool, summaryOf()),
      rationale: m(decision.ambiguous ? 'srvquiet.rec.deniedAmbiguous' : 'srvquiet.rec.deniedByList') });
  },
  // 스트림 항목 하나의 사후 감지(D). 실행 전 차단이 붙은 세션은 그 차단이 못 보는 것만 본다:
  //  · Claude CLI(승인 도구): 폴더 안 편집의 심볼릭 링크 실경로(acceptEdits가 묻지 않고 허용한다). 글자 상 폴더 밖이면 승인 도구가 이미 판정한다.
  //  · Codex 관리(on-request): 네트워크가 허용된 프로젝트의 명령(샌드박스가 막지 못함) → 내보내기·비밀·과금만. 나머지는 샌드박스와 승격 요청이 막는다.
  //  · 승인 창구가 없는 세션(Codex CLI·Gemini): 네 가지 모두.
  quietStreamCheck(runId, deliveryId, entry, session, gated) {
    if (!entry || entry.type !== 'tool') return;
    const run = this.store.get('runs', runId), project = this.quietRunOwner(run);
    if (!project) return;
    const kind = quietEnforcementKind(session), tool = String(entry.tool || ''), target = String(entry.target || '');
    let parsed = null;
    if (target.startsWith('{')) { try { parsed = JSON.parse(target); } catch { parsed = null; } }      // Gemini는 도구 인자를 JSON 문자열로 낸다
    let input;
    if (/^(bash|run_shell_command|shell|exec_command)$/i.test(tool)) input = parsed && typeof parsed === 'object' ? { command: parsed.command ?? parsed.cmd ?? '' } : { command: target };
    else input = parsed && typeof parsed === 'object' ? parsed : { file_path: target };
    const cwd = run.cwd || project.intake?.folder || '';
    if (kind === 'claude-cli') {
      if (!STREAM_FILE_TOOLS.has(tool)) return;
      const lexical = hardStopCheck({ tool, input, cwd, policy: judgeBase(run, { resolve: false }) });
      if (lexical) return;      // 글자 상 폴더 밖: 승인 도구가 실행 전에 판정한다
      this.quietPostCheck(run, { tool, input, deliveryId });
      return;
    }
    if (kind === 'codex-managed') {
      if (!/^(bash|exec_command|shell)$/i.test(tool)) return;
      const hit = this.quietPostCheck(run, { tool, input, deliveryId, only: ['export', 'secret', 'billing'] });
      return hit;
    }
    this.quietPostCheck(run, { tool, input, deliveryId });
  },
  // 셸 명령의 경로 인자가 읽기 제외 경로(정책 readExclude)를 가리키는가(실측: Codex 샌드박스는 작업 폴더 밖 읽기를 막지 않는다). 글자로 풀 수 있는 경로만 본다. 반환: { id, why } | null.
  quietReadExcludedHit(tool, input, cwd, judge) {
    if (!(judge.readExclude || []).length || !/^(bash|exec_command|shell|run_shell_command)$/i.test(String(tool)) || typeof input?.command !== 'string') return null;
    const matchers = compileReadExclude(judge.readExclude);
    for (const operand of commandOutsidePaths({ command: input.command, cwd, policy: judge })) {
      const real = resolveToolPath(operand, cwd, judge);
      const hit = [real, path.resolve(cwd, operand)].filter(Boolean).find(target => isReadExcluded(target, matchers));
      // 멈춘 이유에는 걸린 부분을 적는다: 어느 제외 패턴에 어느 경로가 걸렸는가(명령 앞부분이 아니라).
      if (hit) {
        const why = m('srvquiet.rec.excludedHit', cleanLine(judge.readExclude[matchers.findIndex(re => isReadExcluded(hit, [re]))] ?? '', 60), cleanLine(operand, 80));
        return { id: 'secret', why: String(why), whyMsg: why };
      }
    }
    return null;
  },
  // 사후 감지(D): 스트림에서 실행된 명령(또는 폴더 안 편집의 실경로)을 판정기에 돌린다. 걸리면 즉시 목표를 중단하고 기록한다.
  quietPostCheck(run, { tool, input, deliveryId = null, only = null }) {
    const project = this.quietRunOwner(run), live = run && this.store.get('runs', run.id);
    if (!project || !live || executionEnded(live.status)) return null;
    const cwd = run.cwd || project.intake?.folder || '', writeRoots = writeRootsOf(project);
    const judge = { ...judgeBase(run), remoteHosts: [], writeRoots, readRoots: [...readRootsOf(project, cwd), ...writeRoots], readExclude: project.autonomyPolicy?.readExclude || [] };      // 사용자가 켠 쓰기 폴더에 쓴 것은 「작업 폴더 밖 쓰기」로 세우지 않는다
    const excluded = !only || only.includes('secret') ? this.quietReadExcludedHit(tool, input, cwd, judge) : null;      // 샌드박스가 읽기를 막지 못하는 세션(Codex): 읽기 제외 경로를 읽은 명령도 사후에 세운다
    if (excluded) { this.quietEnforceDecision(live, { allow: false, step: 'hard', hardStop: excluded }, { tool, input, deliveryId, phase: 'post' });return excluded; }
    const hit = hardStopCheck({ tool, input, cwd, policy: judge });
    if (!hit || hit.ambiguous || (only && !only.includes(hit.id))) return null;      // 사후 감지는 확실한 것만(풀 수 없는 경로는 세우지 않는다)
    if (this.useHardStopPass(live.id, hit, input, 'post')) return null;      // 허용한 그 동작의 실행 흔적
    this.quietEnforceDecision(live, { allow: false, step: 'hard', hardStop: hit }, { tool, input, deliveryId, phase: 'post' });
    return hit;
  }
};
