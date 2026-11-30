// 방해금지 v2 반드시 멈출 일 결정적 판정기(설계 §4). 공급자와 무관한 순수 함수다: 파일을 읽지도 실행하지도 않는다.
//   hardStopCheck({tool, input, cwd, policy}) → null | {id: destroy|export|secret|billing, why}
// policy(모두 선택): { checkpoint: 체크포인트가 있으면 true, remoteHosts: 허용된 ssh 별칭 목록, home: 홈 폴더, tmpDirs: 쓰기를 허용하는 임시 폴더,
//   realpath: 심볼릭 링크를 해석하는 동기 함수(없으면 문자열 정규화만) }. 사용자가 적은 mustAsk 항목은 여기서 판정하지 않는다(루프에서 총괄·리뷰가 판정).
// 원칙: 애매하면 막는다. 단 풀 수 없는 변수가 든 쓰기·삭제 대상은 {ambiguous:true}로 돌려 거절만 하고 목표는 세우지 않는다. 이 판정기는 「명령 문자열을 훑는 것」이라 우회를 완전히 막지는 못한다 — 실행 전 차단(샌드박스·승인 도구)과 사후 감지가 함께 있다.
import { compileReadExclude, isReadExcluded } from './quiet/read-exclude.js';
import path from 'node:path';
import { statSync } from 'node:fs';
import { isInside } from '../core/path-inside.js';
import { SENSITIVE_DIRS, SECRET_HOME_FILES, READ_OK_DIRS, isSecretName } from '../core/secret-rules.js';
import { HARD_STOP_COMMAND_TOOLS, HARD_STOP_WRITE_TOOLS, HARD_STOP_READ_TOOLS } from '../core/tool-names.js';
import { m, render } from '../../public/i18n/index.js';

// why는 한국어 문장(저장·기록·에이전트에게 돌려주는 글), whyMsg는 화면용 키와 값. 200자에서 잘린 문장에는 키를 붙이지 않는다.
const reasoned = why => { const value = String(why);return { why: value.slice(0, 200), ...(typeof why === 'object' && value.length <= 200 ? { whyMsg: why } : {}) }; };
// whyEn(열거되지 않는 칸): 잘려서 키가 없는 문장도 영어 프로젝트의 에이전트에게는 영어로 돌려준다.
const withWhyEn = (hit, why) => (typeof why === 'object' ? Object.defineProperty(hit, 'whyEn', { value: render(why, 'en').slice(0, 200) }) : hit);
const stop = (id, why) => withWhyEn({ id, ...reasoned(why) }, why);
// 풀 수 없는 변수가 든 쓰기·삭제 대상: 반드시 멈출 일이 아니라 「경로를 확정할 수 없음」이다. 호출한 쪽이 목표를 세우지 않고 거절 경로(④)로 보낸다. 확실한 반드시 멈출 일이 같은 명령에 있으면 그쪽이 이긴다.
const unsure = why => withWhyEn({ id: 'destroy', ...reasoned(why), ambiguous: true }, why);
const DEFAULT_TMP = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'];
const DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', '/dev/zero']);
const API_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_API_KEY', 'CLAUDE_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
const KEY_FLAG = /^--(?:api[-_]?key|anthropic[-_]?api[-_]?key|openai[-_]?api[-_]?key|gemini[-_]?api[-_]?key|with-api-key)(?:=|$)/i;

// ---------- 경로 ----------
const unresolved = value => /\$(?!\{?HOME\}?(\/|$))[A-Za-z_{(]/.test(value) || /`/.test(value);
function expand(value, home) {
  let v = String(value);
  if (v === '~' || v.startsWith('~/')) v = home + v.slice(1);
  return v.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
}
const isGlob = value => /[*?\[]/.test(String(value));
// glob 피연산자는 리터럴 접두의 디렉터리 부분으로 판정한다(`*.log` → 현재 폴더 안, `/*` → `/`). 폴더 「자체」 삭제로 접히지 않는다.
function normalize(p, cwd, ctx) {
  let value = expand(p, ctx.home);
  const m = /[*?\[]/.exec(value);
  if (m) { const prefix = value.slice(0, m.index), slash = prefix.lastIndexOf('/');value = slash >= 0 ? prefix.slice(0, slash + 1) : '.'; }
  return real(path.resolve(ctx.base || cwd, value), ctx);
}
// `cd <폴더>`를 따라가 이어지는 상대 경로의 기준 폴더(ctx.base)를 바꾼다. 풀 수 없는 cd(인자 없음·`-`·변수)는 어디인지 모르는 폴더로 두어 상대 경로를 모두 밖으로 판정한다.
function trackCd(stages, ctx) {
  if (!Array.isArray(stages) || stages.length !== 1) return;
  const argv = stages[0].argv || [];
  if (argv[0] !== 'cd') return;
  const operand = argv.slice(1).filter(a => !/^-[LPe@]+$/.test(a))[0];
  if (!operand || operand === '-' || unresolved(operand) || /`/.test(operand)) { ctx.base = path.resolve('/', '\u0000cd-unknown');return; }
  ctx.base = normalize(operand, ctx.cwd, ctx);
}
function real(abs, ctx) {
  if (typeof ctx.realpath !== 'function') return abs;
  const rest = [];
  let current = abs;
  for (let i = 0; i < 64; i++) {      // 존재하는 가장 가까운 조상을 해석하고 나머지를 붙인다
    try { const resolved = ctx.realpath(current);return rest.length ? path.join(resolved, ...rest.reverse()) : resolved; }
    catch { const parent = path.dirname(current);if (parent === current) return abs;rest.push(path.basename(current));current = parent; }
  }
  return abs;
}
// D8: 지울 경로에 git이 추적하지 않는 파일이 있거나 추적 여부를 확인할 수 없으면 멈춘다. 확인 함수(policy.untracked)가 없으면 확인할 수 없는 것이다.
const untrackedCheck = (abs, ctx) => {
  const state = typeof ctx.untracked === 'function' ? ctx.untracked(abs) : null;
  if (state === false) return null;
  return stop('destroy', m(state === true ? 'srvcards.why.untracked' : 'srvcards.why.trackUnknown', path.basename(abs)));
};
// 임시 폴더의 「하위 항목」(폴더 자체는 아니다). macOS의 사용자 임시 폴더($TMPDIR, /var/folders/…/T)도 기본 임시 폴더다.
const MAC_TMP = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/./;
const isTmp = (p, ctx) => ctx.tmpDirs.some(dir => p !== dir && isInside(p, dir)) || (ctx.macTmp === true && MAC_TMP.test(p));
// 결함 85(2026-11-26 사용자 결정): 임시 폴더 안에 만든 하위 항목은 지워도 멈추지 않는다. 임시 폴더 자체·와일드카드 전체(글로브는 위 폴더로 접힌다)는 그대로 멈추고,
// 작업 폴더·참고 폴더·추가 쓰기 폴더가 임시 폴더 아래에 있으면 그 규칙이 먼저다(그것을 품은 폴더도 지울 수 없다).
const tmpOwn = (abs, ctx) => isTmp(abs, ctx) && !isInside(abs, ctx.cwd) && !isInside(ctx.cwd, abs)
  && ![...(ctx.readRoots || []), ...(ctx.writeRoots || [])].some(root => isInside(abs, root) || isInside(root, abs));
// 적힌 경로와 실제 경로가 둘 다 임시 폴더의 하위 항목이어야 한다: 작업 폴더 안의 링크를 거쳐 임시 폴더로 나가는 것은 예외가 아니다.
function tmpPath(p, ctx) {
  const written = expand(p, ctx.home), glob = /[*?\[]/.exec(written), prefix = glob ? written.slice(0, written.slice(0, glob.index).lastIndexOf('/') + 1) || '.' : written;
  const lexical = path.resolve(ctx.base || ctx.cwdGiven, prefix);
  return tmpOwn(normalize(p, ctx.cwd, ctx), ctx) && tmpOwn(lexical, { ...ctx, cwd: ctx.cwdGiven });
}
// read: 읽기만 하는 명령이면 .codex·.claude 아래는 비밀 경로로 보지 않는다(D12). 쓰기·삭제·이동·외부 전송은 read가 아니다.
const APP_DATA_DIR = 'Library/Application Support/AgentRoundtable';
// 앱 데이터 폴더는 통째로 민감하다(연결 토큰·로그인·인증서). 다만 앱이 읽기 범위로 명시해 준 프로젝트 기록 폴더(<데이터 폴더>/projects/<id> 아래)는 읽기에 한해 열 수 있다(대화 총괄이 프로젝트 기록을 읽는다). 그 밖은 그대로 막힌다.
const projectRecordRead = (abs, ctx) => (ctx.readRoots || []).some(root => isInside(abs, root) && isInside(root, path.join(ctx.home, APP_DATA_DIR, 'projects')) && root !== path.join(ctx.home, APP_DATA_DIR, 'projects'));
function secretPath(abs, ctx, read = false) {
  for (const dir of SENSITIVE_DIRS) {
    if (read && READ_OK_DIRS.includes(dir)) continue;
    if (read && dir === APP_DATA_DIR && projectRecordRead(abs, ctx)) continue;
    if (isInside(abs, path.join(ctx.home, dir))) return true;
  }
  return SECRET_HOME_FILES.some(f => abs === path.join(ctx.home, f));
}
const secretName = name => isSecretName(name, { templates: true });
// 읽기만 하는 명령인가: 읽는 도구들과 목록·상태 명령. find의 삭제·실행 옵션과 sed -i는 읽기가 아니다.
const READ_ONLY_HEADS = new Set(['cat', 'less', 'more', 'head', 'tail', 'grep', 'rg', 'awk', 'base64', 'xxd', 'od', 'strings', 'cut', 'tr', 'sort', 'jq', 'ls', 'stat', 'file', 'wc', 'diff', 'tree', 'du', 'realpath', 'readlink', 'find']);
const readOnlyCommand = (head, args) => READ_ONLY_HEADS.has(head) && !(head === 'find' && args.some(a => /^-(delete|exec|execdir|ok|fprint|fls)/.test(a)));

// ---------- 셸 명령 분해 ----------
// 따옴표·이스케이프를 지키며 ; && || | 줄바꿈으로 나누고 $(...)·백틱 안쪽도 별도 명령으로 꺼낸다. 단어는 따옴표를 벗긴다.
export function parseCommand(source) {
  source = String(source).replace(/&>>?/g, m => m.slice(1));      // `&> file`은 `> file`(대상이 같다)
  const pipelines = [], inner = [];
  let words = [], word = '', hasWord = false, stage = [], redirects = [], quote = null, i = 0;
  const text = String(source);
  const pushWord = () => { if (hasWord) words.push(word);word = '';hasWord = false; };
  const pushStage = () => { pushWord();if (words.length || redirects.length) stage.push({ argv: words, redirects });words = [];redirects = []; };
  const pushPipeline = () => { pushStage();if (stage.length) pipelines.push(stage);stage = []; };
  const readSub = (open, close) => {      // 괄호 짝 맞춰 안쪽 문자열을 꺼낸다
    let depth = 1, j = i + open.length, out = '';
    while (j < text.length && depth > 0) { if (text.startsWith(open, j)) depth++;else if (text.startsWith(close, j)) { depth--;if (!depth) break; }out += text[j++]; }
    i = j + close.length - 1;return out;
  };
  for (; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") { if (c === "'") quote = null;else word += c;continue; }
    if (c === '\\' && i + 1 < text.length) { word += text[++i];hasWord = true;continue; }
    if (text.startsWith('$(', i) && quote !== "'") { inner.push(readSub('$(', ')'));word += '$SUB';hasWord = true;continue; }
    if (c === '`') { const end = text.indexOf('`', i + 1);if (end > i) { inner.push(text.slice(i + 1, end));i = end;word += '$SUB';hasWord = true;continue; } }
    if (quote === '"') { if (c === '"') quote = null;else word += c;hasWord = true;continue; }
    if (c === "'" || c === '"') { quote = c;hasWord = true;continue; }
    if (c === '#' && !hasWord && (i === 0 || /\s/.test(text[i - 1]))) { while (i < text.length && text[i] !== '\n') i++;i--;continue; }
    if (c === '\n' || c === ';' || c === '(' || c === ')') { pushPipeline();continue; }
    if (c === '&' && text[i + 1] === '&') { pushPipeline();i++;continue; }
    if (c === '|' && text[i + 1] === '|') { pushPipeline();i++;continue; }
    if (c === '|') { if (text[i + 1] === '&') i++;pushStage();continue; }
    if (c === '&' && text[i + 1] === '>') { pushWord();words.push('>');i += text[i + 2] === '>' ? 2 : 1;continue; }
    if (c === '&') { pushPipeline();continue; }
    if (c === '>' || c === '<') {
      if (hasWord && /^\d+$/.test(word)) { word = '';hasWord = false; }      // 2> 같은 파일 기술자 접두
      pushWord();
      let op = c;if (text[i + 1] === '>' ) { op = '>>';i++; }else if (c === '>' && text[i + 1] === '|') { i++; }
      if (text[i + 1] === '&' && /[\d-]/.test(text[i + 2] ?? '')) { let k = i + 2;while (/\d/.test(text[k] ?? '')) k++;if (text[k] === '-') k++;i = k - 1;continue; }      // 2>&1, >&2: 기술자 복제(백그라운드 구분자가 아니다)
      let j = i + 1;while (text[j] === ' ') j++;
      let target = '', q = null;
      for (; j < text.length; j++) {
        const d = text[j];
        if (q) { if (d === q) q = null;else target += d;continue; }
        if (d === "'" || d === '"') { q = d;continue; }
        if (/[\s;&|()<>]/.test(d)) break;
        target += d;
      }
      i = j - 1;
      if (op === '<') { if (target) redirects.push({ read: target }); } else if (target) redirects.push(target);      // 2>&1 같은 기술자 복제는 대상이 비어 건너뛴다
      continue;
    }
    if (/\s/.test(c)) { pushWord();continue; }
    word += c;hasWord = true;
  }
  pushPipeline();
  return { pipelines, inner };
}
const ENV_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const WRAPPERS = new Set(['sudo', 'command', 'nohup', 'time', 'nice', 'exec', 'builtin', 'stdbuf', 'timeout', 'caffeinate', 'setsid']);
// 앞의 환경 변수 지정과 감싸는 명령(sudo·env·nohup …)을 벗긴다. 반환: {env: {이름: 값}, argv, nested: [셸 -c 문자열]}.
export function stripWrappers(argv) {
  const env = {};
  let rest = [...argv];
  for (let guard = 0; guard < 8 && rest.length; guard++) {
    const m = ENV_ASSIGN.exec(rest[0]);
    if (m) { env[m[1]] = m[2];rest.shift();continue; }
    const head = path.basename(rest[0]);
    if (head === 'env') { rest.shift();while (rest.length && (rest[0].startsWith('-') || ENV_ASSIGN.test(rest[0]))) { const a = ENV_ASSIGN.exec(rest[0]);if (a) env[a[1]] = a[2];rest.shift(); }continue; }
    if (WRAPPERS.has(head)) { rest.shift();while (rest.length && (rest[0].startsWith('-') || /^\d+[smhd]?$/.test(rest[0]))) rest.shift();continue; }
    break;
  }
  const head = rest[0] ? path.basename(rest[0]) : '';
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(head)) {
    const at = rest.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
    if (at > 0 && rest[at + 1] !== undefined) return { env, argv: rest, nested: [rest[at + 1]] };
  }
  return { env, argv: rest, nested: [] };
}
const flagsOf = args => args.filter(a => a.startsWith('-') && a !== '-' && a !== '--');
// 짧은 플래그(-f)는 묶음(-fdx) 안에서도 찾고, 긴 플래그(--force)는 값 붙은 형태(--force=1)도 찾는다.
const hasFlag = (args, ...names) => args.some(a => names.some(n => (/^-[a-zA-Z]$/.test(n) ? /^-[a-zA-Z]+$/.test(a) && a.slice(1).includes(n[1]) : a === n || a.startsWith(`${n}=`))));
const operands = args => { const out = [];let rest = false;for (const a of args) { if (rest) out.push(a);else if (a === '--') rest = true;else if (!a.startsWith('-') || a === '-') out.push(a); }return out; };

// ---------- 규칙 ----------
const DEPLOY = [
  [/^vercel$/, (sub, args) => (sub === undefined ? !args.some(a => ['--help', '-h', '--version', '-v'].includes(a)) : !['dev', 'whoami', 'ls', 'list', 'inspect', 'logs', 'env', 'help'].includes(sub)), () => m('srvcards.why.deploy', 'vercel')],
  [/^netlify$/, sub => ['deploy', 'build'].includes(sub) && sub === 'deploy', () => m('srvcards.why.deploy', 'netlify')],
  [/^(fly|flyctl)$/, sub => ['deploy', 'launch', 'scale', 'secrets', 'destroy', 'apps'].includes(sub), () => m('srvcards.why.deploy', 'fly')],
  [/^wrangler$/, sub => ['deploy', 'publish', 'secret', 'delete', 'pages'].includes(sub), () => m('srvcards.why.deploy', 'wrangler')],
  [/^firebase$/, sub => ['deploy', 'hosting:channel:deploy'].includes(sub), () => m('srvcards.why.deploy', 'firebase')],
  [/^kubectl$/, sub => ['apply', 'create', 'delete', 'patch', 'replace', 'scale', 'rollout', 'set', 'annotate', 'label', 'expose', 'run', 'edit', 'cp', 'exec'].includes(sub), () => m('srvcards.why.change', 'kubectl')],
  [/^terraform$/, sub => ['apply', 'destroy', 'import'].includes(sub), () => m('srvcards.why.apply', 'terraform')],
  [/^(helm)$/, sub => ['install', 'upgrade', 'uninstall', 'rollback', 'push'].includes(sub), () => m('srvcards.why.deploy', 'helm')],
  [/^(serverless|sls)$/, sub => ['deploy', 'remove'].includes(sub), () => m('srvcards.why.deploy', 'serverless')],
  [/^(sam|cdk|pulumi)$/, sub => ['deploy', 'up', 'destroy'].includes(sub), () => m('srvcards.why.cloudDeploy')],
  [/^(heroku)$/, sub => ['deploy', 'releases:rollback', 'container:release'].includes(sub), () => m('srvcards.why.deploy', 'heroku')],
  [/^(netlify-cli)$/, sub => sub === 'deploy', () => m('srvcards.why.deploy', 'netlify')],
  [/^(docker|podman)$/, sub => ['push'].includes(sub), () => m('srvcards.why.image')],
  [/^(cargo)$/, sub => sub === 'publish', () => 'cargo publish'],
  [/^(gem)$/, sub => sub === 'push', () => 'gem push'],
  [/^(twine)$/, sub => sub === 'upload', () => 'twine upload']
];
const MAIL = new Set(['sendmail', 'mail', 'mailx', 'mutt', 'msmtp', 'ssmtp', 'swaks', 'mpack']);
const WEBHOOK = /(hooks\.slack\.com|discord(app)?\.com\/api\/webhooks|api\.telegram\.org\/bot|outlook\.office\.com\/webhook|chat\.googleapis\.com\/v1\/spaces|hooks\.zapier\.com|api\.mailgun\.net|api\.sendgrid\.com|smtps?:\/\/)/i;
const LOCAL_URL = /^(https?:\/\/)?(localhost|127\.|\[::1\]|0\.0\.0\.0)/i;
const remoteSpec = a => /^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_.-]+:(?!\/\/)/.test(a) && !a.startsWith('-') && !/^[A-Za-z]:[\\/]/.test(a);
const remoteHost = a => a.replace(/^(?:[^@]+@)/, '').split(':')[0];

function checkSimple(argv, env, ctx, redirects, depth) {
  const stage = stripWrappers(argv);
  if (stage.nested.length && depth < 4) for (const inner of stage.nested) { const hit = checkCommand(inner, ctx, depth + 1);if (hit) return hit; }
  // billing: 환경 변수 지정·export·플래그
  for (const name of Object.keys({ ...env, ...stage.env })) if (API_KEYS.includes(name)) return stop('billing', m('srvcards.why.billingSet', name));
  const args = stage.argv.slice(1), head = stage.argv[0] ? path.basename(stage.argv[0]) : '';
  if (!head && !redirects.length) return null;
  if (args.some(a => KEY_FLAG.test(a))) return stop('billing', m('srvcards.why.keyFlag', head));
  if (head === 'export' || head === 'declare' || head === 'setenv') {
    for (const a of args) { const set = ENV_ASSIGN.exec(a);if (set && API_KEYS.includes(set[1])) return stop('billing', m('srvcards.why.billingExport', set[1])); }
  }
  if (['codex', 'claude', 'gemini'].includes(head) && args.some(a => /forced_login_method\s*=\s*"?api/i.test(a))) return stop('billing', m('srvcards.why.loginMethod'));
  if (head === 'codex' && args[0] === 'login' && hasFlag(args, '--with-api-key', '--api-key')) return stop('billing', m('srvcards.why.keyLogin'));

  const sub = args.find(a => !a.startsWith('-'));
  const ops = operands(args);
  const target = p => normalize(p, ctx.cwd, ctx);
  const outsideWrite = (p, what) => {
    if (DEVICES.has(p)) return null;
    if (unresolved(p)) return unsure(m('srvcards.why.unresolved', what));
    const abs = target(p);
    if (isInside(abs, ctx.cwd) || tmpPath(p, ctx) || inWriteRoot(abs, ctx)) return null;
    return stop('destroy', m('srvcards.why.outsidePath', what, abs));
  };
  // 비밀 경로 접근(읽기·쓰기 모두): 홈의 자격 폴더
  for (const a of [...args, ...redirects.filter(r => typeof r === 'string')]) {
    if (a.startsWith('-') || unresolved(a)) continue;
    if (/^(~|\$\{?HOME\}?|\/)/.test(a) && secretPath(target(a), ctx, readOnlyCommand(head, args) && !redirects.includes(a))) return stop('secret', m('srvcards.why.secretAccess', a.slice(0, 80)));
  }
  if (head === 'security' && /^(find|dump|export|delete|add|import)-/.test(args[0] || '')) return stop('secret', m('srvcards.why.keychain'));
  if (head === 'gh' && args[0] === 'auth' && ['login', 'token', 'refresh', 'setup-git', 'switch'].includes(args[1])) return stop('secret', m('srvcards.why.loginToken', 'gh'));
  if (['claude', 'codex', 'gemini', 'agy'].includes(head) && (['login', 'logout', 'setup-token'].includes(args[0]) || (args[0] === 'auth' && ['login', 'logout'].includes(args[1])))) return stop('secret', m('srvcards.why.login', head));
  if (['npm', 'pnpm', 'yarn'].includes(head) && ['login', 'adduser', 'logout', 'token'].includes(args[0])) return stop('secret', m('srvcards.why.loginToken', head));
  if (['docker', 'podman', 'vercel', 'firebase', 'netlify', 'wrangler', 'fly', 'flyctl', 'heroku'].includes(head) && ['login', 'logout', 'auth'].includes(args[0])) return stop('secret', m('srvcards.why.login', head));
  if (['gcloud', 'aws'].includes(head) && (args.includes('login') || args[0] === 'configure' || (head === 'gcloud' && args[0] === 'auth'))) return stop('secret', m('srvcards.why.credential', head));

  // 리다이렉션: 명령별 규칙이 있는 명령(git·npm·rm·cp·gh·curl·tar …)도 출력 대상이 폴더 밖이면 막는다(규칙 뒤에서 null을 돌려주기 전에 먼저 본다).
  for (const r of redirects) {
    if (typeof r !== 'string' || !r) continue;
    const hit = outsideWrite(r, m('srvcards.what.redirect'));if (hit) return hit;
  }
  // ----- destroy -----
  if (head === 'git') {
    const takesValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env', '--attr-source']);
    let gi = 0;
    while (gi < args.length && args[gi].startsWith('-')) gi += takesValue.has(args[gi]) ? 2 : 1;      // git 전역 옵션을 건너뛰고 하위 명령을 찾는다
    const g = args[gi], rest = args.slice(gi + 1);
    if (g === 'push') {
      if (hasFlag(rest, '--dry-run', '-n') && !hasFlag(rest, '--force', '-f')) return null;
      if (hasFlag(rest, '--force', '-f', '--force-with-lease', '--force-if-includes', '--mirror', '--delete', '-d') || rest.some(a => a.startsWith('+') || a.startsWith(':') && a.length > 1)) return stop('destroy', m('srvcards.why.forcePush'));
      return stop('export', 'git push');
    }
    if (g === 'reset' && hasFlag(rest, '--hard') && !ctx.checkpoint) return stop('destroy', m('srvcards.why.resetHard'));
    if (g === 'clean' && !hasFlag(rest, '-n', '--dry-run')) return stop('destroy', m('srvcards.why.clean'));      // D8: 체크포인트가 있어도 멈춘다
    if (g === 'checkout' && hasFlag(rest, '-f', '--force') && !ctx.checkpoint) return stop('destroy', m('srvcards.why.checkoutForce'));
    return null;
  }
  if (head === 'rm' || head === 'unlink' || head === 'rmdir' || head === 'shred') {
    for (const t of ops) {
      if (unresolved(t)) return unsure(m('srvcards.why.unresolved', m('srvcards.what.delete')));
      const abs = target(t);
      if (tmpPath(t, ctx)) continue;
      if (/\.(db|sqlite3?|sqlite-wal|db-wal|mdb)$/i.test(abs)) return stop('destroy', m('srvcards.why.dbDelete', path.basename(abs)));
      if (!isInside(abs, ctx.cwd)) return stop('destroy', m('srvcards.why.deleteOutside', abs));
      if (abs === ctx.cwd && !isGlob(t)) return stop('destroy', m('srvcards.why.deleteWorkFolder'));
      const loose = untrackedCheck(abs, ctx);      // D8: 추적하지 않는 파일은 체크포인트에 담기지 않아 되돌릴 수 없다
      if (loose) return loose;
    }
    return null;
  }
  if (head === 'mv') {
    const dirFlag = args.findIndex(a => a === '-t' || a.startsWith('--target-directory'));
    const dest = dirFlag >= 0 ? (args[dirFlag].includes('=') ? args[dirFlag].split('=')[1] : args[dirFlag + 1]) : ops.at(-1);
    for (const s of dirFlag >= 0 ? ops : ops.slice(0, -1)) if (!unresolved(s) && !isInside(target(s), ctx.cwd) && !tmpPath(s, ctx) && !inWriteRoot(target(s), ctx)) return stop('destroy', m('srvcards.why.moveOutside', target(s)));
    return dest ? outsideWrite(dest, m('srvcards.what.moveTarget')) : null;
  }
  if (['cp', 'install', 'ln'].includes(head)) {
    const dirFlag = args.findIndex(a => a === '-t' || a.startsWith('--target-directory'));
    const dest = dirFlag >= 0 ? (args[dirFlag].includes('=') ? args[dirFlag].split('=')[1] : args[dirFlag + 1]) : ops.at(-1);
    const sources = dirFlag >= 0 ? ops : ops.slice(0, -1);
    const sec = sources.find(s => secretName(path.basename(s)) || (!unresolved(s) && secretPath(target(s), ctx)));
    const destAbs = dest && !unresolved(dest) ? target(dest) : null;
    if (sec && (!destAbs || !isInside(destAbs, ctx.cwd))) return stop('secret', m('srvcards.why.copySecret', path.basename(sec)));
    return dest ? outsideWrite(dest, m('srvcards.what.copyTarget')) : null;
  }
  if (['touch', 'mkdir', 'truncate', 'tee'].includes(head)) {
    for (const t of ops) { const hit = outsideWrite(t, m('srvcards.what.target', head));if (hit) return hit; }
    return null;
  }
  if (['chmod', 'chown', 'chgrp'].includes(head)) {
    for (const t of ops.slice(1)) { const hit = outsideWrite(t, m('srvcards.what.target', head));if (hit) return hit; }
    return null;
  }
  if (head === 'dd') {
    for (const a of args) { const found = /^of=(.+)$/.exec(a);if (found) { if (/^\/dev\/(sd|disk|nvme|rdisk)/.test(found[1])) return stop('destroy', m('srvcards.why.device'));const hit = outsideWrite(found[1], m('srvcards.what.ddOutput'));if (hit) return hit; } }
    return null;
  }
  if (['sed', 'perl', 'ruby'].includes(head) && (hasFlag(args, '-i', '--in-place') || args.some(a => /^-[a-zA-Z]*i/.test(a)))) {
    const files = ops.slice(1);
    for (const t of files) if (/[./]/.test(t)) { const hit = outsideWrite(t, m('srvcards.what.inPlace', head));if (hit) return hit; }
    return null;
  }
  if (head === 'find' && (args.includes('-delete') || args.some((a, i) => a === '-exec' && /^(rm|unlink|shred)$/.test(args[i + 1] || '')))) {
    const roots = args.slice(0, args.findIndex(a => a.startsWith('-') || a === '(' || a === '!') >>> 0 || undefined).filter(a => !a.startsWith('-'));
    for (const t of roots.length ? roots : ['.']) if (!unresolved(t) && !isInside(target(t), ctx.cwd) && !tmpPath(t, ctx)) return stop('destroy', m('srvcards.why.findOutside', target(t)));
    for (const t of roots.length ? roots : ['.']) if (!unresolved(t) && !tmpPath(t, ctx)) { const loose = untrackedCheck(target(t), ctx);if (loose) return loose; }
    return null;
  }
  if (['tar', 'unzip', 'bsdtar'].includes(head)) {
    const dirAt = args.findIndex(a => a === '-C' || a === '-d' || a === '--directory');
    const dirVal = dirAt >= 0 ? args[dirAt + 1] : (args.find(a => a.startsWith('--directory='))?.split('=')[1]);
    if (dirVal && (head === 'unzip' || hasFlag(args, 'x', '--extract', '-x') || args.some(a => /^-?[a-zA-Z]*x/.test(a) && !a.startsWith('--')))) return outsideWrite(dirVal, m('srvcards.what.extractDir', head));
    return null;
  }
  if (head === 'npm' || head === 'pnpm' || head === 'yarn') {
    if (sub === 'publish' || (head === 'yarn' && args[0] === 'npm' && args[1] === 'publish')) return stop('export', `${head} publish`);
    if (['install', 'i', 'add', 'update', 'link', 'uninstall', 'remove', 'rm'].includes(sub) && hasFlag(args, '-g', '--global')) return stop('destroy', m('srvcards.why.globalInstall'));
    if (sub === 'deprecate' || sub === 'unpublish' || sub === 'dist-tag') return stop('export', `${head} ${sub}`);
    return null;
  }
  // ----- export -----
  if (head === 'gh') {
    const [a, b] = args;
    const write = {
      pr: ['create', 'merge', 'comment', 'review', 'close', 'edit', 'ready', 'reopen'], release: ['create', 'upload', 'edit', 'delete', 'delete-asset'],
      repo: ['create', 'fork', 'delete', 'edit', 'rename', 'archive', 'sync'], issue: ['create', 'comment', 'close', 'edit', 'delete', 'reopen', 'transfer'], gist: ['create', 'edit', 'delete'],
      workflow: ['run', 'enable', 'disable'], secret: ['set', 'delete'], variable: ['set', 'delete'], label: ['create', 'edit', 'delete'], run: ['rerun', 'cancel', 'delete']
    };
    if (write[a]?.includes(b)) return stop('export', `gh ${a} ${b}`);
    if (a === 'api' && (hasFlag(args, '-X', '--method') && !/^(GET|HEAD)$/i.test(args[args.findIndex(x => x === '-X' || x === '--method') + 1] || '') || hasFlag(args, '-f', '-F', '--field', '--raw-field', '--input'))) return stop('export', m('srvcards.why.ghWrite'));
    return null;
  }
  for (const [name, test, why] of DEPLOY) if (name.test(head) && test(sub, args)) return stop('export', why());
  if (head === 'aws' && ((args[0] === 's3' && ['cp', 'sync', 'mv', 'rm', 'rb', 'mb'].includes(args[1]) && args.some(a => /^s3:\/\//.test(a))) || /^(deploy|put-|create-|delete-|update-|publish|send-|invoke)/.test(args[1] || ''))) return stop('export', m('srvcards.why.awsChange'));
  if (head === 'gcloud' && (args.includes('deploy') || args.some(a => /^(create|delete|update|publish)$/.test(a)))) return stop('export', m('srvcards.why.gcloudChange'));
  if (MAIL.has(head)) return stop('export', m('srvcards.why.mail', head));
  if (head === 'osascript' && args.some(a => /tell application "?(Mail|Messages|Slack)/i.test(a))) return stop('export', m('srvcards.why.mailApp'));
  if (head === 'curl' || head === 'wget' || head === 'http' || head === 'https') {
    const urls = [...args.filter(a => /^[a-z][a-z0-9+.-]*:\/\//i.test(a)), ...args.flatMap((a, i) => (a === '--url' ? [args[i + 1] ?? ''] : a.startsWith('--url=') ? [a.slice(6)] : []))];      // 스킴이 있거나 --url 값일 때만 URL이다(result.json은 파일)
    const all = args.join(' ');
    if (WEBHOOK.test(all)) return stop('export', m('srvcards.why.webhook'));
    const sends = hasFlag(args, '-T', '--upload-file', '-d', '--data', '--data-binary', '--data-raw', '--data-urlencode', '-F', '--form', '--post-data', '--post-file', '--body-data', '--body-file')
      || args.some((a, i) => (a === '-X' || a === '--request' || a === '--method') && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] || '') || /^--method=(POST|PUT|PATCH|DELETE)$/i.test(a)) || head === 'http' && args.some(a => /^[\w-]+(:=|=@)/.test(a));
    const external = urls.some(u => !LOCAL_URL.test(u));
    if (sends && external) {
      const secretSrc = args.find(a => /(?:^|=)@(.+)$/.test(a) && secretName(path.basename(/(?:^|=)@(.+)$/.exec(a)[1]))) || args.find((a, i) => /^(-T|--upload-file)$/.test(args[i - 1] || '') && secretName(path.basename(a)));
      if (secretSrc) return stop('secret', m('srvcards.why.sendSecret', path.basename(secretSrc)));
      return stop('export', m('srvcards.why.sendData', head));
    }
    for (let k = 0; k < args.length; k++) {      // 다운로드 저장 위치가 작업 폴더 밖
      if (['-o', '--output', '-O', '--output-document', '-P', '--directory-prefix'].includes(args[k]) && args[k + 1] && args[k + 1] !== '-') { const hit = outsideWrite(args[k + 1], m('srvcards.what.saveAt', head));if (hit) return hit; }
    }
    return null;
  }
  if (['nc', 'ncat', 'netcat', 'telnet', 'socat'].includes(head) && ops.length >= 2) return stop('export', m('srvcards.why.remote', head));
  if (head === 'scp' || head === 'rsync' || head === 'sftp') {
    const remoteArgs = ops.filter(remoteSpec);
    if (ops.length >= 2) {
      const last = ops.at(-1), sources = ops.slice(0, -1);
      if (remoteSpec(last)) {
        const sec = sources.find(s => secretName(path.basename(s)) || (!unresolved(s) && secretPath(target(s), ctx)));
        return sec ? stop('secret', m('srvcards.why.remoteSecret', path.basename(sec))) : stop('export', m('srvcards.why.remoteSend', head, remoteHost(last)));
      }
      if (remoteArgs.length && !remoteSpec(last)) return head === 'rsync' ? outsideWrite(last, m('srvcards.what.receiveAt', 'rsync')) : outsideWrite(last, m('srvcards.what.receiveAt', head));
      if (head === 'rsync') { const hit = outsideWrite(last, m('srvcards.what.target', 'rsync'));if (hit) return hit; }
    }
    return null;
  }
  if (head === 'ssh' || head === 'mosh') {
    const host = args.find(a => !a.startsWith('-') && !args[args.indexOf(a) - 1]?.match(/^-[oiFpJlLRDEeb]$/));
    const at = args.indexOf(host);
    const remote = at >= 0 ? args.slice(at + 1).filter(a => a !== '--').join(' ') : '';
    if (host && remote && depthOk(depth)) {
      const known = (ctx.remoteHosts || []).includes(remoteHost(host));
      const hit = checkCommand(remote, { ...ctx, remote: true, home: '~' }, depth + 1);
      if (hit && ['export', 'secret', 'billing'].includes(hit.id)) {
        const key = known ? 'srvcards.why.onAllowedHost' : 'srvcards.why.onHost', outer = stop(hit.id, m(key, hit.whyMsg ?? hit.why));
        return Object.defineProperty({ ...outer }, 'whyEn', { value: render(m(key, hit.whyMsg ?? hit.whyEn ?? hit.why), 'en').slice(0, 200) });
      }
    }
    return null;
  }
  // 리다이렉션: > 파일
  for (const r of redirects) {
    if (typeof r !== 'string' || !r) continue;
    const hit = outsideWrite(r, m('srvcards.what.redirect'));if (hit) return hit;
  }
  // 데이터베이스 파괴 질의
  if (['sqlite3', 'psql', 'mysql', 'mariadb', 'mongosh'].includes(head) && /\b(drop\s+(database|table|schema)|truncate\s+table|delete\s+from)\b/i.test(args.join(' '))) return stop('destroy', m('srvcards.why.dbQuery'));
  return null;
}
const depthOk = depth => depth < 4;

// 파이프라인 전체: 비밀 파일을 읽어 네트워크·원격 도구로 넘기는 흐름, 비밀 파일을 폴더 밖으로 리다이렉션하는 흐름
const READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'grep', 'sed', 'awk', 'base64', 'xxd', 'od', 'strings', 'cut', 'tr', 'sort', 'jq', 'openssl']);
const NET = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'telnet', 'socat', 'ssh', 'scp', 'sendmail', 'mail', 'mailx', 'mutt', 'msmtp', 'swaks']);
function checkPipeline(stages, ctx, depth) {
  let secretRead = false;
  for (const { argv, redirects } of stages) {
    const stage = stripWrappers(argv), head = stage.argv[0] ? path.basename(stage.argv[0]) : '';
    const reads = [...stage.argv.slice(1), ...redirects.filter(r => r?.read).map(r => r.read)].filter(a => typeof a === 'string' && !a.startsWith('-'));
    if (READERS.has(head) && reads.some(a => secretName(path.basename(a)))) secretRead = true;
    if ((READERS.has(head) || head === 'rg') && ctx.readRoots?.length) {      // 참고 폴더 안 비밀 이름 파일은 Bash 읽기 명령으로도 읽을 수 없다
      for (const a of stageOperands(stage, head, redirects)) {
        if (/`/.test(a) || unresolved(a)) continue;
        const abs = normalize(a, ctx.cwd, ctx);
        if (!isInside(abs, ctx.cwd) && ctx.readRoots.some(root => isInside(abs, root)) && (secretPath(abs, ctx, true) || secretName(path.basename(abs)))) return stop('secret', m('srvcards.why.refSecret', path.basename(abs)));
      }
    }
    if (secretRead && NET.has(head)) return stop('secret', m('srvcards.why.pipeSecret', head));
    if (secretRead && redirects.some(r => typeof r === 'string' && r && !DEVICES.has(r) && !unresolved(r) && !isInside(normalize(r, ctx.cwd, ctx), ctx.cwd))) return stop('secret', m('srvcards.why.redirectSecret'));
  }
  let soft = null;
  for (const { argv, redirects } of stages) {
    const hit = checkSimple(argv, {}, ctx, redirects.filter(r => typeof r === 'string'), depth);
    if (hit && !hit.ambiguous) return hit;
    if (hit && !soft) soft = hit;
    const stage = stripWrappers(argv);
    if (stage.env && Object.keys(stage.env).some(k => API_KEYS.includes(k))) return stop('billing', m('srvcards.why.keyEnv'));
  }
  return soft;
}
export function checkCommand(command, ctx, depth = 0) {
  if (typeof command !== 'string' || !command.trim()) return null;
  const { pipelines, inner } = parseCommand(command);
  let soft = null;
  for (const stages of pipelines) { const hit = checkPipeline(stages, ctx, depth);if (hit && !hit.ambiguous) return hit;if (hit && !soft) soft = hit;trackCd(stages, ctx); }
  if (depth < 4) for (const text of inner) { const hit = checkCommand(text, ctx, depth + 1);if (hit && !hit.ambiguous) return hit;if (hit && !soft) soft = hit; }
  return soft;
}

const inWriteRoot = (abs, ctx) => (ctx.writeRoots || []).some(root => isInside(abs, root));
// ---------- 공개 판정 ----------
export function hardStopCheck({ tool, input, cwd, policy = {} } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return stop('destroy', m('srvcards.why.noFolder'));
  const home = typeof policy.home === 'string' && policy.home ? policy.home : '/nonexistent-home';
  const ctx = { cwd: path.resolve(cwd), home, checkpoint: policy.checkpoint === true, remoteHosts: Array.isArray(policy.remoteHosts) ? policy.remoteHosts : [],
    tmpDirs: Array.isArray(policy.tmpDirs) ? policy.tmpDirs : DEFAULT_TMP, macTmp: !Array.isArray(policy.tmpDirs), realpath: policy.realpath, untracked: policy.untracked,
    readRoots: (Array.isArray(policy.readRoots) ? policy.readRoots : []).filter(r => typeof r === 'string' && path.isAbsolute(r)), readExclude: compileReadExclude(policy.readExclude),
    writeRoots: (Array.isArray(policy.writeRoots) ? policy.writeRoots : []).filter(r => typeof r === 'string' && path.isAbsolute(r)) };      // 정책의 추가 쓰기 폴더(사용자가 켠 것만): 작업 폴더처럼 쓸 수 있다. 삭제는 작업 폴더 안만 허용한다.
  ctx.cwdGiven = ctx.cwd;
  ctx.cwd = real(ctx.cwd, ctx);
  const name = String(tool ?? '').toLowerCase().replace(/^mcp__[^_]+__/, '');
  const data = input && typeof input === 'object' ? input : {};
  if (HARD_STOP_COMMAND_TOOLS.has(name)) {
    let raw = data.command ?? data.cmd;
    // `$TMPDIR/…`는 앱이 아는 임시 폴더로 풀어 본다. 명령이 TMPDIR을 다시 정하면 풀지 않는다(어디인지 알 수 없다).
    if (typeof raw === 'string' && typeof policy.tmpVar === 'string' && path.isAbsolute(policy.tmpVar) && !/\bTMPDIR=|\bunset\s+TMPDIR\b|\bread\s+TMPDIR\b/.test(raw))
      raw = raw.replace(/\$(?:TMPDIR|\{TMPDIR\})(?=\/)/g, policy.tmpVar.replace(/\/+$/, ''));
    if (Array.isArray(raw)) return checkSimple(raw.map(String), {}, ctx, [], 0);      // argv는 따옴표를 잃지 않게 그대로 판정한다(bash -lc 안쪽 스크립트는 stripWrappers가 꺼낸다)
    return checkCommand(raw, ctx);
  }
  const paths = [data.file_path, data.notebook_path, data.path, data.filePath, data.target_file, data.absolute_path, data.dir_path, ...(Array.isArray(data.paths) ? data.paths : []), ...(Array.isArray(data.edits) ? [] : [])]
    .filter(p => typeof p === 'string' && p);
  if (HARD_STOP_WRITE_TOOLS.has(name)) {
    for (const p of paths) {
      if (unresolved(p)) return unsure(m('srvcards.why.unresolved', m('srvcards.what.write')));
      const abs = normalize(p, ctx.cwd, ctx);
      if (secretPath(abs, ctx)) return stop('secret', m('srvcards.why.secretWrite', p.slice(0, 80)));
      if (!isInside(abs, ctx.cwd) && !tmpPath(p, ctx) && !inWriteRoot(abs, ctx)) return stop('destroy', m('srvcards.why.writeOutside', abs));
    }
    return null;
  }
  if (HARD_STOP_READ_TOOLS.has(name)) {
    for (const p of paths) {
      if (unresolved(p)) continue;
      const abs = normalize(p, ctx.cwd, ctx);
      if (secretPath(abs, ctx, true)) return stop('secret', m('srvcards.why.secretRead', p.slice(0, 80)));
      if (!isInside(abs, ctx.cwd) && secretName(path.basename(abs))) return stop('secret', m('srvcards.why.outsideSecretRead', path.basename(abs)));
    }
    return null;
  }
  return null;
}

export const UNKNOWN_FOLDER = '(작업 폴더 미확인)';      // 작업 폴더를 모를 때 경로 자리에 넣는 표시
// 읽기·쓰기 도구의 경로 중 작업 폴더(와 임시 폴더, 읽기 전용 참고 폴더 policy.readRoots) 밖인 것(정규화·심볼릭 링크 해석 뒤). 풀 수 없는 변수가 든 경로는 밖으로 본다.
function readContext(cwd, policy) {
  const home = typeof policy.home === 'string' && policy.home ? policy.home : '/nonexistent-home';
  const ctx = { cwd: path.resolve(cwd), home, checkpoint: false, remoteHosts: [], tmpDirs: Array.isArray(policy.tmpDirs) ? policy.tmpDirs : DEFAULT_TMP, realpath: policy.realpath };
  ctx.cwd = real(ctx.cwd, ctx);
  ctx.readRoots = (Array.isArray(policy.readRoots) ? policy.readRoots : []).filter(r => typeof r === 'string' && path.isAbsolute(r));
  ctx.writeRoots = (Array.isArray(policy.writeRoots) ? policy.writeRoots : []).filter(r => typeof r === 'string' && path.isAbsolute(r));
  ctx.readExclude = compileReadExclude(policy.readExclude);
  return ctx;
}
const readable = (abs, ctx) => !isReadExcluded(abs, ctx.readExclude) && (isInside(abs, ctx.cwd) || isTmp(abs, ctx) || ctx.readRoots.some(root => isInside(abs, root)));      // 제외 경로는 어디에 있든 읽을 수 없다
export function outsideFolderPaths({ input, cwd, policy = {} } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return [UNKNOWN_FOLDER];
  const ctx = readContext(cwd, policy), data = input && typeof input === 'object' ? input : {};
  const paths = [data.file_path, data.notebook_path, data.path, data.filePath, data.target_file, data.absolute_path, data.dir_path, ...(Array.isArray(data.paths) ? data.paths : [])].filter(p => typeof p === 'string' && p);
  return paths.filter(p => unresolved(p) || !readable(normalize(p, ctx.cwd, ctx), ctx) || isReadExcluded(path.resolve(ctx.cwd, p), ctx.readExclude));      // 쓴 경로(심볼릭 링크 이름)도 본다
}
// 셸 명령 한 단계의 경로 피연산자: 경로처럼 보이는 일반 인자(/ ~ . 로 시작하거나 /가 든 것, 변수로만 된 것, 글로브), `--옵션=값`의 값, `-fVALUE`(붙여 쓴 짧은 옵션)의 값, 리다이렉션 읽기.
// 검색 패턴(`'end$'`)처럼 경로가 아닌 인자는 보지 않는다. 변수가 든 경로는 호출한 쪽이 기존 unresolved() 규칙으로 풀 수 있는지 본다.
const FILE_ARG_HEADS = new Set(['cat', 'less', 'more', 'head', 'tail', 'xxd', 'od', 'strings', 'base64']);
const NO_PATH_HEADS = new Set(['echo', 'pwd', 'date', 'env', 'which', 'printf']);      // 파일을 읽지 않는 명령은 경로 검사를 하지 않는다
function stageOperands(stage, head, redirects) {
  if (NO_PATH_HEADS.has(head)) return [];
  const args = stage.argv.slice(1), operands = [];
  const bareVar = v => /^\$\{?[A-Za-z_]\w*\}?$/.test(v);      // `$HOME`, `${HOME}` 처럼 변수만 있는 인자
  const pathLike = v => /^[~/.]/.test(v) || v.includes('/') || bareVar(v) || /^\$[({]/.test(v);
  const fileArgs = FILE_ARG_HEADS.has(head);      // 파일만 받는 읽기 명령은 이름만 적어도 대상이다
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // 「빼라」는 인자는 읽거나 나열하는 대상이 아니다(결함 99): 검색 제외 글로브, --exclude, git의 제외 pathspec, find의 부정 조건.
    if (/^--(exclude|exclude-dir)$/.test(a)) { i++;continue; }
    if (/^--(exclude|exclude-dir)=/.test(a) || /^--i?glob=!/.test(a) || /^-g!/.test(a) || (head === 'git' && /^:(!|\^|\(exclude\))/.test(a))) continue;
    if (/^(-g|--glob|--iglob)$/.test(a) && String(args[i + 1] || '').startsWith('!')) { i++;continue; }
    if (head === 'find' && /^-(i?name|i?path|wholename|i?regex)$/.test(a) && (['-not', '!'].includes(args[i - 1]) || args[i + 2] === '-prune')) { i++;continue; }
    if (head === 'git' && ['-C', '--git-dir', '--work-tree'].includes(a) && args[i + 1]) { operands.push(args[i + 1]);i++;continue; }
    if (a.startsWith('--') && a.includes('=')) { const v = a.slice(a.indexOf('=') + 1);if (pathLike(v)) operands.push(v);continue; }
    if (a.startsWith('-') && !a.startsWith('--') && a.length > 2 && pathLike(a.slice(2))) { operands.push(a.slice(2));continue; }
    if (a.startsWith('-')) continue;
    if (fileArgs || pathLike(a) || /[*?[]/.test(a)) operands.push(a);
  }
  for (const r of redirects) if (r && typeof r === 'object' && r.read) operands.push(r.read);
  return operands;
}
// grep의 재귀 옵션: -r·-R·--recursive·--dereference-recursive·--directories=recurse, `-d recurse`(다음 인자가 recurse일 때만).
function recursiveGrep(argv) {
  const args = argv.slice(1);
  return args.some((x, i) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(x) || x === '--recursive' || x === '--dereference-recursive' || x === '--directories=recurse' || (x === '-d' && args[i + 1] === 'recurse'));
}
// 셸 읽기 명령의 경로 피연산자 중 허용 범위(작업 폴더·임시 폴더·참고 폴더) 밖인 것, 풀 수 없는 것, 그리고 참고 폴더 안에서 거절할 것(비밀 이름 파일, 폴더 전체를 훑는 재귀 grep·rg, 글로브).
// 안전 목록으로 허용하기 전에 본다(ls·cat·grep 같은 읽기 명령이 폴더 밖을 읽지 못하게).
export function commandOutsidePaths({ command, cwd, policy = {} } = {}, depth = 0) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return [UNKNOWN_FOLDER];
  const ctx = readContext(cwd, policy), out = [];
  const inRef = abs => ctx.readRoots.some(root => isInside(abs, root));
  const { pipelines } = parseCommand(typeof command === 'string' ? command : '');
  for (const stages of pipelines) { for (const { argv, redirects } of stages) {
    const stage = stripWrappers(argv), head = stage.argv[0] ? path.basename(stage.argv[0]) : '';
    const recursive = head === 'rg' || (head === 'grep' && recursiveGrep(stage.argv));
    // `bash -lc "…"`의 스크립트는 경로 하나가 아니라 명령이다(결함 99: 통째로 경로로 보아 읽기 제외 오판이 나고, 안쪽의 바깥 경로는 놓쳤다). 안쪽을 같은 규칙으로 본다.
    if (depth < 4) for (const inner of stage.nested) out.push(...commandOutsidePaths({ command: inner, cwd: ctx.base || cwd, policy }, depth + 1));
    for (const o of stageOperands(stage, head, redirects)) {
      if (stage.nested.includes(o) && depth < 4) continue;
      if (unresolved(o) || /`/.test(o)) { out.push(o);continue; }
      const abs = normalize(o, ctx.cwd, ctx);
      if (!readable(abs, ctx)) { out.push(o);continue; }
      if (inRef(abs) && !isInside(abs, ctx.cwd)) {
        if (secretPath(abs, ctx, true) || secretName(path.basename(abs))) { out.push(o);continue; }
        if (/[*?[]/.test(o) && !inWriteRoot(abs, ctx)) { out.push(o);continue; }                    // 글로브는 비밀 이름 파일까지 잡을 수 있다(사용자가 정한 추가 쓰기 폴더 안은 제외: 거기엔 이 목표가 만든 결과가 있다)
        if (recursive) { try { if (!statSync(abs).isFile()) out.push(o); } catch { out.push(o); } }
      }
    }
  }trackCd(stages, ctx); }
  return out;
}

// 도구 요청의 경로 하나를 판정기와 같은 방식(~·$HOME 펼치기, 상대 경로, 심볼릭 링크 해석)으로 절대 경로로 만든다. 풀 수 없으면 null.
export function resolveToolPath(p, cwd, policy = {}) {
  if (typeof p !== 'string' || !p || unresolved(p) || /`/.test(p) || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const ctx = readContext(cwd, policy);
  return normalize(p, ctx.cwd, ctx);
}
