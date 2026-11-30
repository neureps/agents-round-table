// 결함 100: 폴더를 훑어 파일 내용을 내놓는 명령(rg·grep -r·git grep·`cat 폴더/*`·find -exec)은 대상 폴더 안의 읽기 제외 파일 내용까지 읽는다(Claude의 Bash에는 샌드박스가 없다).
// 대상 폴더에 읽기 제외 파일이 실제로 있고 명령의 제외 인자(-g '!…', --exclude, --exclude-dir, git ':!…')가 그것을 모두 빼지 않으면 실행 전에 막는다.
import path from 'node:path';
import { readdirSync, statSync } from 'node:fs';
import { parseCommand, stripWrappers } from '../hard-stop.js';
import { compileReadExclude, isReadExcluded } from './read-exclude.js';

export const SCAN_LIMIT = 20000;
const SEARCH = new Set(['rg', 'ag', 'ack', 'grep', 'egrep', 'fgrep']);
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'strings', 'xxd', 'od', 'base64', 'awk', 'sed', 'sort', 'cut', 'jq', 'wc']);
// 값을 따로 받는 옵션(그 값은 검색 대상이 아니다).
const TAKES_VALUE = new Set(['-e', '--regexp', '-f', '--file', '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not', '-A', '-B', '-C', '-m', '--max-count', '--max-depth', '-d', '--include', '--exclude', '--exclude-dir', '-j', '--threads', '--sort', '--color', '-r', '--replace', '-M']);

function exclusions(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i], next = String(args[i + 1] ?? '');
    let m;
    if (/^(-g|--glob|--iglob)$/.test(a) && next.startsWith('!')) out.push(next.slice(1));
    else if ((m = /^(?:--i?glob=|-g)!(.+)$/.exec(a))) out.push(m[1]);
    else if (/^--(exclude|exclude-dir)$/.test(a) && next) out.push(next);
    else if ((m = /^--(?:exclude|exclude-dir)=(.+)$/.exec(a))) out.push(m[1]);
    else if ((m = /^:(?:!|\^|\(exclude\))(.+)$/.exec(a))) out.push(m[1]);
  }
  return compileReadExclude(out.map(glob => glob.replace(/\/\*\*$/, '')));
}
// 폴더 안에서 읽기 제외에 걸리는 파일 중 명령이 빼지 않은 것 하나. 너무 커서 다 못 보면 걸리는 것으로 본다.
function exposed(root, matchers, skipped) {
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let info;
    try { info = statSync(current); } catch { continue; }
    if (!info.isDirectory()) { if (isReadExcluded(current, matchers) && !isReadExcluded(current, skipped)) return current;continue; }
    let names;
    try { names = readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of names) {
      if (entry.name === '.git') continue;
      if (++seen > SCAN_LIMIT) return `${root}(파일이 너무 많아 확인할 수 없음)`;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) { if (!isReadExcluded(child, skipped)) stack.push(child); }
      else if (isReadExcluded(child, matchers) && !isReadExcluded(child, skipped)) return child;
    }
  }
  return null;
}
// 반환: 걸리면 { target, file }, 아니면 null. readExclude: 정책의 글로브 목록.
export function contentSearchExposure(command, { cwd, readExclude = [] } = {}, depth = 0) {
  const matchers = compileReadExclude(readExclude);
  if (!matchers.length || typeof command !== 'string' || !command.trim() || depth > 4) return null;
  const { pipelines, inner } = parseCommand(command);
  for (const text of inner) { const hit = contentSearchExposure(text, { cwd, readExclude }, depth + 1);if (hit) return hit; }
  let base = cwd;
  for (const stages of pipelines) {
    for (let index = 0; index < stages.length; index++) {
      const stage = stripWrappers(stages[index].argv);
      for (const text of stage.nested) { const hit = contentSearchExposure(text, { cwd: base, readExclude }, depth + 1);if (hit) return hit; }
      let head = stage.argv[0] ? path.basename(stage.argv[0]) : '', args = stage.argv.slice(1);
      if (head === 'cd' && stages.length === 1 && args[0] && !/[$`*?]/.test(args[0])) { base = path.resolve(base, args[0]);continue; }
      if (head === 'xargs') { const at = args.findIndex(a => SEARCH.has(path.basename(a)) || READERS.has(path.basename(a)));if (at < 0) continue;const hit = exposed(base, matchers, []);if (hit) return { target: base, file: hit };continue; }
      if (head === 'git') { if (args[0] !== 'grep') continue;head = 'grep';args = ['-r', ...args.slice(1)]; }
      const operands = [];
      for (let i = 0; i < args.length; i++) { const a = args[i];if (a === '--') { operands.push(...args.slice(i + 1));break; }if (a.startsWith('-')) { if (TAKES_VALUE.has(a) && !(a === '-r' && head !== 'rg')) i++;continue; }if (!/^:/.test(a)) operands.push(a); }
      let targets = [];
      if (SEARCH.has(head)) {
        if (head === 'rg' && args.includes('--files')) continue;      // 이름 목록만
        const recursive = head === 'rg' || head === 'ag' || head === 'ack' || args.some(a => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a) || a === '--recursive');
        const given = args.some(a => /^(-e|--regexp|-f|--file)$/.test(a)) ? operands : operands.slice(1);      // 첫 낱말은 찾는 말이다
        targets = given.length ? given : recursive && index === 0 ? ['.'] : [];      // 파이프 뒤의 grep은 앞 명령의 출력을 읽는다
        if (!recursive) targets = targets.filter(t => /[*?[]/.test(t) || (() => { try { return statSync(path.resolve(base, t)).isDirectory(); } catch { return false; } })());
      } else if (READERS.has(head)) targets = operands.filter(t => /[*?[]/.test(t));
      else if (head === 'find' && args.some(a => /^-(exec|execdir|ok)$/.test(a))) { const at = args.findIndex(a => /^-(exec|execdir|ok)$/.test(a));if (SEARCH.has(path.basename(args[at + 1] || '')) || READERS.has(path.basename(args[at + 1] || ''))) { targets = args.slice(0, args.findIndex(a => a.startsWith('-'))).filter(Boolean);if (!targets.length) targets = ['.']; } }
      if (!targets.length) continue;
      const skipped = exclusions(args);
      for (const target of targets) {
        const glob = /[*?[{]/.exec(target), prefix = glob ? target.slice(0, target.slice(0, glob.index).lastIndexOf('/') + 1) || '.' : target;
        if (/[$`]/.test(prefix)) { const hit = exposed(base, matchers, skipped);if (hit) return { target, file: hit };continue; }
        const root = path.resolve(base, prefix), file = exposed(root, matchers, skipped);
        if (file) return { target, file };
      }
    }
  }
  return null;
}
export const contentSearchMessage = (exposure, readExclude, english = false) => english
  ? `Not run: this command scans the contents of a folder that has excluded files (${exposure.target.slice(0, 60)}). Run it again with exclude arguments: ${readExclude.slice(0, 4).map(g => `-g '!${g}'`).join(' ')} (for grep, --exclude and --exclude-dir).`
  : `읽기 제외 파일이 있는 폴더의 내용을 훑는 명령이라 실행하지 않았습니다(${exposure.target.slice(0, 60)}). 제외 인자를 붙여 다시 실행하세요: ${readExclude.slice(0, 4).map(g => `-g '!${g}'`).join(' ')} (grep은 --exclude·--exclude-dir).`;
