// 작업 폴더로 쓸 수 없는 곳: 루트·시스템 폴더, 이 프로그램의 데이터 폴더(와 그 안), 실행 중인 앱의 저장소(public/을 요청마다 디스크에서 읽는다),
// 홈 폴더 자체와 사용자 폴더들의 묶음 폴더(/home·/root·/Users, 그 안의 프로젝트 폴더는 된다), 그리고 그런 보호 폴더를 **안에 품은 상위 폴더**
// (예: ~/Library/Application Support, ~/.local, 앱 저장소의 부모, /var). 하위 프로젝트 폴더는 그대로 허용한다.
// 사용자가 이 기기 앞에서 직접 적은 경로와 목록에서 고른 폴더에 적용하고, 최근 폴더 목록·칩에서도 같은 규칙으로 뺀다.
// 존재하는 폴더인지는 directory()가 따로 본다.
import { m } from '../../public/i18n/index.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { Fault, dataDirectory, defaultDataDirectory, directory } from '../core/util.js';

// directory()가 realpath로 정규화하므로 macOS의 /etc는 /private/etc로 들어온다(둘 다 적는다).
const SYSTEM = ['/etc', '/private/etc', '/usr', '/bin', '/sbin', '/System', '/Library', '/dev', '/proc', '/sys', '/boot', '/lib', '/lib64',
  '/var/lib', '/var/log', '/run', '/private/var/lib', '/private/var/log', '/private/var/run'];
const EXACT = ['/home', '/root', '/Users'];      // 그 폴더 자체만 거절한다
const LOCAL_SYSTEM = ['bin', 'lib', 'sbin', 'share', 'etc', 'include', 'libexec'];      // /usr/local 아래라도 이 이름들은 시스템 설치 위치다
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const underBase = (folder, base) => folder === base || folder.startsWith(base.endsWith('/') ? base : `${base}/`);
const real = target => {
  try {
    return target ? realpathSync(target) : null;
  } catch {
    return target ? path.resolve(target) : null;
  }
};

// 거절 이유(경로 없는 문구) 또는 null. folder는 정규화된 절대 경로다. 동기라 목록 거르기에도 쓴다.
export function folderRefusal(folder, { dataDir = null } = {}) {
  if (folder === '/') return '루트';
  if (EXACT.includes(folder)) return '사용자 폴더들이 모인 폴더';
  const localTail = folder.startsWith('/usr/local/') ? folder.slice('/usr/local/'.length).split('/')[0] : null;
  const allowedLocal = localTail !== null && localTail !== '' && !LOCAL_SYSTEM.includes(localTail);      // /usr/local 아래의 프로젝트 폴더는 허용
  if (SYSTEM.some(base => underBase(folder, base)) && !allowedLocal) return '시스템 폴더';
  const data = [dataDir, defaultDataDirectory(), dataDirectory()].map(real).filter(Boolean), app = real(APP_ROOT) ?? APP_ROOT;
  if (data.some(base => underBase(folder, base))) return '프로그램의 데이터 폴더';
  if (underBase(folder, app)) return '실행 중인 프로그램의 저장소';
  if (folder === real(os.homedir())) return '홈 폴더 자체';
  // 보호 폴더를 안에 품은 상위 폴더: 고르면 그 안의 데이터·앱·시스템 폴더까지 작업 범위가 된다.
  if ([...data, app, ...SYSTEM].some(base => base !== folder && underBase(base, folder))) return '이 폴더 안에 보호 폴더(데이터·실행 중인 앱·시스템)가 있습니다';
  return null;
}

// folderRefusal이 돌려주는 이유(판정에도 쓰는 글자라 그대로 둔다)의 키. 모르는 이유는 글자 그대로 돌려준다.
const REFUSAL_KEYS = ['root', 'userFolders', 'system', 'data', 'app', 'home', 'containsProtected'];
export const folderRefusalMsg = why => {
  const key = REFUSAL_KEYS.find(name => String(m(`srvgoals.folders.${name}`)) === why);
  return key ? m(`srvgoals.folders.${key}`) : why;
};

export const folders = {
  async workFolder(value) {
    const folder = await directory(value), why = folderRefusal(folder, { dataDir: this.dataDir });
    if (why) throw new Fault(m('srvgoals.folders.refused', folderRefusalMsg(why)));
    return folder;
  },
  // 동기 판정(최근 폴더 목록·칩에서 거절될 폴더를 뺄 때 쓴다).
  folderAllowed(folder) {
    return typeof folder === 'string' && folderRefusal(folder, { dataDir: this.dataDir }) === null;
  }
};
