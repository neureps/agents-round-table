// 방해금지를 꺼 둔 Claude 목표의 도구 요청 중 사용자에게 다시 묻지 않아도 되는 것(2026-11-26 사용자 결정).
//   ① 접근 카드에서 직접 허용한 것(작업 폴더 셸·허용 명령·추가 쓰기 폴더)이고 지금 정책에도 남아 있는 것
//   ② 작업 폴더에서 읽기만 하는 git 확인 명령(status·diff·log·rev-parse·ls-remote)
// 반드시 멈출 일(push·삭제·비밀·과금)에 해당하거나 확정할 수 없으면 허용하지 않는다: 평소처럼 사용자에게 묻는다.
import { parseCommand, stripWrappers, resolveToolPath, commandOutsidePaths } from './hard-stop.js';
import { isInside } from '../core/path-inside.js';
import { FOLDER_WRITE_TOOLS, FOLDER_COMMAND_TOOLS } from '../core/tool-names.js';
import { realpathSync } from 'node:fs';

const GIT_READ = Object.freeze({ status: null, diff: null, log: null, 'rev-parse': null, 'ls-remote': null });
const FORBIDDEN_FLAG = /^(--output(=|$)|-o$|--ext-diff|--textconv|--upload-pack|--exec|--receive-pack|--open-files-in-pager|-O|--no-index)/;
// 읽기 제외 경로가 있으면 파일 내용이 나오는 형태(diff 본문, log -p)는 묻는다.
const SHOWS_CONTENT = (sub, args) => (sub === 'diff' && !args.some(a => /^--(stat|name-only|name-status|shortstat|numstat)(=|$)/.test(a))) || args.some(a => /^(-p|-u|--patch|--full-diff|-U\d*|--unified)/.test(a));

export function readOnlyGit(command, { cwd, readExclude = [] } = {}) {
  const text = String(command ?? '').trim();
  if (!text || /[$`<>|;(){}\n\\]/.test(text) || /(^|[^&])&([^&]|$)/.test(text)) return false;
  const { pipelines, inner } = parseCommand(text);
  if (inner.length || !pipelines.length) return false;
  return pipelines.every(stages => {
    if (stages.length !== 1 || stages[0].redirects.length) return false;
    const [head, sub, ...args] = stages[0].argv;
    if (head !== 'git' || !Object.hasOwn(GIT_READ, sub) || args.some(a => FORBIDDEN_FLAG.test(a))) return false;
    if (sub === 'ls-remote') {      // 설정된 원격의 이름만(주소·ext:: 같은 전송 방식은 묻는다)
      const names = args.filter(a => !a.startsWith('-'));
      return args.filter(a => a.startsWith('-')).every(a => /^(--heads|--tags|--refs|--branches|-h|-t|--quiet|-q|--exit-code)$/.test(a)) && names.every(a => /^[A-Za-z0-9_./-]+$/.test(a) && !a.startsWith('/') && !a.startsWith('.'));
    }
    if (readExclude.length && SHOWS_CONTENT(sub, args)) return false;
    return !commandOutsidePaths({ command: `git ${sub} ${args.map(a => `'${a.replace(/'/g, '')}'`).join(' ')}`, cwd, policy: {} }).length;
  });
}

// 삭제 계열 명령은 카드 허용이 있어도 묻는다(작업 폴더 안이어도).
function deletes(command, depth = 0) {
  const { pipelines, inner } = parseCommand(String(command ?? ''));
  const nested = pipelines.flat().flatMap(({ argv }) => stripWrappers(argv).nested);      // bash -c "…" 안쪽도 본다
  if ([...inner, ...nested].some(text => depth >= 4 || deletes(text, depth + 1))) return true;
  return pipelines.flat().some(({ argv }) => argv.some(a => /^(rm|rmdir|unlink|shred)$/.test(a.split('/').at(-1))) || (argv.includes('find') && argv.includes('-delete'))
    || (stripWrappers(argv).argv[0] === 'git' && argv.some(a => ['clean', 'rm', 'reset', 'restore', 'checkout'].includes(a))));
}

const both = (granted, current) => (current || []).filter(x => (granted || []).includes(x));
// 접근 카드로 준 것만 남긴 정책(지금 정책에서 철회한 것은 빠진다). 준 것이 없으면 null.
export function cardPolicy(project) {
  const card = project?.cardAccess, policy = project?.autonomyPolicy;
  if (!card || !policy) return null;
  const shell = Object.fromEntries(Object.entries(policy.shell || {}).filter(([key, on]) => on === true && card.shell?.includes(key)));
  const allowedCommands = both(card.allowedCommands, policy.allowedCommands), writeFolders = both(card.writeFolders, policy.writeFolders);
  if (!shell.workFolder && !allowedCommands.length && !writeFolders.length) return null;
  return { ...policy, tools: { writeInFolder: false, safeCommands: [], testCommands: [] }, shell, allowedCommands, writeFolders };
}
// 접근 카드에서 허용한 항목을 프로젝트에 기록한다(사람의 클릭 경로에서만 부른다).
export function rememberCardAccess(project, needs) {
  const card = project.cardAccess || { shell: [], allowedCommands: [], writeFolders: [] };
  const add = (list, values) => [...new Set([...(list || []), ...values])];
  project.cardAccess = {
    shell: add(card.shell, needs.filter(n => n.kind === 'shell').map(n => n.value)),
    allowedCommands: add(card.allowedCommands, needs.filter(n => n.kind === 'allowedCommand').map(n => n.value)),
    writeFolders: add(card.writeFolders, needs.filter(n => n.kind === 'writeFolder').map(n => n.value))
  };
  return project;
}

export const quietOffAllow = {
  // 반환: 'card' | 'git-read' | null
  async quietOffAllows(run, tool, input) {
    const project = run?.projectId ? this.store.get('projects', run.projectId) : null;
    if (!project || project.quietMode?.enabled === true) return null;
    const name = String(tool || '').toLowerCase(), cwd = run.cwd || project.intake?.folder || '';
    const command = FOLDER_COMMAND_TOOLS.includes(name) && typeof input?.command === 'string' ? input.command : null;
    const readExclude = project.autonomyPolicy?.readExclude || project.intake?.readExclude || [];
    if (command && readOnlyGit(command, { cwd, readExclude })) return 'git-read';
    const policy = cardPolicy(project);
    if (!policy || (!command && !FOLDER_WRITE_TOOLS.has(name)) || (command && deletes(command))) return null;
    const scoped = { ...project, autonomyPolicy: policy };
    const decision = await this.quietToolDecision({ ...run, quietCheckpoint: null }, { tool, input: command ? { ...input } : input, project: scoped });
    if (!command) {      // 파일 쓰기: 카드로 준 추가 쓰기 폴더 안만(작업 폴더 안 편집은 에이전트의 원래 권한이다)
      const paths = [input?.file_path, input?.path, input?.notebook_path].filter(p => typeof p === 'string' && p);
      const roots = policy.writeFolders.map(folder => { try { return realpathSync(folder); } catch { return folder; } });
      const inside = paths.length && paths.every(p => { const real = resolveToolPath(p, cwd, { realpath: x => realpathSync(x) });return real && roots.some(root => isInside(real, root)); });
      return inside && !decision.hardStop && !decision.ambiguous ? 'card' : null;
    }
    return decision.allow && ['shell', 'list'].includes(decision.step) ? 'card' : null;
  }
};
