// WO-8b: 화면의 "새 버전 확인"과 "서버 로그 보기". 둘 다 읽기만 한다 — 당기기·체크아웃·재시작·파일 쓰기는 하지 않는다.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { maskSecrets } from '../core/diagnostics.js';
import { m, setMsg } from '../../public/i18n/index.js';

const LOG_MAX_LINES = 500, LOG_DEFAULT_LINES = 200, LOG_TAIL_BYTES = 512 * 1024, LOG_LINE_CHARS = 2000;
const HASH = /^[0-9a-f]{40}$/;

// 로그 한 줄의 비밀값 가리기. 공용 maskSecrets에 로그인 링크의 #bootstrap=<토큰>, 브라우저 쿠키 roundtable=<값>, 쿼리의 세션·키 값을 더한다.
export function maskLogLine(line) {
  return maskSecrets(line)
    .replace(/(bootstrap|session|sid|login[-_]?link|(?:invite|join|pair(?:ing)?)[-_]?code)=[^\s"'&#;]+/gi, '$1=[redacted]')
    .replace(/\b(roundtable(?:-local-\d+)?)=[^\s"';,]+/gi, '$1=[redacted]')
    .replace(/((?:로그인\(5분·1회\)|Sign-in \(5 min · one use\)):\s*)\S+/g, '$1[redacted]');
}

// 창이 PEM 블록 중간에서 시작하면 BEGIN 줄이 없어 본문이 그대로 남는다. 창 안의 첫 END 앞에 BEGIN이 없으면 창 시작부터 END까지 가린다.
function maskOrphanPem(text) {
  const end = /-----END [A-Z0-9 ]+-----/.exec(text);
  if (!end || /-----BEGIN [A-Z0-9 ]+-----/.test(text.slice(0, end.index))) return text;
  return `[redacted-pem]${text.slice(end.index + end[0].length)}`;
}

// 로그 파일의 마지막 N줄(상한 500줄, 마지막 512KB 안에서만). 파일이 없으면 exists:false. 로그 범위 원칙: 경로·에이전트 이름은 보이되 요청 본문은 남기지 않는다.
export async function tailLog(file, { lines = LOG_DEFAULT_LINES } = {}) {
  const want = Math.min(LOG_MAX_LINES, Math.max(1, Number.isInteger(lines) ? lines : LOG_DEFAULT_LINES));
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);      // 심볼릭 링크로 바꿔 둔 로그는 따라가지 않는다
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, lines: [], truncated: false };
    if (error.code === 'ELOOP') return { exists: false, refused: 'symlink', lines: [], truncated: false };
    throw error;
  }
  try {
    const { size } = await handle.stat(), start = Math.max(0, size - LOG_TAIL_BYTES), buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);         // 잘린 첫 줄은 버린다
    const all = text.split('\n');
    if (all.at(-1) === '') all.pop();
    const picked = all.slice(-want);
    return {
      exists: true,
      // 줄마다가 아니라 가져온 전체를 한 번에 가린다(PEM 블록처럼 줄바꿈을 넘는 비밀값이 있다).
      lines: maskLogLine(maskOrphanPem(picked.join('\n')).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')).split('\n').map(line => line.slice(0, LOG_LINE_CHARS)),
      truncated: start > 0 || all.length > want
    };
  } finally {
    await handle.close();
  }
}

const git = (cwd, args, timeout = 10000) => new Promise((resolve, reject) => execFile('git', args,
  { cwd, timeout, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', LC_ALL: 'C' } },
  (error, stdout) => (error ? reject(error) : resolve(stdout.trim()))));

// release 태그(기획이 두 리뷰를 통과한 커밋에 붙이는 배포 기준): 원격 refs/tags/release가 가리키는 커밋을 운영 HEAD와 비교한다(읽기 전용).
// state: none(태그 없음) · current(운영이 release와 같음) · behind(다르다 = 업데이트 가능, 복사용 명령) · unknown(확인 못 함).
async function releaseOf(root, head, run) {
  try {
    const out = await run(root, ['ls-remote', 'origin', 'refs/tags/release', 'refs/tags/release^{}']);
    const rows = out.split('\n').map(line => line.split(/\s+/))
      .filter(([hash, ref]) => HASH.test(hash || '') && /^refs\/tags\/release(\^\{\})?$/.test(ref || ''));
    const peeled = rows.find(([, ref]) => ref.endsWith('^{}')) || rows[0];      // 주석 태그는 ^{} 줄이 커밋이다
    if (!peeled) return { state: 'none' };
    return peeled[0] === head ? { state: 'current', short: peeled[0].slice(0, 7) }
      : { state: 'behind', short: peeled[0].slice(0, 7), command: 'scripts/roundtable-update.sh release' };
  } catch {
    return { state: 'unknown' };
  }
}

// 새 버전 확인: `git ls-remote`로 원격 main 끝(읽기 전용, 네트워크 실패는 "확인 못 함")을 이 체크아웃의 HEAD와 비교한다.
// 뒤처진 커밋 수는 객체가 이미 로컬에 있을 때만 센다(없으면 null — 확인하려고 fetch하지 않는다).
export async function checkUpdate({ root, run = git, branch = 'main' }) {
  const base = { checkedAt: Date.now() };
  let head;
  try {
    head = await run(root, ['rev-parse', 'HEAD']);
  } catch {
    return setMsg({ ...base, state: 'unknown' }, 'reason', m('srvother.update.notGit'));
  }
  let remote;
  try {
    const out = await run(root, ['ls-remote', 'origin', `refs/heads/${branch}`]);
    remote = out.split(/\s+/)[0] || '';
  } catch {
    return setMsg({ ...base, state: 'unknown', current: head.slice(0, 7) }, 'reason', m('srvother.update.remoteUnreachable'));
  }
  if (!HASH.test(remote)) return setMsg({ ...base, state: 'unknown', current: head.slice(0, 7) }, 'reason', m('srvother.update.noBranch', branch));
  const short = remote.slice(0, 7), current = head.slice(0, 7);
  const release = await releaseOf(root, head, run);
  if (remote === head) return { ...base, state: 'current', current, release };
  let behind = null, ahead = null;
  try {
    behind = Number(await run(root, ['rev-list', '--count', `${head}..${remote}`]));
    ahead = Number(await run(root, ['rev-list', '--count', `${remote}..${head}`]));
  } catch { /* 원격 커밋이 아직 로컬에 없다 */ }
  if (ahead && !behind) return { ...base, state: 'ahead', current, latest: short, ahead, behind: 0, release };
  return { ...base, state: 'behind', current, latest: short, behind, ahead, command: 'scripts/roundtable-update.sh COMMIT_HASH', release };
}

export const repoRootOf = fromFile => path.resolve(path.dirname(fromFile), '..', '..');
