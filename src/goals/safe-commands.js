// WO-12d: 승인 피로 줄이기. 파일을 고치는 Claude CLI 세션이 읽기·조회 명령까지 결정함에 올리지 않도록, 안전한 명령의 기본 세트를
// --settings permissions.allow(접두 규칙 `Bash(ls:*)`)로 함께 넘긴다. 규칙으로 막을 수 없는 위험한 인자(find -exec, rg --pre, 경로 밖 mkdir 등)는
// permissions.deny로 같이 넘긴다(deny가 allow보다 우선). 위험한 명령(rm·sudo·curl·ssh·chmod·git push 등)은 이 세트에 없고 계속 묻는다.
// 프로젝트별 설정은 access-grants.json의 safe 칸: { enabled, off: [항목 id], on: [기본 꺼짐 항목 중 켠 id], extra: [{ id, value, addedAt, addedBy }] }. 칸이 없으면 기본 세트가 켜져 있다.
// 기본 꺼짐(defaultOff): ① deny 와일드카드 문법이 실측되기 전의 find·rg, ② 폴더의 스크립트·설정이 실행 내용을 정하는 명령(npm test/run, pytest, git log/diff/show는
// package.json scripts·pytest 설정·저장소의 pager/external diff/textconv를 모델이 고친 뒤 부르면 묻지 않는 임의 실행이 된다). 카드에서 프로젝트별로 켤 수 있고 경고가 따른다.
// 적용 범위: 프로젝트가 있고 실행 허가 묻기(askApprovals)가 켜진 목표의 쓰기 세션 전달에만 붙는다(goals/access-grants.js safeFor).
import { check } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

const read = (id, prefix) => ({ id, label: prefix, group: 'read', allow: [`Bash(${prefix}:*)`] });
const exact = (id, label, group, ...commands) => ({ id, label, group, allow: commands.map(c => `Bash(${c})`) });
const GIT_DENY = ['Bash(git *--output*)'];      // git diff/log/show --output=<파일>은 파일을 쓴다(영향은 파일 쓰기뿐이라 미실측이어도 켠다)
const REPO_WARN = m('srverrors.safe.repoWarn');
const SCRIPT_WARN = m('srverrors.safe.scriptWarn');
const warned = msg => ({ warn: String(msg), warnMsg: msg });
const named = msg => ({ label: String(msg), labelMsg: msg });
const git = (sub, ...more) => ({ id: `git-${sub}`, label: `git ${sub}`, group: 'git', allow: [`Bash(git ${sub}:*)`, ...more], deny: GIT_DENY,
  ...(['log', 'diff', 'show'].includes(sub) ? { defaultOff: true, ...warned(REPO_WARN) } : {}) });
const MKDIR_DENY = cmd => [`Bash(${cmd} /*)`, `Bash(${cmd} * /*)`, `Bash(${cmd} *..*)`, `Bash(${cmd} *~*)`, `Bash(${cmd} *$*)`];

export const SAFE_ITEMS = Object.freeze([
  read('ls', 'ls'), read('cat', 'cat'), read('head', 'head'), read('tail', 'tail'), read('wc', 'wc'), read('grep', 'grep'),
  // find·rg는 deny 와일드카드 문법이 실측되기 전까지 기본 꺼짐이다: deny가 무효이면 allow만 남아 find -exec/rg --pre로 임의 명령이 실행된다(docs/WO-12-CLI-FIRST.md §10).
  { ...read('rg', 'rg'), deny: ['Bash(rg *--pre*)'], defaultOff: true, unmeasured: true },      // --pre는 파일마다 임의 명령을 실행한다
  { ...read('find', 'find'), deny: ['-exec', '-ok', '-delete', '-fprint', '-fls'].map(flag => `Bash(find *${flag}*)`), defaultOff: true, unmeasured: true },
  read('file', 'file'), read('stat', 'stat'), exact('pwd', 'pwd', 'read', 'pwd'), read('which', 'which'), read('echo', 'echo'),
  exact('date', 'date', 'read', 'date', 'date +*'), { ...exact('env', 'env', 'read', 'env'), ...named(m('srverrors.safe.envLabel')) },
  git('status'), git('log'), git('diff'), git('show'), git('rev-parse'), git('ls-files'),
  { id: 'git-branch', ...named(m('srverrors.safe.branchLabel')), group: 'git',
    allow: ['git branch', 'git branch -a', 'git branch -v', 'git branch -vv', 'git branch --show-current', 'git branch --list*'].map(c => `Bash(${c})`) },
  exact('node-version', 'node --version', 'check', 'node --version'), exact('npm-version', 'npm --version', 'check', 'npm --version'),
  exact('python-version', 'python3 --version', 'check', 'python3 --version'),
  { id: 'npm-test', label: 'npm test', group: 'check', allow: ['Bash(npm test:*)'], defaultOff: true, ...warned(SCRIPT_WARN) },
  { id: 'npm-run-lint', label: 'npm run lint', group: 'check', allow: ['Bash(npm run lint:*)'], defaultOff: true, ...warned(SCRIPT_WARN) },
  { id: 'npm-run-test', label: 'npm run test', group: 'check', allow: ['Bash(npm run test:*)'], defaultOff: true, ...warned(SCRIPT_WARN) },
  { id: 'npm-run-check', label: 'npm run check', group: 'check', allow: ['Bash(npm run check:*)'], defaultOff: true, ...warned(SCRIPT_WARN) },
  { id: 'pytest', label: 'pytest -q', group: 'check', allow: ['Bash(pytest -q:*)'], defaultOff: true, ...warned(SCRIPT_WARN) },
  { id: 'mkdir', ...named(m('srverrors.safe.mkdirLabel')), group: 'create', allow: ['Bash(mkdir:*)'], deny: MKDIR_DENY('mkdir') },
  { id: 'touch', ...named(m('srverrors.safe.touchLabel')), group: 'create', allow: ['Bash(touch:*)'], deny: MKDIR_DENY('touch') }
]);
const GROUP_MSGS = Object.freeze({ read: m('srverrors.safe.group.read'), git: m('srverrors.safe.group.git'), check: m('srverrors.safe.group.check'),
  create: m('srverrors.safe.group.create') });
export const SAFE_GROUPS = Object.freeze(Object.fromEntries(Object.entries(GROUP_MSGS).map(([group, msg]) => [group, String(msg)])));
export const MAX_EXTRA = 20;
// 직접 추가하는 접두는 허용 목록 방식이다(차단 목록이 아니다): 첫 단어가 아래 읽기 도구이거나 빌드 도구(하위 명령까지 필요, "스크립트 실행" 경고)일 때만 받는다.
// 경로가 든 실행 파일·인터프리터·셸·편집기·페이저·래퍼(timeout, nice, env, xargs 등)는 목록에 없으므로 거절된다. 쓰기 옵션이 있는 도구(sort -o, tree -o, uniq in out)도 뺐다.
export const EXTRA_READ_TOOLS = Object.freeze(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'stat', 'pwd', 'which', 'echo', 'du', 'df', 'diff', 'cmp', 'basename',
  'dirname', 'realpath', 'readlink', 'cut', 'tr', 'md5sum', 'shasum', 'sha256sum']);
export const EXTRA_BUILD_TOOLS = Object.freeze(['make', 'cargo', 'go', 'mvn', 'gradle']);
const EXTRA = /^[a-z0-9][a-z0-9_-]*(?: [A-Za-z0-9._=@+-][A-Za-z0-9._=\/@+-]{0,40}){0,8}$/;

const BUILD_WARN = m('srverrors.safe.buildWarn');
export const extraWarn = value => (EXTRA_BUILD_TOOLS.includes(String(value).split(' ')[0]) ? String(BUILD_WARN) : null);
export function extraPrefix(value) {
  check(typeof value === 'string', m('srverrors.safe.prefixMissing'));
  const text = value.trim().replace(/\s+/g, ' ');
  check(text.length <= 80 && EXTRA.test(text) && !text.includes('..') && !text.includes('//') && !text.split(' ').slice(1).some(word => word.startsWith('/')),
    m('srverrors.safe.prefixFormat'));
  const [tool, ...rest] = text.split(' ');
  check(EXTRA_READ_TOOLS.includes(tool) || EXTRA_BUILD_TOOLS.includes(tool),
    m('srverrors.safe.notAddable', tool, [...EXTRA_READ_TOOLS, ...EXTRA_BUILD_TOOLS].join(', ')));
  check(!EXTRA_BUILD_TOOLS.includes(tool) || rest.length >= 1, m('srverrors.safe.subcommand', tool));
  return text;
}

// 저장된 safe 칸을 검사해 정규화한다. 없으면 기본(켬, 끈 항목 없음, 추가 없음).
export function parseSafe(raw) {
  if (raw === undefined || raw === null) return { enabled: true, off: [], on: [], extra: [] };
  check(raw && typeof raw === 'object' && !Array.isArray(raw), m('srverrors.safe.settingsFormat'));
  check(typeof (raw.enabled ?? true) === 'boolean', m('srverrors.safe.settingsFormat'));
  const known = new Set(SAFE_ITEMS.map(item => item.id));
  const off = [...new Set(Array.isArray(raw.off) ? raw.off : [])].filter(id => known.has(id));
  const optIn = new Set(SAFE_ITEMS.filter(item => item.defaultOff).map(item => item.id));
  const on = [...new Set(Array.isArray(raw.on) ? raw.on : [])].filter(id => optIn.has(id));
  const extra = (Array.isArray(raw.extra) ? raw.extra : []).map(entry => {
    check(entry && typeof entry.id === 'string' && /^[a-z0-9-]{1,40}$/.test(entry.id), m('srverrors.safe.extraFormat'));
    return { id: entry.id, value: extraPrefix(entry.value), addedAt: Number.isFinite(entry.addedAt) ? entry.addedAt : null,
      addedBy: ['local', 'public'].includes(entry.addedBy) ? entry.addedBy : null };
  });
  check(extra.length <= MAX_EXTRA, m('srverrors.safe.maxExtra', MAX_EXTRA));
  return { enabled: raw.enabled ?? true, off, on, extra };
}

// 항목이 켜져 있는가: 기본 꺼짐 항목은 켠다고 적힌 것만, 나머지는 끈다고 적히지 않은 것.
const itemOn = (safe, item) => (item.defaultOff ? safe.on.includes(item.id) : !safe.off.includes(item.id));
// 읽기 명령이 묻지 않고 읽어서는 안 되는 곳: 이 프로그램의 데이터 폴더, 홈의 숨김 항목(~/.ssh 등), /etc. 접두 규칙은 경로를 보지 못하므로 deny로 막는다.
// 패턴에 공백 없이 `도구*…*`로 써서 탭 구분·인자 위치와 관계없이 맞게 한다. 우회하기 쉬운 표기도 통째로 막는다: `~`(맨 ~·~user·'~'·홈 재귀 `grep -r key ~`)와
// `$`(변수 확장: $HOME·${HOME}), `..`(../../<사용자>/.ssh), /etc, 데이터 폴더·홈의 숨김 경로. 이 읽기 명령에서 `~`·`$`·`..`가 든 인자는 아예 쓸 수 없다(거절된다).
// 막지 못하는 것(실측·문서의 한계): glob(`cat /e*c/passwd`), 심볼릭 링크로 돌아가는 상대 경로, 작업 폴더 안에서 만든 링크, 명령 치환은 Claude Code의 판정에 맡긴다.
export function readDeny({ dataDir = null, home = null } = {}, tools = []) {
  const places = ['/etc', ...(dataDir ? [dataDir] : []), ...(home ? [`${home}/.`] : [])];
  return tools.flatMap(tool => ['*~*', '*$*', '*..*', ...places.map(place => `*${place}*`)].map(piece => `Bash(${tool}${piece})`));
}
// 세션 실행 인자에 넣을 규칙. 꺼져 있으면 null. context: { dataDir, home }(폴더 밖 읽기 deny에 쓴다).
export function safeRules(safe = parseSafe(null), context = {}) {
  if (!safe.enabled) return null;
  const items = SAFE_ITEMS.filter(item => itemOn(safe, item));
  const allow = [...new Set([...items.flatMap(item => item.allow), ...safe.extra.map(entry => `Bash(${entry.value}:*)`)])];
  const noPath = new Set(['date', 'env', 'pwd']), reads = items.filter(item => item.group === 'read' && !noPath.has(item.id)).map(item => item.id)
    .concat(safe.extra.map(entry => entry.value.split(' ')[0]).filter(tool => EXTRA_READ_TOOLS.includes(tool)));
  const readRules = readDeny(context, [...new Set(reads)]);
  const deny = [...new Set([...items.flatMap(item => item.deny || []), ...readRules])];
  return allow.length ? { allow, deny } : null;
}

// 화면용 보기(값은 모두 코드에서 온 고정 문구 + 사용자가 추가한 접두).
export function safeView(safe = parseSafe(null)) {
  const note = item => {
    const parts = [item.unmeasured ? m('srverrors.safe.unmeasured') : null, item.warnMsg].filter(Boolean);
    if (!parts.length) return {};
    const msg = parts.length > 1 ? m('srverrors.safe.notes', ...parts) : parts[0];
    return { note: String(msg), noteMsg: msg };
  };
  return { enabled: safe.enabled, groups: Object.entries(GROUP_MSGS).map(([group, msg]) => ({ group, ...named(msg),
    items: SAFE_ITEMS.filter(item => item.group === group).map(item => ({ id: item.id, label: item.label,
      ...(item.labelMsg ? { labelMsg: item.labelMsg } : {}), on: itemOn(safe, item), ...(item.defaultOff ? { off: true } : {}), ...note(item) })) })),
  extra: safe.extra.map(({ id, value, addedAt, addedBy }) => ({ id, value, addedAt, addedBy, ...(extraWarn(value) ? warned(BUILD_WARN) : {}) })) };
}

// 명령 앞 80자(비밀은 가린다)를 전달 기록에 남기는 요약으로.
export const commandSummary = (text, mask) => mask(String(text ?? '').split('\n')[0], { bounded: true }).slice(0, 80);
