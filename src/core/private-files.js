import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { constants } from 'node:fs';
import path from 'node:path';
import { Fault, check, id } from './util.js';
import { m } from '../../public/i18n/index.js';

// 소유자 전용 파일의 읽기와 쓰기를 한 곳에서 한다. 자격·토큰·키·설정처럼 다른 사용자가 읽으면 안 되는 파일에 쓴다.
// 읽기 검사: 소유자 본인, 일반 파일, 심볼릭 링크 거부(O_NOFOLLOW), 권한이 정확히 0600(그룹·기타 없음), 크기 상한. 자동 chmod는 하지 않는다.
// 쓰기: 같은 폴더에 0600·O_EXCL 임시 파일을 만들고 fsync한 뒤 rename으로 바꾸고 폴더도 fsync한다. 실패하면 원본은 그대로다.
// 인증서 같은 공개 파일은 {privateOnly: false}로 명시한다(소유자·일반 파일·링크·크기 검사는 그대로 하고 권한만 보지 않는다).
// Windows에는 uid와 POSIX 권한이 없어 소유자·권한 검사는 건너뛴다(이 프로그램의 주 대상은 macOS·WSL이다).
export const DEFAULT_MAX_BYTES = 65536;
const posix = process.platform !== 'win32';
const kib = bytes => bytes % 1024 === 0 ? `${bytes / 1024}KiB` : m('srvother.file.bytes', bytes);

function inspect(stat, { maxBytes, privateOnly }) {
  check(stat.isFile(), m('srvother.file.notRegular'), 403);
  if (posix) {
    check(stat.uid === process.getuid(), m('srvother.file.owner'), 403);
    if (privateOnly) check((stat.mode & 0o777) === 0o600, m('srvother.file.mode'), 403);
  }
  check(stat.size <= maxBytes, m('srvother.file.tooLarge', kib(maxBytes)), 403);
}
const linkFault = () => new Fault(m('srvother.file.symlink'), 403);
const absolute = file => check(typeof file === 'string' && path.isAbsolute(file), m('srvother.file.absolute'));

export async function readPrivateFile(file, { maxBytes = DEFAULT_MAX_BYTES, privateOnly = true } = {}) {
  absolute(file);
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  }
  catch (error) {
    if (error.code === 'ELOOP') throw linkFault();
    throw error;
  }
  try {
    const stat = await handle.stat();
    inspect(stat, { maxBytes, privateOnly });
    const buffer = await handle.readFile();
    return { buffer, text: buffer.toString('utf8'), stat };
  } finally {
    await handle.close();
  }
}
export function readPrivateFileSync(file, { maxBytes = DEFAULT_MAX_BYTES, privateOnly = true } = {}) {
  absolute(file);
  let fd;
  try {
    fd = fsSync.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  }
  catch (error) {
    if (error.code === 'ELOOP') throw linkFault();
    throw error;
  }
  try {
    const stat = fsSync.fstatSync(fd);
    inspect(stat, { maxBytes, privateOnly });
    const buffer = fsSync.readFileSync(fd);
    return { buffer, text: buffer.toString('utf8'), stat };
  } finally {
    fsSync.closeSync(fd);
  }
}

// 내용은 읽지 않고 같은 검사만 한다(다른 모듈이 나중에 직접 읽는 키 파일의 사전 확인용).
export async function checkPrivateFile(file, { maxBytes = DEFAULT_MAX_BYTES, privateOnly = true } = {}) {
  absolute(file);
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  }
  catch (error) {
    if (error.code === 'ELOOP') throw linkFault();
    throw error;
  }
  try {
    const stat = await handle.stat();
    inspect(stat, { maxBytes, privateOnly });
    return stat;
  } finally {
    await handle.close();
  }
}

// 폴더가 소유자 본인의 일반 디렉터리이고 그룹·기타 권한이 없는지 확인한다.
export async function checkPrivateDirectory(dir) {
  const stat = await fs.lstat(dir);
  check(stat.isDirectory() && !stat.isSymbolicLink(), m('srvother.file.folderNotRegular'), 403);
  if (posix) {
    check(stat.uid === process.getuid(), m('srvother.file.folderOwner'), 403);
    check((stat.mode & 0o077) === 0, m('srvother.file.folderMode'), 403);
  }
}

// value가 문자열·Buffer면 그대로, 객체면 JSON으로 쓴다(indent를 주면 들여쓰기 JSON과 끝 줄바꿈).
function encode(value, indent) {
  if (typeof value === 'string' || Buffer.isBuffer(value)) return value;
  return indent ? `${JSON.stringify(value, null, indent)}\n` : JSON.stringify(value);
}
const tempName = file => path.join(path.dirname(file), `.${path.basename(file)}.${id()}.tmp`);
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

// 폴더 항목(rename 결과)을 디스크에 내린다. 여러 파일을 연달아 쓸 때는 {syncFolder:false}로 쓰고 끝에서 한 번만 부른다.
export async function syncDirectory(dir) {
  const folder = await fs.open(dir, constants.O_RDONLY);
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}
export function syncDirectorySync(dir) {
  const folder = fsSync.openSync(dir, constants.O_RDONLY);
  try {
    fsSync.fsyncSync(folder);
  } finally {
    fsSync.closeSync(folder);
  }
}

export async function writePrivateFile(file, value, { indent = 0, syncFolder = true } = {}) {
  absolute(file);
  const temp = tempName(file);
  try {
    const handle = await fs.open(temp, WRITE_FLAGS, 0o600);
    try {
      await handle.writeFile(encode(value, indent));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.chmod(temp, 0o600);
    await fs.rename(temp, file);
    if (syncFolder) await syncDirectory(path.dirname(file));
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}
export function writePrivateFileSync(file, value, { indent = 0, syncFolder = true } = {}) {
  absolute(file);
  const temp = tempName(file);
  try {
    const fd = fsSync.openSync(temp, WRITE_FLAGS, 0o600);
    try {
      fsSync.writeSync(fd, encode(value, indent));
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }
    fsSync.chmodSync(temp, 0o600);
    fsSync.renameSync(temp, file);
    if (syncFolder) syncDirectorySync(path.dirname(file));
  } catch (error) {
    try {
      fsSync.unlinkSync(temp);
    } catch {}
    throw error;
  }
}
