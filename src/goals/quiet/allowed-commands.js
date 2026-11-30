// 자율 정책의 allowedCommands: 사용자가 클릭으로 승인한 명령을 방해금지 중에도 쓰게 하는 목록(안전 명령 목록이 코드에 고정돼 있어 프로젝트 본업을 못 하던 문제).
// 한 항목 = 실행 파일의 절대경로 + 인자 패턴. 문자열 한 줄로 적는다: `/usr/bin/shasum -a 256 <read>`.
//   인자 토큰: 글자 그대로(영문·숫자·. _ = : @ + - /) · <arg>(경로가 아닌 한 토큰) · <read>(작업 폴더 또는 읽기 폴더 안 경로) · <write>(작업 폴더 안 경로).
//   셸 메타문자(파이프·리다이렉트·; & $ ` ( ) { } * ? ~ 따옴표·줄바꿈)와 개행은 모양 검사에서 거절한다. 인자 수는 패턴과 정확히 같아야 한다.
//   인터프리터(node·python 등)는 자리표시자 없이 글자 그대로 쓴 인자만 받고, 셸·삭제·네트워크 도구와 다른 프로그램을 실행시키는 옵션을 받는 도구(find·git·tar·vim 등)는 아예 올릴 수 없다. 반드시 멈출 일 판정은 이 목록보다 앞서므로 풀 수 없다.
//   에이전트가 고칠 수 있는 코드는 실행 대상이 아니다: 실행 파일의 실경로와 인터프리터에 준 파일 경로가 작업 폴더 안이면 등록도 매칭도 거절한다. 그 밖의 실행 파일·스크립트는 등록할 때의 sha256을 정책에 고정하고(allowedPins) 실행할 때마다 대조한다.
//   명령 이름은 PATH 해석 + realpath가 등록된 실행 파일의 realpath와 같을 때만 맞는다(이름만 같은 다른 파일은 맞지 않는다). <arg>는 -로 시작할 수 없다(옵션은 글자 그대로만).
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, accessSync, constants } from 'node:fs';
import { withinPrefix } from '../../core/path-inside.js';
import { m } from '../../../public/i18n/index.js';

export const MAX_ALLOWED_COMMANDS = 20;
const NEVER = new Set(['rm', 'rmdir', 'unlink', 'shred', 'sudo', 'su', 'doas', 'curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'telnet', 'dd', 'mkfs', 'chmod', 'chown', 'kill', 'killall', 'pkill',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'exec', 'env', 'xargs', 'osascript', 'open', 'launchctl', 'crontab', 'at', 'tee', 'mv',
  'find', 'git', 'tar', 'zip', 'unzip', 'vim', 'vi', 'view', 'nano', 'emacs', 'ed', 'ex', 'less', 'more', 'man', 'script', 'ssh-agent', 'ssh-add', 'screen', 'tmux', 'sqlite3', 'ftp', 'gdb', 'lldb']);
const INTERPRETERS = new Set(['node', 'nodejs', 'python', 'python3', 'perl', 'ruby', 'php', 'npx', 'npm', 'pnpm', 'yarn', 'deno', 'bun', 'lua', 'awk', 'sed', 'make']);
export const MAX_LINE = 2000, MAX_TOKEN = 512, MAX_ARGS = 12;
const LITERAL = /^[A-Za-z0-9._=:@+\/-]+$/, ARG = /^[A-Za-z0-9._=:@+][A-Za-z0-9._=:@+-]{0,79}$/, HOLDERS = new Set(['<arg>', '<read>', '<write>']);

// 거절: 한국어 문장(error)과 그 키(errorMsg)를 함께 돌려준다.
const refuse = msg => ({ error: String(msg), errorMsg: msg });

export function parseAllowedCommand(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_LINE || /[^\x20-\x7e]/.test(text) || /\s{2,}/.test(text)) return refuse(text.length > MAX_LINE ? m('srvquiet.cmd.tooLong', text.length, MAX_LINE) : m('srvquiet.cmd.oneLine'));
  const tokens = text.split(' ');
  const [exe, ...args] = tokens;
  if (!path.isAbsolute(exe) || exe.length > MAX_TOKEN || !LITERAL.test(exe) || exe.includes('..') || exe.endsWith('/')) return refuse(m('srvquiet.cmd.absoluteExe'));
  const base = path.basename(exe).toLowerCase();
  if (NEVER.has(base)) return refuse(m('srvquiet.cmd.never', base));
  if (args.length > MAX_ARGS) return refuse(m('srvquiet.cmd.tooManyArgs', args.length, MAX_ARGS));
  for (const token of args) {
    if (HOLDERS.has(token)) { if (INTERPRETERS.has(base)) return refuse(m('srvquiet.cmd.interpreterLiteral', base)); continue; }
    if (token.length > MAX_TOKEN) return refuse(m('srvquiet.cmd.tokenTooLong', token.length, MAX_TOKEN, token.slice(0, 40)));
    if (INTERPRETERS.has(base) && CODE_OPTION.test(token)) return refuse(m('srvquiet.cmd.codeOption', base, token.slice(0, 40)));
    if (token.startsWith('<') || !LITERAL.test(token) || token.includes('..')) return refuse(m('srvquiet.cmd.badToken', token.slice(0, 40)));
  }
  return { entry: { exe, args }, canonical: [exe, ...args].join(' ') };
}
export const canonicalOf = entry => [entry.exe, ...entry.args].join(' ');
// 정책 저장 형식: 정규 문자열 목록(중복 제거). 잘못된 항목이 하나라도 있으면 오류.
export function normalizeAllowedCommands(list) {
  if (!Array.isArray(list) || list.length > MAX_ALLOWED_COMMANDS) return refuse(m('srvquiet.cmd.tooManyCommands', MAX_ALLOWED_COMMANDS));
  const out = [];
  for (const raw of list) {
    const parsed = parseAllowedCommand(typeof raw === 'string' ? raw : raw && typeof raw === 'object' && typeof raw.exe === 'string' ? canonicalOf({ exe: raw.exe, args: raw.args || [] }) : '');
    if (parsed.error) return refuse(parsed.errorMsg);
    if (!out.includes(parsed.canonical)) out.push(parsed.canonical);
  }
  return { value: out };
}
// ---------- 실경로·해시 고정 ----------
const realOf = value => { try { return realpathSync(value); } catch { return null; } };
const hashCache = new Map();      // 실경로+수정시각+크기 → sha256(실행 때마다 읽지 않게)
export function fileHash(real) {
  try {
    const info = statSync(real), key = `${real}:${info.mtimeMs}:${info.size}`;
    if (!hashCache.has(key)) { if (hashCache.size > 200) hashCache.clear();hashCache.set(key, createHash('sha256').update(readFileSync(real)).digest('hex')); }
    return hashCache.get(key);
  } catch { return null; }
}
// 이름을 실제로 실행될 파일의 실경로로: 경로가 들어 있으면 그대로, 아니면 PATH(절대 경로 항목만)에서 첫 실행 파일. 풀 수 없으면 null.
export function whichReal(name, env = process.env) {
  if (name.includes('/')) return path.isAbsolute(name) ? realOf(name) : null;
  for (const dir of String(env.PATH || '/usr/bin:/bin').split(':')) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try { accessSync(candidate, constants.X_OK);if (statSync(candidate).isFile()) return realOf(candidate); } catch { /* 다음 항목 */ }
  }
  return null;
}
// 스크립트로 읽는 토큰 = 절대 경로 그 자체. `--out=/경로`처럼 옵션에 붙은 경로는 스크립트가 받는 자료(글자 그대로 사용자가 승인한 값)라 파일일 필요가 없다.
const pathTokens = args => args.filter(token => !HOLDERS.has(token) && token.startsWith('/'));
// 인터프리터에 다른 코드를 실행·불러오게 하는 옵션은 올릴 수 없다(-e/-r/-p/-c/-m, --require·--import·--eval 등). 옵션 이름은 `--이름=값`의 이름 부분으로 본다.
const CODE_OPTION = /^(?:-[A-Za-z]|--(?:require|import|loader|experimental-loader|eval|print|env-file|input-type|preload|run|watch|test|check|conditions|inspect|inspect-brk|inspect-wait|interactive|cmd|module)(?:=.*)?)$/;
// 등록 때: 새 항목의 실행 파일·(인터프리터의) 스크립트 경로를 실경로로 확인하고 작업 폴더 밖인지 보고, sha256을 고정한다. 반환 { pins } | { error }.
// pins[정규 문자열] = { files: { 실경로: sha256 } }
export function pinEntries(canonicals, { work }) {
  const workReal = work ? (realOf(work) || path.resolve(work)) : null, pins = {};
  for (const canonical of canonicals) {
    const { entry, errorMsg } = parseAllowedCommand(canonical);
    if (errorMsg) return refuse(errorMsg);
    const exe = realOf(entry.exe);
    if (!exe || !statSync(exe).isFile()) return refuse(m('srvquiet.cmd.exeMissing', entry.exe));
    if (NEVER.has(path.basename(exe).toLowerCase())) return refuse(m('srvquiet.cmd.neverReal', path.basename(exe)));
    if (workReal && withinPrefix(exe, workReal)) return refuse(m('srvquiet.cmd.exeInWork'));
    const files = { [exe]: fileHash(exe) };
    if (!files[exe]) return refuse(m('srvquiet.cmd.exeUnreadable', entry.exe));
    if (INTERPRETERS.has(path.basename(entry.exe).toLowerCase()) || INTERPRETERS.has(path.basename(exe).toLowerCase())) {
      for (const token of pathTokens(entry.args)) {
        const real = realOf(token);
        if (!real || !statSync(real).isFile()) return refuse(m('srvquiet.cmd.scriptMissing', token));
        if (workReal && withinPrefix(real, workReal)) return refuse(m('srvquiet.cmd.scriptInWork', token));
        files[real] = fileHash(real);
      }
    }
    pins[canonical] = { files };
  }
  return { pins };
}
// 명령 한 줄이 허용 항목에 맞는가. 단순 문자열만 받는다(메타문자·따옴표 있으면 맞지 않음). 반환: { ok:true, entry } | { ok:false, reason } | null(맞는 실행 파일이 없음).
// ctx: resolve(value) → 실경로 또는 null, inside(real, 'read'|'write'), pins(정책 allowedPins), work(작업 폴더 실경로), env.
export function matchAllowedCommand(list, command, { resolve, inside, pins = {}, work = null, env = process.env }) {
  const text = String(command ?? '').trim();
  if (!text || /[^\x20-\x7e]/.test(text) || /[|&;<>$`(){}*?~'"\\!#\n]/.test(text)) return null;
  const given = text.split(/ +/), launched = whichReal(given[0], env);
  if (!launched) return list?.length && (list || []).some(raw => path.basename(raw.split(' ')[0]) === path.basename(given[0])) ? mismatch(`${given[0]}을(를) 실행 파일 경로로 풀 수 없습니다`, `${given[0]} cannot be resolved to an executable path`) : null;
  let reason = null, reasonEn = null;
  const refused = (korean, english) => { if (!reason) { reason = korean;reasonEn = english; } };      // 처음 걸린 이유만 남긴다
  for (const raw of list || []) {
    const parsed = parseAllowedCommand(raw);
    if (!parsed.entry) continue;
    const { exe, args } = parsed.entry, exeReal = realOf(exe);
    if (!exeReal || exeReal !== launched) continue;      // 이름이 같아도 실제로 실행될 파일이 등록된 파일과 같을 때만
    if (NEVER.has(path.basename(exeReal).toLowerCase())) { refused('허용할 수 없는 실행 파일입니다', 'This executable cannot be allowed'); continue; }
    if (work && withinPrefix(exeReal, work)) { refused('작업 폴더 안의 실행 파일은 허용되지 않습니다', 'Executables inside the work folder are not allowed'); continue; }
    const pin = pins[raw];
    if (!pin?.files || !pin.files[exeReal]) { refused('등록 때 고정한 해시가 없어 거절합니다(다시 등록하세요)', 'Denied: the file was not pinned at registration (register it again)'); continue; }
    const changed = Object.entries(pin.files).find(([file, sha]) => fileHash(file) !== sha);
    if (changed) { refused(`고정한 파일이 바뀌었습니다: ${path.basename(changed[0])}(다시 승인해야 합니다)`, `A pinned file changed: ${path.basename(changed[0])} (it must be approved again)`); continue; }
    const have = given.slice(1);
    if (have.length !== args.length) { refused(`인자 수가 허용 형식과 다릅니다(허용: ${raw})`, `The number of arguments differs from the allowed form (allowed: ${raw})`); continue; }
    let ok = true;
    for (const [i, token] of args.entries()) {
      const value = have[i];
      if (token === '<arg>') { if (!ARG.test(value)) { ok = false;refused(`인자 형식이 맞지 않습니다(옵션은 <arg>로 받지 않습니다): ${value.slice(0, 40)}`, `Argument form does not match (<arg> does not accept options): ${value.slice(0, 40)}`); } }
      else if (token === '<read>' || token === '<write>') {
        const real = value.startsWith('-') ? null : resolve(value);      // -로 시작하면 옵션으로 읽히므로 경로로 받지 않는다
        if (!real || !inside(real, token === '<read>' ? 'read' : 'write')) { ok = false;refused(`${token === '<read>' ? '작업 폴더·읽기 폴더' : '작업 폴더'} 밖 경로입니다: ${value.slice(0, 60)}`, `Path outside the ${token === '<read>' ? 'work folder and read folders' : 'work folder'}: ${value.slice(0, 60)}`); }
      } else if (value !== token) { ok = false;refused(`인자가 허용 형식과 다릅니다(허용: ${raw})`, `An argument differs from the allowed form (allowed: ${raw})`); }
    }
    if (ok) return { ok: true, entry: parsed.entry };
  }
  return reason ? mismatch(reason, reasonEn) : null;
}
// 거절 이유: reason은 한국어 그대로, reasonEn(열거되지 않는 칸)은 영어 프로젝트의 에이전트에게 돌려줄 때만 쓴다.
const mismatch = (reason, reasonEn) => Object.defineProperty({ ok: false, reason }, 'reasonEn', { value: reasonEn });
export { withinPrefix };
