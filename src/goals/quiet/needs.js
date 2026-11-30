// 목표가 필요로 하는 접근(needs): 총괄이 계획과 막힘 기록에 적고, 앱이 지금 자율 정책과 대조해 부족분을 보여 준다.
// 형식 {kind, value}: readFolder(절대 경로·~/) · safeCommand(안전·테스트 명령 항목 id) · allowedCommand(실행 파일 절대경로 + 인자 패턴 한 줄, 예: /usr/bin/shasum -a 256 <read>) · network(설명) · modelCopy(복사할 모델 파일 설명).
// 앱이 정책에 직접 더할 수 있는 것은 readFolder·safeCommand·allowedCommand뿐이고, network·modelCopy는 사용자가 따로 허용하거나 운영자가 처리한다(manual).
import { testsMentioned } from '../test-mentions.js';
import { compilePolicy } from '../policy-model.js';
import os from 'node:os';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { cleanLine } from '../../core/text.js';
import { SAFE_ITEMS } from '../safe-commands.js';
import { withinPrefix } from '../../core/path-inside.js';
import { parseAllowedCommand } from './allowed-commands.js';
import { hardStopCheck } from '../hard-stop.js';
import { isCodexProvider } from '../../agents/providers/index.js';
import { m, render } from '../../../public/i18n/index.js';
import { projectText } from '../../core/reply-language.js';

export const NEED_KINDS = Object.freeze(['readFolder', 'safeCommand', 'allowedCommand', 'network', 'modelCopy', 'shell', 'writeFolder']);
// 「작업 폴더 셸」 계열: 사용자가 클릭으로 켜는 정책 항목. 켤 때 범위를 문장으로 보여 준다.
export const SHELL_SCOPES = Object.freeze({
  workFolder: '작업 폴더 셸 허용: 작업 폴더 안에서 목록에 없는 명령(node·python 실행, 파일 만들기·고치기)을 쓸 수 있습니다. git push·작업 폴더 밖 쓰기·삭제 계열·비밀 폴더·읽기 제외 경로·sudo는 계속 막습니다.',
  network: '네트워크 허용: 패키지 설치·모델 내려받기처럼 인터넷을 쓰는 명령을 쓸 수 있습니다(작업 폴더 셸 허용과 함께 쓸 때만 효력).',
  localServer: '127.0.0.1 서버 허용: 뒤에 남는 서버·백그라운드 프로세스를 띄울 수 있습니다(작업 폴더 셸 허용과 함께 쓸 때만 효력).'
});
// 정책에서 켠 셸·쓰기 폴더를 에이전트·총괄이 읽는 문장으로(허용된 것과 계속 막히는 것). 켠 것이 없으면 빈 목록.
export function shellPolicyLines(policy, english = false) {
  const shell = policy?.shell || {}, lines = [];
  const say = (korean, other) => (english ? other : korean);
  const scope = key => say(SHELL_SCOPES[key], render(m(`srvquiet.shell.${key}`), 'en'));
  if (shell.workFolder === true) {
    lines.push(say(`허용됨 — 작업 폴더 셸: ${scope('workFolder')}`, `Allowed — work folder shell: ${scope('workFolder')}`), say('컴퓨터 임시 폴더(/tmp·$TMPDIR) 안에 새로 만든 하위 폴더는 테스트에 써도 되고 지워도 됩니다(코드 안의 os.tmpdir() 포함). 폴더 자체나 와일드카드로 통째 지우는 것은 막힙니다.',
      'You may use and delete subfolders you create inside the computer temporary folder (/tmp, $TMPDIR, including os.tmpdir() in code) for tests. Deleting the folder itself, or everything with a wildcard, is blocked.'));
    if (shell.network === true) lines.push(say(`허용됨 — ${scope('network')}`, `Allowed — ${scope('network')}`));
    if (shell.localServer === true) lines.push(say(`허용됨 — ${scope('localServer')}`, `Allowed — ${scope('localServer')}`), say('서버는 `nohup <명령> > <로그 파일> 2>&1 < /dev/null &` 또는 `setsid`로 표준 입출력을 파일로 돌려 띄우고, pid를 파일에 기록하세요(표준 입출력을 물고 있으면 이 대화 전달이 끝나지 않습니다).',
      'Start servers with `nohup <command> > <log file> 2>&1 < /dev/null &` or `setsid` so that standard input and output go to files, and write the pid to a file (a server that holds them keeps this request from finishing).'));
  }
  if ((policy?.writeFolders || []).length) lines.push(say(`허용됨 — 추가 쓰기 폴더(읽기 포함, 폴더가 없으면 만들 수 있음): ${policy.writeFolders.join(', ')}`, `Allowed — additional write folders (including reading; you may create a missing folder): ${policy.writeFolders.join(', ')}`));
  return lines;
}
export const NEED_LABEL = Object.freeze({ readFolder: '읽기 폴더', safeCommand: '안전 명령', allowedCommand: '허용 명령', network: '네트워크', modelCopy: '모델 복사', shell: '셸', writeFolder: '추가 쓰기 폴더' });
// needText의 화면용 키(SHELL_SCOPES 문장은 모델 지시문에도 들어가 글자를 여기 한국어 그대로 두고, 카탈로그의 한국어와 같음을 시험이 지킨다).
export const needTextMsg = need => (need.kind === 'shell' && SHELL_SCOPES[need.value] ? m(`srvquiet.shell.${need.value}`)
  : m('srvquiet.need.text', NEED_LABEL[need.kind] ? m(`srvquiet.needKind.${need.kind}`) : String(need.kind), String(need.value), need.note ? String(need.note) : ''));
export const MAX_NEEDS = 8;
// 결함 105: 실행 에이전트가 Codex면 명령 단위 허용은 아무 효과가 없다(샌드박스가 쓰기 폴더·인터넷만 정한다). push 같은 반드시 멈출 일은 따로 안내하므로 남긴다.
const executorOf = project => (project?.roles ? project.roles.worker || project.roles.lead : project?.intake?.lead);
export const isCodexExecutor = project => isCodexProvider(executorOf(project));
export const codexIgnores = (project, need) => (need.kind === 'safeCommand' || need.kind === 'allowedCommand') && !hardStopNeed(need) && isCodexProvider(executorOf(project));
export const CODEX_COMMAND_MSG = m('srvquiet.need.codexNote');
export const CODEX_COMMAND_NOTE = String(CODEX_COMMAND_MSG);
export const NEEDS_VALUE_RULE = 'needs의 명령 칸(value)에는 명령만 적고 설명은 why에 적으세요. 실행 에이전트가 Codex면 safeCommand·allowedCommand는 적지 마세요(명령마다 허용하지 않습니다).';
export const NEEDS_VALUE_RULE_EN = 'In a needs command field (value) write only the command, and put the explanation in why. If the executing agent is Codex, do not list safeCommand or allowedCommand (it does not allow commands one by one).';
export const needsValueRule = project => projectText(project, NEEDS_VALUE_RULE, NEEDS_VALUE_RULE_EN);
const SAFE_BY_ID = new Map(SAFE_ITEMS.map(item => [item.id, item]));
// 결함 102: 반드시 멈출 일(push·삭제·비밀·과금)인 명령은 접근 카드로 영구 허용하지 않는다(정책 화면에서 사람이 직접 넣는 것은 별개). 목표가 그 동작에서 멈추면 「이번 한 번 허용」으로 이어 간다.
const PUSH_COMMAND = /\bgit\s+(?:-\S+\s+)*push\b/;
export function hardStopNeed(need) {
  if (need?.kind !== 'allowedCommand' && need?.kind !== 'safeCommand') return false;
  const command = String(need.value).replace(/<(?:read|write|arg)>/g, 'x');
  if (PUSH_COMMAND.test(command)) return true;
  const hit = hardStopCheck({ tool: 'Bash', input: { command }, cwd: '/roundtable-work', policy: { home: os.homedir(), untracked: () => false, tmpDirs: [] } });
  return Boolean(hit && !hit.ambiguous && hit.id !== 'destroy') || /^\S*\b(?:rm|rmdir|unlink|shred)\b/.test(command);
}
export const HARD_NEED_MSG = m('srvquiet.need.hardNote');
export const HARD_NEED_NOTE = String(HARD_NEED_MSG);
// 켜 둔 작업 폴더 셸로 이미 되는 일반 명령(작업 폴더 밖 절대 경로 인자와 인터넷을 쓰는 명령은 따로 본다).
const NEEDS_NETWORK = /\b(?:curl|wget|npm|npx|pnpm|yarn|pip3?|brew|ssh|scp)\b|\bgit\s+(?:clone|fetch|pull|ls-remote)\b/;
export const coveredByShell = (project, need) => need.kind === 'allowedCommand' && project?.autonomyPolicy?.shell?.workFolder === true && !hardStopNeed(need) && !NEEDS_NETWORK.test(need.value) && !String(need.value).split(/\s+/).slice(1).some(token => /^[/~]/.test(token));
export const autoAddable = need => !hardStopNeed(need) && (need.kind === 'readFolder' || (need.kind === 'safeCommand' && SAFE_BY_ID.has(need.value)) || (need.kind === 'allowedCommand' && Boolean(parseAllowedCommand(need.value).entry)) || (need.kind === 'shell' && Object.hasOwn(SHELL_SCOPES, need.value)) || (need.kind === 'writeFolder' && path.isAbsolute(String(need.value).startsWith('~/') ? path.join(os.homedir(), need.value.slice(1)) : String(need.value))));

// 모양이 틀린 항목은 버린다(총괄의 회신 전체를 거절하지 않는다). 같은 항목은 한 번만, 최대 8개.
export function normalizeNeeds(value, { english = false, max = MAX_NEEDS } = {}) {
  const out = [], seen = new Set();
  for (const raw of Array.isArray(value) ? value : []) {
    if (!raw || typeof raw !== 'object' || !NEED_KINDS.includes(raw.kind) || typeof raw.value !== 'string') continue;
    // 총괄이 값 뒤에 「 · 설명」을 붙이는 일이 잦다(「/opt/homebrew/lib/node_modules · 전역 패키지 확인」): 값에는 앞부분만 남기고 설명은 note로 옮긴다. 값에 설명이 섞이면 정책에 더하는 검사가 값 전체를 거절한다.
    const [head, ...rest] = ['readFolder', 'safeCommand', 'allowedCommand', 'writeFolder', 'shell'].includes(raw.kind) ? String(raw.value).split(/\s+[·—–]\s+/) : [raw.value];
    // 결함 106: 명령 뒤의 괄호 설명(「node --test (로컬 테스트)」)도 설명으로 옮긴다. 우리말이 든 괄호만 떼어 명령의 일부는 건드리지 않는다.
    // 영어 프로젝트는 영어 설명 괄호(두 낱말 이상, 「node --test (local tests)」)도 같이 옮긴다.
    const command = raw.kind === 'safeCommand' || raw.kind === 'allowedCommand';
    const aside = command ? String(head ?? '').match(/^(.*?\S)\s*[(（]([^()（）]*[가-힣][^()（）]*)[)）]\s*$/)
      ?? (english ? String(head ?? '').match(/^(.*?\S)\s+\(([A-Za-z][A-Za-z,'-]*(?:\s+[A-Za-z0-9][A-Za-z0-9,.'-]*)+)\)\s*$/) : null) : null;
    if (aside) rest.unshift(aside[2]);
    const text = cleanLine(aside ? aside[1] : head, 300), note = rest.length ? cleanLine(rest.join(' · '), 200) : '';
    if (!text || seen.has(`${raw.kind}:${text}`)) continue;
    seen.add(`${raw.kind}:${text}`);out.push({ kind: raw.kind, value: text, ...(note ? { note } : {}) });
    if (out.length >= max) break;
  }
  return out;
}
const expand = value => (value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value);
const real = value => { try { return realpathSync(value); } catch { return path.resolve(value); } };
// 지금 자율 정책이 덮지 못하는 항목만 돌려준다. 정책이 아직 저장되지 않았으면 기본값(읽기 폴더 없음)으로 본다.
export function needsGap(project, needs, { max } = {}) {
  const policy = project?.autonomyPolicy || {}, compiled = compilePolicy(project);      // 폴더·명령 해석은 policy-model.js 한 곳(7번)
  const work = compiled.workFolder, readFolders = compiled.roots.read.map(real), writeRoots = compiled.roots.write;
  const safe = new Set(compiled.safeCommands);
  return normalizeNeeds(needs, { max }).filter(need => {
    if (need.kind === 'readFolder') {
      const folder = path.isAbsolute(expand(need.value)) ? real(expand(need.value)) : null;
      return !(folder && ((work && withinPrefix(folder, real(work))) || readFolders.some(root => withinPrefix(folder, root)) || writeRoots.some(root => withinPrefix(folder, real(root)))));      // 쓰기 폴더는 읽기를 포함한다
    }
    if (need.kind === 'safeCommand') return !safe.has(need.value);
    if (need.kind === 'shell') return policy.shell?.[need.value] !== true;
    if (need.kind === 'network') return !(policy.shell?.workFolder === true && policy.shell?.network === true);      // 인터넷은 주소별 허용이 없다: 두 스위치가 켜져 있으면 이미 허용됐다
    if (need.kind === 'writeFolder') { const folder = real(expand(need.value));return !((work && withinPrefix(folder, real(work))) || writeRoots.some(root => withinPrefix(folder, real(root)))); }      // 작업 폴더 안은 이미 쓸 수 있다
    if (need.kind === 'allowedCommand') { const parsed = parseAllowedCommand(need.value);return !(parsed.canonical && compiled.allowedCommands.includes(parsed.canonical)) }
    return true;
  });
}
// 계획의 목표가 빌드·서버 실행·스크립트 실행처럼 작업 폴더 명령을 요구하는데 작업 폴더 셸이 꺼져 있는가(결함 135). 총괄이 needs에 적지 않아도 앱이 알린다:
// 적지 않으면 사용자가 미리 허용할 기회가 없어 방해금지 중 첫 명령에서 거절된다. Codex는 샌드박스가 작업 폴더 명령을 막지 않아 해당하지 않는다.
const SHELL_WORDS = /npm run (?!lint\b|test\b(?!:)|check\b)|빌드|(?:개발|로컬|dev) ?서버|서버(?:를|가)? ?(?:실행|띄|열|권위|판정)|Node(?:\.js)?[^.。]{0,30}서버|스크립트(?:를|로)? ?(?:추가|작성|만들|실행|돌)|스크립트와|\bbuild\b|\bdev server\b|\b(?:run|start)s? (?:a |the )?(?:server|script)|\bvite\b|\bwebpack\b/i;
const itemFor = command => SAFE_ITEMS.find(item => command === item.label || command.startsWith(`${item.label} `));
export function needsWorkShell(project, goal, { done = '' } = {}) {
  if (!goal || project?.autonomyPolicy?.shell?.workFolder === true || isCodexProvider(executorOf(project))) return false;
  const allowed = new Set(project?.autonomyPolicy ? compilePolicy(project).safeCommands : SAFE_ITEMS.filter(item => item.group === 'check').map(item => item.id));      // 정책을 저장하기 전에는 처음 값(테스트 명령 전부)으로 본다
  const commands = [goal.verifyCommand, ...(goal.verifySuggested || [])].filter(Boolean);
  return commands.some(command => !allowed.has(itemFor(command)?.id)) || SHELL_WORDS.test(`${goal.title || ''}\n${goal.description || ''}`)
    || testsMentioned(goal.title, goal.description, done);      // 자동 시험을 쓰고 돌리려면 작업 폴더 명령이 필요하다
}
export const needText = need => (need.kind === 'shell' && SHELL_SCOPES[need.value] ? SHELL_SCOPES[need.value] : `${NEED_LABEL[need.kind] || need.kind}: ${need.value}${need.note ? ` (${need.note})` : ''}`);
