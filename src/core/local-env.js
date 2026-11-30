// 로컬 전용 설정 파일(KEY=VALUE)을 읽어 아직 정해지지 않은 ROUNDTABLE_* 환경변수만 채운다. 이 파일은 저장소 밖에 둔다.
// 형식: 한 줄에 KEY=VALUE, 줄 앞 # 은 주석, 따옴표와 변수 확장은 없다. 비밀은 넣지 않는다(로그인은 auth/login.json).
import os from 'node:os';
import path from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { m, render } from '../../public/i18n/index.js';
import { terminalLanguage } from './system-language.js';

export const LOCAL_ENV_PREFIX = 'ROUNDTABLE_';

export function localEnvPath(env = process.env) {
  return env.ROUNDTABLE_ENV_FILE ? path.resolve(env.ROUNDTABLE_ENV_FILE) : path.join(os.homedir(), '.config', 'agent-roundtable', 'local.env');
}

// 텍스트를 항목으로 나눈다. 규칙에 맞지 않는 줄은 invalid에 줄 번호만 모은다(값은 기록하지 않는다).
export function parseLocalEnv(text) {
  const entries = [], invalid = [];
  String(text).split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const at = line.indexOf('=');
    const key = at > 0 ? line.slice(0, at).trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return void invalid.push(index + 1);
    entries.push([key, line.slice(at + 1).trim()]);
  });
  return { entries, invalid };
}

// 파일이 없으면 조용히 지나간다. 권한이 0600이 아니거나 소유자가 다르면 경고만 하고 읽는다.
// 이미 정해진 환경변수가 우선이고, ROUNDTABLE_ 로 시작하지 않는 키는 무시한다(PATH 같은 실행 환경을 바꾸지 못하게 한다).
export function loadLocalEnv({ env = process.env, file = localEnvPath(env), warn = message => process.stderr.write(`${message}\n`) } = {}) {
  // 경고는 터미널에 보이는 글이라 터미널 언어(ROUNDTABLE_LANG, 없으면 시스템 로케일)로 쓴다(그 값이 이 파일에서 온 경우도 같다).
  const say = msg => warn(render(msg, terminalLanguage(env)));
  let info, text;
  try {
    info = statSync(file);
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { file, found: false, loaded: [] };
    say(m('srvother.env.unreadable', error.code || m('srvother.env.errorWord'), file));
    return { file, found: false, loaded: [] };
  }
  const unix = process.platform !== 'win32';
  if (unix && ((info.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && info.uid !== process.getuid()))) {
    say(m('srvother.env.permissions', file));
  }
  const { entries, invalid } = parseLocalEnv(text), loaded = [], ignored = [];
  for (const [key, value] of entries) {
    if (!key.startsWith(LOCAL_ENV_PREFIX)) ignored.push(key);
    else if (env[key] === undefined) {
      env[key] = value;
      loaded.push(key);
    }
  }
  if (ignored.length) say(m('srvother.env.ignored', LOCAL_ENV_PREFIX, [...new Set(ignored)].join(', ')));
  if (invalid.length) say(m('srvother.env.invalidLines', invalid.join(', '), file));
  return { file, found: true, loaded };
}
